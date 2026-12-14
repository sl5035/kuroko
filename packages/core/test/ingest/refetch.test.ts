import { sourceSecretName } from "@kuroko/protocol"
import { describe, expect, test } from "vitest"
import { ZodError } from "zod"
import { sourceEventSchema, type ItemRef, type Reading, type SourceEvent } from "../../src/connectors/contract"
import {
  AuthFailedError,
  CursorExpiredError,
  ForbiddenError,
  RateLimitedError,
  SchemaDriftError,
  SecretNotHeldError,
  StreamGoneError,
  UnavailableError
} from "../../src/connectors/errors"
import type { ConnectorEntry } from "../../src/connectors/registry"
import { queueStreams, refetchRequest, sweepRequest } from "../../src/ingest/accounts"
import { disconnectAccount } from "../../src/ingest/disconnect"
import { factDerivationHandlers } from "../../src/ingest/facts"
import { createFirstReads } from "../../src/ingest/firstReads"
import { drain, enqueue, runDue, type JobHandlers, type RunSummary } from "../../src/ingest/jobs"
import { failedAskFields, queueRefetches, refetchHandlers, settleFailedAsk, startStreamJob } from "../../src/ingest/refetch"
import {
  createAccountStops,
  outcomeOfFailure,
  syncHandlers,
  type AccountStops,
  type RunOutcome,
  type SyncJobSeams
} from "../../src/ingest/syncJob"
import { entityIdOf } from "../../src/ledger/ids"
import {
  beginComparing,
  beginListing,
  beginSweep,
  compareStep,
  countChunksNaming,
  endSweep,
  finishAnswer,
  giveUpSweep,
  insertAccount,
  insertAnswer,
  insertManagedAccount,
  limitedUntil,
  OTHER_IDENTITY,
  planSweep,
  readAccount,
  readAccountState,
  readAnswer,
  readHead,
  readSweep,
  saveAccountConfig,
  saveCheckAnswer,
  saveCheckError,
  saveFailure,
  saveLimit,
  setAccountPaused,
  setAsideCounts,
  storeListedPage,
  streamsToReread,
  type CheckAnswer,
  type Db,
  type StreamRef
} from "../../src/store"
import { ScriptedSource } from "../../src/testing/index"
import { eventLoopTurn } from "../server/support"
import {
  afterMs,
  append,
  at,
  comment,
  deriveQueued,
  HOUR,
  issue,
  NEVER,
  openTrackerBench,
  removal,
  rows,
  SCRIPTED_PERSON,
  storedEvents,
  TRACKER_ACCOUNT,
  TRACKER_TOKEN,
  TurnHoldingClock,
  type Bench,
  type TrackerBench
} from "./support"

// The account a tracker bench holds as the core's own, and the stream it reads.
const OWN = TRACKER_ACCOUNT
const ISSUES: StreamRef = { accountId: OWN, stream: "issues" }
// An id of the same form, for an account a test stores beside it.
const OTHER = "01JE0ACCT0000000000000000B"
const READS_ISSUES = { containers: ["issues"], since: null, options: {} }
/** What a source answers about a credential it takes no more. */
const REFUSED: CheckAnswer = { problem: "auth_failed", missing: [], containers: [], expiresAt: null }
// The source the tracker's events and failures name, which is what the store holds its objects under.
const SOURCE = "linear"
const DAY = 86_400_000
// The most runs a test lets the re-read make one after another before it takes the job to be asking without end.
const MOST_RUNS = 20
// Where a reply a test has the tracker's read by id reject did not fit.
const UNFIT_AT = "data.issue.id"

/** What a test of a job about one stream works at: a bench whose account reads a tracker's issues, and the jobs' seams over it. */
interface Desk {
  bench: TrackerBench
  stops: AccountStops
  seams: SyncJobSeams
  /** The ids of the answers a job told of as having lost what they said, reading by reading. */
  erased: string[][]
  /** What a job told of answers and of facts, in the order it told it: which of the two, and the ids. */
  told: [about: "answers" | "facts", ids: string[]][]
  /** The ids of the accounts a job told of, in order. */
  changed: string[]
}

/** A desk over a bench whose account reads the named streams of the tracker. */
function openDesk(tracker = new ScriptedSource({ source: SOURCE }), streams: readonly string[] = ["issues"]): Desk {
  const bench = openTrackerBench(tracker, streams)
  const stops = createAccountStops()
  const erased: string[][] = []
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
      told.push(["facts", subjectIds])
    },
    onChanged(accountId) {
      changed.push(accountId)
    },
    firstReads: createFirstReads(bench)
  }
  return { bench, stops, seams, erased, told, changed }
}

/** The time so many milliseconds after a tracker bench's clock started. */
function after(ms: number): string {
  return afterMs(HOUR + ms)
}

/** The jobs the queue holds, by kind and key. */
function jobs(db: Db): unknown[] {
  return db.all("SELECT kind, key, status, run_at AS runAt FROM job ORDER BY kind, key")
}

/** What a settled ask could have written: the accounts with their checks, the streams, the limits, the failures and the queue. */
function written(db: Db): unknown[] {
  return [rows(db, "source_account"), rows(db, "sync_stream"), rows(db, "sync_limit"), rows(db, "sync_failure"), rows(db, "job")]
}

/** What a job makes of a failure of its ask, as the jobs do; a failure that is no outcome of a source's fails the test. */
function outcomeOf(err: Error): RunOutcome {
  const outcome = outcomeOfFailure(err, Date.parse(after(0)))
  if (outcome === undefined) throw new Error(`${err.name} is no outcome of a source's`)
  return outcome
}

/** How a test sets an item aside where it differs from an issue of the tracker in the account's issues, failed once and due now. */
interface SetAside {
  kind?: string
  source?: string
  stream?: string
  attempts?: number
  /** Null for an item that was given up. */
  nextAt?: string | null
}

/** Records an item of the account as failing, as a read that could not read it leaves it. */
function setAside(
  db: Db,
  objectId: string,
  { kind = "issue", source = SOURCE, stream = "issues", attempts = 1, nextAt = after(0) }: SetAside = {}
): void {
  saveFailure(db, { accountId: OWN, stream, source, kind, objectId }, { reason: "item_unread", attempts, at: after(0), nextAt })
}

/** The items the account's streams are recorded as failing with, and how each stands. */
function failing(db: Db): unknown[] {
  return db.all(
    `SELECT stream, source, kind, object_id AS objectId, reason, attempts, next_at AS nextAt FROM sync_failure
     ORDER BY stream, source, kind, object_id`
  )
}

/** A row of `failing` for an issue of the tracker in the account's issues, where `more` does not say otherwise. */
function failed(
  objectId: string,
  reason: string,
  attempts: number,
  nextAt: string | null,
  more: Partial<Record<"stream" | "source" | "kind", string>> = {}
) {
  return { stream: "issues", source: SOURCE, kind: "issue", objectId, reason, attempts, nextAt, ...more }
}

/** The re-reads the queue holds: the stream each is about, and when it may run. */
function rereads(db: Db): unknown[] {
  return db.all(
    "SELECT json_extract(payload_json, '$.stream') AS stream, status, run_at AS runAt FROM job WHERE kind = 'refetch' ORDER BY key"
  )
}

/** A re-read as the queue holds it while it waits for its time, so many milliseconds after the bench's clock started. */
function waiting(stream: string, dueAfterMs: number) {
  return { stream, status: "pending", runAt: after(dueAfterMs) }
}

/** The ids the tracker was asked for by id, call by call. */
function fetched(tracker: ScriptedSource): string[][] {
  return tracker.calls.flatMap((call) => (call.method === "fetch" ? [call.items.map((item) => item.objectId)] : []))
}

/** How each version the log holds of an object was come by, oldest first. */
function vias(db: Db, objectId: string): string[] {
  return db.all<{ via: string }>("SELECT via FROM source_event WHERE object_id = ? ORDER BY seq", objectId).map((row) => row.via)
}

/** The newest version the store holds of an object of the tracker in the account. */
function headOf(db: Db, objectId: string) {
  return readHead(db, { accountId: OWN, source: SOURCE, objectId })
}

/** What the account's sweeps gathered and the re-read has not taken yet. */
function gathered(db: Db): unknown[] {
  return db.all("SELECT stream, object_id AS objectId, found FROM sweep_item ORDER BY stream, object_id")
}

/** Stores events of the tracker in a stream of the account, as a read of the stream does. */
function storeIn(bench: Bench, stream: string, events: SourceEvent[]): void {
  append(bench, events, { accountId: OWN, stream })
}

/**
 * Takes the stream's sweep through a listing that names `listed` and a comparison, by the store's own steps, and ends it held
 * back or handed to the re-read, or leaves it comparing: each live issue the stream held that the listing did not name is missing.
 */
function sweepTo(db: Db, ref: StreamRef, phase: "comparing" | "held" | "reading", listed: readonly string[] = []): void {
  planSweep(db, ref, { dueAt: after(0), at: after(0) })
  beginSweep(db, ref, after(0))
  beginListing(db, ref, after(0))
  storeListedPage(db, ref, { source: SOURCE, objectIds: listed, cursor: 1, at: after(0) })
  beginComparing(db, ref, after(0))
  compareStep(db, ref, { source: SOURCE, kinds: ["issue"], limit: 1_000, at: after(0) })
  if (phase !== "comparing") endSweep(db, ref, { phase, dueAt: after(DAY), at: after(0) })
}

/** Stores an answer whose model was sent the object, as an answer to a question typed on the bench. */
function answeredFrom(db: Db, objectId: string): void {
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
    objects: [{ accountId: OWN, source: SOURCE, objectId }]
  })
}

/** The event of an object under the other of an item's two kinds: an issue's once it became a pull request, or the other way. */
function asKind(event: SourceEvent, kind: "issue" | "pull_request"): SourceEvent {
  return sourceEventSchema.parse({ ...event, kind })
}

/** The tracker's entry with a read by id whose reading `change` rewrites: what a scripted answer cannot say. */
function answering(tracker: ScriptedSource, change: (reading: Reading) => Reading): ConnectorEntry<"fixture"> {
  const { entry } = tracker
  return {
    ...entry,
    build(options) {
      const connector = entry.build(options)
      const readById = connector.fetch?.bind(connector)
      if (readById === undefined) throw new Error("a scripted source reads by id")
      return { ...connector, fetch: async (stream, items, signal) => change(await readById(stream, items, signal)) }
    }
  }
}

/** The tracker's entry with a read by id that keeps the signal it is handed to itself: it answers after it was called off. */
function unhearing(tracker: ScriptedSource): ConnectorEntry<"fixture"> {
  const { entry } = tracker
  return {
    ...entry,
    build(options) {
      const connector = entry.build(options)
      const readById = connector.fetch?.bind(connector)
      if (readById === undefined) throw new Error("a scripted source reads by id")
      return { ...connector, fetch: (stream, items) => readById(stream, items, NEVER) }
    }
  }
}

/** What a wrapped read by id is rejected with for the items a call asks for; undefined where the tracker's answer stands. */
type Rejection = (items: readonly ItemRef[]) => Error | undefined

/**
 * The tracker's entry with a read by id that, once the tracker has answered, is rejected with what `rejection` names for the
 * call's items, after waiting `waitMs` on the connector's clock: a reply that does not fit, which no script can say.
 */
function rejecting(tracker: ScriptedSource, rejection: Rejection, waitMs = 0): ConnectorEntry<"fixture"> {
  const { entry } = tracker
  return {
    ...entry,
    build(options) {
      const connector = entry.build(options)
      const readById = connector.fetch?.bind(connector)
      if (readById === undefined) throw new Error("a scripted source reads by id")
      return {
        ...connector,
        fetch: async (stream, items, signal) => {
          const reading = await readById(stream, items, signal)
          const rejected = rejection(items)
          if (rejected === undefined) return reading
          // A fake clock's wait of no time at all lasts until the test moves the clock.
          if (waitMs > 0) await options.clock.sleep(waitMs, signal)
          throw rejected
        }
      }
    }
  }
}

/** Rejects every call that asks for one of the named items, as a reply that does not fit at `UNFIT_AT`. */
function unfitWith(...objectIds: string[]): Rejection {
  return (items) => (items.some(({ objectId }) => objectIds.includes(objectId)) ? new SchemaDriftError(UNFIT_AT) : undefined)
}

/** Rejects every call that asks for more than one item, as a reply that does not fit at `UNFIT_AT`. */
const unfitTogether: Rejection = (items) => (items.length > 1 ? new SchemaDriftError(UNFIT_AT) : undefined)

/** The re-read's handlers on a desk's seams, with the tracker's entry in its place where a test wraps it. */
function rereadHandlers(seams: SyncJobSeams, entry?: ConnectorEntry<"fixture">): JobHandlers {
  return refetchHandlers(entry === undefined ? seams : { ...seams, connectors: { ...seams.connectors, fixture: entry } })
}

/**
 * Runs the re-reads that are due, one job at a time, until none is, with the tracker's entry in its place where a test wraps
 * it; a re-read that keeps asking for itself fails the test.
 */
async function rereadDue({ bench, seams }: Desk, entry?: ConnectorEntry<"fixture">): Promise<void> {
  const handlers = rereadHandlers(seams, entry)
  for (let ran = 0; ran < MOST_RUNS; ran++) {
    const summary = await runDue(bench, handlers, { limit: 1 })
    if (summary.done + summary.failed === 0) return
  }
  throw new Error(`a re-read was still due after ${MOST_RUNS} runs`)
}

/** Runs the reads of the account's streams and their re-reads that are due, one job at a time, until none is, as a core takes them. */
async function readsDue({ bench, seams }: Desk): Promise<void> {
  const handlers = { ...syncHandlers(seams), ...refetchHandlers(seams) }
  for (let ran = 0; ran < MOST_RUNS; ran++) {
    const summary = await runDue(bench, handlers, { limit: 1 })
    if (summary.done + summary.failed === 0) return
  }
  throw new Error(`a read or a re-read was still due after ${MOST_RUNS} runs`)
}

/**
 * Starts the re-read that is due on a clock that holds each turn the run gives the event loop until the test lets it go. The
 * clock is the run's own, at the bench's time: a cut the test makes before the run takes its turns on the bench's clock.
 */
function rereadHolding(
  { bench, seams }: Desk,
  entry?: ConnectorEntry<"fixture">
): { clock: TurnHoldingClock; running: Promise<RunSummary> } {
  const clock = new TurnHoldingClock(bench.clock.now())
  return { clock, running: runDue(bench, rereadHandlers({ ...seams, clock }, entry), { limit: 1 }) }
}

/** Lets go of each turn a run holds from now on, until the run has ended. */
async function letGo(clock: TurnHoldingClock, running: Promise<RunSummary>): Promise<RunSummary> {
  const run = { over: false }
  const ended = running.finally(() => {
    run.over = true
  })
  while (!run.over) {
    clock.release()
    await eventLoopTurn()
  }
  return ended
}

/**
 * Stores issues in the account's issues with so many comments on each, and cuts them all: what names an issue is its own
 * chunk and one chunk for each comment, titled after it.
 */
async function storeCommented(bench: Bench, comments: Readonly<Record<string, number>>): Promise<void> {
  for (const [objectId, count] of Object.entries(comments)) {
    storeIn(bench, "issues", [
      issue(objectId),
      ...Array.from({ length: count }, (_, n) => comment(`${objectId}-comment-${n}`, { parentId: objectId }))
    ])
  }
  await deriveQueued(bench)
}

/** How many chunks name an object of the tracker in the account. */
function chunksNaming(db: Db, objectId: string): number {
  return countChunksNaming(db, { accountId: OWN, source: SOURCE, objectId })
}

/** How the comments the store holds stand: how many are live, and how many out of sight. */
function commentHeads(db: Db): unknown[] {
  return db.all("SELECT op, count(*) AS comments FROM object_head WHERE kind = 'comment' GROUP BY op ORDER BY op")
}

/** Sets each item aside, due now, and has the tracker say by id that it was deleted. */
function deletedById({ db, tracker }: TrackerBench, ...objectIds: string[]): void {
  for (const objectId of objectIds) {
    setAside(db, objectId)
    tracker.stream("issues").answers(objectId, "deleted")
  }
}

/** The records of the re-read's runs, in order. */
function runRecords({ logger }: Bench): unknown[] {
  return logger.records.filter((record) => record.event === "refetch_run")
}

/** The record of a run that asked for so many items of the bench's account, and took no time on its clock unless `fields` says so. */
function runRecord(items: number, fields: Record<string, number | string>) {
  return {
    level: "info",
    scope: "ingest",
    event: "refetch_run",
    fields: { accountId: OWN, source: "fixture", items, durationMs: 0, ...fields }
  }
}

/** Accounts whose source no job asks, each arranged on a bench, with the stream a job would be about. */
const UNREAD: [what: string, arrange: (bench: TrackerBench) => StreamRef][] = [
  ["is gone", () => ({ accountId: OTHER, stream: "issues" })],
  [
    "is paused",
    ({ db }) => {
      setAccountPaused(db, OWN, true)
      return ISSUES
    }
  ],
  [
    "is being removed",
    (bench) => {
      disconnectAccount(bench, OWN)
      return ISSUES
    }
  ],
  [
    "is not set up",
    ({ db }) => {
      insertManagedAccount(db, {
        id: OTHER,
        source: "fixture",
        label: "The tracker",
        config: READS_ISSUES,
        status: "connected",
        createdAt: at(0)
      })
      return { accountId: OTHER, stream: "issues" }
    }
  ],
  [
    "is not the core's",
    ({ db }) => {
      insertAccount(db, { id: OTHER, source: "fixture", label: "The tracker", config: READS_ISSUES, status: "connected", createdAt: at(0) })
      saveAccountConfig(db, OTHER, READS_ISSUES, ["issues"])
      return { accountId: OTHER, stream: "issues" }
    }
  ],
  [
    "reads the stream no more",
    ({ db }) => {
      saveAccountConfig(db, OWN, { ...READS_ISSUES, containers: ["comments"] }, ["comments"])
      return ISSUES
    }
  ],
  [
    "has its credential refused",
    ({ db }) => {
      saveCheckAnswer(db, OWN, { at: after(0), identity: null, answer: REFUSED })
      return ISSUES
    }
  ],
  [
    "acts as somebody else",
    ({ db }) => {
      saveCheckError(db, OWN, { error: OTHER_IDENTITY, at: after(0) })
      return ISSUES
    }
  ]
]

describe("a job about one stream", () => {
  test.each(UNREAD)("does not ask the source of an account that %s", (_what, arrange) => {
    const { bench, seams } = openDesk()
    const { db } = bench
    // Limited as well: what keeps a job from its source is looked at before a limit asks for the job again.
    saveLimit(db, { accountId: OWN, resource: null, until: after(90_000), at: after(0) })
    const ref = arrange(bench)
    const before = jobs(db)

    const start = startStreamJob(seams, refetchRequest, ref, undefined)

    expect(start).toBeUndefined()
    expect(jobs(db)).toEqual(before)
  })

  test("waits for the end of a limit, and drops one that has passed", () => {
    const { bench, seams } = openDesk()
    const { db, clock } = bench
    saveLimit(db, { accountId: OWN, resource: "requests", until: after(90_000), at: after(0) })

    const limited = startStreamJob(seams, sweepRequest, ISSUES, undefined)
    clock.advance(89_999)
    const stillLimited = startStreamJob(seams, sweepRequest, ISSUES, undefined)
    const waiting = jobs(db)
    clock.advance(1)
    const started = startStreamJob(seams, sweepRequest, ISSUES, undefined)

    expect([limited, stillLimited]).toEqual([undefined, undefined])
    // The job the request names, and none other: each kind of job asks for itself again.
    expect(waiting).toEqual([{ kind: "sweep", key: `${OWN}:issues`, status: "pending", runAt: after(90_000) }])
    expect(started).toMatchObject({ ref: ISSUES, account: readAccount(db, OWN) })
    expect(rows(db, "sync_limit")).toEqual([])
  })

  test("is called off by its account's signal and by the runner's", () => {
    const { seams, stops } = openDesk()
    const runner = new AbortController()
    const starts = [
      startStreamJob(seams, refetchRequest, ISSUES, undefined),
      startStreamJob(seams, refetchRequest, ISSUES, runner.signal),
      startStreamJob(seams, refetchRequest, ISSUES, new AbortController().signal)
    ]

    runner.abort()
    const byTheRunner = starts.map((start) => start?.signal.aborted)
    stops.stop(OWN)

    expect(byTheRunner).toEqual([false, true, false])
    expect(starts.map((start) => start?.signal.aborted)).toEqual([true, true, true])
  })

  test("throws for a payload that is no account and stream", () => {
    const { seams } = openDesk()

    expect(() => startStreamJob(seams, refetchRequest, { accountId: OWN }, undefined)).toThrow(ZodError)
    expect(() => startStreamJob(seams, refetchRequest, { ...ISSUES, more: 1 }, undefined)).toThrow(ZodError)
  })
})

describe("settleFailedAsk", () => {
  test("a limit is the account's and answers the wait to its end", () => {
    const { bench, seams, changed } = openDesk()
    const { db } = bench

    const waitMs = settleFailedAsk(seams, OWN, { kind: "limited", until: Date.parse(after(90_000)), resource: "requests" })

    expect(waitMs).toBe(90_000)
    expect(limitedUntil(db, OWN, after(0))).toBe(after(90_000))
    expect(db.all("SELECT account_id AS accountId, resource FROM sync_limit")).toEqual([{ accountId: OWN, resource: "requests" }])
    expect(changed).toEqual([])
  })

  test("an unavailable source answers 1,800,000 ms and writes nothing", () => {
    const { bench, seams, erased, changed } = openDesk()
    const before = written(bench.db)

    const waitMs = settleFailedAsk(seams, OWN, { kind: "unavailable" })

    expect(waitMs).toBe(1_800_000)
    expect(written(bench.db)).toEqual(before)
    expect([erased, changed]).toEqual([[], []])
  })

  test("a refused credential is stored as the account's check problem, told once, has the log emptied where the answer before named a container, and answers no wait", () => {
    const { bench, seams, changed } = openDesk()
    const { db } = bench
    const named = readAccountState(db, OWN)?.check?.answer?.containers

    const waitMs = settleFailedAsk(seams, OWN, { kind: "auth_failed" })

    expect(named).toEqual([{ id: "issues", name: "issues", visibility: "public" }])
    expect(waitMs).toBeUndefined()
    // Who the account acts as is what it was: the source said only that it refuses the credential.
    expect(readAccountState(db, OWN)).toEqual({
      managed: true,
      configured: true,
      streams: ["issues"],
      identity: SCRIPTED_PERSON,
      check: { at: after(0), error: null, answer: REFUSED }
    })
    expect(changed).toEqual([OWN])
    expect(jobs(db)).toEqual([{ kind: "truncate-log", key: "truncate-log", status: "pending", runAt: after(2_000) }])
  })

  test.each<[string, RunOutcome]>([
    ["a credential that is not held", { kind: "secret_not_held" }],
    ["a stream the source refuses", { kind: "blocked", code: "forbidden", path: null }],
    ["a stream the source says is gone", { kind: "blocked", code: "stream_gone", path: null }],
    ["a reply that did not fit", { kind: "blocked", code: "schema_drift", path: "data.issues.nodes.0.id" }],
    ["a cursor that expired in a read from the start", { kind: "blocked", code: "cursor_expired", path: null }],
    ["a cursor that expired", { kind: "cursor_expired" }]
  ])("%s writes nothing and answers no wait", (_what, outcome) => {
    const { bench, seams, erased, changed } = openDesk()
    const before = written(bench.db)

    const waitMs = settleFailedAsk(seams, OWN, outcome)

    expect(waitMs).toBeUndefined()
    expect(written(bench.db)).toEqual(before)
    expect([erased, changed]).toEqual([[], []])
  })
})

describe("failedAskFields", () => {
  test.each<[string, Record<string, string>, Error]>([
    ["a limit", { outcome: "limited" }, new RateLimitedError(null)],
    ["an unavailable source", { outcome: "unavailable" }, new UnavailableError()],
    ["a credential that is not held", { outcome: "secret_not_held" }, new SecretNotHeldError("token")],
    ["a refused credential", { outcome: "auth_failed" }, new AuthFailedError()],
    [
      "a reply that did not fit",
      { outcome: "failed", error: "schema_drift", path: "data.issues.nodes.0.id" },
      new SchemaDriftError("data.issues.nodes.0.id")
    ],
    // A path is kept only in the form of a schema's keys and positions: what a reply said never reaches the record.
    [
      "a reply said not to fit at what is no path",
      { outcome: "failed", error: "schema_drift" },
      new SchemaDriftError("data.issues.0: Zebrafinch")
    ],
    ["a stream the source refuses", { outcome: "failed", error: "forbidden" }, new ForbiddenError()],
    ["a stream the source says is gone", { outcome: "failed", error: "stream_gone" }, new StreamGoneError()],
    ["a cursor that expired", { outcome: "failed", error: "cursor_expired" }, new CursorExpiredError()]
  ])("records %s as %j", (_what, fields, err) => {
    expect(failedAskFields(err, outcomeOf(err))).toStrictEqual(fields)
  })
})

describe("an item set aside to be read again", () => {
  test("is asked for by id when its time has come and not 1 ms before, and is failing no longer once it was read", async () => {
    const tracker = new ScriptedSource({ source: SOURCE })
    tracker.stream("issues").answers("b", issue("b"))
    const desk = openDesk(tracker)
    const { db, clock } = desk.bench
    setAside(db, "b", { nextAt: after(600_000) })

    queueRefetches(desk.bench, OWN, ["issues"])
    await rereadDue(desk)
    const planned = [rereads(db), fetched(tracker)]
    clock.advance(599_999)
    await rereadDue(desk)
    const early = fetched(tracker)
    clock.advance(1)
    await rereadDue(desk)

    expect(planned).toEqual([[waiting("issues", 600_000)], []])
    expect(early).toEqual([])
    expect(fetched(tracker)).toEqual([["b"]])
    expect(headOf(db, "b")).toMatchObject({ op: "upsert", stream: "issues" })
    // An item that was set aside keeps the mark its connector gave it: only what a sweep handed on is a reconciliation.
    expect(vias(db, "b")).toEqual(["poll"])
    expect(failing(db)).toEqual([])
    expect(rereads(db)).toEqual([])
    expect(desk.erased).toEqual([])
  })

  test("that fails again by id waits 3,600,000, 21,600,000 and 86,400,000 ms, and is given up after its fifth failure", async () => {
    const tracker = new ScriptedSource({ source: SOURCE })
    tracker.stream("issues").answers("b", { failure: "item_unread" })
    const desk = openDesk(tracker)
    const { db, clock } = desk.bench
    setAside(db, "b")
    queueRefetches(desk.bench, OWN, ["issues"])
    await rereadDue(desk)
    const planned = [failing(db)]
    const asked: number[][] = []

    for (const waitMs of [3_600_000, 21_600_000, 86_400_000]) {
      clock.advance(waitMs - 1)
      await rereadDue(desk)
      const before = fetched(tracker).length
      clock.advance(1)
      await rereadDue(desk)
      asked.push([before, fetched(tracker).length])
      planned.push(failing(db))
    }

    expect(asked).toEqual([
      [1, 2],
      [2, 3],
      [3, 4]
    ])
    expect(planned).toEqual([
      [failed("b", "item_unread", 2, after(3_600_000))],
      [failed("b", "item_unread", 3, after(25_200_000))],
      [failed("b", "item_unread", 4, after(111_600_000))],
      [failed("b", "item_unread", 5, null)]
    ])
    expect(rereads(db)).toEqual([])
  })

  test("asks for 50 at a time, the longest due first", async () => {
    const tracker = new ScriptedSource({ source: SOURCE })
    const desk = openDesk(tracker)
    const { db } = desk.bench
    // Each id has been due 1 ms longer than the one before it: taken in the order of the ids, the first would be left over.
    const ids = Array.from({ length: 51 }, (_, index) => `issue-${String(index).padStart(2, "0")}`)
    for (const [index, id] of ids.entries()) {
      setAside(db, id, { nextAt: after(-index) })
      tracker.stream("issues").answers(id, issue(id))
    }

    queueRefetches(desk.bench, OWN, ["issues"])
    await rereadDue(desk)

    expect(fetched(tracker)).toEqual([ids.slice(1).reverse(), ["issue-00"]])
    expect(storedEvents(db)).toHaveLength(51)
    expect(failing(db)).toEqual([])
    expect(runRecords(desk.bench)).toStrictEqual([
      runRecord(50, { outcome: "read", inserted: 50, failures: 0, missed: 0 }),
      runRecord(1, { outcome: "read", inserted: 1, failures: 0, missed: 0 })
    ])
  })

  test("an item the read says nothing of is counted as failing once more", async () => {
    const tracker = new ScriptedSource({ source: SOURCE })
    tracker.stream("issues").answers("b", issue("c"))
    const desk = openDesk(tracker)
    const { db } = desk.bench
    setAside(db, "b")

    queueRefetches(desk.bench, OWN, ["issues"])
    await rereadDue(desk)

    expect(failing(db)).toEqual([failed("b", "unanswered", 2, after(3_600_000))])
    expect(headOf(db, "c")).toMatchObject({ op: "upsert" })
    expect(runRecords(desk.bench)).toStrictEqual([runRecord(1, { outcome: "read", inserted: 1, failures: 1, missed: 0 })])
  })

  test("an item answered under a kind that is not one of its two is counted as failing once more, and is not asked for again before its next time", async () => {
    const tracker = new ScriptedSource({ source: SOURCE })
    tracker.stream("issues").answers("b", comment("b", { parentId: "a" }))
    const desk = openDesk(tracker)
    const { db, clock } = desk.bench
    setAside(db, "b")

    queueRefetches(desk.bench, OWN, ["issues"])
    await rereadDue(desk)
    clock.advance(3_599_999)
    await rereadDue(desk)

    expect(fetched(tracker)).toEqual([["b"]])
    expect(failing(db)).toEqual([failed("b", "unanswered", 2, after(3_600_000))])
    expect(rereads(db)).toEqual([waiting("issues", 3_600_000)])
  })

  test("an item of no known kind, and one of another source, are given up at the first run and counted as set aside no more", async () => {
    const tracker = new ScriptedSource({ source: SOURCE })
    tracker.stream("issues").answers("b", issue("b"))
    const desk = openDesk(tracker)
    const { db } = desk.bench
    setAside(db, "b")
    setAside(db, "m", { kind: "milestone" })
    setAside(db, "o", { source: "other" })

    queueRefetches(desk.bench, OWN, ["issues"])
    await rereadDue(desk)

    // Both stay among the stream's failures with the count they had: only their next try is taken away.
    expect(failing(db)).toEqual([
      failed("m", "item_unread", 1, null, { kind: "milestone" }),
      failed("o", "item_unread", 1, null, { source: "other" })
    ])
    expect(setAsideCounts(db, OWN)).toEqual(new Map())
    expect(streamsToReread(db, OWN)).toEqual([])
    expect(fetched(tracker)).toEqual([["b"]])
  })

  test("a limit met by id is the account's, and the items wait for its end; an unavailable source is asked again after 1,800,000 ms and not after 1,799,999", async () => {
    const tracker = new ScriptedSource({ source: SOURCE })
    tracker
      .stream("issues")
      .fetches({ fail: new RateLimitedError(Date.parse(after(690_000))) }, { fail: new UnavailableError() })
      .answers("b", issue("b"))
    const desk = openDesk(tracker)
    const { db, clock } = desk.bench
    setAside(db, "b")
    const asked: number[] = []
    const later = async (ms: number): Promise<void> => {
      clock.advance(ms)
      await rereadDue(desk)
      asked.push(fetched(tracker).length)
    }

    queueRefetches(desk.bench, OWN, ["issues"])
    await later(0)
    const limited = { until: limitedUntil(db, OWN, after(0)), jobs: rereads(db), failures: failing(db) }
    await later(689_999)
    await later(1)
    const unavailable = { jobs: rereads(db), failures: failing(db) }
    await later(1_799_999)
    await later(1)

    expect(asked).toEqual([1, 1, 2, 2, 3])
    const unchanged = [failed("b", "item_unread", 1, after(0))]
    expect(limited).toEqual({ until: after(690_000), jobs: [waiting("issues", 690_000)], failures: unchanged })
    expect(unavailable).toEqual({ jobs: [waiting("issues", 2_490_000)], failures: unchanged })
    expect(runRecords(desk.bench)).toStrictEqual([
      runRecord(1, { outcome: "limited" }),
      runRecord(1, { outcome: "unavailable" }),
      runRecord(1, { outcome: "read", inserted: 1, failures: 0, missed: 0 })
    ])
    expect(failing(db)).toEqual([])
  })

  test("a re-read that starts while its account is limited waits for the limit's end as a re-read, and reads then", async () => {
    const tracker = new ScriptedSource({ source: SOURCE })
    tracker.stream("issues").answers("b", issue("b"))
    const desk = openDesk(tracker)
    const { db, clock } = desk.bench
    setAside(db, "b")
    saveLimit(db, { accountId: OWN, resource: "requests", until: after(90_000), at: after(0) })

    queueRefetches(desk.bench, OWN, ["issues"])
    await rereadDue(desk)
    const limited = { jobs: jobs(db), fetched: fetched(tracker), failures: failing(db) }
    clock.advance(90_000)
    await rereadDue(desk)

    // The job its own request names, and no sweep: each kind of job asks for itself again.
    expect(limited).toEqual({
      jobs: [{ kind: "refetch", key: `${OWN}:issues`, status: "pending", runAt: after(90_000) }],
      fetched: [],
      failures: [failed("b", "item_unread", 1, after(0))]
    })
    expect(fetched(tracker)).toEqual([["b"]])
    expect(failing(db)).toEqual([])
    expect(rereads(db)).toEqual([])
  })

  test("a read the source refuses for the stream changes no count, is recorded with its code, and waits to be asked for again", async () => {
    const tracker = new ScriptedSource({ source: SOURCE })
    tracker.stream("issues").fetches({ fail: new ForbiddenError() }, { fail: new StreamGoneError() }).answers("b", issue("b"))
    const desk = openDesk(tracker)
    const { db } = desk.bench
    setAside(db, "b")
    const left: unknown[] = []

    for (let refusal = 0; refusal < 2; refusal++) {
      queueRefetches(desk.bench, OWN, ["issues"])
      await rereadDue(desk)
      left.push({ jobs: rereads(db), failures: failing(db) })
    }
    queueRefetches(desk.bench, OWN, ["issues"])
    await rereadDue(desk)

    const refused = { jobs: [], failures: [failed("b", "item_unread", 1, after(0))] }
    expect(left).toEqual([refused, refused])
    expect(runRecords(desk.bench)).toStrictEqual([
      runRecord(1, { outcome: "failed", error: "forbidden" }),
      runRecord(1, { outcome: "failed", error: "stream_gone" }),
      runRecord(1, { outcome: "read", inserted: 1, failures: 0, missed: 0 })
    ])
    // Neither the stream's error nor its block: the refusal is for the stream's own read to show.
    expect(rows(db, "sync_stream")).toEqual([])
    expect(headOf(db, "b")).toMatchObject({ op: "upsert" })
  })

  test("without the secret nothing is asked or written, and the job goes", async () => {
    const tracker = new ScriptedSource({ source: SOURCE })
    tracker.stream("issues").answers("b", issue("b"))
    const desk = openDesk(tracker)
    const { db, seams } = desk.bench
    setAside(db, "b")
    seams.secrets.set(sourceSecretName(OWN, "token"), null)
    const before = failing(db)

    queueRefetches(desk.bench, OWN, ["issues"])
    await rereadDue(desk)
    const unheld = { jobs: rereads(db), failures: failing(db), events: storedEvents(db), records: runRecords(desk.bench) }
    seams.secrets.set(sourceSecretName(OWN, "token"), TRACKER_TOKEN)
    queueRefetches(desk.bench, OWN, ["issues"])
    await rereadDue(desk)

    expect(unheld).toEqual({ jobs: [], failures: before, events: [], records: [runRecord(1, { outcome: "secret_not_held" })] })
    expect(headOf(db, "b")).toMatchObject({ op: "upsert" })
    expect(failing(db)).toEqual([])
  })

  test("a credential the source refuses by id is the account's check problem, told once, and changes no count", async () => {
    const tracker = new ScriptedSource({ source: SOURCE })
    tracker.stream("issues").fetches({ fail: new AuthFailedError() })
    const desk = openDesk(tracker)
    const { db } = desk.bench
    setAside(db, "b")
    const before = failing(db)

    queueRefetches(desk.bench, OWN, ["issues"])
    await rereadDue(desk)

    expect(readAccountState(db, OWN)?.check?.answer?.problem).toBe("auth_failed")
    expect(desk.changed).toEqual([OWN])
    // What asks for the account's reads asks for the re-read again, and a run ends at once until a check the source answers otherwise.
    expect({ jobs: rereads(db), failures: failing(db), events: storedEvents(db), records: runRecords(desk.bench) }).toEqual({
      jobs: [],
      failures: before,
      events: [],
      records: [runRecord(1, { outcome: "auth_failed" })]
    })
  })

  test("a read that was called off while it answered stores nothing", async () => {
    const tracker = new ScriptedSource({ source: SOURCE })
    tracker.stream("issues").fetches({ pauseMs: 5_000 }).answers("b", issue("b"))
    const desk = openDesk(tracker)
    const { db, clock } = desk.bench
    setAside(db, "b")
    queueRefetches(desk.bench, OWN, ["issues"])

    const running = rereadDue(desk)
    await clock.turn()
    desk.stops.stop(OWN)
    await running

    expect(storedEvents(db)).toEqual([])
    expect(failing(db)).toEqual([failed("b", "item_unread", 1, after(0))])
    expect(rereads(db)).toEqual([])
    expect(runRecords(desk.bench)).toStrictEqual([runRecord(1, { outcome: "stopped" })])
  })

  test("an answer that arrives after the read was called off is not stored", async () => {
    const tracker = new ScriptedSource({ source: SOURCE })
    tracker.stream("issues").fetches({ pauseMs: 5_000 }).answers("b", issue("b"))
    const desk = openDesk(tracker)
    const { db, clock } = desk.bench
    setAside(db, "b")
    queueRefetches(desk.bench, OWN, ["issues"])

    const running = rereadDue(desk, unhearing(tracker))
    await clock.turn()
    desk.stops.stop(OWN)
    clock.advance(5_000)
    await running

    expect(storedEvents(db)).toEqual([])
    expect(failing(db)).toEqual([failed("b", "item_unread", 1, after(0))])
    expect(rereads(db)).toEqual([])
    expect(runRecords(desk.bench)).toStrictEqual([runRecord(1, { outcome: "stopped", durationMs: 5_000 })])
  })

  test("what a read by id throws that is no outcome of a source's is the queue's to try again, and writes nothing", async () => {
    const tracker = new ScriptedSource({ source: SOURCE })
    tracker
      .stream("issues")
      .fetches({ fail: new TypeError("made up") })
      .answers("b", issue("b"))
    const desk = openDesk(tracker)
    const { db, clock, logger } = desk.bench
    setAside(db, "b")

    queueRefetches(desk.bench, OWN, ["issues"])
    await rereadDue(desk)
    const tried = { jobs: rereads(db), failures: failing(db), records: logger.records.map(({ scope, event }) => [scope, event]) }
    clock.advance(30_000)
    await rereadDue(desk)

    expect(tried).toEqual({
      jobs: [waiting("issues", 30_000)],
      failures: [failed("b", "item_unread", 1, after(0))],
      records: [["jobs", "job_failed"]]
    })
    expect(rows(db, "sync_stream")).toEqual([])
    expect(headOf(db, "b")).toMatchObject({ op: "upsert" })
    logger.assertNoContent(["made up"])
  })

  test("a deletion the read brings tells of the answers that lost what they said", async () => {
    const tracker = new ScriptedSource({ source: SOURCE })
    tracker.stream("issues").answers("b", "deleted")
    const desk = openDesk(tracker)
    const { db } = desk.bench
    storeIn(desk.bench, "issues", [issue("b")])
    answeredFrom(db, "b")
    setAside(db, "b")

    queueRefetches(desk.bench, OWN, ["issues"])
    await rereadDue(desk)

    expect(desk.erased).toEqual([["answer-1"]])
    expect(readAnswer(db, "answer-1")?.text).toBeNull()
    expect(headOf(db, "b")).toMatchObject({ op: "tombstone" })
    expect(failing(db)).toEqual([])
  })

  test("a deletion a read by id brings tells whose facts it changed, once its part is stored, after the answers it erased", async () => {
    const tracker = new ScriptedSource({ source: SOURCE })
    tracker.stream("issues").answers("b", "deleted")
    const desk = openDesk(tracker)
    const { db } = desk.bench
    storeIn(desk.bench, "issues", [issue("b")])
    await drain(desk.bench, factDerivationHandlers(desk.bench), { ignoreDelays: true })
    const claimed = db.all("SELECT DISTINCT object_id AS objectId FROM claim WHERE predicate = 'status'")
    answeredFrom(db, "b")
    setAside(db, "b")

    queueRefetches(desk.bench, OWN, ["issues"])
    await rereadDue(desk)

    expect(claimed).toEqual([{ objectId: "b" }])
    expect(desk.told).toEqual([
      ["answers", ["answer-1"]],
      ["facts", [entityIdOf({ accountId: OWN, source: SOURCE, objectId: "b" })]]
    ])
  })

  // What a new version says is the facts job's to read, and that job tells once it has.
  test("a new version a read by id brings of an item whose facts were read tells nothing of them", async () => {
    const tracker = new ScriptedSource({ source: SOURCE })
    tracker.stream("issues").answers("b", issue("b", { fields: { status: "Done", assignee: "Theo Brandt" } }, { occurredAt: at(5) }))
    const desk = openDesk(tracker)
    const { db } = desk.bench
    storeIn(desk.bench, "issues", [issue("b")])
    await drain(desk.bench, factDerivationHandlers(desk.bench), { ignoreDelays: true })
    setAside(db, "b")

    queueRefetches(desk.bench, OWN, ["issues"])
    await rereadDue(desk)

    expect(vias(db, "b")).toEqual(["poll", "poll"])
    expect(desk.told).toEqual([])
  })

  test.each([
    ["hidden", "absent"],
    ["deleted", "tombstone"]
  ] as const)("an item the source says is %s is removed where this stream holds it, and is failing no longer", async (how, op) => {
    const tracker = new ScriptedSource({ source: SOURCE })
    tracker.stream("issues").answers("b", how)
    const desk = openDesk(tracker)
    const { db } = desk.bench
    storeIn(desk.bench, "issues", [issue("b")])
    setAside(db, "b")

    queueRefetches(desk.bench, OWN, ["issues"])
    await rereadDue(desk)

    expect(headOf(db, "b")).toMatchObject({ op, stream: "issues" })
    expect(failing(db)).toEqual([])
  })

  test("what a sweep handed on is read after what is set aside, marked as reconciling, and the hand-over ends when nothing of it is left", async () => {
    const tracker = new ScriptedSource({ source: SOURCE })
    const desk = openDesk(tracker)
    const { db } = desk.bench
    const missing = ["missing-1", "missing-2", "missing-3"]
    storeIn(
      desk.bench,
      "issues",
      missing.map((id) => issue(id))
    )
    sweepTo(db, ISSUES, "reading")
    const due = Array.from({ length: 49 }, (_, index) => `due-${String(index).padStart(2, "0")}`)
    for (const id of due) {
      setAside(db, id)
      tracker.stream("issues").answers(id, issue(id))
    }
    // The source shows each as it is now, in a version the store does not hold yet.
    for (const id of missing) tracker.stream("issues").answers(id, issue(id, {}, { occurredAt: at(30) }))

    queueRefetches(desk.bench, OWN, ["issues"])
    await rereadDue(desk)

    expect(fetched(tracker)).toEqual([
      [...due, "missing-1"],
      ["missing-2", "missing-3"]
    ])
    expect(missing.map((id) => vias(db, id))).toEqual(missing.map(() => ["poll", "reconcile"]))
    expect(vias(db, "due-00")).toEqual(["poll"])
    expect(gathered(db)).toEqual([])
    expect(readSweep(db, ISSUES)?.phase).toBe("idle")
    expect(runRecords(desk.bench)).toStrictEqual([
      runRecord(50, { outcome: "read", inserted: 50, failures: 0, missed: 1 }),
      runRecord(2, { outcome: "read", inserted: 2, failures: 0, missed: 2 })
    ])
  })

  test("what a sweep handed on is not read while the sweep is held back", async () => {
    const tracker = new ScriptedSource({ source: SOURCE })
    const desk = openDesk(tracker)
    const { db } = desk.bench
    const missing = ["missing-1", "missing-2", "missing-3"]
    storeIn(
      desk.bench,
      "issues",
      missing.map((id) => issue(id))
    )
    sweepTo(db, ISSUES, "held")
    const due = Array.from({ length: 49 }, (_, index) => `due-${String(index).padStart(2, "0")}`)
    for (const id of due) {
      setAside(db, id)
      tracker.stream("issues").answers(id, issue(id))
    }

    queueRefetches(desk.bench, OWN, ["issues"])
    await rereadDue(desk)

    expect(fetched(tracker)).toEqual([due])
    expect(gathered(db)).toEqual(missing.map((objectId) => ({ stream: "issues", objectId, found: "missing" })))
    expect(readSweep(db, ISSUES)?.phase).toBe("held")
  })

  // A comparison can span two runs of the sweep, and a sweep given up keeps what it gathered until the next one empties it.
  test.each([
    ["is comparing", "comparing"],
    ["was given up", "idle"]
  ])("what a sweep that %s found missing is not read, and stays live", async (stands, phase) => {
    const tracker = new ScriptedSource({ source: SOURCE })
    const desk = openDesk(tracker)
    const { db } = desk.bench
    const missing = ["missing-1", "missing-2", "missing-3"]
    storeIn(
      desk.bench,
      "issues",
      missing.map((id) => issue(id))
    )
    sweepTo(db, ISSUES, "comparing")
    if (stands === "was given up") giveUpSweep(db, ISSUES, { error: "schema_drift", dueAt: after(DAY), at: after(0) })
    setAside(db, "due-00")
    tracker.stream("issues").answers("due-00", issue("due-00"))
    for (const id of missing) tracker.stream("issues").answers(id, "deleted")

    queueRefetches(desk.bench, OWN, ["issues"])
    await rereadDue(desk)

    expect(fetched(tracker)).toEqual([["due-00"]])
    expect(missing.map((id) => headOf(db, id)?.op)).toEqual(["upsert", "upsert", "upsert"])
    expect(gathered(db)).toEqual(missing.map((objectId) => ({ stream: "issues", objectId, found: "missing" })))
    expect(readSweep(db, ISSUES)?.phase).toBe(phase)
  })

  test("an object a listing named while the store held it out of sight is read again in the stream, live, and no listing's miss", async () => {
    const tracker = new ScriptedSource({ source: SOURCE })
    tracker.stream("issues").answers("h", issue("h"))
    const desk = openDesk(tracker)
    const { db } = desk.bench
    storeIn(desk.bench, "issues", [issue("h"), removal("absent", issue("h"), at(5))])
    sweepTo(db, ISSUES, "reading", ["h"])

    queueRefetches(desk.bench, OWN, ["issues"])
    await rereadDue(desk)

    expect(gathered(db)).toEqual([])
    expect(headOf(db, "h")).toMatchObject({ op: "upsert", stream: "issues" })
    expect(vias(db, "h")).toEqual(["poll", "poll", "reconcile"])
    expect(runRecords(desk.bench)).toStrictEqual([runRecord(1, { outcome: "read", inserted: 1, failures: 0, missed: 0 })])
  })

  test("an item that is both set aside and handed on is asked for once", async () => {
    const tracker = new ScriptedSource({ source: SOURCE })
    tracker.stream("issues").answers("x", issue("x", {}, { occurredAt: at(30) }))
    const desk = openDesk(tracker)
    const { db } = desk.bench
    storeIn(desk.bench, "issues", [issue("x")])
    sweepTo(db, ISSUES, "reading")
    setAside(db, "x")

    queueRefetches(desk.bench, OWN, ["issues"])
    await rereadDue(desk)

    expect(fetched(tracker)).toEqual([["x"]])
    expect(failing(db)).toEqual([])
    expect(gathered(db)).toEqual([])
    expect(readSweep(db, ISSUES)?.phase).toBe("idle")
  })

  test("an id set aside under one of its two kinds and handed on under the other is asked for under each", async () => {
    const tracker = new ScriptedSource({ source: SOURCE })
    tracker.stream("issues").answers("x", issue("x", {}, { occurredAt: at(30) }))
    const desk = openDesk(tracker)
    const { db } = desk.bench
    storeIn(desk.bench, "issues", [issue("x")])
    sweepTo(db, ISSUES, "reading")
    setAside(db, "x", { kind: "pull_request" })

    queueRefetches(desk.bench, OWN, ["issues"])
    await rereadDue(desk)

    const asked = tracker.calls.flatMap((call) => (call.method === "fetch" ? [call.items] : []))
    expect(asked).toEqual([
      [
        { objectId: "x", kind: "pull_request" },
        { objectId: "x", kind: "issue" }
      ]
    ])
    expect(failing(db)).toEqual([])
    expect(gathered(db)).toEqual([])
  })

  test("an item a sweep handed on that the source cannot read, or says nothing of, is set aside for 600,000 ms and leaves the hand-over", async () => {
    const tracker = new ScriptedSource({ source: SOURCE })
    tracker.stream("issues").answers("x", { failure: "item_unread" }).answers("y", issue("z"))
    const desk = openDesk(tracker)
    const { db } = desk.bench
    storeIn(desk.bench, "issues", [issue("x"), issue("y")])
    sweepTo(db, ISSUES, "reading")

    queueRefetches(desk.bench, OWN, ["issues"])
    await rereadDue(desk)

    expect(fetched(tracker)).toEqual([["x", "y"]])
    expect(gathered(db)).toEqual([])
    expect(failing(db)).toEqual([failed("x", "item_unread", 1, after(600_000)), failed("y", "unanswered", 1, after(600_000))])
    expect(["x", "y"].map((id) => headOf(db, id)?.op)).toEqual(["upsert", "upsert"])
    expect(readSweep(db, ISSUES)?.phase).toBe("idle")
    expect(rereads(db)).toEqual([waiting("issues", 600_000)])
  })

  test("an object the comparison found missing that another stream has stored since is not asked for, and stays live", async () => {
    const tracker = new ScriptedSource({ source: SOURCE })
    const desk = openDesk(tracker, ["issues:A", "issues:B"])
    const { db } = desk.bench
    const teamA = { accountId: OWN, stream: "issues:A" }
    storeIn(desk.bench, "issues:A", [issue("x")])
    sweepTo(db, teamA, "reading")
    storeIn(desk.bench, "issues:B", [issue("x", {}, { occurredAt: at(30) })])

    queueRefetches(desk.bench, OWN, ["issues:A", "issues:B"])
    await rereadDue(desk)

    expect(fetched(tracker)).toEqual([])
    expect(headOf(db, "x")).toMatchObject({ op: "upsert", stream: "issues:B" })
    expect(readSweep(db, teamA)?.phase).toBe("idle")
  })

  test("a set-aside item that another stream has stored since is not put out of sight by this stream's answer", async () => {
    const tracker = new ScriptedSource({ source: SOURCE })
    tracker.stream("issues:A").answers("b", "hidden")
    const desk = openDesk(tracker, ["issues:A", "issues:B"])
    const { db } = desk.bench
    setAside(db, "b", { stream: "issues:A" })
    storeIn(desk.bench, "issues:B", [issue("b")])

    queueRefetches(desk.bench, OWN, ["issues:A", "issues:B"])
    await rereadDue(desk)

    expect(headOf(db, "b")).toMatchObject({ op: "upsert", stream: "issues:B" })
    expect(failing(db)).toEqual([failed("b", "unanswered", 2, after(3_600_000), { stream: "issues:A" })])
  })

  test("a set-aside item whose live version names no stream is not put out of sight by the stream's answer", async () => {
    const tracker = new ScriptedSource({ source: SOURCE })
    tracker.stream("issues").answers("b", "hidden")
    const desk = openDesk(tracker)
    const { db } = desk.bench
    storeIn(desk.bench, "issues", [issue("b")])
    // As a database written before the stream of an object's newest version was recorded holds it.
    db.run("UPDATE object_head SET stream = NULL WHERE object_id = ?", "b")
    setAside(db, "b")

    queueRefetches(desk.bench, OWN, ["issues"])
    await rereadDue(desk)

    expect(fetched(tracker)).toEqual([["b"]])
    expect(headOf(db, "b")).toMatchObject({ op: "upsert", stream: null })
    expect(failing(db)).toEqual([failed("b", "unanswered", 2, after(3_600_000))])
  })

  test("a deletion is stored whatever stream holds the item live", async () => {
    const tracker = new ScriptedSource({ source: SOURCE })
    tracker.stream("issues:A").answers("b", "deleted")
    const desk = openDesk(tracker, ["issues:A", "issues:B"])
    const { db } = desk.bench
    setAside(db, "b", { stream: "issues:A" })
    storeIn(desk.bench, "issues:B", [issue("b")])

    queueRefetches(desk.bench, OWN, ["issues:A", "issues:B"])
    await rereadDue(desk)

    expect(headOf(db, "b")).toMatchObject({ op: "tombstone" })
    expect(failing(db)).toEqual([])
  })

  test("an item the source says is hidden that another stream holds out of sight already is answered", async () => {
    const tracker = new ScriptedSource({ source: SOURCE })
    tracker.stream("issues:A").answers("b", "hidden")
    const desk = openDesk(tracker, ["issues:A", "issues:B"])
    const { db } = desk.bench
    setAside(db, "b", { stream: "issues:A" })
    storeIn(desk.bench, "issues:B", [issue("b"), removal("absent", issue("b"), at(5))])

    queueRefetches(desk.bench, OWN, ["issues:A", "issues:B"])
    await rereadDue(desk)

    expect(headOf(db, "b")).toMatchObject({ op: "absent", stream: "issues:B" })
    expect(failing(db)).toEqual([])
  })

  test("an object the read says is gone that was not asked for is left as it is", async () => {
    const tracker = new ScriptedSource({ source: SOURCE })
    tracker.stream("issues").answers("b", issue("b"))
    const desk = openDesk(tracker)
    const { db } = desk.bench
    storeIn(desk.bench, "issues", [issue("z")])
    setAside(db, "b")
    const besideIt = answering(tracker, (reading) => ({
      ...reading,
      gone: [...reading.gone, { objectId: "z", kind: "issue", how: "deleted" }]
    }))

    queueRefetches(desk.bench, OWN, ["issues"])
    await rereadDue(desk, besideIt)

    expect(headOf(db, "z")).toMatchObject({ op: "upsert" })
    expect(storedEvents(db).filter((event) => event.objectId === "z")).toEqual([
      expect.objectContaining({ op: "upsert", payload: issue("z").payload })
    ])
    expect(headOf(db, "b")).toMatchObject({ op: "upsert" })
  })

  test("a connector that cannot read by id is asked nothing, and the job goes", async () => {
    const tracker = new ScriptedSource({ source: SOURCE })
    const desk = openDesk(tracker)
    const { db, logger } = desk.bench
    setAside(db, "b")
    const unable: ConnectorEntry<"fixture"> = {
      ...tracker.entry,
      build: (options) => ({ ...tracker.entry.build(options), fetch: undefined })
    }

    queueRefetches(desk.bench, OWN, ["issues"])
    await rereadDue(desk, unable)

    expect(tracker.calls).toEqual([])
    expect(rereads(db)).toEqual([])
    // A run that asked nothing writes nothing and logs nothing: neither a record nor a failure of the job.
    expect(failing(db)).toEqual([failed("b", "item_unread", 1, after(0))])
    expect(logger.records).toEqual([])
  })

  test.each<["issue" | "pull_request", "issue" | "pull_request"]>([
    ["issue", "pull_request"],
    ["pull_request", "issue"]
  ])(
    "an item set aside as %s that the source answers as %s of the same id is answered, and is not asked for again",
    async (asked, answered) => {
      const tracker = new ScriptedSource({ source: SOURCE })
      tracker.stream("issues").answers("b", asKind(issue("b"), answered))
      const desk = openDesk(tracker)
      const { db } = desk.bench
      setAside(db, "b", { kind: asked })

      queueRefetches(desk.bench, OWN, ["issues"])
      await rereadDue(desk)

      expect(failing(db)).toEqual([])
      expect(headOf(db, "b")).toMatchObject({ kind: answered, op: "upsert" })
      expect(rereads(db)).toEqual([])
      expect(fetched(tracker)).toEqual([["b"]])
      // Not counted as failing on the way: the read failed at nothing.
      expect(runRecords(desk.bench)).toStrictEqual([runRecord(1, { outcome: "read", inserted: 1, failures: 0, missed: 0 })])
    }
  )

  test.each(["comment", "document"])(
    "an item set aside as a %s, which is neither of an item's two kinds, is not answered by an issue of the same id, and is counted as failing once more",
    async (kind) => {
      const tracker = new ScriptedSource({ source: SOURCE })
      tracker.stream("issues").answers("b", issue("b"))
      const desk = openDesk(tracker)
      const { db } = desk.bench
      setAside(db, "b", { kind })

      queueRefetches(desk.bench, OWN, ["issues"])
      await rereadDue(desk)

      expect(failing(db)).toEqual([failed("b", "unanswered", 2, after(3_600_000), { kind })])
    }
  )

  test("an entry of gone, or a failure, under the item's other kind answers it too", async () => {
    const tracker = new ScriptedSource({ source: SOURCE })
    tracker.stream("issues").answers("c", "deleted").answers("d", { failure: "item_unread" })
    const desk = openDesk(tracker)
    const { db } = desk.bench
    storeIn(desk.bench, "issues", [issue("c")])
    setAside(db, "c")
    setAside(db, "d")
    // The source names both as pull requests now.
    const asPullRequests = answering(tracker, (reading) => ({
      ...reading,
      gone: reading.gone.map((entry) => ({ ...entry, kind: "pull_request" as const })),
      failures: reading.failures.map((failure) => ({ ...failure, kind: "pull_request" }))
    }))

    queueRefetches(desk.bench, OWN, ["issues"])
    await rereadDue(desk, asPullRequests)

    expect(headOf(db, "c")).toMatchObject({ op: "tombstone" })
    expect(failing(db)).toEqual([failed("d", "item_unread", 1, after(600_000), { kind: "pull_request" })])
  })

  test("a handed-over item answered under its other kind leaves the hand-over", async () => {
    const tracker = new ScriptedSource({ source: SOURCE })
    tracker.stream("issues").answers("x", asKind(issue("x", {}, { occurredAt: at(30) }), "pull_request"))
    const desk = openDesk(tracker)
    const { db } = desk.bench
    storeIn(desk.bench, "issues", [issue("x")])
    sweepTo(db, ISSUES, "reading")

    queueRefetches(desk.bench, OWN, ["issues"])
    await rereadDue(desk)

    expect(gathered(db)).toEqual([])
    expect(vias(db, "x")).toEqual(["poll", "reconcile"])
    expect(headOf(db, "x")).toMatchObject({ kind: "pull_request", op: "upsert" })
    expect(readSweep(db, ISSUES)?.phase).toBe("idle")
    expect(failing(db)).toEqual([])
  })

  test("logs one record a run that asked its source, with counts and no stream's name or item's id", async () => {
    const tracker = new ScriptedSource({ source: SOURCE })
    const stream = "issues:launch-codes"
    tracker.stream(stream).answers("issue-zebrafinch", issue("issue-zebrafinch"))
    const desk = openDesk(tracker, [stream])
    const { db, logger } = desk.bench
    setAside(db, "issue-zebrafinch", { stream })

    queueRefetches(desk.bench, OWN, [stream])
    await rereadDue(desk)

    expect(logger.records).toStrictEqual([runRecord(1, { outcome: "read", inserted: 1, failures: 0, missed: 0 })])
    logger.assertNoContent(["launch-codes", "zebrafinch"])
  })
})

describe("a read by id that is rejected for a reply that does not fit", () => {
  test("asks for each of several items alone: the others are read and that one is counted", async () => {
    const tracker = new ScriptedSource({ source: SOURCE })
    const desk = openDesk(tracker)
    const { db, logger } = desk.bench
    const ids = ["i-1", "i-2", "i-3", "i-4", "i-5", "i-6"]
    for (const id of ids) {
      setAside(db, id)
      tracker.stream("issues").answers(id, issue(id))
    }

    queueRefetches(desk.bench, OWN, ["issues"])
    await rereadDue(desk, rejecting(tracker, unfitWith("i-3")))

    expect(fetched(tracker)).toEqual([ids, ...ids.map((id) => [id])])
    expect(ids.map((id) => headOf(db, id)?.op)).toEqual(["upsert", "upsert", undefined, "upsert", "upsert", "upsert"])
    expect(failing(db)).toEqual([failed("i-3", "schema_drift", 2, after(3_600_000))])
    expect(rereads(db)).toEqual([waiting("issues", 3_600_000)])
    // The run's one record, and no failure of the job: what could be read was.
    expect(logger.records).toStrictEqual([
      runRecord(6, { outcome: "read", inserted: 5, failures: 1, missed: 0, rejected: 1, path: UNFIT_AT })
    ])
  })

  test("counts one item that was asked for alone, with one call", async () => {
    const tracker = new ScriptedSource({ source: SOURCE })
    tracker
      .stream("issues")
      .fetches({ fail: new SchemaDriftError("data.issues.nodes.0.id") })
      .answers("b", issue("b"))
    const desk = openDesk(tracker)
    const { db } = desk.bench
    setAside(db, "b")

    queueRefetches(desk.bench, OWN, ["issues"])
    await rereadDue(desk)

    expect(fetched(tracker)).toEqual([["b"]])
    expect(failing(db)).toEqual([failed("b", "schema_drift", 2, after(3_600_000))])
    expect(runRecords(desk.bench)).toStrictEqual([
      runRecord(1, { outcome: "read", inserted: 0, failures: 1, missed: 0, rejected: 1, path: "data.issues.nodes.0.id" })
    ])
  })

  // A path is kept only in the form of a schema's keys and positions: what a reply said never reaches the record.
  test("records the path where the reply of the last item counted did not fit, and none where that was no path", async () => {
    const tracker = new ScriptedSource({ source: SOURCE })
    const desk = openDesk(tracker)
    const { db, logger } = desk.bench
    for (const id of ["a", "b"]) {
      setAside(db, id)
      tracker.stream("issues").answers(id, issue(id))
    }
    // Each is rejected alone too: `a` at a path, and `b`, asked for last, at what holds a value.
    const neitherFits = rejecting(tracker, (items) =>
      items.length === 1 && items.some(({ objectId }) => objectId === "b")
        ? new SchemaDriftError("data.issue.title: Zebrafinch quorum")
        : new SchemaDriftError(UNFIT_AT)
    )

    queueRefetches(desk.bench, OWN, ["issues"])
    await rereadDue(desk, neitherFits)

    expect(failing(db)).toEqual([failed("a", "schema_drift", 2, after(3_600_000)), failed("b", "schema_drift", 2, after(3_600_000))])
    expect(runRecords(desk.bench)).toStrictEqual([runRecord(2, { outcome: "read", inserted: 0, failures: 2, missed: 0, rejected: 2 })])
    logger.assertNoContent(["Zebrafinch"])
  })

  test("of 60 items of which one can never be read, 59 are stored at once", async () => {
    const tracker = new ScriptedSource({ source: SOURCE })
    const desk = openDesk(tracker)
    const { db } = desk.bench
    const ids = Array.from({ length: 60 }, (_, index) => `issue-${String(index).padStart(2, "0")}`)
    for (const id of ids) {
      setAside(db, id)
      tracker.stream("issues").answers(id, issue(id))
    }
    const first = ids.slice(0, 50)

    queueRefetches(desk.bench, OWN, ["issues"])
    await rereadDue(desk, rejecting(tracker, unfitWith("issue-07")))

    expect(fetched(tracker)).toEqual([first, ...first.map((id) => [id]), ids.slice(50)])
    expect(ids.filter((id) => headOf(db, id)?.op === "upsert")).toEqual(ids.filter((id) => id !== "issue-07"))
    expect(failing(db)).toEqual([failed("issue-07", "schema_drift", 2, after(3_600_000))])
  })

  test("the deletions a sweep found arrive though an item set aside beside them can never be read", async () => {
    const tracker = new ScriptedSource({ source: SOURCE })
    const missing = ["missing-1", "missing-2", "missing-3"]
    tracker.stream("issues").answers("b", issue("b"))
    for (const id of missing) tracker.stream("issues").answers(id, "deleted")
    const desk = openDesk(tracker)
    const { db } = desk.bench
    storeIn(
      desk.bench,
      "issues",
      missing.map((id) => issue(id))
    )
    sweepTo(db, ISSUES, "reading")
    setAside(db, "b")

    queueRefetches(desk.bench, OWN, ["issues"])
    await rereadDue(desk, rejecting(tracker, unfitWith("b")))

    expect(fetched(tracker)).toEqual([["b", ...missing], ["b"], ...missing.map((id) => [id])])
    expect(missing.map((id) => headOf(db, id)?.op)).toEqual(["tombstone", "tombstone", "tombstone"])
    expect(failing(db)).toEqual([failed("b", "schema_drift", 2, after(3_600_000))])
    expect(gathered(db)).toEqual([])
    expect(readSweep(db, ISSUES)?.phase).toBe("idle")
    expect(runRecords(desk.bench)).toStrictEqual([
      runRecord(4, { outcome: "read", inserted: 3, failures: 1, missed: 0, rejected: 1, path: UNFIT_AT })
    ])
  })

  test("counts each item asked for alone that the source still shows as one the listing missed", async () => {
    const tracker = new ScriptedSource({ source: SOURCE })
    const missing = ["missing-1", "missing-2"]
    for (const id of missing) tracker.stream("issues").answers(id, issue(id, {}, { occurredAt: at(30) }))
    const desk = openDesk(tracker)
    const { db } = desk.bench
    storeIn(
      desk.bench,
      "issues",
      missing.map((id) => issue(id))
    )
    sweepTo(db, ISSUES, "reading")

    queueRefetches(desk.bench, OWN, ["issues"])
    await rereadDue(desk, rejecting(tracker, unfitTogether))

    expect(fetched(tracker)).toEqual([missing, ...missing.map((id) => [id])])
    expect(missing.map((id) => vias(db, id))).toEqual([
      ["poll", "reconcile"],
      ["poll", "reconcile"]
    ])
    expect(runRecords(desk.bench)).toStrictEqual([runRecord(2, { outcome: "read", inserted: 2, failures: 0, missed: 2 })])
  })

  test.each([
    [19_999, ["a", "b", "c"]],
    [20_000, ["a"]]
  ])("items asked for alone %i ms into a run", async (ms, alone) => {
    const tracker = new ScriptedSource({ source: SOURCE })
    const desk = openDesk(tracker)
    const { db, clock } = desk.bench
    const ids = ["a", "b", "c"]
    for (const id of ids) {
      setAside(db, id)
      tracker.stream("issues").answers(id, issue(id))
    }
    queueRefetches(desk.bench, OWN, ["issues"])

    // One run alone: the call of the three is rejected once it has taken so long, and one item asked for alone is not.
    const running = runDue(desk.bench, rereadHandlers(desk.seams, rejecting(tracker, unfitTogether, ms)), { limit: 1 })
    await clock.turn()
    clock.advance(ms)
    await running

    expect(fetched(tracker)).toEqual([ids, ...alone.map((id) => [id])])
    expect(ids.filter((id) => headOf(db, id)?.op === "upsert")).toEqual(alone)
    expect(failing(db)).toEqual(ids.filter((id) => !alone.includes(id)).map((id) => failed(id, "item_unread", 1, after(0))))
    expect(rereads(db)).toEqual([waiting("issues", ms)])
    expect(runRecords(desk.bench)).toStrictEqual([
      runRecord(3, { outcome: "read", inserted: alone.length, failures: 0, missed: 0, durationMs: ms })
    ])
  })

  test("a limit met while items are asked for alone ends the run as limited, and what was read stays", async () => {
    const tracker = new ScriptedSource({ source: SOURCE })
    const desk = openDesk(tracker)
    const { db } = desk.bench
    for (const id of ["a", "b", "c"]) {
      setAside(db, id)
      tracker.stream("issues").answers(id, issue(id))
    }
    // The call of the three does not fit, and the second call of one item meets the account's limit.
    const limited = rejecting(tracker, (items) =>
      items.length === 1 && items.some(({ objectId }) => objectId === "b")
        ? new RateLimitedError(Date.parse(after(90_000)))
        : unfitTogether(items)
    )

    queueRefetches(desk.bench, OWN, ["issues"])
    await rereadDue(desk, limited)

    expect(fetched(tracker)).toEqual([["a", "b", "c"], ["a"], ["b"]])
    expect(headOf(db, "a")).toMatchObject({ op: "upsert" })
    expect(failing(db)).toEqual([failed("b", "item_unread", 1, after(0)), failed("c", "item_unread", 1, after(0))])
    expect(limitedUntil(db, OWN, after(0))).toBe(after(90_000))
    expect(rereads(db)).toEqual([waiting("issues", 90_000)])
    expect(runRecords(desk.bench)).toStrictEqual([runRecord(3, { outcome: "limited" })])
  })

  test("gives the event loop its turn before it asks for each item alone", async () => {
    const tracker = new ScriptedSource({ source: SOURCE })
    const desk = openDesk(tracker)
    const { db } = desk.bench
    const ids = ["a", "b", "c"]
    for (const id of ids) {
      setAside(db, id)
      tracker.stream("issues").answers(id, issue(id))
    }
    queueRefetches(desk.bench, OWN, ["issues"])
    const seen: unknown[] = []

    const { clock, running } = rereadHolding(desk, rejecting(tracker, unfitTogether))
    for (let turn = 0; turn < ids.length; turn++) {
      await eventLoopTurn()
      // What had been asked for and stored when the run gave the event loop its turn.
      seen.push({ turns: clock.waiting, asked: fetched(tracker).length, stored: storedEvents(db).length })
      clock.release()
    }
    await running

    expect(seen).toEqual([
      { turns: 1, asked: 1, stored: 0 },
      { turns: 1, asked: 2, stored: 1 },
      { turns: 1, asked: 3, stored: 2 }
    ])
    expect(fetched(tracker)).toEqual([ids, ["a"], ["b"], ["c"]])
    expect(storedEvents(db)).toHaveLength(3)
  })

  test("a stop in the turn before an item is asked for alone ends the run as stopped, and what was read stays", async () => {
    const tracker = new ScriptedSource({ source: SOURCE })
    const desk = openDesk(tracker)
    const { db } = desk.bench
    for (const id of ["a", "b", "c"]) {
      setAside(db, id)
      tracker.stream("issues").answers(id, issue(id))
    }
    queueRefetches(desk.bench, OWN, ["issues"])

    const { clock, running } = rereadHolding(desk, rejecting(tracker, unfitTogether))
    await eventLoopTurn()
    clock.release()
    await eventLoopTurn()
    desk.stops.stop(OWN)
    clock.release()
    await running

    expect(headOf(db, "a")).toMatchObject({ op: "upsert" })
    expect(failing(db)).toEqual([failed("b", "item_unread", 1, after(0)), failed("c", "item_unread", 1, after(0))])
    expect(rereads(db)).toEqual([])
    expect(runRecords(desk.bench)).toStrictEqual([runRecord(3, { outcome: "stopped" })])
  })
})

describe("the removals of a read by id", () => {
  test("removals that take 100 chunks in all are one part, and one more is another", async () => {
    const desk = openDesk()
    const { db } = desk.bench
    const ids = ["a", "b", "c"]
    await storeCommented(desk.bench, { a: 49, b: 49, c: 0 })
    deletedById(desk.bench, ...ids)
    answeredFrom(db, "c")
    queueRefetches(desk.bench, OWN, ["issues"])
    const weights = ids.map((id) => chunksNaming(db, id))

    const { clock, running } = rereadHolding(desk)
    await eventLoopTurn()
    const held = { turns: clock.waiting, heads: ids.map((id) => headOf(db, id)?.op), erased: [...desk.erased] }
    await letGo(clock, running)

    expect(weights).toEqual([50, 50, 1])
    expect(held).toEqual({ turns: 1, heads: ["tombstone", "tombstone", "upsert"], erased: [] })
    expect(ids.map((id) => headOf(db, id)?.op)).toEqual(["tombstone", "tombstone", "tombstone"])
    // Told once the part that took the answer's words is stored.
    expect(desk.erased).toEqual([["answer-1"]])
    expect(runRecords(desk.bench)).toStrictEqual([runRecord(3, { outcome: "read", inserted: 3, failures: 0, missed: 0 })])
  })

  test("removals that take 101 chunks in all are two parts", async () => {
    const desk = openDesk()
    const { db } = desk.bench
    await storeCommented(desk.bench, { a: 49, b: 50 })
    deletedById(desk.bench, "a", "b")
    queueRefetches(desk.bench, OWN, ["issues"])
    const weights = ["a", "b"].map((id) => chunksNaming(db, id))

    const { clock, running } = rereadHolding(desk)
    await eventLoopTurn()
    const held = { turns: clock.waiting, heads: ["a", "b"].map((id) => headOf(db, id)?.op) }
    await letGo(clock, running)

    expect(weights).toEqual([50, 51])
    expect(held).toEqual({ turns: 1, heads: ["tombstone", "upsert"] })
    expect(["a", "b"].map((id) => headOf(db, id)?.op)).toEqual(["tombstone", "tombstone"])
  })

  test("a removal that takes more than 100 chunks by itself is a part of its own, and is stored whole", async () => {
    const desk = openDesk()
    const { db } = desk.bench
    await storeCommented(desk.bench, { a: 100, b: 0 })
    deletedById(desk.bench, "a", "b")
    queueRefetches(desk.bench, OWN, ["issues"])
    const weights = ["a", "b"].map((id) => chunksNaming(db, id))

    const { clock, running } = rereadHolding(desk)
    await eventLoopTurn()
    const held = {
      turns: clock.waiting,
      heads: ["a", "b"].map((id) => headOf(db, id)?.op),
      comments: commentHeads(db),
      chunks: chunksNaming(db, "a")
    }
    await letGo(clock, running)

    expect(weights).toEqual([101, 1])
    expect(held).toEqual({ turns: 1, heads: ["tombstone", "upsert"], comments: [{ op: "absent", comments: 100 }], chunks: 0 })
    expect(headOf(db, "b")).toMatchObject({ op: "tombstone" })
  })

  test("what a reading says of its events and failures is stored before its removals", async () => {
    const tracker = new ScriptedSource({ source: SOURCE })
    tracker.stream("issues").answers("b", issue("b")).answers("c", { failure: "item_unread" })
    const desk = openDesk(tracker)
    const { db } = desk.bench
    await storeCommented(desk.bench, { d1: 1, d2: 1 })
    setAside(db, "b")
    setAside(db, "c")
    deletedById(desk.bench, "d1", "d2")
    queueRefetches(desk.bench, OWN, ["issues"])

    const { clock, running } = rereadHolding(desk)
    await eventLoopTurn()
    const held = { turns: clock.waiting, heads: ["b", "d1", "d2"].map((id) => headOf(db, id)?.op), failures: failing(db) }
    await letGo(clock, running)

    // An item a removal answers is failing until the part that stores the removal.
    expect(held).toEqual({
      turns: 1,
      heads: ["upsert", "upsert", "upsert"],
      failures: [
        failed("c", "item_unread", 2, after(3_600_000)),
        failed("d1", "item_unread", 1, after(0)),
        failed("d2", "item_unread", 1, after(0))
      ]
    })
    expect(["d1", "d2"].map((id) => headOf(db, id)?.op)).toEqual(["tombstone", "tombstone"])
    expect(failing(db)).toEqual([failed("c", "item_unread", 2, after(3_600_000))])
    expect(runRecords(desk.bench)).toStrictEqual([runRecord(4, { outcome: "read", inserted: 3, failures: 1, missed: 0 })])
  })

  test("a removal of an object no chunk names weighs 1, so one more after 100 chunks is another part", async () => {
    const desk = openDesk()
    const { db } = desk.bench
    await storeCommented(desk.bench, { a: 99 })
    // Stored once the cut is over: no chunk names it.
    storeIn(desk.bench, "issues", [issue("b")])
    deletedById(desk.bench, "a", "b")
    queueRefetches(desk.bench, OWN, ["issues"])
    const weights = ["a", "b"].map((id) => chunksNaming(db, id))

    const { clock, running } = rereadHolding(desk)
    await eventLoopTurn()
    const held = { turns: clock.waiting, heads: ["a", "b"].map((id) => headOf(db, id)?.op) }
    await letGo(clock, running)

    expect(weights).toEqual([100, 0])
    expect(held).toEqual({ turns: 1, heads: ["tombstone", "upsert"] })
    expect(headOf(db, "b")).toMatchObject({ op: "tombstone" })
  })

  test("a stop between two parts stores no further part, and what is left is asked for again", async () => {
    const desk = openDesk()
    const { db, tracker } = desk.bench
    await storeCommented(desk.bench, { a: 100, b: 0, m: 0 })
    deletedById(desk.bench, "a", "b")
    // The stream's sweep found `m` missing, and its source has deleted it too.
    tracker.stream("issues").answers("m", "deleted")
    sweepTo(db, ISSUES, "reading", ["a", "b"])
    queueRefetches(desk.bench, OWN, ["issues"])
    const listed = [
      { stream: "issues", objectId: "a", found: "listed" },
      { stream: "issues", objectId: "b", found: "listed" }
    ]

    const { clock, running } = rereadHolding(desk)
    await eventLoopTurn()
    desk.stops.stop(OWN)
    await letGo(clock, running)
    const stopped = {
      heads: ["a", "b", "m"].map((id) => headOf(db, id)?.op),
      failures: failing(db),
      gathered: gathered(db),
      jobs: rereads(db)
    }
    queueRefetches(desk.bench, OWN, ["issues"])
    await rereadDue(desk)

    // What the later part named waits as it was: the set-aside item due with its count, the handed-on one still gathered.
    expect(stopped).toEqual({
      heads: ["tombstone", "upsert", "upsert"],
      failures: [failed("b", "item_unread", 1, after(0))],
      gathered: [...listed, { stream: "issues", objectId: "m", found: "missing" }],
      jobs: []
    })
    expect(["b", "m"].map((id) => headOf(db, id)?.op)).toEqual(["tombstone", "tombstone"])
    expect([failing(db), gathered(db), readSweep(db, ISSUES)?.phase]).toEqual([[], listed, "idle"])
    expect(fetched(tracker)).toEqual([
      ["a", "b", "m"],
      ["b", "m"]
    ])
    expect(runRecords(desk.bench)).toStrictEqual([
      runRecord(3, { outcome: "stopped" }),
      runRecord(2, { outcome: "read", inserted: 2, failures: 0, missed: 0 })
    ])
  })

  test("tells of the answers and the facts a part changed once that part is stored, so a stop before the next part still tells of them", async () => {
    const desk = openDesk()
    const { db } = desk.bench
    await storeCommented(desk.bench, { a: 100, b: 0 })
    await drain(desk.bench, factDerivationHandlers(desk.bench), { ignoreDelays: true })
    deletedById(desk.bench, "a", "b")
    answeredFrom(db, "a")
    queueRefetches(desk.bench, OWN, ["issues"])

    const { clock, running } = rereadHolding(desk)
    await eventLoopTurn()
    desk.stops.stop(OWN)
    await letGo(clock, running)

    // The removal of `a` takes 101 chunks, a part by itself: the stop comes in the turn after it, and the removal of `b` waits.
    expect(["a", "b"].map((id) => headOf(db, id)?.op)).toEqual(["tombstone", "upsert"])
    expect(desk.told).toEqual([
      ["answers", ["answer-1"]],
      ["facts", [entityIdOf({ accountId: OWN, source: SOURCE, objectId: "a" })]]
    ])
  })

  test("an item a removal answers under its other kind is failing until the part that stores the removal, and then no longer", async () => {
    const tracker = new ScriptedSource({ source: SOURCE })
    tracker.stream("issues").answers("b", issue("b")).answers("y", "deleted")
    const desk = openDesk(tracker)
    const { db } = desk.bench
    await storeCommented(desk.bench, { a: 100 })
    deletedById(desk.bench, "a")
    setAside(db, "b")
    // Set aside as an issue that the store never held, and said to be deleted as a pull request.
    setAside(db, "y")
    const asPullRequest = answering(tracker, (reading) => ({
      ...reading,
      gone: reading.gone.map((entry) => (entry.objectId === "y" ? { ...entry, kind: "pull_request" as const } : entry))
    }))
    queueRefetches(desk.bench, OWN, ["issues"])

    // The parts: the event of `b`, the removal of `a`, the removal of `y`. A stop comes in the turn after the second.
    const { clock, running } = rereadHolding(desk, asPullRequest)
    await eventLoopTurn()
    clock.release()
    await eventLoopTurn()
    desk.stops.stop(OWN)
    await letGo(clock, running)
    const stopped = { heads: ["a", "b"].map((id) => headOf(db, id)?.op), failures: failing(db), jobs: rereads(db) }
    queueRefetches(desk.bench, OWN, ["issues"])
    await rereadDue(desk, asPullRequest)

    expect(stopped).toEqual({ heads: ["tombstone", "upsert"], failures: [failed("y", "item_unread", 1, after(0))], jobs: [] })
    expect(failing(db)).toEqual([])
    expect(rereads(db)).toEqual([])
    expect(fetched(tracker)).toEqual([["a", "b", "y"], ["y"]])
  })

  test("a single item's reading of the pass one at a time is stored in parts too", async () => {
    const tracker = new ScriptedSource({ source: SOURCE })
    tracker.stream("issues").answers("a", issue("a")).answers("c", issue("c"))
    const desk = openDesk(tracker)
    const { db } = desk.bench
    await storeCommented(desk.bench, { b: 100 })
    setAside(db, "a")
    deletedById(desk.bench, "b")
    setAside(db, "c")

    queueRefetches(desk.bench, OWN, ["issues"])
    await rereadDue(desk, rejecting(tracker, unfitTogether))

    expect(fetched(tracker)).toEqual([["a", "b", "c"], ["a"], ["b"], ["c"]])
    expect(["a", "b", "c"].map((id) => headOf(db, id)?.op)).toEqual(["upsert", "tombstone", "upsert"])
    expect(commentHeads(db)).toEqual([{ op: "absent", comments: 100 }])
    expect(runRecords(desk.bench)).toStrictEqual([runRecord(3, { outcome: "read", inserted: 3, failures: 0, missed: 0 })])
  })
})

describe("queueRefetches", () => {
  test("asks at once for each stream that has something to read again and that the account reads, and for no other", () => {
    const desk = openDesk(new ScriptedSource({ source: SOURCE }), ["issues", "docs", "notes"])
    const { db } = desk.bench
    // Set aside for a later time, and waiting for it: the request brings it forward.
    setAside(db, "b", { nextAt: after(600_000) })
    enqueue(desk.bench, { ...refetchRequest(OWN, "issues"), delayMs: 600_000 })
    sweepTo(db, { accountId: OWN, stream: "docs" }, "reading")
    // Given up, and set aside in a stream the account does not read.
    setAside(db, "n", { stream: "notes", nextAt: null })
    setAside(db, "g", { stream: "gone" })
    // Another account's item in a stream of the same name.
    insertAccount(db, { id: OTHER, source: "fixture", label: "The tracker", config: READS_ISSUES, status: "connected", createdAt: at(0) })
    saveFailure(
      db,
      { accountId: OTHER, stream: "notes", source: SOURCE, kind: "issue", objectId: "o" },
      { reason: "item_unread", attempts: 1, at: after(0), nextAt: after(0) }
    )

    queueRefetches(desk.bench, OWN, ["issues", "docs", "notes"])

    expect(rereads(db)).toEqual([waiting("docs", 0), waiting("issues", 0)])
  })
})

describe("a stream's read and its re-read", () => {
  test("an item that failed in a read is fetched again after 600,000 ms and not after 599,999, and is failing no longer once it was read", async () => {
    const tracker = new ScriptedSource({ source: SOURCE })
    tracker
      .stream("issues")
      .yields({ events: [issue("a")], failures: [{ source: SOURCE, kind: "issue", objectId: "b", reason: "item_unread" }] })
      .answers("b", issue("b"))
    const desk = openDesk(tracker)
    const { db, clock } = desk.bench
    queueStreams(desk.bench, OWN, ["issues"])

    await readsDue(desk)
    const read = { failures: failing(db), rereads: rereads(db), fetched: fetched(tracker) }
    clock.advance(599_999)
    await readsDue(desk)
    const early = fetched(tracker)
    clock.advance(1)
    await readsDue(desk)

    // Set aside at its first failure, as the cursor moved past it: the re-read looked at once, and waits for the item's time.
    expect(read).toEqual({ failures: [failed("b", "item_unread", 1, after(600_000))], rereads: [waiting("issues", 600_000)], fetched: [] })
    expect(early).toEqual([])
    expect(fetched(tracker)).toEqual([["b"]])
    expect(headOf(db, "b")).toMatchObject({ op: "upsert", stream: "issues" })
    expect(failing(db)).toEqual([])
    expect(rereads(db)).toEqual([])
  })
})
