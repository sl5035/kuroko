import { describe, expect, it } from "vitest"
import {
  byDay,
  dayInWords,
  deletionInWords,
  lengthInWords,
  linesInWords,
  pastMeetings,
  timeOfDay,
  type Meeting
} from "../src/renderer/lib/meetings"

/** A moment by this machine's clock, as the core writes one: the helpers read the day and the hour by that clock. */
function at(year: number, month: number, day: number, hour = 9, minute = 0): string {
  return new Date(year, month - 1, day, hour, minute).toISOString()
}

function meeting(meetingId: string, startedAt: string, more: Partial<Meeting> = {}): Meeting {
  return { meetingId, title: null, startedAt, endedAt: null, status: "finished", keep: true, lines: 0, ...more }
}

describe("how long a meeting ran, in words", () => {
  const ran = (ms: number): string | null => {
    const startedAt = "2026-12-05T14:00:00.000Z"
    return lengthInWords({ startedAt, endedAt: new Date(Date.parse(startedAt) + ms).toISOString() })
  }

  it("is in seconds under a minute, in minutes under an hour, and in hours with minutes from there", () => {
    expect(ran(45_000)).toBe("45 seconds")
    expect(ran(59_999)).toBe("59 seconds")
    expect(ran(60_000)).toBe("1 minute")
    expect(ran(12 * 60_000 + 30_000)).toBe("12 minutes")
    expect(ran(60 * 60_000)).toBe("1 hour")
    expect(ran(65 * 60_000)).toBe("1 hour 5 minutes")
  })

  it("is not given for a meeting that was cut off, whose end nobody recorded", () => {
    expect(lengthInWords({ startedAt: "2026-12-05T14:00:00.000Z", endedAt: null })).toBeNull()
  })
})

describe("how many lines a meeting holds, in words", () => {
  it("says none, one or how many", () => {
    expect([0, 1, 2, 340].map(linesInWords)).toEqual(["No lines", "1 line", "2 lines", "340 lines"])
  })
})

describe("the day a meeting began on", () => {
  const now = new Date(2026, 11, 5, 15, 30)

  it("is today or yesterday by name, by the calendar and not by the hours between", () => {
    expect(dayInWords(new Date(2026, 11, 5, 0, 5), now)).toBe("Today")
    expect(dayInWords(new Date(2026, 11, 4, 23, 55), now)).toBe("Yesterday")
    // Less than a day before now, and the day before yesterday all the same.
    expect(dayInWords(new Date(2026, 11, 3, 23, 59), new Date(2026, 11, 5, 0, 1))).toBe("Thursday, December 3")
  })

  it("is an earlier day by its date, with the year when that is another", () => {
    expect(dayInWords(new Date(2026, 11, 3, 9, 0), now)).toBe("Thursday, December 3")
    expect(dayInWords(new Date(2025, 11, 28, 9, 0), now)).toBe("Sunday, December 28, 2025")
  })

  it("has its hour and minute by the same clock", () => {
    expect(timeOfDay(at(2026, 12, 5, 9, 2))).toMatch(/^9:02\sAM$/)
    expect(timeOfDay(at(2026, 12, 5, 16, 40))).toMatch(/^4:40\sPM$/)
  })
})

describe("meetings by day", () => {
  const now = new Date(2026, 11, 5, 15, 30)

  it("are grouped under the day each began on, the days and the meetings of each newest first as they came", () => {
    const listed = [
      meeting("e", at(2026, 12, 5, 14)),
      meeting("d", at(2026, 12, 5, 9)),
      meeting("c", at(2026, 12, 4, 17)),
      meeting("b", at(2026, 12, 1, 10)),
      meeting("a", at(2025, 12, 28, 10))
    ]
    const grouped = byDay(listed, now).map(({ label, meetings }) => [label, meetings.map(({ meetingId }) => meetingId)])
    expect(grouped).toEqual([
      ["Today", ["e", "d"]],
      ["Yesterday", ["c"]],
      ["Tuesday, December 1", ["b"]],
      ["Sunday, December 28, 2025", ["a"]]
    ])
  })

  it("are no days at all when there are none", () => {
    expect(byDay([], now)).toEqual([])
  })
})

describe("the meetings the list shows", () => {
  // The one in session is the panel's to show. A meeting that is not kept is listed by the core only while it runs.
  it("are the ones that are over: finished, or cut off", () => {
    const listed = [
      meeting("running", at(2026, 12, 5, 15), { status: "live", keep: false }),
      meeting("paused", at(2026, 12, 5, 14), { status: "paused" }),
      meeting("cutOff", at(2026, 12, 5, 12), { status: "interrupted" }),
      meeting("done", at(2026, 12, 5, 9), { status: "finished", endedAt: at(2026, 12, 5, 10) })
    ]
    expect(pastMeetings(listed).map(({ meetingId }) => meetingId)).toEqual(["cutOff", "done"])
  })
})

describe("what a window says before it deletes a meeting", () => {
  // The core erases the lines from the database it has open. The backups made before still hold them until the core replaces them.
  it("is where the lines are erased, which backups still hold them, and when Kuroko replaces those", () => {
    const said = deletionInWords()
    expect(said).toBe(
      "Delete this meeting? Its lines are erased from Kuroko's database and from search. Kuroko's backups made before now still hold them until it replaces those backups: within the hour while it runs and no meeting is live, and in a second backup folder, if you named one, the next time Kuroko can reach it."
    )
    expect(said).not.toMatch(/for good/)
  })
})
