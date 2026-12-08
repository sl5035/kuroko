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
  /** The time zone the Mac's calendar is read in, as an IANA name: where a day the user names begins and ends. */
  timeZone(): string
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
    turn: eventLoopTurn,
    timeZone: () => calendarZone(Intl.DateTimeFormat().resolvedOptions().timeZone)
  }
}

/** The zone the Mac's calendar is read in: the one the environment resolves, or UTC where it names none, as Intl then reads every time. */
export function calendarZone(resolved: string | undefined): string {
  return resolved ?? "UTC"
}

const DAY_MS = 86_400_000
// Intl writes the year before the year 1 as the year 1 (1 BC): no day before the year 1 can be told from one after it.
const YEAR_ONE = Date.parse("0001-01-01T00:00:00.000Z")
// Every zone reads the same days: from 9999-12-30 on, a day's end is read on a clock in the year 10000 in UTC and east of it,
// and Date.parse cannot read that year.
const LAST_MIDNIGHT = Date.parse("9999-12-29T00:00:00.000Z")

/** The calendar day an instant falls on in a time zone, as YYYY-MM-DD. An unknown zone throws a RangeError. */
export function localDay(epochMs: number, timeZone: string): string {
  return dayOf(epochMs, formatOf(timeZone))
}

/**
 * When a day, YYYY-MM-DD, begins and ends in a time zone, in epoch milliseconds: its first instant there up to the next day's, empty
 * where the clocks jumped over it. A day outside 0001-01-01 to 9999-12-29, a text that is no day and an unknown zone throw a RangeError.
 */
export function dayBounds(day: string, timeZone: string): { from: number; to: number } {
  const format = formatOf(timeZone)
  const midnight = Date.parse(`${day}T00:00:00.000Z`)
  // Date.parse takes 2026-02-30 as 2 March, so a day must also read back as it was written.
  if (!(midnight >= YEAR_ONE && midnight <= LAST_MIDNIGHT) || new Date(midnight).toISOString().slice(0, 10) !== day) {
    throw new RangeError("not a calendar day from 0001-01-01 to 9999-12-29")
  }
  return { from: dayStart(midnight, format), to: dayStart(midnight + DAY_MS, format) }
}

// One formatter for each call that reads a zone: making one is what a read costs most, and one kept between calls would be state.
function formatOf(timeZone: string): Intl.DateTimeFormat {
  return new Intl.DateTimeFormat("en-US", {
    timeZone,
    hourCycle: "h23",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit"
  })
}

/**
 * The first instant the zone's calendar reads the day whose midnight read as UTC is `midnight`, or the next day where the clocks jumped
 * over that one. The zone's offset on the day before, on the day or on the day after gives it: clocks change at most once in three days.
 */
function dayStart(midnight: number, format: Intl.DateTimeFormat): number {
  const days = [midnight, midnight + DAY_MS].map((at) => new Date(at).toISOString().slice(0, 10))
  const starts = [-DAY_MS, 0, DAY_MS]
    .map((shift) => midnight - offsetAt(midnight + shift, format))
    .filter((at) => days.includes(dayOf(at, format)) && !days.includes(dayOf(at - 1, format)))
  if (starts.length === 0) throw new RangeError("a day has no first instant in the zone")
  return Math.min(...starts)
}

/** How far the zone's clock is ahead of UTC at an instant, in milliseconds, to the second. */
function offsetAt(epochMs: number, format: Intl.DateTimeFormat): number {
  const { year, month, day, hour, minute, second } = wallClock(epochMs, format)
  return Date.parse(`${year}-${month}-${day}T${hour}:${minute}:${second}.000Z`) - Math.floor(epochMs / 1000) * 1000
}

function dayOf(epochMs: number, format: Intl.DateTimeFormat): string {
  const { year, month, day } = wallClock(epochMs, format)
  return `${year}-${month}-${day}`
}

/** What a clock in the zone reads at an instant, each part as two digits and the year as four. */
function wallClock(epochMs: number, format: Intl.DateTimeFormat): Record<"year" | "month" | "day" | "hour" | "minute" | "second", string> {
  const parts = format.formatToParts(epochMs)
  const part = (type: Intl.DateTimeFormatPartTypes): string => parts.find((each) => each.type === type)?.value ?? ""
  return {
    year: part("year").padStart(4, "0"),
    month: part("month"),
    day: part("day"),
    hour: part("hour"),
    minute: part("minute"),
    second: part("second")
  }
}
