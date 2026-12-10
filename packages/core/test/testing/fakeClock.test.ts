import { describe, expect, test } from "vitest"
import { KurokoError } from "../../src/platform/errors"
import { FakeClock } from "../../src/testing/index"

/** Lets code that was waiting on a promise run: enough turns for a chain of awaits a few links long. */
async function settle(): Promise<void> {
  for (let i = 0; i < 10; i++) await Promise.resolve()
}

describe("FakeClock", () => {
  test("starts at a fixed time, or at the time it is given", () => {
    expect(new Date(new FakeClock().now()).toISOString()).toBe("2025-01-01T00:00:00.000Z")
    expect(new FakeClock(1_700_000_000_000).now()).toBe(1_700_000_000_000)
    expect(new FakeClock(1_700_000_000_000).monotonic()).toBe(0)
  })

  test("reads the Mac's calendar in UTC, or in the time zone it is given, however far time has moved", () => {
    const clock = new FakeClock(0, "Asia/Tokyo")
    const before = clock.timeZone()
    clock.advance(86_400_000)

    expect(new FakeClock().timeZone()).toBe("UTC")
    expect([before, clock.timeZone()]).toEqual(["Asia/Tokyo", "Asia/Tokyo"])
  })

  test("turn gives the event loop a real turn without moving time: what waits on it goes on by itself", async () => {
    const clock = new FakeClock(1_000)
    const order: string[] = []
    const turned = clock.turn().then(() => order.push("the turn"))
    order.push("the same moment")

    await turned

    expect(order).toEqual(["the same moment", "the turn"])
    expect([clock.now(), clock.monotonic()]).toEqual([1_000, 0])
  })

  test("time moves only when the test advances it", () => {
    const clock = new FakeClock(1_000)
    clock.setTimeout(() => {}, 10)
    const before = [clock.now(), clock.monotonic()]
    clock.advance(250)
    clock.advance(0.5)

    expect(before).toEqual([1_000, 0])
    expect([clock.now(), clock.monotonic()]).toEqual([1_250.5, 250.5])
  })

  test("runs due timers in order of time, and timers due together in the order they were set", () => {
    const clock = new FakeClock()
    const ran: string[] = []
    clock.setTimeout(() => ran.push("at 30"), 30)
    clock.setTimeout(() => ran.push("at 10, set first"), 10)
    clock.setTimeout(() => ran.push("at 20"), 20)
    clock.setTimeout(() => ran.push("at 10, set second"), 10)
    clock.advance(100)

    expect(ran).toEqual(["at 10, set first", "at 10, set second", "at 20", "at 30"])
  })

  test("runs a timer due at the very end of the window, and leaves a later one for a later advance", () => {
    const clock = new FakeClock()
    const ran: number[] = []
    clock.setTimeout(() => ran.push(100), 100)
    clock.setTimeout(() => ran.push(101), 101)

    clock.advance(99)
    expect(ran).toEqual([])
    clock.advance(1)
    expect(ran).toEqual([100])
    clock.advance(1)
    expect(ran).toEqual([100, 101])
    clock.advance(1_000)
    expect(ran).toEqual([100, 101])
  })

  test("a timer runs at the moment it was due, not at the end of the window", () => {
    const clock = new FakeClock(1_000)
    const seen: number[][] = []
    clock.setTimeout(() => seen.push([clock.now(), clock.monotonic()]), 40)
    clock.setTimeout(() => seen.push([clock.now(), clock.monotonic()]), 70)
    clock.advance(500)

    expect(seen).toEqual([
      [1_040, 40],
      [1_070, 70]
    ])
    expect(clock.now()).toBe(1_500)
  })

  test("runs timers set by timers when they fall inside the window, in their place among the others", () => {
    const clock = new FakeClock()
    const ran: string[] = []
    clock.setTimeout(() => {
      ran.push("first at 10")
      clock.setTimeout(() => {
        ran.push("its child at 25")
        clock.setTimeout(() => ran.push("its grandchild at 25"), 0)
        clock.setTimeout(() => ran.push("beyond the window"), 1_000)
      }, 15)
    }, 10)
    clock.setTimeout(() => ran.push("second at 20"), 20)
    clock.setTimeout(() => ran.push("third at 30"), 30)
    clock.advance(100)

    expect(ran).toEqual(["first at 10", "second at 20", "its child at 25", "its grandchild at 25", "third at 30"])
    clock.advance(1_000)
    expect(ran.at(-1)).toBe("beyond the window")
  })

  test("a repeating timer runs once for each interval inside the window", () => {
    const clock = new FakeClock()
    let ticks = 0
    const tick = (): void => {
      ticks += 1
      clock.setTimeout(tick, 100)
    }
    clock.setTimeout(tick, 100)
    clock.advance(1_050)

    expect(ticks).toBe(10)
  })

  test("says when its earliest timer falls due, on the monotonic clock, and nothing when no timer is set", () => {
    const clock = new FakeClock(1_000)
    const none = clock.nextTimerAt()
    clock.advance(40)
    clock.setTimeout(() => {}, 300)
    clock.setTimeout(() => {}, 100)

    expect(none).toBeUndefined()
    expect(clock.nextTimerAt()).toBe(140)
    expect(clock.monotonic()).toBe(40)
  })

  test("leaves out of the earliest timer one that was cancelled and one that ran", () => {
    const clock = new FakeClock()
    const cancel = clock.setTimeout(() => {}, 10)
    clock.setTimeout(() => {}, 20)
    clock.setTimeout(() => {}, 30)
    cancel()
    const afterTheCancel = clock.nextTimerAt()
    clock.advance(20)
    const afterTheRun = clock.nextTimerAt()
    clock.advance(10)

    expect([afterTheCancel, afterTheRun, clock.nextTimerAt()]).toEqual([20, 30, undefined])
  })

  test("a cancelled timer never runs, and cancelling again or after it ran does nothing", () => {
    const clock = new FakeClock()
    const ran: string[] = []
    const cancelFirst = clock.setTimeout(() => ran.push("cancelled"), 10)
    const cancelSecond = clock.setTimeout(() => ran.push("kept"), 10)
    cancelFirst()
    cancelFirst()
    clock.advance(10)
    cancelSecond()
    clock.advance(10)

    expect(ran).toEqual(["kept"])
  })

  test("a timer with no delay, or a negative one, waits for the next advance, even one of zero", () => {
    const clock = new FakeClock()
    const ran: string[] = []
    clock.setTimeout(() => ran.push("zero"), 0)
    clock.setTimeout(() => ran.push("negative"), -50)

    expect(ran).toEqual([])
    clock.advance(0)
    expect(ran).toEqual(["zero", "negative"])
    expect(clock.monotonic()).toBe(0)
  })

  test("sleep resolves once its time has passed, and not before", async () => {
    const clock = new FakeClock()
    let woke = false
    const sleeping = clock.sleep(1_000).then(() => {
      woke = true
    })

    clock.advance(999)
    await settle()
    expect(woke).toBe(false)
    clock.advance(1)
    await sleeping
    expect(woke).toBe(true)
  })

  test("code that sleeps in a loop takes one more step each time the test advances and then awaits", async () => {
    const clock = new FakeClock()
    const steps: number[] = []
    const controller = new AbortController()
    const looping = (async () => {
      for (;;) {
        await clock.sleep(100, controller.signal)
        steps.push(clock.monotonic())
      }
    })()

    for (let i = 0; i < 3; i++) {
      clock.advance(100)
      await settle()
    }
    controller.abort(new Error("enough"))

    await expect(looping).rejects.toThrow("enough")
    expect(steps).toEqual([100, 200, 300])
  })

  test("sleep rejects with the signal's reason when it aborts first, and the abandoned sleep never wakes", async () => {
    const clock = new FakeClock()
    const controller = new AbortController()
    const reason = new Error("no longer needed")
    let woke = false
    const sleeping = clock.sleep(1_000, controller.signal).then(() => {
      woke = true
    })
    clock.advance(500)
    controller.abort(reason)

    await expect(sleeping).rejects.toBe(reason)
    clock.advance(1_000)
    await settle()
    expect(woke).toBe(false)
  })

  test("sleep rejects at once when the signal has already aborted", async () => {
    const reason = new Error("too late")

    await expect(new FakeClock().sleep(1_000, AbortSignal.abort(reason))).rejects.toBe(reason)
  })

  test.each([-1, Number.NaN])("refuses to advance by %s", (ms) => {
    const clock = new FakeClock(1_000)

    expect(() => clock.advance(ms)).toThrow(KurokoError)
    expect(() => clock.advance(ms)).toThrow(`advance(${ms}): time only moves forward`)
    expect(clock.now()).toBe(1_000)
  })

  test("a timer that advances the clock itself never sets time back", () => {
    const clock = new FakeClock()
    const ran: number[] = []
    clock.setTimeout(() => clock.advance(500), 10)
    clock.setTimeout(() => ran.push(clock.monotonic()), 50)
    clock.advance(100)

    expect(ran).toEqual([50])
    expect(clock.monotonic()).toBe(510)
  })

  test("an error thrown by a timer reaches the test, with time stopped at that timer and later timers kept", () => {
    const clock = new FakeClock()
    const ran: string[] = []
    clock.setTimeout(() => {
      throw new Error("the timer failed")
    }, 10)
    clock.setTimeout(() => ran.push("later"), 20)

    expect(() => clock.advance(100)).toThrow("the timer failed")
    expect(clock.monotonic()).toBe(10)
    clock.advance(10)
    expect(ran).toEqual(["later"])
  })
})
