import type { LoopDelay } from "../platform/loopDelay"

export interface FakeLoopDelay extends LoopDelay {
  /** Makes the percentiles report these values, in milliseconds, until the next `set` or `reset`. */
  set(delays: { p50: number; p99: number }): void
}

/** A loop-delay reading the test chooses; zero until `set`, and zero again after `reset`. */
export function fakeLoopDelay(): FakeLoopDelay {
  let delays = { p50: 0, p99: 0 }
  return {
    p50: () => delays.p50,
    p99: () => delays.p99,
    reset() {
      delays = { p50: 0, p99: 0 }
    },
    stop() {},
    set(next) {
      delays = { ...next }
    }
  }
}
