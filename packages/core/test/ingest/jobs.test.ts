import { describe, expect, test } from "vitest"
import { drain, enqueue, jobRetryDelayMs, MAX_JOB_ATTEMPTS, runDue, type JobHandlers } from "../../src/ingest/jobs"
import { leaseJob, openJob } from "../../src/store"
import { eventLoopTurn } from "../server/support"
import { at, MINUTE, openBench, SECOND, START, TurnHoldingClock, type Bench } from "./support"

interface JobSnapshot {
  kind: string
  key: string
  status: string
  attempts: number
  runAt: string
  lockedUntil: string | null
  lastError: string | null
}

function jobs(bench: Bench): JobSnapshot[] {
  return bench.db.all<JobSnapshot>(
    `SELECT kind, key, status, attempts, run_at AS runAt, locked_until AS lockedUntil, last_error AS lastError
     FROM job ORDER BY created_at, key, kind`
  )
}

function ask(bench: Bench, key: string, delayMs?: number, kind = "tidy"): void {
  enqueue(bench, { kind, key, payload: { key }, delayMs })
}

/** Asks for the job "attic" after ten quiet seconds, to be kept waiting for a minute at most. */
function askWhenQuiet(bench: Bench): void {
  enqueue(bench, { kind: "tidy", key: "attic", payload: { key: "attic" }, delayMs: 10 * SECOND, maxWaitMs: MINUTE })
}

/** A handler that keeps the payloads it was given, and throws for the keys it is told to fail. */
function recording(failing: string[] = []) {
  const ran: unknown[] = []
  const handler = (payload: unknown): void => {
    ran.push(payload)
    if (failing.some((key) => JSON.stringify(payload).includes(key))) throw new TypeError(`could not tidy ${JSON.stringify(payload)}`)
  }
  return { ran, handler }
}

describe("jobRetryDelayMs", () => {
  test("starts at thirty seconds and grows fourfold with each failure", () => {
    expect([1, 2, 3, 4].map(jobRetryDelayMs)).toEqual([30 * SECOND, 2 * MINUTE, 8 * MINUTE, 32 * MINUTE])
  })
})

describe("enqueue", () => {
  test("stores a pending job that may run at once, with its payload", () => {
    const bench = openBench()
    bench.clock.advance(MINUTE)

    enqueue(bench, { kind: "tidy", key: "attic", payload: { room: "attic", shelves: [1, 2] } })

    expect(jobs(bench)).toEqual([
      { kind: "tidy", key: "attic", status: "pending", attempts: 0, runAt: at(1), lockedUntil: null, lastError: null }
    ])
    expect(openJob(bench.db, "tidy", "attic")).toMatchObject({
      payload: { room: "attic", shelves: [1, 2] },
      createdAt: at(1),
      updatedAt: at(1)
    })
    expect(openJob(bench.db, "tidy", "attic")?.id).toMatch(/^[0-9A-HJKMNP-TV-Z]{26}$/)
  })

  test("with a delay, the job may run only once the delay has passed", () => {
    const bench = openBench()

    ask(bench, "attic", 10 * SECOND)

    expect(jobs(bench)).toMatchObject([{ status: "pending", runAt: at(0, 10) }])
  })

  test("keeps one open job per kind and key: asking again while it is pending does nothing", () => {
    const bench = openBench()
    ask(bench, "attic")
    const before = bench.db.all("SELECT * FROM job")
    bench.clock.advance(MINUTE)

    ask(bench, "attic")
    ask(bench, "attic")

    expect(bench.db.all("SELECT * FROM job")).toEqual(before)
  })

  test("the same key under another kind, and another key under the same kind, are jobs of their own", () => {
    const bench = openBench()

    ask(bench, "attic")
    ask(bench, "cellar")
    ask(bench, "attic", 0, "paint")

    expect(jobs(bench).map((job) => [job.kind, job.key])).toEqual([
      ["paint", "attic"],
      ["tidy", "attic"],
      ["tidy", "cellar"]
    ])
  })

  test("asking again with a delay puts the waiting job off, so a burst of requests becomes one run after it", () => {
    const bench = openBench()
    askWhenQuiet(bench)
    bench.clock.advance(4 * SECOND)
    askWhenQuiet(bench)
    bench.clock.advance(4 * SECOND)

    askWhenQuiet(bench)

    expect(jobs(bench)).toMatchObject([{ key: "attic", status: "pending", runAt: at(0, 18) }])
  })

  test("a burst that does not end puts the job off to its longest wait, counted from the first request, and no further", () => {
    const bench = openBench()
    const putOffTo: string[] = []

    for (let request = 0; request < 12; request++) {
      askWhenQuiet(bench)
      putOffTo.push(jobs(bench)[0]?.runAt ?? "gone")
      bench.clock.advance(9 * SECOND)
    }

    expect(putOffTo.slice(0, 6)).toEqual([at(0, 10), at(0, 19), at(0, 28), at(0, 37), at(0, 46), at(0, 55)])
    // From the seventh request on the job is due: nothing puts it off any more.
    expect(putOffTo.slice(6)).toEqual(Array.from({ length: 6 }, () => at(1)))
  })

  test("without a longest wait, asking again with a delay does not put the job off", () => {
    const bench = openBench()
    ask(bench, "attic", 10 * SECOND)
    bench.clock.advance(4 * SECOND)

    ask(bench, "attic", 10 * SECOND)

    expect(jobs(bench)).toMatchObject([{ runAt: at(0, 10) }])
  })

  test("a delay never brings a waiting job forward", () => {
    const bench = openBench()
    ask(bench, "attic", MINUTE)

    ask(bench, "attic", 10 * SECOND)
    askWhenQuiet(bench)

    expect(jobs(bench)).toMatchObject([{ runAt: at(1) }])
  })

  test("asking again without a delay makes a waiting job due at once, and nothing puts it off after that", () => {
    const bench = openBench()
    askWhenQuiet(bench)
    bench.clock.advance(4 * SECOND)

    ask(bench, "attic")
    const broughtForward = jobs(bench)
    askWhenQuiet(bench)
    bench.clock.advance(SECOND)
    askWhenQuiet(bench)

    expect(broughtForward).toMatchObject([{ key: "attic", status: "pending", runAt: at(0, 4) }])
    expect(jobs(bench)).toEqual(broughtForward)
  })

  test("a job asked for without a delay is not put off by a request that brings one", () => {
    const bench = openBench()
    ask(bench, "attic")

    askWhenQuiet(bench)

    expect(jobs(bench)).toMatchObject([{ runAt: at(0) }])
  })

  test("a job waiting for another try is put off up to its longest wait, and tried at once when asked for without a delay", async () => {
    const bench = openBench()
    askWhenQuiet(bench)
    bench.clock.advance(10 * SECOND)
    await runDue(bench, { tidy: recording(["attic"]).handler }, { limit: 10 })
    const dueAt = [jobs(bench)[0]?.runAt]

    for (const seconds of [25, 9, 9, 5]) {
      bench.clock.advance(seconds * SECOND)
      askWhenQuiet(bench)
      dueAt.push(jobs(bench)[0]?.runAt)
    }
    ask(bench, "attic")

    // The failure at ten seconds set the next try for forty; the requests at 35, 44 and 53 seconds put it off, to a minute at most.
    expect(dueAt).toEqual([at(0, 40), at(0, 45), at(0, 54), at(1), at(1)])
    expect(jobs(bench)).toMatchObject([{ status: "pending", attempts: 1, runAt: at(0, 58) }])
  })

  test("a job waiting for another try beyond a request's delay is brought forward to that delay, and no request puts it off again", async () => {
    const bench = openBench()
    const failing = { tidy: recording(["attic"]).handler }
    askWhenQuiet(bench)
    bench.clock.advance(10 * SECOND)
    await runDue(bench, failing, { limit: 10 })
    bench.clock.advance(30 * SECOND)
    await runDue(bench, failing, { limit: 10 })
    const nextTry = jobs(bench)[0]?.runAt
    bench.clock.advance(20 * SECOND)

    askWhenQuiet(bench)
    const broughtForward = jobs(bench)[0]?.runAt
    bench.clock.advance(4 * SECOND)
    askWhenQuiet(bench)

    // The second failure, at forty seconds, set the next try two minutes on. What is asked for at a minute waits its own ten seconds.
    expect([nextTry, broughtForward]).toEqual([at(2, 40), at(1, 10)])
    expect(jobs(bench)).toMatchObject([{ status: "pending", attempts: 2, runAt: at(1, 10) }])
  })
})

describe("runDue", () => {
  test("hands every handler the signal it was given, by which whoever runs the jobs calls them off, and none when given none", async () => {
    const bench = openBench()
    ask(bench, "attic")
    ask(bench, "cellar")
    const handed: (AbortSignal | undefined)[] = []
    const handlers: JobHandlers = { tidy: (_payload, signal) => void handed.push(signal) }
    const stopping = new AbortController()

    await runDue(bench, handlers, { limit: 1, signal: stopping.signal })
    await runDue(bench, handlers, { limit: 1 })

    expect(handed).toEqual([stopping.signal, undefined])
  })

  test("runs the jobs that are due, oldest first, and removes each once its handler has finished", async () => {
    const bench = openBench()
    ask(bench, "third", 3 * SECOND)
    ask(bench, "first", SECOND)
    ask(bench, "second", 2 * SECOND)
    bench.clock.advance(MINUTE)
    const { ran, handler } = recording()

    expect(await runDue(bench, { tidy: handler }, { limit: 10 })).toEqual({ done: 3, failed: 0 })

    expect(ran).toEqual([{ key: "first" }, { key: "second" }, { key: "third" }])
    expect(jobs(bench)).toEqual([])
  })

  test("leaves a job whose time has not come, and runs it once it has", async () => {
    const bench = openBench()
    ask(bench, "attic", 10 * SECOND)
    const { ran, handler } = recording()

    bench.clock.advance(9 * SECOND + 999)
    expect(await runDue(bench, { tidy: handler }, { limit: 10 })).toEqual({ done: 0, failed: 0 })
    bench.clock.advance(1)
    expect(await runDue(bench, { tidy: handler }, { limit: 10 })).toEqual({ done: 1, failed: 0 })

    expect(ran).toEqual([{ key: "attic" }])
  })

  test("ignoreDelays runs a job whose time has not come", async () => {
    const bench = openBench()
    ask(bench, "attic", 10 * SECOND)
    const { ran, handler } = recording()

    expect(await runDue(bench, { tidy: handler }, { limit: 10, ignoreDelays: true })).toEqual({ done: 1, failed: 0 })

    expect(ran).toEqual([{ key: "attic" }])
  })

  test("takes no more jobs than its limit", async () => {
    const bench = openBench()
    for (const [index, key] of ["a", "b", "c", "d", "e"].entries()) ask(bench, key, index * SECOND)
    bench.clock.advance(MINUTE)
    const { ran, handler } = recording()

    expect(await runDue(bench, { tidy: handler }, { limit: 2 })).toEqual({ done: 2, failed: 0 })

    expect(ran).toEqual([{ key: "a" }, { key: "b" }])
    expect(jobs(bench).map((job) => job.key)).toEqual(["c", "d", "e"])
  })

  test("leaves jobs of a kind it has no handler for", async () => {
    const bench = openBench()
    ask(bench, "attic")
    ask(bench, "fence", 0, "paint")
    const { ran, handler } = recording()

    expect(await runDue(bench, { tidy: handler }, { limit: 10 })).toEqual({ done: 1, failed: 0 })
    expect(await runDue(bench, {}, { limit: 10 })).toEqual({ done: 0, failed: 0 })

    expect(ran).toEqual([{ key: "attic" }])
    expect(jobs(bench)).toMatchObject([{ kind: "paint", key: "fence", status: "pending", attempts: 0 }])
  })

  test("with byKind runs the due job of its handlers' kinds and leaves every other", async () => {
    const bench = openBench()
    ask(bench, "attic")
    bench.clock.advance(SECOND)
    ask(bench, "fence", 0, "paint")
    ask(bench, "gate", 10 * SECOND, "paint")
    ask(bench, "shed", 0, "polish")
    const { ran, handler } = recording()

    expect(await runDue(bench, { paint: handler, varnish: handler }, { limit: 10, byKind: true })).toEqual({ done: 1, failed: 0 })

    expect(ran).toEqual([{ key: "fence" }])
    // The older job of another kind, the one of its own kind whose time has not come, and one of a kind it has no handler for.
    expect(jobs(bench).map((job) => [job.kind, job.key, job.status])).toEqual([
      ["tidy", "attic", "pending"],
      ["paint", "gate", "pending"],
      ["polish", "shed", "pending"]
    ])
  })

  test("with byKind keeps to its limit, hands on its signal and ignores delays when told to, as without it", async () => {
    const bench = openBench()
    for (const [index, key] of ["a", "b", "c"].entries()) ask(bench, key, index * SECOND)
    const handed: (AbortSignal | undefined)[] = []
    const ran: unknown[] = []
    const handlers: JobHandlers = {
      tidy: (payload, signal) => {
        ran.push(payload)
        handed.push(signal)
      }
    }
    const stopping = new AbortController()

    const first = await runDue(bench, handlers, { limit: 1, byKind: true, signal: stopping.signal })
    const none = await runDue(bench, handlers, { limit: 10, byKind: true })
    const hurried = await runDue(bench, handlers, { limit: 1, byKind: true, ignoreDelays: true })

    expect([first, none, hurried]).toEqual([
      { done: 1, failed: 0 },
      { done: 0, failed: 0 },
      { done: 1, failed: 0 }
    ])
    expect(ran).toEqual([{ key: "a" }, { key: "b" }])
    expect(handed).toEqual([stopping.signal, undefined])
    expect(jobs(bench).map((job) => job.key)).toEqual(["c"])
  })

  // Only the look by kind names the index of open jobs, so only it is refused where that index is gone.
  test("with byKind finds its jobs by their kind and not by their time: without the index of open jobs it is refused", async () => {
    const bench = openBench()
    ask(bench, "attic")
    const { ran, handler } = recording()
    bench.db.exec("DROP INDEX job_one_open_per_key")

    await expect(runDue(bench, { tidy: handler }, { limit: 1, byKind: true })).rejects.toThrow("no such index: job_one_open_per_key")
    const byTime = await runDue(bench, { tidy: handler }, { limit: 1 })

    expect([byTime, ran]).toEqual([{ done: 1, failed: 0 }, [{ key: "attic" }]])
  })

  test("holds a job while its handler runs: running, and locked for five minutes", async () => {
    const bench = openBench()
    ask(bench, "attic")
    bench.clock.advance(MINUTE)
    const during: JobSnapshot[][] = []

    await runDue(bench, { tidy: () => void during.push(jobs(bench)) }, { limit: 10 })

    expect(during).toEqual([
      [{ kind: "tidy", key: "attic", status: "running", attempts: 0, runAt: at(0), lockedUntil: at(6), lastError: null }]
    ])
  })

  test("waits for a handler that works asynchronously before it removes the job", async () => {
    const bench = openBench()
    ask(bench, "attic")
    const steps: string[] = []
    const handlers: JobHandlers = {
      tidy: async () => {
        await Promise.resolve()
        steps.push(`handler done, job ${jobs(bench)[0]?.status}`)
      }
    }

    await runDue(bench, handlers, { limit: 10 })

    expect(steps).toEqual(["handler done, job running"])
    expect(jobs(bench)).toEqual([])
  })

  test("a job asked for again while it runs stays, and runs once more", async () => {
    const bench = openBench()
    ask(bench, "attic")
    const ran: string[] = []
    const handlers: JobHandlers = {
      tidy: () => {
        // What arrives while the job runs may have come too late for this run to see.
        if (ran.push("run") === 1) ask(bench, "attic", 10 * SECOND)
      }
    }

    expect(await runDue(bench, handlers, { limit: 10 })).toEqual({ done: 1, failed: 0 })
    expect(jobs(bench)).toEqual([
      { kind: "tidy", key: "attic", status: "pending", attempts: 0, runAt: at(0, 10), lockedUntil: null, lastError: null }
    ])
    bench.clock.advance(10 * SECOND)
    expect(await runDue(bench, handlers, { limit: 10 })).toEqual({ done: 1, failed: 0 })

    expect(ran).toEqual(["run", "run"])
    expect(jobs(bench)).toEqual([])
  })

  test("a job asked for again while it runs starts its wait anew: the longest wait counts from that request", async () => {
    const bench = openBench()
    askWhenQuiet(bench)
    bench.clock.advance(50 * SECOND)
    const handlers: JobHandlers = { tidy: () => askWhenQuiet(bench) }
    await runDue(bench, handlers, { limit: 10 })
    const afterTheRun = jobs(bench)[0]?.runAt

    bench.clock.advance(9 * SECOND)
    askWhenQuiet(bench)

    // The first request of all was made at the start; a wait counted from it would have ended already.
    expect([afterTheRun, jobs(bench)[0]?.runAt]).toEqual([at(1), at(1, 9)])
  })

  test("a job asked for again while it runs is not taken by another runner until the first lets go", async () => {
    const bench = openBench()
    ask(bench, "attic")
    const others: unknown[] = []
    const handlers: JobHandlers = {
      tidy: async () => {
        ask(bench, "attic")
        others.push(await runDue(bench, { tidy: () => void others.push("ran twice at once") }, { limit: 10, ignoreDelays: true }))
      }
    }

    await runDue(bench, handlers, { limit: 10 })

    expect(others).toEqual([{ done: 0, failed: 0 }])
    expect(jobs(bench)).toMatchObject([{ key: "attic", status: "pending", lockedUntil: null }])
  })
})

describe("runDue when a handler throws", () => {
  test("keeps the job, with a short code for the error, one more attempt and a time for the next", async () => {
    const bench = openBench()
    ask(bench, "attic")
    bench.clock.advance(SECOND)
    ask(bench, "cellar")
    bench.clock.advance(59 * SECOND)
    const { ran, handler } = recording(["attic"])

    expect(await runDue(bench, { tidy: handler }, { limit: 10 })).toEqual({ done: 1, failed: 1 })

    expect(ran).toEqual([{ key: "attic" }, { key: "cellar" }])
    expect(jobs(bench)).toEqual([
      { kind: "tidy", key: "attic", status: "pending", attempts: 1, runAt: at(1, 30), lockedUntil: null, lastError: "TypeError" }
    ])
  })

  test("tries again after a delay that grows, and marks the job failed after five attempts", async () => {
    const bench = openBench()
    ask(bench, "attic")
    const { ran, handler } = recording(["attic"])
    const seen: [number, string, string][] = []

    for (let run = 0; run < MAX_JOB_ATTEMPTS; run++) {
      expect(await runDue(bench, { tidy: handler }, { limit: 10 })).toEqual({ done: 0, failed: 1 })
      const [job] = jobs(bench)
      if (job === undefined) throw new Error("the job is gone")
      seen.push([job.attempts, job.status, job.runAt])
      // One millisecond short of the delay nothing is due; at the delay the job is.
      bench.clock.advance(jobRetryDelayMs(job.attempts) - 1)
      expect(await runDue(bench, { tidy: handler }, { limit: 10 })).toEqual({ done: 0, failed: 0 })
      bench.clock.advance(1)
    }

    expect(seen).toEqual([
      [1, "pending", at(0, 30)],
      [2, "pending", at(2, 30)],
      [3, "pending", at(10, 30)],
      [4, "pending", at(42, 30)],
      [5, "failed", at(42, 30)]
    ])
    expect(ran).toHaveLength(5)
    expect(await runDue(bench, { tidy: handler }, { limit: 10, ignoreDelays: true })).toEqual({ done: 0, failed: 0 })
  })

  test("a failed job is no longer open: asking again starts a new one beside it", async () => {
    const bench = openBench()
    ask(bench, "attic")
    const { handler } = recording(["attic"])
    for (let run = 0; run < MAX_JOB_ATTEMPTS; run++) await runDue(bench, { tidy: handler }, { limit: 10, ignoreDelays: true })
    bench.clock.advance(SECOND)

    ask(bench, "attic")

    expect(jobs(bench).map((job) => [job.status, job.attempts])).toEqual([
      ["failed", 5],
      ["pending", 0]
    ])
  })

  test("what the error says reaches neither the job nor the log", async () => {
    const bench = openBench()
    enqueue(bench, { kind: "tidy", key: "attic", payload: { note: "the launch codes are in the blue folder" } })
    const { handler } = recording(["blue folder"])

    await runDue(bench, { tidy: handler }, { limit: 10 })

    expect(jobs(bench)).toMatchObject([{ lastError: "TypeError" }])
    expect(bench.logger.records).toEqual([
      {
        level: "warn",
        scope: "jobs",
        event: "job_failed",
        fields: { jobId: expect.stringMatching(/^[0-9A-HJKMNP-TV-Z]{26}$/), kind: "tidy", attempts: 1, error: "TypeError", final: false }
      }
    ])
    bench.logger.assertNoContent(["the launch codes are in the blue folder"])
  })

  test("a handler that rejects is a handler that throws", async () => {
    const bench = openBench()
    ask(bench, "attic")

    const summary = await runDue(bench, { tidy: () => Promise.reject(Object.assign(new Error("gone"), { code: "ENOENT" })) }, { limit: 10 })

    expect(summary).toEqual({ done: 0, failed: 1 })
    expect(jobs(bench)).toMatchObject([{ status: "pending", attempts: 1, lastError: "ENOENT" }])
  })
})

describe("a job that asks for itself again", () => {
  /** Handlers whose job throws in every run but the one of this number, which ends well and asks for the job again. */
  function endingWellIn(bench: Bench, run: number, delayMs?: number): JobHandlers {
    let runs = 0
    return {
      tidy: () => {
        runs += 1
        if (runs !== run) throw new TypeError("could not tidy the attic")
        ask(bench, "attic", delayMs)
      }
    }
  }

  test("starts its failed tries anew once a run ends well", async () => {
    const bench = openBench()
    ask(bench, "attic")
    const handlers = endingWellIn(bench, 3, MINUTE)
    const stood: [number, string, string][] = []

    // Each run is made the moment the job is due: 30,000 and 120,000 ms after the two that fail, and the minute the third asks for.
    for (const waitMs of [0, 30 * SECOND, 2 * MINUTE, MINUTE]) {
      bench.clock.advance(waitMs)
      await runDue(bench, handlers, { limit: 10 })
      const [job] = jobs(bench)
      if (job === undefined) throw new Error("the job is gone")
      stood.push([job.attempts, job.status, job.runAt])
    }
    bench.clock.advance(30 * SECOND - 1)
    const early = await runDue(bench, handlers, { limit: 10 })
    bench.clock.advance(1)
    const onTime = await runDue(bench, handlers, { limit: 10 })

    expect(stood).toEqual([
      [1, "pending", at(0, 30)],
      [2, "pending", at(2, 30)],
      [0, "pending", at(3, 30)],
      // The failure after the run that ended well is a first one again: its next try is 30,000 ms on, and not 480,000.
      [1, "pending", at(4)]
    ])
    expect([early, onTime]).toEqual([
      { done: 0, failed: 0 },
      { done: 0, failed: 1 }
    ])
  })

  test("is given up only for five failed tries in a row", async () => {
    const bench = openBench()
    ask(bench, "attic")
    const handlers = endingWellIn(bench, 5)
    const stood: [number, string][] = []

    // Four failed tries, the run that ends well, four failed tries more, and a fifth.
    for (const runs of [4, 1, 4, 1]) {
      for (let run = 0; run < runs; run++) await runDue(bench, handlers, { limit: 10, ignoreDelays: true })
      const [job] = jobs(bench)
      if (job === undefined) throw new Error("the job is gone")
      stood.push([job.attempts, job.status])
    }

    expect(stood).toEqual([
      [4, "pending"],
      [0, "pending"],
      [4, "pending"],
      [5, "failed"]
    ])
  })
})

describe("a job whose runner died", () => {
  test("stays held until its lease has expired, and then is due again", async () => {
    const bench = openBench()
    ask(bench, "attic")
    const job = openJob(bench.db, "tidy", "attic")
    if (job === undefined) throw new Error("the job was not stored")
    // A runner takes the job and its process ends before the handler does.
    expect(leaseJob(bench.db, job.id, { until: at(5), at: at(0) })).toBe(true)
    const { ran, handler } = recording()

    bench.clock.advance(5 * MINUTE - 1)
    expect(await runDue(bench, { tidy: handler }, { limit: 10, ignoreDelays: true })).toEqual({ done: 0, failed: 0 })
    expect(jobs(bench)).toMatchObject([{ status: "running", lockedUntil: at(5) }])
    bench.clock.advance(1)
    expect(await runDue(bench, { tidy: handler }, { limit: 10 })).toEqual({ done: 1, failed: 0 })

    expect(ran).toEqual([{ key: "attic" }])
    expect(jobs(bench)).toEqual([])
  })

  test("a held job does not stand in the way of the jobs after it", async () => {
    const bench = openBench()
    ask(bench, "held")
    bench.clock.advance(SECOND)
    ask(bench, "free")
    const held = openJob(bench.db, "tidy", "held")
    if (held === undefined) throw new Error("the job was not stored")
    leaseJob(bench.db, held.id, { until: at(5), at: at(0, 1) })
    const { ran, handler } = recording()

    expect(await runDue(bench, { tidy: handler }, { limit: 1 })).toEqual({ done: 1, failed: 0 })

    expect(ran).toEqual([{ key: "free" }])
  })

  test("a job that is held cannot be taken a second time", () => {
    const bench = openBench()
    ask(bench, "attic")
    const job = openJob(bench.db, "tidy", "attic")
    if (job === undefined) throw new Error("the job was not stored")

    expect(leaseJob(bench.db, job.id, { until: at(5), at: at(0) })).toBe(true)
    expect(leaseJob(bench.db, job.id, { until: at(9), at: at(4) })).toBe(false)
    expect(leaseJob(bench.db, job.id, { until: at(10), at: at(5) })).toBe(true)
  })
})

describe("drain", () => {
  test("runs until nothing is due, the jobs its handlers ask for included, and counts them all", async () => {
    const bench = openBench()
    for (let room = 0; room < 120; room++) ask(bench, `room-${room}`)
    const ran: unknown[] = []
    const handlers: JobHandlers = {
      tidy: (payload) => {
        if (ran.push(payload) === 1) ask(bench, "found-while-tidying")
      }
    }

    expect(await drain(bench, handlers)).toEqual({ done: 121, failed: 0 })

    expect(ran).toHaveLength(121)
    expect(jobs(bench)).toEqual([])
  })

  test("runs one job, then gives the event loop its turn before it takes the next", async () => {
    const clock = new TurnHoldingClock(START)
    const bench = openBench(clock)
    for (const key of ["attic", "cellar", "shed"]) ask(bench, key)
    const { ran, handler } = recording()
    const ranBy: number[] = []

    const draining = drain(bench, { tidy: handler })
    for (let job = 0; job < 3; job++) {
      await eventLoopTurn()
      ranBy.push(ran.length)
      clock.release()
    }

    expect(await draining).toEqual({ done: 3, failed: 0 })
    expect(ranBy).toEqual([1, 2, 3])
  })

  test("leaves what is not due yet, unless told to ignore delays", async () => {
    const bench = openBench()
    ask(bench, "now")
    ask(bench, "later", 10 * SECOND)
    const { ran, handler } = recording()

    expect(await drain(bench, { tidy: handler })).toEqual({ done: 1, failed: 0 })
    expect(jobs(bench).map((job) => job.key)).toEqual(["later"])
    expect(await drain(bench, { tidy: handler }, { ignoreDelays: true })).toEqual({ done: 1, failed: 0 })

    expect(ran).toEqual([{ key: "now" }, { key: "later" }])
  })

  test("stops at a job that keeps failing: it waits for its retry, or, when delays are ignored, ends up failed", async () => {
    const waiting = openBench()
    const hurried = openBench()
    ask(waiting, "attic")
    ask(hurried, "attic")
    ask(hurried, "cellar")

    expect(await drain(waiting, { tidy: recording(["attic"]).handler })).toEqual({ done: 0, failed: 1 })
    expect(await drain(hurried, { tidy: recording(["attic"]).handler }, { ignoreDelays: true })).toEqual({ done: 1, failed: 5 })

    expect(jobs(waiting)).toMatchObject([{ status: "pending", attempts: 1 }])
    expect(jobs(hurried)).toMatchObject([{ key: "attic", status: "failed", attempts: 5 }])
  })
})
