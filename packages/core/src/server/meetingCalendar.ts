import { type EventName, type EventParams, type MethodResult, RpcError, type Settings } from "@kuroko/protocol"
import { calendarWanted } from "../ingest/calendar"
import { isoTime } from "../ingest/encoding"
import { buildBrief, type MeetingBrief } from "../ledger/brief"
import {
  type CalendarEventRef,
  choicesAt,
  cueAt,
  eventHolds,
  FEWEST_INVITED,
  isEvent,
  matchEvent,
  type MatchHow,
  meetingsOf,
  nextChange,
  READ_AROUND_MS,
  readEndedWell,
  readsUnsettled
} from "../live/calendar"
import type { Cancel, Clock } from "../platform/clock"
import { errorFields, type Logger } from "../platform/logger"
import { type CalendarRow, readCalendarEvent, readCalendarEvents, readCalendarReads, type StoredCalendarEvent } from "../store/calendar"
import type { Db } from "../store/database"
import { readMeeting } from "../store/meetings"
import { readSettings } from "../store/settings"
import type { ServiceHandlers } from "./rpc"
import type { SessionStanding } from "./session"

type CalendarView = MethodResult<"calendar.events">
type CalendarMeeting = NonNullable<CalendarView["cue"]>

/** What windows are taken to have been told before the first telling: a core with nothing to show tells nothing. */
const NOTHING_TOLD = JSON.stringify({ cue: null, match: null, candidates: [] })

export interface MeetingCalendarSeams {
  db: Db
  clock: Clock
  logger: Logger
  /** Where the core's one session stands. */
  standing(): SessionStanding
  /** Sends an event to every connection subscribed to it. */
  publish<E extends EventName>(event: E, params: EventParams<E>): void
}

/** What the core's meetings take from the user's calendar. */
export interface MeetingCalendar {
  /** What calendar.events answers now. */
  view(): CalendarView
  /**
   * Holds the meeting that has just started, with no event, then, while a switch is on, matches it as at the moment its row says it
   * started and builds its brief while the brief is on. A match that found nothing while a read had not ended well waits. Never throws.
   */
  started(meetingId: string, clicked: CalendarEventRef | undefined): void
  /** Matches the meeting in session to the event named, or to none; throws the RpcError `conflict` or `not_found`. */
  match(event: CalendarEventRef | null): void
  /** The brief of the meeting while it is the one in session, is matched, the brief is on and its match still holds. */
  briefFor(meetingId: string): MeetingBrief | undefined
  /** The names of the people the brief of the meeting in session names, in its order; none without a brief. */
  attendeeNames(): string[]
  /**
   * Told after a calendar read ended, a setting changed or the Mac woke: makes a match that waits, keeps the brief in step with the
   * switch and its event's row, tells windows when what calendar.events answers changed, and times the next change. Never throws.
   */
  changed(): void
  /** Cancels the timer, as the core stops and before its store closes. */
  stop(): void
}

/** What a look at the calendar finds at a moment: the view, and the meetings it was worked out from, none while both switches are off. */
interface Look {
  view: CalendarView
  meetings: StoredCalendarEvent[]
  now: number
}

/** The meeting that started last: the cue the user clicked to start it, the event it is matched to, and that event's brief. */
interface Held {
  meetingId: string
  clicked: CalendarEventRef | null
  event: CalendarEventRef | null
  /** Whether a match that found nothing while a read had not ended well is made again once one has. */
  waiting: boolean
  brief: HeldBrief | undefined
}

/** A brief, and what of its event's row it was built from: a row that says something else builds it again. */
interface HeldBrief {
  brief: MeetingBrief
  from: string
}

/** The meeting calendar of a core: of the calendar's rows it trusts only those the latest read of their account ended well with. */
export function createMeetingCalendar({ db, clock, logger, standing, publish }: MeetingCalendarSeams): MeetingCalendar {
  let told = NOTHING_TOLD
  let cancelTimer: Cancel | undefined
  let stopped = false
  let held: Held | undefined
  // What the last start or choice matched: the meeting just had is not cued again.
  let lastMatched: CalendarEventRef | null = null

  function look(): Look {
    const settings = readSettings(db, logger)
    const now = clock.now()
    if (!calendarWanted(settings)) return { view: { cue: null, match: null, candidates: [] }, meetings: [], now }
    const reads = readCalendarReads(db)
    const meetings = meetingsOf(readCalendarEvents(db, { from: isoTime(now - READ_AROUND_MS), to: isoTime(now + READ_AROUND_MS) }), reads)
    const { state, meetingId } = standing()
    const matched = state !== "idle" && held?.meetingId === meetingId ? held.event : null
    const row = matched === null ? undefined : readCalendarEvent(db, matched.accountId, matched.eventId)
    const cue = settings["meeting.cue"] ? cueAt(meetings, now, lastMatched) : undefined
    const candidates = state === "idle" ? [] : choicesAt(meetings, now).filter((meeting) => !isEvent(meeting, matched))
    return {
      view: {
        cue: cue === undefined ? null : shown(cue),
        match: row !== undefined && eventHolds(row, reads) ? shown(row) : null,
        candidates: candidates.map(shown)
      },
      meetings,
      now
    }
  }

  function tell(view: CalendarView): void {
    const text = JSON.stringify(view)
    if (text === told) return
    publish("calendar.changed", {})
    told = text
  }

  function tellNow(): void {
    // What was done stands either way, and windows hear of it at the next change.
    try {
      tell(look().view)
    } catch (err) {
      logger.error("calendar", "cue_failed", errorFields(err))
    }
  }

  function changed(): void {
    if (stopped) return
    cancelTimer?.()
    cancelTimer = undefined
    // Its callers have done their own work already, and a timer has nobody to throw to.
    try {
      keepHeldInStep(readSettings(db, logger))
      const { view, meetings, now } = look()
      tell(view)
      const next = nextChange(meetings, now)
      if (next !== undefined) cancelTimer = clock.setTimeout(changed, next - now)
    } catch (err) {
      logger.error("calendar", "cue_failed", errorFields(err))
    }
  }

  /** Makes the held meeting's match while it waits, and keeps its brief in step with the switch and its event's row. */
  function keepHeldInStep(settings: Settings): void {
    if (held === undefined) return
    if (!calendarWanted(settings)) {
      held = { ...held, waiting: false, brief: undefined }
      return
    }
    const { state, meetingId } = standing()
    if (state === "idle" || meetingId !== held.meetingId) return
    if (held.waiting) {
      const { next, how } = attempted(held, settings)
      held = next
      if (next.event !== null) lastMatched = next.event
      if (!next.waiting) logMatched(next, how)
    }
    if (!settings["meeting.brief"]) {
      held = { ...held, brief: undefined }
      return
    }
    if (held.event === null) return
    const row = readCalendarEvent(db, held.event.accountId, held.event.eventId)
    if (row !== undefined && eventHolds(row, readCalendarReads(db)) && held.brief?.from !== contentOf(row)) {
      held = { ...held, brief: briefOf(row) }
    }
  }

  /** The held meeting after a match attempt: matched, with its brief while the brief is on, or still without its event. */
  function attempted(current: Held, settings: Settings): { next: Held; how: MatchHow } {
    const { event, how, waiting } = attempt(current)
    if (event === undefined) return { next: { ...current, waiting }, how }
    const brief = settings["meeting.brief"] ? briefOf(event) : undefined
    return { next: { ...current, event: refOf(event), waiting: false, brief }, how }
  }

  /**
   * The event a meeting is, by the cue clicked to start it or by the rules, as at the moment its row says it started, and whether a
   * match that found nothing waits for a read that ends well.
   */
  function attempt({ meetingId, clicked }: Held): ReturnType<typeof matchEvent> & { waiting: boolean } {
    const meeting = readMeeting(db, meetingId)
    if (meeting === undefined) throw new Error(`meeting ${meetingId} has no row to be matched by its start`)
    const at = Date.parse(meeting.startedAt)
    const reads = readCalendarReads(db)
    const row = clicked === null ? undefined : readCalendarEvent(db, clicked.accountId, clicked.eventId)
    // The clicked event's own account has not read well: another account's meeting is never matched by the rules in its place.
    if (row !== undefined && row.attendees.length >= FEWEST_INVITED && !readEndedWell(reads, row.accountId)) {
      return { event: undefined, how: "none", waiting: true }
    }
    const rows = readCalendarEvents(db, { from: isoTime(at - READ_AROUND_MS), to: isoTime(at + READ_AROUND_MS) })
    const found = matchEvent(meetingsOf(rows, reads), at, row !== undefined && eventHolds(row, reads) ? row : undefined)
    return { ...found, waiting: found.event === undefined && readsUnsettled(reads) }
  }

  function briefOf(row: CalendarRow): HeldBrief {
    return { brief: buildBrief(db, row), from: contentOf(row) }
  }

  /** Logs how the meeting was matched, by counts alone: nothing of the invitation. */
  function logMatched({ meetingId, event, waiting, brief }: Held, how: MatchHow): void {
    const { people, links } = brief?.brief ?? { people: [], links: [] }
    logger.info("calendar", "matched", { meetingId, how, matched: event !== null, waiting, people: people.length, links: links.length })
  }

  function briefFor(meetingId: string): MeetingBrief | undefined {
    const current = held
    if (current?.brief === undefined || current.event === null || current.meetingId !== meetingId) return undefined
    const { state, meetingId: inSession } = standing()
    if (state === "idle" || inSession !== meetingId || !readSettings(db, logger)["meeting.brief"]) return undefined
    const row = readCalendarEvent(db, current.event.accountId, current.event.eventId)
    return row !== undefined && eventHolds(row, readCalendarReads(db)) ? current.brief.brief : undefined
  }

  return {
    view: () => look().view,
    started(meetingId, clicked) {
      held = { meetingId, clicked: clicked ?? null, event: null, waiting: false, brief: undefined }
      // The session has started either way: a meeting a failure left with no event can still be matched by hand.
      try {
        const settings = readSettings(db, logger)
        if (calendarWanted(settings)) {
          const { next, how } = attempted(held, settings)
          held = next
          if (next.event !== null) lastMatched = next.event
          logMatched(next, how)
        }
      } catch (err) {
        logger.error("calendar", "match_failed", errorFields(err))
      }
      tellNow()
    },
    match(event) {
      const { state, meetingId } = standing()
      if (held === undefined || state === "idle" || meetingId !== held.meetingId) {
        throw new RpcError("conflict", "no meeting is in session to be matched to a calendar event")
      }
      const settings = readSettings(db, logger)
      const wanted = calendarWanted(settings)
      const row = event === null || !wanted ? undefined : readCalendarEvent(db, event.accountId, event.eventId)
      if (event !== null && (row === undefined || meetingsOf([row], readCalendarReads(db)).length === 0)) {
        throw new RpcError("not_found", "that event is no meeting on the calendar now")
      }
      const chosen = row === undefined ? null : refOf(row)
      const brief = row !== undefined && settings["meeting.brief"] ? briefOf(row) : undefined
      held = { ...held, event: chosen, waiting: false, brief }
      lastMatched = chosen
      if (wanted) logMatched(held, "chosen")
      tellNow()
    },
    briefFor,
    attendeeNames() {
      const { meetingId } = standing()
      const brief = meetingId === null ? undefined : briefFor(meetingId)
      return brief === undefined ? [] : brief.people.map(({ name }) => name)
    },
    changed,
    stop() {
      stopped = true
      cancelTimer?.()
      cancelTimer = undefined
    }
  }
}

/** The methods that show a window the meeting Listen is cued for and the meetings the one in session could be, and correct its match. */
export function meetingCalendarHandlers(
  calendar: Pick<MeetingCalendar, "view" | "match">
): Pick<ServiceHandlers, "calendar.events" | "calendar.match"> {
  return {
    "calendar.events": () => calendar.view(),
    "calendar.match"({ event }) {
      calendar.match(event)
      return {}
    }
  }
}

function shown({ accountId, eventId, title, startsAt, endsAt }: StoredCalendarEvent): CalendarMeeting {
  return { accountId, eventId, title, startsAt, endsAt }
}

function refOf({ accountId, eventId }: CalendarEventRef): CalendarEventRef {
  return { accountId, eventId }
}

/** What of an event's row its brief is built from. */
function contentOf({ title, description, attendees }: CalendarRow): string {
  return JSON.stringify([title, description, attendees])
}
