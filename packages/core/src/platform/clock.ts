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
  /** Resolves once the event loop has had its turn: whatever else was waiting to run, such as a client's call, has run. */
  turn(): Promise<void>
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

/** `Clock.turn` on the event loop itself. A test's clock takes it too: a turn is no passing of time. */
export function eventLoopTurn(): Promise<void> {
  return new Promise((resolve) => setImmediate(resolve))
}

/** The two timer functions the real clock runs on. */
export interface TimerFunctions {
  setTimeout(fn: () => void, ms: number): unknown
  clearTimeout(timer: unknown): void
}

// A system timer asked for a longer delay fires after one millisecond instead.
const LONGEST_TIMER_MS = 2 ** 31 - 1

/** The real clock: the system's time and timers. `timers` stands in for the system's in tests of the clock itself. */
export function systemClock(timers: TimerFunctions = globalThis): Clock {
  const setTimer: Clock["setTimeout"] = (fn, ms) => {
    let timer: unknown
    // A delay no system timer can hold is waited out in stretches of the longest one that can.
    const wait = (left: number): void => {
      const stretch = Math.min(left, LONGEST_TIMER_MS)
      timer = timers.setTimeout(() => (left > stretch ? wait(left - stretch) : fn()), stretch)
    }
    wait(ms)
    return () => timers.clearTimeout(timer)
  }
  return {
    now: () => Date.now(),
    monotonic: () => performance.now(),
    setTimeout: setTimer,
    sleep: (ms, signal) => sleepUsing(setTimer, ms, signal),
    turn: eventLoopTurn
  }
}
