import { describe, expect, test } from "vitest"
import { fakeLoopDelay } from "../../src/testing/index"

describe("fakeLoopDelay", () => {
  test("reports zero until the test sets a delay", () => {
    const loopDelay = fakeLoopDelay()

    expect([loopDelay.p50(), loopDelay.p99()]).toEqual([0, 0])
  })

  test("reports what the test set, until it sets something else", () => {
    const loopDelay = fakeLoopDelay()
    loopDelay.set({ p50: 2, p99: 31.5 })
    const first = [loopDelay.p50(), loopDelay.p99()]
    loopDelay.set({ p50: 1, p99: 4 })

    expect(first).toEqual([2, 31.5])
    expect([loopDelay.p50(), loopDelay.p99()]).toEqual([1, 4])
  })

  test("reset clears the delay, as it clears the real monitor's samples", () => {
    const loopDelay = fakeLoopDelay()
    loopDelay.set({ p50: 2, p99: 31.5 })
    loopDelay.reset()

    expect([loopDelay.p50(), loopDelay.p99()]).toEqual([0, 0])
  })

  test("stop changes nothing, and each fake keeps its own delay", () => {
    const first = fakeLoopDelay()
    const second = fakeLoopDelay()
    const delays = { p50: 2, p99: 31.5 }
    first.set(delays)
    delays.p99 = 999
    first.stop()

    expect([first.p50(), first.p99()]).toEqual([2, 31.5])
    expect([second.p50(), second.p99()]).toEqual([0, 0])
  })
})
