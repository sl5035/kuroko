import type { MethodResult } from "@kuroko/protocol"
import { calendarWanted } from "../ingest/calendar"
import { isoTime } from "../ingest/encoding"
import { choicesAt, cueAt, meetingsOf, READ_AROUND_MS } from "../live/calendar"
import type { Clock } from "../platform/clock"
import type { Logger } from "../platform/logger"
import { readCalendarEvents, readCalendarReads, type StoredCalendarEvent } from "../store/calendar"
import type { Db } from "../store/database"
import { readSettings } from "../store/settings"
import type { ServiceHandlers } from "./rpc"
import type { SessionStanding } from "./session"

type CalendarView = MethodResult<"calendar.events">
type CalendarMeeting = NonNullable<CalendarView["cue"]>

export interface MeetingCalendarSeams {
  db: Db
  clock: Clock
  logger: Logger
  /** Where the core's one session stands. */
  standing(): SessionStanding
}

/** What the core's meetings take from the user's calendar. */
export interface MeetingCalendar {
  /** What calendar.events answers now. */
  view(): CalendarView
}

/** The meeting calendar of a core: of the calendar's rows it trusts only those the latest read of their account ended well with. */
export function createMeetingCalendar({ db, clock, logger, standing }: MeetingCalendarSeams): MeetingCalendar {
  return {
    view() {
      const settings = readSettings(db, logger)
      if (!calendarWanted(settings)) return { cue: null, match: null, candidates: [] }
      const now = clock.now()
      const rows = readCalendarEvents(db, { from: isoTime(now - READ_AROUND_MS), to: isoTime(now + READ_AROUND_MS) })
      const meetings = meetingsOf(rows, readCalendarReads(db))
      const cue = settings["meeting.cue"] ? cueAt(meetings, now, null) : undefined
      const candidates = standing().state === "idle" ? [] : choicesAt(meetings, now)
      return { cue: cue === undefined ? null : shown(cue), match: null, candidates: candidates.map(shown) }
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
