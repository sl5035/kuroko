import { describe, expect, test } from "vitest"
import { ZodError } from "zod"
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
import { refetchRequest, sweepRequest } from "../../src/ingest/accounts"
import { disconnectAccount } from "../../src/ingest/disconnect"
import { failedAskFields, settleFailedAsk, startStreamJob } from "../../src/ingest/refetch"
import { createAccountStops, outcomeOfFailure, type AccountStops, type RunOutcome, type SyncJobSeams } from "../../src/ingest/syncJob"
import {
  insertAccount,
  insertManagedAccount,
  limitedUntil,
  OTHER_IDENTITY,
  readAccount,
  readAccountState,
  saveAccountConfig,
  saveCheckAnswer,
  saveCheckError,
  saveLimit,
  setAccountPaused,
  type CheckAnswer,
  type Db,
  type StreamRef
} from "../../src/store"
import { ScriptedSource } from "../../src/testing/index"
import { afterMs, at, HOUR, openTrackerBench, rows, SCRIPTED_PERSON, TRACKER_ACCOUNT, type TrackerBench } from "./support"

// The account a tracker bench holds as the core's own, and the stream it reads.
const OWN = TRACKER_ACCOUNT
const ISSUES: StreamRef = { accountId: OWN, stream: "issues" }
// An id of the same form, for an account a test stores beside it.
const OTHER = "01JE0ACCT0000000000000000B"
const READS_ISSUES = { containers: ["issues"], since: null, options: {} }
/** What a source answers about a credential it takes no more. */
const REFUSED: CheckAnswer = { problem: "auth_failed", missing: [], containers: [], expiresAt: null }

/** What a test of a job about one stream works at: a bench whose account reads a tracker's issues, and the jobs' seams over it. */
interface Desk {
  bench: TrackerBench
  stops: AccountStops
  seams: SyncJobSeams
  /** The ids of the answers a job told of as having lost what they said, reading by reading. */
  erased: string[][]
  /** The ids of the accounts a job told of, in order. */
  changed: string[]
}

function desk(): Desk {
  const bench = openTrackerBench(new ScriptedSource({ source: "linear" }), ["issues"])
  const stops = createAccountStops()
  const erased: string[][] = []
  const changed: string[] = []
  const seams: SyncJobSeams = {
    ...bench.seams,
    stops,
    onAnswersErased(answerIds) {
      erased.push(answerIds)
    },
    onChanged(accountId) {
      changed.push(accountId)
    }
  }
  return { bench, stops, seams, erased, changed }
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
    const { bench, seams } = desk()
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
    const { bench, seams } = desk()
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
    const { seams, stops } = desk()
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
    const { seams } = desk()

    expect(() => startStreamJob(seams, refetchRequest, { accountId: OWN }, undefined)).toThrow(ZodError)
    expect(() => startStreamJob(seams, refetchRequest, { ...ISSUES, more: 1 }, undefined)).toThrow(ZodError)
  })
})

describe("settleFailedAsk", () => {
  test("a limit is the account's and answers the wait to its end", () => {
    const { bench, seams, changed } = desk()
    const { db } = bench

    const waitMs = settleFailedAsk(seams, OWN, { kind: "limited", until: Date.parse(after(90_000)), resource: "requests" })

    expect(waitMs).toBe(90_000)
    expect(limitedUntil(db, OWN, after(0))).toBe(after(90_000))
    expect(db.all("SELECT account_id AS accountId, resource FROM sync_limit")).toEqual([{ accountId: OWN, resource: "requests" }])
    expect(changed).toEqual([])
  })

  test("an unavailable source answers 1,800,000 ms and writes nothing", () => {
    const { bench, seams, erased, changed } = desk()
    const before = written(bench.db)

    const waitMs = settleFailedAsk(seams, OWN, { kind: "unavailable" })

    expect(waitMs).toBe(1_800_000)
    expect(written(bench.db)).toEqual(before)
    expect([erased, changed]).toEqual([[], []])
  })

  test("a refused credential is stored as the account's check problem, told once, has the log emptied where the answer before named a container, and answers no wait", () => {
    const { bench, seams, changed } = desk()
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
    const { bench, seams, erased, changed } = desk()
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
