import { afterEach, describe, expect, test, vi } from "vitest"
import { resolveDatePhrase, type DateDirection, type DatePhraseContext, type DateReading } from "../../src/ledger/dates"
import { dayBounds } from "../../src/platform/clock"
import { FIFTH_PHRASES, FOURTH_PHRASES, REPORT_PHRASES, SECOND_PASS_PHRASES, THIRD_PHRASES, type PhraseGroup } from "./datePhrases"

/** When and where a phrase is said. */
type Moment = Pick<DatePhraseContext, "at" | "timeZone">

const NEW_YORK = "America/New_York"
const MONDAY: Moment = { at: Date.parse("2026-11-02T14:00:00.000Z"), timeZone: NEW_YORK }
const WEDNESDAY: Moment = { at: Date.parse("2026-11-04T15:00:00.000Z"), timeZone: NEW_YORK }
const FRIDAY: Moment = { at: Date.parse("2026-11-06T15:00:00.000Z"), timeZone: NEW_YORK }
const SATURDAY: Moment = { at: Date.parse("2026-11-07T15:00:00.000Z"), timeZone: NEW_YORK }
const SUNDAY: Moment = { at: Date.parse("2026-11-08T15:00:00.000Z"), timeZone: NEW_YORK }
// 16:00 on the last day of the year, in London: the next day is in the next year.
const NEW_YEARS_EVE: Moment = { at: Date.parse("2026-12-31T16:00:00.000Z"), timeZone: "Europe/London" }
// A Monday early in the next year, in New York: the month and the quarter before it are in the year before.
const EARLY_JANUARY: Moment = { at: Date.parse("2027-01-04T15:00:00.000Z"), timeZone: NEW_YORK }

const SPAN: DateReading = { kind: "no-day", why: "span" }
const OTHER_SIDE: DateReading = { kind: "no-day", why: "other-side" }
const UNCLEAR: DateReading = { kind: "no-day", why: "unclear" }
const UNREAD: DateReading = { kind: "unread" }

/** What the resolver makes of a phrase said at a moment, looking ahead unless it is asked of the past. */
function read(phrase: string, moment: Moment, direction: DateDirection = "future"): DateReading {
  return resolveDatePhrase(phrase, { ...moment, direction })
}

/** The reading of one calendar day. */
function day(date: string): DateReading {
  return { kind: "day", day: date }
}

/** The moment of an ISO instant, in New York unless another zone is named. */
function said(instant: string, timeZone = NEW_YORK): Moment {
  return { at: Date.parse(instant), timeZone }
}

/** Phrases said at one moment and read looking one way, each beside the reading it must get. */
interface Readings {
  moment: Moment
  direction: DateDirection
  phrases: readonly (readonly [phrase: string, reading: DateReading])[]
}

/** Phrases read looking ahead. */
function ahead(moment: Moment, phrases: Readings["phrases"]): Readings {
  return { moment, direction: "future", phrases }
}

/** Phrases asked of the past. */
function back(moment: Moment, phrases: Readings["phrases"]): Readings {
  return { moment, direction: "past", phrases }
}

/** Expects each phrase to get its reading. */
function expectReadings(groups: readonly Readings[]): void {
  for (const { moment, direction, phrases } of groups) {
    const where = `${new Date(moment.at).toISOString()} in ${moment.timeZone}, ${direction}`
    for (const [phrase, reading] of phrases) expect(read(phrase, moment, direction), `${phrase} (${where})`).toEqual(reading)
  }
}

/** What the resolver makes of each phrase, in order. */
function readingsOf(groups: readonly Readings[]): DateReading[] {
  return groups.flatMap(({ moment, direction, phrases }) => phrases.map(([phrase]) => read(phrase, moment, direction)))
}

/** Expects each day given to be one `dayBounds` takes, which throws on any other. */
function expectBounded(readings: readonly DateReading[]): void {
  for (const reading of readings) if (reading.kind === "day") expect(() => dayBounds(reading.day, "UTC"), reading.day).not.toThrow()
}

/** A Date that throws on a read of the clock, and makes every other date as Date does. */
class NoClock extends Date {
  // chrono makes a date of a year, a month and a day as well as of an instant: every argument goes on.
  constructor(...args: [number] | []) {
    if (args.length === 0) throw new Error("read the clock")
    super(...args)
  }

  static override now(): number {
    throw new Error("read the clock")
  }
}

/** What a phrase of the lists wants: a day, null where it names none, "*" where it has two readings, or answers each right. */
type Want = PhraseGroup["cases"][number][1]

/** A phrase of the lists beside its group's label, what it wants, and what the resolver makes of it. */
interface ListReading {
  phrase: string
  label: string
  want: Want
  reading: DateReading
}

/** Each phrase of a list read at its group's moment, in its zone and looking its way. */
function readList(groups: readonly PhraseGroup[]): ListReading[] {
  return groups.flatMap(({ label, at, timeZone, direction, cases }) =>
    cases.map(([phrase, want]) => ({
      phrase,
      label,
      want,
      reading: resolveDatePhrase(phrase, { at: Date.parse(at), timeZone, direction })
    }))
  )
}

/** The answers that are each right for a want: none where the words have two readings, so that any day given them is wrong. */
function rightAnswers(want: Want): readonly (string | null)[] {
  if (want === "*") return []
  return typeof want === "string" || want === null ? [want] : want
}

/** Each phrase of a list given a day it does not want, with its group and that day. */
function wrongDates(groups: readonly PhraseGroup[]): string[] {
  return readList(groups).flatMap(({ phrase, label, want, reading }) =>
    reading.kind === "day" && !rightAnswers(want).includes(reading.day) ? [`${phrase} (${label}): ${reading.day}`] : []
  )
}

/** How many phrases of a list get a day they want, no day where none is meant, and no day where the words have two readings. */
function countsOf(groups: readonly PhraseGroup[]): { dayWanted: number; noDayMeant: number; noDayForTwoReadings: number } {
  const readings = readList(groups)
  const noDay = readings.filter(({ reading }) => reading.kind !== "day")
  return {
    dayWanted: readings.filter(({ want, reading }) => reading.kind === "day" && rightAnswers(want).includes(reading.day)).length,
    noDayMeant: noDay.filter(({ want }) => rightAnswers(want).includes(null)).length,
    noDayForTwoReadings: noDay.filter(({ want }) => want === "*").length
  }
}

describe("resolveDatePhrase, by the table", () => {
  test("reads the end of the week as that week's Friday, and on a weekend as unclear", () => {
    expect(read("EOW", MONDAY)).toEqual(day("2026-11-06"))
    expect(read("EOW", WEDNESDAY)).toEqual(day("2026-11-06"))
    expect(read("EOW", FRIDAY)).toEqual(day("2026-11-06"))
    expect(read("EOW", SATURDAY)).toEqual(UNCLEAR)
    expect(read("EOW", SUNDAY)).toEqual(UNCLEAR)
    expect(read("by the end of the week", WEDNESDAY)).toEqual(day("2026-11-06"))
    for (const phrase of ["end of week", "end of this week"]) {
      expect(read(phrase, WEDNESDAY), phrase).toEqual(day("2026-11-06"))
    }
  })

  test("reads next week's end and start from a week that begins on Monday", () => {
    expect(read("end of next week", WEDNESDAY)).toEqual(day("2026-11-13"))
    expect(read("end of next week", SATURDAY)).toEqual(day("2026-11-13"))
    expect(read("end of next week", SUNDAY)).toEqual(day("2026-11-13"))
    expect(read("early next week", WEDNESDAY)).toEqual(day("2026-11-09"))
    expect(read("early next week", SUNDAY)).toEqual(day("2026-11-09"))
    expect(read("the end of next week", WEDNESDAY)).toEqual(day("2026-11-13"))
    for (const phrase of ["start of next week", "the beginning of next week"]) {
      expect(read(phrase, WEDNESDAY), phrase).toEqual(day("2026-11-09"))
    }
  })

  test("reads the end of the month, of the next month and of the year", () => {
    expect(read("end of the month", WEDNESDAY)).toEqual(day("2026-11-30"))
    expect(read("the last day of the month", WEDNESDAY)).toEqual(day("2026-11-30"))
    expect(read("by the last day of the month", WEDNESDAY)).toEqual(day("2026-11-30"))
    expect(read("end of next month", WEDNESDAY)).toEqual(day("2026-12-31"))
    expect(read("end of the year", WEDNESDAY)).toEqual(day("2026-12-31"))
    expect(read("EOM", NEW_YEARS_EVE)).toEqual(day("2026-12-31"))
    expect(read("end of next month", NEW_YEARS_EVE)).toEqual(day("2027-01-31"))
    expect(read("EOY", NEW_YEARS_EVE)).toEqual(day("2026-12-31"))
    for (const phrase of ["end of month", "end of this month", "the last day of this month", "month end", "month-end"]) {
      expect(read(phrase, WEDNESDAY), phrase).toEqual(day("2026-11-30"))
    }
    for (const phrase of ["end of year", "end of this year", "year end", "year-end"]) {
      expect(read(phrase, WEDNESDAY), phrase).toEqual(day("2026-12-31"))
    }
  })

  test("reads the end of the day and the parts of today as today", () => {
    const phrases = ["EOD", "COB", "end of day", "the end of the day", "close of business", "later today", "this morning", "this afternoon"]
    for (const phrase of [...phrases, "this evening"]) {
      expect(read(phrase, WEDNESDAY), phrase).toEqual(day("2026-11-04"))
    }
  })

  test("reads the 21st on the side asked", () => {
    expect(read("the 21st", WEDNESDAY)).toEqual(day("2026-11-21"))
    expect(read("the 4th", WEDNESDAY)).toEqual(day("2026-11-04"))
    expect(read("the 3rd", WEDNESDAY)).toEqual(day("2026-12-03"))
    expect(read("the first", WEDNESDAY)).toEqual(day("2026-12-01"))
    expect(read("the 21st", WEDNESDAY, "past")).toEqual(day("2026-10-21"))
    expect(read("the 4th", WEDNESDAY, "past")).toEqual(day("2026-11-04"))
    expect(read("the 1st", WEDNESDAY, "past")).toEqual(day("2026-11-01"))
    expect(read("the 31st", WEDNESDAY)).toEqual(UNCLEAR)
    expect(read("the 0th", WEDNESDAY)).toEqual(UNCLEAR)
    expect(read("the 32nd", WEDNESDAY)).toEqual(UNCLEAR)
    expect(read("the 2nd", NEW_YEARS_EVE)).toEqual(day("2027-01-02"))
    expect(read("21st", WEDNESDAY)).toEqual(day("2026-11-21"))
    expect(read("the 21st", EARLY_JANUARY, "past")).toEqual(day("2026-12-21"))
  })

  test("reads a quarter as its last day, in a year that begins in January", () => {
    expect(read("Q4", WEDNESDAY)).toEqual(day("2026-12-31"))
    expect(read("end of Q1", WEDNESDAY)).toEqual(day("2027-03-31"))
    expect(read("by Q1", WEDNESDAY)).toEqual(day("2027-03-31"))
    expect(read("Q3", WEDNESDAY)).toEqual(day("2027-09-30"))
    expect(read("the quarter", WEDNESDAY)).toEqual(day("2026-12-31"))
    expect(read("Q2 2027", WEDNESDAY)).toEqual(day("2027-06-30"))
    expect(read("Q3", WEDNESDAY, "past")).toEqual(day("2026-09-30"))
    expect(read("in Q3", WEDNESDAY, "past")).toEqual(day("2026-09-30"))
    expect(read("Q4", WEDNESDAY, "past")).toEqual(OTHER_SIDE)
    expect(read("Q1", NEW_YEARS_EVE, "past")).toEqual(day("2026-03-31"))
    expect(read("this quarter", WEDNESDAY)).toEqual(day("2026-12-31"))
    expect(read("by the end of the quarter", WEDNESDAY)).toEqual(day("2026-12-31"))
    expect(read("the quarter", NEW_YEARS_EVE)).toEqual(day("2026-12-31"))
    expect(read("Q2", EARLY_JANUARY, "past")).toEqual(day("2026-06-30"))
    // A year written is never moved, where the side asked would move a quarter of no written year.
    expect(read("Q4 2027", WEDNESDAY)).toEqual(day("2027-12-31"))
    expect(read("Q2 2026", WEDNESDAY)).toEqual(OTHER_SIDE)
    expect(read("Q2 2026", EARLY_JANUARY, "past")).toEqual(day("2026-06-30"))
    // The calendar's days begin in the year 1, and the days the clock can bound end on 9999-12-29.
    expect(read("Q1 0000", WEDNESDAY, "past")).toEqual(UNCLEAR)
    expect(read("Q1 0001", WEDNESDAY, "past")).toEqual(day("0001-03-31"))
    expect(read("Q3 9999", WEDNESDAY)).toEqual(day("9999-09-30"))
    expect(read("Q4 9999", WEDNESDAY)).toEqual(UNCLEAR)
  })

  test("reads the middle of a month as its 15th", () => {
    expect(read("mid-December", MONDAY)).toEqual(day("2026-12-15"))
    expect(read("mid-Nov", MONDAY)).toEqual(day("2026-11-15"))
    expect(read("mid October", MONDAY)).toEqual(day("2027-10-15"))
    expect(read("mid-October", MONDAY, "past")).toEqual(day("2026-10-15"))
    expect(read("mid-December", MONDAY, "past")).toEqual(day("2025-12-15"))
    expect(read("midJanuary", MONDAY)).toEqual(day("2027-01-15"))
    expect(read("mid-Sept", MONDAY)).toEqual(day("2027-09-15"))
    expect(read("mid-November", MONDAY, "past")).toEqual(OTHER_SIDE)
  })

  test("reads two days on and two days back", () => {
    expect(read("the day after tomorrow", WEDNESDAY)).toEqual(day("2026-11-06"))
    expect(read("day before yesterday", WEDNESDAY, "past")).toEqual(day("2026-11-02"))
    expect(read("day after tomorrow", WEDNESDAY)).toEqual(day("2026-11-06"))
  })

  test("refuses words that point to the other side, before chrono reads them", () => {
    const behind = ["last Friday", "two weeks ago", "yesterday", "the day before yesterday", "the past week"]
    // Side words are read before a weekend, which would be a span.
    for (const phrase of [...behind, "the previous Friday", "earlier this week", "over the past eighteen months", "last weekend"]) {
      expect(read(phrase, WEDNESDAY), phrase).toEqual(OTHER_SIDE)
    }
    const ahead = ["next Monday", "tomorrow", "in 3 days", "end of next week", "next weekend"]
    for (const phrase of [...ahead, "the coming week", "a week from now", "later this week", "in 2 weeks", "in a month", "in two years"]) {
      expect(read(phrase, WEDNESDAY, "past"), phrase).toEqual(OTHER_SIDE)
    }
    expect(read("later today", WEDNESDAY, "past")).toEqual(day("2026-11-04"))
  })

  test("reads a weekend as no day", () => {
    for (const phrase of ["this weekend", "over the weekend", "weekends"]) {
      expect(read(phrase, WEDNESDAY), phrase).toEqual(SPAN)
    }
  })

  test("reads midnight as no day", () => {
    for (const phrase of ["midnight", "by midnight tonight", "midnight Friday", "by half past midnight"]) {
      expect(read(phrase, WEDNESDAY), phrase).toEqual(UNCLEAR)
    }
  })

  test("reads a count or a pointer with a unit of time as no day", () => {
    const phrases = [
      ...["30 days", "two weeks", "next week", "the week", "this month", "next quarter", "a few days", "in a few days"],
      ...["in several days", "a couple of weeks", "48 hours", "in 48 hours", "half a day", "a day or two", "a week or so", "the second"]
    ]
    const numbers = ["one", "two", "three", "four", "five", "six", "seven", "eight", "nine", "ten", "eleven", "twelve"]
    const counts = numbers.map((number) => `${number} months`)
    const more = ["within 2 weeks", "for a fortnight", "over the coming months", "some weeks", "many years", "an hour", "a few minutes"]
    const after = ["a month from now", "a year from today", "two hours later", "in 3 months", "10 seconds"]
    for (const phrase of [...phrases, ...counts, ...more, ...after]) {
      expect(read(phrase, WEDNESDAY), phrase).toEqual(SPAN)
    }
    for (const phrase of ["the last few weeks", "the past month", "the previous quarter", "a month ago", "3 months ago"]) {
      expect(read(phrase, WEDNESDAY, "past"), phrase).toEqual(SPAN)
    }
  })

  test('takes lead words off, in any case, and "in" from the table only', () => {
    expect(read("due on the 21st", WEDNESDAY)).toEqual(day("2026-11-21"))
    expect(read("No later than EOM", WEDNESDAY)).toEqual(day("2026-11-30"))
    expect(read("BY EOD", WEDNESDAY)).toEqual(day("2026-11-04"))
    expect(read("as of the 1st", WEDNESDAY, "past")).toEqual(day("2026-11-01"))
    expect(read("in Q3", WEDNESDAY, "past")).toEqual(day("2026-09-30"))
    expect(read("before EOW", WEDNESDAY)).toEqual(day("2026-11-06"))
    expect(read("Until the 21st", WEDNESDAY)).toEqual(day("2026-11-21"))
    expect(read("till EOM", WEDNESDAY)).toEqual(day("2026-11-30"))
    expect(read("starting from Q1", WEDNESDAY)).toEqual(day("2027-03-31"))
    expect(read("since the 1st", WEDNESDAY, "past")).toEqual(day("2026-11-01"))
  })

  test("reads the day it was said on in the zone it is handed", () => {
    const at = Date.parse("2026-11-05T03:30:00.000Z")
    expect(read("EOD", { at, timeZone: NEW_YORK })).toEqual(day("2026-11-04"))
    expect(read("EOD", { at, timeZone: "UTC" })).toEqual(day("2026-11-05"))
    expect(read("EOD", { at: Date.parse("2026-04-01T18:45:00.000Z"), timeZone: "Asia/Kolkata" })).toEqual(day("2026-04-02"))
    // A day begins at its first instant, midnight in New York, and not a millisecond before.
    expect(read("EOD", { at: Date.parse("2026-11-04T05:00:00.000Z"), timeZone: NEW_YORK })).toEqual(day("2026-11-04"))
    expect(read("EOD", { at: Date.parse("2026-11-04T04:59:59.999Z"), timeZone: NEW_YORK })).toEqual(day("2026-11-03"))
  })

  test("reads a phrase of 80 characters, and leaves one of 81 unread", () => {
    const eighty = `${"by ".repeat(24)}the 21st`
    const eightyOne = `due ${"by ".repeat(23)}the 21st`
    expect([eighty.length, eightyOne.length]).toEqual([80, 81])
    expect(read(eighty, WEDNESDAY)).toEqual(day("2026-11-21"))
    expect(read(eightyOne, WEDNESDAY)).toEqual(UNREAD)
    expect(read(`${eighty}?`, WEDNESDAY)).toEqual(day("2026-11-21"))
    // White space is collapsed and final marks dropped before the count.
    const marked = [".", ",", "!", ";", ":", "?!"].map((mark) => `${eighty}${mark}`)
    for (const phrase of [`  ${eighty}\n`, `${"by \t".repeat(24)}the 21st`, ...marked]) {
      expect(read(phrase, WEDNESDAY), phrase).toEqual(day("2026-11-21"))
    }
  })

  // A model writes the phrase, and its final marks go before the count: a pattern tried at each mark of a run took seconds on this.
  test("leaves a phrase of 100,000 marks before a word unread at once", { timeout: 1000 }, () => {
    expect(read(`${".".repeat(100_000)}x`, WEDNESDAY)).toEqual(UNREAD)
  })

  test("leaves what it does not know unread", () => {
    const phrases = ["", "Friday at half past three", "tomorrow at half past nine"]
    for (const phrase of phrases) {
      expect(read(phrase, WEDNESDAY), phrase).toEqual(UNREAD)
    }
  })

  test("throws for a zone that does not exist", () => {
    expect(() => read("EOD", { at: WEDNESDAY.at, timeZone: "Mars/Olympus" })).toThrow(RangeError)
  })
})

describe("resolveDatePhrase, through chrono", () => {
  // Kept apart from the tests, so that the last one can read every phrase again with no clock.
  const READINGS = {
    plainDays: [
      ahead(WEDNESDAY, [
        ["by Friday", day("2026-11-06")],
        ["next Tuesday", day("2026-11-10")],
        ["Nov 21", day("2026-11-21")],
        ["November 21st, 2026", day("2026-11-21")],
        ["2026-11-21", day("2026-11-21")],
        ["tomorrow", day("2026-11-05")],
        ["3pm on Thursday", day("2026-11-05")],
        ["Friday at 3:30", day("2026-11-06")],
        // The article stands outside chrono's match.
        ["the 9th of November", day("2026-11-09")]
      ])
    ],
    readInPart: [
      ahead(WEDNESDAY, [
        // chrono reads only the weekday or "tomorrow" of each, or gives two results.
        ["Friday the 13th", UNREAD],
        ["a week from Tuesday", UNREAD],
        ["next week Friday", UNREAD],
        ["Friday or Monday", UNREAD],
        ["we'll ship by Friday", UNREAD],
        ["Friday at half past three", UNREAD],
        ["tomorrow at half past nine", UNREAD],
        // "Past" before an hour in digits tells the time too, and a count from today is left to chrono, which reads it in part.
        ["Friday at half past 3", UNREAD],
        ["3 days from today", UNREAD],
        // The same words read whole are days.
        ["Friday", day("2026-11-06")],
        ["Nov 21", day("2026-11-21")]
      ])
    ],
    spans: [
      ahead(WEDNESDAY, [
        ["this week", SPAN],
        ["October", SPAN],
        ["noon", SPAN],
        ["Nov 9 to Nov 10", SPAN]
      ])
    ],
    counts: [
      ahead(WEDNESDAY, [
        ["in 2 weeks", day("2026-11-18")],
        ["in a week", day("2026-11-11")],
        ["in twelve days", day("2026-11-16")],
        ["3 days from now", day("2026-11-07")],
        ["a week from now", day("2026-11-11")],
        // Counts the words do not know, refused by chrono's own marks: one in hours, one of days.
        ["in 48hrs", SPAN],
        ["in 3d", SPAN]
      ]),
      back(WEDNESDAY, [
        ["two weeks ago", day("2026-10-21")],
        ["a week ago", day("2026-10-28")]
      ])
    ],
    digits: [
      ahead(WEDNESDAY, [
        ["11/13", day("2026-11-13")],
        ["11/12", UNCLEAR],
        ["12/12", day("2026-12-12")],
        ["13/11", UNCLEAR],
        ["24/7", UNCLEAR],
        ["11/21/2026", day("2026-11-21")],
        ["12/01/2026", UNCLEAR],
        ["12.11.2026", UNCLEAR],
        ["11.13.2026", day("2026-11-13")],
        // Dashes before a year, and a year of two digits.
        ["12-11-2026", UNCLEAR],
        ["11-13-2026", day("2026-11-13")],
        ["12/01/26", UNCLEAR],
        ["11/21/26", day("2026-11-21")],
        // 12 January and 1 December are both Tuesdays, 7 January and 1 July both Thursdays: the weekday cannot choose.
        ["Tuesday 1/12", UNCLEAR],
        ["Thursday 1/7", UNCLEAR],
        ["11/13 at 3pm", day("2026-11-13")],
        ["3pm 11/13", day("2026-11-13")],
        // A time.
        ["Friday at 3.10", day("2026-11-06")]
      ])
    ],
    weekdaysBesideDates: [
      ahead(WEDNESDAY, [
        ["Tuesday, November 10", day("2026-11-10")],
        ["Monday, November 10", UNCLEAR],
        // A Thursday this year.
        ["Friday, Oct 29", UNCLEAR],
        ["Wednesday, October 7", OTHER_SIDE],
        // chrono counts Sunday 0.
        ["Sunday, November 8", day("2026-11-08")]
      ]),
      back(WEDNESDAY, [
        // Their days of 2025 are a Sunday and a Thursday.
        ["Monday, November 9", UNCLEAR],
        ["Friday, Nov 13", UNCLEAR],
        ["Wednesday, December 31", day("2025-12-31")]
      ]),
      ahead(NEW_YEARS_EVE, [
        ["Monday, January 4", day("2027-01-04")],
        ["Wednesday, Dec 30", OTHER_SIDE]
      ])
    ],
    bareNumbers: [
      ahead(WEDNESDAY, [
        // The number may be a day of the month, as 13 November is a Friday, or an hour.
        ["Fri 13", UNCLEAR],
        ["Friday 13", UNCLEAR],
        ["Fri, 13", UNCLEAR],
        ["13 Friday", UNCLEAR],
        ["Thu 19", UNCLEAR],
        ["Fri 09", UNCLEAR],
        // chrono reads a weekday against a point or a colon as well.
        ["Fri.13", UNCLEAR],
        ["Fri:13", UNCLEAR],
        ["13.Fri", UNCLEAR],
        // Times, and a day of a month written whole.
        ["Fri at 13", day("2026-11-06")],
        ["at 13 Friday", day("2026-11-06")],
        ["Friday from 10", day("2026-11-06")],
        ["Fri 13:00", day("2026-11-06")],
        ["Friday 13.00", day("2026-11-06")],
        ["Fri.13:00", day("2026-11-06")],
        ["Fri.1pm", day("2026-11-06")],
        ["Friday 10 am", day("2026-11-06")],
        ["10 p.m. Friday", day("2026-11-06")],
        ["Friday 10 o'clock", day("2026-11-06")],
        ["Friday 10 in the morning", day("2026-11-06")],
        ["Friday 3 in the afternoon", day("2026-11-06")],
        ["Friday 10 at night", day("2026-11-06")],
        ["Fri 13 Nov", day("2026-11-13")]
      ]),
      back(WEDNESDAY, [
        ["Mon 19", UNCLEAR],
        ["19 Mon", UNCLEAR],
        ["Mon.19", UNCLEAR],
        ["Monday at 10", day("2026-11-02")]
      ])
    ],
    monthEnds: [
      ahead(WEDNESDAY, [
        // Behind "end of", chrono reads a number after a month's name as its year: 2026's end of November or the 26th, 2030's or the 30th.
        ["end of Nov 26", UNCLEAR],
        ["by end of Nov 30", UNCLEAR],
        ["end of Nov, 30", UNCLEAR],
        ["end of Nov.26", UNCLEAR],
        ["end of Nov26", UNCLEAR],
        ["end of Nov 26 at 1030 am", UNCLEAR],
        ["end of Nov 26 next year", UNCLEAR],
        // A year of four digits, and the time of a month's end.
        ["end of Feb 2027", day("2027-02-28")],
        ["end of 11/2026", day("2026-11-30")],
        ["end of Nov 2026 at 5pm", day("2026-11-30")],
        ["end of February at 5pm", day("2027-02-28")],
        ["end of the month at 5pm", day("2026-11-30")]
      ]),
      back(WEDNESDAY, [
        ["end of Jun 15", UNCLEAR],
        ["the last day of Jun 15", UNCLEAR],
        ["end of October at 5pm", day("2026-10-31")]
      ])
    ],
    weekdayWord: [
      ahead(WEDNESDAY, [
        // chrono reads Thursday, the working day after, and "next weekday" a week after that.
        ["weekday", UNREAD],
        ["next weekday", UNREAD],
        ["this weekday", UNREAD]
      ]),
      back(WEDNESDAY, [
        ["weekday", UNREAD],
        ["last weekday", UNREAD]
      ])
    ],
    lastNight: [
      back(WEDNESDAY, [
        ["last night", day("2026-11-03")],
        ["lastnight", day("2026-11-03")],
        // An hour of the night may fall after midnight, and chrono merges a weekday into the night it reads.
        ["last night at 11pm", UNREAD],
        ["11pm last night", UNREAD],
        ["Monday last night", UNREAD]
      ]),
      ahead(WEDNESDAY, [
        ["last night", OTHER_SIDE],
        ["lastnight", OTHER_SIDE]
      ])
    ],
    midnightHours: [
      ahead(WEDNESDAY, [
        // chrono reads each as the first instant of the day named, which a speaker may mean as the end of the day before.
        ["12am Friday", UNCLEAR],
        ["Friday at 12 am", UNCLEAR],
        ["by 12:00 am Friday", UNCLEAR],
        ["Friday at 00:00", UNCLEAR],
        ["0:00 Friday", UNCLEAR],
        ["12 a.m. Friday", UNCLEAR],
        ["Friday at 12:00 A.M.", UNCLEAR],
        ["12AM Friday", UNCLEAR],
        ["Friday 12.00am", UNCLEAR],
        ["Friday 00.00", UNCLEAR],
        ["Friday at 0.00", UNCLEAR],
        ["12am tonight", UNCLEAR],
        ["Friday at 12:01 am", day("2026-11-06")],
        ["Friday at 1am", day("2026-11-06")],
        ["12pm Friday", day("2026-11-06")],
        ["Friday at 12:00", day("2026-11-06")],
        ["Friday at 00:01", day("2026-11-06")],
        ["Friday at 10:00", day("2026-11-06")]
      ]),
      back(WEDNESDAY, [
        ["12am Monday", UNCLEAR],
        ["Monday at 1am", day("2026-11-02")]
      ])
    ],
    bareWeekdays: [
      ahead(WEDNESDAY, [
        // chrono's closest Tuesday is the day before.
        ["Tuesday", day("2026-11-10")],
        ["Thursday", day("2026-11-05")],
        ["this Monday", day("2026-11-09")]
      ]),
      back(WEDNESDAY, [
        ["Friday", day("2026-10-30")],
        ["Monday", day("2026-11-02")],
        ["this Monday", OTHER_SIDE]
      ])
    ],
    twoDays: [
      ahead(WEDNESDAY, [
        ["Wednesday", UNCLEAR],
        ["this Wednesday", UNCLEAR],
        ["next Thursday", UNCLEAR],
        ["next Friday", UNCLEAR],
        ["next Saturday", UNCLEAR],
        // A week starts on Monday, so this week's Sunday is still to come.
        ["next Sunday", UNCLEAR],
        ["next Wednesday", day("2026-11-11")],
        // The "next" is the week's.
        ["Friday next week", day("2026-11-13")]
      ]),
      back(WEDNESDAY, [
        ["Wednesday", UNCLEAR],
        ["last Monday", UNCLEAR],
        ["last Tuesday", UNCLEAR],
        ["last Friday", day("2026-10-30")],
        ["last Wednesday", day("2026-10-28")],
        // A "past" that points takes the weekday to another week, as "last" does.
        ["past Wednesday", day("2026-10-28")]
      ]),
      ahead(MONDAY, [
        ["as of Monday", UNCLEAR],
        ["next Wednesday", UNCLEAR]
      ]),
      ahead(FRIDAY, [["next Friday", day("2026-11-13")]])
    ],
    namedWeeks: [
      ahead(WEDNESDAY, [
        // chrono reads a week after the weekday as a word before it: "this" as the next such weekday, "last" as the last one.
        ["Monday this week", OTHER_SIDE],
        ["Monday, this week", OTHER_SIDE],
        ["Monday,this week", OTHER_SIDE],
        ["Monday thisweek", OTHER_SIDE],
        ["Monday this week at 3pm", OTHER_SIDE],
        ["3pm Monday this week", OTHER_SIDE],
        ["Thursday this week", day("2026-11-05")],
        ["Sunday this week", day("2026-11-08")],
        ["Monday next week", day("2026-11-09")],
        // Said on that weekday, the words hold no next, last or past: no day, as for "this Wednesday".
        ["Wednesday this week", UNCLEAR]
      ]),
      back(WEDNESDAY, [
        ["Monday last week", day("2026-10-26")],
        ["Tuesday of last week", day("2026-10-27")],
        ["Tuesday past week", day("2026-10-27")],
        ["Friday last week", day("2026-10-30")],
        ["Wednesday last week", day("2026-10-28")],
        ["Monday this week", day("2026-11-02")]
      ]),
      // A week starts on Monday, so the week said on a Sunday is the one that ends that day.
      ahead(SUNDAY, [
        ["Monday this week", OTHER_SIDE],
        ["Friday next week", day("2026-11-13")]
      ]),
      back(SUNDAY, [
        ["Friday last week", day("2026-10-30")],
        ["Monday this week", day("2026-11-02")]
      ])
    ],
    daysOfMonths: [
      ahead(WEDNESDAY, [
        ["Oct 5", OTHER_SIDE],
        ["Nov 3", OTHER_SIDE],
        ["Nov 4", day("2026-11-04")],
        // chrono's own nearest year.
        ["Feb 10", day("2027-02-10")]
      ]),
      back(WEDNESDAY, [
        ["December 1", day("2025-12-01")],
        ["Nov 21", day("2025-11-21")],
        ["Oct 5", day("2026-10-05")],
        ["Nov 4", day("2026-11-04")],
        // A year written is never moved.
        ["December 1, 2026", OTHER_SIDE]
      ]),
      ahead(said("2028-03-01T14:00:00.000Z"), [["Feb 29", OTHER_SIDE]]),
      ahead(said("2028-02-28T14:00:00.000Z"), [["Feb 29", day("2028-02-29")]]),
      // 2027 has no 29 February.
      back(said("2028-02-28T14:00:00.000Z"), [["Feb 29", UNCLEAR]]),
      // Said on the 1st, which a process west of UTC reads as the day before: there chrono took this year's April, already past.
      ahead(said("2026-11-01T15:00:00.000Z"), [
        ["Apr 15", day("2027-04-15")],
        ["4/15", day("2027-04-15")]
      ]),
      // A month's end moved a year back is the end of that year's month.
      back(said("2028-11-04T16:00:00.000Z"), [
        ["end of February", day("2028-02-29")],
        ["the last day of February", day("2028-02-29")]
      ]),
      // Half a year either way: this year's, as chrono takes a tie.
      ahead(said("2027-08-31T16:00:00.000Z"), [["Mar 1", OTHER_SIDE]])
    ],
    today: [
      ahead(NEW_YEARS_EVE, [
        ["Dec 31", day("2026-12-31")],
        ["12/31", day("2026-12-31")]
      ])
    ],
    nights: [
      ahead(said("2026-03-08T04:30:00.000Z"), [
        ["tomorrow", day("2026-03-08")],
        ["in two days", day("2026-03-09")]
      ]),
      ahead(said("2026-03-06T04:30:00.000Z"), [["in a week", day("2026-03-12")]]),
      ahead(said("2026-03-01T04:10:00.000Z"), [["in 10 days", day("2026-03-10")]]),
      ahead(said("2026-10-31T04:30:00.000Z"), [["in two days", day("2026-11-02")]]),
      ahead(said("2026-10-26T04:20:00.000Z"), [["in a week", day("2026-11-02")]]),
      ahead(said("2026-11-01T05:30:00.000Z"), [["tomorrow", day("2026-11-02")]]),
      // The hour that comes twice.
      ahead(said("2026-11-01T06:30:00.000Z"), [["tomorrow", day("2026-11-02")]])
    ],
    zones: [
      ahead(said("2026-11-05T03:30:00.000Z"), [["tomorrow", day("2026-11-05")]]),
      ahead(said("2026-11-05T03:30:00.000Z", "UTC"), [["tomorrow", day("2026-11-06")]]),
      ahead(said("2026-11-05T03:30:00.000Z", "Asia/Kolkata"), [["tomorrow", day("2026-11-06")]]),
      ahead(said("2026-11-05T03:30:00.000Z", "Pacific/Chatham"), [["tomorrow", day("2026-11-06")]])
    ],
    farYears: [
      back(WEDNESDAY, [
        ["Jan 1 500 BC", UNCLEAR],
        ["Jan 1 1 BC", UNCLEAR],
        ["300000 weeks ago", UNCLEAR],
        ["Jan 1 1 AD", day("0001-01-01")]
      ]),
      ahead(WEDNESDAY, [
        ["in 3000000 weeks", UNCLEAR],
        ["3000000 weeks from now", UNCLEAR],
        // Its year, 11609, came before 2026 when the days were compared as text.
        ["in 500000 weeks", UNCLEAR],
        ["Dec 29, 9999", day("9999-12-29")],
        ["Dec 30, 9999", UNCLEAR],
        ["Dec 31, 9999", UNCLEAR]
      ]),
      ahead(said("9999-12-28T12:00:00.000Z", "UTC"), [["tomorrow", day("9999-12-29")]]),
      ahead(said("9999-12-29T12:00:00.000Z", "UTC"), [["tomorrow", UNCLEAR]]),
      back(said("9999-12-30T12:00:00.000Z", "UTC"), [["yesterday", day("9999-12-29")]]),
      back(said("9999-12-31T12:00:00.000Z", "UTC"), [["yesterday", UNCLEAR]])
    ]
  } satisfies Record<string, readonly Readings[]>

  afterEach(() => {
    vi.unstubAllGlobals()
  })

  test("reads a plain day", () => {
    expectReadings(READINGS.plainDays)
  })

  test("leaves unread what chrono reads only in part or twice", () => {
    expectReadings(READINGS.readInPart)
  })

  test("reads no day in a span, a month or a time alone", () => {
    expectReadings(READINGS.spans)
  })

  test("reads a count of days or weeks as a day only after in, or before ago or from now", () => {
    expectReadings(READINGS.counts)
  })

  test("reads digits as a day only month first and with a day above 12, whatever stands beside them", () => {
    expectReadings(READINGS.digits)
  })

  test("refuses a weekday that contradicts its date, after any move of its year", () => {
    expectReadings(READINGS.weekdaysBesideDates)
  })

  test("reads a bare number beside a weekday as no day, since chrono reads an hour where a day of the month may be meant", () => {
    expectReadings(READINGS.bareNumbers)
  })

  test("reads a bare number after a month's end as no day, since chrono reads a year where a day of the month may be meant", () => {
    expectReadings(READINGS.monthEnds)
  })

  test("leaves the word weekday unread, which chrono reads as the working day next to today", () => {
    expectReadings(READINGS.weekdayWord)
  })

  test("reads last night as the day before, and leaves it unread beside an hour or a weekday, which chrono reads by the process's clock", () => {
    expectReadings(READINGS.lastNight)
  })

  test("reads midnight written as an hour, as 12am or 00:00, as no day, as the word, and the hours beside it as before", () => {
    expectReadings(READINGS.midnightHours)
  })

  test("moves a bare weekday a week to the side asked", () => {
    expectReadings(READINGS.bareWeekdays)
  })

  test("reads a weekday that names two days as no day", () => {
    expectReadings(READINGS.twoDays)
  })

  test("reads a weekday with a week after it as the day of that week, which chrono reads as the next or the last such weekday", () => {
    expectReadings(READINGS.namedWeeks)
  })

  test("moves a day of a month a year back only when asked of the past", () => {
    expectReadings(READINGS.daysOfMonths)
  })

  test("reads a day named for today as today, at any hour", () => {
    expectReadings(READINGS.today)
  })

  test("counts across a night the clocks change from the day it was said on", () => {
    expectReadings(READINGS.nights)
  })

  test("reads the same instant on each zone's own calendar", () => {
    expectReadings(READINGS.zones)
  })

  test("reads no day before 0001-01-01 or after 9999-12-29, the days the clock can bound", () => {
    expectReadings(READINGS.farYears)
  })

  test("gives only days the clock can bound in the far years", () => {
    expectBounded(readingsOf(READINGS.farYears))
  })

  test("never reads the clock", () => {
    const every = Object.values(READINGS).flat()
    const readings = readingsOf(every)
    vi.stubGlobal("Date", NoClock)

    expect(readingsOf(every)).toEqual(readings)
  })
})

describe("resolveDatePhrase on five lists", () => {
  const LISTS = [
    ["the 75 phrases chrono-node was tried on before it was chosen", REPORT_PHRASES],
    ["a second author's 240 phrases and seven nights the clocks change", SECOND_PASS_PHRASES],
    ["the third list", THIRD_PHRASES],
    ["the fourth list", FOURTH_PHRASES],
    ["the fifth list", FIFTH_PHRASES]
  ] as const
  const EVERY_GROUP = LISTS.flatMap(([, groups]) => groups)
  // chrono's arithmetic runs in the process's own zone: zones at both ends of the day, on half and quarter hours, north and south.
  const PROCESS_ZONES = [
    "UTC",
    "America/New_York",
    "Asia/Kolkata",
    "Pacific/Chatham",
    "America/Santiago",
    "Asia/Beirut",
    "Australia/Lord_Howe",
    "Pacific/Kiritimati",
    "Pacific/Pago_Pago",
    "America/St_Johns",
    "Europe/London",
    "Pacific/Auckland"
  ]

  afterEach(() => {
    vi.unstubAllEnvs()
    vi.unstubAllGlobals()
  })

  test.each(LISTS)("gives no wrong date on %s", (_, groups) => {
    expect(wrongDates(groups)).toEqual([])
  })

  // A resolver that gives no day passes the five tests above: exact counts hold it to the days it reads, and a change that reads
  // more updates them on purpose.
  test("gives the day wanted for 51, 113, 204, 132 and 86 phrases, no day where none is meant for 10, 73, 71, 36 and 24, and no day for each of the 2, 30, 26, 39 and 17 that have two readings", () => {
    expect(LISTS.map(([, groups]) => countsOf(groups))).toEqual([
      { dayWanted: 51, noDayMeant: 10, noDayForTwoReadings: 2 },
      { dayWanted: 113, noDayMeant: 73, noDayForTwoReadings: 30 },
      { dayWanted: 204, noDayMeant: 71, noDayForTwoReadings: 26 },
      { dayWanted: 132, noDayMeant: 36, noDayForTwoReadings: 39 },
      { dayWanted: 86, noDayMeant: 24, noDayForTwoReadings: 17 }
    ])
  })

  test("reads every phrase the same whatever zone the process runs in", () => {
    const seen = PROCESS_ZONES.map((zone) => {
      vi.stubEnv("TZ", zone)
      return { zone, local: Date.parse("2026-11-04T12:00:00"), readings: readList(EVERY_GROUP) }
    })

    // A local time with no offset is read in the process's zone, and London shares UTC's in November: eleven values prove it moved.
    expect(new Set(seen.map(({ local }) => local)).size).toBe(11)
    for (const { zone, readings } of seen) expect(readings, zone).toEqual(seen[0]?.readings)
  })

  test("gives only days the clock can bound on the five lists", () => {
    expectBounded(readList(EVERY_GROUP).map(({ reading }) => reading))
  })

  test("never reads the clock over the five lists", () => {
    const readings = readList(EVERY_GROUP)
    vi.stubGlobal("Date", NoClock)

    expect(readList(EVERY_GROUP)).toEqual(readings)
  })
})
