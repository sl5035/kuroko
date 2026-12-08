import { describe, expect, test } from "vitest"
import { calendarZone, dayBounds, localDay, sleepUsing, systemClock, type Cancel } from "../../src/platform/clock"
import { runProcess } from "./support"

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

  test("timeZone is the zone the system's calendar is read in, as Intl resolves it", () => {
    expect(systemClock().timeZone()).toBe(Intl.DateTimeFormat().resolvedOptions().timeZone)
  })

  // A test runs in its machine's zone, often UTC, where a clock that always said UTC would pass: a process started for it can be put
  // in any zone.
  test.each([
    ["Pacific/Kiritimati", "Pacific/Kiritimati"],
    // Intl resolves no zone from a name it does not know, and then reads every time in UTC.
    ["Nowhere/Land", "UTC"]
  ])("timeZone, in a process whose environment names %s, is %s", { timeout: 60_000 }, async (named, zone) => {
    expect(await runProcess("test/platform/say-time-zone.ts", [], named)).toEqual({ status: 0, stdout: `${zone}\n`, stderr: "" })
  })
})

describe("calendarZone", () => {
  test("is the zone the environment resolves, or UTC where it names none, as Intl then reads every time", () => {
    expect(calendarZone("Asia/Tokyo")).toBe("Asia/Tokyo")
    expect(calendarZone(undefined)).toBe("UTC")
  })
})

/** When a day begins and ends in a zone, each as an ISO time. */
function boundsOf(day: string, zone: string): [from: string, to: string] {
  const { from, to } = dayBounds(day, zone)
  return [new Date(from).toISOString(), new Date(to).toISOString()]
}

describe("dayBounds", () => {
  test.each<[zone: string, day: string, from: string, to: string, dayBefore: string]>([
    ["UTC", "2026-10-10", "2026-10-10T00:00:00.000Z", "2026-10-11T00:00:00.000Z", "2026-10-09"],
    ["America/New_York", "2026-10-05", "2026-10-05T04:00:00.000Z", "2026-10-06T04:00:00.000Z", "2026-10-04"],
    // The clocks go forward an hour, and back an hour: days of 23 and 25 hours.
    ["America/New_York", "2026-03-08", "2026-03-08T05:00:00.000Z", "2026-03-09T04:00:00.000Z", "2026-03-07"],
    ["America/New_York", "2026-11-01", "2026-11-01T04:00:00.000Z", "2026-11-02T05:00:00.000Z", "2026-10-31"],
    // The clocks go forward at midnight there, so the day begins at 01:00.
    ["America/Santiago", "2026-09-06", "2026-09-06T04:00:00.000Z", "2026-09-07T03:00:00.000Z", "2026-09-05"],
    // The clocks go back from midnight to 23:00 there, so the day before lasts 25 hours and the day begins at 04:00 UTC, not 03:00.
    ["America/Santiago", "2026-04-04", "2026-04-04T03:00:00.000Z", "2026-04-05T04:00:00.000Z", "2026-04-03"],
    ["America/Santiago", "2026-04-05", "2026-04-05T04:00:00.000Z", "2026-04-06T04:00:00.000Z", "2026-04-04"],
    // Half an hour forward: a day of 23.5 hours.
    ["Australia/Lord_Howe", "2026-10-04", "2026-10-03T13:30:00.000Z", "2026-10-04T13:00:00.000Z", "2026-10-03"],
    ["Pacific/Pago_Pago", "2026-11-30", "2026-11-30T11:00:00.000Z", "2026-12-01T11:00:00.000Z", "2026-11-29"],
    ["Pacific/Kiritimati", "2026-12-02", "2026-12-01T10:00:00.000Z", "2026-12-02T10:00:00.000Z", "2026-12-01"],
    // The days either side of the one Kiritimati skipped as it moved across the date line.
    ["Pacific/Kiritimati", "1994-12-30", "1994-12-30T10:00:00.000Z", "1994-12-31T10:00:00.000Z", "1994-12-29"],
    ["Pacific/Kiritimati", "1995-01-01", "1994-12-31T10:00:00.000Z", "1995-01-01T10:00:00.000Z", "1994-12-30"],
    ["UTC", "0050-01-01", "0050-01-01T00:00:00.000Z", "0050-01-02T00:00:00.000Z", "0049-12-31"],
    ["UTC", "9999-12-29", "9999-12-29T00:00:00.000Z", "9999-12-30T00:00:00.000Z", "9999-12-28"]
  ])(
    "in %s, %s runs from %s up to %s, which the zone's calendar reads as that day to the millisecond, and the one before as %s",
    (zone, day, from, to, dayBefore) => {
      const bounds = dayBounds(day, zone)

      expect(boundsOf(day, zone)).toEqual([from, to])
      expect([bounds.from - 1, bounds.from, bounds.to - 1].map((at) => localDay(at, zone))).toEqual([dayBefore, day, day])
    }
  )

  test.each([
    ["Pacific/Kiritimati", "1994-12-31", "1994-12-31T10:00:00.000Z"],
    ["Pacific/Apia", "2011-12-30", "2011-12-30T10:00:00.000Z"]
  ])("in %s, %s, a day the clocks jumped over as the zone moved across the date line, begins and ends at the jump", (zone, day, jump) => {
    expect(boundsOf(day, zone)).toEqual([jump, jump])
  })

  test("reads the first day of the year 1 from its first instant to its last", () => {
    const { from, to } = dayBounds("0001-01-01", "UTC")

    expect(boundsOf("0001-01-01", "UTC")).toEqual(["0001-01-01T00:00:00.000Z", "0001-01-02T00:00:00.000Z"])
    expect([localDay(from, "UTC"), localDay(to - 1, "UTC")]).toEqual(["0001-01-01", "0001-01-01"])
  })

  test.each(["UTC", "Asia/Tokyo"])(
    "in %s, refuses a day before the year 1, which Intl writes as a day of the year 1, with a RangeError",
    (zone) => {
      expect(() => dayBounds("0000-12-31", zone)).toThrow(RangeError)
      expect(() => dayBounds("0000-01-01", zone)).toThrow(RangeError)
    }
  )

  test.each(["UTC", "Pacific/Kiritimati", "America/New_York", "Pacific/Pago_Pago"])(
    "in %s, refuses the last two days of the year 9999 with a RangeError, as every zone does: in UTC and east of it their end is read on a clock in the year 10000",
    (zone) => {
      expect(() => dayBounds("9999-12-30", zone)).toThrow(RangeError)
      expect(() => dayBounds("9999-12-31", zone)).toThrow(RangeError)
    }
  )

  test.each(["2026-02-30", "2026-13-01", "12/01/2026", "2026-12-01T00:00:00.000Z"])(
    "refuses %s, which is no calendar day, with a RangeError that does not name it",
    (day) => {
      expect(() => dayBounds(day, "UTC")).toThrow(RangeError)
      expect(() => dayBounds(day, "UTC")).not.toThrow(day)
    }
  )

  test("refuses an unknown zone with a RangeError: no day is read in UTC in its place", () => {
    expect(() => dayBounds("2026-10-05", "Nowhere/Land")).toThrow(RangeError)
  })
})

describe("localDay", () => {
  test.each([
    ["UTC", "2026-12-01"],
    ["Pacific/Pago_Pago", "2026-11-30"],
    ["Pacific/Kiritimati", "2026-12-02"]
  ])("reads 2026-12-01T10:05:00.000Z in %s as %s", (zone, day) => {
    expect(localDay(Date.parse("2026-12-01T10:05:00.000Z"), zone)).toBe(day)
  })

  test("turns to the next day at that day's first instant in the zone, and not a millisecond before", () => {
    expect(localDay(Date.parse("2026-12-04T09:59:59.999Z"), "Pacific/Kiritimati")).toBe("2026-12-04")
    expect(localDay(Date.parse("2026-12-04T10:00:00.000Z"), "Pacific/Kiritimati")).toBe("2026-12-05")
  })

  test("refuses an unknown zone with a RangeError: no day is read in UTC in its place", () => {
    expect(() => localDay(0, "Nowhere/Land")).toThrow(RangeError)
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
