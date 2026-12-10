import { describe, expect, test } from "vitest"
import {
  CHOICE_BEFORE_MS,
  choicesAt,
  CUE_AFTER_MS,
  CUE_BEFORE_MS,
  cueAt,
  eventHolds,
  isEvent,
  matchEvent,
  meetingsOf,
  nextChange,
  READ_AROUND_MS,
  readEndedWell,
  readsUnsettled
} from "../../src/live/calendar"
import type { CalendarAttendeeRow, CalendarRead, StoredCalendarEvent } from "../../src/store/calendar"

// Made up: every event, person and address.

const ACCOUNT = "acct-work"
const OTHER_ACCOUNT = "acct-side"
/** The start of the meeting most tests ask about, and its end half an hour later. */
const START = Date.parse("2026-12-07T15:00:00.000Z")
const HALF_HOUR = 1_800_000
const END = START + HALF_HOUR
/** When the latest read of each account ended, and when a read before it and one after it did. */
const READ_AT = "2026-12-07T14:50:00.000Z"
const EARLIER = "2026-12-07T14:40:00.000Z"
const LATER = "2026-12-07T15:10:00.000Z"

interface Planned {
  eventId?: string
  accountId?: string
  /** Its start in milliseconds: it ends half an hour later. */
  at?: number
  /** How many people are invited, the user first. */
  people?: number
  /** Whether the invitation holds a link to join the call by. */
  call?: boolean
  fetchedAt?: string
}

/** A row of the calendar as the latest read of its account stored it: two people invited and no call link, unless planned otherwise. */
function meeting({
  eventId = "evt-sync",
  accountId = ACCOUNT,
  at = START,
  people = 2,
  call = false,
  fetchedAt = READ_AT
}: Planned = {}): StoredCalendarEvent {
  return {
    accountId,
    eventId,
    startsAt: iso(at),
    endsAt: iso(at + HALF_HOUR),
    title: "Billing sync",
    description: "",
    organizer: null,
    attendees: Array.from({ length: people }, (_value, index) => person(index)),
    conferenceUrl: call ? "https://meet.example.com/abc-defg-hij" : null,
    link: null,
    updatedAt: null,
    fetchedAt
  }
}

function person(index: number): CalendarAttendeeRow {
  return {
    email: `person${index}@example.com`,
    name: null,
    self: index === 0,
    response: "accepted",
    optional: false,
    organizer: index === 0
  }
}

/** How the latest read of an account ended: well at READ_AT, unless it ended in a code, which keeps that `lastOkAt`. */
function read(accountId = ACCOUNT, lastError: string | null = null, more: Partial<CalendarRead> = {}): CalendarRead {
  return { accountId, lastOkAt: READ_AT, lastError, limitedUntil: null, ...more }
}

const READ_WELL = [read(ACCOUNT), read(OTHER_ACCOUNT)]

function iso(at: number): string {
  return new Date(at).toISOString()
}

/** What a rule gave, each as its account and event id, in its order. */
function ids(meetings: readonly StoredCalendarEvent[]): string[] {
  return meetings.map(({ accountId, eventId }) => `${accountId}/${eventId}`)
}

describe("the spans of the rules", () => {
  test("are a minute before a start and ten minutes after it for the cue, ten minutes before it for a choice, and a day for a read", () => {
    expect([CUE_BEFORE_MS, CUE_AFTER_MS, CHOICE_BEFORE_MS, READ_AROUND_MS]).toEqual([60_000, 600_000, 600_000, 86_400_000])
  })
})

describe("whether an account's calendar was read well", () => {
  test("is not so before the account has been read, nor while no read of it has ended well", () => {
    expect(readEndedWell([], ACCOUNT)).toBe(false)
    expect(readEndedWell([read(OTHER_ACCOUNT)], ACCOUNT)).toBe(false)
    expect(readEndedWell([read(ACCOUNT, null, { lastOkAt: null })], ACCOUNT)).toBe(false)
    expect(readEndedWell([read(ACCOUNT, "secret_not_held", { lastOkAt: null })], ACCOUNT)).toBe(false)
  })

  test("is not so while the latest read ended in a code, though one before it ended well", () => {
    const failed = [
      read(ACCOUNT, "unavailable"),
      read(ACCOUNT, "rate_limited", { limitedUntil: LATER }),
      read(ACCOUNT, "secret_not_held"),
      read(ACCOUNT, "auth_failed"),
      read(ACCOUNT, "other_identity")
    ]

    expect(failed.map((latest) => readEndedWell([latest], ACCOUNT))).toEqual([false, false, false, false, false])
  })

  test("is so once the latest read ended well", () => {
    expect(readEndedWell([read(OTHER_ACCOUNT, "unavailable"), read(ACCOUNT)], ACCOUNT)).toBe(true)
  })

  test("leaves the calendar unsettled while the latest read of one account of several did not end well", () => {
    expect(readsUnsettled([])).toBe(false)
    expect(readsUnsettled(READ_WELL)).toBe(false)
    expect(readsUnsettled([read(ACCOUNT), read(OTHER_ACCOUNT, "unavailable")])).toBe(true)
    expect(readsUnsettled([read(ACCOUNT), read(OTHER_ACCOUNT, null, { lastOkAt: null })])).toBe(true)
  })
})

describe("an event that can be a meeting's", () => {
  test("has two people invited or more", () => {
    expect(eventHolds(meeting({ people: 1 }), READ_WELL)).toBe(false)
    expect(eventHolds(meeting({ people: 2 }), READ_WELL)).toBe(true)
  })

  test("is of an account whose latest read ended well", () => {
    expect(eventHolds(meeting(), [read(ACCOUNT, "unavailable")])).toBe(false)
  })

  test("need not have been in that read", () => {
    expect(eventHolds(meeting({ fetchedAt: EARLIER }), READ_WELL)).toBe(true)
  })
})

describe("the meetings on the calendar", () => {
  test("leave out an event that cannot be a meeting's", () => {
    const rows = [meeting({ eventId: "evt-alone", people: 1 }), meeting()]

    expect(ids(meetingsOf(rows, READ_WELL))).toEqual(["acct-work/evt-sync"])
  })

  test("leave out a row the latest read of its account did not return: one stored a millisecond before it ended", () => {
    const rows = [meeting({ eventId: "evt-gone", fetchedAt: iso(Date.parse(READ_AT) - 1) }), meeting({ fetchedAt: READ_AT })]

    expect(ids(meetingsOf(rows, READ_WELL))).toEqual(["acct-work/evt-sync"])
  })

  test("leave out the rows of an account whose read failed, and take them in again once a read ends well", () => {
    const rows = [meeting(), meeting({ accountId: OTHER_ACCOUNT })]

    expect(ids(meetingsOf(rows, [read(ACCOUNT, "unavailable"), read(OTHER_ACCOUNT)]))).toEqual(["acct-side/evt-sync"])
    const readAgain = [meeting({ fetchedAt: LATER }), meeting({ accountId: OTHER_ACCOUNT })]
    expect(ids(meetingsOf(readAgain, [read(ACCOUNT, null, { lastOkAt: LATER }), read(OTHER_ACCOUNT)]))).toEqual([
      "acct-work/evt-sync",
      "acct-side/evt-sync"
    ])
  })
})

describe("the meeting Listen is cued for", () => {
  test("is cued from 60,000 ms before its start until 600,000 ms after it", () => {
    const meetings = [meeting()]

    expect(cueAt(meetings, START - 60_001, null)).toBeUndefined()
    expect(cueAt(meetings, START - 60_000, null)?.eventId).toBe("evt-sync")
    expect(cueAt(meetings, START + 599_999, null)?.eventId).toBe("evt-sync")
    expect(cueAt(meetings, START + 600_000, null)).toBeUndefined()
  })

  test("is the one that starts later of two cued at once", () => {
    const earlier = meeting({ eventId: "evt-earlier", call: true, people: 5 })
    const later = meeting({ eventId: "evt-later", at: START + 120_000 })

    expect(cueAt([earlier, later], START + 300_000, null)?.eventId).toBe("evt-later")
    expect(cueAt([later, earlier], START + 300_000, null)?.eventId).toBe("evt-later")
  })

  test("is, of two that start at once, the one with a call link, then the one more are invited to, then by account and event id", () => {
    const at = START + 300_000
    const plain = meeting({ eventId: "evt-a", people: 5 })
    const called = meeting({ eventId: "evt-b", call: true })
    const calledMore = meeting({ eventId: "evt-c", call: true, people: 3 })

    expect(cueAt([plain, called], at, null)?.eventId).toBe("evt-b")
    expect(cueAt([called, calledMore], at, null)?.eventId).toBe("evt-c")
    expect(cueAt([meeting(), meeting({ accountId: OTHER_ACCOUNT })], at, null)?.accountId).toBe(OTHER_ACCOUNT)
    expect(cueAt([meeting({ eventId: "evt-b" }), meeting({ eventId: "evt-a" })], at, null)?.eventId).toBe("evt-a")
  })

  test("is never the one left out, which leaves the other", () => {
    const earlier = meeting({ eventId: "evt-earlier" })
    const later = meeting({ eventId: "evt-later", at: START + 120_000 })

    expect(cueAt([earlier, later], START + 300_000, { accountId: ACCOUNT, eventId: "evt-later" })?.eventId).toBe("evt-earlier")
    expect(cueAt([later], START + 300_000, { accountId: ACCOUNT, eventId: "evt-later" })).toBeUndefined()
    expect(cueAt([later], START + 300_000, { accountId: OTHER_ACCOUNT, eventId: "evt-later" })?.eventId).toBe("evt-later")
  })

  test("of two a minute apart, goes from the first to the second at the second's span and never back", () => {
    const meetings = [meeting({ eventId: "evt-first" }), meeting({ eventId: "evt-second", at: START + 60_000 })]
    const cued = (at: number): string | undefined => cueAt(meetings, at, null)?.eventId

    expect([cued(START - 60_000), cued(START - 1)]).toEqual(["evt-first", "evt-first"])
    expect([cued(START), cued(START + 30_000), cued(START + 30_001), cued(START + 659_999)]).toEqual([
      "evt-second",
      "evt-second",
      "evt-second",
      "evt-second"
    ])
    expect(cued(START + 660_000)).toBeUndefined()
  })
})

describe("the next moment the rules give another answer", () => {
  test("is where a meeting's choices' span or cue span begins or ends", () => {
    const meetings = [meeting()]

    expect(nextChange(meetings, START - 900_000)).toBe(START - 600_000)
    expect(nextChange(meetings, START - 600_000)).toBe(START - 60_000)
    expect(nextChange(meetings, START - 60_000)).toBe(START + 600_000)
    expect(nextChange(meetings, START + 600_000)).toBe(END + 1)
    expect(nextChange(meetings, END + 1)).toBeUndefined()
    expect(nextChange([], START)).toBeUndefined()
  })

  test("is the earliest of those ahead, of every meeting", () => {
    const meetings = [meeting(), meeting({ eventId: "evt-after", at: START + 300_000 })]

    expect(nextChange(meetings, START - 900_000)).toBe(START - 600_000)
    expect(nextChange(meetings, START - 600_000)).toBe(START - 300_000)
    expect(nextChange(meetings, START - 300_000)).toBe(START - 60_000)
    expect(nextChange(meetings, START - 60_000)).toBe(START + 240_000)
    expect(nextChange(meetings, START + 240_000)).toBe(START + 600_000)
    expect(nextChange(meetings, START + 600_000)).toBe(START + 900_000)
    expect(nextChange(meetings, START + 900_000)).toBe(END + 1)
    expect(nextChange(meetings, END + 1)).toBe(END + 300_001)
  })
})

describe("the meetings the meeting in session can be matched to by hand", () => {
  test("are those from 600,000 ms before their start to their end", () => {
    const meetings = [meeting()]

    expect(choicesAt(meetings, START - 600_001)).toEqual([])
    expect(ids(choicesAt(meetings, START - 600_000))).toEqual(["acct-work/evt-sync"])
    expect(ids(choicesAt(meetings, END))).toEqual(["acct-work/evt-sync"])
    expect(choicesAt(meetings, END + 1)).toEqual([])
  })

  test("come nearest start first, then by account id, then by event id", () => {
    const meetings = [
      meeting({ eventId: "evt-far", at: START + 300_000 }),
      meeting({ eventId: "evt-b", at: START + 120_000 }),
      meeting({ eventId: "evt-a", at: START - 120_000 }),
      meeting({ eventId: "evt-c", accountId: OTHER_ACCOUNT, at: START + 120_000 }),
      meeting({ eventId: "evt-near", at: START + 60_000 })
    ]

    expect(ids(choicesAt(meetings, START))).toEqual([
      "acct-work/evt-near",
      "acct-side/evt-c",
      "acct-work/evt-a",
      "acct-work/evt-b",
      "acct-work/evt-far"
    ])
  })
})

describe("the event a meeting that starts is matched to", () => {
  test("is the one whose cue was clicked, though another meeting's start is nearer", () => {
    const clicked = meeting({ eventId: "evt-clicked" })
    const nearer = meeting({ eventId: "evt-nearer", at: START + 3_600_000, call: true })

    expect(matchEvent([clicked, nearer], START + 3_600_000, clicked)).toEqual({ event: clicked, how: "clicked" })
  })

  test("is the only meeting cued as it starts, from 60,000 ms before its start until 600,000 ms after it", () => {
    const only = meeting()
    const meetings = [only, meeting({ eventId: "evt-tomorrow", at: START + 86_400_000, call: true })]

    expect(matchEvent(meetings, START - 60_001, undefined)).toEqual({ event: undefined, how: "none" })
    expect(matchEvent(meetings, START - 60_000, undefined)).toEqual({ event: only, how: "only" })
    expect(matchEvent(meetings, START + 599_999, undefined)).toEqual({ event: only, how: "only" })
    expect(matchEvent(meetings, START + 600_000, undefined)).toEqual({ event: undefined, how: "none" })
  })

  test("is, of several cued, the one with a call link, though another starts nearer", () => {
    const nearer = meeting({ eventId: "evt-nearer", people: 5 })
    const called = meeting({ eventId: "evt-called", at: START - 300_000, call: true })

    expect(matchEvent([nearer, called], START + 30_000, undefined)).toEqual({ event: called, how: "nearest" })
  })

  test("is, of several with a call link, the nearest start, then the one more are invited to, then by account and event id", () => {
    const nearer = meeting({ eventId: "evt-nearer", call: true })
    const farther = meeting({ eventId: "evt-farther", at: START - 300_000, call: true, people: 5 })
    const more = meeting({ eventId: "evt-with-more", at: START + 60_000, call: true, people: 3 })
    const side = meeting({ eventId: "evt-nearer", accountId: OTHER_ACCOUNT, call: true })
    const early = meeting({ eventId: "evt-early", call: true })
    const late = meeting({ eventId: "evt-late", at: START + 60_000, call: true })

    expect(matchEvent([farther, nearer], START + 30_000, undefined)).toEqual({ event: nearer, how: "nearest" })
    expect(matchEvent([nearer, more], START + 30_000, undefined)).toEqual({ event: more, how: "nearest" })
    expect(matchEvent([nearer, side], START + 30_000, undefined)).toEqual({ event: side, how: "nearest" })
    expect(matchEvent([late, early], START + 30_000, undefined)).toEqual({ event: early, how: "nearest" })
  })

  test("is none of several cued when none has a call link", () => {
    const meetings = [meeting({ eventId: "evt-first" }), meeting({ eventId: "evt-second", at: START + 60_000 })]

    expect(matchEvent(meetings, START + 30_000, undefined)).toEqual({ event: undefined, how: "none" })
  })
})

describe("whether a row is the event a reference names", () => {
  test("asks both its account and its event id, and is never so of no reference", () => {
    const row = meeting()

    expect(isEvent(row, { accountId: ACCOUNT, eventId: "evt-sync" })).toBe(true)
    expect(isEvent(row, { accountId: OTHER_ACCOUNT, eventId: "evt-sync" })).toBe(false)
    expect(isEvent(row, { accountId: ACCOUNT, eventId: "evt-other" })).toBe(false)
    expect(isEvent(row, null)).toBe(false)
    expect(isEvent(row, undefined)).toBe(false)
  })
})
