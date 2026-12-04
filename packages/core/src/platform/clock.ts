import { performance } from "node:perf_hooks"

/** Cancels a pending timer; calling it again does nothing. */
export type Cancel = () => void

/** The only source of time and timers in the core. */
export interface Clock {
  /** Wall-clock time in milliseconds since the Unix epoch. */
  now(): number
  /** Milliseconds from an arbitrary start that never go backwards; for durations only. */
  monotonic(): number
  /** Runs `fn` once after `ms` milliseconds. */
  setTimeout(fn: () => void, ms: number): Cancel
  /** Resolves after `ms` milliseconds, or rejects with the signal's reason if it aborts first. */
  sleep(ms: number, signal?: AbortSignal): Promise<void>
}

/** Builds `Clock.sleep` on a clock's own timers, so the real clock and a test's clock abort the same way. */
export function sleepUsing(setTimer: Clock["setTimeout"], ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(signal.reason)
      return
    }
    const cancel = setTimer(() => {
      signal?.removeEventListener("abort", onAbort)
      resolve()
    }, ms)
    function onAbort(): void {
      cancel()
      reject(signal?.reason)
    }
    signal?.addEventListener("abort", onAbort, { once: true })
  })
}

/** The two timer functions the real clock runs on. */
export interface TimerFunctions {
  setTimeout(fn: () => void, ms: number): unknown
  clearTimeout(timer: unknown): void
}

/** The real clock: the system's time and timers. `timers` stands in for the system's in tests of the clock itself. */
export function systemClock(timers: TimerFunctions = globalThis): Clock {
  const setTimer: Clock["setTimeout"] = (fn, ms) => {
    const timer = timers.setTimeout(fn, ms)
    return () => timers.clearTimeout(timer)
  }
  return {
    now: () => Date.now(),
    monotonic: () => performance.now(),
    setTimeout: setTimer,
    sleep: (ms, signal) => sleepUsing(setTimer, ms, signal)
  }
}
