import type { EventName } from "@kuroko/protocol"
import { describe, expect, test } from "vitest"
import { errorFields } from "../../src/platform/logger"
import { createMeetingCalendar, meetingCalendarHandlers } from "../../src/server/meetingCalendar"
import type { SessionStanding } from "../../src/server/session"
import {
  insertAccount,
  insertMeeting,
  readMeeting,
  replaceCalendarWindow,
  saveCalendarRead,
  writeSettings,
  type CalendarAttendeeRow,
  type CalendarRow,
  type Db
} from "../../src/store/index"
import { FakeClock, type MemoryLogger } from "../../src/testing/index"
import { openBench } from "../ingest/support"
import { errorOf, greetedPeer, serveRpc, successOf } from "./support"

// Made up: every event, person and address.

const GOOGLE_ACCOUNT = "acct-calendar"
/** A second Google account of the user's, whose calendar is read by a job of its own. */
const SIDE_ACCOUNT = "acct-calendar-side"
/** The start of the meeting the tests ask about, and its end half an hour later. */
const START = Date.parse("2026-12-07T15:00:00.000Z")
const END = START + 1_800_000
/** When the read that stored the rows ended, unless a test reads again: a quarter of an hour before the start. */
const READ_AT = START - 900_000
const MEETING = "made-up-meeting"
const IN_SESSION: SessionStanding = { state: "live", meetingId: MEETING }
const IDLE: SessionStanding = { state: "idle", meetingId: null }
const NOTHING = { cue: null, match: null, candidates: [] }
const DAY = 86_400_000
const CONFLICT = "no meeting is in session to be matched to a calendar event"
const NOT_FOUND = "that event is no meeting on the calendar now"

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

/** The standup, a minute after the ledger review's start, to its end. */
function standup(): CalendarRow {
  return review({ eventId: "evt-made-up-standup", title: "Made-up standup", startsAt: iso(START + 60_000), endsAt: iso(END) })
}

/** Time the user keeps for themselves at the ledger review's hour: only they are invited. */
function focus(): CalendarRow {
  return review({ eventId: "evt-made-up-focus", title: "Made-up focus time", attendees: [invited("user@example.com", null, true)] })
}

/** A meeting as a window is shown it. */
function shown({ eventId, title, startsAt, endsAt }: CalendarRow, accountId = GOOGLE_ACCOUNT) {
  return { accountId, eventId, title, startsAt, endsAt }
}

/** An event as a click or a choice names it. */
function ref({ eventId }: CalendarRow, accountId = GOOGLE_ACCOUNT) {
  return { accountId, eventId }
}

function iso(ms: number): string {
  return new Date(ms).toISOString()
}

/** What a read of the account's calendar that ended well at `at` leaves: its rows, then how it ended. */
function readWell(db: Db, rows: readonly CalendarRow[], at: number, accountId = GOOGLE_ACCOUNT): void {
  replaceCalendarWindow(db, accountId, { from: iso(at - 1_800_000), to: iso(at + 64_800_000), rows, leftOut: [], at: iso(at) })
  saveCalendarRead(db, accountId, { at: iso(at), error: null, limitedUntil: null })
}

function connectGoogle(db: Db, accountId: string): void {
  insertAccount(db, {
    id: accountId,
    source: "google",
    label: "A made-up calendar",
    config: {},
    status: "connected",
    createdAt: iso(READ_AT)
  })
}

/** Stores a meeting as begun at `at`, as session.start does before the calendar hears of it. */
function begun(db: Db, at: number, meetingId = MEETING): void {
  insertMeeting(db, { id: meetingId, title: null, startedAt: iso(at), keep: true })
}

/** The line a match logs, as far as these tests ask of it. */
function matchedLine(how: string, matched: boolean, meetingId = MEETING) {
  return { level: "info", scope: "calendar", event: "matched", fields: { meetingId, how, matched } }
}

function calendarRecords(logger: MemoryLogger) {
  return logger.records.filter(({ scope }) => scope === "calendar")
}

/** Asserts that the log holds nothing of these invitations: no title, event id, call link, address or name. */
function assertNothingOf(logger: MemoryLogger, rows: readonly CalendarRow[]): void {
  logger.assertNoContent(
    rows.flatMap(({ title, eventId, conferenceUrl, attendees }) => [
      title,
      eventId,
      conferenceUrl ?? "",
      ...attendees.flatMap(({ email, name }) => [email, name ?? ""])
    ])
  )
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
  connectGoogle(bench.db, GOOGLE_ACCOUNT)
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

describe("matching a meeting at its start", () => {
  test("takes the event whose cue was clicked though the rules would take another, tells windows once, and logs nothing of the invitation", () => {
    const { calendar, db, logger, told } = calendarBench(START + 60_000, [review(), standup()], { brief: true, cue: false })
    begun(db, START + 60_000)

    calendar.started(MEETING, ref(review()))

    expect(calendar.view()).toEqual({ cue: null, match: shown(review()), candidates: [shown(standup())] })
    expect(told).toEqual([changedAt(START + 60_000)])
    expect(calendarRecords(logger)).toMatchObject([matchedLine("clicked", true)])
    assertNothingOf(logger, [review(), standup()])
  })

  test("leaves a clicked event with one person invited to the rules", () => {
    const { calendar, db, logger } = calendarBench(START, [review(), focus()], { brief: true, cue: false })
    begun(db, START)

    calendar.started(MEETING, ref(focus()))

    expect(calendar.view().match).toEqual(shown(review()))
    expect(calendarRecords(logger)).toMatchObject([matchedLine("only", true)])
  })

  test("takes a clicked event that the latest read did not return, an hour after its start, as clicked", () => {
    const { calendar, db, logger } = calendarBench(START + 3_600_000, [review()], { brief: true, cue: false })
    saveCalendarRead(db, GOOGLE_ACCOUNT, { at: iso(START + 3_000_000), error: null, limitedUntil: null })
    begun(db, START + 3_600_000)

    calendar.started(MEETING, ref(review()))

    expect(calendar.view()).toEqual({ ...NOTHING, match: shown(review()) })
    expect(calendarRecords(logger)).toMatchObject([matchedLine("clicked", true)])
  })

  test("takes a clicked meeting that ended two days before the start as clicked: its row is read by its key, whenever it was", () => {
    const { calendar, db, logger } = calendarBench(END + 172_800_000, [review()], { brief: true, cue: false })
    begun(db, END + 172_800_000)

    calendar.started(MEETING, ref(review()))

    expect(calendar.view()).toEqual({ ...NOTHING, match: shown(review()) })
    expect(calendarRecords(logger)).toMatchObject([matchedLine("clicked", true)])
  })

  test("matches nothing and runs no rule while the clicked event's own account has not read well, though another's meeting is the only one cued", () => {
    const sync = review({ eventId: "evt-made-up-side-sync", title: "Made-up side sync" })
    const { calendar, db, logger, session } = calendarBench(START, [review()], { brief: true, cue: false })
    connectGoogle(db, SIDE_ACCOUNT)
    readWell(db, [sync], READ_AT, SIDE_ACCOUNT)
    saveCalendarRead(db, GOOGLE_ACCOUNT, { at: iso(START - 60_000), error: "secret_not_held", limitedUntil: null })
    begun(db, START)

    calendar.started(MEETING, ref(review()))

    expect(calendar.view()).toEqual({ ...NOTHING, candidates: [shown(sync, SIDE_ACCOUNT)] })
    begun(db, START, "made-up-meeting-unclicked")
    session.standing = { state: "live", meetingId: "made-up-meeting-unclicked" }
    calendar.started("made-up-meeting-unclicked", undefined)
    expect(calendar.view()).toEqual({ ...NOTHING, match: shown(sync, SIDE_ACCOUNT) })
    expect(calendarRecords(logger)).toMatchObject([matchedLine("none", false), matchedLine("only", true, "made-up-meeting-unclicked")])
  })

  test("with nothing clicked, takes the only meeting cued as it starts, from a minute before its start, and none ten minutes after it", () => {
    const { calendar, clock, db, logger, session } = calendarBench(START - 60_000, [review()], { brief: true, cue: false })
    begun(db, START - 60_000)

    calendar.started(MEETING, undefined)
    expect(calendar.view().match).toEqual(shown(review()))

    clock.advance(START + 600_000 - clock.now())
    begun(db, START + 600_000, "made-up-meeting-late")
    session.standing = { state: "live", meetingId: "made-up-meeting-late" }
    calendar.started("made-up-meeting-late", undefined)

    expect(calendar.view()).toEqual({ ...NOTHING, candidates: [shown(review())] })
    expect(calendarRecords(logger)).toMatchObject([matchedLine("only", true), matchedLine("none", false, "made-up-meeting-late")])
  })

  test("matches a meeting that is carried on as at the moment its row says it began, not the moment it is carried on", () => {
    const { calendar, db, logger } = calendarBench(START + 1_800_000, [review()], { brief: true, cue: false })
    begun(db, START)

    calendar.started(MEETING, undefined)

    expect(calendar.view().match).toEqual(shown(review()))
    expect(calendarRecords(logger)).toMatchObject([matchedLine("only", true)])
  })

  test("shows the match only while its meeting is in session and its account's latest read ended well", () => {
    const { calendar, db, session } = calendarBench(START, [review()], { brief: true, cue: false })
    begun(db, START)
    calendar.started(MEETING, ref(review()))

    saveCalendarRead(db, GOOGLE_ACCOUNT, { at: iso(START), error: "unavailable", limitedUntil: null })
    expect(calendar.view().match).toBeNull()
    readWell(db, [review()], START)
    expect(calendar.view().match).toEqual(shown(review()))
    session.standing = { state: "paused", meetingId: MEETING }
    expect(calendar.view().match).toEqual(shown(review()))
    session.standing = { state: "live", meetingId: "made-up-meeting-other" }
    expect(calendar.view().match).toBeNull()
    session.standing = IDLE
    expect(calendar.view().match).toBeNull()
  })

  test("with both switches off, holds the meeting all the same: it can be matched to none, an event is not found, and nothing is logged", () => {
    const { calendar, db, logger, told } = calendarBench(START, [review()], { brief: false, cue: false })
    begun(db, START)

    calendar.started(MEETING, ref(review()))

    expect(() => calendar.match(null)).not.toThrow()
    expect(() => calendar.match(ref(review()))).toThrow(expect.objectContaining({ code: "not_found", message: NOT_FOUND }))
    expect(calendar.view()).toEqual(NOTHING)
    expect(told).toEqual([])
    expect(calendarRecords(logger)).toEqual([])
  })

  test("a start whose store read fails logs it by its kind, throws nothing, and leaves its meeting to be matched by hand", () => {
    const { calendar, db, logger } = calendarBench(START, [review()], { brief: true, cue: false })
    begun(db, START)
    db.exec("ALTER TABLE meeting RENAME TO meeting_okapi")
    const failure = catching(() => readMeeting(db, MEETING))

    expect(() => calendar.started(MEETING, ref(review()))).not.toThrow()

    expect(calendar.view()).toEqual({ ...NOTHING, candidates: [shown(review())] })
    calendar.match(null)
    calendar.match(ref(review()))
    expect(calendar.view()).toEqual({ ...NOTHING, match: shown(review()) })
    expect(calendarRecords(logger)).toMatchObject([
      { level: "error", scope: "calendar", event: "match_failed", fields: errorFields(failure) },
      matchedLine("chosen", false),
      matchedLine("chosen", true)
    ])
  })
})

describe("correcting the match", () => {
  test("to none: the meeting has no event, which is offered and cued again, windows are told, and the choice is logged", () => {
    const { calendar, db, logger, told } = calendarBench(START, [review()], { brief: true, cue: true })
    begun(db, START)
    calendar.started(MEETING, ref(review()))
    expect(calendar.view()).toEqual({ cue: null, match: shown(review()), candidates: [] })

    calendar.match(null)

    expect(calendar.view()).toEqual({ cue: shown(review()), match: null, candidates: [shown(review())] })
    expect(told).toEqual([changedAt(START), changedAt(START)])
    expect(calendarRecords(logger)).toMatchObject([matchedLine("clicked", true), matchedLine("chosen", false)])
  })

  test("to another meeting: that one is the match, the first is offered, and once the session is over the cue leaves out the one chosen", () => {
    const { calendar, db, logger, session } = calendarBench(START + 60_000, [review(), standup()], { brief: true, cue: true })
    begun(db, START + 60_000)
    calendar.started(MEETING, ref(review()))
    expect(calendar.view()).toEqual({ cue: shown(standup()), match: shown(review()), candidates: [shown(standup())] })

    calendar.match(ref(standup()))

    expect(calendar.view()).toEqual({ cue: shown(review()), match: shown(standup()), candidates: [shown(review())] })
    session.standing = IDLE
    expect(calendar.view()).toEqual({ cue: shown(review()), match: null, candidates: [] })
    expect(calendarRecords(logger)).toMatchObject([matchedLine("clicked", true), matchedLine("chosen", true)])
    assertNothingOf(logger, [review(), standup()])
  })

  test("is refused with conflict before any meeting started, while none is in session and while the one in session is another", () => {
    const { calendar, db, session } = calendarBench(START, [review()], { brief: true, cue: true })
    const conflict = expect.objectContaining({ code: "conflict", message: CONFLICT })

    expect(() => calendar.match(null)).toThrow(conflict)
    begun(db, START)
    calendar.started(MEETING, undefined)
    session.standing = IDLE
    expect(() => calendar.match(null)).toThrow(conflict)
    session.standing = { state: "live", meetingId: "made-up-meeting-other" }
    expect(() => calendar.match(null)).toThrow(conflict)

    session.standing = IN_SESSION
    expect(calendar.view().match).toEqual(shown(review()))
  })

  test("is refused with not_found for an event the calendar does not hold, one of one person, and one its latest read did not return", () => {
    const { calendar, db, logger } = calendarBench(START, [review(), focus()], { brief: true, cue: false })
    begun(db, START)
    calendar.started(MEETING, undefined)
    const notFound = expect.objectContaining({ code: "not_found", message: NOT_FOUND })

    expect(() => calendar.match({ accountId: GOOGLE_ACCOUNT, eventId: "evt-made-up-nothing" })).toThrow(notFound)
    expect(() => calendar.match(ref(review(), "acct-made-up-elsewhere"))).toThrow(notFound)
    expect(() => calendar.match(ref(focus()))).toThrow(notFound)
    saveCalendarRead(db, GOOGLE_ACCOUNT, { at: iso(START), error: null, limitedUntil: null })
    expect(() => calendar.match(ref(review()))).toThrow(notFound)

    expect(calendarRecords(logger)).toMatchObject([matchedLine("only", true)])
  })
})

describe("calendar.match, called over a socket", () => {
  test("answers conflict while no meeting is in session, not_found for an event that is no meeting, and nothing once it is matched to none", async () => {
    const { calendar, db, session } = calendarBench(START, [review(), focus()], { brief: true, cue: true })
    begun(db, START)
    calendar.started(MEETING, undefined)
    const { socketPath } = await serveRpc(meetingCalendarHandlers(calendar))
    const peer = await greetedPeer(socketPath)

    session.standing = IDLE
    const idle = await peer.request(1, "calendar.match", { event: null })
    session.standing = IN_SESSION
    const unknown = await peer.request(2, "calendar.match", { event: { accountId: GOOGLE_ACCOUNT, eventId: "evt-made-up-nothing" } })
    const alone = await peer.request(3, "calendar.match", { event: ref(focus()) })
    const none = await peer.request(4, "calendar.match", { event: null })

    expect(idle).toEqual(errorOf(1, "conflict", CONFLICT))
    expect(unknown).toEqual(errorOf(2, "not_found", NOT_FOUND))
    expect(alone).toEqual(errorOf(3, "not_found", NOT_FOUND))
    expect(none).toEqual(successOf(4, {}))
    expect(calendar.view().match).toBeNull()
  })
})

/** What a call threw. */
function catching(call: () => unknown): unknown {
  try {
    call()
  } catch (err) {
    return err
  }
  throw new Error("the call threw nothing")
}
