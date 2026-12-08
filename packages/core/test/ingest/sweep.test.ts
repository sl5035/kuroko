import { describe, expect, test } from "vitest"
import { STREAM_JOBS, SWEEP_JOB, sweepRequest } from "../../src/ingest/accounts"
import { enqueue } from "../../src/ingest/jobs"
import { isHeldBack, queueSweeps, SWEEP_BRAKE_ITEMS, SWEEP_BRAKE_SHARE, SWEEP_EVERY_MS, sweepNow } from "../../src/ingest/sweep"
import {
  beginComparing,
  beginListing,
  beginSweep,
  deleteAccountJobs,
  endSweep,
  leaseJob,
  openJob,
  planSweep,
  readSweep,
  type Db,
  type StreamRef,
  type SweepPhase
} from "../../src/store"
import { ScriptedSource } from "../../src/testing/index"
import { afterMs, HOUR, openTrackerBench, TRACKER_ACCOUNT, type TrackerBench } from "./support"

// The account a tracker bench holds as the core's own, and the stream most tests sweep.
const OWN = TRACKER_ACCOUNT
const ISSUES: StreamRef = { accountId: OWN, stream: "issues" }
const COMMENTS: StreamRef = { accountId: OWN, stream: "comments" }
const DAY = 86_400_000

/** A bench whose account reads the named streams of a tracker that goes by `linear`. Nothing is queued. */
function benchReading(...streams: string[]): TrackerBench {
  return openTrackerBench(new ScriptedSource({ source: "linear" }), streams)
}

/** The time so many milliseconds after a tracker bench's clock started. */
function after(ms: number): string {
  return afterMs(HOUR + ms)
}

/** The sweeps the queue holds: the stream each is about, and how it stands. */
function sweeps(db: Db): unknown[] {
  return db.all(
    "SELECT json_extract(payload_json, '$.stream') AS stream, status, run_at AS runAt FROM job WHERE kind = 'sweep' ORDER BY key"
  )
}

/** A sweep as the queue holds it while it waits for its time, so many milliseconds after the bench's clock started. */
function waiting(stream: string, dueAfterMs: number) {
  return { stream, status: "pending", runAt: after(dueAfterMs) }
}

/**
 * Takes a stream's sweep to a phase by the store's own steps, at the bench's start: planned for `dueAt`, and where the phase
 * is one of a sweep that has ended, ended so a day on.
 */
function sweepIn(db: Db, ref: StreamRef, phase: SweepPhase, dueAt = after(0)): void {
  planSweep(db, ref, { dueAt, at: after(0) })
  if (phase === "idle") return
  beginSweep(db, ref, after(0))
  if (phase === "clearing") return
  beginListing(db, ref, after(0))
  if (phase === "listing") return
  beginComparing(db, ref, after(0))
  if (phase === "comparing") return
  endSweep(db, ref, { phase, dueAt: after(DAY), at: after(0) })
}

describe("isHeldBack", () => {
  test("the brake holds a sweep back that missed more than 20 items and more than a fifth of what it judged", () => {
    const counts: [missing: number, judged: number][] = [
      [20, 30],
      [21, 30],
      [21, 104],
      [21, 105],
      [200, 1_000],
      [201, 1_000],
      [21, 21],
      [0, 0]
    ]

    expect(counts.map(([missing, judged]) => isHeldBack(missing, judged))).toEqual([false, true, true, false, false, true, true, false])
    expect([SWEEP_BRAKE_ITEMS, SWEEP_BRAKE_SHARE, SWEEP_EVERY_MS]).toEqual([20, 5, 86_400_000])
  })
})

describe("queueSweeps", () => {
  test("a stream's first sweep is planned a day on, and its job waits until then", () => {
    const bench = benchReading("issues", "comments", "docs")
    const { db } = bench

    queueSweeps(bench, OWN, ["issues", "comments"])

    expect(readSweep(db, ISSUES)).toEqual({
      phase: "idle",
      dueAt: after(DAY),
      startedSeq: null,
      cursor: null,
      position: null,
      judged: 0,
      missing: 0,
      heldAt: null,
      failed: null
    })
    expect(sweeps(db)).toEqual([waiting("comments", DAY), waiting("issues", DAY)])
    // A stream the account reads that was not named is left to whoever names it.
    expect(readSweep(db, { accountId: OWN, stream: "docs" })).toBeUndefined()
  })

  test("a job that waits keeps its time, and so does the plan", () => {
    const bench = benchReading("issues")
    const { db, clock } = bench
    queueSweeps(bench, OWN, ["issues"])
    const planned = { sweep: readSweep(db, ISSUES), jobs: sweeps(db) }
    clock.advance(HOUR)

    queueSweeps(bench, OWN, ["issues"])

    expect(planned.jobs).toEqual([waiting("issues", DAY)])
    expect({ sweep: readSweep(db, ISSUES), jobs: sweeps(db) }).toEqual(planned)
  })

  test("a sweep under way whose job waits out an unavailable source is not asked for sooner", () => {
    const bench = benchReading("issues")
    const { db, clock } = bench
    sweepIn(db, ISSUES, "listing")
    // As a run that found its source unavailable asks for itself.
    enqueue(bench, { ...sweepRequest(OWN, "issues"), delayMs: 1_800_000 })
    clock.advance(1_000)

    queueSweeps(bench, OWN, ["issues"])

    expect(sweeps(db)).toEqual([waiting("issues", 1_800_000)])
  })

  test("where the job is gone it is asked for again for the time the sweep is due", () => {
    const bench = benchReading("issues")
    const { db, clock } = bench
    queueSweeps(bench, OWN, ["issues"])
    // As a pause leaves it: the job is deleted, and the sweep's row stays.
    deleteAccountJobs(db, STREAM_JOBS, OWN)
    clock.advance(HOUR)

    queueSweeps(bench, OWN, ["issues"])

    // Due a day after the first call, and not a day after the second.
    expect(readSweep(db, ISSUES)?.dueAt).toBe(after(DAY))
    expect(sweeps(db)).toEqual([waiting("issues", DAY)])
  })

  test("a due time that has passed is now", () => {
    const bench = benchReading("issues")
    const { db, clock } = bench
    queueSweeps(bench, OWN, ["issues"])
    deleteAccountJobs(db, STREAM_JOBS, OWN)
    clock.advance(DAY + HOUR)

    queueSweeps(bench, OWN, ["issues"])

    expect(readSweep(db, ISSUES)?.dueAt).toBe(after(DAY))
    expect(sweeps(db)).toEqual([waiting("issues", DAY + HOUR)])
  })

  test.each<SweepPhase>(["clearing", "listing", "comparing"])("a sweep that was cut short while %s is asked for at once", (phase) => {
    const bench = benchReading("issues")
    const { db, clock } = bench
    // Due a day on, as a clock that was set back leaves it: a sweep under way goes on whatever its due time says.
    sweepIn(db, ISSUES, phase, after(DAY))
    clock.advance(HOUR)

    queueSweeps(bench, OWN, ["issues"])

    expect(sweeps(db)).toEqual([waiting("issues", HOUR)])
    expect(readSweep(db, ISSUES)).toMatchObject({ phase, dueAt: after(DAY) })
  })

  test.each<[string, SweepPhase]>([
    ["held back", "held"],
    ["handed to the re-read", "reading"]
  ])("a sweep %s is asked for at its due time", (_what, phase) => {
    const bench = benchReading("issues")
    const { db, clock } = bench
    sweepIn(db, ISSUES, phase)
    clock.advance(HOUR)

    queueSweeps(bench, OWN, ["issues"])

    expect(sweeps(db)).toEqual([waiting("issues", DAY)])
    expect(readSweep(db, ISSUES)).toMatchObject({ phase, dueAt: after(DAY) })
  })

  test("a job that is under way is asked to run once more: at once where its sweep is under way, and at its due time where not", () => {
    const bench = benchReading("issues", "comments")
    const { db, clock } = bench
    sweepIn(db, ISSUES, "listing", after(DAY))
    sweepIn(db, COMMENTS, "idle", after(DAY))
    for (const ref of [ISSUES, COMMENTS]) {
      enqueue(bench, sweepRequest(OWN, ref.stream))
      const job = openJob(db, SWEEP_JOB, sweepRequest(OWN, ref.stream).key)
      if (job === undefined || !leaseJob(db, job.id, { until: after(HOUR), at: after(0) })) throw new Error("the job could not be held")
    }
    const held = sweeps(db)
    clock.advance(1_000)

    queueSweeps(bench, OWN, ["issues", "comments"])

    expect(held).toEqual([
      { stream: "comments", status: "running", runAt: after(0) },
      { stream: "issues", status: "running", runAt: after(0) }
    ])
    // Pending again while its runner still holds it, it runs once more when that run has ended.
    expect(sweeps(db)).toEqual([waiting("comments", DAY), waiting("issues", 1_000)])
  })
})

describe("sweepNow", () => {
  test("sweepNow makes a stream due now, and leaves one that is being listed to go on", () => {
    const bench = benchReading("issues", "comments", "docs", "notes")
    const { db, clock } = bench
    const docs = { accountId: OWN, stream: "docs" }
    // No sweep was ever planned for the notes.
    const notes = { accountId: OWN, stream: "notes" }
    queueSweeps(bench, OWN, ["issues"])
    sweepIn(db, COMMENTS, "held")
    sweepIn(db, docs, "listing", after(DAY))
    clock.advance(HOUR)

    sweepNow(bench, OWN, ["issues", "comments", "docs", "notes"])

    // The held sweep stays held under the time it was held at: the run that begins the next sweep gives it up.
    expect([ISSUES, COMMENTS, docs, notes].map((ref) => readSweep(db, ref))).toMatchObject([
      { phase: "idle", dueAt: after(HOUR) },
      { phase: "held", dueAt: after(HOUR), heldAt: after(0) },
      { phase: "listing", dueAt: after(DAY) },
      { phase: "idle", dueAt: after(HOUR) }
    ])
    // The one that waited a day is brought forward, and each of the others is asked for: all of them due now.
    expect(sweeps(db)).toEqual([waiting("comments", HOUR), waiting("docs", HOUR), waiting("issues", HOUR), waiting("notes", HOUR)])
  })
})
