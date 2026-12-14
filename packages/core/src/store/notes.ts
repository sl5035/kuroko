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

/** What makes a reading current: these instructions, and for one left unanswered this model too; any model while it is null. */
export interface ReadingTarget {
  version: string
  model: string | null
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
  /** Whether its first reply could not be used, so that it is asked with room for a long reply. */
  longReply: boolean
  /** How many of its tries failed. */
  attempts: number
}

/** A chunk whose try at a reading failed, to be tried again from `dueAt`, with a short code for what went wrong. */
export interface FailedReading {
  chunkRowid: number
  dueAt: string
  failure: string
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
  /** Chunks whose reading is current: of the chunk's text as it is, by these instructions, and by the model now if left unanswered. */
  read: number
  /** Chunks in the queue to be read. */
  waiting: number
  /** Chunks in the queue whose last try failed, and the code of the latest failure; null while none failed. */
  failing: number
  failure: string | null
}

const BLANK = "trim(c.text, char(9, 10, 11, 12, 13, 32)) = ''"
// Whether the chunk `c` is still to be read as it was taken, by its row `?1` and hash `?2`: no direct message, of no account going.
const STILL_TO_READ = `SELECT 1 FROM chunk c WHERE c.rowid = ?1 AND c.text_hash = ?2 AND c.visibility <> 'dm'
  AND c.account_id NOT IN (SELECT id FROM source_account WHERE status = 'disconnected')`

/**
 * Whether a chunk `c` of an account `s` is read: of a kind that is, with some text, no direct message, and of an account that is read
 * and not on its way out. The parameters numbered `meetings` and `loaded` hold the meetings' account and 1 where a loaded workspace is read.
 */
function isRead({ meetings, loaded }: { meetings: number; loaded: number }): string {
  return `c.unit_kind IN (${READ_UNIT_KINDS.map((kind) => `'${kind}'`).join(", ")}) AND c.visibility <> 'dm' AND NOT ${BLANK}
    AND s.status <> 'disconnected' AND (s.managed = 1 OR s.id = ?${meetings} OR ?${loaded} = 1)`
}

/**
 * Whether the chunk `c` has a current reading: of its text as it is, by the instructions `?version`, and, given `model`, read or left
 * unanswered by the model `?model`.
 */
function currentReading({ version, model }: { version: number; model?: number }): string {
  const byModel = model === undefined ? "" : ` AND (r.outcome = 'read' OR r.model = ?${model})`
  return `SELECT 1 FROM chunk_reading r WHERE r.chunk_rowid = c.rowid AND r.text_hash = c.text_hash AND r.version = ?${version}${byModel}`
}
/**
 * Queues each chunk of a unit that is read and has no current reading by the instructions `version`. One that waits keeps its time and
 * its tries: a chunk whose title or text changed left the queue as it was written, and is queued anew here.
 */
export function queueUnitForNotes(
  db: Db,
  { accountId, source, unitKey }: UnitRef,
  due: ReadingDue,
  scope: ReadingScope,
  version: string
): void {
  db.run(
    `INSERT INTO note_queue (chunk_rowid, due_at)
     SELECT c.rowid, CASE c.unit_kind WHEN 'meeting' THEN ?2 ELSE ?1 END
     FROM chunk c CROSS JOIN source_account s ON s.id = c.account_id
     WHERE c.account_id = ?3 AND c.source = ?4 AND c.unit_key = ?5 AND ${isRead({ meetings: 6, loaded: 7 })}
       AND NOT EXISTS (${currentReading({ version: 8 })})
     ON CONFLICT (chunk_rowid) DO NOTHING`,
    due.dueAt,
    due.meetingDueAt,
    accountId,
    source,
    unitKey,
    MEETINGS_ACCOUNT,
    scope.loadedWorkspaces ? 1 : 0,
    version
  )
}

/**
 * Queues the chunks that are read and have no current reading among the `limit` chunks that follow the row `afterRowid`; one that
 * waits keeps its place. Returns how many it queued and the last row it looked at, or undefined when no chunk follows.
 */
export function queueChunksOwedNotes(
  db: Db,
  page: { afterRowid: number; limit: number },
  due: ReadingDue,
  scope: ReadingScope,
  target: ReadingTarget
): { queued: number; lastRowid: number } | undefined {
  const last = db.get<{ rowid: number | null }>(
    "SELECT max(rowid) AS rowid FROM (SELECT rowid FROM chunk WHERE rowid > ? ORDER BY rowid LIMIT ?)",
    page.afterRowid,
    page.limit
  )
  if (last === undefined || last.rowid === null) return undefined
  const current = currentReading({ version: 7, model: target.model === null ? undefined : 8 })
  const queued = db.run(
    `INSERT INTO note_queue (chunk_rowid, due_at)
     SELECT c.rowid, CASE c.unit_kind WHEN 'meeting' THEN ?2 ELSE ?1 END
     FROM chunk c CROSS JOIN source_account s ON s.id = c.account_id
     WHERE c.rowid > ?3 AND c.rowid <= ?4 AND ${isRead({ meetings: 5, loaded: 6 })} AND NOT EXISTS (${current})
     ON CONFLICT (chunk_rowid) DO NOTHING`,
    due.dueAt,
    due.meetingDueAt,
    page.afterRowid,
    last.rowid,
    MEETINGS_ACCOUNT,
    scope.loadedWorkspaces ? 1 : 0,
    target.version,
    ...(target.model === null ? [] : [target.model])
  )
  return { queued: queued.changes, lastRowid: last.rowid }
}

/**
 * Takes the chunks that are due, the longest due first: up to `limit` first tries, or up to `longLimit` tries with room for a long
 * reply when the longest due is one. A chunk no longer to be read, a direct message, blank or of an account going, leaves the queue.
 */
export function dueReadings(db: Db, { now, limit, longLimit }: { now: string; limit: number; longLimit: number }): DueReading[] {
  return db.transaction(() => {
    const first = db.get<{ longReply: number }>(
      "SELECT long_reply AS longReply FROM note_queue WHERE due_at <= ? ORDER BY due_at, chunk_rowid LIMIT 1",
      now
    )
    if (first === undefined) return []
    const due = db.all<Omit<DueReading, "longReply"> & { longReply: number; dropped: number }>(
      `SELECT q.chunk_rowid AS chunkRowid, c.id AS chunkId, c.text_hash AS textHash, c.title, c.text, q.long_reply AS longReply,
         q.attempts, (c.visibility = 'dm' OR ${BLANK} OR c.account_id IN (SELECT id FROM source_account WHERE status = 'disconnected')) AS dropped
       FROM note_queue q CROSS JOIN chunk c ON c.rowid = q.chunk_rowid
       WHERE q.due_at <= ? AND q.long_reply = ? ORDER BY q.due_at, q.chunk_rowid LIMIT ?`,
      now,
      first.longReply,
      first.longReply === 1 ? longLimit : limit
    )
    const dropped = due.filter((chunk) => chunk.dropped === 1).map((chunk) => chunk.chunkRowid)
    if (dropped.length > 0) db.run("DELETE FROM note_queue WHERE chunk_rowid IN (SELECT value FROM json_each(?))", JSON.stringify(dropped))
    return due
      .filter((chunk) => chunk.dropped === 0)
      .map(({ dropped: _dropped, longReply, ...chunk }) => ({ ...chunk, longReply: longReply === 1 }))
  })
}

/** Whether a chunk taken from the queue is still to be read as it was: there, with the same text, no direct message, of no account going. */
export function stillToRead(db: Db, { chunkRowid, textHash }: Pick<DueReading, "chunkRowid" | "textHash">): boolean {
  return db.get(STILL_TO_READ, chunkRowid, textHash) !== undefined
}

/**
 * Leaves a chunk whose first reply could not be used in the queue for a try with room for a long reply, due at `dueAt`. Returns
 * whether it did: not for a chunk that is no longer to be read as it was.
 */
export function queueLongReply(db: Db, chunk: Pick<DueReading, "chunkRowid" | "textHash">, dueAt: string): boolean {
  return db.transaction(() => {
    if (!stillToRead(db, chunk)) return false
    return db.run("UPDATE note_queue SET long_reply = 1, due_at = ? WHERE chunk_rowid = ?", dueAt, chunk.chunkRowid).changes > 0
  })
}

/** Counts a failed try at reading each of these chunks, and puts each off until its `dueAt`. */
export function postponeReadings(db: Db, failed: readonly FailedReading[], at: string): void {
  db.transaction(() => {
    for (const { chunkRowid, dueAt, failure } of failed) {
      db.run(
        "UPDATE note_queue SET attempts = attempts + 1, due_at = ?, last_error = ?, failed_at = ? WHERE chunk_rowid = ?",
        dueAt,
        failure,
        at,
        chunkRowid
      )
    }
  })
}

/** Puts off every chunk due before `until` to then, counting no try: the provider is left alone that long. */
export function restReadings(db: Db, until: string): void {
  db.run("UPDATE note_queue SET due_at = ? WHERE due_at < ?", until, until)
}

/** Makes every chunk that waits due at `now`, one put off after a failed try, set aside or rested alike, and returns how many. */
export function restartReadingWaits(db: Db, now: string): number {
  return db.run("UPDATE note_queue SET due_at = ? WHERE due_at > ?", now, now).changes
}

/** When the queue of chunks to read next has one due: a time that has come while some are due, undefined while it is empty. */
export function nextReadingAt(db: Db): string | undefined {
  return db.get<{ next: string | null }>("SELECT min(due_at) AS next FROM note_queue")?.next ?? undefined
}

/**
 * Stores a reading in place of the chunk's last, takes the chunk off the queue and queues its notes for vectors, all together; returns
 * whether it did: a chunk gone, no longer to be read or changed since it was read gets nothing, and keeps its place in the queue.
 */
export function writeReading(db: Db, reading: NewReading, index: VectorIndex | undefined): boolean {
  const { chunkRowid, textHash, version, model, outcome, notes, readAt } = reading
  return db.transaction(() => {
    if (!stillToRead(db, { chunkRowid, textHash })) return false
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

/**
 * How many chunks have a current reading by `target`, how many wait to be read, and how many of those wait after a failed try, with
 * the latest failure.
 */
export function countReadings(db: Db, target: ReadingTarget): ReadingCounts {
  const current = currentReading({ version: 1, model: target.model === null ? undefined : 2 })
  const counts = db.get<ReadingCounts>(
    `SELECT (SELECT count(*) FROM chunk_reading kept CROSS JOIN chunk c ON c.rowid = kept.chunk_rowid WHERE EXISTS (${current})) AS read,
       (SELECT count(*) FROM note_queue) AS waiting, (SELECT count(*) FROM note_queue WHERE attempts > 0) AS failing,
       (SELECT last_error FROM note_queue WHERE attempts > 0 ORDER BY failed_at DESC, chunk_rowid DESC LIMIT 1) AS failure`,
    target.version,
    ...(target.model === null ? [] : [target.model])
  )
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
 * What these chunks settle, as far as is known: true for one a reading found a statement in and for an issue's or a pull request's own
 * record, false for one a reading found nothing in. A chunk not read yet, never to be read, or whose reading went unanswered is left out.
 */
export function chunkSettlements(db: Db, chunkRowids: readonly number[]): Map<number, boolean> {
  const items = ITEM_UNIT_KINDS.map((kind) => `'${kind}'`).join(", ")
  const known = db.all<{ rowid: number; settles: number }>(
    `SELECT c.rowid, CASE WHEN c.unit_kind IN (${items}) THEN 1 ELSE r.settles END AS settles
     FROM chunk c LEFT JOIN chunk_reading r ON r.chunk_rowid = c.rowid
     WHERE c.rowid IN (SELECT value FROM json_each(?)) AND (c.unit_kind IN (${items}) OR r.outcome = 'read')`,
    JSON.stringify(chunkRowids)
  )
  return new Map(known.map((chunk) => [chunk.rowid, chunk.settles === 1]))
}

/** The rows of the notes of the chunks cut from one meeting's lines, as `meetingChunkRowids` finds those chunks. */
export function meetingNoteRowids(db: Db, meetingId: string): number[] {
  const notes = db.all<{ rowid: number }>(
    "SELECT rowid FROM chunk_note WHERE chunk_rowid IN (SELECT value FROM json_each(?))",
    JSON.stringify(meetingChunkRowids(db, meetingId))
  )
  return notes.map((note) => note.rowid)
}
