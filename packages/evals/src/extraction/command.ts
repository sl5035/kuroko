import type { Clock } from "@kuroko/core/clock"

// A line is sent with its day: read in one zone on every Mac, a recording's requests are the same wherever it is replayed.
const CALENDAR_ZONE = "UTC"

/** The clock, whose calendar is read in UTC whatever the Mac's zone. */
export function inCalendarZone(clock: Clock): Clock {
  return {
    now: () => clock.now(),
    monotonic: () => clock.monotonic(),
    setTimeout: (fn, ms) => clock.setTimeout(fn, ms),
    sleep: (ms, signal) => clock.sleep(ms, signal),
    turn: () => clock.turn(),
    timeZone: () => CALENDAR_ZONE
  }
}
