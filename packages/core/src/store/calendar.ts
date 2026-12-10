import { z } from "zod"
import type { Db, SqlValue } from "./database"

export interface CalendarPersonRow {
  email: string
  name: string | null
  /** Whether this is the calendar's own user. */
  self: boolean
}

export interface CalendarAttendeeRow extends CalendarPersonRow {
  response: "needsAction" | "declined" | "tentative" | "accepted"
  optional: boolean
  organizer: boolean
}

/** One event as the table keeps it: what a read of the calendar gives of it, member for member. */
export interface CalendarRow {
  eventId: string
  startsAt: string
  endsAt: string
  title: string
  /** Outsiders' text with no markup: never rendered, and given to a model only as data. */
  description: string
  organizer: CalendarPersonRow | null
  attendees: CalendarAttendeeRow[]
  conferenceUrl: string | null
  link: string | null
  updatedAt: string | null
}

export interface StoredCalendarEvent extends CalendarRow {
  accountId: string
  /** When the read that last stored or confirmed the row ended: a row older than the account's `lastOkAt` was not in the latest read. */
  fetchedAt: string
}

/** How the last read of an account's calendar ended. */
export interface CalendarRead {
  accountId: string
  /** When the last read that stored the window ended; null until one has. */
  lastOkAt: string | null
  /** The short code the last read ended with; null for one that stored the window. */
  lastError: string | null
  /** Until when Google asked not to be read, as a limiting reply said; null when no such time holds. */
  limitedUntil: string | null
}

interface EventRow extends Omit<StoredCalendarEvent, "organizer" | "attendees"> {
  organizerJson: string | null
  attendeesJson: string
}

// What a row of the table, under the name `e`, holds as EventRow names it.
const EVENT_COLUMNS = `e.account_id AS accountId, e.event_id AS eventId, e.starts_at AS startsAt, e.ends_at AS endsAt, e.title,
  e.description, e.organizer_json AS organizerJson, e.attendees_json AS attendeesJson, e.conference_url AS conferenceUrl, e.link,
  e.updated_at AS updatedAt, e.fetched_at AS fetchedAt`
const PERSON_SCHEMA = z.strictObject({ email: z.string(), name: z.string().nullable(), self: z.boolean() })
const ATTENDEES_SCHEMA = z.array(
  PERSON_SCHEMA.extend({
    response: z.enum(["needsAction", "declined", "tentative", "accepted"]),
    optional: z.boolean(),
    organizer: z.boolean()
  })
)

/**
 * Stores a read of one account's window: inserts or rewrites its rows, and deletes those of `leftOut` and the unread ones that start in
 * [from, to); returns how many it deleted or rewrote beyond fetched_at, an erasure for which its caller asks the log's emptying.
 */
export function replaceCalendarWindow(
  db: Db,
  accountId: string,
  reading: { from: string; to: string; rows: readonly CalendarRow[]; leftOut: readonly string[]; at: string }
): number {
  const leftOut = new Set(reading.leftOut)
  // Should a read bring an event twice, its later row stands; one it also left out is never written, which is the quieter reading.
  const rows = new Map(reading.rows.filter((row) => !leftOut.has(row.eventId)).map((row) => [row.eventId, row]))
  return db.transaction(() => {
    let rewritten = 0
    for (const row of rows.values()) {
      if (storeRow(db, accountId, row, reading.at)) rewritten += 1
    }
    const deleted = db.run(
      `DELETE FROM calendar_event WHERE account_id = ?1 AND (event_id IN (SELECT value FROM json_each(?2))
         OR (starts_at >= ?3 AND starts_at < ?4 AND event_id NOT IN (SELECT value FROM json_each(?5))))`,
      accountId,
      JSON.stringify(reading.leftOut),
      reading.from,
      reading.to,
      JSON.stringify([...rows.keys()])
    ).changes
    return rewritten + deleted
  })
}

/** Deletes the rows of every account whose event ended before `before`, or that no read has stored or confirmed since; returns how many. */
export function deleteStaleCalendarEvents(db: Db, before: string): number {
  return db.run("DELETE FROM calendar_event WHERE ends_at < ?1 OR fetched_at < ?1", before).changes
}

/** Deletes an account's event rows and keeps its read state; returns how many went. */
export function deleteCalendarEventsOf(db: Db, accountId: string): number {
  return db.run("DELETE FROM calendar_event WHERE account_id = ?", accountId).changes
}

/** Deletes an account's event rows and its read state; returns how many event rows went. */
export function deleteCalendarOf(db: Db, accountId: string): number {
  return db.transaction(() => {
    db.run("DELETE FROM calendar_read WHERE account_id = ?", accountId)
    return deleteCalendarEventsOf(db, accountId)
  })
}

/** Deletes every account's rows and read states; returns how many event rows went. */
export function deleteAllCalendar(db: Db): number {
  return db.transaction(() => {
    db.run("DELETE FROM calendar_read")
    return db.run("DELETE FROM calendar_event").changes
  })
}

/** The rows whose event overlaps [from, to), of accounts that are not being removed, by start, then event, then account. */
export function readCalendarEvents(db: Db, between: { from: string; to: string }): StoredCalendarEvent[] {
  return db
    .all<EventRow>(
      `SELECT ${EVENT_COLUMNS} FROM calendar_event e JOIN source_account a ON a.id = e.account_id
       WHERE e.starts_at < ? AND e.ends_at > ? AND a.status <> 'disconnected'
       ORDER BY e.starts_at, e.event_id, e.account_id`,
      between.to,
      between.from
    )
    .map(storedEvent)
}

/** One event's row, unless its account is being removed. */
export function readCalendarEvent(db: Db, accountId: string, eventId: string): StoredCalendarEvent | undefined {
  const row = db.get<EventRow>(
    `SELECT ${EVENT_COLUMNS} FROM calendar_event e JOIN source_account a ON a.id = e.account_id
     WHERE e.account_id = ? AND e.event_id = ? AND a.status <> 'disconnected'`,
    accountId,
    eventId
  )
  return row === undefined ? undefined : storedEvent(row)
}

/**
 * Records how a read ended: `error` null for one that stored its window, whose time becomes `lastOkAt`. `limitedUntil` replaces the
 * one before, null included.
 */
export function saveCalendarRead(db: Db, accountId: string, read: { at: string; error: string | null; limitedUntil: string | null }): void {
  db.run(
    `INSERT INTO calendar_read (account_id, last_ok_at, last_error, limited_until, updated_at) VALUES (?, ?, ?, ?, ?)
     ON CONFLICT (account_id) DO UPDATE SET last_ok_at = coalesce(excluded.last_ok_at, last_ok_at), last_error = excluded.last_error,
       limited_until = excluded.limited_until, updated_at = excluded.updated_at`,
    accountId,
    read.error === null ? read.at : null,
    read.error,
    read.limitedUntil,
    read.at
  )
}

/** How the last read of each account's calendar ended, of accounts that are not being removed, by account. */
export function readCalendarReads(db: Db): CalendarRead[] {
  return db.all<CalendarRead>(
    `SELECT r.account_id AS accountId, r.last_ok_at AS lastOkAt, r.last_error AS lastError, r.limited_until AS limitedUntil
     FROM calendar_read r JOIN source_account a ON a.id = r.account_id
     WHERE a.status <> 'disconnected' ORDER BY r.account_id`
  )
}

function storedEvent({ organizerJson, attendeesJson, ...event }: EventRow): StoredCalendarEvent {
  return {
    ...event,
    organizer: organizerJson === null ? null : PERSON_SCHEMA.parse(JSON.parse(organizerJson)),
    attendees: ATTENDEES_SCHEMA.parse(JSON.parse(attendeesJson))
  }
}

/** Writes one row a read brought, and says whether it overwrote other content than the read's. */
function storeRow(db: Db, accountId: string, row: CalendarRow, at: string): boolean {
  const content = contentOf(row)
  const stored = db.get<{ same: number }>(
    `SELECT (starts_at, ends_at, title, description, organizer_json, attendees_json, conference_url, link, updated_at)
       IS (?, ?, ?, ?, ?, ?, ?, ?, ?) AS same
     FROM calendar_event WHERE account_id = ? AND event_id = ?`,
    ...content,
    accountId,
    row.eventId
  )
  if (stored?.same === 1) {
    db.run("UPDATE calendar_event SET fetched_at = ? WHERE account_id = ? AND event_id = ?", at, accountId, row.eventId)
    return false
  }
  db.run(
    `INSERT INTO calendar_event (starts_at, ends_at, title, description, organizer_json, attendees_json, conference_url, link,
       updated_at, account_id, event_id, fetched_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
     ON CONFLICT (account_id, event_id) DO UPDATE SET
       starts_at = excluded.starts_at, ends_at = excluded.ends_at, title = excluded.title, description = excluded.description,
       organizer_json = excluded.organizer_json, attendees_json = excluded.attendees_json, conference_url = excluded.conference_url,
       link = excluded.link, updated_at = excluded.updated_at, fetched_at = excluded.fetched_at`,
    ...content,
    accountId,
    row.eventId,
    at
  )
  return stored !== undefined
}

// A person is written member by member and in one order: the same people make the same text, which is how a read tells a row it
// only confirms, and nothing a caller's object holds besides is stored.
function contentOf(row: CalendarRow): SqlValue[] {
  const person = ({ email, name, self }: CalendarPersonRow): CalendarPersonRow => ({ email, name, self })
  const attendees = row.attendees.map((attendee) => {
    const { response, optional, organizer } = attendee
    return { ...person(attendee), response, optional, organizer }
  })
  return [
    row.startsAt,
    row.endsAt,
    row.title,
    row.description,
    row.organizer === null ? null : JSON.stringify(person(row.organizer)),
    JSON.stringify(attendees),
    row.conferenceUrl,
    row.link,
    row.updatedAt
  ]
}
