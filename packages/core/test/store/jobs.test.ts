import { describe, expect, test } from "vitest"
import { enqueue } from "../../src/ingest/jobs"
import {
  countJobs,
  deleteAccountJobs,
  deleteJobs,
  finishJob,
  hasOwedJob,
  leaseJob,
  nextRunAt,
  openJob,
  openStreamRunTimes,
  recordJobFailure,
  releaseJobs
} from "../../src/store/index"
import { afterMs, at, HOUR, MINUTE, openBench, type Bench } from "../ingest/support"

/** Asks for a job of the made-up kind "tidy" unless another kind is named, and returns its id. */
function ask(bench: Bench, key: string, delayMs = 0, kind = "tidy"): string {
  enqueue(bench, { kind, key, payload: key, delayMs })
  const job = openJob(bench.db, kind, key)
  if (job === undefined) throw new Error(`no ${kind} job was queued for ${key}`)
  return job.id
}

function statuses(bench: Bench): unknown[] {
  return bench.db.all("SELECT key, status, locked_until AS lockedUntil, updated_at AS updatedAt FROM job ORDER BY key")
}

describe("countJobs", () => {
  test("counts the jobs that wait, that a runner holds and that have failed for good, and zero where there are none", () => {
    const bench = openBench()
    const before = countJobs(bench.db)
    ask(bench, "attic")
    ask(bench, "loft", HOUR)
    leaseJob(bench.db, ask(bench, "cellar"), { until: at(5), at: at(0) })
    recordJobFailure(bench.db, ask(bench, "shed"), { attempts: 5, error: "TypeError", runAt: null, at: at(0) })
    recordJobFailure(bench.db, ask(bench, "barn"), { attempts: 1, error: "TypeError", runAt: at(1), at: at(0) })

    expect(before).toEqual({ pending: 0, running: 0, failed: 0 })
    expect(countJobs(bench.db)).toEqual({ pending: 3, running: 1, failed: 1 })
  })
})

describe("nextRunAt", () => {
  test("gives the earliest time at which a pending job of the given kinds may run", () => {
    const bench = openBench()
    ask(bench, "loft", HOUR)
    ask(bench, "attic", 2 * MINUTE)
    ask(bench, "cellar", MINUTE, "polish")

    expect(nextRunAt(bench.db, ["tidy"])).toBe(at(2))
    expect(nextRunAt(bench.db, ["tidy", "polish"])).toBe(at(1))
    expect(nextRunAt(bench.db, ["polish"])).toBe(at(1))
  })

  test("gives a job's time also once that time has come, so that no reading of the clock can lose sight of the job", () => {
    const bench = openBench()
    ask(bench, "attic", MINUTE)
    ask(bench, "loft", HOUR)
    bench.clock.advance(2 * MINUTE)

    expect(nextRunAt(bench.db, ["tidy"])).toBe(at(1))
  })

  test("looks only at jobs that wait: one a runner holds or one that failed for good has no next run", () => {
    const bench = openBench()
    leaseJob(bench.db, ask(bench, "cellar", MINUTE), { until: at(5), at: at(0) })
    recordJobFailure(bench.db, ask(bench, "shed", MINUTE), { attempts: 5, error: "TypeError", runAt: null, at: at(0) })

    expect(nextRunAt(bench.db, ["tidy"])).toBeUndefined()
  })

  test("for a job asked for again while its runner holds it, gives the end of the hold when that comes after the job's own time", () => {
    const bench = openBench()
    leaseJob(bench.db, ask(bench, "cellar"), { until: at(5), at: at(0) })
    ask(bench, "cellar", MINUTE)
    const held = nextRunAt(bench.db, ["tidy"])
    leaseJob(bench.db, ask(bench, "loft"), { until: at(2), at: at(0) })
    ask(bench, "loft", HOUR)

    expect(held).toBe(at(5))
    expect(nextRunAt(bench.db, ["tidy"])).toBe(at(5))
    expect(statuses(bench).map((job) => job)).toMatchObject([
      { key: "cellar", status: "pending", lockedUntil: at(5) },
      { key: "loft", status: "pending", lockedUntil: at(2) }
    ])
  })

  test("gives undefined when no job waits, and for no kinds at all", () => {
    const bench = openBench()
    const before = nextRunAt(bench.db, ["tidy"])
    ask(bench, "loft", MINUTE)

    expect(before).toBeUndefined()
    expect(nextRunAt(bench.db, [])).toBeUndefined()
    expect(nextRunAt(bench.db, ["polish"])).toBeUndefined()
  })
})

describe("hasOwedJob", () => {
  test("says that a job is owed a run from the moment its time has come, and not a millisecond before", () => {
    const bench = openBench()
    ask(bench, "attic", MINUTE)

    expect(hasOwedJob(bench.db, "tidy", new Date(Date.parse(at(1)) - 1).toISOString())).toBe(false)
    expect(hasOwedJob(bench.db, "tidy", at(1))).toBe(true)
  })

  test("says that a job that failed is owed its next try, however far off that is, also while its runner holds it", () => {
    const bench = openBench()
    const failed = ask(bench, "attic")
    recordJobFailure(bench.db, failed, { attempts: 1, error: "TypeError", runAt: at(60), at: at(0) })
    const whileItWaits = hasOwedJob(bench.db, "tidy", at(0))
    leaseJob(bench.db, failed, { until: at(65), at: at(60) })

    expect(whileItWaits).toBe(true)
    expect(hasOwedJob(bench.db, "tidy", at(0))).toBe(true)
  })

  test("says that none is owed for a job that failed for good, for one of another kind, and when no job is queued", () => {
    const bench = openBench()
    const before = hasOwedJob(bench.db, "tidy", at(0))
    recordJobFailure(bench.db, ask(bench, "shed"), { attempts: 5, error: "TypeError", runAt: null, at: at(0) })
    ask(bench, "cellar", 0, "polish")

    expect(before).toBe(false)
    expect(hasOwedJob(bench.db, "tidy", at(5))).toBe(false)
    expect(hasOwedJob(bench.db, "polish", at(5))).toBe(true)
  })

  test("says no for a job that ran well and waits out the delay it asked for itself with", () => {
    const bench = openBench()
    const id = ask(bench, "attic")
    recordJobFailure(bench.db, id, { attempts: 1, error: "TypeError", runAt: at(1), at: at(0) })
    const afterItFailed = hasOwedJob(bench.db, "tidy", at(0))
    leaseJob(bench.db, id, { until: at(6), at: at(1) })
    bench.clock.advance(MINUTE)
    // The run asks for its own job again an hour on, and ends well.
    ask(bench, "attic", HOUR)

    finishJob(bench.db, id, at(1))

    expect(afterItFailed).toBe(true)
    expect([at(1), afterMs(61 * MINUTE - 1)].map((now) => hasOwedJob(bench.db, "tidy", now))).toEqual([false, false])
    expect(hasOwedJob(bench.db, "tidy", at(61))).toBe(true)
  })
})

describe("releaseJobs", () => {
  test("makes every job a runner holds pending and free again, leaves the others as they were, and says how many it let go", () => {
    const bench = openBench()
    ask(bench, "attic")
    leaseJob(bench.db, ask(bench, "cellar"), { until: at(5), at: at(0) })
    // Asked for again while it was held: pending already, yet still under its runner's lease.
    leaseJob(bench.db, ask(bench, "loft"), { until: at(5), at: at(0) })
    ask(bench, "loft")
    recordJobFailure(bench.db, ask(bench, "shed"), { attempts: 5, error: "TypeError", runAt: null, at: at(0) })

    expect(releaseJobs(bench.db, at(9))).toBe(2)

    expect(statuses(bench)).toEqual([
      { key: "attic", status: "pending", lockedUntil: null, updatedAt: at(0) },
      { key: "cellar", status: "pending", lockedUntil: null, updatedAt: at(9) },
      { key: "loft", status: "pending", lockedUntil: null, updatedAt: at(9) },
      { key: "shed", status: "failed", lockedUntil: null, updatedAt: at(0) }
    ])
    expect(releaseJobs(bench.db, at(10))).toBe(0)
  })

  test("keeps what a released job had counted and when it was due", () => {
    const bench = openBench()
    const id = ask(bench, "cellar", MINUTE)
    recordJobFailure(bench.db, id, { attempts: 2, error: "TypeError", runAt: at(3), at: at(0) })
    leaseJob(bench.db, id, { until: at(8), at: at(4) })

    releaseJobs(bench.db, at(5))

    expect(openJob(bench.db, "tidy", "cellar")).toMatchObject({ status: "pending", attempts: 2, runAt: at(3), lastError: "TypeError" })
  })
})

describe("finishJob", () => {
  test("leaves a job that was asked for again pending and unheld, with no failed try to its name", () => {
    const bench = openBench()
    const id = ask(bench, "cellar")
    recordJobFailure(bench.db, id, { attempts: 2, error: "TypeError", runAt: at(3), at: at(0) })
    leaseJob(bench.db, id, { until: at(8), at: at(3) })
    bench.clock.advance(4 * MINUTE)
    // Asked for again while it runs: the request keeps what the job had counted, and its runner's hold.
    ask(bench, "cellar", MINUTE)
    const whileItRan = openJob(bench.db, "tidy", "cellar")

    finishJob(bench.db, id, at(4))

    expect(whileItRan).toMatchObject({ status: "pending", attempts: 2, runAt: at(5), lockedUntil: at(8) })
    expect(openJob(bench.db, "tidy", "cellar")).toMatchObject({
      id,
      status: "pending",
      attempts: 0,
      runAt: at(5),
      lockedUntil: null,
      lastError: "TypeError",
      updatedAt: at(4)
    })
  })
})

describe("deleteJobs", () => {
  test("deletes the jobs of a kind and key in whatever state they are, and no job of another kind or key", () => {
    const bench = openBench()
    recordJobFailure(bench.db, ask(bench, "cellar"), { attempts: 5, error: "TypeError", runAt: null, at: at(0) })
    leaseJob(bench.db, ask(bench, "cellar"), { until: at(5), at: at(0) })
    ask(bench, "cellar", 0, "polish")
    ask(bench, "loft")

    deleteJobs(bench.db, "tidy", "cellar")
    deleteJobs(bench.db, "tidy", "attic")

    expect(bench.db.all("SELECT kind, key, status FROM job ORDER BY key")).toEqual([
      { kind: "polish", key: "cellar", status: "pending" },
      { kind: "tidy", key: "loft", status: "pending" }
    ])
  })
})

describe("deleteAccountJobs", () => {
  function left(bench: Bench): unknown[] {
    return bench.db.all("SELECT kind, key, status FROM job ORDER BY key, kind")
  }

  test("deletes the jobs of the kinds named whose key is the account's id or begins with it and a colon, whatever their state, and no other", () => {
    const bench = openBench()
    leaseJob(bench.db, ask(bench, "A:issues", 0, "sync"), { until: at(5), at: at(0) })
    ask(bench, "AB:issues", 0, "sync")
    ask(bench, "A", HOUR, "check")
    ask(bench, "AB", 0, "check")
    ask(bench, "A:issues", 0, "derive")
    // A stream's name may hold a colon: the key is the account's up to its first one.
    recordJobFailure(bench.db, ask(bench, "A:a:b", 0, "sync"), { attempts: 5, error: "TypeError", runAt: null, at: at(0) })
    const before = left(bench)

    const ofNoKind = deleteAccountJobs(bench.db, [], "A")
    const afterNoKind = left(bench)
    const deleted = deleteAccountJobs(bench.db, ["sync", "check"], "A")

    expect(before).toEqual([
      { kind: "check", key: "A", status: "pending" },
      { kind: "sync", key: "A:a:b", status: "failed" },
      { kind: "derive", key: "A:issues", status: "pending" },
      { kind: "sync", key: "A:issues", status: "running" },
      { kind: "check", key: "AB", status: "pending" },
      { kind: "sync", key: "AB:issues", status: "pending" }
    ])
    expect([ofNoKind, afterNoKind]).toEqual([0, before])
    expect(deleted).toBe(3)
    expect(left(bench)).toEqual([
      { kind: "derive", key: "A:issues", status: "pending" },
      { kind: "check", key: "AB", status: "pending" },
      { kind: "sync", key: "AB:issues", status: "pending" }
    ])
    expect(deleteAccountJobs(bench.db, ["sync", "check"], "A")).toBe(0)
  })

  test("leaves the jobs whose key it is told to keep", () => {
    const bench = openBench()
    for (const kind of ["sync", "tidy"]) for (const stream of ["issues", "comments"]) ask(bench, `A:${stream}`, 0, kind)
    ask(bench, "AB:comments", 0, "sync")
    ask(bench, "A", 0, "check")

    const deleted = deleteAccountJobs(bench.db, ["sync", "tidy"], "A", ["A:issues"])

    expect(deleted).toBe(2)
    expect(left(bench)).toEqual([
      { kind: "check", key: "A", status: "pending" },
      { kind: "sync", key: "A:issues", status: "pending" },
      { kind: "tidy", key: "A:issues", status: "pending" },
      { kind: "sync", key: "AB:comments", status: "pending" }
    ])
  })

  test("keeps no job for a key that is another account's, and none for one it was not asked to keep", () => {
    const bench = openBench()
    ask(bench, "A:issues", 0, "sync")
    ask(bench, "A:comments", 0, "sync")
    ask(bench, "A", 0, "sync")

    expect(deleteAccountJobs(bench.db, ["sync"], "A", ["AB:issues", "issues", "A:"])).toBe(3)
    expect(left(bench)).toEqual([])
  })

  test("takes an account's id as it is written, also where it holds what a pattern would read as any text", () => {
    const bench = openBench()
    ask(bench, "A:issues", 0, "sync")
    ask(bench, "AB:issues", 0, "sync")
    ask(bench, "A%:issues", 0, "sync")
    ask(bench, "A_", 0, "sync")

    expect([deleteAccountJobs(bench.db, ["sync"], "A%"), deleteAccountJobs(bench.db, ["sync"], "A_")]).toEqual([1, 1])
    expect(left(bench)).toEqual([
      { kind: "sync", key: "A:issues", status: "pending" },
      { kind: "sync", key: "AB:issues", status: "pending" }
    ])
  })
})

describe("openStreamRunTimes", () => {
  test("names the open jobs of an account's streams, one whose name holds a colon among them, and no job of an account whose id begins with it", () => {
    const bench = openBench()
    ask(bench, "A1:issues", 0, "sync")
    ask(bench, "A1:channel:launch", 5_000, "sync")
    leaseJob(bench.db, ask(bench, "A1:comments", MINUTE, "sync"), { until: at(6), at: at(1) })
    // A digit sorts before the colon and a letter after it: an id that goes on with either is another account's.
    ask(bench, "A10:issues", 0, "sync")
    ask(bench, "A1B:issues", 0, "sync")
    ask(bench, "A1", 0, "check")
    ask(bench, "A1:issues", HOUR, "tidy")
    recordJobFailure(bench.db, ask(bench, "A1:cycles", 0, "sync"), { attempts: 5, error: "TypeError", runAt: null, at: at(0) })

    expect(openStreamRunTimes(bench.db, "sync", "A1")).toEqual(
      new Map([
        ["A1:channel:launch", at(0, 5)],
        ["A1:comments", at(1)],
        ["A1:issues", at(0)]
      ])
    )
    expect(["A10", "A1B"].map((accountId) => [...openStreamRunTimes(bench.db, "sync", accountId)])).toEqual([
      [["A10:issues", at(0)]],
      [["A1B:issues", at(0)]]
    ])
    expect(openStreamRunTimes(bench.db, "sync", "A")).toEqual(new Map())
    // The check's key is the account's id alone, and names no stream.
    expect(openStreamRunTimes(bench.db, "check", "A1")).toEqual(new Map())
  })

  // The plan is of a search of the test's own, in the words of the function's: it holds the index and what the index serves.
  test("is answered from the index of open jobs", () => {
    const bench = openBench()

    const plan = bench.db.all<{ detail: string }>(
      "EXPLAIN QUERY PLAN SELECT key, run_at FROM job WHERE kind = ? AND status IN ('pending', 'running') AND key >= ? AND key < ?",
      "sync",
      "A1:",
      "A1;"
    )

    expect(plan.map((step) => step.detail)).toEqual([
      expect.stringMatching(/^SEARCH job USING INDEX job_one_open_per_key \(kind=\? AND key>\? AND key<\?\)/)
    ])
  })
})
