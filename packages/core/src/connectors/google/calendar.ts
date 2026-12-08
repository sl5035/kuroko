import { z } from "zod"
import { KurokoError } from "../../platform/errors"
import { isoTimeSchema } from "../contract"
import { SchemaDriftError } from "../errors"
import { readItems } from "../transport"
import type { McpClient } from "./mcp"
import { plainText } from "./text"

/** How far before now the window begins, in milliseconds, so that a meeting that runs late is still in it. */
export const WINDOW_BEFORE_MS = 1_800_000
/** How far after now the window ends, in milliseconds. */
export const WINDOW_AFTER_MS = 64_800_000
/** The most events Google gives on a page of `list_events`. */
export const PAGE_SIZE = 250
/** A read that would need more pages than this stores nothing. */
export const MOST_PAGES = 4

/** A span of time, each end of the fixed form every stored time has. */
export interface CalendarWindow {
  from: string
  to: string
}

/** From 30 minutes before `now` to 18 hours after it. */
export function calendarWindow(now: number): CalendarWindow {
  return { from: new Date(now - WINDOW_BEFORE_MS).toISOString(), to: new Date(now + WINDOW_AFTER_MS).toISOString() }
}

export type AttendeeResponse = "needsAction" | "declined" | "tentative" | "accepted"

export interface CalendarPerson {
  /** Lower-cased: the key a person of another source is joined by. */
  email: string
  name: string | null
  /** Whether this is the calendar's own user. */
  self: boolean
}

export interface CalendarAttendee extends CalendarPerson {
  response: AttendeeResponse
  optional: boolean
  organizer: boolean
}

/** One event of the window as a brief can use it, its times of the form every stored time has. */
export interface CalendarEvent {
  eventId: string
  startsAt: string
  endsAt: string
  title: string
  /** Outsiders' text with no markup: never rendered, and given to a model only as data. */
  description: string
  organizer: CalendarPerson | null
  /** Rooms are left out. */
  attendees: CalendarAttendee[]
  /** Where the meeting is joined: an `http:` or `https:` address, or null. */
  conferenceUrl: string | null
  /** The event's page in Google Calendar: an `http:` or `https:` address, or null. */
  link: string | null
  updatedAt: string | null
}

/** Why an event Google returned is kept out of the window's rows. */
export type SkipReason = "cancelled" | "all_day" | "series" | "unplaced" | "outside" | "declined" | "own_block"

export interface CalendarReading {
  window: CalendarWindow
  events: CalendarEvent[]
  /** Events Google returned that are kept out: cancelled, all-day, a series, declined, or the user's own block. A row of each goes. */
  leftOut: string[]
  skipped: Record<SkipReason, number>
  pages: number
}

/** A window that would need more than MOST_PAGES pages: nothing of it is given. */
export class TooManyEventsError extends KurokoError {
  readonly code = "too_many_events"

  constructor() {
    super(`the calendar's window holds more events than ${MOST_PAGES} pages of ${PAGE_SIZE}`)
  }
}

const RESPONSES: readonly AttendeeResponse[] = ["needsAction", "declined", "tentative", "accepted"]
// The reasons that also delete a row of the event. One that cannot be placed, or lies outside the window, says nothing of its
// row: the window's own rule deletes one that starts inside it.
const LEFT_OUT: ReadonlySet<SkipReason> = new Set(["cancelled", "all_day", "series", "declined", "own_block"])

// Google's event, read with `z.object` and every member but its id optional: a member Google adds or leaves out is the
// calendar growing, while one of another type is drift.
const momentSchema = z.object({ date: z.string().optional(), dateTime: z.string().optional() })
const personSchema = z.object({ email: z.string().optional(), displayName: z.string().optional(), self: z.boolean().optional() })
const attendeeSchema = personSchema.extend({
  responseStatus: z.string().optional(),
  optionalAttendee: z.boolean().optional(),
  organizer: z.boolean().optional(),
  resource: z.boolean().optional()
})
const eventSchema = z.object({
  id: z.string().min(1),
  status: z.string().optional(),
  summary: z.string().optional(),
  description: z.string().optional(),
  start: momentSchema.optional(),
  end: momentSchema.optional(),
  recurrence: z.array(z.string()).optional(),
  attendees: z.array(attendeeSchema).optional(),
  organizer: personSchema.optional(),
  conferenceData: z.object({ videoEntryPoint: z.object({ uri: z.string().optional() }).optional() }).optional(),
  conferenceUrl: z.string().optional(),
  htmlLink: z.string().optional(),
  updated: z.string().optional()
})
type GoogleEvent = z.output<typeof eventSchema>
// Google leaves out a list that is empty, and the token on the last page.
const pageSchema = z.object({ events: z.array(z.unknown()).optional(), nextPageToken: z.string().min(1).optional() })
// RFC 3339 with its zone: Date.parse would read a time with none in this Mac's own, and a day its month lacks as one of the next.
const zonedTimeSchema = z.iso.datetime({ offset: true })

/**
 * The window's events on the user's primary calendar, each kept as a row or counted by why it is not; nothing is given for a window
 * that would need more than MOST_PAGES pages (TooManyEventsError), or that holds anything out of shape (SchemaDriftError).
 */
export async function readCalendarWindow(client: McpClient, window: CalendarWindow, signal: AbortSignal): Promise<CalendarReading> {
  const skipped: Record<SkipReason, number> = { cancelled: 0, all_day: 0, series: 0, unplaced: 0, outside: 0, declined: 0, own_block: 0 }
  const reading: CalendarReading = { window, events: [], leftOut: [], skipped, pages: 0 }
  let pageToken: string | undefined
  do {
    // Part of a window would read as the rest of it gone, so a window this full is not read at all.
    if (reading.pages === MOST_PAGES) throw new TooManyEventsError()
    const page = pageOf(await client.call("list_events", argumentsOf(window, pageToken), signal))
    reading.pages += 1
    for (const event of page.events) {
      const row = rowOf(event, window)
      if (typeof row === "string") {
        skipped[row] += 1
        if (LEFT_OUT.has(row)) reading.leftOut.push(event.id)
      } else {
        reading.events.push(row)
      }
    }
    pageToken = page.nextPageToken
  } while (pageToken !== undefined)
  return reading
}

/** What `list_events` is asked for a page of the window. */
function argumentsOf(window: CalendarWindow, pageToken: string | undefined): Record<string, unknown> {
  return {
    calendarId: "primary",
    // The tool takes a time without its zone, and reads it in the zone named beside it.
    startTime: window.from.slice(0, 19),
    endTime: window.to.slice(0, 19),
    timeZone: "UTC",
    orderBy: "startTime",
    eventType: ["DEFAULT"],
    pageSize: PAGE_SIZE,
    ...(pageToken === undefined ? {} : { pageToken })
  }
}

/** A page's events, each read by its own schema, and the token of the next; SchemaDriftError, where it did not fit, for any misfit. */
function pageOf(result: unknown): { events: GoogleEvent[]; nextPageToken: string | undefined } {
  const read = readItems([result], pageSchema)
  const [page] = read.items
  if (page === undefined) throw new SchemaDriftError(read.misfits[0]?.path ?? "(root)")
  const { items: events, misfits } = readItems(page.events ?? [], eventSchema)
  const [misfit] = misfits
  // One event out of shape fails the read: a window stored without it would delete its row as if the event were gone.
  if (misfit !== undefined) {
    throw new SchemaDriftError(misfit.path === "(root)" ? `events.${misfit.index}` : `events.${misfit.index}.${misfit.path}`)
  }
  return { events, nextPageToken: page.nextPageToken }
}

/** The event as a row, or why it is kept out: the rules are asked in order, and the first that holds is the reason. */
function rowOf(event: GoogleEvent, window: CalendarWindow): CalendarEvent | SkipReason {
  if (event.status === "cancelled") return "cancelled"
  if (event.start?.dateTime === undefined && event.end?.dateTime === undefined) return "all_day"
  // A series comes with the times of its first meeting, not of the one in this window, and Kuroko does not expand it.
  if (event.recurrence !== undefined) return "series"
  const startsAt = instantOf(event.start?.dateTime)
  const endsAt = instantOf(event.end?.dateTime)
  if (startsAt === null || endsAt === null || endsAt <= startsAt) return "unplaced"
  if (endsAt <= window.from || startsAt >= window.to) return "outside"
  const attendees = event.attendees ?? []
  if (attendees.some(({ self, responseStatus }) => self === true && responseStatus === "declined")) return "declined"
  const conferenceUrl = webAddress(event.conferenceData?.videoEntryPoint?.uri) ?? webAddress(event.conferenceUrl)
  // With nobody invited and nowhere to join, it is time the user keeps for themselves.
  if (attendees.length === 0 && conferenceUrl === null) return "own_block"
  return {
    eventId: event.id,
    startsAt,
    endsAt,
    title: event.summary ?? "",
    description: plainText(event.description ?? ""),
    organizer: personOf(event.organizer),
    attendees: attendees.flatMap(attendeeOf),
    conferenceUrl,
    link: webAddress(event.htmlLink),
    updatedAt: instantOf(event.updated)
  }
}

/** A person as a row keeps one; null for one Google gives no address of. */
function personOf(person: z.output<typeof personSchema> | undefined): CalendarPerson | null {
  if (person?.email === undefined || person.email === "") return null
  return { email: person.email.toLowerCase(), name: person.displayName ?? null, self: person.self === true }
}

/** An attendee as a row keeps one: none for a room, or for one Google gives no address of. */
function attendeeOf(attendee: z.output<typeof attendeeSchema>): CalendarAttendee[] {
  const person = personOf(attendee)
  if (person === null || attendee.resource === true) return []
  const response = RESPONSES.find((known) => known === attendee.responseStatus) ?? "needsAction"
  return [{ ...person, response, optional: attendee.optionalAttendee === true, organizer: attendee.organizer === true }]
}

/** An address as Google wrote it, where it is an `http:` or `https:` one; null for any other, or none. */
function webAddress(written: string | undefined): string | null {
  if (written === undefined) return null
  const scheme = URL.parse(written)?.protocol
  return scheme === "http:" || scheme === "https:" ? written : null
}

/** A time Google wrote with its zone, in the form every stored time has; null for one with none, or one that form cannot hold. */
function instantOf(written: string | undefined): string | null {
  if (written === undefined || !zonedTimeSchema.safeParse(written).success) return null
  const at = Date.parse(written)
  if (Number.isNaN(at)) return null
  const instant = new Date(at).toISOString()
  // An offset can move a time out of the years 0 to 9999, and a time outside them is written in another form.
  return isoTimeSchema.safeParse(instant).success ? instant : null
}
