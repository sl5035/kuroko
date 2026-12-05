import { describe, expect, test } from "vitest"
import { monitorLoopDelay, type DelayHistogram } from "../../src/platform/loopDelay"

const NANOSECONDS_PER_MS = 1e6

/** A histogram whose samples the test sets, in milliseconds, in place of the one Node fills from the event loop. */
function scriptedHistogram(samplesMs: { p50: number; p99: number } | null = null) {
  const calls: string[] = []
  let samples = samplesMs
  const histogram: DelayHistogram = {
    get count() {
      return samples === null ? 0 : 1
    },
    enable: () => calls.push("enable"),
    disable: () => calls.push("disable"),
    reset() {
      calls.push("reset")
      samples = null
    },
    percentile: (percentile) => (samples === null ? 0 : (percentile === 50 ? samples.p50 : samples.p99) * NANOSECONDS_PER_MS)
  }
  return { calls, histogram }
}

// Nothing here waits for the real monitor to take a sample: its arithmetic runs on a histogram the test fills.
describe("monitorLoopDelay", () => {
  test("starts measuring at once, and stops when it is stopped", () => {
    const { calls, histogram } = scriptedHistogram()
    const loopDelay = monitorLoopDelay(histogram)
    const afterStart = [...calls]
    loopDelay.stop()

    expect(afterStart).toEqual(["enable"])
    expect(calls).toEqual(["enable", "disable"])
  })

  test("reports each percentile as the lateness in milliseconds: the sample less the 10 ms between two samples", () => {
    const { histogram } = scriptedHistogram({ p50: 11.25, p99: 47.5 })
    const loopDelay = monitorLoopDelay(histogram)

    expect([loopDelay.p50(), loopDelay.p99()]).toEqual([1.25, 37.5])
  })

  test("reports zero for a sample that came sooner than the interval, never a negative lateness", () => {
    const loopDelay = monitorLoopDelay(scriptedHistogram({ p50: 9.5, p99: 10 }).histogram)

    expect([loopDelay.p50(), loopDelay.p99()]).toEqual([0, 0])
  })

  test("reset empties the histogram, after which the percentiles are zero again", () => {
    const { calls, histogram } = scriptedHistogram({ p50: 11.25, p99: 47.5 })
    const loopDelay = monitorLoopDelay(histogram)
    loopDelay.reset()

    expect(calls).toEqual(["enable", "reset"])
    expect([loopDelay.p50(), loopDelay.p99()]).toEqual([0, 0])
  })

  test("the real monitor reports zero before any sample has been taken, and can be reset and stopped twice over", () => {
    const loopDelay = monitorLoopDelay()
    const readings = [loopDelay.p50(), loopDelay.p99()]
    loopDelay.reset()
    loopDelay.reset()
    loopDelay.stop()
    loopDelay.stop()

    expect(readings).toEqual([0, 0])
  })
})
