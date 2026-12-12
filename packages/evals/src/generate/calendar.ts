import type { Draw } from "./draw"

const DAY_MS = 86_400_000
const MINUTE_MS = 60_000
const MONTHS = ["January", "February", "March", "April", "May", "June", "July", "August", "September", "October", "November", "December"]
const WEEKDAYS = 5
const LAST_MINUTE_OF_A_DAY = 23 * 60 + 59
// From when a day's late moments are given out: after any meeting of the day is over.
const LATE_STARTS = 15 * 60 + 30
const HALF_A_MINUTE_MS = 30_000

/** The days of a world, counted from its first day, which is a Monday: day 0, day 1 and so on. */
export interface Calendar {
  /** The first moment of the first day. */
  start: string
  /** The calendar day, YYYY-MM-DD, of a day of the world. */
  date(day: number): string
  /** A moment of a day later than every one it gave out before: some minutes, from `low` to `high`, after the last one. */
  next(day: number, low: number, high: number): string
  /**
   * A moment late in a day's afternoon, after every moment the day gave out so far, of either kind; half a minute past its
   * minute, so that it is never a moment `next` gives out.
   */
  late(day: number, low: number, high: number): string
  /** The moment `milliseconds` after `minutes` past midnight of a day. */
  moment(day: number, minutes: number, milliseconds?: number): string
  /** The day of the world a moment falls on. */
  dayOf(at: string): number
}

/** Whether a day of the world is one people work on. */
export function isWeekday(day: number): boolean {
  return ((day % 7) + 7) % 7 < WEEKDAYS
}

/** The weekdays from `low` to `high`, both among them. */
export function weekdaysIn(low: number, high: number): number[] {
  const days: number[] = []
  for (let day = low; day <= high; day++) if (isWeekday(day)) days.push(day)
  return days
}

/** The first weekday that is not before `day`. */
export function weekdayFrom(day: number): number {
  return isWeekday(day) ? day : day + (7 - (((day % 7) + 7) % 7))
}

export function calendarFrom(start: string, draw: Draw): Calendar {
  const first = Date.parse(start)
  // The minutes past midnight of the last moment each day gave out; a day's first is in its morning.
  const cursors = new Map<number, number>()
  const lateCursors = new Map<number, number>()
  const within = (day: number, minutes: number): number => {
    if (minutes > LAST_MINUTE_OF_A_DAY) throw new Error(`day ${day} of the world holds more than fits before midnight`)
    return minutes
  }
  const moment = (day: number, minutes: number, milliseconds = 0): string =>
    new Date(first + day * DAY_MS + minutes * MINUTE_MS + milliseconds).toISOString()
  return {
    start,
    date: (day) => moment(day, 0).slice(0, 10),
    next(day, low, high) {
      const last = cursors.get(day)
      const minutes = within(day, last === undefined ? 9 * 60 + draw.between(0, 150) : last + draw.between(low, high))
      cursors.set(day, minutes)
      return moment(day, minutes)
    },
    late(day, low, high) {
      const last = Math.max(lateCursors.get(day) ?? 0, cursors.get(day) ?? 0)
      const minutes = within(day, Math.max(last + draw.between(low, high), LATE_STARTS))
      lateCursors.set(day, minutes)
      return moment(day, minutes, HALF_A_MINUTE_MS)
    },
    moment,
    dayOf: (at) => Math.floor((Date.parse(at) - first) / DAY_MS)
  }
}

function partsOf(date: string): { month: string; day: number } {
  const month = MONTHS[Number(date.slice(5, 7)) - 1]
  if (month === undefined) throw new Error(`${date} is not a calendar day`)
  return { month, day: Number(date.slice(8, 10)) }
}

/** The ways a text may write a calendar day so that the day can be read from it: every one names the month and the day. */
export function dayWordings(date: string): string[] {
  const { month, day } = partsOf(date)
  return [`${month.slice(0, 3)} ${day}`, `${month} ${day}`, `the ${ordinal(day)} of ${month}`, `${day} ${month}`, date]
}

/** A calendar day as people write it in passing, such as "Sep 14". */
export function dayInWords(date: string, draw: Draw): string {
  return draw.pick(dayWordings(date).slice(0, 4))
}

/** A calendar day with its year, as a question names it: "September 14, 2026". */
export function dayWithYear(date: string): string {
  const { month, day } = partsOf(date)
  return `${month} ${day}, ${date.slice(0, 4)}`
}

function ordinal(day: number): string {
  const tens = day % 100
  if (tens >= 11 && tens <= 13) return `${day}th`
  return `${day}${["th", "st", "nd", "rd"][day % 10] ?? "th"}`
}
