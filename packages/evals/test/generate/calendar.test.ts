import { seededRandom } from "@kuroko/core/bench"
import { describe, expect, test } from "vitest"
import { calendarFrom, dayWithYear, dayWordings, isWeekday, weekdayFrom, weekdaysIn } from "../../src/generate/calendar"
import { drawFrom } from "../../src/generate/draw"

// A Monday, as every world's first day is.
const START = "2026-08-03T00:00:00.000Z"

function calendar() {
  return calendarFrom(START, drawFrom(seededRandom(7)))
}

describe("the days of a world", () => {
  test("are counted from its first day, a Monday, and the sixth and seventh of every week are no working days", () => {
    expect([0, 1, 4, 5, 6, 7, 12, 13, 14].map(isWeekday)).toEqual([true, true, true, false, false, true, false, false, true])
    expect(weekdaysIn(3, 8)).toEqual([3, 4, 7, 8])
    expect(weekdaysIn(5, 6)).toEqual([])
    expect([4, 5, 6, 7].map(weekdayFrom)).toEqual([4, 7, 7, 7])
  })

  test("have the calendar day their number gives, across the end of a month", () => {
    expect([0, 27, 28, 29, 83].map((day) => calendar().date(day))).toEqual([
      "2026-08-03",
      "2026-08-30",
      "2026-08-31",
      "2026-09-01",
      "2026-10-25"
    ])
    expect(calendar().dayOf("2026-09-01T23:59:59.999Z")).toBe(29)
    expect(calendar().moment(1, 14 * 60, 1_500)).toBe("2026-08-04T14:00:01.500Z")
  })

  test("give out moments that go forward within a day, no two alike, the first of them in the morning", () => {
    const days = calendar()
    const moments = Array.from({ length: 30 }, () => days.next(2, 1, 5))

    expect(moments).toEqual([...new Set(moments)].sort())
    expect(moments[0]?.slice(0, 10)).toBe("2026-08-05")
    expect((moments[0] ?? "") >= "2026-08-05T09:00:00.000Z" && (moments[0] ?? "") <= "2026-08-05T11:30:00.000Z").toBe(true)
  })

  test("give out late moments from half past three, half a minute past the minute, after everything the day gave out before", () => {
    const days = calendar()
    const morning = days.next(3, 1, 5)

    expect(morning < "2026-08-06T12:00:00.000Z").toBe(true)
    expect(days.late(3, 10, 10)).toBe("2026-08-06T15:30:30.000Z")
    expect(days.late(3, 10, 10)).toBe("2026-08-06T15:40:30.000Z")
    // A day whose other moments have gone past the late ones gives the next late moment after them.
    const afternoon = Array.from({ length: 4 }, () => days.next(3, 120, 120)).at(-1) ?? ""
    expect(days.late(3, 10, 10)).toBe(
      `${afternoon.slice(0, 17)}30.000Z`.replace(/T(\d\d):(\d\d)/, (_, hour: string, minute: string) => {
        const minutes = Number(hour) * 60 + Number(minute) + 10
        return `T${String(Math.floor(minutes / 60)).padStart(2, "0")}:${String(minutes % 60).padStart(2, "0")}`
      })
    )
  })

  test("refuse a day that is full", () => {
    const days = calendar()
    days.next(3, 1, 5)

    expect(() => days.next(3, 900, 900)).toThrow("day 3 of the world holds more than fits before midnight")
    expect(() => days.late(4, 1_500, 1_500)).toThrow("day 4 of the world holds more than fits before midnight")
  })
})

describe("a calendar day in words", () => {
  test("names its month and its day in every wording", () => {
    expect(dayWordings("2026-09-01")).toEqual(["Sep 1", "September 1", "the 1st of September", "1 September", "2026-09-01"])
    expect(
      ["2026-10-02", "2026-10-03", "2026-10-11", "2026-10-12", "2026-10-13", "2026-10-22", "2026-10-23", "2026-10-30"].map(
        (date) => dayWordings(date)[2]
      )
    ).toEqual([
      "the 2nd of October",
      "the 3rd of October",
      "the 11th of October",
      "the 12th of October",
      "the 13th of October",
      "the 22nd of October",
      "the 23rd of October",
      "the 30th of October"
    ])
    expect(dayWithYear("2026-09-14")).toBe("September 14, 2026")
  })
})
