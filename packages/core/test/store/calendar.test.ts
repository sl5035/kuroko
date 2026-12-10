import path from "node:path"
import { describe, expect, expectTypeOf, test } from "vitest"
import type { CalendarEvent } from "../../src/connectors/google/calendar"
import {
  deleteAccount,
  deleteAllCalendar,
  deleteCalendarEventsOf,
  deleteCalendarOf,
  deleteStaleCalendarEvents,
  insertAccount,
  migrate,
  MIGRATIONS,
  openDatabase,
  readCalendarEvent,
  readCalendarEvents,
  readCalendarReads,
  replaceCalendarWindow,
  saveCalendarRead,
  type CalendarAttendeeRow,
  type CalendarPersonRow,
  type CalendarRow,
  type Db
} from "../../src/store/index"
import { MemoryLogger } from "../../src/testing/index"
import { closing, planOf, tempDir } from "./support"

// Made up: every event, person and address.

const ACCOUNT = "acct-work"
const OTHER_ACCOUNT = "acct-side"
/** An account of Google whose removal was asked for: what it read is on its way out. */
const GONE = "acct-gone"
const CREATED = "2026-12-01T09:00:00.000Z"
/** The window of the reads here: from 30 minutes before 2026-12-07T15:00:00.000Z to 18 hours after it. */
const WINDOW = { from: "2026-12-07T14:30:00.000Z", to: "2026-12-08T09:00:00.000Z" }
/** When the read before ended, when the read under test does, and when the one after it does. */
const EARLIER = "2026-12-07T14:55:00.000Z"
const NOW = "2026-12-07T15:00:00.000Z"
const LATER = "2026-12-07T15:05:00.000Z"
/** Seven days before NOW: where the rows that are too old are cut. */
const CUT = "2026-11-30T15:00:00.000Z"
const HALF_HOUR = 1_800_000
const MAYA: CalendarPersonRow = { email: "maya.okafor@example.com", name: "Maya Okafor", self: false }
const MAYA_ORGANIZING: CalendarAttendeeRow = { ...MAYA, response: "accepted", optional: false, organizer: true }
/** The calendar's own user, as an event's attendee. */
const USER: CalendarAttendeeRow = {
  email: "user@example.com",
  name: null,
  self: true,
  response: "accepted",
  optional: false,
  organizer: false
}

/** The time so many milliseconds after another; before it, for a number below zero. */
function after(time: string, ms: number): string {
  return new Date(Date.parse(time) + ms).toISOString()
}

/** A database at this build's newest schema with two accounts of Google, and a third whose removal was asked for. */
function database(): Db {
  const db = closing(openDatabase({ file: path.join(tempDir(), "kuroko.db"), vecExtensionPath: null, logger: new MemoryLogger() }))
  migrate(db, MIGRATIONS, { logger: new MemoryLogger() })
  for (const id of [ACCOUNT, OTHER_ACCOUNT]) {
    insertAccount(db, { id, source: "google", label: "A made-up calendar", config: {}, status: "connected", createdAt: CREATED })
  }
  insertAccount(db, { id: GONE, source: "google", label: "A made-up calendar", config: {}, status: "disconnected", createdAt: CREATED })
  return db
}

/** Maya Okafor's meeting with the user from 16:00 to 16:30 on the window's first day, with `members` in place of its own. */
function meeting(eventId: string, members: Partial<CalendarRow> = {}): CalendarRow {
  return {
    eventId,
    startsAt: "2026-12-07T16:00:00.000Z",
    endsAt: "2026-12-07T16:30:00.000Z",
    title: "Made-up ledger review",
    description: "The made-up ledger's numbers (https://docs.example.com/made-up-ledger)",
    organizer: MAYA,
    attendees: [MAYA_ORGANIZING, USER],
    conferenceUrl: "https://meet.example.com/made-up-review",
    link: "https://calendar.example.com/event?eid=made-up-review",
    updatedAt: "2026-12-06T10:00:00.000Z",
    ...members
  }
}

/** Stores rows as a read at `at` of an empty window would: each of them kept, and no other row deleted. */
function keep(db: Db, accountId: string, rows: CalendarRow[], at: string): void {
  replaceCalendarWindow(db, accountId, { from: at, to: at, rows, leftOut: [], at })
}

/** Each row the table holds as its account, its event and when it was fetched, by account and then event. */
function held(db: Db): unknown[] {
  return db.all(
    "SELECT account_id AS accountId, event_id AS eventId, fetched_at AS fetchedAt FROM calendar_event ORDER BY account_id, event_id"
  )
}

/** Both accounts in use, each with two events in the window and a read that stored them. */
function filled(): Db {
  const db = database()
  for (const accountId of [ACCOUNT, OTHER_ACCOUNT]) {
    const rows = [
      meeting("made-up-review"),
      meeting("made-up-standup", { startsAt: "2026-12-08T08:00:00.000Z", endsAt: "2026-12-08T08:15:00.000Z" })
    ]
    replaceCalendarWindow(db, accountId, { ...WINDOW, rows, leftOut: [], at: NOW })
    saveCalendarRead(db, accountId, { at: NOW, error: null, limitedUntil: null })
  }
  return db
}

describe("a calendar row", () => {
  test("has the members of the event a read of the calendar gives", () => {
    expectTypeOf<CalendarEvent>().toEqualTypeOf<CalendarRow>()
  })
})

describe("replaceCalendarWindow", () => {
  test("stores the rows of a first read, which erases nothing, and they read back as they were", () => {
    const db = database()
    const rows = [
      meeting("made-up-review"),
      meeting("made-up-standup", {
        startsAt: "2026-12-08T08:00:00.000Z",
        endsAt: "2026-12-08T08:15:00.000Z",
        description: "",
        organizer: null,
        attendees: [],
        conferenceUrl: null,
        link: null,
        updatedAt: null
      })
    ]

    expect(replaceCalendarWindow(db, ACCOUNT, { ...WINDOW, rows, leftOut: [], at: NOW })).toBe(0)

    expect(readCalendarEvents(db, WINDOW)).toEqual(rows.map((row) => ({ ...row, accountId: ACCOUNT, fetchedAt: NOW })))
  })

  test("writes a person's members and no other, in one order", () => {
    const db = database()
    // What a caller hands in may hold more of a person than a row keeps.
    const organizer = { ...MAYA, photo: "https://photos.example.com/made-up-maya" }
    const attendee = { ...USER, comment: "Made-up note to the organizer" }

    keep(db, ACCOUNT, [meeting("made-up-review", { organizer, attendees: [attendee] })], NOW)

    expect(db.all("SELECT organizer_json AS organizer, attendees_json AS attendees FROM calendar_event")).toEqual([
      {
        organizer: '{"email":"maya.okafor@example.com","name":"Maya Okafor","self":false}',
        attendees: '[{"email":"user@example.com","name":null,"self":true,"response":"accepted","optional":false,"organizer":false}]'
      }
    ])
  })

  test("only confirms a row a read brings again as it was: when it was fetched changes, and nothing counts as erased", () => {
    const db = database()
    const rows = [meeting("made-up-review")]
    replaceCalendarWindow(db, ACCOUNT, { ...WINDOW, rows, leftOut: [], at: EARLIER })

    expect(replaceCalendarWindow(db, ACCOUNT, { ...WINDOW, rows, leftOut: [], at: NOW })).toBe(0)

    expect(readCalendarEvents(db, WINDOW)).toEqual([{ ...meeting("made-up-review"), accountId: ACCOUNT, fetchedAt: NOW }])
  })

  test("rewrites a row whose event changed in any member, and counts each such row as erased", () => {
    const db = database()
    const changes: Partial<CalendarRow>[] = [
      { startsAt: "2026-12-07T16:05:00.000Z" },
      { endsAt: "2026-12-07T16:45:00.000Z" },
      { title: "Made-up ledger review, moved" },
      { description: "" },
      { organizer: null },
      { organizer: { ...MAYA, email: "maya@example.com" } },
      { organizer: { ...MAYA, name: null } },
      { organizer: { ...MAYA, self: true } },
      { attendees: [USER] },
      { attendees: [MAYA_ORGANIZING, { ...USER, email: "user.too@example.com" }] },
      { attendees: [MAYA_ORGANIZING, { ...USER, name: "The user" }] },
      { attendees: [MAYA_ORGANIZING, { ...USER, self: false }] },
      { attendees: [MAYA_ORGANIZING, { ...USER, response: "tentative" }] },
      { attendees: [MAYA_ORGANIZING, { ...USER, optional: true }] },
      { attendees: [MAYA_ORGANIZING, { ...USER, organizer: true }] },
      { attendees: [USER, MAYA_ORGANIZING] },
      { conferenceUrl: null },
      { link: "https://calendar.example.com/event?eid=made-up-moved" },
      { updatedAt: null }
    ]
    let rows = changes.map((_, index) => meeting(`made-up-${index}`))
    replaceCalendarWindow(db, ACCOUNT, { ...WINDOW, rows, leftOut: [], at: EARLIER })

    // Each read brings one more row changed than the read before it.
    const counted = changes.map((change, index) => {
      rows = rows.map((row, other) => (other === index ? { ...row, ...change } : row))
      return replaceCalendarWindow(db, ACCOUNT, { ...WINDOW, rows, leftOut: [], at: NOW })
    })

    const byEvent = (events: CalendarRow[]): CalendarRow[] => events.toSorted((one, other) => one.eventId.localeCompare(other.eventId))
    expect(counted).toEqual(changes.map(() => 1))
    expect(byEvent(readCalendarEvents(db, WINDOW))).toEqual(byEvent(rows.map((row) => ({ ...row, accountId: ACCOUNT, fetchedAt: NOW }))))
  })

  test("deletes a row the read did not bring whose event starts in the window, from the window's first moment to before its end", () => {
    const db = database()
    keep(
      db,
      ACCOUNT,
      [
        meeting("made-up-just-before", { startsAt: after(WINDOW.from, -1), endsAt: after(WINDOW.from, HALF_HOUR) }),
        meeting("made-up-at-from", { startsAt: WINDOW.from, endsAt: after(WINDOW.from, HALF_HOUR) }),
        meeting("made-up-inside"),
        meeting("made-up-last-moment", { startsAt: after(WINDOW.to, -1), endsAt: after(WINDOW.to, HALF_HOUR) }),
        meeting("made-up-at-to", { startsAt: WINDOW.to, endsAt: after(WINDOW.to, HALF_HOUR) }),
        meeting("made-up-under-way", { startsAt: after(WINDOW.from, -4 * HALF_HOUR), endsAt: after(WINDOW.from, HALF_HOUR) })
      ],
      EARLIER
    )

    expect(replaceCalendarWindow(db, ACCOUNT, { ...WINDOW, rows: [meeting("made-up-new")], leftOut: [], at: NOW })).toBe(3)

    expect(held(db)).toEqual([
      { accountId: ACCOUNT, eventId: "made-up-at-to", fetchedAt: EARLIER },
      { accountId: ACCOUNT, eventId: "made-up-just-before", fetchedAt: EARLIER },
      { accountId: ACCOUNT, eventId: "made-up-new", fetchedAt: NOW },
      { accountId: ACCOUNT, eventId: "made-up-under-way", fetchedAt: EARLIER }
    ])
  })

  test("deletes a row the read left out wherever its event starts, and counts only the rows that were there", () => {
    const db = database()
    keep(
      db,
      ACCOUNT,
      [
        meeting("made-up-declined-earlier", { startsAt: after(WINDOW.from, -4 * HALF_HOUR), endsAt: after(WINDOW.from, -2 * HALF_HOUR) }),
        meeting("made-up-cancelled-later", { startsAt: after(WINDOW.to, 48 * HALF_HOUR), endsAt: after(WINDOW.to, 49 * HALF_HOUR) })
      ],
      EARLIER
    )
    const leftOut = ["made-up-declined-earlier", "made-up-cancelled-later", "made-up-never-stored"]

    expect(replaceCalendarWindow(db, ACCOUNT, { ...WINDOW, rows: [], leftOut, at: NOW })).toBe(2)

    expect(held(db)).toEqual([])
  })

  test("keeps the later of two rows a read brings of one event, and writes no row of an event it also left out", () => {
    const db = database()
    keep(db, ACCOUNT, [meeting("made-up-cancelled")], EARLIER)
    const renamed = meeting("made-up-twice", { title: "Made-up ledger review, renamed" })
    const rows = [meeting("made-up-twice"), meeting("made-up-cancelled"), renamed, meeting("made-up-left-out")]

    const erased = replaceCalendarWindow(db, ACCOUNT, { ...WINDOW, rows, leftOut: ["made-up-cancelled", "made-up-left-out"], at: NOW })

    expect(erased).toBe(1)
    expect(readCalendarEvents(db, WINDOW)).toEqual([{ ...renamed, accountId: ACCOUNT, fetchedAt: NOW }])
  })

  test("leaves another account's rows as they were", () => {
    const db = database()
    keep(db, OTHER_ACCOUNT, [meeting("made-up-review"), meeting("made-up-cancelled")], EARLIER)
    keep(db, ACCOUNT, [meeting("made-up-review")], EARLIER)

    const erased = replaceCalendarWindow(db, ACCOUNT, {
      ...WINDOW,
      rows: [meeting("made-up-standup", { title: "Made-up standup" })],
      leftOut: ["made-up-cancelled"],
      at: NOW
    })

    expect(erased).toBe(1)
    expect(held(db)).toEqual([
      { accountId: OTHER_ACCOUNT, eventId: "made-up-cancelled", fetchedAt: EARLIER },
      { accountId: OTHER_ACCOUNT, eventId: "made-up-review", fetchedAt: EARLIER },
      { accountId: ACCOUNT, eventId: "made-up-standup", fetchedAt: NOW }
    ])
  })

  test("runs inside its caller's transaction, and is undone with it", () => {
    const db = database()
    keep(db, ACCOUNT, [meeting("made-up-review")], EARLIER)
    const failure = new Error("a made-up failure after the read was stored")

    expect(() =>
      db.transaction(() => {
        replaceCalendarWindow(db, ACCOUNT, { ...WINDOW, rows: [meeting("made-up-new")], leftOut: [], at: NOW })
        throw failure
      })
    ).toThrow(failure)

    expect(held(db)).toEqual([{ accountId: ACCOUNT, eventId: "made-up-review", fetchedAt: EARLIER }])
  })
})

describe("deleteStaleCalendarEvents", () => {
  test("deletes every account's rows whose event ended before the cut, and keeps one that ended at it", () => {
    const db = database()
    const endedBefore = meeting("made-up-ended-before", { startsAt: after(CUT, -HALF_HOUR - 1), endsAt: after(CUT, -1) })
    keep(db, ACCOUNT, [endedBefore, meeting("made-up-ended-at", { startsAt: after(CUT, -HALF_HOUR), endsAt: CUT })], NOW)
    keep(db, OTHER_ACCOUNT, [endedBefore], NOW)

    expect(deleteStaleCalendarEvents(db, CUT)).toBe(2)

    expect(held(db)).toEqual([{ accountId: ACCOUNT, eventId: "made-up-ended-at", fetchedAt: NOW }])
  })

  test("deletes a row no read has stored or confirmed since the cut, though its event ends next week", () => {
    const db = database()
    const nextWeek = { startsAt: "2026-12-14T16:00:00.000Z", endsAt: "2026-12-14T16:30:00.000Z" }
    keep(db, ACCOUNT, [meeting("made-up-unconfirmed", nextWeek)], after(CUT, -1))
    keep(db, ACCOUNT, [meeting("made-up-confirmed-at-the-cut", nextWeek)], CUT)

    expect(deleteStaleCalendarEvents(db, CUT)).toBe(1)

    expect(held(db)).toEqual([{ accountId: ACCOUNT, eventId: "made-up-confirmed-at-the-cut", fetchedAt: CUT }])
  })
})

describe("the deletions of an account's calendar", () => {
  test("deleteCalendarEventsOf deletes an account's rows and keeps its read state", () => {
    const db = filled()

    expect(deleteCalendarEventsOf(db, ACCOUNT)).toBe(2)

    expect(held(db)).toEqual([
      { accountId: OTHER_ACCOUNT, eventId: "made-up-review", fetchedAt: NOW },
      { accountId: OTHER_ACCOUNT, eventId: "made-up-standup", fetchedAt: NOW }
    ])
    expect(readCalendarReads(db).map((read) => read.accountId)).toEqual([OTHER_ACCOUNT, ACCOUNT])
  })

  test("deleteCalendarOf deletes an account's rows and its read state, and nothing of another account", () => {
    const db = filled()

    expect(deleteCalendarOf(db, ACCOUNT)).toBe(2)

    expect(held(db)).toEqual([
      { accountId: OTHER_ACCOUNT, eventId: "made-up-review", fetchedAt: NOW },
      { accountId: OTHER_ACCOUNT, eventId: "made-up-standup", fetchedAt: NOW }
    ])
    expect(readCalendarReads(db).map((read) => read.accountId)).toEqual([OTHER_ACCOUNT])
  })

  test("deleteAllCalendar deletes every account's rows and read states", () => {
    const db = filled()

    expect(deleteAllCalendar(db)).toBe(4)

    expect(held(db)).toEqual([])
    expect(db.all("SELECT account_id FROM calendar_read")).toEqual([])
  })

  test("the rows and the read state of an account go with the account's own row", () => {
    const db = filled()

    expect(deleteAccount(db, ACCOUNT)).toBe(true)

    expect(held(db)).toEqual([
      { accountId: OTHER_ACCOUNT, eventId: "made-up-review", fetchedAt: NOW },
      { accountId: OTHER_ACCOUNT, eventId: "made-up-standup", fetchedAt: NOW }
    ])
    expect(db.all("SELECT account_id AS accountId FROM calendar_read")).toEqual([{ accountId: OTHER_ACCOUNT }])
  })
})

describe("readCalendarEvents", () => {
  test("reads the rows whose event overlaps the span, by start and then event", () => {
    const db = database()
    keep(
      db,
      ACCOUNT,
      [
        meeting("made-up-ended-at-from", { startsAt: after(WINDOW.from, -HALF_HOUR), endsAt: WINDOW.from }),
        meeting("made-up-ended-just-after-from", { startsAt: after(WINDOW.from, -HALF_HOUR), endsAt: after(WINDOW.from, 1) }),
        meeting("made-up-b-review"),
        meeting("made-up-a-review"),
        meeting("made-up-starts-at-to", { startsAt: WINDOW.to, endsAt: after(WINDOW.to, HALF_HOUR) }),
        meeting("made-up-starts-just-before-to", { startsAt: after(WINDOW.to, -1), endsAt: after(WINDOW.to, HALF_HOUR) }),
        meeting("made-up-all-along", { startsAt: after(WINDOW.from, -HALF_HOUR), endsAt: after(WINDOW.to, HALF_HOUR) })
      ],
      NOW
    )
    keep(db, OTHER_ACCOUNT, [meeting("made-up-c-review"), meeting("made-up-a-review")], NOW)

    // Two accounts may hold the same event: its rows come one after the other, by account.
    expect(readCalendarEvents(db, WINDOW).map((event) => [event.accountId, event.eventId])).toEqual([
      [ACCOUNT, "made-up-all-along"],
      [ACCOUNT, "made-up-ended-just-after-from"],
      [OTHER_ACCOUNT, "made-up-a-review"],
      [ACCOUNT, "made-up-a-review"],
      [ACCOUNT, "made-up-b-review"],
      [OTHER_ACCOUNT, "made-up-c-review"],
      [ACCOUNT, "made-up-starts-just-before-to"]
    ])
  })

  test("reads no row, and no read state, of an account whose removal was asked for", () => {
    const db = database()
    for (const accountId of [ACCOUNT, GONE]) {
      keep(db, accountId, [meeting("made-up-review")], NOW)
      saveCalendarRead(db, accountId, { at: NOW, error: null, limitedUntil: null })
    }

    expect(readCalendarEvents(db, WINDOW).map((event) => event.accountId)).toEqual([ACCOUNT])
    expect(readCalendarReads(db).map((read) => read.accountId)).toEqual([ACCOUNT])
    expect(held(db)).toHaveLength(2)
  })
})

describe("readCalendarEvent", () => {
  test("reads one event's row as readCalendarEvents reads it, its organizer and its attendees whole", () => {
    const db = filled()

    const read = readCalendarEvent(db, OTHER_ACCOUNT, "made-up-review")

    expect(read).toEqual({ ...meeting("made-up-review"), accountId: OTHER_ACCOUNT, fetchedAt: NOW })
    expect(read).toEqual(
      readCalendarEvents(db, WINDOW).find((event) => event.accountId === OTHER_ACCOUNT && event.eventId === "made-up-review")
    )
  })

  test("reads no row of an event its account does not hold, and none of an account whose removal was asked for", () => {
    const db = database()
    keep(db, ACCOUNT, [meeting("made-up-review")], NOW)
    keep(db, GONE, [meeting("made-up-removed")], NOW)

    expect(readCalendarEvent(db, ACCOUNT, "made-up-review")?.eventId).toBe("made-up-review")
    expect(readCalendarEvent(db, OTHER_ACCOUNT, "made-up-review")).toBeUndefined()
    expect(readCalendarEvent(db, ACCOUNT, "made-up-removed")).toBeUndefined()
    expect(readCalendarEvent(db, GONE, "made-up-removed")).toBeUndefined()
    expect(held(db)).toHaveLength(2)
  })

  test("reads the row by the table's key and its account by its id, and no table whole", () => {
    const steps = planOf(filled(), (noting) => readCalendarEvent(noting, ACCOUNT, "made-up-review"))

    expect(steps).toContain("SEARCH e USING INDEX sqlite_autoindex_calendar_event_1 (account_id=? AND event_id=?)")
    expect(steps).toContain("SEARCH a USING INDEX sqlite_autoindex_source_account_1 (id=?)")
    expect(steps).not.toContain("SCAN")
  })
})

describe("saveCalendarRead", () => {
  test("records when a read stored its window, and keeps that over a later failure until another read stores one", () => {
    const db = database()
    const seen: unknown[] = []

    for (const [at, error] of [
      [EARLIER, null],
      [NOW, "unavailable"],
      [LATER, null]
    ] as const) {
      saveCalendarRead(db, ACCOUNT, { at, error, limitedUntil: null })
      seen.push(readCalendarReads(db))
    }

    expect(seen).toEqual([
      [{ accountId: ACCOUNT, lastOkAt: EARLIER, lastError: null, limitedUntil: null }],
      [{ accountId: ACCOUNT, lastOkAt: EARLIER, lastError: "unavailable", limitedUntil: null }],
      [{ accountId: ACCOUNT, lastOkAt: LATER, lastError: null, limitedUntil: null }]
    ])
    expect(db.all("SELECT updated_at AS updatedAt FROM calendar_read")).toEqual([{ updatedAt: LATER }])
  })

  test("leaves no such time for an account whose first read failed", () => {
    const db = database()

    saveCalendarRead(db, ACCOUNT, { at: NOW, error: "auth_failed", limitedUntil: null })

    expect(readCalendarReads(db)).toEqual([{ accountId: ACCOUNT, lastOkAt: null, lastError: "auth_failed", limitedUntil: null }])
  })

  test("replaces until when the reads are held back with what each read gives, null included", () => {
    const db = database()
    const seen: unknown[] = []

    for (const [at, limitedUntil] of [
      [EARLIER, "2026-12-08T14:55:00.000Z"],
      [NOW, "2026-12-07T15:30:00.000Z"],
      [LATER, null]
    ] as const) {
      saveCalendarRead(db, ACCOUNT, { at, error: "rate_limited", limitedUntil })
      seen.push(readCalendarReads(db)[0]?.limitedUntil)
    }

    expect(seen).toEqual(["2026-12-08T14:55:00.000Z", "2026-12-07T15:30:00.000Z", null])
  })

  test("keeps one read state an account, and reads them by account", () => {
    const db = database()

    saveCalendarRead(db, ACCOUNT, { at: NOW, error: null, limitedUntil: null })
    saveCalendarRead(db, OTHER_ACCOUNT, { at: NOW, error: "forbidden", limitedUntil: null })
    saveCalendarRead(db, ACCOUNT, { at: LATER, error: null, limitedUntil: null })

    expect(readCalendarReads(db)).toEqual([
      { accountId: OTHER_ACCOUNT, lastOkAt: null, lastError: "forbidden", limitedUntil: null },
      { accountId: ACCOUNT, lastOkAt: LATER, lastError: null, limitedUntil: null }
    ])
  })
})
