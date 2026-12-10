import { eventLoopTurn, sleepUsing, type Cancel, type Clock } from "../platform/clock"
import { KurokoError } from "../platform/errors"

interface Timer {
  at: number
  run: () => void
}

const DEFAULT_START = Date.UTC(2025, 0, 1)

/** A clock that stands still until the test moves it. */
export class FakeClock implements Clock {
  private elapsed = 0
  // A Set keeps timers in the order they were set, which is the order timers due at the same moment run in.
  private readonly timers = new Set<Timer>()

  /**
   * `start` is the wall-clock time in epoch milliseconds, 2025-01-01T00:00:00Z when omitted; `zone` is the time zone the Mac's calendar
   * is read in, UTC when omitted.
   */
  constructor(
    private readonly start: number = DEFAULT_START,
    private readonly zone: string = "UTC"
  ) {}

  timeZone(): string {
    return this.zone
  }

  now(): number {
    return this.start + this.elapsed
  }

  monotonic(): number {
    return this.elapsed
  }

  setTimeout(fn: () => void, ms: number): Cancel {
    const timer: Timer = { at: this.elapsed + Math.max(0, ms), run: fn }
    this.timers.add(timer)
    return () => {
      this.timers.delete(timer)
    }
  }

  sleep(ms: number, signal?: AbortSignal): Promise<void> {
    return sleepUsing((fn, delay) => this.setTimeout(fn, delay), ms, signal)
  }

  /** A real turn of the event loop, taken at once: code that gives way to other work goes on without the test moving time. */
  turn(): Promise<void> {
    return eventLoopTurn()
  }

  /**
   * Moves time forward, running each timer at the moment it falls due, including timers set by the ones that run.
   * Code waiting on a sleep continues once the test next awaits, not inside this call.
   */
  advance(ms: number): void {
    if (!(ms >= 0)) throw new KurokoError(`advance(${ms}): time only moves forward`)
    const target = this.elapsed + ms
    for (let due = this.nextDue(target); due !== undefined; due = this.nextDue(target)) {
      this.timers.delete(due)
      this.moveTo(due.at)
      due.run()
    }
    this.moveTo(target)
  }

  /** When the earliest timer that is set falls due, on the monotonic clock; undefined when none is. */
  nextTimerAt(): number | undefined {
    return this.nextDue(Infinity)?.at
  }

  // A timer may itself advance the clock, so time is never set back to an earlier target.
  private moveTo(elapsed: number): void {
    this.elapsed = Math.max(this.elapsed, elapsed)
  }

  private nextDue(target: number): Timer | undefined {
    let earliest: Timer | undefined
    for (const timer of this.timers) {
      if (timer.at <= target && (earliest === undefined || timer.at < earliest.at)) earliest = timer
    }
    return earliest
  }
}
