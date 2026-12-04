import { monitorEventLoopDelay } from "node:perf_hooks"

/** How late the event loop has been running, in milliseconds, since the last reset. */
export interface LoopDelay {
  p50(): number
  p99(): number
  reset(): void
  stop(): void
}

/** As much of Node's event-loop delay histogram as the monitor reads; its samples are in nanoseconds. */
export interface DelayHistogram {
  readonly count: number
  enable(): unknown
  disable(): unknown
  reset(): void
  percentile(percentile: number): number
}

const RESOLUTION_MS = 10
const NANOSECONDS_PER_MS = 1e6

/**
 * Starts measuring the event loop's delay; a percentile is zero until the first sample arrives.
 * `histogram` stands in for Node's own, which samples every 10 ms, in tests of the monitor itself.
 */
export function monitorLoopDelay(histogram: DelayHistogram = monitorEventLoopDelay({ resolution: RESOLUTION_MS })): LoopDelay {
  histogram.enable()
  // A sample is the gap between two runs of a timer, so the timer's own interval comes off to leave the lateness.
  const lateness = (percentile: number): number =>
    histogram.count === 0 ? 0 : Math.max(0, histogram.percentile(percentile) / NANOSECONDS_PER_MS - RESOLUTION_MS)
  return {
    p50: () => lateness(50),
    p99: () => lateness(99),
    reset: () => histogram.reset(),
    stop() {
      histogram.disable()
    }
  }
}
