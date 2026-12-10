import { parse } from "chrono-node/en"
import { localDay } from "../platform/clock"

/** Which side of the day it was said on a phrase's day may lie: a commitment's, or a question's about what was. */
export type DateDirection = "future" | "past"

/** Why the words name no day that may stand: two or more days, a day on the other side, or more than one reading. */
export type NoDayReason = "span" | "other-side" | "unclear"

/**
 * What code made of a date phrase: one calendar day, YYYY-MM-DD, in the zone it was read in; no day, which no other reading may give
 * either; or words that neither the table nor chrono reads whole, which another reading may still give, under its own checks.
 */
export type DateReading = { kind: "day"; day: string } | { kind: "no-day"; why: NoDayReason } | { kind: "unread" }

/** When a phrase was said, the time zone whose calendar its day is read on, and the side its day may lie on. */
export interface DatePhraseContext {
  /** Epoch milliseconds: the line's own time, never now. */
  at: number
  /** An IANA name: the Mac's, `clock.timeZone()`. An unknown zone throws the RangeError of Intl. */
  timeZone: string
  direction: DateDirection
}

/** The longest phrase that is read at all, once its white space is collapsed: a date is said in a few words. */
export const LONGEST_PHRASE = 80

const DAY_MS = 86_400_000
// Matched only where a run of marks begins: a pattern tried at each mark of a long run costs time in the square of its length.
const FINAL_MARKS = /(?<![.,!?;:])[.,!?;:]+$/
// The days of the years 1 to 9999, which alone YYYY-MM-DD writes: chrono reads "Jan 1 500 BC" and "in 3000000 weeks" as days.
const YYYY_MM_DD = /^(?!0000)\d{4}-\d{2}-\d{2}$/
// Words before the date itself. "in" stays for chrono, for which "in two weeks" and "two weeks" differ, and is left out for the table.
const LEAD = /^(?:(?:due|by|on|before|until|till|from|since|as of|starting|no later than)\s+)+/i
// "Past" tells the time in "half past nine", and points back in "the past week".
const PAST = "\\bpast\\b(?! (?:\\d+|one|two|three|four|five|six|seven|eight|nine|ten|eleven|twelve|noon|midnight)\\b)"
const PAST_WORDS = new RegExp(`\\b(?:last|ago|yesterday|previous|earlier)\\b|${PAST}`)
const FUTURE_WORDS = /\b(?:next|tomorrow|coming|from now|later)\b|^in \S+ (?:days?|weeks?|months?|years?)$/
// Words that take a weekday to another week, and with "this" every word that keeps chrono's own week.
const OTHER_WEEK = new RegExp(`\\b(?:next|last|coming|previous)\\b|${PAST}`)
const MODIFIERS = new RegExp(`\\bthis\\b|${OTHER_WEEK.source}`)
// This week, the one before or the one after, with or without a space as chrono reads them: to chrono "past week" is "last week".
const NAMED_WEEK = /\b(this|last|past|next) ?week\b/
// chrono's exact counts: digits, "a" and "an", and its number words. "A few", "several", "a couple" and "half" name no count.
const COUNT = "(?:\\d+|a|an|one|two|three|four|five|six|seven|eight|nine|ten|eleven|twelve)"
const COUNTED = new RegExp(`^in ${COUNT} (?:days?|weeks?)$|^${COUNT} (?:days?|weeks?) (?:ago|from now|from today)$`)
// Words that count or point, and a unit of time, with nothing that names a day: "30 days", "next week", "in a few days", "a day or two".
const POINTERS = "in|within|for|over|the|this|next|last|coming|past|previous|few|several|couple|of|half|some|many"
const UNITS = "seconds?|minutes?|hours?|days?|weeks?|fortnights?|months?|quarters?|years?"
const SPAN = new RegExp(`^(?:(?:${POINTERS}|${COUNT}) )*(?:${UNITS})(?: (?:ago|from now|from today|later|or so|or two))?$`)
// A date in digits as chrono reads one: month and day split by a slash, or by dots or dashes before a year.
const DIGITS = /(?<![\d/.-])(\d{1,2})(?:\/(\d{1,2})(?:\/\d{2}(?:\d{2})?)?|[.-](\d{1,2})[.-]\d{2}(?:\d{2})?)(?![\d/.-])/
// A number of one or two digits with no mark of a time or a date in digits: no "at", "from", or digit and colon or point before it, and
// no colon, point or slash before a digit, am, pm, o'clock or part of the day after it. chrono reads "Fri.13" and "Nov26" too.
const BARE_NUMBER = /(?<!\d|\d[:.]|\b(?:at|from) )\d{1,2}\b(?![:./]\d| ?(?:[ap]\.?m\b|o\W*clock|in the (?:morning|afternoon)|at night))/
// Midnight ends one day and begins the next, whether written as the word or as the hour: 12am, 12:00 a.m., 00:00 or 0.00.
const MIDNIGHT = /\bmidnight\b|\b12(?:[:.]00)? ?a\.?m\b|(?<![\d:.])0?0[:.]00\b/
// A month's end, whose day chrono gives for the year it implies: February's is the 28th or the 29th.
const MONTH_END = /\b(?:end|last day) of\b/
const MONTHS: readonly string[] = [
  "january",
  "february",
  "march",
  "april",
  "may",
  "june",
  "july",
  "august",
  "september",
  "october",
  "november",
  "december"
]
const MONTH_OF: ReadonlyMap<string, number> = new Map<string, number>([
  ...MONTHS.flatMap((name, index): [string, number][] => [
    [name, index + 1],
    [name.slice(0, 3), index + 1]
  ]),
  ["sept", 9]
])

/**
 * A phrase as one calendar day of the zone, counted from the day it was said: the table of what teams say first, then chrono under four
 * rules. One reading, of the whole phrase, certain of a day or a weekday; the words name a day, not a span; the day lies on the side
 * asked; and it is chrono's own year, month and day, counted from the day itself.
 */
export function resolveDatePhrase(phrase: string, { at, timeZone, direction }: DatePhraseContext): DateReading {
  const collapsed = phrase.trim().replace(/\s+/g, " ").replace(FINAL_MARKS, "")
  if (collapsed.length > LONGEST_PHRASE) return { kind: "unread" }
  const words = collapsed.replace(LEAD, "")
  const lower = words.toLowerCase()
  const today = localDay(at, timeZone)
  const onSide = (day: string): DateReading => {
    if (!YYYY_MM_DD.test(day)) return { kind: "no-day", why: "unclear" }
    return (direction === "future" ? day >= today : day <= today) ? { kind: "day", day } : { kind: "no-day", why: "other-side" }
  }
  const tabled = fromTable(lower.replace(/^in /, ""), today, direction)
  if (tabled === "unclear") return { kind: "no-day", why: "unclear" }
  if (tabled !== undefined) return onSide(tabled)
  // Words that point to one side name no day on the other, whatever a parser makes of them.
  if ((direction === "future" && PAST_WORDS.test(lower)) || (direction === "past" && FUTURE_WORDS.test(lower))) {
    return { kind: "no-day", why: "other-side" }
  }
  if (/\bweekends?\b/.test(lower)) return { kind: "no-day", why: "span" }
  // chrono reads "weekday" as the working day next to today, which the rules for a weekday's name then move: "next weekday" a week on.
  if (/\bweekday\b/.test(lower)) return { kind: "unread" }
  // chrono reads the night by the hour of the process's own clock, and an hour of it may fall either side of midnight: of the words
  // that hold it, the table reads "last night" alone.
  if (/\blast ?night\b/.test(lower)) return { kind: "unread" }
  if (MIDNIGHT.test(lower)) return { kind: "no-day", why: "unclear" }
  if (SPAN.test(lower) && !COUNTED.test(lower)) return { kind: "no-day", why: "span" }
  // chrono counts from the day itself, as midnight in a zone of offset 0, and never with forwardDate, whose refiner compares instants
  // in the process's own zone. What it still reads by that zone's calendar, last night and the year it implies, code reads itself.
  const results = parse(words, {
    instant: new Date(Date.parse(`${today}T00:00:00.000Z`)),
    timezone: 0
  })
  // One reading, of the whole phrase but a leading "the", certain of a day or a weekday. chrono gives a range's end, or null.
  const [result] = results
  if (results.length !== 1 || result === undefined) return { kind: "unread" }
  const text = result.text.toLowerCase()
  if (text !== lower && !(lower.startsWith("the ") && result.index === 4 && text === lower.slice(4))) return { kind: "unread" }
  const start = result.start
  if ((!start.isCertain("day") && !start.isCertain("weekday")) || (result.end ?? null) !== null) return { kind: "no-day", why: "span" }
  // A count of time names a day only after "in", or before "ago" or "from now", and never in hours or minutes.
  const tags = result.tags()
  if (tags.has("result/relativeDateAndTime") || (tags.has("result/relativeDate") && !COUNTED.test(lower)))
    return { kind: "no-day", why: "span" }
  // By the words, since chrono drops its parser's tag when it merges a weekday in: "Tuesday 1/12" is 12 January or 1 December.
  const digits = DIGITS.exec(lower)
  if (digits !== null && !monthFirst(Number(digits[1]), Number(digits[2] ?? digits[3]))) return { kind: "no-day", why: "unclear" }
  // By the words: behind "end of", chrono reads a bare number after a month's name as its year, though "end of Nov 26" may be the 26th.
  if (MONTH_END.test(lower) && BARE_NUMBER.test(lower)) return { kind: "no-day", why: "unclear" }
  let day = calendarDay(start.get("year") ?? 0, start.get("month") ?? 0, start.get("day") ?? 0)
  if (start.isCertain("weekday") && !start.isCertain("day")) {
    // By the words: chrono reads a bare number beside a weekday as an hour, though "Fri 13" is as often Friday the 13th.
    if (BARE_NUMBER.test(lower)) return { kind: "no-day", why: "unclear" }
    // A weekday said on that day, a "next" one still to come this week and a "last" one already past in it each name two days.
    const named = start.get("weekday") || 7
    const said = weekdayOf(today)
    const pointer = /\b(next|last) (?:mon|tue|wed|thu|fri|sat|sun)/.exec(lower)?.[1]
    const twoDays = named === said ? !OTHER_WEEK.test(lower) : (pointer === "next" && named > said) || (pointer === "last" && named < said)
    if (twoDays) return { kind: "no-day", why: "unclear" }
    // chrono reads a week after the weekday as the word before it, "Monday this week" as the next Monday: the day is that week's own.
    const week = NAMED_WEEK.exec(lower)?.[1]
    if (week !== undefined) return onSide(addDays(today, named - said + (week === "this" ? 0 : week === "next" ? 7 : -7)))
    // What chrono only implied moves to the side asked: a bare weekday by a week.
    if (!MODIFIERS.test(lower)) day = addDays(day, direction === "future" && day < today ? 7 : direction === "past" && day > today ? -7 : 0)
  } else if (start.isCertain("month") && start.isCertain("day") && !start.isCertain("year")) {
    // chrono implies the year by the calendar of the process's own zone, where the day it counts from is the day before west of UTC.
    // By that calendar it also drops a 29 February in a year without one, before any code here reads it.
    const date = MONTH_END.test(lower) ? "end" : (start.get("day") ?? 0)
    const read = dayOfMonth(start.get("month") ?? 0, date, today, direction)
    if (read === "unclear") return { kind: "no-day", why: "unclear" }
    day = read
  }
  if (start.isCertain("weekday") && start.isCertain("day") && weekdayOf(day) % 7 !== start.get("weekday"))
    return { kind: "no-day", why: "unclear" }
  return onSide(day)
}

/**
 * What the table reads, in weeks that start on Monday and years that start in January: "unclear" for words it knows that name no one
 * day, and undefined for words it does not know.
 */
function fromTable(words: string, today: string, direction: DateDirection): string | "unclear" | undefined {
  const weekday = weekdayOf(today)
  const [year, month] = today.split("-").map(Number) as [number, number]
  if (/^(?:eow|(?:the )?end of (?:the |this )?week)$/.test(words)) return weekday <= 5 ? addDays(today, 5 - weekday) : "unclear"
  if (/^(?:the )?end of next week$/.test(words)) return addDays(today, 12 - weekday)
  if (/^(?:early|(?:the )?start of|(?:the )?beginning of) next week$/.test(words)) return addDays(today, 8 - weekday)
  if (/^(?:eom|(?:the )?(?:end|last day) of (?:the |this )?month|month[- ]end)$/.test(words))
    return calendarDay(year, month, lastDayOf(year, month))
  if (/^(?:the )?end of next month$/.test(words))
    return month === 12 ? calendarDay(year + 1, 1, 31) : calendarDay(year, month + 1, lastDayOf(year, month + 1))
  if (/^(?:eoy|(?:the )?end of (?:the |this )?year|year[- ]end)$/.test(words)) return calendarDay(year, 12, 31)
  if (/^(?:eod|cob|(?:the )?end of (?:the )?day|close of business|later today|this (?:morning|afternoon|evening))$/.test(words))
    return today
  if (/^(?:the )?day after tomorrow$/.test(words)) return addDays(today, 2)
  if (/^(?:the )?day before yesterday$/.test(words)) return addDays(today, -2)
  if (/^last ?night$/.test(words)) return addDays(today, -1)
  const nth = /^(?:the )?(?:(\d{1,2})(?:st|nd|rd|th)|first)$/.exec(words)
  if (nth) return nthOfMonth(nth[1] === undefined ? 1 : Number(nth[1]), today, direction)
  const quarter = /^(?:(?:the )?end of )?(?:q([1-4])|(?:the|this) quarter)(?: (\d{4}))?$/.exec(words)
  if (quarter) {
    const current = Math.ceil(month / 3)
    const asked = quarter[1] === undefined ? current : Number(quarter[1])
    let inYear = year
    if (quarter[2] !== undefined) inYear = Number(quarter[2])
    else if (direction === "future" && asked < current) inYear += 1
    else if (direction === "past" && asked > current) inYear -= 1
    return calendarDay(inYear, asked * 3, lastDayOf(inYear, asked * 3))
  }
  const mid = /^mid[- ]?([a-z]+)$/.exec(words)
  const midMonth = mid?.[1] === undefined ? undefined : MONTH_OF.get(mid[1])
  if (midMonth !== undefined) {
    const inYear = direction === "future" && midMonth < month ? year + 1 : direction === "past" && midMonth > month ? year - 1 : year
    return calendarDay(inYear, midMonth, 15)
  }
  return undefined
}

/** "The 21st": this month's, or the next month's when the day has passed and the phrase looks ahead, or the last's when it looks back. */
function nthOfMonth(nth: number, today: string, direction: DateDirection): string | "unclear" {
  const [year, month, date] = today.split("-").map(Number) as [number, number, number]
  const shift = direction === "future" && nth < date ? 1 : direction === "past" && nth > date ? -1 : 0
  const inYear = year + Math.floor((month - 1 + shift) / 12)
  const inMonth = ((month - 1 + shift + 12) % 12) + 1
  return nth >= 1 && nth <= lastDayOf(inYear, inMonth) ? calendarDay(inYear, inMonth, nth) : "unclear"
}

/**
 * A day of a month, or its end, with no year written, in whichever of this year and the two beside it puts it nearest today, as chrono
 * means to, and asked of the past last year's for one still to come: one already past is no due date, so it never moves ahead.
 */
function dayOfMonth(month: number, date: number | "end", today: string, direction: DateDirection): string | "unclear" {
  const [year = 0] = today.split("-").map(Number)
  const inYear = (candidate: number): [number, string][] => {
    const last = lastDayOf(candidate, month)
    return date === "end" || date <= last ? [[candidate, calendarDay(candidate, month, date === "end" ? last : date)]] : []
  }
  const from = Date.parse(`${today}T00:00:00.000Z`)
  const away = ([, day]: [number, string]): number => Math.abs(Date.parse(`${day}T00:00:00.000Z`) - from)
  // A stable sort keeps this year's on a tie, as chrono does.
  const [nearest] = [year, year + 1, year - 1].flatMap(inYear).sort((one, other) => away(one) - away(other))
  if (nearest === undefined) return "unclear"
  const [inNearest, day] = nearest
  if (direction === "future" || day <= today) return day
  return inYear(inNearest - 1)[0]?.[1] ?? "unclear"
}

/** A date in digits names one day only month first with a day above 12, or with day and month alike. */
function monthFirst(first: number, second: number): boolean {
  return first <= 12 && (second > 12 || second === first)
}

function calendarDay(year: number, month: number, date: number): string {
  return `${String(year).padStart(4, "0")}-${String(month).padStart(2, "0")}-${String(date).padStart(2, "0")}`
}

function addDays(day: string, days: number): string {
  return new Date(Date.parse(`${day}T00:00:00.000Z`) + days * DAY_MS).toISOString().slice(0, 10)
}

/** Monday 1 to Sunday 7. */
function weekdayOf(day: string): number {
  return ((new Date(Date.parse(`${day}T00:00:00.000Z`)).getUTCDay() + 6) % 7) + 1
}

function lastDayOf(year: number, month: number): number {
  return new Date(Date.UTC(year, month, 0)).getUTCDate()
}
