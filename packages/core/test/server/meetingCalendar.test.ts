import type { EventName } from "@kuroko/protocol"
import { describe, expect, test } from "vitest"
import { errorFields } from "../../src/platform/logger"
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
const DAY = 86_400_000

/** An event the meeting calendar published, and when, on the bench's clock. */
interface Told {
  event: EventName
  params: unknown
  at: number
}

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

/** What windows are told at `at` when what calendar.events answers changed. */
function changedAt(at: number): Told {
  return { event: "calendar.changed", params: {}, at }
}

/**
 * A bench on a clock at `now`, with a Google account whose calendar a read that ended well at READ_AT stored as `rows`, the switches
 * written as given, and the meeting calendar over them, whose session stands as `session.standing` says: a meeting is in session.
 * `told` is every event it published.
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
  const told: Told[] = []
  const publish = (event: EventName, params: unknown): void => void told.push({ event, params, at: bench.clock.now() })
  const calendar = createMeetingCalendar({ ...bench, standing: () => session.standing, publish })
  return { ...bench, session, told, publish, calendar }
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

describe("telling windows that what calendar.events answers changed", () => {
  test("tells nothing and times nothing while both switches are off, over a day; with the cue on, tells nothing at first of no meeting", () => {
    const off = calendarBench(START - 60_000, [review()], { brief: false, cue: false })
    off.calendar.changed()

    expect(off.clock.nextTimerAt()).toBeUndefined()
    off.clock.advance(DAY)
    expect(off.told).toEqual([])

    const empty = calendarBench(START - 60_000, [], { brief: false, cue: true })
    empty.calendar.changed()

    expect(empty.told).toEqual([])
    expect(empty.clock.nextTimerAt()).toBeUndefined()
  })

  test("with the cue on, tells as the cue shows and as it goes, on its own clock, and at no other moment of the day", () => {
    const { calendar, clock, session, told } = calendarBench(START - 120_000, [review()], { brief: false, cue: true })
    session.standing = IDLE
    calendar.changed()

    clock.advance(59_999)
    expect(told).toEqual([])
    clock.advance(1)
    expect(told).toEqual([changedAt(START - 60_000)])
    expect(calendar.view().cue).toEqual(shown(review()))
    clock.advance(START + 599_999 - clock.now())
    expect(told).toEqual([changedAt(START - 60_000)])
    clock.advance(1)
    expect(told).toEqual([changedAt(START - 60_000), changedAt(START + 600_000)])
    expect(calendar.view().cue).toBeNull()
    clock.advance(DAY)
    expect(told).toHaveLength(2)
  })

  test("with the cue off and the brief on, tells as the meeting in session can first be matched to the event, and as it no longer can", () => {
    const { calendar, clock, told } = calendarBench(START - 900_000, [review()], { brief: true, cue: false })
    calendar.changed()

    clock.advance(START - 600_001 - clock.now())
    expect(told).toEqual([])
    clock.advance(1)
    expect(told).toEqual([changedAt(START - 600_000)])
    expect(calendar.view().candidates).toEqual([shown(review())])
    clock.advance(START - 60_000 - clock.now())
    expect(calendar.view().cue).toBeNull()
    clock.advance(END - clock.now())
    expect(told).toEqual([changedAt(START - 600_000)])
    clock.advance(1)
    expect(told).toEqual([changedAt(START - 600_000), changedAt(END + 1)])
    expect(calendar.view().candidates).toEqual([])
  })

  test("tells once of a meeting a read stored and once of its title rewritten, and nothing when told of a change that changed nothing", () => {
    const { calendar, db, session, told } = calendarBench(START, [], { brief: false, cue: true })
    session.standing = IDLE
    calendar.changed()
    expect(told).toEqual([])

    readWell(db, [review()], START)
    calendar.changed()
    expect(told).toEqual([changedAt(START)])

    readWell(db, [review({ title: "Made-up ledger review, moved" })], START)
    calendar.changed()
    expect(told).toEqual([changedAt(START), changedAt(START)])
    expect(calendar.view().cue?.title).toBe("Made-up ledger review, moved")

    calendar.changed()
    expect(told).toHaveLength(2)
  })

  test("tells as a read that failed takes the cue away, and as a read that ended well brings it back", () => {
    const { calendar, clock, db, session, told } = calendarBench(START, [review()], { brief: false, cue: true })
    session.standing = IDLE
    calendar.changed()
    expect(told).toEqual([changedAt(START)])

    clock.advance(60_000)
    saveCalendarRead(db, GOOGLE_ACCOUNT, { at: iso(clock.now()), error: "unavailable", limitedUntil: null })
    calendar.changed()
    expect(told).toEqual([changedAt(START), changedAt(START + 60_000)])
    expect(calendar.view().cue).toBeNull()

    clock.advance(60_000)
    readWell(db, [review()], clock.now())
    calendar.changed()
    expect(told).toEqual([changedAt(START), changedAt(START + 60_000), changedAt(START + 120_000)])
    expect(calendar.view().cue).toEqual(shown(review()))
  })

  test("once stopped, tells nothing at the moment a cue shows and does nothing when told of a change", () => {
    const { calendar, clock, session, told } = calendarBench(START - 120_000, [review()], { brief: false, cue: true })
    session.standing = IDLE
    calendar.changed()
    calendar.stop()

    expect(clock.nextTimerAt()).toBeUndefined()
    clock.advance(60_000)
    calendar.changed()
    expect(clock.nextTimerAt()).toBeUndefined()
    clock.advance(DAY)

    expect(told).toEqual([])
    expect(calendar.view().cue).toBeNull()
  })

  test("a failure on its own clock is logged once by its kind, throws nothing, times nothing more, and nothing of the invitation is logged", () => {
    const { db, clock, logger, publish, told } = calendarBench(START - 120_000, [review()], { brief: false, cue: true })
    const failure = new Error("the session's standing could not be read")
    const session = { fails: false }
    const standing = (): SessionStanding => {
      if (session.fails) throw failure
      return IDLE
    }
    const calendar = createMeetingCalendar({ db, clock, logger, standing, publish })
    calendar.changed()
    session.fails = true

    expect(() => clock.advance(60_000)).not.toThrow()

    expect(told).toEqual([])
    expect(logger.records.filter(({ scope }) => scope === "calendar")).toStrictEqual([
      { level: "error", scope: "calendar", event: "cue_failed", fields: errorFields(failure) }
    ])
    expect(clock.nextTimerAt()).toBeUndefined()
    session.fails = false
    calendar.changed()
    expect(told).toEqual([changedAt(START - 60_000)])
    const { title, eventId, conferenceUrl, attendees } = review()
    logger.assertNoContent([title, eventId, conferenceUrl ?? "", ...attendees.flatMap(({ email, name }) => [email, name ?? ""])])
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
