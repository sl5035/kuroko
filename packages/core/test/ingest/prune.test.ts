import { describe, expect, test } from "vitest"
import { isoTime } from "../../src/ingest/encoding"
import { drain, enqueue, runDue, type RunSummary } from "../../src/ingest/jobs"
import {
  PRUNE_JOB,
  PRUNE_LOOK_EVERY_MS,
  PRUNE_STEP,
  pruneHandlers,
  queuePruneIfDue,
  RETRACTED_KEPT_MS,
  startPruneLooks
} from "../../src/ingest/prune"
import { recomputeKey } from "../../src/ledger/facts"
import { subjectTimeline } from "../../src/ledger/timeline"
import { seededRandom, type Random } from "../../src/platform/random"
import { insertClaim } from "../../src/store/claims"
import type { Db } from "../../src/store/database"
import { FakeClock, MemoryLogger } from "../../src/testing/index"
import { OWNER, said } from "../ledger/support"
import { believedOf, CHANGED, CREATED, insertFact, ISSUE, RECORDED, retract, timelineDatabase } from "../store/timelineTables/support"

/** When the store first took the issue in. */
const FIRST = "2026-10-01T09:31:00.000Z"
/** When the looks begin, in the tests of the looks. */
const CALLED = Date.parse("2027-01-15T00:00:00.000Z")

/** What the job and the looks are handed: the timeline's database, a clock at a moment the test names, and a log of their own. */
interface PruneBench {
  db: Db
  clock: FakeClock
  random: Random
  logger: MemoryLogger
}

function openPruneBench(now: string): PruneBench {
  return { db: timelineDatabase(), clock: new FakeClock(Date.parse(now)), random: seededRandom(1), logger: new MemoryLogger() }
}

/** A clock on which each reading of the time that only moves forward is `stepMs` later than the one before, as a real one moves on. */
class SteppingClock extends FakeClock {
  stepMs = 0
  private readings = 0

  override monotonic(): number {
    return super.monotonic() + this.stepMs * this.readings++
  }
}

/** How many rows the connection has changed so far, in any table and by any means. */
function changes({ db }: PruneBench): number {
  return db.get<{ total: number }>("SELECT total_changes() AS total")?.total ?? -1
}

/** The jobs the queue holds, as their rows say. */
function jobs({ db }: PruneBench): unknown[] {
  return db.all("SELECT kind, key, payload_json AS payload, status, run_at AS runAt, last_error AS lastError FROM job ORDER BY created_at")
}

/** The job, waiting to run and due at the bench's time. */
function dueNow({ clock }: PruneBench): unknown {
  return { kind: "prune-facts", key: "prune-facts", payload: "{}", status: "pending", runAt: isoTime(clock.now()), lastError: null }
}

/** The line a run that deleted something logs: on a clock that stands still, it took no time. */
function prunedLine(versions: number, durationMs = 0): unknown {
  return { level: "info", scope: "ingest", event: "facts_pruned", fields: { versions, durationMs } }
}

/** When each version believed no more was retracted, oldest first. */
function retractions({ db }: PruneBench): string[] {
  return db
    .all<{ at: string }>("SELECT retracted_at AS at FROM fact WHERE retracted_at IS NOT NULL ORDER BY retracted_at")
    .map((row) => row.at)
}

/** Runs the job when it is due, and returns how its runs went. */
function pruneDue(bench: PruneBench): Promise<RunSummary> {
  return drain(bench, pruneHandlers(bench))
}

/** The issue's owner as a change of hands leaves it: Maya's open stretch stops being believed at `at`, when Theo's is folded. */
function handOver({ db }: PruneBench, at: string): void {
  insertClaim(db, said({ value: "maya", at: CREATED, text: "Maya Okafor" }))
  recomputeKey(db, OWNER, FIRST)
  insertClaim(db, said({ value: "theo", at: CHANGED, text: "Theo Brandt" }))
  recomputeKey(db, OWNER, at)
}

/** Stores by hand a version of the issue's due date that stopped being believed at `at`, as a correction leaves one. */
function retractedAt({ db }: PruneBench, at: string): void {
  const id = insertFact(db, { episode: `due-${at}`, value: "2026-11-14", from: CREATED, predicate: "due_date", kind: "date" })
  retract(db, id, at, "restated")
}

describe("how long a version of a fact is kept once it stopped being believed", () => {
  test("is 90 days, and a run deletes 200 at most; a core looks once a day whether one has come due", () => {
    expect([RETRACTED_KEPT_MS, PRUNE_STEP, PRUNE_LOOK_EVERY_MS]).toEqual([7_776_000_000, 200, 86_400_000])
    expect(RETRACTED_KEPT_MS).toBe(90 * PRUNE_LOOK_EVERY_MS)
  })
})

describe("the job that prunes the timeline", () => {
  test("is queued 7,776,000,000 ms after a version stopped being believed, and not a millisecond sooner; its run deletes the version", async () => {
    const bench = openPruneBench(RECORDED)
    handOver(bench, RECORDED)
    expect(retractions(bench)).toEqual([RECORDED])

    bench.clock.advance(7_775_999_999)
    const before = changes(bench)
    expect(queuePruneIfDue(bench)).toBe(false)
    await pruneHandlers(bench)[PRUNE_JOB]?.({})
    expect(changes(bench)).toBe(before)
    expect([retractions(bench), jobs(bench)]).toEqual([[RECORDED], []])

    bench.clock.advance(1)
    expect(queuePruneIfDue(bench)).toBe(true)
    expect(jobs(bench)).toEqual([dueNow(bench)])
    expect(await pruneDue(bench)).toEqual({ done: 1, failed: 0 })

    expect([retractions(bench), jobs(bench)]).toEqual([[], []])
    // What is believed stays whatever its age: Maya's stretch until the change, and Theo's since.
    expect(believedOf(bench.db, OWNER)).toBe("maya[10-01T09:30,10-10T10:05) theo[10-10T10:05,open)")
    expect(bench.db.all("SELECT claim_id AS claimId FROM fact_claim WHERE fact_id NOT IN (SELECT id FROM fact)")).toEqual([])
    expect(bench.db.all("SELECT value_key AS value FROM claim ORDER BY value_key")).toEqual([{ value: "maya" }, { value: "theo" }])
    expect(bench.logger.records).toEqual([prunedLine(1)])
  })

  test("logs how long its run took, by the time that only moves forward", async () => {
    const clock = new SteppingClock(Date.parse(RECORDED))
    clock.stepMs = 37
    const bench = { ...openPruneBench(RECORDED), clock }
    handOver(bench, RECORDED)
    clock.advance(RETRACTED_KEPT_MS)

    await pruneHandlers(bench)[PRUNE_JOB]?.({})

    expect([retractions(bench), bench.logger.records]).toEqual([[], [prunedLine(1, 37)]])
  })

  test("is not queued for a version retracted later than the clock reads, as where the clock was set back", async () => {
    const bench = openPruneBench("2026-10-09T10:06:00.000Z")
    handOver(bench, RECORDED)

    expect(queuePruneIfDue(bench)).toBe(false)
    await pruneHandlers(bench)[PRUNE_JOB]?.({})

    expect([retractions(bench), jobs(bench), bench.logger.records]).toEqual([[RECORDED], [], []])
  })

  test("deletes 200 versions a run, the oldest, and has itself run once more while more are due", async () => {
    const base = Date.parse("2026-11-01T00:00:00.000Z")
    const bench = openPruneBench(isoTime(base + 200 + RETRACTED_KEPT_MS))
    for (let version = 0; version < 201; version++) retractedAt(bench, isoTime(base + version))
    expect(queuePruneIfDue(bench)).toBe(true)

    expect(await runDue(bench, pruneHandlers(bench), { limit: 1 })).toEqual({ done: 1, failed: 0 })
    expect(retractions(bench)).toEqual([isoTime(base + 200)])
    expect(jobs(bench)).toEqual([dueNow(bench)])
    expect(await runDue(bench, pruneHandlers(bench), { limit: 1 })).toEqual({ done: 1, failed: 0 })

    expect([retractions(bench), jobs(bench)]).toEqual([[], []])
    expect(bench.logger.records).toEqual([prunedLine(200), prunedLine(1)])
  })

  test("deletes 200 that are due in one run, finds none due after them, and leaves no job", async () => {
    const base = Date.parse("2026-11-01T00:00:00.000Z")
    const bench = openPruneBench(isoTime(base + 199 + RETRACTED_KEPT_MS))
    for (let version = 0; version < 200; version++) retractedAt(bench, isoTime(base + version))
    // One more stopped being believed a millisecond after the last of them: it is not due yet.
    retractedAt(bench, isoTime(base + 200))
    expect(queuePruneIfDue(bench)).toBe(true)

    expect(await runDue(bench, pruneHandlers(bench), { limit: 1 })).toEqual({ done: 1, failed: 0 })

    expect([retractions(bench), jobs(bench)]).toEqual([[isoTime(base + 200)], []])
    expect(bench.logger.records).toEqual([prunedLine(200)])
  })

  test("leaves what the timeline gives of the subject as it was", async () => {
    const bench = openPruneBench(RECORDED)
    handOver(bench, RECORDED)
    const before = subjectTimeline(bench.db, ISSUE)
    expect(before?.keys.map(({ predicate, history }) => [predicate, history.length])).toEqual([["owner", 2]])

    bench.clock.advance(RETRACTED_KEPT_MS)
    queuePruneIfDue(bench)
    expect(await pruneDue(bench)).toEqual({ done: 1, failed: 0 })

    expect(retractions(bench)).toEqual([])
    expect(subjectTimeline(bench.db, ISSUE)).toEqual(before)
  })

  test("refuses a request that holds anything, and deletes nothing for it", async () => {
    const bench = openPruneBench(RECORDED)
    handOver(bench, RECORDED)
    bench.clock.advance(RETRACTED_KEPT_MS)
    enqueue(bench, { kind: PRUNE_JOB, key: PRUNE_JOB, payload: { before: RECORDED } })

    expect(await runDue(bench, pruneHandlers(bench), { limit: 1 })).toEqual({ done: 0, failed: 1 })

    expect(jobs(bench)).toMatchObject([{ status: "pending", lastError: "ZodError" }])
    expect(retractions(bench)).toEqual([RECORDED])
  })
})

describe("startPruneLooks", () => {
  test("looks a day after it is called and each day after, and queues the job and wakes the queue only when a version is due", async () => {
    const bench = openPruneBench(isoTime(CALLED))
    // Versions retracted so as to come due a millisecond after the call, a millisecond after the first look, and one after the third.
    const comingDue = (ms: number): string => isoTime(CALLED + ms - RETRACTED_KEPT_MS)
    for (const ms of [1, 86_400_001, 259_200_001]) retractedAt(bench, comingDue(ms))
    let wakes = 0
    const stop = startPruneLooks({ ...bench, wake: () => void (wakes += 1) })

    bench.clock.advance(86_399_999)
    expect([jobs(bench), wakes]).toEqual([[], 0])
    bench.clock.advance(1)
    expect([jobs(bench), wakes]).toEqual([[dueNow(bench)], 1])
    expect(await pruneDue(bench)).toEqual({ done: 1, failed: 0 })
    expect(retractions(bench)).toEqual([comingDue(86_400_001), comingDue(259_200_001)])

    bench.clock.advance(86_399_999)
    expect([jobs(bench), wakes]).toEqual([[], 1])
    bench.clock.advance(1)
    expect([jobs(bench), wakes]).toEqual([[dueNow(bench)], 2])
    expect(await pruneDue(bench)).toEqual({ done: 1, failed: 0 })
    expect(retractions(bench)).toEqual([comingDue(259_200_001)])

    // The third look finds only a version that is not due yet: it queues nothing and wakes nobody.
    bench.clock.advance(86_400_000)
    expect([jobs(bench), wakes]).toEqual([[], 2])

    stop()
    retractedAt(bench, isoTime(bench.clock.now() - RETRACTED_KEPT_MS))
    bench.clock.advance(86_400_000)
    expect([jobs(bench), wakes]).toEqual([[], 2])
  })

  test("does not look at its call: a version due then waits for the first look", () => {
    const bench = openPruneBench(isoTime(CALLED))
    retractedAt(bench, isoTime(CALLED - RETRACTED_KEPT_MS))
    let wakes = 0

    const stop = startPruneLooks({ ...bench, wake: () => void (wakes += 1) })

    expect([jobs(bench), wakes]).toEqual([[], 0])
    bench.clock.advance(86_399_999)
    expect([jobs(bench), wakes]).toEqual([[], 0])
    bench.clock.advance(1)
    expect([jobs(bench), wakes]).toEqual([[dueNow(bench)], 1])
    stop()
  })

  test("logs a look that fails by the name of its error, and looks again a day later", () => {
    const bench = openPruneBench(isoTime(CALLED))
    retractedAt(bench, isoTime(CALLED - RETRACTED_KEPT_MS))
    let wakes = 0
    const stop = startPruneLooks({ ...bench, wake: () => void (wakes += 1) })
    // The queue refuses the job the first look asks for.
    bench.db.exec("CREATE TRIGGER refuse_job BEFORE INSERT ON job BEGIN SELECT RAISE(ABORT, 'refused by the test'); END")

    bench.clock.advance(86_400_000)
    expect([jobs(bench), wakes]).toEqual([[], 0])
    expect(bench.logger.records).toEqual([
      { level: "error", scope: "ingest", event: "prune_look_failed", fields: { error: "Error", code: "ERR_SQLITE_ERROR" } }
    ])

    bench.db.exec("DROP TRIGGER refuse_job")
    bench.clock.advance(86_400_000)
    expect([jobs(bench), wakes]).toEqual([[dueNow(bench)], 1])
    stop()
  })
})
