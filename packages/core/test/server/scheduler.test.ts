import { describe, expect, onTestFinished, test } from "vitest"
import { enqueue, type JobHandlers } from "../../src/ingest/jobs"
import {
  createScheduler,
  FAILED_RUN_REST_MS,
  type Held,
  MEETING_REST_MS,
  NOTHING_HELD,
  type Scheduler,
  type SchedulerOptions
} from "../../src/server/scheduler"
import { leaseJob, openJob } from "../../src/store/index"
import { FakeClock } from "../../src/testing/index"
import { at, HOUR, MINUTE, openBench, SECOND, type Bench } from "../ingest/support"
import { aborted, eventLoopTurn } from "./support"

const DAY = 86_400_000

interface JobSnapshot {
  key: string
  status: string
  attempts: number
  lockedUntil: string | null
}

function jobs(bench: Bench): JobSnapshot[] {
  return bench.db.all<JobSnapshot>("SELECT key, status, attempts, locked_until AS lockedUntil FROM job ORDER BY created_at, key")
}

/** Asks for a job of the made-up kind "tidy" unless another kind is named, named by its key. */
function ask(bench: Bench, key: string, delayMs?: number, kind = "tidy"): void {
  enqueue(bench, { kind, key, payload: key, delayMs })
}

/**
 * A scheduler over the bench's queue that takes the made-up kinds "tidy" and "mend", and whose handler keeps the keys it
 * was given; it is stopped when the test finishes.
 */
function scheduling(
  bench: Bench,
  handler?: (key: string) => void | Promise<void>,
  options: Pick<SchedulerOptions, "first" | "inMeeting" | "held"> = {}
) {
  const ran: string[] = []
  const work = async (payload: unknown): Promise<void> => {
    ran.push(String(payload))
    await handler?.(String(payload))
  }
  const handlers: JobHandlers = { tidy: work, mend: work }
  const scheduler = createScheduler({ ...bench, handlers, ...options })
  onTestFinished(() => scheduler.stop())
  return { scheduler, ran }
}

/** Starts a scheduler and lets it do everything it can do before a timer has to fire. */
async function started(scheduler: Scheduler): Promise<void> {
  scheduler.start()
  await eventLoopTurn()
}

/** Lets the scheduler go on so many times: after each job it waits for the clock, which this moves without passing any time. */
async function goOn(bench: Bench, times: number): Promise<void> {
  for (let n = 0; n < times; n++) {
    bench.clock.advance(0)
    await eventLoopTurn()
  }
}

/** A clock that counts the timers that are set and have neither fired nor been cancelled. */
class CountingClock extends FakeClock {
  pendingTimers = 0
  timersSet = 0

  override setTimeout(fn: () => void, ms: number): () => void {
    let counted = true
    const settle = (): void => {
      if (counted) this.pendingTimers -= 1
      counted = false
    }
    this.pendingTimers += 1
    this.timersSet += 1
    const cancel = super.setTimeout(() => {
      settle()
      fn()
    }, ms)
    return () => {
      settle()
      cancel()
    }
  }
}

/** A clock on which every reading is a millisecond later than the one before, as a real clock moves on between two readings. */
class TickingClock extends FakeClock {
  private readings = 0

  override now(): number {
    return super.now() + this.readings++
  }
}

/** A bench on a clock that counts its timers, set to the moment every bench starts at. */
function benchCountingTimers(): { bench: Bench; clock: CountingClock } {
  const clock = new CountingClock(Date.parse(at(0)))
  return { bench: { ...openBench(), clock }, clock }
}

/** Holds the kind "mend" until `end` on the bench's clock, and nothing from then on, as a hold that ends at a known moment does. */
function mendHeldUntil(bench: Bench, end: number): () => Held {
  return () => (bench.clock.now() < end ? { kinds: ["mend"], until: end } : NOTHING_HELD)
}

/** A promise and the function that settles it, for a handler the test holds back. */
function gate(): { opened: Promise<void>; open(): void } {
  let open = (): void => {}
  const opened = new Promise<void>((resolve) => {
    open = resolve
  })
  return { opened, open: () => open() }
}

describe("a scheduler that has started", () => {
  test("runs the jobs that are due, oldest first, and removes each from the queue", async () => {
    const bench = openBench()
    for (const key of ["attic", "cellar", "shed"]) {
      ask(bench, key)
      bench.clock.advance(SECOND)
    }
    const { scheduler, ran } = scheduling(bench)

    await started(scheduler)
    await goOn(bench, 2)

    expect(ran).toEqual(["attic", "cellar", "shed"])
    expect(jobs(bench)).toEqual([])
  })

  test("does nothing before it is started", async () => {
    const bench = openBench()
    ask(bench, "attic")
    const { scheduler, ran } = scheduling(bench)

    scheduler.wake()
    await eventLoopTurn()

    expect(ran).toEqual([])
    expect(jobs(bench)).toMatchObject([{ key: "attic", status: "pending" }])
  })

  test("takes one job, then gives the event loop its turn through the clock before it takes the next", async () => {
    const bench = openBench()
    for (const key of ["attic", "cellar", "shed"]) ask(bench, key)
    const { scheduler, ran } = scheduling(bench)

    await started(scheduler)
    const first = ran.length
    await eventLoopTurn()
    const stillFirst = ran.length
    await goOn(bench, 1)
    const second = ran.length
    await goOn(bench, 1)

    expect([first, stillFirst, second, ran.length]).toEqual([1, 1, 2, 3])
    expect(jobs(bench)).toEqual([])
  })

  test("runs a job that waits for its time when that time arrives, and not a moment before", async () => {
    const bench = openBench()
    ask(bench, "attic", 10 * SECOND)
    ask(bench, "cellar", HOUR)
    const { scheduler, ran } = scheduling(bench)

    await started(scheduler)
    bench.clock.advance(10 * SECOND - 1)
    await eventLoopTurn()
    const early = [...ran]
    bench.clock.advance(1)
    await eventLoopTurn()

    expect(early).toEqual([])
    expect(ran).toEqual(["attic"])
    expect(jobs(bench)).toMatchObject([{ key: "cellar", status: "pending" }])
  })

  test("runs a job whose time comes between two of its readings of the clock, whatever that time is", async () => {
    const left: string[] = []

    for (let delayMs = 0; delayMs <= 12; delayMs++) {
      const bench = { ...openBench(), clock: new TickingClock(Date.parse(at(0))) }
      const { scheduler, ran } = scheduling(bench)
      await started(scheduler)
      ask(bench, "attic", delayMs)
      scheduler.wake()
      await eventLoopTurn()
      // Ten hours pass: whatever timer the scheduler has set has fired by then.
      for (let turn = 0; turn < 3; turn++) {
        bench.clock.advance(10 * HOUR)
        await eventLoopTurn()
      }
      if (ran.length === 0) left.push(`a job due ${delayMs} ms after it was asked for`)
    }

    expect(left).toEqual([])
  })

  test("runs such a job when its own time comes, and not when the job after it falls due", async () => {
    const late: string[] = []

    for (let delayMs = 0; delayMs <= 12; delayMs++) {
      const bench = { ...openBench(), clock: new TickingClock(Date.parse(at(0))) }
      const { scheduler, ran } = scheduling(bench)
      await started(scheduler)
      ask(bench, "cellar", HOUR)
      ask(bench, "attic", delayMs)
      scheduler.wake()
      await eventLoopTurn()
      // Seconds pass, far less than the hour the cellar waits: only a waking set for the attic itself has come by then.
      for (let turn = 0; turn < 3; turn++) {
        bench.clock.advance(SECOND)
        await eventLoopTurn()
      }
      if (ran.join() !== "attic") late.push(`a job due ${delayMs} ms after it was asked for, of which ran: ${ran.join()}`)
    }

    expect(late).toEqual([])
  })

  test("waits for the end of a runner's hold on a job that was asked for again, with one timer and not one after another", async () => {
    const { bench, clock } = benchCountingTimers()
    ask(bench, "attic")
    const { scheduler, ran } = scheduling(bench, (key) => {
      // Another runner takes the cellar for five minutes, and it is asked for again meanwhile.
      if (key !== "attic") return
      ask(bench, "cellar")
      leaseJob(bench.db, openJob(bench.db, "tidy", "cellar")?.id ?? "", { until: at(5), at: at(0) })
      ask(bench, "cellar")
    })

    await started(scheduler)
    await goOn(bench, 5)
    const whileHeld = { ran: [...ran], timers: clock.pendingTimers, set: clock.timersSet }
    clock.advance(5 * MINUTE)
    await eventLoopTurn()

    // The turn after the attic's job, and then the one wait for the hold to end.
    expect(whileHeld).toEqual({ ran: ["attic"], timers: 1, set: 2 })
    expect(ran).toEqual(["attic", "cellar"])
  })

  test("sets its next waking by the job that falls due first, whichever was queued first", async () => {
    const bench = openBench()
    ask(bench, "cellar", HOUR)
    ask(bench, "attic", MINUTE)
    const { scheduler, ran } = scheduling(bench)

    await started(scheduler)
    bench.clock.advance(MINUTE)
    await eventLoopTurn()

    expect(ran).toEqual(["attic"])
  })

  test("does not see a job queued while it waits until it is woken, and then runs it at once", async () => {
    const bench = openBench()
    const { scheduler, ran } = scheduling(bench)
    await started(scheduler)

    ask(bench, "attic")
    await eventLoopTurn()
    const unseen = [...ran]
    scheduler.wake()
    await eventLoopTurn()

    expect(unseen).toEqual([])
    expect(ran).toEqual(["attic"])
  })

  test("woken for a job that is not due yet, runs it when its time arrives", async () => {
    const bench = openBench()
    ask(bench, "cellar", HOUR)
    const { scheduler, ran } = scheduling(bench)
    await started(scheduler)

    ask(bench, "attic", MINUTE)
    scheduler.wake()
    await eventLoopTurn()
    bench.clock.advance(MINUTE)
    await eventLoopTurn()

    expect(ran).toEqual(["attic"])
  })

  test("reads the queue again when it is woken while reading it, so a job queued in that moment is not left waiting", async () => {
    const bench = openBench()
    const { scheduler, ran } = scheduling(bench)
    await started(scheduler)

    // The wake makes the scheduler read the queue in the next microtask; the job arrives in the one after, with a wake of its own.
    scheduler.wake()
    queueMicrotask(() => {
      ask(bench, "attic")
      scheduler.wake()
    })
    await eventLoopTurn()

    expect(ran).toEqual(["attic"])
  })

  test("runs a job its handler queued, in a later turn", async () => {
    const bench = openBench()
    ask(bench, "attic")
    const { scheduler, ran } = scheduling(bench, (key) => {
      if (key === "attic") ask(bench, "cellar")
    })

    await started(scheduler)
    await goOn(bench, 1)

    expect(ran).toEqual(["attic", "cellar"])
  })

  test("tries a job that failed again when its retry time arrives, and goes on with the others meanwhile", async () => {
    const bench = openBench()
    ask(bench, "attic")
    ask(bench, "cellar")
    let failures = 0
    const { scheduler, ran } = scheduling(bench, (key) => {
      if (key === "attic" && failures++ === 0) throw new TypeError("could not tidy the okapi-word attic")
    })

    await started(scheduler)
    await goOn(bench, 1)
    const afterTheFailure = jobs(bench)
    bench.clock.advance(30 * SECOND)
    await eventLoopTurn()

    expect(afterTheFailure).toMatchObject([{ key: "attic", status: "pending", attempts: 1 }])
    expect(ran).toEqual(["attic", "cellar", "attic"])
    expect(jobs(bench)).toEqual([])
    bench.logger.assertNoContent(["okapi-word"])
  })

  test("leaves the jobs of kinds it has no handler for", async () => {
    const bench = openBench()
    enqueue(bench, { kind: "polish", key: "attic", payload: "attic" })
    enqueue(bench, { kind: "polish", key: "cellar", payload: "cellar", delayMs: MINUTE })
    const { scheduler, ran } = scheduling(bench)

    await started(scheduler)
    bench.clock.advance(MINUTE)
    await eventLoopTurn()

    expect(ran).toEqual([])
    expect(jobs(bench)).toMatchObject([
      { key: "attic", status: "pending" },
      { key: "cellar", status: "pending" }
    ])
  })
})

describe("the timers of a scheduler", () => {
  test("are one at a time: none while nothing waits, and one for the job that falls due first", async () => {
    const { bench, clock } = benchCountingTimers()
    const { scheduler } = scheduling(bench)

    await started(scheduler)
    const idle = clock.pendingTimers
    ask(bench, "attic", MINUTE)
    ask(bench, "cellar", HOUR)
    scheduler.wake()
    await eventLoopTurn()

    expect([idle, clock.pendingTimers]).toEqual([0, 1])
  })

  test("are cancelled when a wake or a stop cuts the wait short, so none is left behind to keep a process alive", async () => {
    const { bench, clock } = benchCountingTimers()
    ask(bench, "attic", MINUTE)
    const { scheduler } = scheduling(bench)
    await started(scheduler)

    scheduler.wake()
    await eventLoopTurn()
    const afterWake = clock.pendingTimers
    await scheduler.stop()

    expect([afterWake, clock.pendingTimers]).toEqual([1, 0])
  })

  test("are not set for a job of a kind the scheduler has no handler for", async () => {
    const { bench, clock } = benchCountingTimers()
    enqueue(bench, { kind: "polish", key: "attic", payload: "attic", delayMs: MINUTE })
    const { scheduler } = scheduling(bench)

    await started(scheduler)

    expect(clock.pendingTimers).toBe(0)
  })
})

describe("a scheduler that is told of meetings", () => {
  test("in a meeting it rests 200 ms after a job, and a wake at 100 ms does not end the rest", async () => {
    const bench = openBench()
    for (const key of ["attic", "cellar", "shed"]) ask(bench, key)
    const { scheduler, ran } = scheduling(bench, undefined, { inMeeting: () => true })

    await started(scheduler)
    const ranBy = [ran.length]
    bench.clock.advance(100)
    scheduler.wake()
    await eventLoopTurn()
    ranBy.push(ran.length)
    bench.clock.advance(99)
    await eventLoopTurn()
    ranBy.push(ran.length)
    bench.clock.advance(1)
    await eventLoopTurn()

    expect(MEETING_REST_MS).toBe(200)
    // At the start, at 100 ms with its wake, at 199 ms and at 200 ms.
    expect([...ranBy, ran.length]).toEqual([1, 1, 1, 2])
  })

  test("rests as long after a job that left the queue empty: one queued 100 ms on, with a wake, is taken at 200 ms", async () => {
    const bench = openBench()
    ask(bench, "attic")
    const { scheduler, ran } = scheduling(bench, undefined, { inMeeting: () => true })

    await started(scheduler)
    const ranBy = [[...ran]]
    bench.clock.advance(100)
    ask(bench, "cellar")
    scheduler.wake()
    await eventLoopTurn()
    ranBy.push([...ran])
    bench.clock.advance(99)
    await eventLoopTurn()
    ranBy.push([...ran])
    bench.clock.advance(1)
    await eventLoopTurn()

    // At the start, at 100 ms with the second job and its wake, at 199 ms and at 200 ms.
    expect([...ranBy, ran]).toEqual([["attic"], ["attic"], ["attic"], ["attic", "cellar"]])
  })

  test("a stop ends the rest of a meeting at once", async () => {
    const { bench, clock } = benchCountingTimers()
    ask(bench, "attic")
    ask(bench, "cellar")
    const { scheduler, ran } = scheduling(bench, undefined, { inMeeting: () => true })
    await started(scheduler)
    const resting = clock.pendingTimers

    await scheduler.stop()
    clock.advance(MEETING_REST_MS)
    await eventLoopTurn()

    // The rest's one timer went with it, and the job that waited behind the rest stays for the next start.
    expect([resting, clock.pendingTimers]).toEqual([1, 0])
    expect(ran).toEqual(["attic"])
    expect(jobs(bench)).toMatchObject([{ key: "cellar", status: "pending" }])
  })

  test("rests after a job that failed as well", async () => {
    const bench = openBench()
    ask(bench, "attic")
    ask(bench, "cellar")
    const { scheduler, ran } = scheduling(
      bench,
      (key) => {
        if (key === "attic") throw new TypeError("could not tidy the attic")
      },
      { inMeeting: () => true }
    )

    await started(scheduler)
    bench.clock.advance(MEETING_REST_MS - 1)
    await eventLoopTurn()
    const nearly = [...ran]
    bench.clock.advance(1)
    await eventLoopTurn()

    expect(nearly).toEqual(["attic"])
    expect(ran).toEqual(["attic", "cellar"])
    expect(jobs(bench)).toMatchObject([{ key: "attic", status: "pending", attempts: 1 }])
  })

  test("asks whether a meeting is live after each job: one that began after the first job delays the third", async () => {
    const bench = openBench()
    for (const key of ["attic", "cellar", "shed"]) ask(bench, key)
    let live = false
    let asked = 0
    const inMeeting = (): boolean => {
      asked += 1
      return live
    }
    // The meeting begins while the second job runs: asked before that job, the scheduler would not know of it.
    const { scheduler, ran } = scheduling(
      bench,
      (key) => {
        if (key === "cellar") live = true
      },
      { inMeeting }
    )

    await started(scheduler)
    await goOn(bench, 1)
    const ranBy = [ran.length]
    bench.clock.advance(MEETING_REST_MS - 1)
    await eventLoopTurn()
    ranBy.push(ran.length)
    bench.clock.advance(1)
    await eventLoopTurn()
    ranBy.push(ran.length)
    bench.clock.advance(MEETING_REST_MS)
    await eventLoopTurn()

    // The second job followed the first at once; the third came 200 ms after the second, and not a millisecond before.
    expect(ranBy).toEqual([2, 2, 3])
    // Once for each job that ran, and not for the look that found the queue empty.
    expect(asked).toBe(3)
  })

  test("out of a meeting the next job follows as before, and a wake still cuts the wait", async () => {
    const bench = openBench()
    for (const key of ["attic", "cellar", "shed"]) ask(bench, key)
    const { scheduler, ran } = scheduling(bench, undefined, { inMeeting: () => false })

    await started(scheduler)
    scheduler.wake()
    await eventLoopTurn()
    const woken = ran.length
    await goOn(bench, 1)

    // The wait after a job is a turn of the clock with no time in it: a wake ends it, and so does the clock without moving on.
    expect([woken, ran.length]).toEqual([2, 3])
  })

  test("keeps only the rest after a job whole: a scheduler that waits for work in a meeting looks at once when it is woken", async () => {
    const bench = openBench()
    const { scheduler, ran } = scheduling(bench, undefined, { inMeeting: () => true })
    await started(scheduler)

    ask(bench, "attic")
    scheduler.wake()
    await eventLoopTurn()
    const first = [...ran]
    // The rest after the attic's job runs out with nothing queued, and the scheduler waits for work as it did at the start.
    bench.clock.advance(MEETING_REST_MS)
    await eventLoopTurn()
    ask(bench, "cellar")
    scheduler.wake()
    await eventLoopTurn()

    expect(first).toEqual(["attic"])
    expect(ran).toEqual(["attic", "cellar"])
  })

  test("a rest that began in a meeting runs its 200 ms though the meeting ends meanwhile, and none follows the next job", async () => {
    const bench = openBench()
    for (const key of ["attic", "cellar", "shed"]) ask(bench, key)
    let live = true
    const { scheduler, ran } = scheduling(bench, undefined, { inMeeting: () => live })

    await started(scheduler)
    live = false
    bench.clock.advance(MEETING_REST_MS - 1)
    scheduler.wake()
    await eventLoopTurn()
    const ranBy = [ran.length]
    bench.clock.advance(1)
    await eventLoopTurn()
    ranBy.push(ran.length)
    await goOn(bench, 1)

    expect([...ranBy, ran.length]).toEqual([1, 2, 3])
  })
})

describe("a scheduler that is told which kinds go first", () => {
  /** A bench whose queue holds two jobs to tidy, asked for a second apart, and a second later still one to mend. */
  function benchWithAnOlderKind(): Bench {
    const bench = openBench()
    ask(bench, "attic")
    bench.clock.advance(SECOND)
    ask(bench, "cellar")
    bench.clock.advance(SECOND)
    ask(bench, "roof", 0, "mend")
    return bench
  }

  test("takes a due job of the kinds that go first before an older job of another kind", async () => {
    const bench = benchWithAnOlderKind()
    const { scheduler, ran } = scheduling(bench, undefined, { first: ["mend"] })

    await started(scheduler)
    const atTheStart = [...ran]
    await goOn(bench, 2)

    // One job a turn, as ever: the turn that took the roof took no other job behind it.
    expect(atTheStart).toEqual(["roof"])
    expect(ran).toEqual(["roof", "attic", "cellar"])
    expect(jobs(bench)).toEqual([])
  })

  test("a job of a first kind that asks for itself again is taken again before any other, until it asks no more", async () => {
    const bench = benchWithAnOlderKind()
    let steps = 0
    const { scheduler, ran } = scheduling(
      bench,
      (key) => {
        if (key === "roof" && ++steps < 3) ask(bench, "roof", 0, "mend")
      },
      { first: ["mend"] }
    )

    await started(scheduler)
    await goOn(bench, 4)

    expect(ran).toEqual(["roof", "roof", "roof", "attic", "cellar"])
    expect(jobs(bench)).toEqual([])
  })

  // Only a look by kind names the index of open jobs: on a queue without that index it would fail.
  test("with no kind named first, the oldest goes first, in one reading of the queue", async () => {
    const bench = benchWithAnOlderKind()
    bench.db.exec("DROP INDEX job_one_open_per_key")
    const { scheduler, ran } = scheduling(bench)

    await started(scheduler)
    await goOn(bench, 3)

    expect(ran).toEqual(["attic", "cellar", "roof"])
    expect(bench.logger.records).toEqual([])
  })

  // The same queue, without the index a look by kind names: that look is refused, and nothing is read by time in its place.
  test("looks for the kinds that go first by their kind, and not among every due job in the order of its time", async () => {
    const bench = benchWithAnOlderKind()
    bench.db.exec("DROP INDEX job_one_open_per_key")
    const { scheduler, ran } = scheduling(bench, undefined, { first: ["mend"] })

    await started(scheduler)
    await goOn(bench, 3)

    expect(ran).toEqual([])
    expect(bench.logger.records).toEqual([
      { level: "error", scope: "jobs", event: "scheduler_failed", fields: { error: "Error", code: "ERR_SQLITE_ERROR" } }
    ])
  })

  test("takes a job of another kind while none of the first kinds is due, and one of those as soon as its time has come", async () => {
    const bench = openBench()
    ask(bench, "attic")
    ask(bench, "cellar")
    ask(bench, "roof", 10 * SECOND, "mend")
    const { scheduler, ran } = scheduling(bench, undefined, { first: ["mend"] })

    await started(scheduler)
    const atTheStart = [...ran]
    bench.clock.advance(10 * SECOND)
    await eventLoopTurn()
    const whenItsTimeCame = [...ran]
    await goOn(bench, 1)

    expect(atTheStart).toEqual(["attic"])
    expect(whenItsTimeCame).toEqual(["attic", "roof"])
    expect(ran).toEqual(["attic", "roof", "cellar"])
  })

  test("a kind named first that the scheduler has no handler for changes nothing: its jobs are left, and the others run", async () => {
    const bench = openBench()
    ask(bench, "gate", 0, "polish")
    ask(bench, "attic")
    const { scheduler, ran } = scheduling(bench, undefined, { first: ["polish"] })

    await started(scheduler)
    await goOn(bench, 2)

    expect(ran).toEqual(["attic"])
    expect(jobs(bench)).toMatchObject([{ key: "gate", status: "pending", attempts: 0 }])
  })

  test("in a meeting it rests after a job of a first kind as after any other", async () => {
    const bench = openBench()
    ask(bench, "attic")
    ask(bench, "roof", 0, "mend")
    const { scheduler, ran } = scheduling(bench, undefined, { first: ["mend"], inMeeting: () => true })

    await started(scheduler)
    bench.clock.advance(MEETING_REST_MS - 1)
    await eventLoopTurn()
    const nearly = [...ran]
    bench.clock.advance(1)
    await eventLoopTurn()

    expect(nearly).toEqual(["roof"])
    expect(ran).toEqual(["roof", "attic"])
  })

  test("a stop that comes between its two looks ends the turn: the job the second look would find is not taken", async () => {
    const bench = openBench()
    const { scheduler, ran } = scheduling(bench, undefined, { first: ["mend"] })
    await started(scheduler)
    ask(bench, "attic")

    // The wake has the scheduler look for the kinds that go first in the next microtask; the stop arrives in the one after.
    scheduler.wake()
    queueMicrotask(() => void scheduler.stop())
    await eventLoopTurn()

    expect(ran).toEqual([])
    expect(jobs(bench)).toMatchObject([{ key: "attic", status: "pending" }])
  })
})

describe("a scheduler that is told which kinds to leave untaken", () => {
  test("leaves a held kind's due job pending while it runs another kind's, and takes it when the hold ends and not a moment before", async () => {
    const bench = openBench()
    ask(bench, "roof", 0, "mend")
    ask(bench, "attic")
    const { scheduler, ran } = scheduling(bench, undefined, { held: mendHeldUntil(bench, bench.clock.now() + DAY) })

    await started(scheduler)
    await goOn(bench, 2)
    const whileHeld = { ran: [...ran], jobs: jobs(bench) }
    bench.clock.advance(DAY - 1)
    await eventLoopTurn()
    const nearly = [...ran]
    bench.clock.advance(1)
    await eventLoopTurn()

    // The held job is left as it was: pending, never tried, and held by no runner.
    expect(whileHeld).toEqual({ ran: ["attic"], jobs: [{ key: "roof", status: "pending", attempts: 0, lockedUntil: null }] })
    expect(nearly).toEqual(["attic"])
    expect(ran).toEqual(["attic", "roof"])
    expect(jobs(bench)).toEqual([])
  })

  test("sets no timer while a held job waits on a hold with no end, and takes it once a wake finds the hold gone", async () => {
    const { bench, clock } = benchCountingTimers()
    ask(bench, "roof", 0, "mend")
    let hold: Held = { kinds: ["mend"], until: null }
    const { scheduler, ran } = scheduling(bench, undefined, { held: () => hold })

    await started(scheduler)
    await goOn(bench, 3)
    const whileHeld = { ran: [...ran], set: clock.timersSet, pending: clock.pendingTimers }
    hold = NOTHING_HELD
    scheduler.wake()
    await eventLoopTurn()

    // Read as due now, the held job would have the scheduler rest for no time at every turn of the clock.
    expect(whileHeld).toEqual({ ran: [], set: 0, pending: 0 })
    expect(ran).toEqual(["roof"])
  })

  test("looks at a held job at its own time when that comes after the hold's end, with one timer", async () => {
    const { bench, clock } = benchCountingTimers()
    ask(bench, "roof", HOUR, "mend")
    const { scheduler, ran } = scheduling(bench, undefined, { held: mendHeldUntil(bench, clock.now() + MINUTE) })

    await started(scheduler)
    clock.advance(HOUR - 1)
    await eventLoopTurn()
    const nearly = { ran: [...ran], set: clock.timersSet, pending: clock.pendingTimers }
    clock.advance(1)
    await eventLoopTurn()

    expect(nearly).toEqual({ ran: [], set: 1, pending: 1 })
    expect(ran).toEqual(["roof"])
  })

  test("sets no timer for a hold's end when no job of a held kind waits", async () => {
    const { bench, clock } = benchCountingTimers()
    const { scheduler } = scheduling(bench, undefined, { held: mendHeldUntil(bench, clock.now() + MINUTE) })

    await started(scheduler)
    await goOn(bench, 2)

    expect([clock.timersSet, clock.pendingTimers]).toEqual([0, 0])
  })

  test("does not take a held kind that goes first, and takes the other kinds' jobs meanwhile", async () => {
    const bench = openBench()
    ask(bench, "roof", 0, "mend")
    ask(bench, "attic")
    const { scheduler, ran } = scheduling(bench, undefined, { first: ["mend"], held: () => ({ kinds: ["mend"], until: null }) })

    await started(scheduler)
    await goOn(bench, 2)

    expect(ran).toEqual(["attic"])
    expect(jobs(bench)).toEqual([{ key: "roof", status: "pending", attempts: 0, lockedUntil: null }])
  })

  test("lets a job that began before the hold finish, and holds the next of its kind", async () => {
    const bench = openBench()
    ask(bench, "roof", 0, "mend")
    bench.clock.advance(SECOND)
    ask(bench, "porch", 0, "mend")
    let hold = NOTHING_HELD
    const inFlight = gate()
    const { scheduler, ran } = scheduling(bench, (key) => (key === "roof" ? inFlight.opened : undefined), { held: () => hold })
    await started(scheduler)

    hold = { kinds: ["mend"], until: null }
    inFlight.open()
    await eventLoopTurn()
    await goOn(bench, 3)

    expect(ran).toEqual(["roof"])
    expect(jobs(bench)).toEqual([{ key: "porch", status: "pending", attempts: 0, lockedUntil: null }])
  })

  test("asks before each job: a hold that ends while another kind's job runs lets the held job be taken next", async () => {
    const bench = openBench()
    // The held job is the older one: with nothing held it would be taken first.
    ask(bench, "roof", 0, "mend")
    bench.clock.advance(SECOND)
    ask(bench, "attic")
    let hold: Held = { kinds: ["mend"], until: null }
    const { scheduler, ran } = scheduling(
      bench,
      (key) => {
        if (key === "attic") hold = NOTHING_HELD
      },
      { held: () => hold }
    )

    await started(scheduler)
    await goOn(bench, 1)

    expect(ran).toEqual(["attic", "roof"])
  })

  test("logs a hold once as it begins, with the kinds it takes and the hold's end, once as it ends, and nothing at the passes between", async () => {
    const bench = openBench()
    ask(bench, "roof", 0, "mend")
    for (const key of ["attic", "cellar", "shed"]) ask(bench, key)
    const end = bench.clock.now() + DAY
    // A kind the scheduler has no handler for is one it never takes, held or not.
    const held = (): Held => (bench.clock.now() < end ? { kinds: ["polish", "mend"], until: end } : NOTHING_HELD)
    const { scheduler, ran } = scheduling(bench, undefined, { held })

    await started(scheduler)
    await goOn(bench, 3)
    bench.clock.advance(DAY)
    await eventLoopTurn()
    await goOn(bench, 2)

    expect(ran).toEqual(["attic", "cellar", "shed", "roof"])
    expect(bench.logger.records).toEqual([
      { level: "info", scope: "jobs", event: "held", fields: { kinds: "mend", until: at(24 * 60) } },
      { level: "info", scope: "jobs", event: "hold_ended", fields: { kinds: "mend" } }
    ])
  })

  test("logs a hold again when the kinds it holds change, in the order of its handlers, and not when only its end or their order moves", async () => {
    const bench = openBench()
    let hold: Held = { kinds: ["mend"], until: bench.clock.now() + HOUR }
    const { scheduler } = scheduling(bench, undefined, { held: () => hold })
    await started(scheduler)

    for (const next of [
      { kinds: ["mend"], until: bench.clock.now() + 2 * HOUR },
      { kinds: ["mend", "tidy"], until: null },
      { kinds: ["tidy", "mend"], until: null },
      NOTHING_HELD
    ]) {
      hold = next
      scheduler.wake()
      await eventLoopTurn()
    }

    expect(bench.logger.records).toEqual([
      { level: "info", scope: "jobs", event: "held", fields: { kinds: "mend", until: at(60) } },
      { level: "info", scope: "jobs", event: "held", fields: { kinds: "tidy,mend", until: null } },
      { level: "info", scope: "jobs", event: "hold_ended", fields: { kinds: "tidy,mend" } }
    ])
  })

  test("aims each look at the end the hold gives at that look: one that moves on is looked at again at its new end, and not before", async () => {
    const { bench, clock } = benchCountingTimers()
    const firstEnd = clock.now() + DAY
    const secondEnd = firstEnd + HOUR
    ask(bench, "roof", 0, "mend")
    // As the cap's hold does when a later call keeps the cap reached: at its first end the hold goes on, to an end an hour later.
    const held = (): Held => {
      if (clock.now() < firstEnd) return { kinds: ["mend"], until: firstEnd }
      return clock.now() < secondEnd ? { kinds: ["mend"], until: secondEnd } : NOTHING_HELD
    }
    const { scheduler, ran } = scheduling(bench, undefined, { held })

    await started(scheduler)
    clock.advance(DAY)
    await eventLoopTurn()
    await goOn(bench, 5)
    const atTheFirstEnd = [...ran]
    clock.advance(HOUR - 1)
    await eventLoopTurn()
    const nearly = { ran: [...ran], set: clock.timersSet }
    clock.advance(1)
    await eventLoopTurn()

    // One timer for each end: an end kept from the hold's beginning would lie in the past and be looked at again at every turn.
    expect(atTheFirstEnd).toEqual([])
    expect(nearly).toEqual({ ran: [], set: 2 })
    expect(ran).toEqual(["roof"])
  })
})

describe("a scheduler that starts on a queue a dead process left", () => {
  test("lets go of the jobs that process was holding and runs them at once, however long their leases had to run", async () => {
    const bench = openBench()
    ask(bench, "attic")
    ask(bench, "cellar")
    for (const key of ["attic", "cellar"]) leaseJob(bench.db, openJob(bench.db, "tidy", key)?.id ?? "", { until: at(5), at: at(0) })
    // Asked for again while it was held: pending, yet still under its dead runner's lease.
    ask(bench, "cellar")
    const held = jobs(bench)
    const { scheduler, ran } = scheduling(bench)

    await started(scheduler)
    await goOn(bench, 1)

    expect(held).toEqual([
      { key: "attic", status: "running", attempts: 0, lockedUntil: at(5) },
      { key: "cellar", status: "pending", attempts: 0, lockedUntil: at(5) }
    ])
    expect(ran).toEqual(["attic", "cellar"])
    expect(jobs(bench)).toEqual([])
    expect(bench.logger.records).toEqual([{ level: "info", scope: "jobs", event: "released", fields: { jobs: 2 } }])
  })

  test("logs nothing about leases when none was held", async () => {
    const bench = openBench()
    ask(bench, "attic")
    const { scheduler } = scheduling(bench)

    await started(scheduler)

    expect(bench.logger.records).toEqual([])
  })
})

describe("stop", () => {
  test("resolves at once while the scheduler waits for a job's time, and that job stays queued for the next start", async () => {
    const bench = openBench()
    ask(bench, "attic", MINUTE)
    const { scheduler, ran } = scheduling(bench)
    await started(scheduler)

    await scheduler.stop()
    bench.clock.advance(HOUR)
    scheduler.wake()
    await eventLoopTurn()

    expect(ran).toEqual([])
    expect(jobs(bench)).toMatchObject([{ key: "attic", status: "pending" }])
  })

  test("resolves while the scheduler is giving the event loop its turn, without the clock having to move", async () => {
    const bench = openBench()
    for (const key of ["attic", "cellar", "shed"]) ask(bench, key)
    const { scheduler, ran } = scheduling(bench)
    await started(scheduler)

    await scheduler.stop()
    await goOn(bench, 3)

    expect(ran).toEqual(["attic"])
    expect(jobs(bench)).toMatchObject([{ key: "cellar" }, { key: "shed" }])
  })

  test("waits for the job in flight to finish, and takes no other after it", async () => {
    const bench = openBench()
    ask(bench, "attic")
    ask(bench, "cellar")
    const held = gate()
    const { scheduler, ran } = scheduling(bench, (key) => (key === "attic" ? held.opened : undefined))
    await started(scheduler)
    const settled: string[] = []

    const stopping = scheduler.stop().then(() => settled.push("stopped"))
    await eventLoopTurn()
    const whileInFlight = { settled: [...settled], jobs: jobs(bench).map((job) => [job.key, job.status]) }
    held.open()
    await stopping

    expect(whileInFlight).toEqual({
      settled: [],
      jobs: [
        ["attic", "running"],
        ["cellar", "pending"]
      ]
    })
    expect(ran).toEqual(["attic"])
    expect(jobs(bench)).toMatchObject([{ key: "cellar", status: "pending" }])
  })

  test("calls off the job in flight by the signal that job was handed, and resolves once it has ended", async () => {
    const bench = openBench()
    ask(bench, "attic")
    ask(bench, "cellar")
    const handed: (AbortSignal | undefined)[] = []
    const handlers: JobHandlers = {
      // A job that waits on something that never comes, as on a provider that does not answer.
      tidy: async (_payload, signal) => {
        handed.push(signal)
        if (signal !== undefined) await aborted(signal)
      }
    }
    const scheduler = createScheduler({ ...bench, handlers })
    onTestFinished(() => scheduler.stop())
    await started(scheduler)
    const whileInFlight = handed.map((signal) => signal?.aborted)

    await scheduler.stop()

    expect(whileInFlight).toEqual([false])
    expect(handed.map((signal) => signal?.aborted)).toEqual([true])
    expect(jobs(bench)).toMatchObject([{ key: "cellar", status: "pending" }])
  })

  test("resolves for a scheduler that was never started, and can be called again", async () => {
    const { scheduler } = scheduling(openBench())

    await expect(scheduler.stop()).resolves.toBeUndefined()
    await expect(scheduler.stop()).resolves.toBeUndefined()
  })
})

describe("a queue that cannot be read or written", () => {
  const FAILED = { level: "error", scope: "jobs", event: "scheduler_failed", fields: { error: "Error", code: "ERR_SQLITE_ERROR" } }

  /** A bench with one due job, whose queue nothing can read until `mend` is called. */
  function benchWithNoQueue(): { bench: Bench; mend(): void } {
    const bench = openBench()
    ask(bench, "attic")
    bench.db.exec("ALTER TABLE job RENAME TO job_okapi")
    return { bench, mend: () => bench.db.exec("ALTER TABLE job_okapi RENAME TO job") }
  }

  test("is logged by the error's name and read again a minute later, and not a millisecond before: the background work goes on", async () => {
    const { bench, mend } = benchWithNoQueue()
    const { scheduler, ran } = scheduling(bench)

    await started(scheduler)
    mend()
    bench.clock.advance(FAILED_RUN_REST_MS - 1)
    await eventLoopTurn()
    const before = [...ran]
    bench.clock.advance(1)
    await eventLoopTurn()

    expect(FAILED_RUN_REST_MS).toBe(60_000)
    expect(bench.logger.records).toEqual([FAILED])
    expect(before).toEqual([])
    expect(ran).toEqual(["attic"])
    expect(jobs(bench)).toEqual([])
  })

  test("is tried and logged once a minute for as long as that lasts, however often the scheduler is woken meanwhile", async () => {
    const { bench } = benchWithNoQueue()
    const { scheduler } = scheduling(bench)

    await started(scheduler)
    for (let woken = 0; woken < 3; woken++) {
      scheduler.wake()
      await eventLoopTurn()
    }
    const inTheFirstMinute = bench.logger.records.length
    bench.clock.advance(FAILED_RUN_REST_MS)
    await eventLoopTurn()

    expect(inTheFirstMinute).toBe(1)
    expect(bench.logger.records).toEqual([FAILED, FAILED])
  })

  test("has a job whose end could not be stored run again, though its lease has not run out", async () => {
    const bench = openBench()
    ask(bench, "attic")
    bench.db.exec("CREATE TRIGGER job_stays BEFORE DELETE ON job BEGIN SELECT RAISE(ABORT, 'the disk is full'); END")
    const { scheduler, ran } = scheduling(bench)

    await started(scheduler)
    const whileItCannotEnd = jobs(bench)
    bench.db.exec("DROP TRIGGER job_stays")
    bench.clock.advance(FAILED_RUN_REST_MS)
    await eventLoopTurn()

    expect(whileItCannotEnd).toMatchObject([{ key: "attic", status: "running", lockedUntil: expect.any(String) as string }])
    expect(ran).toEqual(["attic", "attic"])
    expect(jobs(bench)).toEqual([])
  })

  test("still lets the scheduler stop, at once and for good", async () => {
    const { bench, mend } = benchWithNoQueue()
    const { scheduler, ran } = scheduling(bench)
    await started(scheduler)

    await expect(scheduler.stop()).resolves.toBeUndefined()
    mend()
    bench.clock.advance(FAILED_RUN_REST_MS)
    await eventLoopTurn()

    expect(ran).toEqual([])
    expect(bench.logger.records).toEqual([FAILED])
  })

  test("holds up no stop that came while the job was running whose end could not be stored", async () => {
    const bench = openBench()
    ask(bench, "attic")
    bench.db.exec("CREATE TRIGGER job_stays BEFORE DELETE ON job BEGIN SELECT RAISE(ABORT, 'the disk is full'); END")
    const { opened, open } = gate()
    const { scheduler } = scheduling(bench, () => opened)
    await started(scheduler)

    const stopping = scheduler.stop()
    open()

    await expect(stopping).resolves.toBeUndefined()
    expect(bench.logger.records).toEqual([FAILED])
  })
})
