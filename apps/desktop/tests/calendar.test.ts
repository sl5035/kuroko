import path from "node:path"
import { ERROR_CODES } from "@kuroko/protocol"
import { describe, expect, it } from "vitest"
import {
  asksCalendarAgain,
  briefSwitchInWords,
  calendarReadInWords,
  cueShown,
  cueSwitchInWords,
  eventTitle,
  matchChoices,
  matchFailureInWords,
  matchSlotShown,
  MOST_MATCH_CHOICES,
  NO_CALENDAR,
  startOptions,
  type CalendarMeeting,
  type CalendarView
} from "../src/renderer/lib/calendar"
import { failureInWords } from "../src/renderer/lib/unread"
import type { CoreEvent } from "../src/shared/ipc"
import { interfaceSource, shellSource, type SourceFile } from "./shellSource"

/** A moment by this machine's clock, as the core writes one: the toolbar reads the hour by that clock. */
function at(hour: number, minute = 0): string {
  return new Date(2026, 11, 10, hour, minute).toISOString()
}

function meeting(eventId: string, title: string, hour: number, minute = 0): CalendarMeeting {
  return { accountId: "acct-calendar", eventId, title, startsAt: at(hour, minute), endsAt: at(hour + 1, minute) }
}

const REVIEW = meeting("evt-review", "Billing migration review", 9)
const STANDUP = meeting("evt-standup", "Ledger standup", 9, 5)
const PLANNING = meeting("evt-planning", "Invoice export planning", 9, 10)
const RETRO = meeting("evt-retro", "Sprint retro", 9, 15)

const MEETING_EVENTS: CoreEvent[] = [
  { event: "calendar.changed", params: {} },
  { event: "session.state", params: { state: "live", meetingId: "m1", reason: "start" } },
  { event: "sources.changed", params: { accountIds: ["acct-calendar"] } },
  { event: "settings.changed", params: { keys: ["meeting.brief"] } },
  { event: "settings.changed", params: { keys: ["stt.keyterms", "meeting.cue"] } }
]

const OTHER_EVENTS: CoreEvent[] = [
  { event: "settings.changed", params: { keys: ["stt.keyterms"] } },
  {
    event: "answer.line",
    params: {
      answerId: "a1",
      line: {
        n: 1,
        kind: "headline",
        text: "Theo owns it.",
        citations: [1],
        screenOnly: false,
        general: false,
        meeting: false,
        state: "checking",
        reason: null,
        confirmed: false
      }
    }
  },
  { event: "suggestion.state", params: { chip: null, paused: true } },
  { event: "meetings.changed", params: { meetingId: "m1" } }
]

describe("what makes the toolbar ask for the calendar again", () => {
  it("is a change of the calendar, of the session, of the sources and of either of the calendar's switches", () => {
    expect(MEETING_EVENTS.map(asksCalendarAgain)).toEqual([true, true, true, true, true])
  })

  it("is no change of the key terms' switch alone, no line of an answer, no chip and no change of the meetings' list", () => {
    expect(OTHER_EVENTS.map(asksCalendarAgain)).toEqual([false, false, false, false])
  })
})

describe("the cue Listen is marked with", () => {
  const view: CalendarView = { ...NO_CALENDAR, cue: REVIEW }

  it("is the core's cue while no meeting is in session", () => {
    expect(cueShown(view, { state: "idle", waiting: false })).toBe(REVIEW)
  })

  it.each(["starting", "live", "paused", "finishing"] as const)("is none while a meeting is %s", (state) => {
    expect(cueShown(view, { state, waiting: false })).toBeNull()
  })

  // The shell carries the meeting on in the next core: a start asked for then would be a second meeting.
  it("is none while a meeting waits for a core, and none while the core gives no cue", () => {
    expect(cueShown(view, { state: "idle", waiting: true })).toBeNull()
    expect(cueShown(NO_CALENDAR, { state: "idle", waiting: false })).toBeNull()
  })
})

describe("what Listen asks the shell for", () => {
  it("is the cue's event, named by its account and its id and nothing more of it", () => {
    expect(startOptions(REVIEW, false)).toStrictEqual({ keep: true, event: { accountId: "acct-calendar", eventId: "evt-review" } })
    expect(startOptions(REVIEW, true)).toStrictEqual({ keep: false, event: { accountId: "acct-calendar", eventId: "evt-review" } })
  })

  it("is no event at all without a cue", () => {
    expect(startOptions(null, false)).toStrictEqual({ keep: true })
    expect(startOptions(null, true)).toStrictEqual({ keep: false })
  })
})

describe("a calendar meeting's title", () => {
  it("is the invitation's own, and words that say it has none for one with none", () => {
    expect(eventTitle(REVIEW)).toBe("Billing migration review")
    expect(eventTitle({ ...REVIEW, title: "" })).toBe("Untitled event")
  })
})

describe("whether the toolbar holds the slot of the meeting's event", () => {
  const BRIEF = { "meeting.brief": true, "meeting.cue": false }
  const CUE = { "meeting.brief": false, "meeting.cue": true }
  const NEITHER = { "meeting.brief": false, "meeting.cue": false }

  it.each(["starting", "live", "paused", "finishing"] as const)("is true while a meeting is %s and either switch is on", (state) => {
    expect(matchSlotShown(BRIEF, { state })).toBe(true)
    expect(matchSlotShown(CUE, { state })).toBe(true)
  })

  // The slot reads no view, so nothing the core says of the calendar adds or takes away a control.
  it("is false with both switches off, before the settings are read and while no meeting is in session", () => {
    expect(matchSlotShown(NEITHER, { state: "live" })).toBe(false)
    expect(matchSlotShown(null, { state: "live" })).toBe(false)
    expect(matchSlotShown(BRIEF, { state: "idle" })).toBe(false)
    expect(matchSlotShown(CUE, { state: "idle" })).toBe(false)
  })
})

describe("the menu that corrects the meeting's event", () => {
  const event = ({ accountId, eventId }: CalendarMeeting) => ({ accountId, eventId })

  it("lists the meetings the core offers, each with its title and the time it starts, then No event while the meeting is matched", () => {
    const choices = matchChoices({ cue: null, match: REVIEW, candidates: [STANDUP, PLANNING] })

    expect(choices.map((choice) => choice.event)).toStrictEqual([event(STANDUP), event(PLANNING), null])
    expect(choices.map((choice) => choice.label)).toEqual([
      expect.stringMatching(/^Ledger standup · 9:05\sAM$/),
      expect.stringMatching(/^Invoice export planning · 9:10\sAM$/),
      "No event"
    ])
  })

  it("offers no No event while the meeting is matched to none, and is empty with nothing to choose", () => {
    expect(matchChoices({ cue: null, match: null, candidates: [STANDUP] }).map((choice) => choice.event)).toStrictEqual([event(STANDUP)])
    expect(matchChoices(NO_CALENDAR)).toEqual([])
  })

  it("names an untitled meeting in words", () => {
    expect(matchChoices({ cue: null, match: null, candidates: [{ ...STANDUP, title: "" }] })[0].label).toMatch(
      /^Untitled event · 9:05\sAM$/
    )
  })

  // The toolbar's window is fitted to hold three of them and No event, and no more.
  it(`holds the nearest ${MOST_MATCH_CHOICES} of the meetings the core offers, and No event under them`, () => {
    const three = matchChoices({ cue: null, match: REVIEW, candidates: [STANDUP, PLANNING, RETRO] })
    const four = matchChoices({ cue: null, match: REVIEW, candidates: [STANDUP, PLANNING, RETRO, meeting("evt-late", "Late sync", 9, 20)] })

    expect(MOST_MATCH_CHOICES).toBe(3)
    expect(three.map((choice) => choice.event)).toStrictEqual([event(STANDUP), event(PLANNING), event(RETRO), null])
    expect(four.map((choice) => choice.event)).toStrictEqual([event(STANDUP), event(PLANNING), event(RETRO), null])
  })
})

describe("what the toolbar says of a correction the core refused", () => {
  it("says that the event is gone and to choose another, for not_found", () => {
    expect(matchFailureInWords({ code: "not_found" })).toBe("That event is no longer on your calendar. Choose another from the menu.")
  })

  it("says of any other code what the other windows say", () => {
    const others = ERROR_CODES.filter((code) => code !== "not_found")

    expect(others.map((code) => matchFailureInWords({ code }))).toEqual(others.map((code) => failureInWords({ code })))
  })
})

describe("the words of the Calendar section", () => {
  it("say what the brief sends to the answer model with each question of a matched meeting, and to the speech-to-text provider", () => {
    const said = briefSwitchInWords()

    expect(said).toBe(
      "While a meeting matched to an event of your Google calendar is in session, the answer model is sent, with each question of that meeting, the event's title, the names of the people invited and what the invitation names, as context it may not cite. With key terms on, the names of the people invited also go to your speech-to-text provider."
    )
    for (const named of ["the answer model", "the people invited", "speech-to-text provider"]) expect(said).toContain(named)
  })

  it("say of the cue when it marks Listen, and that only the user starts listening", () => {
    const said = cueSwitchInWords()

    expect(said).toBe(
      "From a minute before a meeting on your calendar starts until ten minutes after, a dot on Listen marks it, and Listen's tip names it. Kuroko starts listening only when you ask it to, with Listen or a shortcut you set."
    )
    expect(said).toMatch(/with Listen or a shortcut you set\.$/)
  })

  it("say when the calendar is read, that a read that failed leaves it unused, and that none is read with both switches off", () => {
    const said = calendarReadInWords()

    expect(said).toBe(
      "While either is on, Kuroko reads your Google calendar every five minutes, and uses none of it while the last read did not succeed. While both are off, it reads none of your calendar and keeps no row of it. Connect Google under Sources."
    )
    for (const named of ["every five minutes", "while the last read did not succeed", "reads none of your calendar"]) {
      expect(said).toContain(named)
    }
  })

  // A check the user asks for and the revocation at a removal still reach Google, and Kuroko cannot say what Google keeps.
  it("never say that Google is asked nothing, that anything is never sent, or what Google keeps", () => {
    for (const said of [briefSwitchInWords(), cueSwitchInWords(), calendarReadInWords()]) {
      expect(said).not.toContain("asks Google nothing")
      expect(said).not.toContain("never sent")
      expect(said).not.toMatch(/\bGoogle (keeps|holds|stores|deletes|erases|forgets)\b/)
    }
  })
})

const MAIN_WINDOW = path.join("src", "renderer", "windows", "MainWindow.tsx")
const CALENDAR = path.join("src", "renderer", "lib", "calendar.ts")
const MEETING = path.join("src", "renderer", "lib", "meeting.ts")

function count(text: string, pattern: RegExp): number {
  return [...text.matchAll(new RegExp(pattern.source, "g"))].length
}

function textOf(name: string, from: SourceFile[]): string {
  const file = from.find((source) => source.name === name)
  // A file that was moved or renamed would be checked no more, and the test would pass on nothing.
  expect(file).toBeDefined()
  return file?.text ?? ""
}

// A cue only marks Listen: a meeting starts at a press of Listen or a shortcut, or as the shell carries one on, never by itself.
describe("what starts a meeting", () => {
  it("is asked of the shell by the meeting's own module alone among the windows' code", () => {
    const asking = interfaceSource()
      .filter(({ text }) => text.includes('invoke("meeting:start"'))
      .map(({ name }) => name)

    expect(asking).toEqual([MEETING])
  })

  it("is asked in the toolbar once, by Listen's press alone", () => {
    const text = textOf(MAIN_WINDOW, interfaceSource())

    expect(count(text, /meeting\.start\(/)).toBe(1)
    expect(count(text, /startOptions\(/)).toBe(1)
    expect(count(text, /\blisten\b/)).toBe(2)
    expect([...text.matchAll(/.*\blisten\b.*/g)].map(([line]) => line.trim())).toEqual([
      expect.stringMatching(/^const listen = /),
      expect.stringContaining("onClick={listen}")
    ])
  })

  it("is never asked by the calendar's helpers, which reach neither the shell nor the core", () => {
    const text = textOf(CALENDAR, interfaceSource())

    expect(text).not.toMatch(/\bapi\b/)
    expect(text).not.toContain("invoke(")
    expect(text).not.toContain(".start(")
  })

  it("is asked in the shell by the bridge, the shortcuts and the switch that starts listening for a test by hand alone", () => {
    const asking = shellSource()
      .filter(({ text }) => text.includes("meeting.start("))
      .map(({ name }) => name)
      .sort()

    expect(asking).toEqual([
      path.join("src", "main", "bridge", "index.ts"),
      path.join("src", "main", "index.ts"),
      path.join("src", "main", "shortcuts.ts")
    ])
  })
})
