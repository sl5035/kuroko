import { describe, expect, test } from "vitest"
import type { CheckResult } from "../../src/connectors/contract"
import { UnavailableError } from "../../src/connectors/errors"
import { CALENDAR_SCOPE } from "../../src/connectors/google/token"
import { allowSource, CONNECTORS } from "../../src/connectors/registry"
import { queueStreams, syncRequest } from "../../src/ingest/accounts"
import { CHECK_JOB, checkHandlers, checkRequest } from "../../src/ingest/check"
import { disconnectAccount } from "../../src/ingest/disconnect"
import { createFirstReads } from "../../src/ingest/firstReads"
import { enqueue, runDue, type JobHandlers, type RunSummary } from "../../src/ingest/jobs"
import { CHECK_EVERY_MS, dropWaitingCheck, onSchedule, queueDailyCheck, queueReads, type ScheduleSeams } from "../../src/ingest/schedule"
import { queueSweeps } from "../../src/ingest/sweep"
import { createAccountStops, syncHandlers, type AccountStops } from "../../src/ingest/syncJob"
import {
  insertAccount,
  insertManagedAccount,
  leaseJob,
  listAccounts,
  openJob,
  readAccountState,
  readSweep,
  restartUnavailableWaits,
  saveAccountConfig,
  saveCheckAnswer,
  saveFailure,
  setAccountPaused,
  type AccountCheck,
  type SourceAccount
} from "../../src/store"
import { RecordedHttp, ScriptedSource, type RecordedResponse } from "../../src/testing/index"
import {
  afterMs,
  at,
  connectTracker,
  HOUR,
  openTrackerBench,
  SCRIPTED_PERSON,
  TRACKER_ACCOUNT,
  TRACKER_TOKEN,
  type Bench,
  type TrackerBench
} from "./support"

// The account a tracker bench holds as the core's own, last checked at the start, an hour before the bench's clock; and its token's name.
const OWN = TRACKER_ACCOUNT
const OWN_TOKEN = `source.${OWN}.token`
// An id of the same form, for an account a test stores beside it.
const OTHER = "01JE0ACCT0000000000000000B"
const DAY = 86_400_000
const READS_COMMENTS = { containers: ["comments"], since: null, options: {} }
/** An account as it is stored before anything of it is chosen or checked. */
const UNCHOSEN: SourceAccount = {
  id: OTHER,
  source: "fixture",
  label: "The tracker",
  config: { containers: [], since: null, options: {} },
  status: "connected",
  createdAt: at(0)
}
/** What a source answers about a credential it takes no more. */
const REFUSED: CheckResult = { problem: "auth_failed", identity: null, missing: [], containers: [], expiresAt: null }
const GOOGLE_TOKEN_URL = "https://oauth2.googleapis.com/token"
/** What Google answers a refresh it grants, written from its reference as of 2026-12-06 and not recorded; the token is made up. */
const GOOGLE_GRANT: RecordedResponse = {
  status: 200,
  headers: { "content-type": "application/json" },
  body: JSON.stringify({ access_token: "made-up-access-token", expires_in: 3_599, scope: CALENDAR_SCOPE, token_type: "Bearer" })
}

interface QueuedJob {
  kind: string
  key: string
  payload: string
  status: string
  attempts: number
  runAt: string
}

/** What a test of what follows a check works at: a bench whose account reads a tracker, and the check job as a core runs it. */
interface Desk {
  bench: TrackerBench
  tracker: ScriptedSource
  /** Calls off the check of an account that is being removed. */
  leaving: AccountStops
  /** The check job's own handlers, each run followed by what a check leads to. */
  handlers: JobHandlers
  /** What was told, in order: the id of an account whose check ended, and "hosts" each time the hosts may have changed. */
  told: string[]
}

/** A tracker that goes by `linear`, with a script for each of the named streams: its check offers each of them. */
function trackerOf(...streams: string[]): ScriptedSource {
  const tracker = new ScriptedSource({ source: "linear" })
  for (const stream of streams) tracker.stream(stream)
  return tracker
}

/** A tracker bench whose account was last checked so many milliseconds ago. */
function checkedAgo(ms: number): TrackerBench {
  const bench = openTrackerBench(trackerOf("issues"))
  bench.clock.advance(ms - HOUR)
  return bench
}

/** The check job over a bench, followed by what a check leads to, with what the two tell kept. Nothing is queued. */
function deskOver(bench: TrackerBench): Desk {
  const leaving = createAccountStops()
  const told: string[] = []
  const checking = checkHandlers({
    ...bench.seams,
    candidates: new Map(),
    onChanged(accountId) {
      told.push(accountId)
    }
  })
  const seams: ScheduleSeams = {
    ...bench.seams,
    leaving,
    hostsMayHaveChanged() {
      told.push("hosts")
    }
  }
  return { bench, tracker: bench.tracker, leaving, handlers: onSchedule(seams, checking), told }
}

/** Runs the check that is due first, as the background work does: one job, and how it went. */
function run({ bench, handlers }: Desk, options: { signal?: AbortSignal; ignoreDelays?: boolean } = {}): Promise<RunSummary> {
  return runDue(bench, handlers, { limit: 1, ...options })
}

/** Has the job of a kind that is open fail so many times, whatever its time: the fifth failure in a row leaves it given up. */
async function failing(bench: Bench, kind: string, times: number): Promise<void> {
  const handlers: JobHandlers = {
    [kind]: () => {
      throw new TypeError("made up")
    }
  }
  for (let failed = 0; failed < times; failed++) await runDue(bench, handlers, { limit: 1, ignoreDelays: true })
}

/** The time so many milliseconds after a tracker bench's clock started. */
function after(ms: number): string {
  return afterMs(HOUR + ms)
}

/** The checks and the reads the queue holds, the checks first and each kind by its key. Jobs of every other kind are left out. */
function queued({ db }: Bench): QueuedJob[] {
  return db.all<QueuedJob>(
    `SELECT kind, key, payload_json AS payload, status, attempts, run_at AS runAt FROM job
     WHERE kind IN ('check', 'sync') ORDER BY kind, key, rowid`
  )
}

/** The re-reads by id the queue holds, by key, in the shape `queued` gives. */
function rereads({ db }: Bench): QueuedJob[] {
  return db.all<QueuedJob>(
    `SELECT kind, key, payload_json AS payload, status, attempts, run_at AS runAt FROM job WHERE kind = 'refetch' ORDER BY key, rowid`
  )
}

/** The sweeps the queue holds, by key, in the shape `queued` gives. */
function sweeps({ db }: Bench): QueuedJob[] {
  return db.all<QueuedJob>(
    `SELECT kind, key, payload_json AS payload, status, attempts, run_at AS runAt FROM job WHERE kind = 'sweep' ORDER BY key, rowid`
  )
}

/** The checks the queue holds, one that was given up among them. */
function checks(bench: Bench): QueuedJob[] {
  return queued(bench).filter((job) => job.kind === "check")
}

/** In how many milliseconds each check that waits in the queue falls due, by the bench's clock: 0 for one that is due now. */
function dueIn(bench: Bench): number[] {
  return checks(bench).flatMap((job) => (job.status === "pending" ? [Date.parse(job.runAt) - bench.clock.now()] : []))
}

/** A check as the queue holds it while it waits for its time, so many milliseconds after the bench's clock started. */
function checkDue(accountId: string, dueAfterMs: number, attempts = 0): QueuedJob {
  const payload = JSON.stringify({ accountId })
  return { kind: "check", key: accountId, payload, status: "pending", attempts, runAt: after(dueAfterMs) }
}

/** A read of one stream as the queue holds it while it waits for its time, so many milliseconds after the bench's clock started. */
function readDue(accountId: string, stream: string, dueAfterMs: number, attempts = 0): QueuedJob {
  const payload = JSON.stringify({ accountId, stream })
  return { kind: "sync", key: `${accountId}:${stream}`, payload, status: "pending", attempts, runAt: after(dueAfterMs) }
}

/** How many checks and how many reads the tracker was asked for. */
function asked(tracker: ScriptedSource): { checks: number; reads: number } {
  const count = (method: string): number => tracker.calls.filter((call) => call.method === method).length
  return { checks: count("check"), reads: count("sync") }
}

function lastCheck({ db }: Bench, accountId = OWN): AccountCheck | null | undefined {
  return readAccountState(db, accountId)?.check
}

describe("queueReads", () => {
  test("asks for a read of every stream of every account that is read, due at once", () => {
    const bench = openTrackerBench(trackerOf(), ["issues", "comments"])
    connectTracker(bench, OTHER, ["issues"])
    bench.clock.advance(1_000)

    queueReads(bench)

    expect(queued(bench)).toEqual([readDue(OWN, "comments", 1_000), readDue(OWN, "issues", 1_000), readDue(OTHER, "issues", 1_000)])
  })

  test.each<[string, (bench: TrackerBench) => void]>([
    [
      "is paused",
      (bench) => {
        connectTracker(bench, OTHER, ["comments"])
        setAccountPaused(bench.db, OTHER, true)
      }
    ],
    ["is not set up", ({ db }) => insertManagedAccount(db, { ...UNCHOSEN, config: READS_COMMENTS })],
    [
      "is not the core's",
      ({ db }) => {
        // Stored as a loaded workspace's is, though with the streams a read would need: only whose it is keeps it unread.
        insertAccount(db, { ...UNCHOSEN, config: READS_COMMENTS })
        saveAccountConfig(db, OTHER, READS_COMMENTS, ["comments"])
      }
    ],
    [
      "is on its way out",
      (bench) => {
        connectTracker(bench, OTHER, ["comments"])
        disconnectAccount(bench, OTHER)
      }
    ],
    ["is not there", () => {}]
  ])("leaves out an account that %s, named or not", (_what, arrange) => {
    const bench = openTrackerBench(trackerOf())
    arrange(bench)

    queueReads(bench, OTHER)
    const named = queued(bench)
    queueReads(bench)

    expect(named).toEqual([])
    expect(queued(bench)).toEqual([readDue(OWN, "issues", 0)])
  })

  test("names one account when told to", () => {
    const bench = openTrackerBench(trackerOf())
    connectTracker(bench, OTHER, ["issues", "comments"])

    queueReads(bench, OTHER)

    expect(queued(bench)).toEqual([readDue(OTHER, "comments", 0), readDue(OTHER, "issues", 0)])
  })

  test("brings a waiting read forward and leaves one that is due", () => {
    const bench = openTrackerBench(trackerOf(), ["issues", "comments"])
    enqueue(bench, { ...syncRequest(OWN, "issues"), delayMs: 60_000 })
    enqueue(bench, syncRequest(OWN, "comments"))
    bench.clock.advance(1_000)

    queueReads(bench)

    // The one that waited is due at the clock's time, and the one that was due is due since it was asked for.
    expect(queued(bench)).toEqual([readDue(OWN, "comments", 0), readDue(OWN, "issues", 1_000)])
  })

  test("brings a read that waits for another try forward as well, and asks anew for one the queue gave up", async () => {
    const bench = openTrackerBench(trackerOf(), ["issues", "comments"])
    queueStreams(bench, OWN, ["issues"])
    await failing(bench, "sync", 5)
    queueStreams(bench, OWN, ["comments"])
    await failing(bench, "sync", 1)
    const before = queued(bench)
    bench.clock.advance(1_000)

    queueReads(bench)

    const givenUp = { ...readDue(OWN, "issues", 1_920_000, 5), status: "failed" }
    expect(before).toEqual([readDue(OWN, "comments", 30_000, 1), givenUp])
    expect(queued(bench)).toEqual([readDue(OWN, "comments", 1_000, 1), givenUp, readDue(OWN, "issues", 1_000)])
  })

  test("builds no connector", () => {
    const tracker = trackerOf("issues")
    const bench = openTrackerBench(tracker)

    queueReads(bench)

    expect(queued(bench)).toHaveLength(1)
    expect([tracker.builds, tracker.calls]).toEqual([[], []])
  })

  test("passes over a stream whose read is under way, so a wake does not have it read twice", async () => {
    const tracker = trackerOf()
    tracker.stream("issues").yields({ pauseMs: 5_000 }, { fail: new UnavailableError(), times: 2 })
    const bench = openTrackerBench(tracker)
    const { db, clock } = bench
    const firstReads = createFirstReads(bench)
    const reading = syncHandlers({
      ...bench.seams,
      stops: createAccountStops(),
      onAnswersErased() {},
      onFactsChanged() {},
      onChanged() {},
      firstReads
    })
    queueStreams(bench, OWN, ["issues"])

    const running = runDue(bench, reading, { limit: 1 })
    // The read has to reach its wait before the clock moves: only a timer that is set is run.
    await clock.turn()
    restartUnavailableWaits(db, after(0))
    queueReads(bench)
    const meanwhile = queued(bench)
    clock.advance(5_000)
    const summary = await running

    expect(meanwhile).toEqual([{ ...readDue(OWN, "issues", 0), status: "running" }])
    expect(summary).toEqual({ done: 1, failed: 0 })
    expect(asked(tracker).reads).toBe(1)
    expect(db.get("SELECT unavailable_runs AS runs FROM sync_stream WHERE account_id = ? AND stream = 'issues'", OWN)).toEqual({ runs: 1 })
    // Asked for again, the read would be due at once, find its source away a second time and wait 300,000 ms.
    expect(queued(bench)).toEqual([readDue(OWN, "issues", 5_000 + 60_000)])
  })

  test("queues every read or none", () => {
    const bench = openTrackerBench(trackerOf())
    connectTracker(bench, OTHER, ["issues"])
    bench.db.exec(
      `CREATE TRIGGER refuse_read BEFORE INSERT ON job WHEN NEW.key = '${OTHER}:issues'
       BEGIN SELECT RAISE(ABORT, 'refused by the test'); END`
    )

    expect(() => queueReads(bench)).toThrow("refused by the test")
    expect(queued(bench)).toEqual([])
  })

  test("asks at once for the re-read of a stream that has an item set aside for a time, and for none of a stream that has not", () => {
    const bench = openTrackerBench(trackerOf(), ["issues", "comments"])
    const { db } = bench
    const failed = { reason: "item_unread", at: after(0) }
    saveFailure(
      db,
      { accountId: OWN, stream: "issues", source: "linear", kind: "issue", objectId: "b" },
      { ...failed, attempts: 1, nextAt: after(600_000) }
    )
    // Given up after its last try: nothing asks for it by id any more.
    saveFailure(
      db,
      { accountId: OWN, stream: "comments", source: "linear", kind: "comment", objectId: "c" },
      { ...failed, attempts: 5, nextAt: null }
    )
    bench.clock.advance(1_000)

    queueReads(bench)

    expect(queued(bench)).toEqual([readDue(OWN, "comments", 1_000), readDue(OWN, "issues", 1_000)])
    expect(rereads(bench)).toEqual([{ ...readDue(OWN, "issues", 1_000), kind: "refetch" }])
  })

  test("plans the sweep of every stream that is read, and leaves one that waits at its time", () => {
    const bench = openTrackerBench(trackerOf(), ["issues", "comments"])
    const { db } = bench
    connectTracker(bench, OTHER, ["issues"])
    // The sweep of the comments was planned an hour earlier: its job waits for a day after then.
    queueSweeps(bench, OWN, ["comments"])
    // And the other account's issues are being read: a stream whose read is under way is swept all the same.
    enqueue(bench, syncRequest(OTHER, "issues"))
    const read = openJob(db, "sync", syncRequest(OTHER, "issues").key)
    if (read === undefined || !leaseJob(db, read.id, { until: after(2 * HOUR), at: after(0) })) {
      throw new Error("the read could not be held")
    }
    bench.clock.advance(HOUR)

    queueReads(bench)

    const sweepDue = (accountId: string, stream: string, dueAfterMs: number) => ({
      ...readDue(accountId, stream, dueAfterMs),
      kind: "sweep"
    })
    const refs = [
      { accountId: OWN, stream: "comments" },
      { accountId: OWN, stream: "issues" },
      { accountId: OTHER, stream: "issues" }
    ]
    // The comments keep the day they were planned for; the two streams planned now are due a day from now.
    expect(sweeps(bench)).toEqual([
      sweepDue(OWN, "comments", DAY),
      sweepDue(OWN, "issues", HOUR + DAY),
      sweepDue(OTHER, "issues", HOUR + DAY)
    ])
    expect(refs.map((ref) => readSweep(db, ref)?.dueAt)).toEqual([after(DAY), after(HOUR + DAY), after(HOUR + DAY)])
  })
})

describe("queueDailyCheck", () => {
  test("asks for nothing for an account that was never checked", () => {
    const bench = checkedAgo(DAY)
    insertManagedAccount(bench.db, UNCHOSEN)

    queueDailyCheck(bench, OTHER)

    expect(lastCheck(bench, OTHER)).toBeNull()
    expect(queued(bench)).toEqual([])
  })

  test("with no check open, a check that ended 86,399,999 ms ago is asked for 1 ms on, and one that ended 86,400,000 ms ago is due now", () => {
    const early = checkedAgo(86_399_999)
    const onTime = checkedAgo(86_400_000)
    const late = checkedAgo(86_400_001)

    for (const bench of [early, onTime, late]) queueDailyCheck(bench, OWN)

    // A check that is late is due at the clock's time, and at none that has passed.
    expect([early, onTime, late].map(dueIn)).toEqual([[1], [0], [0]])
    // The account was checked at the start: its day ends 86,400,000 ms after that, and the check asked for is as any other.
    expect(checks(early)).toEqual([{ ...checkDue(OWN, 0), runAt: afterMs(DAY) }])
  })

  test("leaves a check that waits for another try at its time", async () => {
    const desk = deskOver(openTrackerBench(trackerOf("issues")))
    const { bench } = desk
    const stopping = new AbortController()
    desk.tracker.checking({ pauseMs: 1_000 })
    enqueue(bench, checkRequest(OWN))
    const running = run(desk, { signal: stopping.signal })
    await bench.clock.turn()
    stopping.abort()
    await running
    const calledOff = checks(bench)

    queueDailyCheck(bench, OWN)

    // The last check is an hour old: asked for with the rest of its day, the try would wait 82,800,000 ms and not 30,000.
    expect(calledOff).toEqual([checkDue(OWN, 30_000, 1)])
    expect(checks(bench)).toEqual(calledOff)
  })

  test("leaves an open check where it is 86,399,999 ms after the last one ended, and brings it forward 1 ms later", () => {
    const bench = checkedAgo(HOUR)
    enqueue(bench, { ...checkRequest(OWN), delayMs: 2 * DAY })
    bench.clock.advance(DAY - HOUR - 1)

    queueDailyCheck(bench, OWN)
    const early = checks(bench)
    bench.clock.advance(1)
    queueDailyCheck(bench, OWN)

    expect(early).toEqual([checkDue(OWN, 2 * DAY)])
    expect(dueIn(bench)).toEqual([0])
  })

  test("makes a new check beside one that was given up: for the day's end, or due now once the day has passed", async () => {
    const early = checkedAgo(HOUR)
    const late = checkedAgo(DAY)
    for (const bench of [early, late]) {
      enqueue(bench, checkRequest(OWN))
      await failing(bench, CHECK_JOB, 5)
    }
    const standing = (bench: Bench): unknown[] => checks(bench).map(({ status, attempts }) => [status, attempts])
    const before = [standing(early), standing(late)]

    for (const bench of [early, late]) queueDailyCheck(bench, OWN)

    // The one that was given up stays as it is, and a check with no failed try to its name stands beside it.
    const beside = [
      ["failed", 5],
      ["pending", 0]
    ]
    expect(before).toEqual([[["failed", 5]], [["failed", 5]]])
    expect([standing(early), standing(late)]).toEqual([beside, beside])
    expect([dueIn(early), dueIn(late)]).toEqual([[DAY - HOUR], [0]])
  })

  test.each<[string, (bench: TrackerBench) => string]>([
    ["is gone", () => OTHER],
    [
      "is on its way out",
      (bench) => {
        disconnectAccount(bench, OWN)
        return OWN
      }
    ],
    [
      "is not the core's",
      ({ db }) => {
        // Stored as a loaded workspace's is, though checked as only an account of the core's own is: whose it is keeps it unasked.
        insertAccount(db, UNCHOSEN)
        saveCheckAnswer(db, OTHER, { at: at(0), identity: SCRIPTED_PERSON, answer: { ...REFUSED, problem: null } })
        return OTHER
      }
    ],
    [
      "is paused",
      ({ db }) => {
        setAccountPaused(db, OWN, true)
        return OWN
      }
    ]
  ])("asks for nothing for an account that %s", (_what, arrange) => {
    const bench = checkedAgo(DAY)
    const accountId = arrange(bench)

    queueDailyCheck(bench, accountId)

    expect(checks(bench)).toEqual([])
  })
})

describe("dropWaitingCheck", () => {
  test("takes away a check that waits for a later time, and leaves one that is due or under way", async () => {
    const desk = deskOver(openTrackerBench(trackerOf("issues")))
    const { bench, tracker } = desk
    tracker.checking({ pauseMs: 1_000 })

    enqueue(bench, { ...checkRequest(OWN), delayMs: 1 })
    const waiting = checks(bench)
    dropWaitingCheck(bench, OWN)
    const afterWaiting = checks(bench)
    enqueue(bench, checkRequest(OWN))
    dropWaitingCheck(bench, OWN)
    const afterDue = checks(bench)
    const running = run(desk)
    await bench.clock.turn()
    dropWaitingCheck(bench, OWN)
    const afterUnderWay = checks(bench)
    bench.clock.advance(1_000)
    const summary = await running

    expect([waiting, afterWaiting]).toEqual([[checkDue(OWN, 1)], []])
    expect(afterDue).toEqual([checkDue(OWN, 0)])
    expect(afterUnderWay).toEqual([{ ...checkDue(OWN, 0), status: "running" }])
    // The check that was under way ran to its end, and is followed as any other.
    expect(summary).toEqual({ done: 1, failed: 0 })
    expect(lastCheck(bench)?.at).toBe(after(1_000))
  })

  // A runner that waits out no delay takes a job before its time: what says that a check is under way is its state, and no time.
  test("leaves a check that is under way though its time has not come", async () => {
    const desk = deskOver(openTrackerBench(trackerOf("issues")))
    const { bench, tracker } = desk
    tracker.checking({ pauseMs: 1_000 })
    enqueue(bench, { ...checkRequest(OWN), delayMs: 60_000 })

    const running = run(desk, { ignoreDelays: true })
    await bench.clock.turn()
    dropWaitingCheck(bench, OWN)
    const meanwhile = checks(bench)
    bench.clock.advance(1_000)
    const summary = await running

    expect(meanwhile).toEqual([{ ...checkDue(OWN, 60_000), status: "running" }])
    expect(summary).toEqual({ done: 1, failed: 0 })
    expect(checks(bench)).toEqual([checkDue(OWN, 1_000 + DAY)])
  })

  test("takes one that waits for another try as it takes one that waits for its day", async () => {
    const bench = openTrackerBench(trackerOf("issues"))
    enqueue(bench, checkRequest(OWN))
    await failing(bench, CHECK_JOB, 1)
    const before = checks(bench)

    dropWaitingCheck(bench, OWN)

    expect(before).toEqual([checkDue(OWN, 30_000, 1)])
    expect(checks(bench)).toEqual([])
  })

  test("takes the named account's check alone, and none of its reads", () => {
    const bench = openTrackerBench(trackerOf("issues"))
    connectTracker(bench, OTHER, ["issues"])
    enqueue(bench, { ...checkRequest(OWN), delayMs: DAY })
    enqueue(bench, { ...checkRequest(OTHER), delayMs: DAY })
    enqueue(bench, { ...syncRequest(OWN, "issues"), delayMs: 60_000 })

    dropWaitingCheck(bench, OWN)

    expect(queued(bench)).toEqual([checkDue(OTHER, DAY), readDue(OWN, "issues", 60_000)])
  })
})

describe("onSchedule", () => {
  test("after a check, the next is due 86,400,000 ms on and the account's streams are queued", async () => {
    const tracker = trackerOf("issues", "comments")
    tracker.checking({ pauseMs: 1_000 })
    const desk = deskOver(openTrackerBench(tracker, ["issues", "comments"]))
    const { bench } = desk
    enqueue(bench, checkRequest(OWN))

    const running = run(desk)
    // The run has to reach its wait before the clock moves: only a timer that is set is run.
    await bench.clock.turn()
    bench.clock.advance(1_000)
    const summary = await running
    const followed = queued(bench)
    tracker.checking()
    bench.clock.advance(DAY - 1)
    const early = await run(desk)
    bench.clock.advance(1)
    const onTime = await run(desk)

    expect(CHECK_EVERY_MS).toBe(86_400_000)
    expect(summary).toEqual({ done: 1, failed: 0 })
    // The day is counted from the check's end, which is also when the reads are due.
    const reads = [readDue(OWN, "comments", 1_000), readDue(OWN, "issues", 1_000)]
    expect(followed).toEqual([checkDue(OWN, 1_000 + DAY), ...reads])
    expect([early, onTime]).toEqual([
      { done: 0, failed: 0 },
      { done: 1, failed: 0 }
    ])
    expect(asked(tracker)).toEqual({ checks: 2, reads: 0 })
    expect(lastCheck(bench)?.at).toBe(after(1_000 + DAY))
    // A read that was due stays as it was asked for, and the check after this one is a day on again.
    expect(queued(bench)).toEqual([checkDue(OWN, 1_000 + 2 * DAY), ...reads])
    // The hosts are told once the check has told of its end.
    expect(desk.told).toEqual([OWN, "hosts", OWN, "hosts"])
  })

  // Whoever lists the accounts on hearing that a check ended is told `checking` while one is due or under way: one that waits is neither.
  test("asks for the next check in the turn the check ended in: whoever asks on hearing of its end finds none under way", async () => {
    const bench = openTrackerBench(trackerOf("issues"))
    const heard: unknown[] = []
    const checking = checkHandlers({
      ...bench.seams,
      candidates: new Map(),
      onChanged(accountId) {
        // Whoever hears of the change asks how the account stands in a later turn of the event loop.
        void bench.clock.turn().then(() => heard.push(openJob(bench.db, CHECK_JOB, accountId)))
      }
    })
    const handlers = onSchedule({ ...bench.seams, leaving: createAccountStops(), hostsMayHaveChanged() {} }, checking)
    enqueue(bench, checkRequest(OWN))

    await runDue(bench, handlers, { limit: 1 })
    await bench.clock.turn()

    expect(heard).toEqual([expect.objectContaining({ status: "pending", runAt: after(DAY), lockedUntil: null })])
  })

  test("after a check that found no secret, the next is due a day on all the same; after one of an account that was never checked, nothing follows", async () => {
    const desk = deskOver(openTrackerBench(trackerOf("issues")))
    const { bench } = desk
    bench.seams.secrets.set(OWN_TOKEN, null)
    insertManagedAccount(bench.db, UNCHOSEN)
    enqueue(bench, checkRequest(OWN))

    const own = await run(desk)
    const followed = queued(bench)
    enqueue(bench, checkRequest(OTHER))
    const other = await run(desk)

    expect([own, other]).toEqual([
      { done: 1, failed: 0 },
      { done: 1, failed: 0 }
    ])
    // Neither check stored anything: the one account's last check is the bench's own, and the other was never checked.
    expect([lastCheck(bench)?.at, lastCheck(bench, OTHER)]).toEqual([at(0), null])
    // The day is counted from this run's end, and not from the check an hour before it.
    expect(followed).toEqual([checkDue(OWN, DAY), readDue(OWN, "issues", 0)])
    expect(queued(bench)).toEqual(followed)
    expect(desk.told).toEqual([OWN, "hosts", OTHER, "hosts"])
  })

  test("after an account's first check the next is due a day on, and nothing is read before what it reads is chosen", async () => {
    const desk = deskOver(openTrackerBench(trackerOf("issues")))
    const { bench } = desk
    insertManagedAccount(bench.db, UNCHOSEN)
    bench.seams.secrets.set(`source.${OTHER}.token`, TRACKER_TOKEN)
    enqueue(bench, checkRequest(OTHER))

    await run(desk)

    expect(lastCheck(bench, OTHER)).toMatchObject({ at: after(0), error: null })
    expect(queued(bench)).toEqual([checkDue(OTHER, DAY)])
  })

  test("after a check of a paused account nothing is asked for, and the hosts are told all the same", async () => {
    const desk = deskOver(openTrackerBench(trackerOf("issues")))
    const { bench } = desk
    setAccountPaused(bench.db, OWN, true)
    enqueue(bench, checkRequest(OWN))

    const summary = await run(desk)

    expect(summary).toEqual({ done: 1, failed: 0 })
    // A check somebody asks for is made for an account that rests as for any other.
    expect(lastCheck(bench)?.at).toBe(after(0))
    expect(queued(bench)).toEqual([])
    expect(desk.told).toEqual([OWN, "hosts"])
  })

  test("after a Google account's check nothing follows, nor is one asked a day on, while the tracker's is checked daily", async () => {
    const bench = openTrackerBench(trackerOf("issues"))
    const { db, clock, seams } = bench
    insertManagedAccount(db, { ...UNCHOSEN, source: "google", label: "google" })
    saveCheckAnswer(db, OTHER, { at: at(0), identity: null, answer: { ...REFUSED, problem: null } })
    for (const slot of ["clientId", "clientSecret", "refreshToken"]) seams.secrets.set(`source.${OTHER}.${slot}`, `made-up-${slot}`)
    allowSource(seams.allowList, CONNECTORS.google, undefined)
    const google = new RecordedHttp([{ request: { method: "POST", url: GOOGLE_TOKEN_URL }, response: GOOGLE_GRANT }], {
      allowList: seams.allowList,
      clock,
      logger: bench.logger
    })
    const desk = deskOver({ ...bench, seams: { ...seams, http: google } })
    enqueue(bench, checkRequest(OTHER))
    enqueue(bench, checkRequest(OWN))

    const asked = await runDue(bench, desk.handlers, { limit: 2 })
    const followed = checks(bench)
    clock.advance(DAY)
    // As a start asks for every account's daily check.
    for (const { id } of listAccounts(db)) queueDailyCheck(bench, id)
    const dayOn = checks(bench)
    const later = await runDue(bench, desk.handlers, { limit: 2 })

    expect([asked, later]).toEqual([
      { done: 2, failed: 0 },
      { done: 1, failed: 0 }
    ])
    // Its check was asked for, and made: Google was asked for a token once, and only then.
    expect(lastCheck(bench, OTHER)).toMatchObject({ at: after(0), error: null, answer: { problem: null } })
    expect(google.requests.map(({ method, url }) => `${method} ${url}`)).toEqual([`POST ${GOOGLE_TOKEN_URL}`])
    expect([followed, dayOn]).toEqual([[checkDue(OWN, DAY)], [checkDue(OWN, DAY)]])
    expect(checks(bench)).toEqual([checkDue(OWN, 2 * DAY)])
  })

  test("after a check that was called off, nothing follows, and the queue keeps the job", async () => {
    const desk = deskOver(openTrackerBench(trackerOf("issues")))
    const { bench } = desk
    const stopping = new AbortController()
    desk.tracker.checking({ pauseMs: 1_000 })
    enqueue(bench, checkRequest(OWN))

    const running = run(desk, { signal: stopping.signal })
    await bench.clock.turn()
    bench.clock.advance(999)
    stopping.abort()
    const summary = await running

    expect(summary).toEqual({ done: 0, failed: 1 })
    expect(queued(bench)).toEqual([checkDue(OWN, 999 + 30_000, 1)])
    expect(desk.told).toEqual([])
    expect(lastCheck(bench)?.at).toBe(at(0))
    expect(bench.logger.records.map(({ scope, event, fields }) => [scope, event, fields.error])).toEqual([
      ["jobs", "job_failed", "AbortError"]
    ])
    expect(desk.leaving.signal(OWN).aborted).toBe(false)
  })

  test("a check called off because its account is removed ends with no failure recorded", async () => {
    const desk = deskOver(openTrackerBench(trackerOf("issues")))
    const { bench, tracker } = desk
    const left = desk.leaving.signal(OWN)
    tracker.checking({ pauseMs: 30_000 })
    enqueue(bench, checkRequest(OWN))

    const running = run(desk)
    await bench.clock.turn()
    desk.leaving.stop(OWN)
    const summary = await running

    expect(summary).toEqual({ done: 1, failed: 0 })
    // With no signal of the runner's, the source is asked with the one that aborts when the account is removed.
    expect(tracker.calls).toEqual([{ method: "check", signal: left }])
    expect(left.aborted).toBe(true)
    expect(bench.logger.records).toEqual([])
    // Nothing follows either: the account's jobs and its hosts are the removal's to settle.
    expect(queued(bench)).toEqual([])
    expect(desk.told).toEqual([])
    expect(lastCheck(bench)?.at).toBe(at(0))
  })

  // A core's scheduler hands every job a signal of its own, which aborts as the core stops: a removal has to reach past it.
  test("a removal calls off a check whose runner handed it a signal of its own", async () => {
    const desk = deskOver(openTrackerBench(trackerOf("issues")))
    const { bench, tracker } = desk
    tracker.checking({ pauseMs: 30_000 })
    enqueue(bench, checkRequest(OWN))

    const running = run(desk, { signal: new AbortController().signal })
    await bench.clock.turn()
    desk.leaving.stop(OWN)
    const summary = await running

    expect(summary).toEqual({ done: 1, failed: 0 })
    expect(tracker.calls.map((call) => "signal" in call && call.signal.aborted)).toEqual([true])
    expect(bench.logger.records).toEqual([])
    expect([queued(bench), desk.told]).toEqual([[], []])
  })

  test("a check that was asked for again while it ran stays due", async () => {
    const desk = deskOver(openTrackerBench(trackerOf("issues")))
    const { bench, tracker } = desk
    tracker.checking({ pauseMs: 1_000 })
    enqueue(bench, checkRequest(OWN))

    const running = run(desk)
    await bench.clock.turn()
    bench.clock.advance(500)
    enqueue(bench, checkRequest(OWN))
    bench.clock.advance(500)
    await running
    const between = checks(bench)
    tracker.checking()
    const again = await run(desk)

    // Somebody asked while the source was being asked: the day the check's end asks for does not put that off.
    expect(between).toEqual([checkDue(OWN, 500)])
    expect(again).toEqual({ done: 1, failed: 0 })
    expect(asked(tracker).checks).toBe(2)
    expect(checks(bench)).toEqual([checkDue(OWN, 1_000 + DAY)])
  })

  test("tells that the hosts may have changed, also for an account that went meanwhile", async () => {
    const desk = deskOver(openTrackerBench(trackerOf("issues")))
    const { bench, tracker } = desk
    tracker.checking({ pauseMs: 1_000 })
    enqueue(bench, checkRequest(OWN))

    const running = run(desk)
    await bench.clock.turn()
    disconnectAccount(bench, OWN)
    bench.clock.advance(1_000)
    const summary = await running
    enqueue(bench, checkRequest(OTHER))
    await run(desk)

    expect(summary).toEqual({ done: 1, failed: 0 })
    // The one went while its source was asked and the other was never there: neither check told of an end, and nothing follows.
    expect(desk.told).toEqual(["hosts", "hosts"])
    expect(asked(tracker).checks).toBe(1)
    expect(queued(bench)).toEqual([])
  })

  test("queues the streams of an account whose check was refused all the same", async () => {
    const desk = deskOver(openTrackerBench(trackerOf("issues")))
    const { bench, tracker } = desk
    tracker.checks(REFUSED)
    enqueue(bench, checkRequest(OWN))

    await run(desk)

    expect(lastCheck(bench)).toMatchObject({ at: after(0), error: null, answer: { problem: "auth_failed" } })
    expect(queued(bench)).toEqual([checkDue(OWN, DAY), readDue(OWN, "issues", 0)])
  })

  test.each<[string, unknown]>([
    ["names no account", { account: OWN }],
    ["says nothing", {}],
    ["says more than which account", { accountId: OWN, candidate: true }],
    ["names an account by no text", { accountId: 7 }]
  ])("refuses a payload that %s, as the check does", async (_what, payload) => {
    const bench = openTrackerBench(trackerOf("issues"))
    const handed: unknown[] = []
    const told: string[] = []
    const seams: ScheduleSeams = {
      ...bench.seams,
      leaving: createAccountStops(),
      hostsMayHaveChanged() {
        told.push("hosts")
      }
    }
    // A check that takes whatever it is handed: the refusal is not left to the check, which is never asked.
    const handlers = onSchedule(seams, {
      [CHECK_JOB]: (request) => {
        handed.push(request)
      }
    })
    enqueue(bench, { kind: CHECK_JOB, key: OWN, payload })

    const summary = await runDue(bench, handlers, { limit: 1 })

    expect(summary).toEqual({ done: 0, failed: 1 })
    expect(queued(bench)).toEqual([{ ...checkDue(OWN, 30_000, 1), payload: JSON.stringify(payload) }])
    expect(bench.logger.records.map(({ scope, event, fields }) => [scope, event, fields.error])).toEqual([
      ["jobs", "job_failed", "ZodError"]
    ])
    expect([handed, told]).toEqual([[], []])
  })

  test("passes every other kind through as it is", () => {
    const bench = openTrackerBench(trackerOf("issues"))
    const seams: ScheduleSeams = { ...bench.seams, leaving: createAccountStops(), hostsMayHaveChanged() {} }
    const checking = checkHandlers({ ...bench.seams, candidates: new Map(), onChanged() {} })
    const tidy = (): void => {}

    const both = onSchedule(seams, { ...checking, tidy })
    const other = onSchedule(seams, { tidy })

    expect(Object.keys(both).sort()).toEqual(["check", "tidy"])
    expect(both.tidy).toBe(tidy)
    expect(both.check).not.toBe(checking.check)
    // Handlers that check nothing gain no check to follow.
    expect(Object.keys(other)).toEqual(["tidy"])
    expect(other.tidy).toBe(tidy)
  })
})
