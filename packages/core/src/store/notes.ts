import { KurokoError } from "../platform/errors"
import { meetingChunkRowids, type UnitRef } from "./chunks"
import type { Db } from "./database"
import { MEETINGS_ACCOUNT } from "./meetings"
import { queueNoteEmbeddings, removeReadings, type VectorIndex } from "./vectors"

/** The kinds of unit whose chunks are read for search: what people write and say, in which a reading can find what is settled. */
export const READ_UNIT_KINDS = ["thread", "window", "meeting", "document", "comment"] as const
/** The kinds of unit whose chunks settle something whatever a reading would find: an item's own record holds its values. */
export const ITEM_UNIT_KINDS = ["issue", "pull_request"] as const

/** Which accounts' chunks are read: those the core runs and the meetings it keeps, and, with `loadedWorkspaces`, a loaded workspace's. */
export interface ReadingScope {
  loadedWorkspaces: boolean
}

/** When a chunk that is queued may be read: at once, or a meeting's stretch once it has been quiet for a while. */
export interface ReadingDue {
  dueAt: string
  meetingDueAt: string
}

/** A chunk that waits to be read, with what it is read as. */
export interface DueReading {
  chunkRowid: number
  chunkId: string
  /** The hash of the title and text the chunk had when it was taken from the queue. */
  textHash: string
  title: string
  text: string
}

/** One sentence a reading wrote: what a statement says, or the question it answers. */
export interface NewNote {
  /** The statement's place in the reply. */
  place: number
  side: "says" | "answers"
  text: string
  /** The hash of the sentence, which its vector is made from. */
  textHash: string
}

/** What a reading of a chunk came to: its notes when the model answered, or none when it could not be had to. */
export interface NewReading {
  chunkRowid: number
  /** The hash of the title and text the model was sent. */
  textHash: string
  version: string
  model: string
  outcome: "read" | "unanswered"
  notes: readonly NewNote[]
  readAt: string
}

/** A chunk's reading as it is stored. */
export interface StoredReading {
  textHash: string
  version: string
  model: string
  outcome: "read" | "unanswered"
  settles: boolean
  readAt: string
  notes: { place: number; side: "says" | "answers"; text: string }[]
}

export interface ReadingCounts {
  /** Chunks whose reading is stored: each is the reading of the chunk's text as it is. */
  read: number
  /** Chunks in the queue to be read. */
  waiting: number
}

const BLANK = "trim(c.text, char(9, 10, 11, 12, 13, 32)) = ''"
const CURRENT_READING = "SELECT 1 FROM chunk_reading r WHERE r.chunk_rowid = c.rowid AND r.text_hash = c.text_hash"

/**
 * Whether a chunk `c` of an account `s` is read: of a kind that is, with some text, no direct message, and of an account that is read
 * and not on its way out. The parameters numbered `meetings` and `loaded` hold the meetings' account and 1 where a loaded workspace is read.
 */
function isRead({ meetings, loaded }: { meetings: number; loaded: number }): string {
  return `c.unit_kind IN (${READ_UNIT_KINDS.map((kind) => `'${kind}'`).join(", ")}) AND c.visibility <> 'dm' AND NOT ${BLANK}
    AND s.status <> 'disconnected' AND (s.managed = 1 OR s.id = ?${meetings} OR ?${loaded} = 1)`
}
/**
 * Queues each chunk of a unit that is read and has no reading of its text as it is now. One that waits already is due anew, so that
 * the stretches of a meeting wait until the meeting has been quiet for a while.
 */
export function queueUnitReadings(db: Db, { accountId, source, unitKey }: UnitRef, due: ReadingDue, scope: ReadingScope): void {
  db.run(
    `INSERT INTO note_queue (chunk_rowid, due_at)
     SELECT c.rowid, CASE c.unit_kind WHEN 'meeting' THEN ?2 ELSE ?1 END
     FROM chunk c CROSS JOIN source_account s ON s.id = c.account_id
     WHERE c.account_id = ?3 AND c.source = ?4 AND c.unit_key = ?5 AND ${isRead({ meetings: 6, loaded: 7 })}
       AND NOT EXISTS (${CURRENT_READING})
     ON CONFLICT (chunk_rowid) DO UPDATE SET due_at = excluded.due_at`,
    due.dueAt,
    due.meetingDueAt,
    accountId,
    source,
    unitKey,
    MEETINGS_ACCOUNT,
    scope.loadedWorkspaces ? 1 : 0
  )
}

/**
 * Queues the chunks that are read and have no reading of their text as it is, among the `limit` chunks that follow the row
 * `afterRowid`; one that waits keeps its place. Returns how many it queued and the last row it looked at, or undefined when no chunk
 * follows: a caller goes on from there.
 */
export function queueOwedReadings(
  db: Db,
  page: { afterRowid: number; limit: number },
  due: ReadingDue,
  scope: ReadingScope
): { queued: number; lastRowid: number } | undefined {
  const last = db.get<{ rowid: number | null }>(
    "SELECT max(rowid) AS rowid FROM (SELECT rowid FROM chunk WHERE rowid > ? ORDER BY rowid LIMIT ?)",
    page.afterRowid,
    page.limit
  )
  if (last === undefined || last.rowid === null) return undefined
  const queued = db.run(
    `INSERT INTO note_queue (chunk_rowid, due_at)
     SELECT c.rowid, CASE c.unit_kind WHEN 'meeting' THEN ?2 ELSE ?1 END
     FROM chunk c CROSS JOIN source_account s ON s.id = c.account_id
     WHERE c.rowid > ?3 AND c.rowid <= ?4 AND ${isRead({ meetings: 5, loaded: 6 })} AND NOT EXISTS (${CURRENT_READING})
     ON CONFLICT (chunk_rowid) DO NOTHING`,
    due.dueAt,
    due.meetingDueAt,
    page.afterRowid,
    last.rowid,
    MEETINGS_ACCOUNT,
    scope.loadedWorkspaces ? 1 : 0
  )
  return { queued: queued.changes, lastRowid: last.rowid }
}

/**
 * Takes the chunks that are due to be read, the longest due first, at most `limit`. One that is no longer to be read since it was
 * queued, a direct message now, with no text or of an account on its way out, leaves the queue instead.
 */
export function dueReadings(db: Db, { now, limit }: { now: string; limit: number }): DueReading[] {
  return db.transaction(() => {
    const due = db.all<DueReading & { dropped: number }>(
      `SELECT q.chunk_rowid AS chunkRowid, c.id AS chunkId, c.text_hash AS textHash, c.title, c.text,
         (c.visibility = 'dm' OR ${BLANK} OR c.account_id IN (SELECT id FROM source_account WHERE status = 'disconnected')) AS dropped
       FROM note_queue q CROSS JOIN chunk c ON c.rowid = q.chunk_rowid
       WHERE q.due_at <= ? ORDER BY q.due_at, q.chunk_rowid LIMIT ?`,
      now,
      limit
    )
    const dropped = due.filter((chunk) => chunk.dropped === 1).map((chunk) => chunk.chunkRowid)
    if (dropped.length > 0) db.run("DELETE FROM note_queue WHERE chunk_rowid IN (SELECT value FROM json_each(?))", JSON.stringify(dropped))
    return due.filter((chunk) => chunk.dropped === 0).map(({ dropped: _dropped, ...chunk }) => chunk)
  })
}

/** When the queue of chunks to read next has one due: a time that has come while some are due, undefined while it is empty. */
export function nextReadingAt(db: Db): string | undefined {
  return db.get<{ next: string | null }>("SELECT min(due_at) AS next FROM note_queue")?.next ?? undefined
}

/**
 * Stores a reading in place of any the chunk had, takes the chunk off the queue and queues its notes for the index's vectors, all
 * together. Returns whether it did: nothing is stored for a chunk that is gone, no longer to be read, or whose title or text has
 * changed since it was read, which keeps its place in the queue.
 */
export function writeReading(db: Db, reading: NewReading, index: VectorIndex | undefined): boolean {
  const { chunkRowid, textHash, version, model, outcome, notes, readAt } = reading
  return db.transaction(() => {
    const chunk = db.get(
      `SELECT 1 AS found FROM chunk c
       WHERE c.rowid = ? AND c.text_hash = ? AND c.visibility <> 'dm'
         AND c.account_id NOT IN (SELECT id FROM source_account WHERE status = 'disconnected')`,
      chunkRowid,
      textHash
    )
    if (chunk === undefined) return false
    removeReadings(db, [chunkRowid])
    db.run(
      `INSERT INTO chunk_reading (chunk_rowid, text_hash, version, model, outcome, settles, read_at) VALUES (?, ?, ?, ?, ?, ?, ?)`,
      chunkRowid,
      textHash,
      version,
      model,
      outcome,
      notes.length > 0 ? 1 : 0,
      readAt
    )
    for (const note of notes) {
      db.run(
        "INSERT INTO chunk_note (chunk_rowid, place, side, text, text_hash) VALUES (?, ?, ?, ?, ?)",
        chunkRowid,
        note.place,
        note.side,
        note.text,
        note.textHash
      )
    }
    db.run("DELETE FROM note_queue WHERE chunk_rowid = ?", chunkRowid)
    if (index !== undefined && notes.length > 0) queueNoteEmbeddings(db, index, [chunkRowid], readAt)
    return true
  })
}

/** The reading of the chunk with this id, its notes in their order, or undefined when it has none. */
export function readReading(db: Db, chunkId: string): StoredReading | undefined {
  const row = db.get<Omit<StoredReading, "settles" | "notes"> & { chunkRowid: number; settles: number }>(
    `SELECT r.chunk_rowid AS chunkRowid, r.text_hash AS textHash, r.version, r.model, r.outcome, r.settles, r.read_at AS readAt
     FROM chunk c CROSS JOIN chunk_reading r ON r.chunk_rowid = c.rowid WHERE c.id = ?`,
    chunkId
  )
  if (row === undefined) return undefined
  const { chunkRowid, settles, ...reading } = row
  const notes = db.all<StoredReading["notes"][number]>(
    "SELECT place, side, text FROM chunk_note WHERE chunk_rowid = ? ORDER BY place, side = 'answers'",
    chunkRowid
  )
  return { ...reading, settles: settles === 1, notes }
}

/** How many chunks are read, and how many wait to be. */
export function countReadings(db: Db): ReadingCounts {
  const counts = db.get<ReadingCounts>("SELECT (SELECT count(*) FROM chunk_reading) AS read, (SELECT count(*) FROM note_queue) AS waiting")
  if (counts === undefined) throw new KurokoError("counting the readings returned no row")
  return counts
}

/** What the readings stored came to: chunks read, chunks the model gave no reply that could be read, and the notes the readings wrote. */
export interface ReadingTally {
  read: number
  unanswered: number
  notes: number
}

/** Counts the readings stored by how each ended, and the notes they wrote. */
export function tallyReadings(db: Db): ReadingTally {
  const tally = db.get<ReadingTally>(
    `SELECT (SELECT count(*) FROM chunk_reading WHERE outcome = 'read') AS read,
            (SELECT count(*) FROM chunk_reading WHERE outcome = 'unanswered') AS unanswered,
            (SELECT count(*) FROM chunk_note) AS notes`
  )
  if (tally === undefined) throw new KurokoError("tallying the readings returned no row")
  return tally
}

/**
 * The chunks among these that settle something: a reading found a statement in it, or it is of an issue's or a pull request's own
 * record. A chunk not yet read settles nothing until it is.
 */
export function settlingChunks(db: Db, chunkRowids: readonly number[]): Set<number> {
  const settling = db.all<{ rowid: number }>(
    `SELECT c.rowid FROM chunk c
     WHERE c.rowid IN (SELECT value FROM json_each(?))
       AND (c.unit_kind IN (${ITEM_UNIT_KINDS.map((kind) => `'${kind}'`).join(", ")})
         OR EXISTS (SELECT 1 FROM chunk_reading r WHERE r.chunk_rowid = c.rowid AND r.settles = 1))`,
    JSON.stringify(chunkRowids)
  )
  return new Set(settling.map((chunk) => chunk.rowid))
}

/** The rows of the notes of the chunks cut from one meeting's lines, as `meetingChunkRowids` finds those chunks. */
export function meetingNoteRowids(db: Db, meetingId: string): number[] {
  const notes = db.all<{ rowid: number }>(
    "SELECT rowid FROM chunk_note WHERE chunk_rowid IN (SELECT value FROM json_each(?))",
    JSON.stringify(meetingChunkRowids(db, meetingId))
  )
  return notes.map((note) => note.rowid)
}
