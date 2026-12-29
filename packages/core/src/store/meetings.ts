import { z } from "zod"
import type { Db } from "./database"

/** The account the user's own meetings are kept under: a source like any other, made when its first line is kept. */
export const MEETINGS_ACCOUNT = "meetings"

export type MeetingStatus = "live" | "paused" | "finished" | "interrupted"

/** The channel is the speaker: the microphone is the user, system audio is everyone else. */
export type MeetingChannel = "microphone" | "system"

export interface Meeting {
  id: string
  title: string | null
  startedAt: string
  /** When the meeting was finished; null while it runs, and for one that was interrupted. */
  endedAt: string | null
  status: MeetingStatus
  /** False for a meeting that is used live and erased when it ends. */
  keep: boolean
}

export interface MeetingSummary extends Meeting {
  /** How many lines the meeting holds, echoes included. */
  lines: number
}

/** One word of a line, with its time in milliseconds from the start of the meeting. */
export interface MeetingWord {
  text: string
  startMs: number
  endMs: number
}

/** A finished line of a meeting before it has its number; times are whole milliseconds from the start of the meeting. */
export interface NewMeetingLine {
  meetingId: string
  channel: MeetingChannel
  startMs: number
  endMs: number
  text: string
  /** Null when whoever heard the line gave no word times. */
  words: MeetingWord[] | null
  /** Whether the line is the other side's voice coming back through the microphone. */
  echo: boolean
  createdAt: string
}

export interface MeetingLine extends NewMeetingLine {
  /**
   * The line's number among its meeting's lines, from 1. The numbers run in the order the lines were said, as far as that
   * was known when each was stored: a line can be stored after one with a higher number, and a number can stay unused.
   */
  seq: number
}

/** A line as whoever reads a meeting's last minutes needs it: who said it, when, what it says, and whether it is an echo. */
export type RecentMeetingLine = Pick<MeetingLine, "seq" | "channel" | "startMs" | "endMs" | "text" | "echo">

interface MeetingRow extends Omit<MeetingSummary, "keep"> {
  keep: number
}

interface LineRow extends Omit<MeetingLine, "words" | "echo"> {
  wordsJson: string | null
  echo: number
}

const WORDS_SCHEMA = z.array(z.strictObject({ text: z.string(), startMs: z.number(), endMs: z.number() }))
const MEETING_COLUMNS = `m.id, m.title, m.started_at AS startedAt, m.ended_at AS endedAt, m.status, m.keep,
  (SELECT count(*) FROM meeting_segment s WHERE s.meeting_id = m.id) AS lines`

/** Stores a meeting that is starting, as live. */
export function insertMeeting(db: Db, meeting: Pick<Meeting, "id" | "title" | "startedAt" | "keep">): void {
  db.run(
    "INSERT INTO meeting (id, title, started_at, status, keep) VALUES (?, ?, ?, 'live', ?)",
    meeting.id,
    meeting.title,
    meeting.startedAt,
    meeting.keep ? 1 : 0
  )
}

export function readMeeting(db: Db, id: string): MeetingSummary | undefined {
  const row = db.get<MeetingRow>(`SELECT ${MEETING_COLUMNS} FROM meeting m WHERE m.id = ?`, id)
  return row === undefined ? undefined : toMeeting(row)
}

/**
 * The meetings with how many lines each holds, newest first: every one, or at most `limit` of them and only those that
 * started before `before`.
 */
export function listMeetings(db: Db, page: { limit?: number; before?: string } = {}): MeetingSummary[] {
  return db
    .all<MeetingRow>(
      // The engine reads a negative limit as none.
      `SELECT ${MEETING_COLUMNS} FROM meeting m WHERE (?1 IS NULL OR m.started_at < ?1) ORDER BY m.started_at DESC, m.id DESC LIMIT ?2`,
      page.before ?? null,
      page.limit ?? -1
    )
    .map(toMeeting)
}

/** The meetings still marked live or paused. At a start those belong to a process that died: the data folder has one owner. */
export function unfinishedMeetings(db: Db): MeetingSummary[] {
  return db
    .all<MeetingRow>(`SELECT ${MEETING_COLUMNS} FROM meeting m WHERE m.status IN ('live', 'paused') ORDER BY m.started_at, m.id`)
    .map(toMeeting)
}

/**
 * Deletes the meetings still marked live or paused that were not to be kept, with what hangs on them, and returns how many
 * there were. For a database of any schema, before it is migrated: the columns it reads are the ones the meetings came with.
 */
export function deleteUnkeptLeftovers(db: Db): number {
  // A database from before the meetings has no table of them, and so nothing a process that died could have left.
  const meetings = db.get("SELECT 1 AS found FROM sqlite_schema WHERE type = 'table' AND name = 'meeting'")
  if (meetings === undefined) return 0
  return db.run("DELETE FROM meeting WHERE keep = 0 AND status IN ('live', 'paused')").changes
}

/** Sets where a meeting stands, and when it ended: null for one that runs again or was cut off. */
export function setMeetingStatus(db: Db, id: string, change: Pick<Meeting, "status" | "endedAt">): void {
  db.run("UPDATE meeting SET status = ?, ended_at = ? WHERE id = ?", change.status, change.endedAt, id)
}

/** Deletes a meeting with its lines, and says whether there was one. */
export function deleteMeeting(db: Db, id: string): boolean {
  return db.run("DELETE FROM meeting WHERE id = ?", id).changes === 1
}

/** Stores a line under the number its session gave it, and throws for a number its meeting already holds a line under. */
export function appendMeetingLine(db: Db, line: MeetingLine): void {
  db.run(
    `INSERT INTO meeting_segment (meeting_id, seq, channel, start_ms, end_ms, text, words_json, is_echo, created_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    line.meetingId,
    line.seq,
    line.channel,
    line.startMs,
    line.endMs,
    line.text,
    line.words === null ? null : JSON.stringify(line.words),
    line.echo ? 1 : 0,
    line.createdAt
  )
}

/** A meeting's lines in the order of their numbers. */
export function meetingLines(db: Db, meetingId: string): MeetingLine[] {
  return db
    .all<LineRow>(
      `SELECT meeting_id AS meetingId, seq, channel, start_ms AS startMs, end_ms AS endMs, text, words_json AS wordsJson,
         is_echo AS echo, created_at AS createdAt
       FROM meeting_segment WHERE meeting_id = ? ORDER BY seq`,
      meetingId
    )
    .map(({ wordsJson, echo, ...line }) => ({
      ...line,
      words: wordsJson === null ? null : WORDS_SCHEMA.parse(JSON.parse(wordsJson)),
      echo: echo === 1
    }))
}

/**
 * The lines of a meeting that ended in the last `windowMs` of its own clock, in the order of their numbers, without their words' times.
 * That clock stands where its last line ended, so a meeting that is over has them too, or at `saidToMs` if a session heard further.
 */
export function recentMeetingLines(db: Db, meetingId: string, windowMs: number, saidToMs = 0): RecentMeetingLine[] {
  return db
    .all<Omit<RecentMeetingLine, "echo"> & { echo: number }>(
      `SELECT seq, channel, start_ms AS startMs, end_ms AS endMs, text, is_echo AS echo FROM meeting_segment
       WHERE meeting_id = ?1 AND end_ms >= max((SELECT max(end_ms) FROM meeting_segment WHERE meeting_id = ?1), ?3) - ?2
       ORDER BY seq`,
      meetingId,
      windowMs,
      saidToMs
    )
    .map(({ echo, ...line }) => ({ ...line, echo: echo === 1 }))
}

// SQLite has no boolean: the column holds 0 or 1.
function toMeeting(row: MeetingRow): MeetingSummary {
  return { ...row, keep: row.keep === 1 }
}
