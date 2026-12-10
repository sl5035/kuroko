import type { CalendarRead, StoredCalendarEvent } from "../store/calendar"

/** How long before a meeting's start its cue shows, in milliseconds: one minute. */
export const CUE_BEFORE_MS = 60_000
/** How long after a meeting's start its cue still shows, in milliseconds: ten minutes. */
export const CUE_AFTER_MS = 600_000
/** How long before its start a meeting is among those the meeting in session can be matched to by hand: ten minutes. */
export const CHOICE_BEFORE_MS = 600_000
/** How far on each side of a moment the calendar's rows are read for these rules, in milliseconds: a day, wider than any span. */
export const READ_AROUND_MS = 86_400_000

/** The fewest people invited to an event that is a meeting, the user and one other: with fewer it is the user's own time. */
export const FEWEST_INVITED = 2

/** A calendar event as a session, a cue or a window names it. */
export interface CalendarEventRef {
  accountId: string
  eventId: string
}

/** How a meeting came to be matched as it is: by its start, or by a choice made later. */
export type MatchHow = "clicked" | "only" | "nearest" | "none" | "chosen"

/** Whether the account's latest calendar read ended well: until one does, nothing of its calendar counts. */
export function readEndedWell(reads: readonly CalendarRead[], accountId: string): boolean {
  return endedWell(latestRead(reads, accountId))
}

/** Whether some account's latest read did not end well: a match that found nothing may find one once it does. */
export function readsUnsettled(reads: readonly CalendarRead[]): boolean {
  return reads.some((read) => !endedWell(read))
}

/**
 * Whether an event can be a meeting's: two or more people invited, and its account's latest read ended well. It need not have been
 * in that read: a meeting under way can fall out of the window a read asks for.
 */
export function eventHolds(row: StoredCalendarEvent, reads: readonly CalendarRead[]): boolean {
  return row.attendees.length >= FEWEST_INVITED && readEndedWell(reads, row.accountId)
}

/**
 * The rows that count as meetings: those that hold, and that the latest read of their account returned. A row that read left out
 * may be gone at Google; one of an account whose read failed or was held back may have been cancelled since.
 */
export function meetingsOf(rows: readonly StoredCalendarEvent[], reads: readonly CalendarRead[]): StoredCalendarEvent[] {
  return rows.filter((row) => {
    const read = latestRead(reads, row.accountId)
    return row.attendees.length >= FEWEST_INVITED && endedWell(read) && Date.parse(row.fetchedAt) >= Date.parse(read.lastOkAt)
  })
}

/** Whether a row is the event a reference names. */
export function isEvent(row: CalendarEventRef, ref: CalendarEventRef | null | undefined): boolean {
  return ref?.accountId === row.accountId && ref.eventId === row.eventId
}

/**
 * The meeting cued at `now`: of those from CUE_BEFORE_MS before their start to CUE_AFTER_MS after it, the latest start, then one
 * with a call link, then the one more people are invited to, then by account and event id; never `leftOut`.
 */
export function cueAt(
  meetings: readonly StoredCalendarEvent[],
  now: number,
  leftOut: CalendarEventRef | null
): StoredCalendarEvent | undefined {
  return meetings.filter((meeting) => cuedAt(meeting, now) && !isEvent(meeting, leftOut)).toSorted(cueFirst)[0]
}

/** The next moment after `now` at which a meeting's cue span or choices' span begins or ends; undefined when none lies ahead. */
export function nextChange(meetings: readonly StoredCalendarEvent[], now: number): number | undefined {
  const ahead = meetings.flatMap(spanEdges).filter((edge) => edge > now)
  return ahead.length === 0 ? undefined : Math.min(...ahead)
}

/**
 * The meetings the meeting in session can be matched to by hand at `now`: from CHOICE_BEFORE_MS before their start to their end,
 * nearest start first.
 */
export function choicesAt(meetings: readonly StoredCalendarEvent[], now: number): StoredCalendarEvent[] {
  return meetings
    .filter((meeting) => startOf(meeting) - CHOICE_BEFORE_MS <= now && now <= Date.parse(meeting.endsAt))
    .toSorted((a, b) => distance(a, now) - distance(b, now) || byKey(a, b))
}

/**
 * The event a meeting that began at `at` is: the clicked one, given only while it holds, else the only meeting whose cue span holds
 * `at`, else the nearest start of those with a call link, else none.
 */
export function matchEvent(
  meetings: readonly StoredCalendarEvent[],
  at: number,
  clicked: StoredCalendarEvent | undefined
): { event: StoredCalendarEvent | undefined; how: Exclude<MatchHow, "chosen"> } {
  if (clicked !== undefined) return { event: clicked, how: "clicked" }
  const cued = meetings.filter((meeting) => cuedAt(meeting, at))
  if (cued.length === 1) return { event: cued[0], how: "only" }
  // Kuroko hears calls: of several at once, one with a call link is the likely one, and with none of them no guess is made.
  const nearest = cued
    .filter(hasCall)
    .toSorted((a, b) => distance(a, at) - distance(b, at) || b.attendees.length - a.attendees.length || byKey(a, b))[0]
  return nearest === undefined ? { event: undefined, how: "none" } : { event: nearest, how: "nearest" }
}

function latestRead(reads: readonly CalendarRead[], accountId: string): CalendarRead | undefined {
  return reads.find((read) => read.accountId === accountId)
}

function endedWell(read: CalendarRead | undefined): read is CalendarRead & { lastOkAt: string } {
  return read !== undefined && read.lastOkAt !== null && read.lastError === null
}

function startOf(meeting: StoredCalendarEvent): number {
  return Date.parse(meeting.startsAt)
}

function cuedAt(meeting: StoredCalendarEvent, now: number): boolean {
  const start = startOf(meeting)
  return start - CUE_BEFORE_MS <= now && now < start + CUE_AFTER_MS
}

// The latest start first, so that the cue changes only where a span begins or ends, the moments nextChange gives.
function cueFirst(a: StoredCalendarEvent, b: StoredCalendarEvent): number {
  return startOf(b) - startOf(a) || Number(hasCall(b)) - Number(hasCall(a)) || b.attendees.length - a.attendees.length || byKey(a, b)
}

function spanEdges(meeting: StoredCalendarEvent): number[] {
  const start = startOf(meeting)
  return [start - CHOICE_BEFORE_MS, start - CUE_BEFORE_MS, start + CUE_AFTER_MS, Date.parse(meeting.endsAt) + 1]
}

function distance(meeting: StoredCalendarEvent, at: number): number {
  return Math.abs(startOf(meeting) - at)
}

function hasCall(meeting: StoredCalendarEvent): boolean {
  return meeting.conferenceUrl !== null
}

// Two accounts holding one meeting are two rows: the account and the event id keep every ordering the same at every call.
function byKey(a: CalendarEventRef, b: CalendarEventRef): number {
  return compare(a.accountId, b.accountId) || compare(a.eventId, b.eventId)
}

function compare(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0
}
