import { describe, expect, test } from "vitest"
import { resolveDatePhrase, type DateDirection, type DatePhraseContext, type DateReading } from "../../src/ledger/dates"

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
    for (const phrase of [...behind, "the previous Friday", "earlier this week", "over the past eighteen months"]) {
      expect(read(phrase, WEDNESDAY), phrase).toEqual(OTHER_SIDE)
    }
    const ahead = ["next Monday", "tomorrow", "in 3 days", "end of next week"]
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

  test("leaves what it does not know unread", () => {
    const phrases = [
      "Friday",
      "Nov 21",
      "",
      "in 2 weeks",
      "in a week",
      "3 days from now",
      "Friday at half past three",
      "tomorrow at half past nine"
    ]
    for (const phrase of phrases) {
      expect(read(phrase, WEDNESDAY), phrase).toEqual(UNREAD)
    }
    expect(read("a week ago", WEDNESDAY, "past")).toEqual(UNREAD)
  })

  test("throws for a zone that does not exist", () => {
    expect(() => read("EOD", { at: WEDNESDAY.at, timeZone: "Mars/Olympus" })).toThrow(RangeError)
  })
})
