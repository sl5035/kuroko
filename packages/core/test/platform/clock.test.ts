import { describe, expect, test } from "vitest"
import { sleepUsing, systemClock, type Cancel } from "../../src/platform/clock"

/** A timer the test runs by hand, which records what was asked of it. */
function manualTimer() {
  const delays: number[] = []
  let cancelled = 0
  let pending: (() => void) | undefined
  return {
    delays,
    cancelCount: () => cancelled,
    fire: () => pending?.(),
    setTimer(fn: () => void, ms: number): Cancel {
      pending = fn
      delays.push(ms)
      return () => {
        cancelled += 1
      }
    }
  }
}

/** Timer functions the test fires by hand, in place of the system's, which record what the clock asked of them. */
function manualTimers() {
  const armed = new Map<number, { fn: () => void; ms: number }>()
  const cleared: unknown[] = []
  let nextHandle = 1
  return {
    armed,
    cleared,
    fire(handle: number): void {
      armed.get(handle)?.fn()
    },
    functions: {
      setTimeout(fn: () => void, ms: number): number {
        const handle = nextHandle++
        armed.set(handle, { fn, ms })
        return handle
      },
      clearTimeout(handle: unknown): void {
        cleared.push(handle)
      }
    }
  }
}

function activeTimers(): number {
  return process.getActiveResourcesInfo().filter((resource) => resource === "Timeout").length
}

// Nothing here waits for time to pass: the clock's own logic runs on timers the test fires by hand.
describe("systemClock", () => {
  test("now is the wall clock in epoch milliseconds", () => {
    const now = systemClock().now()

    expect(Number.isInteger(now)).toBe(true)
    expect(now).toBeGreaterThan(Date.UTC(2025, 0, 1))
  })

  test("monotonic returns a number that does not go backwards", () => {
    const clock = systemClock()
    const first = clock.monotonic()
    const second = clock.monotonic()

    expect(Number.isFinite(first)).toBe(true)
    expect(second).toBeGreaterThanOrEqual(first)
  })

  test("setTimeout arms one timer with the delay it was given, which runs the function when it fires", () => {
    const timers = manualTimers()
    let runs = 0
    systemClock(timers.functions).setTimeout(() => {
      runs += 1
    }, 250)
    const before = runs
    timers.fire(1)

    expect([...timers.armed.values()].map((timer) => timer.ms)).toEqual([250])
    expect([before, runs]).toEqual([0, 1])
  })

  test("the cancel it returns clears the timer it armed, and no other", () => {
    const timers = manualTimers()
    const clock = systemClock(timers.functions)
    clock.setTimeout(() => {}, 100)
    const cancelSecond = clock.setTimeout(() => {}, 200)
    cancelSecond()

    expect(timers.cleared).toEqual([2])
  })

  test("a delay longer than a system timer can hold is waited out in stretches, and the function runs once all of it has passed", () => {
    const timers = manualTimers()
    const thirtyDays = 30 * 24 * 3_600_000
    let runs = 0
    systemClock(timers.functions).setTimeout(() => {
      runs += 1
    }, thirtyDays)
    timers.fire(1)
    const afterTheFirstStretch = runs
    timers.fire(2)

    // A system timer asked for more than 2^31 - 1 milliseconds fires after one millisecond instead.
    expect([...timers.armed.values()].map((timer) => timer.ms)).toEqual([2 ** 31 - 1, thirtyDays - (2 ** 31 - 1)])
    expect([afterTheFirstStretch, runs]).toEqual([0, 1])
  })

  test("the longest delay a system timer can hold is still one timer", () => {
    const timers = manualTimers()
    systemClock(timers.functions).setTimeout(() => {}, 2 ** 31 - 1)

    expect([...timers.armed.values()].map((timer) => timer.ms)).toEqual([2 ** 31 - 1])
  })

  test("cancelling a delay that is waited out in stretches clears the stretch under way, and the function never runs", () => {
    const timers = manualTimers()
    let runs = 0
    const cancel = systemClock(timers.functions).setTimeout(() => {
      runs += 1
    }, 2 ** 32)
    timers.fire(1)
    cancel()

    expect(timers.cleared).toEqual([2])
    expect(runs).toBe(0)
  })

  test("turn resolves once the event loop has had its turn: what was set to run in it has run by then", async () => {
    const order: string[] = []
    const turned = systemClock()
      .turn()
      .then(() => order.push("the turn"))
    setImmediate(() => order.push("set after the turn was asked for"))
    order.push("the same moment")

    await turned
    await systemClock().turn()

    expect(order).toEqual(["the same moment", "the turn", "set after the turn was asked for"])
  })

  test("runs on the system's timers unless given others: a timer is pending once set, and gone once cancelled", () => {
    const before = activeTimers()
    const cancel = systemClock().setTimeout(() => {}, 3_600_000)
    const whileSet = activeTimers()
    cancel()
    cancel()

    expect([whileSet - before, activeTimers() - before]).toEqual([1, 0])
  })

  test("sleep resolves when its timer fires, having asked for the given delay", async () => {
    const timers = manualTimers()
    const sleeping = systemClock(timers.functions).sleep(40)
    timers.fire(1)

    await expect(sleeping).resolves.toBeUndefined()
    expect(timers.armed.get(1)?.ms).toBe(40)
  })

  test("sleep rejects with the signal's reason when the signal has already aborted", async () => {
    const reason = new Error("stopped before it began")

    await expect(systemClock().sleep(3_600_000, AbortSignal.abort(reason))).rejects.toBe(reason)
  })

  test("sleep rejects with the signal's reason when the signal aborts during the sleep, and clears its timer", async () => {
    const timers = manualTimers()
    const controller = new AbortController()
    const reason = new Error("stopped part-way")
    const sleeping = systemClock(timers.functions).sleep(3_600_000, controller.signal)
    controller.abort(reason)

    await expect(sleeping).rejects.toBe(reason)
    expect(timers.cleared).toEqual([1])
  })
})

describe("sleepUsing", () => {
  test("resolves when the timer runs, having asked for the given delay", async () => {
    const timer = manualTimer()
    const sleeping = sleepUsing(timer.setTimer, 250)
    timer.fire()

    await expect(sleeping).resolves.toBeUndefined()
    expect(timer.delays).toEqual([250])
  })

  test("an abort cancels the timer and rejects with the reason", async () => {
    const timer = manualTimer()
    const controller = new AbortController()
    const reason = new Error("no longer needed")
    const sleeping = sleepUsing(timer.setTimer, 250, controller.signal)
    controller.abort(reason)

    await expect(sleeping).rejects.toBe(reason)
    expect(timer.cancelCount()).toBe(1)
  })

  test("a signal that has already aborted sets no timer", async () => {
    const timer = manualTimer()
    const reason = new Error("too late")

    await expect(sleepUsing(timer.setTimer, 250, AbortSignal.abort(reason))).rejects.toBe(reason)
    expect(timer.delays).toEqual([])
  })

  test("an abort after the sleep finished changes nothing", async () => {
    const timer = manualTimer()
    const controller = new AbortController()
    const sleeping = sleepUsing(timer.setTimer, 250, controller.signal)
    timer.fire()
    controller.abort(new Error("after the fact"))

    await expect(sleeping).resolves.toBeUndefined()
    expect(timer.cancelCount()).toBe(0)
  })
})
