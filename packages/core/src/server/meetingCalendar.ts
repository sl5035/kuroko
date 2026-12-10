import type { EventName, EventParams, MethodResult } from "@kuroko/protocol"
import { calendarWanted } from "../ingest/calendar"
import { isoTime } from "../ingest/encoding"
import { choicesAt, cueAt, meetingsOf, nextChange, READ_AROUND_MS } from "../live/calendar"
import type { Cancel, Clock } from "../platform/clock"
import { errorFields, type Logger } from "../platform/logger"
import { readCalendarEvents, readCalendarReads, type StoredCalendarEvent } from "../store/calendar"
import type { Db } from "../store/database"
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
   * Told after a calendar read ended, a setting changed or the Mac woke: tells windows when what calendar.events answers changed, and
   * times the next change. Never throws.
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

/** The meeting calendar of a core: of the calendar's rows it trusts only those the latest read of their account ended well with. */
export function createMeetingCalendar({ db, clock, logger, standing, publish }: MeetingCalendarSeams): MeetingCalendar {
  let told = NOTHING_TOLD
  let cancelTimer: Cancel | undefined
  let stopped = false

  function look(): Look {
    const settings = readSettings(db, logger)
    const now = clock.now()
    if (!calendarWanted(settings)) return { view: { cue: null, match: null, candidates: [] }, meetings: [], now }
    const rows = readCalendarEvents(db, { from: isoTime(now - READ_AROUND_MS), to: isoTime(now + READ_AROUND_MS) })
    const meetings = meetingsOf(rows, readCalendarReads(db))
    const cue = settings["meeting.cue"] ? cueAt(meetings, now, null) : undefined
    const candidates = standing().state === "idle" ? [] : choicesAt(meetings, now)
    return { view: { cue: cue === undefined ? null : shown(cue), match: null, candidates: candidates.map(shown) }, meetings, now }
  }

  function changed(): void {
    if (stopped) return
    cancelTimer?.()
    cancelTimer = undefined
    // Its callers have done their own work already, and a timer has nobody to throw to.
    try {
      const { view, meetings, now } = look()
      const text = JSON.stringify(view)
      if (text !== told) {
        publish("calendar.changed", {})
        told = text
      }
      const next = nextChange(meetings, now)
      if (next !== undefined) cancelTimer = clock.setTimeout(changed, next - now)
    } catch (err) {
      logger.error("calendar", "cue_failed", errorFields(err))
    }
  }

  return {
    view: () => look().view,
    changed,
    stop() {
      stopped = true
      cancelTimer?.()
      cancelTimer = undefined
    }
  }
}

/** The method that shows a window the meeting Listen is cued for and the meetings the one in session could be. */
export function meetingCalendarHandlers(calendar: Pick<MeetingCalendar, "view">): Pick<ServiceHandlers, "calendar.events"> {
  return { "calendar.events": () => calendar.view() }
}

function shown({ accountId, eventId, title, startsAt, endsAt }: StoredCalendarEvent): CalendarMeeting {
  return { accountId, eventId, title, startsAt, endsAt }
}
