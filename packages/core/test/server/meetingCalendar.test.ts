import type { EventName } from "@kuroko/protocol"
import { describe, expect, test } from "vitest"
import type { MeetingBrief } from "../../src/ledger/brief"
import { errorFields } from "../../src/platform/logger"
import { createMeetingCalendar, meetingCalendarHandlers } from "../../src/server/meetingCalendar"
import type { SessionStanding } from "../../src/server/session"
import {
  insertAccount,
  insertMeeting,
  readMeeting,
  replaceCalendarWindow,
  saveCalendarRead,
  setAccountStatus,
  writeSettings,
  type CalendarAttendeeRow,
  type CalendarRow,
  type Db
} from "../../src/store/index"
import { FakeClock, type MemoryLogger } from "../../src/testing/index"
import { ACCOUNT, append, at, numberFourteen, openBench, removal, type Bench } from "../ingest/support"
import { errorOf, greetedPeer, sampleBench, serveRpc, successOf } from "./support"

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
/**
 * The ledger review's brief on a bench that knows nobody: Maya Okafor as the invitation names her, and the user, whom it does not
 * name, read from the review's event alone.
 */
const REVIEW_BRIEF: MeetingBrief = {
  title: "Made-up ledger review",
  people: [{ name: "Maya Okafor", self: false }],
  others: 1,
  links: [],
  objects: [{ accountId: GOOGLE_ACCOUNT, source: "google", objectId: "evt-made-up-ledger-review" }]
}
/** The standup's brief: the same people, under its own title and event. */
const STANDUP_BRIEF: MeetingBrief = {
  ...REVIEW_BRIEF,
  title: "Made-up standup",
  objects: [{ accountId: GOOGLE_ACCOUNT, source: "google", objectId: "evt-made-up-standup" }]
}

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

/** The ledger review with Theo Brandt invited too. */
function reviewWithTheo(): CalendarRow {
  return review({ attendees: [...review().attendees, invited("theo.brandt@example.com", "Theo Brandt")] })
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

/** The line of a start that found nothing while a read had not ended well: it waits for one that does. */
function waitingLine(meetingId = MEETING) {
  return { level: "info", scope: "calendar", event: "matched", fields: { meetingId, how: "none", matched: false, waiting: true } }
}

/** The line of a match that waited, once a read that ended well let it find its event. */
function waitedLine(how: string, meetingId = MEETING) {
  return { level: "info", scope: "calendar", event: "matched", fields: { meetingId, how, matched: true, waiting: false } }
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
 */
function calendarBench(now: number, rows: readonly CalendarRow[], switches: { brief: boolean; cue: boolean }) {
  return calendarOn(openBench(new FakeClock(now)), rows, switches)
}

/** The same over a bench of the test's own, at the moment its clock gives. */
function calendarOn(bench: Bench, rows: readonly CalendarRow[], switches: { brief: boolean; cue: boolean }) {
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

  test("told of a change three times before the cue shows, looks at the calendar once as it shows, not once for each telling", () => {
    const { db, clock, logger, publish, told } = calendarBench(START - 120_000, [review()], { brief: false, cue: true })
    const looked = { times: 0 }
    const standing = (): SessionStanding => {
      looked.times += 1
      return IDLE
    }
    const calendar = createMeetingCalendar({ db, clock, logger, standing, publish })
    calendar.changed()
    calendar.changed()
    calendar.changed()
    looked.times = 0

    clock.advance(60_000)

    expect(told).toEqual([changedAt(START - 60_000)])
    expect(looked.times).toBe(1)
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

  test("leaves the event a start matched out of the cue through a later start that matched nothing, and a later wait that ended with nothing", () => {
    const { calendar, db, logger, session } = calendarBench(START, [review()], { brief: false, cue: true })
    const [carried, waited] = ["made-up-meeting-carried", "made-up-meeting-waited"]
    begun(db, START)
    calendar.started(MEETING, undefined)
    session.standing = IDLE
    expect(calendar.view().cue).toBeNull()

    // Carried on from two hours before, when nothing was cued: the rules find no event, and no read is left to wait for.
    begun(db, START - 7_200_000, carried)
    session.standing = { state: "live", meetingId: carried }
    calendar.started(carried, undefined)
    session.standing = IDLE
    expect(calendar.view().cue).toBeNull()

    connectGoogle(db, SIDE_ACCOUNT)
    saveCalendarRead(db, SIDE_ACCOUNT, { at: iso(START - 60_000), error: "unavailable", limitedUntil: null })
    begun(db, START - 7_200_000, waited)
    session.standing = { state: "live", meetingId: waited }
    calendar.started(waited, undefined)
    readWell(db, [], START, SIDE_ACCOUNT)
    calendar.changed()
    session.standing = IDLE

    expect(calendar.view().cue).toBeNull()
    expect(calendarRecords(logger)).toMatchObject([
      matchedLine("only", true),
      matchedLine("none", false, carried),
      waitingLine(waited),
      { fields: { meetingId: waited, how: "none", matched: false, waiting: false } }
    ])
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

describe("a match that waits for a calendar read that ends well", () => {
  test("takes the clicked meeting once its account's read ends well, and not before: windows are told once, and its brief is built", () => {
    const { calendar, clock, db, logger, told } = calendarBench(START, [review()], { brief: true, cue: false })
    saveCalendarRead(db, GOOGLE_ACCOUNT, { at: iso(START - 60_000), error: "secret_not_held", limitedUntil: null })
    begun(db, START)

    calendar.started(MEETING, ref(review()))
    clock.advance(10_000)
    saveCalendarRead(db, GOOGLE_ACCOUNT, { at: iso(clock.now()), error: "secret_not_held", limitedUntil: null })
    calendar.changed()

    expect(calendar.view()).toEqual(NOTHING)
    expect(calendar.briefFor(MEETING)).toBeUndefined()
    expect(calendarRecords(logger)).toStrictEqual([{ ...waitingLine(), fields: { ...waitingLine().fields, people: 0, links: 0 } }])
    expect(told).toEqual([])

    clock.advance(20_000)
    readWell(db, [review()], clock.now())
    calendar.changed()

    expect(calendar.view()).toEqual({ ...NOTHING, match: shown(review()) })
    expect(told).toEqual([changedAt(START + 30_000)])
    expect(calendar.briefFor(MEETING)).toEqual(REVIEW_BRIEF)
    expect(calendarRecords(logger)).toMatchObject([waitingLine(), waitedLine("clicked")])
    calendar.changed()
    expect(calendarRecords(logger)).toHaveLength(2)
    assertNothingOf(logger, [review()])
  })

  test("leaves a choice made while it waits standing: matched to none, a read that ends well matches nothing", () => {
    const { calendar, clock, db, logger } = calendarBench(START, [review()], { brief: true, cue: false })
    saveCalendarRead(db, GOOGLE_ACCOUNT, { at: iso(START - 60_000), error: "secret_not_held", limitedUntil: null })
    begun(db, START)
    calendar.started(MEETING, ref(review()))

    calendar.match(null)
    clock.advance(30_000)
    readWell(db, [review()], clock.now())
    calendar.changed()

    expect(calendar.view()).toEqual({ ...NOTHING, candidates: [shown(review())] })
    expect(calendar.briefFor(MEETING)).toBeUndefined()
    expect(calendarRecords(logger)).toMatchObject([waitingLine(), matchedLine("chosen", false)])
    expect(calendarRecords(logger)).toHaveLength(2)
  })

  test("with nothing clicked while the only account's read failed, waits, then matches by the rules as at the meeting's start", () => {
    const { calendar, clock, db, logger } = calendarBench(START, [review()], { brief: true, cue: false })
    saveCalendarRead(db, GOOGLE_ACCOUNT, { at: iso(START - 60_000), error: "unavailable", limitedUntil: null })
    begun(db, START)

    calendar.started(MEETING, undefined)
    expect(calendar.view().match).toBeNull()

    clock.advance(1_200_000)
    readWell(db, [review()], clock.now())
    calendar.changed()

    expect(calendar.view()).toEqual({ ...NOTHING, match: shown(review()) })
    expect(calendar.briefFor(MEETING)).toEqual(REVIEW_BRIEF)
    expect(calendarRecords(logger)).toMatchObject([waitingLine(), waitedLine("only")])
  })

  test("waits while the rules find nothing in a healthy account and another's read failed, and matches once that read ends well", () => {
    const sync = review({ eventId: "evt-made-up-side-sync", title: "Made-up side sync" })
    const { calendar, clock, db, logger } = calendarBench(START, [], { brief: true, cue: false })
    connectGoogle(db, SIDE_ACCOUNT)
    readWell(db, [sync], READ_AT, SIDE_ACCOUNT)
    saveCalendarRead(db, SIDE_ACCOUNT, { at: iso(START - 60_000), error: "unavailable", limitedUntil: null })
    begun(db, START)

    calendar.started(MEETING, undefined)
    expect(calendar.view().match).toBeNull()

    clock.advance(30_000)
    readWell(db, [sync], clock.now(), SIDE_ACCOUNT)
    calendar.changed()

    expect(calendar.view().match).toEqual(shown(sync, SIDE_ACCOUNT))
    expect(calendarRecords(logger)).toMatchObject([waitingLine(), waitedLine("only")])
  })

  test("waits, running no rule, while the clicked event's own account has not read well, and takes it as clicked once it has", () => {
    const sync = review({ eventId: "evt-made-up-side-sync", title: "Made-up side sync" })
    const { calendar, clock, db, logger } = calendarBench(START, [review()], { brief: true, cue: false })
    connectGoogle(db, SIDE_ACCOUNT)
    readWell(db, [sync], READ_AT, SIDE_ACCOUNT)
    saveCalendarRead(db, GOOGLE_ACCOUNT, { at: iso(START - 60_000), error: "secret_not_held", limitedUntil: null })
    begun(db, START)

    calendar.started(MEETING, ref(review()))
    calendar.changed()
    expect(calendar.view()).toEqual({ ...NOTHING, candidates: [shown(sync, SIDE_ACCOUNT)] })

    clock.advance(30_000)
    readWell(db, [review()], clock.now())
    calendar.changed()

    expect(calendar.view()).toEqual({ ...NOTHING, match: shown(review()), candidates: [shown(sync, SIDE_ACCOUNT)] })
    expect(calendarRecords(logger)).toMatchObject([waitingLine(), waitedLine("clicked")])
  })

  test("stops waiting once every read ended well though the rules still find nothing, logs that once, and matches nothing later", () => {
    const { calendar, clock, db, logger } = calendarBench(START, [review()], { brief: true, cue: false })
    saveCalendarRead(db, GOOGLE_ACCOUNT, { at: iso(START - 60_000), error: "unavailable", limitedUntil: null })
    begun(db, START)
    calendar.started(MEETING, undefined)

    clock.advance(30_000)
    readWell(db, [], clock.now())
    calendar.changed()
    clock.advance(30_000)
    readWell(db, [review()], clock.now())
    calendar.changed()

    expect(calendar.view()).toEqual({ ...NOTHING, candidates: [shown(review())] })
    expect(calendarRecords(logger)).toMatchObject([waitingLine(), { fields: { how: "none", matched: false, waiting: false } }])
    expect(calendarRecords(logger)).toHaveLength(2)
  })

  test("stops waiting when both switches go off: with a switch on again and a read that ended well, nothing is matched", () => {
    const { calendar, clock, db, logger } = calendarBench(START, [review()], { brief: true, cue: false })
    saveCalendarRead(db, GOOGLE_ACCOUNT, { at: iso(START - 60_000), error: "secret_not_held", limitedUntil: null })
    begun(db, START)
    calendar.started(MEETING, ref(review()))

    writeSettings(db, { "meeting.brief": false }, logger)
    calendar.changed()
    writeSettings(db, { "meeting.brief": true }, logger)
    clock.advance(30_000)
    readWell(db, [review()], clock.now())
    calendar.changed()

    expect(calendar.view()).toEqual({ ...NOTHING, candidates: [shown(review())] })
    expect(calendar.briefFor(MEETING)).toBeUndefined()
    expect(calendarRecords(logger)).toMatchObject([waitingLine()])
    expect(calendarRecords(logger)).toHaveLength(1)
  })

  test("waits no more once its meeting has left the session: a read that ends well then matches nothing, and the cue still shows the event", () => {
    const { calendar, clock, db, logger, session } = calendarBench(START, [review()], { brief: true, cue: true })
    saveCalendarRead(db, GOOGLE_ACCOUNT, { at: iso(START - 60_000), error: "secret_not_held", limitedUntil: null })
    begun(db, START)
    calendar.started(MEETING, ref(review()))

    session.standing = IDLE
    clock.advance(30_000)
    readWell(db, [review()], clock.now())
    calendar.changed()

    expect(calendar.view()).toEqual({ ...NOTHING, cue: shown(review()) })
    expect(calendarRecords(logger)).toMatchObject([waitingLine()])
    expect(calendarRecords(logger)).toHaveLength(1)
  })
})

describe("the brief of the meeting in session", () => {
  test("is its matched event's brief at each call, and none for another meeting, while idle or with the brief off", () => {
    const { calendar, db, logger, session } = calendarBench(START, [review()], { brief: true, cue: true })
    expect(calendar.briefFor(MEETING)).toBeUndefined()
    begun(db, START)
    calendar.started(MEETING, ref(review()))

    const brief = calendar.briefFor(MEETING)

    expect(brief).toEqual(REVIEW_BRIEF)
    expect(calendar.briefFor(MEETING)).toEqual(REVIEW_BRIEF)
    expect(calendar.briefFor("made-up-meeting-other")).toBeUndefined()
    session.standing = { state: "live", meetingId: "made-up-meeting-other" }
    expect(calendar.briefFor(MEETING)).toBeUndefined()
    expect(calendar.briefFor("made-up-meeting-other")).toBeUndefined()
    session.standing = IDLE
    expect(calendar.briefFor(MEETING)).toBeUndefined()
    session.standing = { state: "paused", meetingId: MEETING }
    expect(calendar.briefFor(MEETING)).toEqual(REVIEW_BRIEF)
    writeSettings(db, { "meeting.brief": false }, logger)
    expect(calendar.briefFor(MEETING)).toBeUndefined()
    writeSettings(db, { "meeting.brief": true }, logger)
    expect(calendar.briefFor(MEETING)).toEqual(REVIEW_BRIEF)
  })

  test("is none after a read of its account that failed and once its row is gone, and the same again after a read that ended well", () => {
    const { calendar, clock, db } = calendarBench(START, [review(), standup()], { brief: true, cue: true })
    begun(db, START)
    calendar.started(MEETING, ref(review()))
    expect(calendar.briefFor(MEETING)).toEqual(REVIEW_BRIEF)

    clock.advance(60_000)
    saveCalendarRead(db, GOOGLE_ACCOUNT, { at: iso(clock.now()), error: "unavailable", limitedUntil: null })
    calendar.changed()
    expect(calendar.briefFor(MEETING)).toBeUndefined()

    clock.advance(60_000)
    saveCalendarRead(db, GOOGLE_ACCOUNT, { at: iso(clock.now()), error: null, limitedUntil: null })
    calendar.changed()
    expect(calendar.briefFor(MEETING)).toEqual(REVIEW_BRIEF)

    clock.advance(60_000)
    readWell(db, [standup()], clock.now())
    calendar.changed()
    expect(calendar.briefFor(MEETING)).toBeUndefined()
  })

  test("is that of the event a start or a choice matched, while the brief is on: a choice of another event gives its brief, and one of none gives none", () => {
    const { calendar, db, logger } = calendarBench(START + 60_000, [review(), standup()], { brief: false, cue: true })
    begun(db, START + 60_000)
    calendar.started(MEETING, ref(review()))
    expect(calendar.briefFor(MEETING)).toBeUndefined()
    writeSettings(db, { "meeting.brief": true }, logger)
    expect(calendar.briefFor(MEETING)).toEqual(REVIEW_BRIEF)

    calendar.match(ref(standup()))
    expect(calendar.briefFor(MEETING)).toEqual(STANDUP_BRIEF)
    calendar.match(ref(review()))
    expect(calendar.briefFor(MEETING)).toEqual(REVIEW_BRIEF)
    calendar.match(null)
    expect(calendar.briefFor(MEETING)).toBeUndefined()

    writeSettings(db, { "meeting.brief": false }, logger)
    calendar.match(ref(standup()))
    expect(calendar.briefFor(MEETING)).toBeUndefined()
    writeSettings(db, { "meeting.brief": true }, logger)
    expect(calendar.briefFor(MEETING)).toEqual(STANDUP_BRIEF)
  })

  test.each(["tombstone", "absent"] as const)(
    "links no more, from the next call on, an item the invitation names once its source's %s of it is stored",
    async (op) => {
      const bench = await sampleBench()
      const fourteen = numberFourteen("pull_request", 0)
      append(bench, [fourteen])
      bench.clock.advance(START - bench.clock.now())
      const planned = review({ description: "Made-up: https://github.com/tallybrook/ledger-service/pull/14" })
      const { calendar, db } = calendarOn(bench, [planned], { brief: true, cue: true })
      begun(db, START)
      calendar.started(MEETING, ref(planned))
      expect(calendar.briefFor(MEETING)?.links).toEqual([{ type: "pull_request", label: "#14", title: "Move the writes to the ledger" }])

      append(bench, [removal(op, fourteen, at(1))])

      expect(calendar.briefFor(MEETING)).toEqual(REVIEW_BRIEF)
    }
  )

  test("names nobody and links nothing a source's account gave, from the next call on, once that account is being removed", async () => {
    const bench = await sampleBench()
    bench.clock.advance(START - bench.clock.now())
    const planned = review({
      title: "Made-up ENG-101 review",
      attendees: [invited("user@example.com", null, true), invited("maya@tallybrook.example", null)]
    })
    const { calendar, db } = calendarOn(bench, [planned], { brief: true, cue: true })
    begun(db, START)
    calendar.started(MEETING, ref(planned))
    expect(calendar.briefFor(MEETING)).toMatchObject({ people: [{ name: "Maya Okafor" }], links: [{ label: "ENG-101" }] })
    expect(calendar.attendeeNames()).toEqual(["Maya Okafor"])

    setAccountStatus(db, ACCOUNT, "disconnected")

    expect(calendar.briefFor(MEETING)).toEqual({
      title: "Made-up ENG-101 review",
      people: [],
      others: 2,
      links: [],
      objects: REVIEW_BRIEF.objects
    })
    expect(calendar.attendeeNames()).toEqual([])
  })
})

describe("keeping the brief in step", () => {
  test("follows the switch from the next call on in a meeting matched while it was off, whether or not it was told of the change", () => {
    const { calendar, db, logger } = calendarBench(START, [review()], { brief: false, cue: true })
    begun(db, START)
    calendar.started(MEETING, ref(review()))
    expect(calendar.view().match).toEqual(shown(review()))
    expect(calendar.briefFor(MEETING)).toBeUndefined()

    writeSettings(db, { "meeting.brief": true }, logger)
    expect(calendar.briefFor(MEETING)).toEqual(REVIEW_BRIEF)
    calendar.changed()
    expect(calendar.briefFor(MEETING)).toEqual(REVIEW_BRIEF)

    writeSettings(db, { "meeting.brief": false }, logger)
    expect(calendar.briefFor(MEETING)).toBeUndefined()
    calendar.changed()
    expect(calendar.briefFor(MEETING)).toBeUndefined()
  })

  test("follows the invitation as reads rewrite its title or people, and stays the same when a read changes nothing the brief holds", () => {
    const { calendar, clock, db } = calendarBench(START, [reviewWithTheo()], { brief: true, cue: false })
    begun(db, START)
    calendar.started(MEETING, ref(reviewWithTheo()))
    const first = calendar.briefFor(MEETING)
    expect(first?.people).toEqual([
      { name: "Maya Okafor", self: false },
      { name: "Theo Brandt", self: false }
    ])
    const readAgain = (row: CalendarRow) => {
      clock.advance(60_000)
      readWell(db, [row], clock.now())
      calendar.changed()
      return calendar.briefFor(MEETING)
    }

    expect(readAgain(reviewWithTheo())).toEqual(first)
    expect(readAgain({ ...reviewWithTheo(), conferenceUrl: "https://meet.example.com/made-up-moved", updatedAt: iso(START) })).toEqual(
      first
    )
    const lessTheo = readAgain(review())
    expect(lessTheo).toEqual(REVIEW_BRIEF)
    expect(JSON.stringify(lessTheo)).not.toContain("Theo Brandt")
    expect(readAgain(review({ description: "Made-up notes for the review" }))).toEqual(REVIEW_BRIEF)
    expect(readAgain(review({ description: "Made-up notes for the review", title: "Made-up ledger review, moved" }))).toEqual({
      ...REVIEW_BRIEF,
      title: "Made-up ledger review, moved"
    })
  })
})

describe("the names of the people invited", () => {
  test("are those the brief of the meeting in session names, in its order, and none with the brief off or while no meeting is in session", () => {
    const { calendar, db, logger, session } = calendarBench(START, [reviewWithTheo()], { brief: true, cue: true })
    expect(calendar.attendeeNames()).toEqual([])
    begun(db, START)
    calendar.started(MEETING, ref(reviewWithTheo()))

    expect(calendar.attendeeNames()).toEqual(["Maya Okafor", "Theo Brandt"])
    session.standing = IDLE
    expect(calendar.attendeeNames()).toEqual([])
    session.standing = IN_SESSION
    writeSettings(db, { "meeting.brief": false }, logger)
    expect(calendar.attendeeNames()).toEqual([])
  })
})

describe("the line a match logs", () => {
  test("counts the people and the links of the brief, 0 with the brief off, and names none of them", async () => {
    const bench = await sampleBench()
    bench.clock.advance(START - bench.clock.now())
    const planned = review({
      title: "Made-up ENG-101 review",
      description: "Made-up: https://github.com/tallybrook/ledger-service/pull/214",
      attendees: [
        invited("user@example.com", null, true),
        invited("maya@tallybrook.example", "Made-up Maya"),
        invited("theo@tallybrook.example", "Made-up Theo")
      ]
    })
    const { calendar, db, logger } = calendarOn(bench, [planned], { brief: true, cue: true })
    begun(db, START)

    calendar.started(MEETING, ref(planned))
    const brief = calendar.briefFor(MEETING)
    writeSettings(db, { "meeting.brief": false }, logger)
    calendar.match(ref(planned))

    expect(brief).toMatchObject({
      people: [{ name: "Maya Okafor" }, { name: "Theo Brandt" }],
      others: 1,
      links: [{ label: "ENG-101" }, { label: "#214" }]
    })
    expect(calendarRecords(logger)).toStrictEqual([
      { ...matchedLine("clicked", true), fields: { ...matchedLine("clicked", true).fields, waiting: false, people: 2, links: 2 } },
      { ...matchedLine("chosen", true), fields: { ...matchedLine("chosen", true).fields, waiting: false, people: 0, links: 0 } }
    ])
    assertNothingOf(logger, [planned])
    logger.assertNoContent([
      "Maya Okafor",
      "Theo Brandt",
      "ENG-101",
      "Migrate billing to the new ledger service",
      "#214",
      "Add the ledger write path"
    ])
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
