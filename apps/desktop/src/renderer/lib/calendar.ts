import type { MethodResult, Settings } from "@kuroko/protocol"
import { t } from "@shared/i18n"
import type { CalendarEventRef, CoreEvent, CoreFailure, MeetingStartOptions } from "@shared/ipc"
import type { MeetingStanding } from "./meetingState"
import { timeOfDay } from "./meetings"
import { failureInWords } from "./unread"

/** What the toolbar shows of the calendar, as the core says it. */
export type CalendarView = MethodResult<"calendar.events">

/** A meeting on the calendar as the toolbar shows it. */
export type CalendarMeeting = NonNullable<CalendarView["cue"]>

/** One entry of the menu that corrects the match: an event, or none. */
export interface MatchChoice {
  event: CalendarEventRef | null
  label: string
}

/** The view before the core has answered, and after a call that failed: no cue, no match, nothing to choose. */
export const NO_CALENDAR: CalendarView = { cue: null, match: null, candidates: [] }

/** The most meetings the menu that corrects the match offers, nearest first: what the toolbar's window holds with "No event" under them. */
export const MOST_MATCH_CHOICES = 3

/** Whether an event of the core can change what calendar.events answers. */
export function asksCalendarAgain(said: CoreEvent): boolean {
  switch (said.event) {
    case "calendar.changed":
    case "session.state":
    case "sources.changed":
      return true
    case "settings.changed":
      return said.params.keys.some((key) => key === "meeting.brief" || key === "meeting.cue")
    default:
      return false
  }
}

/** The cue Listen is marked with: only while no meeting is in session or waiting for a core. */
export function cueShown(view: CalendarView, meeting: Pick<MeetingStanding, "state" | "waiting">): CalendarMeeting | null {
  return meeting.state === "idle" && !meeting.waiting ? view.cue : null
}

/** What Listen asks the shell for: the cue's event goes with it, and nothing else of the cue. */
export function startOptions(cue: CalendarMeeting | null, unkept: boolean): MeetingStartOptions {
  if (cue === null) return { keep: !unkept }
  return { keep: !unkept, event: { accountId: cue.accountId, eventId: cue.eventId } }
}

/** A meeting's title as the toolbar writes it: the invitation's own, or words that say it has none. */
export function eventTitle(event: CalendarMeeting): string {
  return event.title === "" ? t("Untitled event") : event.title
}

/** Whether the toolbar holds the match's slot: in a meeting while either switch is on, whatever the core says of the calendar. */
export function matchSlotShown(
  settings: Pick<Settings, "meeting.brief" | "meeting.cue"> | null,
  meeting: Pick<MeetingStanding, "state">
): boolean {
  return settings !== null && (settings["meeting.brief"] || settings["meeting.cue"]) && meeting.state !== "idle"
}

/** The menu's entries: at most MOST_MATCH_CHOICES candidates, then "No event" when the meeting is matched. */
export function matchChoices(view: CalendarView): MatchChoice[] {
  const choices = view.candidates.slice(0, MOST_MATCH_CHOICES).map((meeting): MatchChoice => ({
    event: { accountId: meeting.accountId, eventId: meeting.eventId },
    label: t("{title} · {time}", { title: eventTitle(meeting), time: timeOfDay(meeting.startsAt) })
  }))
  return view.match === null ? choices : [...choices, { event: null, label: t("No event") }]
}

/** What the toolbar says of a correction of the match that the core refused. */
export function matchFailureInWords(error: CoreFailure): string {
  return error.code === "not_found" ? t("That event is no longer on your calendar. Choose another from the menu.") : failureInWords(error)
}

/** What the brief's switch sends while it is on, and to whom. */
export function briefSwitchInWords(): string {
  return t(
    "While a meeting matched to an event of your Google calendar is in session, the answer model is sent, with each question of that meeting, the event's title, the names of the people invited and what the invitation names, as context it may not cite. With key terms on, the names of the people invited also go to your speech-to-text provider."
  )
}

/** What the cue's switch shows while it is on, and that it starts nothing. */
export function cueSwitchInWords(): string {
  return t(
    "From a minute before a meeting on your calendar starts until ten minutes after, a dot on Listen marks it, and Listen's tip names it. Kuroko starts listening only when you ask it to, with Listen or a shortcut you set."
  )
}

/** When the calendar is read for either switch, and what is read and kept while both are off. */
export function calendarReadInWords(): string {
  return t(
    "While either is on, Kuroko reads your Google calendar every five minutes, and uses none of it while the last read did not succeed. While both are off, it reads none of your calendar and keeps no row of it. Connect Google under Sources."
  )
}
