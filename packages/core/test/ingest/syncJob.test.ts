import { RpcError } from "@kuroko/protocol"
import { describe, expect, test } from "vitest"
import type { SourceEvent } from "../../src/connectors/contract"
import * as errors from "../../src/connectors/errors"
import {
  AuthFailedError,
  CONNECTOR_ERROR_CODES,
  ConnectorError,
  CursorExpiredError,
  ForbiddenError,
  RateLimitedError,
  SchemaDriftError,
  SecretNotHeldError,
  StreamGoneError,
  UnavailableError
} from "../../src/connectors/errors"
import type { ConnectorEntry } from "../../src/connectors/registry"
import { queueStreams, SYNC_JOB, syncRequest } from "../../src/ingest/accounts"
import { disconnectAccount } from "../../src/ingest/disconnect"
import { failureCode } from "../../src/ingest/encoding"
import { factDerivationHandlers } from "../../src/ingest/facts"
import { createFirstReads } from "../../src/ingest/firstReads"
import { drain, enqueue, runDue, type RunSummary } from "../../src/ingest/jobs"
import {
  createAccountStops,
  InvalidBatchError,
  isRead,
  LIMITED_WAIT_MS,
  LONGEST_PAUSE_MS,
  outcomeOfFailure,
  RUN_BATCHES,
  RUN_LIMIT_MS,
  syncHandlers,
  UNAVAILABLE_SHOWN_FROM,
  UNAVAILABLE_WAITS_MS,
  type AccountStops,
  type RunOutcome,
  type SyncJobSeams
} from "../../src/ingest/syncJob"
import { entityIdOf } from "../../src/ledger/ids"
import { KurokoError } from "../../src/platform/errors"
import { HostNotAllowedError } from "../../src/platform/http"
import {
  finishAnswer,
  insertAccount,
  insertAnswer,
  insertManagedAccount,
  markStreamBlocked,
  OTHER_IDENTITY,
  readAccountState,
  readAnswer,
  readStream,
  readStreamRun,
  saveAccountConfig,
  saveCheckAnswer,
  saveCheckError,
  setAccountPaused,
  streamBlockedBy,
  type AccountCheck,
  type AccountState,
  type CheckAnswer,
  type Db,
  type SourceAccount,
  type StreamRef
} from "../../src/store"
import { ScriptedSource, type ScriptedBatch, type SyncStep } from "../../src/testing/index"
import { eventLoopTurn } from "../server/support"
import {
  ACCOUNT,
  afterMs,
  at,
  comment,
  HOUR,
  issue,
  MINUTE,
  NEVER,
  openTrackerBench,
  OTHER_ACCOUNT,
  removal,
  rows,
  SCRIPTED_PERSON,
  START,
  storedEvents,
  TRACKER_ACCOUNT,
  TRACKER_TOKEN,
  TurnHoldingClock,
  type Bench,
  type TrackerBench
} from "./support"

// The moment a read failed at: what a limit's time is held against.
const NOW = START
const DAY = 86_400_000

/** One failure of each class that is an outcome of a run, with the kind of the outcome and the outcome whole. */
const FAILURES: [name: string, kind: RunOutcome["kind"], err: Error, outcome: RunOutcome][] = [
  ["AuthFailedError", "auth_failed", new AuthFailedError(), { kind: "auth_failed" }],
  ["ForbiddenError", "blocked", new ForbiddenError(), { kind: "blocked", code: "forbidden", path: null }],
  ["StreamGoneError", "blocked", new StreamGoneError(), { kind: "blocked", code: "stream_gone", path: null }],
  [
    "SchemaDriftError",
    "blocked",
    new SchemaDriftError("data.nodes.3.title"),
    { kind: "blocked", code: "schema_drift", path: "data.nodes.3.title" }
  ],
  ["UnavailableError", "unavailable", new UnavailableError(), { kind: "unavailable" }],
  // What an expired cursor comes to is the handler's to say, which alone knows where the run began: here it is the outcome of its name.
  ["CursorExpiredError", "cursor_expired", new CursorExpiredError(), { kind: "cursor_expired" }],
  ["SecretNotHeldError", "secret_not_held", new SecretNotHeldError("token"), { kind: "secret_not_held" }],
  ["RateLimitedError", "limited", new RateLimitedError(null), { kind: "limited", until: NOW + 60_000, resource: null }]
]

/** What is thrown in a run and is none of a source's own failures. */
const OTHERS: [what: string, thrown: unknown][] = [
  ["a TypeError", new TypeError("made up")],
  ["a source that has no connector", new RpcError("not_found", "no connector exists for that source; the sources are: fixture")],
  ["a host that is not allowed", new HostNotAllowedError("request to localhost:4010 refused: the host is not on the allow-list")],
  ["a batch that asks for a pause until no moment", new InvalidBatchError()],
  ["an AbortError", AbortSignal.abort().reason],
  // An outcome goes by the error's class: a code that reads like a connector's makes nothing a failure of the source.
  ["an error of the protocol under a connector's code", new RpcError("rate_limited", "made up")],
  ["an error of no class that carries a connector's code", Object.assign(new Error("made up"), { code: "unavailable" })],
  ["a text", "unavailable"],
  ["nothing", undefined]
]

// An account the core connected itself, with what it reads chosen.
const SET_UP: AccountState = { managed: true, configured: true, streams: ["issues"], identity: null, check: null }
const REFUSED: AccountCheck = { at: at(0), error: null, answer: { problem: "auth_failed", missing: [], containers: [], expiresAt: null } }
const OF_ANOTHER: AccountCheck = { at: at(0), error: "other_identity", answer: null }
const ACCOUNTS: [read: boolean, what: string, account: Pick<SourceAccount, "status"> | undefined, state: AccountState | undefined][] = [
  [true, "an account the core runs that is set up and connected", { status: "connected" }, SET_UP],
  [false, "one that is paused", { status: "paused" }, SET_UP],
  [false, "one on its way out", { status: "disconnected" }, SET_UP],
  [false, "one that is not set up", { status: "connected" }, { ...SET_UP, configured: false, streams: [] }],
  [false, "one that is not the core's", { status: "connected" }, { ...SET_UP, managed: false }],
  [false, "one that is not there", undefined, undefined],
  [false, "one whose row is not there, whatever is said of how it stands", undefined, SET_UP],
  [false, "one that is there with nothing said of how it stands", { status: "connected" }, undefined],
  [true, "one whose status is error", { status: "error" }, SET_UP],
  // What a check said is not looked at here: such an account's reads are queued all the same, and each run of one asks nothing.
  [true, "one whose credential the source refused", { status: "connected" }, { ...SET_UP, check: REFUSED }],
  [true, "one whose credential acts as somebody else", { status: "connected" }, { ...SET_UP, check: OF_ANOTHER }]
]

/** What a limit that names `retryAt` comes to, for a read that failed at NOW. */
function limitedBy(retryAt: number | null, resource: string | null = null): RunOutcome | undefined {
  return outcomeOfFailure(new RateLimitedError(retryAt, resource), NOW)
}

// The account a tracker bench holds as the core's own, the stream most tests read, and the name its token is held under.
const OWN = TRACKER_ACCOUNT
const ISSUES: StreamRef = { accountId: OWN, stream: "issues" }
const OWN_TOKEN = `source.${OWN}.token`
// An id of the same form, for an account a test stores beside it.
const OTHER = "01JE0ACCT0000000000000000B"
const READS_ISSUES = { containers: ["issues"], since: null, options: {} }
/** What the tracker said of the account's credential when the bench was opened. */
const PASSED: CheckAnswer = {
  problem: null,
  missing: [],
  containers: [{ id: "issues", name: "issues", visibility: "public" }],
  expiresAt: null
}

/** What a test of the job works at: a bench whose account reads a tracker, the job's seams over it, and what the job told. */
interface Desk {
  bench: TrackerBench
  tracker: ScriptedSource
  stops: AccountStops
  seams: SyncJobSeams
  /** The ids of the answers the job told of as having lost what they said, batch by batch. */
  erased: string[][]
  /** The ids of the subjects the job told of as having changed facts, batch by batch. */
  factsChanged: string[][]
  /** What the job told of answers and of facts, in the order it told it: which of the two, and the ids. */
  told: [about: "answers" | "facts", ids: string[]][]
  /** The ids of the accounts the job told of, in order. */
  changed: string[]
}

interface QueuedRead {
  stream: string
  status: string
  attempts: number
  runAt: string
}

/** The job's seams over a bench, with what the job tells kept. Nothing is queued. */
function deskOver(bench: TrackerBench): Desk {
  const stops = createAccountStops()
  const erased: string[][] = []
  const factsChanged: string[][] = []
  const told: Desk["told"] = []
  const changed: string[] = []
  const seams: SyncJobSeams = {
    ...bench.seams,
    stops,
    onAnswersErased(answerIds) {
      erased.push(answerIds)
      told.push(["answers", answerIds])
    },
    onFactsChanged(subjectIds) {
      factsChanged.push(subjectIds)
      told.push(["facts", subjectIds])
    },
    onChanged(accountId) {
      changed.push(accountId)
    },
    firstReads: createFirstReads(bench)
  }
  return { bench, tracker: bench.tracker, stops, seams, erased, factsChanged, told, changed }
}

/** A bench whose account reads the named streams of the tracker, each queued as setting an account up queues it, and the job over it. */
function reading(tracker: ScriptedSource, streams: string[] = ["issues"]): Desk {
  const desk = deskOver(openTrackerBench(tracker, streams))
  queueStreams(desk.bench, OWN, streams)
  return desk
}

/** Runs the read that is due first, as the background work does: one job, and how it went. */
function run({ bench, seams }: Desk, options: { signal?: AbortSignal; ignoreDelays?: boolean } = {}): Promise<RunSummary> {
  return runDue(bench, syncHandlers(seams), { limit: 1, ...options })
}

/**
 * Lets a run that was just started go on to where it waits on its source: one turn of the event loop, and one more for each
 * batch it stores on the way. Only then is its timer set, and only a timer that is set runs when the clock moves.
 */
async function turns({ bench }: Desk, count: number): Promise<void> {
  for (let turn = 0; turn < count; turn++) await bench.clock.turn()
}

/** The time so many milliseconds after a tracker bench's clock started. */
function after(ms: number): string {
  return afterMs(HOUR + ms)
}

/** The reads the queue holds, by stream. Jobs of every other kind are left out: each item a read stores asks for one that cuts it. */
function reads({ db }: Bench): QueuedRead[] {
  return db.all<QueuedRead>(
    `SELECT json_extract(payload_json, '$.stream') AS stream, status, attempts, run_at AS runAt FROM job
     WHERE kind = 'sync' ORDER BY key`
  )
}

/** The re-reads by id the queue holds, by stream, as `reads` gives the reads. */
function rereads({ db }: Bench): QueuedRead[] {
  return db.all<QueuedRead>(
    `SELECT json_extract(payload_json, '$.stream') AS stream, status, attempts, run_at AS runAt FROM job
     WHERE kind = 'refetch' ORDER BY key`
  )
}

/** A read as the queue holds it while it waits for its time, so many milliseconds after the bench's clock started. */
function waiting(stream: string, dueAfterMs: number, attempts = 0): QueuedRead {
  return { stream, status: "pending", attempts, runAt: after(dueAfterMs) }
}

/** How each item the account's streams could not read stands: its failures counted, and when it is next asked for by id. */
function setAside({ db }: Bench): unknown[] {
  return db.all("SELECT stream, object_id AS objectId, attempts, next_at AS nextAt FROM sync_failure ORDER BY stream, object_id")
}

/** The reads the tracker was asked for, in order: the stream of each, and the cursor it was handed. */
function asked(tracker: ScriptedSource): [stream: string, cursor: unknown][] {
  return tracker.calls.flatMap((call) => (call.method === "sync" ? [[call.stream, call.cursor] satisfies [string, unknown]] : []))
}

/** So many batches of one issue each, the issues numbered from 1. */
function batchesOf(count: number): SourceEvent[][] {
  return Array.from({ length: count }, (_, index) => [issue(`issue-${index + 1}`)])
}

/** The record the job writes of a run of the bench's account: how the run ended, and what it stored where that is not nothing. */
function runRecord(
  outcome: RunOutcome["kind"],
  stored: { batches?: number; inserted?: number; failures?: number; durationMs?: number; path?: string } = {}
) {
  const fields = { accountId: OWN, source: "fixture", outcome, batches: 0, inserted: 0, failures: 0, durationMs: 0, ...stored }
  return { level: "info", scope: "ingest", event: "sync_run", fields }
}

/** How each run the log holds a record of ended, in order. */
function outcomes({ logger }: Bench): unknown[] {
  return logger.records.flatMap((record) => (record.event === "sync_run" ? [record.fields.outcome] : []))
}

/** How many runs in a row found the source of the account's issues unavailable, as the store holds it. */
function unavailableRuns(db: Db): number | undefined {
  const { accountId, stream } = ISSUES
  return db.get<{ runs: number }>("SELECT unavailable_runs AS runs FROM sync_stream WHERE account_id = ? AND stream = ?", accountId, stream)
    ?.runs
}

/** How the runs of the account's issues stand, with the error the stream shows. */
function standing({ db }: Bench) {
  return { ...readStreamRun(db, ISSUES), unavailableRuns: unavailableRuns(db), lastError: readStream(db, ISSUES)?.lastError ?? null }
}

/** The tracker's entry with a connector that keeps the signal it is handed to itself: its read goes on after it was called off. */
function unhearing(tracker: ScriptedSource): ConnectorEntry<"fixture"> {
  return {
    ...tracker.entry,
    build(options) {
      const connector = tracker.entry.build(options)
      return { ...connector, sync: (stream, cursor, window) => connector.sync(stream, cursor, window, NEVER) }
    }
  }
}

describe("the limits of a run", () => {
  test("are 5 batches and 20,000 ms, and the waits 60,000 ms, then 60,000, 300,000 and 1,800,000 ms", () => {
    expect(RUN_BATCHES).toBe(5)
    expect(RUN_LIMIT_MS).toBe(20_000)
    expect(LIMITED_WAIT_MS).toBe(60_000)
    expect(UNAVAILABLE_WAITS_MS).toEqual([60_000, 300_000, 1_800_000])
    expect(UNAVAILABLE_SHOWN_FROM).toBe(3)
    expect(LONGEST_PAUSE_MS).toBe(86_400_000)
  })
})

describe("outcomeOfFailure", () => {
  test.each(FAILURES)("takes %s as %s", (_name, _kind, err, outcome) => {
    expect(outcomeOfFailure(err, NOW)).toEqual(outcome)
  })

  // A class a connector throws that had no outcome would fail the job: nothing a source does may.
  test("has an outcome for each of the seven errors a connector throws, and for a secret that is not held", () => {
    const thrown = Object.values(errors).flatMap((exported) =>
      typeof exported === "function" && exported.prototype instanceof ConnectorError ? [exported.name] : []
    )

    expect(thrown).toHaveLength(CONNECTOR_ERROR_CODES.length)
    expect(FAILURES.map(([name]) => name).sort()).toEqual([...thrown, "SecretNotHeldError"].sort())
    expect(FAILURES.map(([, , err]) => err.name)).toEqual(FAILURES.map(([name]) => name))
  })

  test("a limit keeps a time 1 ms on and one 86,400,000 ms on, and waits 60,000 ms for one that is now, past, 86,400,001 ms on or not named", () => {
    const waited = { kind: "limited", until: NOW + 60_000, resource: null }

    expect(limitedBy(NOW + 1)).toEqual({ kind: "limited", until: NOW + 1, resource: null })
    expect(limitedBy(NOW + DAY)).toEqual({ kind: "limited", until: NOW + DAY, resource: null })
    expect(limitedBy(NOW)).toEqual(waited)
    expect(limitedBy(NOW - 1)).toEqual(waited)
    expect(limitedBy(NOW + DAY + 1)).toEqual(waited)
    expect(limitedBy(null)).toEqual(waited)
  })

  // A time a connector worked out of what a source sent may be no moment at all: it is stored as a time, so it must be one.
  test.each([Number.NaN, Infinity, -Infinity])("a limit waits 60,000 ms for a time of %d, which is no moment", (retryAt) => {
    expect(limitedBy(retryAt)).toEqual({ kind: "limited", until: NOW + 60_000, resource: null })
  })

  test("a limit keeps a budget's name of the plain form, and none other", () => {
    expect(limitedBy(null, "core")).toEqual({ kind: "limited", until: NOW + 60_000, resource: "core" })
    expect(limitedBy(NOW + 1, "search_2")).toEqual({ kind: "limited", until: NOW + 1, resource: "search_2" })
    expect(limitedBy(null, "Core")).toMatchObject({ resource: null })
    expect(limitedBy(null, "the launch codes")).toMatchObject({ resource: null })
    expect(limitedBy(null, "")).toMatchObject({ resource: null })
    expect(limitedBy(null)).toMatchObject({ resource: null })
  })

  // Where a reply did not fit is logged, and an error says it by its thrower's word alone.
  test("a reply that did not fit keeps a path of plain keys, positions and marks, and none other", () => {
    const blockedAt = (path: string): RunOutcome | undefined => outcomeOfFailure(new SchemaDriftError(path), NOW)

    expect(blockedAt("(root)")).toEqual({ kind: "blocked", code: "schema_drift", path: "(root)" })
    expect(blockedAt("data.?.nodes.0")).toEqual({ kind: "blocked", code: "schema_drift", path: "data.?.nodes.0" })
    expect(blockedAt("data.issues.nodes.0.title: Zebrafinch quorum")).toEqual({ kind: "blocked", code: "schema_drift", path: null })
    expect(blockedAt("the launch codes")).toMatchObject({ path: null })
    expect(blockedAt("")).toMatchObject({ path: null })
  })

  test.each(OTHERS)("is no outcome for %s", (_what, thrown) => {
    expect(outcomeOfFailure(thrown, NOW)).toBeUndefined()
  })
})

describe("isRead", () => {
  test.each(ACCOUNTS)("is %s for %s", (read, _what, account, state) => {
    expect(isRead(account, state)).toBe(read)
  })
})

describe("createAccountStops", () => {
  test("hands out one signal until the account is stopped, and a new one after", () => {
    const stops = createAccountStops()

    const first = stops.signal(ACCOUNT)
    const again = stops.signal(ACCOUNT)
    stops.stop(ACCOUNT)
    const next = stops.signal(ACCOUNT)

    expect(again).toBe(first)
    expect(next).not.toBe(first)
    expect(stops.signal(ACCOUNT)).toBe(next)
  })

  test("a stop aborts the signal that was taken, and not one taken later", () => {
    const stops = createAccountStops()
    const taken = stops.signal(ACCOUNT)
    const before = taken.aborted

    stops.stop(ACCOUNT)
    const later = stops.signal(ACCOUNT)

    expect(before).toBe(false)
    expect(taken.aborted).toBe(true)
    expect(later.aborted).toBe(false)
  })

  test("stops one account and leaves another", () => {
    const stops = createAccountStops()
    const own = stops.signal(ACCOUNT)
    const other = stops.signal(OTHER_ACCOUNT)

    stops.stop(ACCOUNT)

    expect(own.aborted).toBe(true)
    expect(other.aborted).toBe(false)
    expect(stops.signal(OTHER_ACCOUNT)).toBe(other)
  })

  test("a stop of an account nobody holds does nothing", () => {
    const stops = createAccountStops()

    stops.stop(ACCOUNT)
    const taken = stops.signal(ACCOUNT)
    stops.stop(OTHER_ACCOUNT)

    expect(taken.aborted).toBe(false)
    expect(stops.signal(ACCOUNT)).toBe(taken)
  })

  // A core keeps one set for its reads and one for the checks of accounts on their way out: neither may call the other's off.
  test("a stop in one set leaves the signal another set handed out for the account", () => {
    const reads = createAccountStops()
    const checks = createAccountStops()
    const read = reads.signal(ACCOUNT)
    const check = checks.signal(ACCOUNT)

    checks.stop(ACCOUNT)

    expect(check.aborted).toBe(true)
    expect(read.aborted).toBe(false)
    expect(reads.signal(ACCOUNT)).toBe(read)
  })
})

describe("InvalidBatchError", () => {
  test("has a code that is none of a connector's, and says what is wrong in words of Kuroko's own", () => {
    const invalid = new InvalidBatchError()

    expect(invalid).toBeInstanceOf(KurokoError)
    expect(invalid).not.toBeInstanceOf(ConnectorError)
    expect(invalid.code).toBe("invalid_batch")
    expect(CONNECTOR_ERROR_CODES).not.toContain(invalid.code)
    expect(failureCode(invalid)).toBe("invalid_batch")
    expect(invalid.name).toBe("InvalidBatchError")
    expect(invalid.message).toBe("a batch's resumeAt is no moment of the form YYYY-MM-DDTHH:MM:SS.sssZ")
  })
})

describe("the job that reads a stream", () => {
  test("is of the kind a read is asked for under", () => {
    const { seams } = deskOver(openTrackerBench(new ScriptedSource({ source: "linear" })))

    expect(Object.keys(syncHandlers(seams))).toEqual([syncRequest(OWN, "issues").kind])
    expect(SYNC_JOB).toBe("sync")
  })

  test("stores 5 batches and asks for itself again at once, and the next run goes on from the stored cursor", async () => {
    const tracker = new ScriptedSource({ source: "linear" })
    tracker.stream("issues").yields(...batchesOf(12))
    const desk = reading(tracker)
    const { db } = desk.bench

    const first = await run(desk)
    const afterFirst = { cursor: readStream(db, ISSUES)?.cursor, reads: reads(desk.bench) }
    await run(desk)
    await run(desk)

    expect(first).toEqual({ done: 1, failed: 0 })
    expect(afterFirst).toEqual({ cursor: 5, reads: [waiting("issues", 0)] })
    expect(asked(tracker)).toEqual([
      ["issues", null],
      ["issues", 5],
      ["issues", 10]
    ])
    expect(storedEvents(db)).toHaveLength(12)
    expect(readStream(db, ISSUES)).toMatchObject({ cursor: 12, lastOkAt: after(0) })
    expect(reads(desk.bench)).toEqual([waiting("issues", 60_000)])
  })

  // The queue orders by the time alone: on a clock that stood still, the stream that asks for itself again would be taken first.
  test("a run that stopped at its fifth batch goes behind a stream that was due before it ended", async () => {
    const tracker = new ScriptedSource({ source: "linear" })
    tracker.stream("issues").yields({ pauseMs: 1 }, ...batchesOf(6))
    tracker.stream("comments").yields([comment("comment-1")])
    const desk = reading(tracker, ["issues", "comments"])

    const running = run(desk)
    await turns(desk, 1)
    desk.bench.clock.advance(1)
    await running
    const between = reads(desk.bench)
    await run(desk)
    await run(desk)

    expect(between).toEqual([waiting("comments", 0), waiting("issues", 1)])
    expect(asked(tracker)).toEqual([
      ["issues", null],
      ["comments", null],
      ["issues", 6]
    ])
  })

  test("the fifth batch that is also the last leaves the stream to its next run", async () => {
    const tracker = new ScriptedSource({ source: "linear" })
    tracker.stream("issues").yields(...batchesOf(5))
    const desk = reading(tracker)
    const { db } = desk.bench

    await run(desk)
    const afterFifth = { stream: readStream(db, ISSUES), reads: reads(desk.bench) }
    await run(desk)

    // A run that stops at its fifth batch cannot know that the source has no sixth.
    expect(afterFifth.stream).toMatchObject({ cursor: 5, lastOkAt: null })
    expect(afterFifth.reads).toEqual([waiting("issues", 0)])
    expect(asked(tracker)).toEqual([
      ["issues", null],
      ["issues", 5]
    ])
    expect(storedEvents(db)).toHaveLength(5)
    expect(readStream(db, ISSUES)).toMatchObject({ cursor: 5, lastOkAt: after(0) })
    expect(reads(desk.bench)).toEqual([waiting("issues", 60_000)])
  })

  test("stores a batch, then gives the event loop its turn before it asks the source for the next", async () => {
    const clock = new TurnHoldingClock(START + HOUR)
    const tracker = new ScriptedSource({ source: "linear" })
    tracker.stream("issues").yields(...batchesOf(3))
    const desk = deskOver(openTrackerBench(tracker, ["issues"], clock))
    queueStreams(desk.bench, OWN, ["issues"])
    const cursors: unknown[] = []

    const running = run(desk)
    for (let batch = 0; batch < 3; batch++) {
      await eventLoopTurn()
      cursors.push(readStream(desk.bench.db, ISSUES)?.cursor)
      clock.release()
    }

    expect(await running).toEqual({ done: 1, failed: 0 })
    expect(cursors).toEqual([1, 2, 3])
  })

  test("reads on after a batch stored 19,999 ms into the run, and stops after one stored at 20,000 ms", async () => {
    const within = new ScriptedSource({ source: "linear" })
    within.stream("issues").yields({ pauseMs: 19_999 }, ...batchesOf(3))
    const over = new ScriptedSource({ source: "linear" })
    over.stream("issues").yields({ pauseMs: 20_000 }, ...batchesOf(3))
    const early = reading(within)
    const late = reading(over)

    for (const [desk, pauseMs] of [
      [early, 19_999],
      [late, 20_000]
    ] as const) {
      const running = run(desk)
      await turns(desk, 1)
      desk.bench.clock.advance(pauseMs)
      await running
    }

    expect(readStream(early.bench.db, ISSUES)).toMatchObject({ cursor: 4, lastOkAt: after(19_999) })
    expect(reads(early.bench)).toEqual([waiting("issues", 19_999 + 60_000)])
    expect(readStream(late.bench.db, ISSUES)).toMatchObject({ cursor: 2, lastOkAt: null })
    expect(reads(late.bench)).toEqual([waiting("issues", 20_000)])
  })

  // No wait here lasts 20,000 ms: a run that counted from the batch before, and not from its own start, would read on both times.
  test("counts the 20,000 ms from the start of the run: after batches stored at 10,000 and 19,999 ms it reads on, after 10,000 and 20,000 ms it stops", async () => {
    const within = new ScriptedSource({ source: "linear" })
    within.stream("issues").yields({ pauseMs: 10_000 }, [issue("a")], { pauseMs: 9_999 }, [issue("b")], [issue("c")])
    const over = new ScriptedSource({ source: "linear" })
    over.stream("issues").yields({ pauseMs: 10_000 }, [issue("a")], { pauseMs: 10_000 }, [issue("b")], [issue("c")])
    const early = reading(within)
    const late = reading(over)
    const afterTheFirst: unknown[] = []

    for (const [desk, secondMs] of [
      [early, 9_999],
      [late, 10_000]
    ] as const) {
      const running = run(desk)
      await turns(desk, 1)
      desk.bench.clock.advance(10_000)
      await turns(desk, 2)
      afterTheFirst.push(readStream(desk.bench.db, ISSUES))
      desk.bench.clock.advance(secondMs)
      await running
    }

    const first = { cursor: 2, windowEnd: after(0), lastOkAt: null, lastError: null, updatedAt: after(10_000) }
    expect(afterTheFirst).toEqual([first, first])
    expect(readStream(early.bench.db, ISSUES)).toMatchObject({ cursor: 5, lastOkAt: after(19_999) })
    expect(reads(early.bench)).toEqual([waiting("issues", 19_999 + 60_000)])
    expect(readStream(late.bench.db, ISSUES)).toMatchObject({ cursor: 4, lastOkAt: null })
    expect(reads(late.bench)).toEqual([waiting("issues", 20_000)])
  })

  test("does not cut a request that is under way when 20,000 ms have passed", async () => {
    const tracker = new ScriptedSource({ source: "linear" })
    tracker.stream("issues").yields([issue("a")], { pauseMs: 29_999 }, [issue("b")], [issue("c")])
    const desk = reading(tracker)
    const { db, clock } = desk.bench

    const running = run(desk)
    await turns(desk, 2)
    clock.advance(29_998)
    await turns(desk, 1)
    const underWay = readStream(db, ISSUES)?.cursor
    clock.advance(1)
    const summary = await running

    expect(underWay).toBe(1)
    expect(summary).toEqual({ done: 1, failed: 0 })
    // The batch that request brought is stored, in the window the run began with, and the run is over only then.
    expect(readStream(db, ISSUES)).toEqual({ cursor: 3, windowEnd: after(0), lastOkAt: null, lastError: null, updatedAt: after(29_999) })
    expect(reads(desk.bench)).toEqual([waiting("issues", 29_999)])
  })

  test("a stream read to the end of its window is current: its window and the moment are stored, and it is read again after the source's pollSeconds", async () => {
    const tracker = new ScriptedSource({ source: "linear" })
    tracker.stream("issues").yields({ pauseMs: 1_000 }, [issue("a")])
    const unhurried = new ScriptedSource({ source: "linear", capabilities: { pollSeconds: 120 } })
    unhurried.stream("issues").yields([issue("a")])
    const desk = reading(tracker)
    const other = reading(unhurried)
    const { db, clock } = desk.bench

    const running = run(desk)
    await turns(desk, 1)
    clock.advance(1_000)
    const summary = await running
    await run(other)

    expect(summary).toEqual({ done: 1, failed: 0 })
    // The window ended as the run began, and the stream is current as of the run's end: the wait is counted from there.
    expect(tracker.calls).toMatchObject([{ method: "sync", stream: "issues", cursor: null, window: { end: after(0) } }])
    expect(readStream(db, ISSUES)).toEqual({
      cursor: 2,
      windowEnd: after(0),
      lastOkAt: after(1_000),
      lastError: null,
      updatedAt: after(1_000)
    })
    expect(reads(desk.bench)).toEqual([waiting("issues", 1_000 + 60_000)])
    expect(reads(other.bench)).toEqual([waiting("issues", 120_000)])
  })

  test("tells how far each stored batch says the stream's first read has got, and forgets that read once a run reaches the window", async () => {
    const tracker = new ScriptedSource({ source: "linear" })
    const told = (done: number): ScriptedBatch => ({ events: [issue(`i${done}`)], progress: { done, total: 7 } })
    tracker.stream("issues").yields(...[1, 2, 3, 4, 5, 6].map(told), [issue("last")])
    const desk = reading(tracker)

    await run(desk)
    const midway = desk.seams.firstReads.of(ISSUES)
    await run(desk)

    expect(midway).toEqual({ halted: false, progress: { done: 5, total: 7 }, leftMs: null })
    expect(desk.seams.firstReads.of(ISSUES)).toBeUndefined()
  })

  test("tells that a stream's read halted where its source refused the stream, and not where it was only limited", async () => {
    const [refused, limited] = [new ScriptedSource({ source: "linear" }), new ScriptedSource({ source: "linear" })]
    const first = { events: [issue("a")], progress: { done: 1, total: 4 } }
    refused.stream("issues").yields(first, { fail: new ForbiddenError() })
    limited.stream("issues").yields(first, { fail: new RateLimitedError(null) })
    const desks = [reading(refused), reading(limited)]

    for (const desk of desks) await run(desk)

    expect(desks.map(({ seams }) => seams.firstReads.of(ISSUES))).toEqual([
      { halted: true },
      { halted: false, progress: { done: 1, total: 4 }, leftMs: null }
    ])
  })

  test("a stream with nothing new is current too", async () => {
    const tracker = new ScriptedSource({ source: "linear" })
    tracker.stream("issues").yields([issue("a")])
    const desk = reading(tracker)
    const { db, clock } = desk.bench
    await run(desk)
    clock.advance(60_000)

    const summary = await run(desk)

    expect(summary).toEqual({ done: 1, failed: 0 })
    expect(asked(tracker)).toEqual([
      ["issues", null],
      ["issues", 1]
    ])
    expect(readStream(db, ISSUES)).toEqual({
      cursor: 1,
      windowEnd: after(60_000),
      lastOkAt: after(60_000),
      lastError: null,
      updatedAt: after(60_000)
    })
    expect(reads(desk.bench)).toEqual([waiting("issues", 120_000)])
    expect(desk.bench.logger.records).toStrictEqual([runRecord("current", { batches: 1, inserted: 1 }), runRecord("current")])
  })

  test("a limit that names no time holds the account for 60,000 ms", async () => {
    const tracker = new ScriptedSource({ source: "linear" })
    tracker.stream("issues").yields({ pauseMs: 250 }, [issue("a")], { fail: new RateLimitedError(null, "requests") }, [issue("b")])
    const desk = reading(tracker)
    const { db, clock } = desk.bench

    const running = run(desk)
    await turns(desk, 1)
    clock.advance(250)
    const limited = await running
    const held = { limits: rows(db, "sync_limit"), reads: reads(desk.bench) }
    // Somebody asks for the stream at once, as a start, a wake and "read again" do: the job is due, and the limit stands.
    queueStreams(desk.bench, OWN, ["issues"])
    clock.advance(59_999)
    const early = await run(desk)
    const stillHeld = {
      asked: asked(tracker).length,
      built: tracker.builds.length,
      limits: rows(db, "sync_limit"),
      reads: reads(desk.bench)
    }
    clock.advance(1)
    const onTime = await run(desk)

    expect([limited, early, onTime]).toEqual(Array(3).fill({ done: 1, failed: 0 }))
    // Counted from the moment the source said so, 250 ms into the run.
    expect(held.limits).toEqual([{ account_id: OWN, resource: "requests", limited_until: after(60_250), updated_at: after(250) }])
    expect(held.reads).toEqual([waiting("issues", 60_250)])
    expect(stillHeld).toEqual({ asked: 1, built: 1, limits: held.limits, reads: [waiting("issues", 60_250)] })
    expect(asked(tracker)).toEqual([
      ["issues", null],
      ["issues", 2]
    ])
    expect(rows(db, "sync_limit")).toEqual([])
    expect(readStream(db, ISSUES)).toMatchObject({ cursor: 4, lastOkAt: after(60_250), lastError: null })
    expect(outcomes(desk.bench)).toEqual(["limited", "current"])
  })

  test("a limit that names a time holds until then, and one that names a time 86,400,001 ms on waits 60,000 ms", async () => {
    const tracker = new ScriptedSource({ source: "linear" })
    const retryAt = START + HOUR + 10 * MINUTE
    tracker.stream("issues").yields({ fail: new RateLimitedError(retryAt) }, { fail: new RateLimitedError(retryAt + DAY + 1) })
    const desk = reading(tracker)
    const { db, clock } = desk.bench

    await run(desk)
    const named = { limits: rows(db, "sync_limit"), reads: reads(desk.bench) }
    clock.advance(10 * MINUTE)
    await run(desk)

    // A budget nobody named is kept under the empty text.
    expect(named.limits).toEqual([{ account_id: OWN, resource: "", limited_until: after(10 * MINUTE), updated_at: after(0) }])
    expect(named.reads).toEqual([waiting("issues", 10 * MINUTE)])
    expect(rows(db, "sync_limit")).toEqual([
      { account_id: OWN, resource: "", limited_until: after(10 * MINUTE + 60_000), updated_at: after(10 * MINUTE) }
    ])
    expect(reads(desk.bench)).toEqual([waiting("issues", 10 * MINUTE + 60_000)])
  })

  test("a limit one stream met holds the account's other streams", async () => {
    const tracker = new ScriptedSource({ source: "linear" })
    tracker.stream("issues").yields({ fail: new RateLimitedError(null) })
    tracker.stream("comments").yields([comment("comment-1")])
    const desk = reading(tracker, ["issues", "comments"])
    const { db, clock } = desk.bench

    await run(desk)
    const other = await run(desk)
    const held = { asked: asked(tracker), built: tracker.builds.length, reads: reads(desk.bench), streams: rows(db, "sync_stream") }
    clock.advance(60_000)
    await run(desk)
    await run(desk)

    expect(other).toEqual({ done: 1, failed: 0 })
    expect(held).toEqual({
      asked: [["issues", null]],
      built: 1,
      reads: [waiting("comments", 60_000), waiting("issues", 60_000)],
      streams: []
    })
    // A run that asked nothing of a limited source is no run of a read: the log holds none of it.
    expect(outcomes(desk.bench)).toEqual(["limited", "current", "current"])
    expect(storedEvents(db).map((event) => event.objectId)).toEqual(["comment-1"])
  })

  test("a batch with resumeAt ends the run and queues it for that time, and writes nothing", async () => {
    const tracker = new ScriptedSource({ source: "linear" })
    tracker.stream("issues").yields([issue("a")], { events: [issue("b")], resumeAt: after(90_000) }, [issue("c")])
    const desk = reading(tracker)
    const { db } = desk.bench

    const summary = await run(desk)

    expect(summary).toEqual({ done: 1, failed: 0 })
    expect(storedEvents(db).map((event) => event.objectId)).toEqual(["a", "b"])
    expect(readStream(db, ISSUES)).toEqual({ cursor: 2, windowEnd: after(0), lastOkAt: null, lastError: null, updatedAt: after(0) })
    expect(reads(desk.bench)).toEqual([waiting("issues", 90_000)])
    expect(rows(db, "sync_limit")).toEqual([])
    expect(desk.bench.logger.records).toStrictEqual([runRecord("paced", { batches: 2, inserted: 2 })])
  })

  // The batch that asks for the pause meets a limit of the run too, which would have the stream asked again at once: the pause wins.
  test("a pause that the fifth batch of a run asks for is kept: the stream is queued for that time, and not at once", async () => {
    const tracker = new ScriptedSource({ source: "linear" })
    tracker.stream("issues").yields(...batchesOf(4), { events: [issue("issue-5")], resumeAt: after(90_000) }, [issue("issue-6")])
    const desk = reading(tracker)

    const summary = await run(desk)

    expect(summary).toEqual({ done: 1, failed: 0 })
    expect(desk.bench.logger.records).toStrictEqual([runRecord("paced", { batches: 5, inserted: 5 })])
    expect(reads(desk.bench)).toEqual([waiting("issues", 90_000)])
  })

  test("a pause that a batch stored 20,000 ms into the run asks for is kept too", async () => {
    const tracker = new ScriptedSource({ source: "linear" })
    tracker.stream("issues").yields({ pauseMs: 20_000 }, { events: [issue("a")], resumeAt: after(20_000 + 90_000) }, [issue("b")])
    const desk = reading(tracker)

    const running = run(desk)
    await turns(desk, 1)
    desk.bench.clock.advance(20_000)
    const summary = await running

    expect(summary).toEqual({ done: 1, failed: 0 })
    expect(desk.bench.logger.records).toStrictEqual([runRecord("paced", { batches: 1, inserted: 1, durationMs: 20_000 })])
    expect(reads(desk.bench)).toEqual([waiting("issues", 20_000 + 90_000)])
  })

  test("a pause that lies in the past is over at once, and one 86,400,001 ms on is cut to 86,400,000 ms", async () => {
    const behind = new ScriptedSource({ source: "linear" })
    behind.stream("issues").yields({ events: [issue("a")], resumeAt: after(-1) }, [issue("b")])
    const far = new ScriptedSource({ source: "linear" })
    far.stream("issues").yields({ events: [issue("a")], resumeAt: after(DAY + 1) }, [issue("b")])
    const past = reading(behind)
    const cut = reading(far)

    await run(past)
    await run(cut)

    expect([outcomes(past.bench), outcomes(cut.bench)]).toEqual([["paced"], ["paced"]])
    expect(reads(past.bench)).toEqual([waiting("issues", 0)])
    expect(reads(cut.bench)).toEqual([waiting("issues", DAY)])
  })

  test.each([
    ["90"],
    ["2026-13-01T00:00:00.000Z"],
    ["2026-10-10T25:00:00.000Z"],
    // Two of the right form that a calendar's arithmetic takes for another moment: for 2 March, and for the next day's first hour.
    ["2026-02-30T00:00:00.000Z"],
    ["2026-10-10T24:00:00.000Z"],
    // A moment, as it is written beyond the year 9999: every stored time has four digits to its year.
    ["+010000-01-01T00:00:00.000Z"]
  ])("a resumeAt of %s fails the run as invalid_batch and stores nothing of the batch", async (resumeAt) => {
    const tracker = new ScriptedSource({ source: "linear" })
    tracker.stream("issues").yields([issue("a")], { events: [issue("b")], resumeAt }, [issue("c")])
    const desk = reading(tracker)
    const { db } = desk.bench

    const summary = await run(desk)

    expect(summary).toEqual({ done: 0, failed: 1 })
    expect(storedEvents(db).map((event) => event.objectId)).toEqual(["a"])
    expect(readStream(db, ISSUES)).toEqual({
      cursor: 1,
      windowEnd: after(0),
      lastOkAt: null,
      lastError: "invalid_batch",
      updatedAt: after(0)
    })
    expect(reads(desk.bench)).toEqual([waiting("issues", 30_000, 1)])
    expect(outcomes(desk.bench)).toEqual([])
  })

  test("an unavailable source is tried again after 1 minute, then 5, then every 30, and after six in a row the stream is still polled", async () => {
    const tracker = new ScriptedSource({ source: "linear" })
    tracker.stream("issues").yields({ fail: new UnavailableError(), times: 6 }, [issue("a")])
    const desk = reading(tracker)
    const { db, clock } = desk.bench
    const rounds: unknown[] = []

    for (const waitMs of [60_000, 300_000, 1_800_000, 1_800_000, 1_800_000, 1_800_000]) {
      const ended = await run(desk)
      const [queued] = reads(desk.bench)
      const shown = standing(desk.bench).lastError
      clock.advance(waitMs - 1)
      const early = await run(desk)
      clock.advance(1)
      rounds.push({ ended, queued: [queued?.status, queued?.attempts], shown, early })
    }
    const afterSix = { asked: asked(tracker).length, ...standing(desk.bench) }
    const seventh = await run(desk)

    const round = { ended: { done: 1, failed: 0 }, queued: ["pending", 0], early: { done: 0, failed: 0 } }
    expect(rounds).toEqual([
      { ...round, shown: null },
      { ...round, shown: null },
      { ...round, shown: "unavailable" },
      { ...round, shown: "unavailable" },
      { ...round, shown: "unavailable" },
      { ...round, shown: "unavailable" }
    ])
    expect(afterSix).toEqual({ asked: 6, reconcile: false, unavailableRuns: 6, lastError: "unavailable" })
    expect(seventh).toEqual({ done: 1, failed: 0 })
    expect(storedEvents(db).map((event) => event.objectId)).toEqual(["a"])
    expect(standing(desk.bench)).toEqual({ reconcile: false, unavailableRuns: 0, lastError: null })
    expect(outcomes(desk.bench)).toEqual([...Array<string>(6).fill("unavailable"), "current"])
  })

  test("a run that stored a batch before its source went away counts as one more in the row", async () => {
    const tracker = new ScriptedSource({ source: "linear" })
    tracker.stream("issues").yields({ fail: new UnavailableError() }, [issue("a")], { fail: new UnavailableError() })
    const desk = reading(tracker)
    const { db, clock } = desk.bench

    await run(desk)
    clock.advance(60_000)
    await run(desk)

    expect(readStream(db, ISSUES)).toMatchObject({ cursor: 2, lastOkAt: null, lastError: null })
    expect(unavailableRuns(db)).toBe(2)
    expect(reads(desk.bench)).toEqual([waiting("issues", 60_000 + 300_000)])
  })

  // What a run stores of a source that was away is a row of such runs: every other end of a run that asked the source ends it.
  test.each<[RunOutcome["kind"], SyncStep[], string | null]>([
    ["more", batchesOf(5), null],
    ["paced", [{ events: [issue("b")], resumeAt: after(90_000) }], null],
    ["limited", [{ fail: new RateLimitedError(null) }], null],
    ["auth_failed", [{ fail: new AuthFailedError() }], null],
    ["blocked", [{ fail: new ForbiddenError() }], "forbidden"],
    ["cursor_expired", [{ fail: new CursorExpiredError() }], null]
  ])("a run that ends as %s ends a row of unavailable runs, and takes the error the row had shown", async (kind, steps, shown) => {
    const tracker = new ScriptedSource({ source: "linear" })
    tracker.stream("issues").yields([issue("a")], { fail: new UnavailableError(), times: 3 }, ...steps)
    const desk = reading(tracker)

    for (let away = 0; away < 3; away++) await run(desk, { ignoreDelays: true })
    const row = standing(desk.bench)
    await run(desk, { ignoreDelays: true })

    expect(row).toEqual({ reconcile: false, unavailableRuns: 3, lastError: "unavailable" })
    expect(outcomes(desk.bench)).toEqual(["unavailable", "unavailable", "unavailable", kind])
    expect(standing(desk.bench)).toMatchObject({ unavailableRuns: 0, lastError: shown })
  })

  test("a run that was handed no secret, and one that was called off, leave a row of unavailable runs as it stands", async () => {
    const tracker = new ScriptedSource({ source: "linear" })
    tracker.stream("issues").yields({ fail: new UnavailableError(), times: 3 }, { pauseMs: 1_000 })
    const desk = reading(tracker)
    const { secrets } = desk.bench.seams
    for (let away = 0; away < 3; away++) await run(desk, { ignoreDelays: true })
    const row = standing(desk.bench)

    secrets.set(OWN_TOKEN, null)
    await run(desk, { ignoreDelays: true })
    const unheld = standing(desk.bench)
    secrets.set(OWN_TOKEN, TRACKER_TOKEN)
    queueStreams(desk.bench, OWN, ["issues"])
    const running = run(desk)
    await turns(desk, 1)
    desk.stops.stop(OWN)
    await running

    expect(row).toEqual({ reconcile: false, unavailableRuns: 3, lastError: "unavailable" })
    expect(outcomes(desk.bench).slice(3)).toEqual(["secret_not_held", "stopped"])
    expect([unheld, standing(desk.bench)]).toEqual([row, row])
  })

  test("a credential that is not held writes nothing and queues nothing", async () => {
    const tracker = new ScriptedSource({ source: "linear" })
    tracker.stream("issues").yields([issue("a")])
    const desk = reading(tracker)
    const { db, seams, logger } = desk.bench
    seams.secrets.set(OWN_TOKEN, null)
    const before = rows(db, "source_account")

    const summary = await run(desk)

    expect(summary).toEqual({ done: 1, failed: 0 })
    expect([rows(db, "sync_stream"), rows(db, "sync_failure"), rows(db, "sync_limit"), rows(db, "job")]).toEqual([[], [], [], []])
    expect(rows(db, "source_account")).toEqual(before)
    expect(storedEvents(db)).toEqual([])
    expect([desk.erased, desk.changed]).toEqual([[], []])
    // Neither a failure nor a warning: the one record says that the run was handed no secret.
    expect(logger.records).toStrictEqual([runRecord("secret_not_held")])
  })

  test("a refused credential is stored as the account's check problem, told once, and not tried again", async () => {
    const tracker = new ScriptedSource({ source: "linear" })
    tracker.stream("issues").yields({ pauseMs: 1_000 }, { fail: new AuthFailedError(), times: Infinity })
    const desk = reading(tracker)
    const { db, clock } = desk.bench
    const jobs = () => db.all("SELECT kind, status, run_at AS runAt FROM job ORDER BY kind")

    const running = run(desk)
    await turns(desk, 1)
    clock.advance(1_000)
    const summary = await running
    const refused = { state: readAccountState(db, OWN), changed: [...desk.changed], jobs: jobs() }
    queueStreams(desk.bench, OWN, ["issues"])
    const again = await run(desk)

    expect([summary, again]).toEqual([
      { done: 1, failed: 0 },
      { done: 1, failed: 0 }
    ])
    // Dated by the run's end, and who the account acts as is what it was: the source said only that it refuses the credential.
    expect(refused.state).toEqual({
      managed: true,
      configured: true,
      streams: ["issues"],
      identity: SCRIPTED_PERSON,
      check: { at: after(1_000), error: null, answer: { problem: "auth_failed", missing: [], containers: [], expiresAt: null } }
    })
    expect(refused.changed).toEqual([OWN])
    // No read is left. The answer before named a container, which the empty one erases: the log's emptying is asked for with it.
    expect(refused.jobs).toEqual([{ kind: "truncate-log", status: "pending", runAt: after(1_000 + 2_000) }])
    expect([asked(tracker).length, tracker.builds.length]).toEqual([1, 1])
    expect(desk.changed).toEqual([OWN])
    expect(reads(desk.bench)).toEqual([])
    expect(rows(db, "sync_stream")).toEqual([])
    expect(outcomes(desk.bench)).toEqual(["auth_failed"])
  })

  test("an account whose check ended as other_identity is not read, also after a later check that could not be made", async () => {
    const tracker = new ScriptedSource({ source: "linear" })
    tracker.stream("issues").yields([issue("a")])
    const desk = reading(tracker)
    const { db } = desk.bench
    const askedBy: number[] = []

    saveCheckError(db, OWN, { error: OTHER_IDENTITY, at: after(0) })
    await run(desk)
    askedBy.push(tracker.builds.length)
    saveCheckError(db, OWN, { error: "unavailable", at: after(0) })
    queueStreams(desk.bench, OWN, ["issues"])
    await run(desk)
    askedBy.push(tracker.builds.length)
    const unread = { reads: reads(desk.bench), streams: rows(db, "sync_stream"), records: [...desk.bench.logger.records] }
    // Only an answer of the source ends it.
    saveCheckAnswer(db, OWN, { at: after(0), identity: SCRIPTED_PERSON, answer: PASSED })
    queueStreams(desk.bench, OWN, ["issues"])
    await run(desk)
    askedBy.push(tracker.builds.length)

    expect(askedBy).toEqual([0, 0, 1])
    expect(unread).toEqual({ reads: [], streams: [], records: [] })
    expect(asked(tracker)).toEqual([["issues", null]])
    expect(readStream(db, ISSUES)).toMatchObject({ cursor: 1, lastOkAt: after(0) })
  })

  // Only a refusal and another identity keep an account unread: what a check could not learn, or found missing, does not.
  test.each<[string, (db: Db) => void]>([
    ["could not be made", (db) => saveCheckError(db, OWN, { error: "unavailable", at: after(0) })],
    [
      "found a permission missing",
      (db) => {
        const answer: CheckAnswer = { ...PASSED, problem: "forbidden", missing: ["issues:read"] }
        saveCheckAnswer(db, OWN, { at: after(0), identity: SCRIPTED_PERSON, answer })
      }
    ]
  ])("an account whose last check %s is read all the same", async (_what, check) => {
    const tracker = new ScriptedSource({ source: "linear" })
    tracker.stream("issues").yields([issue("a")])
    const desk = reading(tracker)
    const { db } = desk.bench
    check(db)
    const before = readAccountState(db, OWN)

    const summary = await run(desk)

    expect(summary).toEqual({ done: 1, failed: 0 })
    expect(asked(tracker)).toEqual([["issues", null]])
    expect(readStream(db, ISSUES)).toMatchObject({ cursor: 1, lastOkAt: after(0), lastError: null })
    expect(readAccountState(db, OWN)).toEqual(before)
  })

  test.each<[string, Error, { path?: string }]>([
    ["forbidden", new ForbiddenError(), {}],
    ["stream_gone", new StreamGoneError(), {}],
    ["schema_drift", new SchemaDriftError("data.issues.nodes.3.title"), { path: "data.issues.nodes.3.title" }]
  ])("%s is the stream's error, and the run asks for no next one", async (code, fail, where) => {
    const tracker = new ScriptedSource({ source: "linear" })
    tracker.stream("issues").yields([issue("a")], { fail, times: Infinity })
    const desk = reading(tracker)
    const { db, logger } = desk.bench

    const summary = await run(desk)

    expect(summary).toEqual({ done: 1, failed: 0 })
    expect(readStream(db, ISSUES)).toEqual({ cursor: 1, windowEnd: after(0), lastOkAt: null, lastError: code, updatedAt: after(0) })
    expect(reads(desk.bench)).toEqual([])
    // Where a reply did not fit is said in the schema's own keys and positions, and in the log alone: the stream shows the code.
    expect(logger.records).toStrictEqual([runRecord("blocked", { batches: 1, inserted: 1, ...where })])
  })

  test("a reply said not to fit at what is no path is the stream's error all the same, and the run's record tells no path", async () => {
    const tracker = new ScriptedSource({ source: "linear" })
    const drift = new SchemaDriftError("data.issues.nodes.0.title: Zebrafinch quorum meets in the vault")
    tracker.stream("issues").yields({ fail: drift, times: Infinity })
    const desk = reading(tracker)
    const { db, logger } = desk.bench

    const summary = await run(desk)

    expect(summary).toEqual({ done: 1, failed: 0 })
    expect(readStream(db, ISSUES)).toMatchObject({ lastOkAt: null, lastError: "schema_drift" })
    expect(reads(desk.bench)).toEqual([])
    expect(logger.records).toStrictEqual([runRecord("blocked")])
    logger.assertNoContent(["Zebrafinch", "vault"])
  })

  test.each<[string, Error]>([
    ["forbidden", new ForbiddenError()],
    ["stream_gone", new StreamGoneError()]
  ])("a run refused as %s marks the stream's block beside its error", async (code, fail) => {
    const tracker = new ScriptedSource({ source: "linear" })
    tracker.stream("issues").yields([issue("a")], { fail, times: Infinity })
    const desk = reading(tracker)
    const { db } = desk.bench

    const summary = await run(desk)

    expect(summary).toEqual({ done: 1, failed: 0 })
    expect([readStream(db, ISSUES)?.lastError, streamBlockedBy(db, ISSUES)]).toEqual([code, code])
  })

  // A reply that did not fit, or a cursor that expired, says nothing of whether the stream may still be asked: neither marks it.
  test.each<[string, SyncStep, RunOutcome["kind"], string | null]>([
    ["blocked as schema_drift", { fail: new SchemaDriftError("data.issues.nodes.0.id") }, "blocked", "schema_drift"],
    ["blocked as cursor_expired, in a read from the start", { fail: new CursorExpiredError() }, "blocked", "cursor_expired"],
    ["limited", { fail: new RateLimitedError(null) }, "limited", null],
    ["unavailable", { fail: new UnavailableError() }, "unavailable", null],
    ["auth_failed", { fail: new AuthFailedError() }, "auth_failed", null]
  ])("a run that ends %s marks no block", async (_end, step, kind, shown) => {
    const tracker = new ScriptedSource({ source: "linear" })
    tracker.stream("issues").yields(step)
    const desk = reading(tracker)
    const { db } = desk.bench

    const summary = await run(desk)

    expect(summary).toEqual({ done: 1, failed: 0 })
    expect(outcomes(desk.bench)).toEqual([kind])
    expect([readStream(db, ISSUES)?.lastError ?? null, streamBlockedBy(db, ISSUES)]).toEqual([shown, null])
  })

  test("the block outlasts three unavailable runs and a limited one, which change the stream's error, and goes with the run that reaches the window's end", async () => {
    const tracker = new ScriptedSource({ source: "linear" })
    tracker
      .stream("issues")
      .yields({ fail: new ForbiddenError() }, { fail: new UnavailableError(), times: 3 })
      .yields({ fail: new RateLimitedError(null) }, [issue("a")])
    const desk = reading(tracker)
    const { db, clock } = desk.bench
    const seen: unknown[] = []
    const look = (): void => void seen.push([readStream(db, ISSUES)?.lastError, streamBlockedBy(db, ISSUES)])

    await run(desk)
    look()
    // What the end of the account's next check asks for: the source is then away three times, and limits the fourth read.
    queueStreams(desk.bench, OWN, ["issues"])
    for (let away = 0; away < 4; away++) {
      await run(desk, { ignoreDelays: true })
      look()
    }
    const lastOkAt = readStream(db, ISSUES)?.lastOkAt
    clock.advance(60_000)
    await run(desk)
    look()

    expect(outcomes(desk.bench)).toEqual(["blocked", "unavailable", "unavailable", "unavailable", "limited", "current"])
    // Read from the stream's error, the block would have ended with the fourth run, though no read had ended well.
    expect(seen).toEqual([
      ["forbidden", "forbidden"],
      ["forbidden", "forbidden"],
      ["forbidden", "forbidden"],
      ["unavailable", "forbidden"],
      [null, "forbidden"],
      [null, null]
    ])
    expect([lastOkAt, readStream(db, ISSUES)?.lastOkAt]).toEqual([null, after(60_000)])
  })

  test("a failure thrown out of a read leaves the block as it was", async () => {
    const tracker = new ScriptedSource({ source: "linear" })
    tracker.stream("issues").yields({ fail: new ForbiddenError() }, { fail: new TypeError("made up") }, [issue("a")])
    const desk = reading(tracker)
    const { db } = desk.bench
    await run(desk)
    queueStreams(desk.bench, OWN, ["issues"])

    const summary = await run(desk)

    expect(summary).toEqual({ done: 0, failed: 1 })
    expect([readStream(db, ISSUES)?.lastError, streamBlockedBy(db, ISSUES)]).toEqual(["TypeError", "forbidden"])
  })

  test("a run that reaches its window's end asks for the re-read of a stream that stood blocked, in its transaction, and of no other", async () => {
    const tracker = new ScriptedSource({ source: "linear" })
    tracker.stream("issues").yields([issue("a")])
    tracker.stream("comments").yields([comment("c", { parentId: "a" })])
    const desk = reading(tracker, ["comments", "issues"])
    const { db } = desk.bench
    // Marked as a refused run marks it, with no error beside: what is read is the block.
    markStreamBlocked(db, ISSUES, { code: "forbidden", at: after(0) })
    const refusedTracker = new ScriptedSource({ source: "linear" })
    refusedTracker.stream("issues").yields([issue("a")])
    const refused = reading(refusedTracker)
    markStreamBlocked(refused.bench.db, ISSUES, { code: "forbidden", at: after(0) })
    // Refuses the statement that makes a running job pending again, which alone names the time the job was asked for.
    refused.bench.db.exec("CREATE TRIGGER refuse BEFORE UPDATE OF created_at ON job BEGIN SELECT RAISE(ABORT, 'refused by the test'); END")

    const summaries = [await run(desk), await run(desk), await run(refused)]

    expect(summaries).toEqual([
      { done: 1, failed: 0 },
      { done: 1, failed: 0 },
      { done: 0, failed: 1 }
    ])
    expect(outcomes(desk.bench)).toEqual(["current", "current"])
    // Due at once for the stream that stood blocked, and for no other stream that was read to its end.
    expect(rereads(desk.bench)).toEqual([waiting("issues", 0)])
    expect(streamBlockedBy(db, ISSUES)).toBeNull()
    // Stored without the run's end, the request would leave a re-read of a stream that is blocked still.
    expect(rereads(refused.bench)).toEqual([])
    expect(streamBlockedBy(refused.bench.db, ISSUES)).toBe("forbidden")
  })

  test("a cursor the source no longer takes is cleared, and the stream is read from its start at once, marked reconcile", async () => {
    const tracker = new ScriptedSource({ source: "linear" })
    tracker.stream("issues").yields([issue("a")])
    const desk = reading(tracker)
    const { db, clock } = desk.bench
    await run(desk)
    tracker.stream("issues").yields({ fail: new CursorExpiredError() }, [issue("b")])
    clock.advance(60_000)

    const expired = await run(desk)
    const cleared = { stream: readStream(db, ISSUES), ...standing(desk.bench), reads: reads(desk.bench) }
    await run(desk)

    expect(expired).toEqual({ done: 1, failed: 0 })
    expect(cleared.stream).toMatchObject({ cursor: null, lastOkAt: after(0), updatedAt: after(60_000) })
    expect(cleared).toMatchObject({ reconcile: true, lastError: null, reads: [waiting("issues", 60_000)] })
    expect(asked(tracker)).toEqual([
      ["issues", null],
      ["issues", 1],
      ["issues", null]
    ])
    // What the log holds already stays as it was read; only what the read from the start brings is marked.
    expect(db.all("SELECT object_id AS objectId, via FROM source_event ORDER BY seq")).toEqual([
      { objectId: "a", via: "poll" },
      { objectId: "b", via: "reconcile" }
    ])
    expect(standing(desk.bench)).toEqual({ reconcile: false, unavailableRuns: 0, lastError: null })
    expect(readStream(db, ISSUES)).toMatchObject({ cursor: 3, lastOkAt: after(60_000) })
    expect(outcomes(desk.bench)).toEqual(["current", "cursor_expired", "current"])
  })

  // The mark is the stream's and not the run's: the run that goes on from a cursor reads on in the read from the start.
  test("a read from the start that takes two runs marks what each of them stores, and the mark ends only with the second", async () => {
    const tracker = new ScriptedSource({ source: "linear" })
    tracker.stream("issues").yields([issue("a")])
    const desk = reading(tracker)
    const { db, clock } = desk.bench
    await run(desk)
    tracker.stream("issues").yields({ fail: new CursorExpiredError() }, ...batchesOf(6))
    clock.advance(60_000)

    await run(desk)
    await run(desk)
    const between = { cursor: readStream(db, ISSUES)?.cursor, reconcile: standing(desk.bench).reconcile, reads: reads(desk.bench) }
    await run(desk)

    // The first run from the start stored five batches, the issue the log held and four new ones, and went back into the queue.
    expect(between).toEqual({ cursor: 6, reconcile: true, reads: [waiting("issues", 60_000)] })
    expect(asked(tracker)).toEqual([
      ["issues", null],
      ["issues", 1],
      ["issues", null],
      ["issues", 6]
    ])
    expect(db.all("SELECT object_id AS objectId, via FROM source_event ORDER BY seq")).toEqual([
      { objectId: "a", via: "poll" },
      ...Array.from({ length: 6 }, (_, index) => ({ objectId: `issue-${index + 1}`, via: "reconcile" }))
    ])
    expect(standing(desk.bench).reconcile).toBe(false)
    expect(outcomes(desk.bench)).toEqual(["current", "cursor_expired", "more", "current"])
  })

  test("a cursor that expires in a read from the start is the stream's error, and the run asks for no next one", async () => {
    const tracker = new ScriptedSource({ source: "linear" })
    tracker.stream("issues").yields([issue("a")], { fail: new CursorExpiredError(), times: Infinity })
    const desk = reading(tracker)
    const { db } = desk.bench
    const left = () => ({ stream: readStream(db, ISSUES), ...standing(desk.bench), reads: reads(desk.bench) })

    const summary = await run(desk)
    const first = left()
    // What follows every check: the stream is asked for again.
    queueStreams(desk.bench, OWN, ["issues"])
    const again = await run(desk)

    expect([summary, again]).toEqual([
      { done: 1, failed: 0 },
      { done: 1, failed: 0 }
    ])
    expect(first.stream).toEqual({ cursor: null, windowEnd: after(0), lastOkAt: null, lastError: "cursor_expired", updatedAt: after(0) })
    expect(first).toMatchObject({ reconcile: true, reads: [] })
    expect(left()).toEqual(first)
    // Two reads, each from the start: a source whose cursors always expire is not asked over and over.
    expect(asked(tracker)).toEqual([
      ["issues", null],
      ["issues", null]
    ])
    expect(outcomes(desk.bench)).toEqual(["blocked", "blocked"])
  })

  test("a cursor that expires again in a later run of the read from the start is the stream's error, and the run asks for no next one", async () => {
    const tracker = new ScriptedSource({ source: "linear" })
    tracker.stream("issues").yields([issue("a")])
    const desk = reading(tracker)
    const { db, clock } = desk.bench
    await run(desk)
    tracker.stream("issues").yields({ fail: new CursorExpiredError() }, [issue("b")], [issue("c")], [issue("d")], [issue("e")], {
      fail: new CursorExpiredError()
    })
    clock.advance(60_000)

    await run(desk)
    await run(desk)
    const fromTheStart = { stream: readStream(db, ISSUES), ...standing(desk.bench), reads: reads(desk.bench) }
    const summary = await run(desk)

    // The read from the start stored its five batches and went back into the queue, still marked.
    expect(fromTheStart.stream).toMatchObject({ cursor: 6, lastError: null })
    expect(fromTheStart).toMatchObject({ reconcile: true, reads: [waiting("issues", 60_000)] })
    expect(summary).toEqual({ done: 1, failed: 0 })
    expect(asked(tracker)).toEqual([
      ["issues", null],
      ["issues", 1],
      ["issues", null],
      ["issues", 6]
    ])
    expect(readStream(db, ISSUES)).toMatchObject({ cursor: null, lastError: "cursor_expired" })
    expect(standing(desk.bench).reconcile).toBe(true)
    expect(reads(desk.bench)).toEqual([])
    expect(outcomes(desk.bench)).toEqual(["current", "cursor_expired", "more", "blocked"])
  })

  test("anything else thrown is the stream's error and the queue's to try again", async () => {
    const tracker = new ScriptedSource({ source: "linear" })
    tracker.stream("issues").yields({ fail: new TypeError("made up"), times: 2 }, [issue("a")])
    const desk = reading(tracker)
    const { db, clock, logger } = desk.bench
    const tries: unknown[] = []

    for (const waitMs of [30_000, 120_000]) {
      tries.push({ summary: await run(desk), stream: readStream(db, ISSUES), reads: reads(desk.bench) })
      clock.advance(waitMs)
    }
    const summary = await run(desk)

    const failed = { cursor: null, windowEnd: null, lastOkAt: null, lastError: "TypeError" }
    expect(tries).toEqual([
      { summary: { done: 0, failed: 1 }, stream: { ...failed, updatedAt: after(0) }, reads: [waiting("issues", 30_000, 1)] },
      { summary: { done: 0, failed: 1 }, stream: { ...failed, updatedAt: after(30_000) }, reads: [waiting("issues", 30_000 + 120_000, 2)] }
    ])
    expect(summary).toEqual({ done: 1, failed: 0 })
    // The run that ended well ends the row of failed tries, though the job lives on.
    expect(reads(desk.bench)).toEqual([waiting("issues", 150_000 + 60_000)])
    expect(readStream(db, ISSUES)).toMatchObject({ cursor: 2, lastOkAt: after(150_000), lastError: null })
    expect(logger.records.map(({ scope, event }) => [scope, event])).toEqual([
      ["jobs", "job_failed"],
      ["jobs", "job_failed"],
      ["ingest", "sync_run"]
    ])
    logger.assertNoContent(["made up"])
  })

  // An account's source may lose its connector with a release: the run fails before it has asked anything.
  test("a source that has no connector fails the run as not_found", async () => {
    const tracker = new ScriptedSource({ source: "linear" })
    tracker.stream("issues").yields([issue("a")])
    const desk = reading(tracker)
    const { db } = desk.bench
    db.run("UPDATE source_account SET source = 'quollbase' WHERE id = ?", OWN)

    const summary = await run(desk)

    expect(summary).toEqual({ done: 0, failed: 1 })
    expect(tracker.builds).toEqual([])
    expect(readStream(db, ISSUES)).toEqual({ cursor: null, windowEnd: null, lastOkAt: null, lastError: "not_found", updatedAt: after(0) })
    expect(reads(desk.bench)).toEqual([waiting("issues", 30_000, 1)])
  })

  test("tells of the answers a batch erased, batch by batch", async () => {
    const tracker = new ScriptedSource({ source: "linear" })
    tracker.stream("issues").yields([issue("issue-1"), issue("issue-2")])
    const desk = reading(tracker)
    const { db, clock } = desk.bench
    await run(desk)
    for (const [id, objectId] of [
      ["answer-1", "issue-1"],
      ["answer-2", "issue-2"]
    ] as const) {
      insertAnswer(db, {
        id,
        meetingId: null,
        askedAt: after(0),
        trigger: "typed",
        question: "Who rotates the keys?",
        promptVersion: "made-up"
      })
      finishAnswer(db, id, {
        state: "cited",
        reason: null,
        text: "Theo Brandt rotates the keys [E1]",
        lines: null,
        checkVersion: null,
        timings: { retrievalMs: 35, firstTextMs: 480, firstLineMs: 515, firstConfirmedMs: null, totalMs: 650 },
        citations: [],
        objects: [{ accountId: OWN, source: "linear", objectId }]
      })
    }
    tracker
      .stream("issues")
      .yields([removal("tombstone", issue("issue-1"), at(1))], [issue("issue-3")], [removal("tombstone", issue("issue-2"), at(2))])
    clock.advance(60_000)

    const before = [...desk.erased]
    await run(desk)

    expect(before).toEqual([])
    // Once for each batch that erased an answer, and never for the one between them, which erased none.
    expect(desk.erased).toEqual([["answer-1"], ["answer-2"]])
    expect(["answer-1", "answer-2"].map((id) => readAnswer(db, id)?.text)).toEqual([null, null])
  })

  // A run tells of them before it looks at its limits: the batch that brought the deletion may be the one the run ends at.
  test.each<[string, SyncStep[], number, RunOutcome["kind"]]>([
    ["asks for a pause", [{ events: [removal("tombstone", issue("a"), at(1))], resumeAt: after(150_000) }, [issue("b")]], 0, "paced"],
    ["is the fifth of its run", [...batchesOf(4), [removal("tombstone", issue("a"), at(1))], [issue("b")]], 0, "more"],
    ["is stored 20,000 ms into its run", [{ pauseMs: 20_000 }, [removal("tombstone", issue("a"), at(1))], [issue("b")]], 20_000, "more"]
  ])("tells of the answers erased and then of the facts changed by a batch that %s", async (_what, steps, waitMs, ended) => {
    const tracker = new ScriptedSource({ source: "linear" })
    tracker.stream("issues").yields([issue("a")])
    const desk = reading(tracker)
    const { db, clock } = desk.bench
    await run(desk)
    insertAnswer(db, {
      id: "answer-1",
      meetingId: null,
      askedAt: after(0),
      trigger: "typed",
      question: "Who rotates the keys?",
      promptVersion: "made-up"
    })
    finishAnswer(db, "answer-1", {
      state: "cited",
      reason: null,
      text: "Theo Brandt rotates the keys [E1]",
      lines: null,
      checkVersion: null,
      timings: { retrievalMs: 35, firstTextMs: 480, firstLineMs: 515, firstConfirmedMs: null, totalMs: 650 },
      citations: [],
      objects: [{ accountId: OWN, source: "linear", objectId: "a" }]
    })
    tracker.stream("issues").yields(...steps)
    clock.advance(60_000)

    const running = run(desk)
    await turns(desk, 1)
    clock.advance(waitMs)
    await running

    // The run read nothing after that batch.
    expect(outcomes(desk.bench)).toEqual(["current", ended])
    expect(storedEvents(db).map((event) => event.objectId)).not.toContain("b")
    expect(readAnswer(db, "answer-1")?.text).toBeNull()
    expect(desk.told).toEqual([
      ["answers", ["answer-1"]],
      ["facts", [entityIdOf({ accountId: OWN, source: "linear", objectId: "a" })]]
    ])
  })

  test("a run tells whose facts a deletion changed after the batch that stored it, and nothing for a batch that changed none", async () => {
    const tracker = new ScriptedSource({ source: "linear" })
    tracker.stream("issues").yields([issue("a")])
    const desk = reading(tracker)
    const { db, clock } = desk.bench
    await run(desk)
    await drain(desk.bench, factDerivationHandlers(desk.bench), { ignoreDelays: true })
    const claimed = db.all("SELECT DISTINCT object_id AS objectId FROM claim WHERE predicate = 'status'")
    const before = [...desk.factsChanged]
    tracker.stream("issues").yields([removal("tombstone", issue("a"), at(1))])
    clock.advance(60_000)

    await run(desk)

    expect(claimed).toEqual([{ objectId: "a" }])
    expect(before).toEqual([])
    expect(desk.factsChanged).toEqual([[entityIdOf({ accountId: OWN, source: "linear", objectId: "a" })]])
  })

  test("a batch that deletes two items tells once, with the subjects of both in order", async () => {
    const tracker = new ScriptedSource({ source: "linear" })
    tracker.stream("issues").yields([issue("a"), issue("b")])
    const desk = reading(tracker)
    const { db, clock } = desk.bench
    await run(desk)
    await drain(desk.bench, factDerivationHandlers(desk.bench), { ignoreDelays: true })
    const claimed = db.all("SELECT DISTINCT object_id AS objectId FROM claim WHERE predicate = 'status' ORDER BY object_id")
    tracker.stream("issues").yields([removal("tombstone", issue("b"), at(1)), removal("tombstone", issue("a"), at(1))])
    clock.advance(60_000)

    await run(desk)

    const subjects = ["a", "b"].map((objectId) => entityIdOf({ accountId: OWN, source: "linear", objectId }))
    expect(claimed).toEqual([{ objectId: "a" }, { objectId: "b" }])
    expect(desk.factsChanged).toEqual([subjects.toSorted()])
  })

  test("a run tells whose facts its deletions changed batch by batch, and nothing for a batch between two of them that changed none", async () => {
    const tracker = new ScriptedSource({ source: "linear" })
    tracker.stream("issues").yields([issue("a"), issue("b")])
    const desk = reading(tracker)
    const { clock } = desk.bench
    await run(desk)
    await drain(desk.bench, factDerivationHandlers(desk.bench), { ignoreDelays: true })
    tracker.stream("issues").yields([removal("tombstone", issue("a"), at(1))], [issue("c")], [removal("tombstone", issue("b"), at(2))])
    clock.advance(60_000)

    await run(desk)

    const [a, b] = ["a", "b"].map((objectId) => entityIdOf({ accountId: OWN, source: "linear", objectId }))
    // One run read the three batches.
    expect(outcomes(desk.bench)).toEqual(["current", "current"])
    expect(desk.factsChanged).toEqual([[a], [b]])
  })

  test("a read that is called off ends with no failure recorded and nothing queued", async () => {
    const tracker = new ScriptedSource({ source: "linear" })
    tracker.stream("issues").yields([issue("a")], { pauseMs: 5_000 }, [issue("b")])
    const desk = reading(tracker)
    const { db, logger } = desk.bench
    const own = desk.stops.signal(OWN)

    const running = run(desk)
    await turns(desk, 2)
    desk.stops.stop(OWN)
    const summary = await running

    expect(summary).toEqual({ done: 1, failed: 0 })
    expect(readStream(db, ISSUES)).toEqual({ cursor: 1, windowEnd: after(0), lastOkAt: null, lastError: null, updatedAt: after(0) })
    expect(reads(desk.bench)).toEqual([])
    expect(logger.records).toStrictEqual([runRecord("stopped", { batches: 1, inserted: 1 })])
    // With no signal of the runner's, the source is asked with the account's own.
    expect(tracker.calls).toEqual([{ method: "sync", stream: "issues", cursor: null, window: { end: after(0) }, signal: own }])
    expect(own.aborted).toBe(true)
  })

  // A core's scheduler hands every job a signal of its own, which aborts as the core stops: the account's stop has to reach past it.
  test("a stop calls off a read whose runner handed it a signal of its own", async () => {
    const tracker = new ScriptedSource({ source: "linear" })
    tracker.stream("issues").yields([issue("a")], { pauseMs: 5_000 }, [issue("b")])
    const desk = reading(tracker)
    const { db } = desk.bench
    const running = run(desk, { signal: new AbortController().signal })
    await turns(desk, 2)

    desk.stops.stop(OWN)
    const summary = await running

    expect(summary).toEqual({ done: 1, failed: 0 })
    expect(readStream(db, ISSUES)).toMatchObject({ cursor: 1, lastOkAt: null, lastError: null })
    expect(reads(desk.bench)).toEqual([])
    expect(outcomes(desk.bench)).toEqual(["stopped"])
  })

  test("a read that starts after a stop is not called off by it", async () => {
    const tracker = new ScriptedSource({ source: "linear" })
    tracker.stream("issues").yields([issue("a")], { pauseMs: 5_000 }, [issue("b")])
    const desk = reading(tracker)
    const { db, clock } = desk.bench
    desk.stops.stop(OWN)

    const running = run(desk)
    await turns(desk, 2)
    clock.advance(5_000)
    const summary = await running

    expect(summary).toEqual({ done: 1, failed: 0 })
    expect(readStream(db, ISSUES)).toMatchObject({ cursor: 3, lastOkAt: after(5_000) })
    expect(outcomes(desk.bench)).toEqual(["current"])
  })

  test("the job's own signal calls a read off as the account's does", async () => {
    const tracker = new ScriptedSource({ source: "linear" })
    tracker.stream("issues").yields([issue("a")], { pauseMs: 5_000 }, [issue("b")])
    const desk = reading(tracker)
    const { db, logger } = desk.bench
    const stopping = new AbortController()

    const running = run(desk, { signal: stopping.signal })
    await turns(desk, 2)
    stopping.abort()
    const summary = await running

    // A core that stops records no failure of the read and queues nothing: the core that starts next queues every stream.
    expect(summary).toEqual({ done: 1, failed: 0 })
    expect(readStream(db, ISSUES)).toMatchObject({ cursor: 1, lastOkAt: null, lastError: null })
    expect(reads(desk.bench)).toEqual([])
    expect(logger.records).toStrictEqual([runRecord("stopped", { batches: 1, inserted: 1 })])
    expect(desk.stops.signal(OWN).aborted).toBe(false)
  })

  test("stores nothing of a batch that is yielded after the read was called off", async () => {
    const tracker = new ScriptedSource({ source: "linear" })
    tracker.stream("issues").yields([issue("a")], { pauseMs: 5_000 }, [issue("b")])
    const desk = reading(tracker)
    const { db, clock } = desk.bench
    const unheard = { ...desk, seams: { ...desk.seams, connectors: { ...desk.seams.connectors, fixture: unhearing(tracker) } } }

    const running = run(unheard)
    await turns(desk, 2)
    desk.stops.stop(OWN)
    clock.advance(5_000)
    const summary = await running

    expect(summary).toEqual({ done: 1, failed: 0 })
    expect(storedEvents(db).map((event) => event.objectId)).toEqual(["a"])
    expect(readStream(db, ISSUES)).toEqual({ cursor: 1, windowEnd: after(0), lastOkAt: null, lastError: null, updatedAt: after(0) })
    expect(reads(desk.bench)).toEqual([])
    expect(outcomes(desk.bench)).toEqual(["stopped"])
  })

  test("does not take a read that ended by itself after it was called off for one that reached its window", async () => {
    const tracker = new ScriptedSource({ source: "linear" })
    tracker.stream("issues").yields([issue("a")], { pauseMs: 5_000 })
    const desk = reading(tracker)
    const { db, clock } = desk.bench
    const unheard = { ...desk, seams: { ...desk.seams, connectors: { ...desk.seams.connectors, fixture: unhearing(tracker) } } }

    const running = run(unheard)
    await turns(desk, 2)
    desk.stops.stop(OWN)
    clock.advance(5_000)
    await running

    expect(readStream(db, ISSUES)).toEqual({ cursor: 1, windowEnd: after(0), lastOkAt: null, lastError: null, updatedAt: after(0) })
    expect(reads(desk.bench)).toEqual([])
    expect(outcomes(desk.bench)).toEqual(["stopped"])
  })

  test.each<[string, (desk: Desk) => StreamRef]>([
    [
      "an account that is paused",
      ({ bench }) => {
        setAccountPaused(bench.db, OWN, true)
        return ISSUES
      }
    ],
    [
      "an account that is not set up",
      ({ bench }) => {
        insertManagedAccount(bench.db, {
          id: OTHER,
          source: "fixture",
          label: "The tracker",
          config: READS_ISSUES,
          status: "connected",
          createdAt: at(0)
        })
        bench.seams.secrets.set(`source.${OTHER}.token`, TRACKER_TOKEN)
        return { accountId: OTHER, stream: "issues" }
      }
    ],
    [
      "an account that is not the core's",
      ({ bench }) => {
        // Stored as a loaded workspace's is, though with all a read would need: only whose it is keeps it unread.
        insertAccount(bench.db, {
          id: OTHER,
          source: "fixture",
          label: "The tracker",
          config: READS_ISSUES,
          status: "connected",
          createdAt: at(0)
        })
        saveAccountConfig(bench.db, OTHER, READS_ISSUES, ["issues"])
        bench.seams.secrets.set(`source.${OTHER}.token`, TRACKER_TOKEN)
        return { accountId: OTHER, stream: "issues" }
      }
    ],
    [
      "an account on its way out",
      ({ bench }) => {
        disconnectAccount(bench, OWN)
        return ISSUES
      }
    ],
    ["an account that is gone", () => ({ accountId: OTHER, stream: "issues" })],
    [
      "a stream the account reads no more",
      ({ bench }) => {
        saveAccountConfig(bench.db, OWN, { ...READS_ISSUES, containers: ["comments"] }, ["comments"])
        return ISSUES
      }
    ]
  ])("asks the source nothing and queues nothing for %s", async (_what, arrange) => {
    const tracker = new ScriptedSource({ source: "linear" })
    tracker.stream("issues").yields([issue("a")])
    tracker.stream("comments")
    const desk = deskOver(openTrackerBench(tracker))
    const { db, logger } = desk.bench
    const { accountId, stream } = arrange(desk)
    enqueue(desk.bench, syncRequest(accountId, stream))

    const summary = await run(desk)

    expect(summary).toEqual({ done: 1, failed: 0 })
    expect([tracker.builds, tracker.calls]).toEqual([[], []])
    expect(reads(desk.bench)).toEqual([])
    expect([rows(db, "sync_stream"), rows(db, "sync_limit"), storedEvents(db)]).toEqual([[], [], []])
    expect([desk.erased, desk.changed, logger.records]).toEqual([[], [], []])
  })

  test("a job that was asked for again while it ran runs once more at once, whatever it asked for itself", async () => {
    const tracker = new ScriptedSource({ source: "linear" })
    tracker.stream("issues").yields({ pauseMs: 1_000 }, [issue("a")])
    const desk = reading(tracker)
    const { clock } = desk.bench

    const running = run(desk)
    await turns(desk, 1)
    queueStreams(desk.bench, OWN, ["issues"])
    clock.advance(1_000)
    await running
    const asksAgain = reads(desk.bench)
    await run(desk)

    // The run ended current and asked for itself a minute on: the request that came meanwhile had made the job due already.
    expect(asksAgain).toEqual([waiting("issues", 0)])
    expect(asked(tracker)).toEqual([
      ["issues", null],
      ["issues", 2]
    ])
    expect(reads(desk.bench)).toEqual([waiting("issues", 1_000 + 60_000)])
  })

  test("stores nothing of how a run ended when its next run cannot be asked for, and is tried again", async () => {
    const tracker = new ScriptedSource({ source: "linear" })
    tracker.stream("issues").yields({ fail: new UnavailableError() })
    const desk = reading(tracker)
    const { db } = desk.bench
    // Refuses the statement that makes a running job pending again, which alone names the time the job was asked for.
    db.exec("CREATE TRIGGER refuse BEFORE UPDATE OF created_at ON job BEGIN SELECT RAISE(ABORT, 'refused by the test'); END")

    const summary = await run(desk)

    expect(summary).toEqual({ done: 0, failed: 1 })
    // Counted without its next run, the source's absence would be counted again by the try the queue makes.
    expect(rows(db, "sync_stream")).toEqual([])
    expect(db.all("SELECT status, attempts, run_at AS runAt, last_error AS lastError FROM job WHERE kind = 'sync'")).toEqual([
      { status: "pending", attempts: 1, runAt: after(30_000), lastError: "ERR_SQLITE_ERROR" }
    ])
    expect(outcomes(desk.bench)).toEqual([])
  })

  test.each<[string, unknown]>([
    ["names no stream", { accountId: OWN }],
    ["says more than the account and the stream", { accountId: OWN, stream: "issues", cursor: 5 }],
    ["names a stream by no text", { accountId: OWN, stream: 7 }]
  ])("a request that %s fails, is kept for another try, and asks nothing", async (_what, payload) => {
    const tracker = new ScriptedSource({ source: "linear" })
    tracker.stream("issues").yields([issue("a")])
    const desk = deskOver(openTrackerBench(tracker))
    const { db, logger } = desk.bench
    enqueue(desk.bench, { kind: SYNC_JOB, key: `${OWN}:issues`, payload })

    const summary = await run(desk)

    expect(summary).toEqual({ done: 0, failed: 1 })
    expect(db.all("SELECT status, attempts, run_at AS runAt, last_error AS lastError FROM job")).toEqual([
      { status: "pending", attempts: 1, runAt: after(30_000), lastError: "ZodError" }
    ])
    // The account is there, set up and its token held: the request alone keeps its source from being asked.
    expect([tracker.builds, tracker.calls, rows(db, "sync_stream")]).toEqual([[], [], []])
    expect(logger.records.map(({ scope, event }) => [scope, event])).toEqual([["jobs", "job_failed"]])
  })

  // A stream's name may be a channel's, which is what somebody wrote: a record carries the account, its source and counts.
  test("logs one record a run with counts and no stream's name", async () => {
    const tracker = new ScriptedSource({ source: "linear" })
    const stream = "channel:launch-codes"
    tracker.stream(stream).yields({ pauseMs: 250 }, [issue("a"), issue("b")], {
      events: [issue("a"), issue("c")],
      failures: [{ source: "linear", kind: "issue", objectId: "d", reason: "unreadable" }]
    })
    const desk = reading(tracker, [stream])
    const { clock, logger } = desk.bench

    const running = run(desk)
    await turns(desk, 1)
    clock.advance(250)
    await running
    clock.advance(60_000)
    await run(desk)

    // What is counted is what the log gained: the second batch brought one issue the first had brought already.
    expect(logger.records).toStrictEqual([
      runRecord("current", { batches: 2, inserted: 3, failures: 1, durationMs: 250 }),
      runRecord("current")
    ])
    logger.assertNoContent(["launch-codes", "channel:"])
  })

  test("a read of a connector that reads by id sets an item aside at its first failure for 600,000 ms, and asks at once for the stream's re-read", async () => {
    const tracker = new ScriptedSource({ source: "linear" })
    tracker.stream("issues").yields([issue("a")])
    const desk = reading(tracker)
    const { clock } = desk.bench
    await run(desk)
    const withNoFailure = rereads(desk.bench)
    tracker
      .stream("issues")
      .yields({ events: [issue("c")], failures: [{ source: "linear", kind: "issue", objectId: "b", reason: "item_unread" }] })
    clock.advance(60_000)

    await run(desk)

    expect(withNoFailure).toEqual([])
    // Asked for at once and not for the item's time: a request with a delay would put off a re-read that waits for an earlier item.
    expect(setAside(desk.bench)).toEqual([{ stream: "issues", objectId: "b", attempts: 1, nextAt: after(60_000 + 600_000) }])
    expect(rereads(desk.bench)).toEqual([waiting("issues", 60_000)])
  })

  test("a read of a connector that cannot read by id sets nothing aside at a first failure, and asks for no re-read", async () => {
    const tracker = new ScriptedSource({ source: "linear" })
    tracker
      .stream("issues")
      .yields({ events: [issue("a")], failures: [{ source: "linear", kind: "issue", objectId: "b", reason: "item_unread" }] })
    const desk = reading(tracker)
    const unable: ConnectorEntry<"fixture"> = {
      ...tracker.entry,
      build: (options) => ({ ...tracker.entry.build(options), fetch: undefined })
    }

    await runDue(desk.bench, syncHandlers({ ...desk.seams, connectors: { ...desk.seams.connectors, fixture: unable } }), { limit: 1 })

    // Nothing can ask for it by id: the stream's next runs read it again, and it is set aside from its third failure.
    expect(setAside(desk.bench)).toEqual([{ stream: "issues", objectId: "b", attempts: 1, nextAt: null }])
    expect(rereads(desk.bench)).toEqual([])
    expect(outcomes(desk.bench)).toEqual(["current"])
  })
})
