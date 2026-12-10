import { describe, expect, test } from "vitest"
import { createMeetingCalendar, meetingCalendarHandlers } from "../../src/server/meetingCalendar"
import type { SessionStanding } from "../../src/server/session"
import {
  insertAccount,
  replaceCalendarWindow,
  saveCalendarRead,
  writeSettings,
  type CalendarAttendeeRow,
  type CalendarRow,
  type Db
} from "../../src/store/index"
import { FakeClock } from "../../src/testing/index"
import { openBench } from "../ingest/support"
import { greetedPeer, serveRpc, successOf } from "./support"

// Made up: every event, person and address.

const GOOGLE_ACCOUNT = "acct-calendar"
/** The start of the meeting the tests ask about, and its end half an hour later. */
const START = Date.parse("2026-12-07T15:00:00.000Z")
const END = START + 1_800_000
/** When the read that stored the rows ended, unless a test reads again: a quarter of an hour before the start. */
const READ_AT = START - 900_000
const IN_SESSION: SessionStanding = { state: "live", meetingId: "made-up-meeting" }
const IDLE: SessionStanding = { state: "idle", meetingId: null }
const NOTHING = { cue: null, match: null, candidates: [] }

/** A person invited, by a made-up address, who said they would come. */
function invited(email: string, name: string | null, self = false): CalendarAttendeeRow {
  return { email, name, self, response: "accepted", optional: false, organizer: false }
}

/** The ledger review from START to END, the user and Maya Okafor invited and a link to its call, with `members` in place of its own. */
function review(members: Partial<CalendarRow> = {}): CalendarRow {
  return {
    eventId: "evt-made-up-ledger-review",
    startsAt: iso(START),
    endsAt: iso(END),
    title: "Made-up ledger review",
    description: "",
    organizer: null,
    attendees: [invited("user@example.com", null, true), invited("maya.okafor@example.com", "Maya Okafor")],
    conferenceUrl: "https://meet.example.com/made-up-ledger",
    link: null,
    updatedAt: null,
    ...members
  }
}

/** A meeting as a window is shown it. */
function shown({ eventId, title, startsAt, endsAt }: CalendarRow) {
  return { accountId: GOOGLE_ACCOUNT, eventId, title, startsAt, endsAt }
}

function iso(ms: number): string {
  return new Date(ms).toISOString()
}

/** What a read of the account's calendar that ended well at `at` leaves: its rows, then how it ended. */
function readWell(db: Db, rows: readonly CalendarRow[], at: number): void {
  replaceCalendarWindow(db, GOOGLE_ACCOUNT, { from: iso(at - 1_800_000), to: iso(at + 64_800_000), rows, leftOut: [], at: iso(at) })
  saveCalendarRead(db, GOOGLE_ACCOUNT, { at: iso(at), error: null, limitedUntil: null })
}

/**
 * A bench on a clock at `now`, with a Google account whose calendar a read that ended well at READ_AT stored as `rows`, the switches
 * written as given, and the meeting calendar over them, whose session stands as `session.standing` says: a meeting is in session.
 */
function calendarBench(now: number, rows: readonly CalendarRow[], switches: { brief: boolean; cue: boolean }) {
  const bench = openBench(new FakeClock(now))
  insertAccount(bench.db, {
    id: GOOGLE_ACCOUNT,
    source: "google",
    label: "A made-up calendar",
    config: {},
    status: "connected",
    createdAt: iso(READ_AT)
  })
  readWell(bench.db, rows, READ_AT)
  writeSettings(bench.db, { "meeting.brief": switches.brief, "meeting.cue": switches.cue }, bench.logger)
  const session = { standing: IN_SESSION }
  const calendar = createMeetingCalendar({ ...bench, standing: () => session.standing })
  return { ...bench, session, calendar }
}

describe("what calendar.events answers", () => {
  test("is nothing while both switches are off, though the calendar's rows are stored and a meeting is in session", () => {
    const { calendar } = calendarBench(START, [review()], { brief: false, cue: false })

    expect(calendar.view()).toEqual(NOTHING)
  })

  test("with the cue on, cues the meeting from a minute before its start until ten minutes after it, and offers nothing while none is in session", () => {
    const { calendar, clock, session } = calendarBench(START - 60_001, [review()], { brief: false, cue: true })
    session.standing = IDLE
    const cued = { ...NOTHING, cue: shown(review()) }

    expect(calendar.view()).toEqual(NOTHING)
    clock.advance(1)
    expect(calendar.view()).toEqual(cued)
    clock.advance(START + 599_999 - clock.now())
    expect(calendar.view()).toEqual(cued)
    clock.advance(1)
    expect(calendar.view()).toEqual(NOTHING)
  })

  test("with the cue off and the brief on, cues nothing, and offers the meeting from ten minutes before its start to its end while one is in session", () => {
    const { calendar, clock, session } = calendarBench(START - 600_001, [review()], { brief: true, cue: false })
    const offered = { ...NOTHING, candidates: [shown(review())] }

    expect(calendar.view()).toEqual(NOTHING)
    clock.advance(1)
    expect(calendar.view()).toEqual(offered)
    clock.advance(START - 60_000 - clock.now())
    expect(calendar.view()).toEqual(offered)
    session.standing = IDLE
    expect(calendar.view()).toEqual(NOTHING)
    session.standing = IN_SESSION
    clock.advance(END - clock.now())
    expect(calendar.view()).toEqual(offered)
    clock.advance(1)
    expect(calendar.view()).toEqual(NOTHING)
  })

  test("offers the meetings nearest first, and cues the one that starts later of two whose cues overlap", () => {
    const later = review({ eventId: "evt-made-up-standup", title: "Made-up standup", startsAt: iso(START + 60_000), endsAt: iso(END) })
    const { calendar, clock } = calendarBench(START + 20_000, [review(), later], { brief: true, cue: true })

    expect(calendar.view()).toEqual({ cue: shown(later), match: null, candidates: [shown(review()), shown(later)] })
    clock.advance(20_000)
    expect(calendar.view()).toEqual({ cue: shown(later), match: null, candidates: [shown(later), shown(review())] })
  })

  test("leaves out the rows of an account whose latest read failed until a read ends well, and a row that read did not return", () => {
    const { calendar, db } = calendarBench(START, [review()], { brief: true, cue: true })
    const both = { cue: shown(review()), match: null, candidates: [shown(review())] }
    expect(calendar.view()).toEqual(both)

    saveCalendarRead(db, GOOGLE_ACCOUNT, { at: iso(START - 300_000), error: "unavailable", limitedUntil: null })
    expect(calendar.view()).toEqual(NOTHING)

    readWell(db, [review()], START - 120_000)
    expect(calendar.view()).toEqual(both)

    saveCalendarRead(db, GOOGLE_ACCOUNT, { at: iso(START - 120_000 + 1), error: null, limitedUntil: null })
    expect(calendar.view()).toEqual(NOTHING)
  })

  test("leaves out the rows of an account whose latest read a limit held back", () => {
    const { calendar, db } = calendarBench(START, [review()], { brief: true, cue: true })

    saveCalendarRead(db, GOOGLE_ACCOUNT, { at: iso(START - 300_000), error: "rate_limited", limitedUntil: iso(START + 600_000) })

    expect(calendar.view()).toEqual(NOTHING)
  })

  test("leaves out an event with one person invited, which is the user's own time", () => {
    const alone = review({ attendees: [invited("user@example.com", null, true)] })
    const { calendar } = calendarBench(START, [alone], { brief: true, cue: true })

    expect(calendar.view()).toEqual(NOTHING)
  })

  test("reads the calendar a day around now, which never cuts a span: a meeting begun two days ago that ends in 1 ms is still offered", () => {
    const long = review({ startsAt: iso(START - 172_800_000), endsAt: iso(START + 1) })
    const { calendar } = calendarBench(START, [long], { brief: true, cue: true })

    expect(calendar.view()).toEqual({ ...NOTHING, candidates: [shown(long)] })
  })
})

describe("calendar.events, called over a socket", () => {
  test("answers what the meeting calendar shows now", async () => {
    const { calendar } = calendarBench(START, [review()], { brief: false, cue: true })
    const { socketPath } = await serveRpc(meetingCalendarHandlers(calendar))
    const peer = await greetedPeer(socketPath)

    expect(await peer.request(1, "calendar.events", {})).toEqual(
      successOf(1, { cue: shown(review()), match: null, candidates: [shown(review())] })
    )
  })
})
