import type { StreamRef } from "./accounts"
import type { Db } from "./database"

/**
 * Where a stream's sweep stands: `clearing`, `listing` and `comparing` are under way, `held` waits to be confirmed,
 * `reading` has handed what it found to the re-read, and `idle` waits for the stream's next sweep.
 */
export type SweepPhase = "idle" | "clearing" | "listing" | "comparing" | "held" | "reading"

/** What a sweep found of an id: its listing named it, named it while the store held it out of sight, or did not name it. */
export type SweepFinding = "listed" | "hidden" | "missing"

/** How the comparison of one stream with everything its source lists stands. */
export interface Sweep {
  phase: SweepPhase
  /** When the stream is next swept; a sweep under way goes on whatever this says. */
  dueAt: string
  /** The log's last sequence number when the listing began: an object stored after it is not judged. Null until then. */
  startedSeq: number | null
  /** Where the listing resumes; null before its first page. */
  cursor: unknown
  /** The last object the comparison looked at; null before its first step. */
  position: string | null
  /** How many live objects of the stream the comparison has looked at. */
  judged: number
  /** How many of those the listing did not name. */
  missing: number
  /** When the sweep was held back; null in every other phase. */
  heldAt: string | null
  /** The last sweep that was given up, and why; null once a later one ended compared or held. */
  failed: SweepFailure | null
}

/** What a sweep hands to the re-read: an object its listing did not name, or one it named that the store held out of sight. */
export interface SweepItem {
  objectId: string
  /** The kind the store holds the object as. */
  kind: string
  found: Exclude<SweepFinding, "listed">
}

/** What a sweep that was held back tells: since `at`, `missing` of the `of` live objects it judged were not listed. */
export interface HeldSweep {
  at: string
  missing: number
  of: number
}

/** A sweep that was given up: when, and the code of what gave it up (a code, never a message). */
export interface SweepFailure {
  at: string
  error: string
}

/** What the list of sources shows of a stream's sweep: the one held back that waits to be confirmed, and the last one given up. */
export interface SweepShown {
  held: HeldSweep | null
  failed: SweepFailure | null
}

interface SweepRow extends Omit<Sweep, "cursor" | "failed"> {
  cursorJson: string | null
  failedAt: string | null
  failedError: string | null
}

/** How a stream's sweep stands, or undefined for a stream no sweep was ever planned for. */
export function readSweep(db: Db, { accountId, stream }: StreamRef): Sweep | undefined {
  const row = db.get<SweepRow>(
    `SELECT phase, due_at AS dueAt, started_seq AS startedSeq, cursor_json AS cursorJson, position, judged, missing, held_at AS heldAt,
       failed_at AS failedAt, failed_error AS failedError
     FROM sweep WHERE account_id = ? AND stream = ?`,
    accountId,
    stream
  )
  return row === undefined ? undefined : toSweep(row)
}

/** Plans a stream's first sweep for `dueAt`; a stream that has a sweep planned or under way keeps what it has. */
export function planSweep(db: Db, { accountId, stream }: StreamRef, planned: { dueAt: string; at: string }): void {
  db.run(
    "INSERT INTO sweep (account_id, stream, phase, due_at, updated_at) VALUES (?, ?, 'idle', ?, ?) ON CONFLICT DO NOTHING",
    accountId,
    stream,
    planned.dueAt,
    planned.at
  )
}

/** Sets when a stream is next swept, and says whether it did: a sweep under way is left alone. */
export function setSweepDue(db: Db, { accountId, stream }: StreamRef, planned: { dueAt: string; at: string }): boolean {
  const set = db.run(
    `INSERT INTO sweep (account_id, stream, phase, due_at, updated_at) VALUES (?, ?, 'idle', ?, ?)
     ON CONFLICT (account_id, stream) DO UPDATE SET due_at = excluded.due_at, updated_at = excluded.updated_at
     WHERE phase NOT IN ('clearing', 'listing', 'comparing')`,
    accountId,
    stream,
    planned.dueAt,
    planned.at
  )
  return set.changes === 1
}

/** Starts a stream's sweep anew: what the last one found or waited for is given up, and what it gathered is emptied first. */
export function beginSweep(db: Db, { accountId, stream }: StreamRef, at: string): void {
  db.run(
    `UPDATE sweep SET phase = 'clearing', started_seq = NULL, cursor_json = NULL, position = NULL, judged = 0, missing = 0,
       held_at = NULL, updated_at = ?
     WHERE account_id = ? AND stream = ?`,
    at,
    accountId,
    stream
  )
}

/** Deletes at most `limit` of the ids a stream's sweeps gathered, and returns how many. */
export function clearSweepItems(db: Db, { accountId, stream }: StreamRef, limit: number): number {
  return db.run(
    "DELETE FROM sweep_item WHERE rowid IN (SELECT rowid FROM sweep_item WHERE account_id = ? AND stream = ? LIMIT ?)",
    accountId,
    stream,
    limit
  ).changes
}

/** Begins the listing of a sweep whose stream holds no gathered id any more, and notes the log's place. */
export function beginListing(db: Db, { accountId, stream }: StreamRef, at: string): void {
  db.run(
    `UPDATE sweep SET phase = 'listing', started_seq = (SELECT coalesce(max(seq), 0) FROM source_event), updated_at = ?
     WHERE account_id = ? AND stream = ?`,
    at,
    accountId,
    stream
  )
}

/**
 * Stores one page of a listing with the cursor that follows it, in one transaction: each id as listed, or as hidden
 * where the newest version the store holds of that object of `source` is an absence. Returns how many of the ids were new.
 */
export function storeListedPage(
  db: Db,
  { accountId, stream }: StreamRef,
  page: { source: string; objectIds: readonly string[]; cursor: unknown; at: string }
): number {
  return db.transaction(() => {
    let added = 0
    for (const objectId of page.objectIds) {
      // Whatever stream the head names: an object out of sight that any stream of its account lists is read again in that one.
      added += db.run(
        `INSERT INTO sweep_item (account_id, stream, object_id, found)
         VALUES (?1, ?2, ?3, CASE WHEN EXISTS (
           SELECT 1 FROM object_head WHERE account_id = ?1 AND source = ?4 AND object_id = ?3 AND op = 'absent'
         ) THEN 'hidden' ELSE 'listed' END)
         ON CONFLICT DO NOTHING`,
        accountId,
        stream,
        objectId,
        page.source
      ).changes
    }
    db.run(
      "UPDATE sweep SET cursor_json = ?, updated_at = ? WHERE account_id = ? AND stream = ?",
      JSON.stringify(page.cursor),
      page.at,
      accountId,
      stream
    )
    return added
  })
}

/** Ends a sweep's listing: the comparison starts at the stream's first object. */
export function beginComparing(db: Db, { accountId, stream }: StreamRef, at: string): void {
  db.run(
    "UPDATE sweep SET phase = 'comparing', position = NULL, judged = 0, missing = 0, updated_at = ? WHERE account_id = ? AND stream = ?",
    at,
    accountId,
    stream
  )
}

/**
 * Looks at the next `limit` live objects of the stream that are of `source`, of one of `kinds` and stored before the
 * listing began, and notes each the listing did not name as missing. Says whether that was the last of them.
 */
export function compareStep(
  db: Db,
  ref: StreamRef,
  step: { source: string; kinds: readonly string[]; limit: number; at: string }
): boolean {
  if (step.kinds.length === 0) return true
  return db.transaction(() => {
    const sweep = readSweep(db, ref)
    if (sweep === undefined) return true
    const { accountId, stream } = ref
    const heads = db.all<{ objectId: string; seen: number }>(
      `SELECT h.object_id AS objectId, EXISTS (
         SELECT 1 FROM sweep_item s WHERE s.account_id = h.account_id AND s.stream = h.stream AND s.object_id = h.object_id
       ) AS seen
       FROM object_head h INDEXED BY object_head_stream
       WHERE h.account_id = ? AND h.stream = ? AND h.source = ? AND h.object_id > ? AND h.op = 'upsert' AND h.latest_seq <= ?
         AND h.kind IN (${step.kinds.map(() => "?").join(", ")})
       ORDER BY h.object_id LIMIT ?`,
      accountId,
      stream,
      step.source,
      sweep.position ?? "",
      sweep.startedSeq ?? 0,
      ...step.kinds,
      step.limit
    )
    const missing = heads.filter((head) => head.seen === 0)
    for (const { objectId } of missing) {
      db.run("INSERT INTO sweep_item (account_id, stream, object_id, found) VALUES (?, ?, ?, 'missing')", accountId, stream, objectId)
    }
    db.run(
      "UPDATE sweep SET position = ?, judged = judged + ?, missing = missing + ?, updated_at = ? WHERE account_id = ? AND stream = ?",
      heads.at(-1)?.objectId ?? sweep.position,
      heads.length,
      missing.length,
      step.at,
      accountId,
      stream
    )
    return heads.length < step.limit
  })
}

/** Whether a stream's sweep gathered anything for the re-read. */
export function hasSweepItemsToRead(db: Db, { accountId, stream }: StreamRef): boolean {
  const gathered = db.get(
    "SELECT 1 AS found FROM sweep_item WHERE account_id = ? AND stream = ? AND found <> 'listed' LIMIT 1",
    accountId,
    stream
  )
  return gathered !== undefined
}

/**
 * Ends a sweep that compared its stream, in the phase given, and sets when the stream is next swept: a sweep that is held
 * back says since when, and what an earlier sweep was given up with is cleared.
 */
export function endSweep(
  db: Db,
  { accountId, stream }: StreamRef,
  ended: { phase: "idle" | "held" | "reading"; dueAt: string; at: string }
): void {
  db.run(
    `UPDATE sweep SET phase = ?1, due_at = ?2, held_at = CASE WHEN ?1 = 'held' THEN ?3 END, failed_at = NULL, failed_error = NULL,
       updated_at = ?3
     WHERE account_id = ?4 AND stream = ?5`,
    ended.phase,
    ended.dueAt,
    ended.at,
    accountId,
    stream
  )
}

/**
 * Gives a stream's sweep up with the code of what gave it up, and sets when the stream is next swept: a sweep under way is
 * idle again, and one that is held or being read keeps its phase.
 */
export function giveUpSweep(db: Db, { accountId, stream }: StreamRef, failed: { error: string; dueAt: string; at: string }): void {
  db.run(
    `UPDATE sweep SET phase = CASE WHEN phase IN ('clearing', 'listing', 'comparing') THEN 'idle' ELSE phase END, due_at = ?1,
       failed_at = ?2, failed_error = ?3, updated_at = ?2
     WHERE account_id = ?4 AND stream = ?5`,
    failed.dueAt,
    failed.at,
    failed.error,
    accountId,
    stream
  )
}

/** Puts off the sweep of a stream that has nothing to compare: idle until `dueAt`, with an earlier failure left as it is. */
export function putOffSweep(db: Db, { accountId, stream }: StreamRef, planned: { dueAt: string; at: string }): void {
  db.run(
    "UPDATE sweep SET phase = 'idle', held_at = NULL, due_at = ?, updated_at = ? WHERE account_id = ? AND stream = ?",
    planned.dueAt,
    planned.at,
    accountId,
    stream
  )
}

/** Releases the sweep that was held back at `heldAt` to the re-read, and says whether it did: not when another stands. */
export function confirmSweep(db: Db, { accountId, stream }: StreamRef, confirmed: { heldAt: string; dueAt: string; at: string }): boolean {
  const released = db.run(
    `UPDATE sweep SET phase = 'reading', held_at = NULL, due_at = ?, updated_at = ?
     WHERE account_id = ? AND stream = ? AND phase = 'held' AND held_at = ?`,
    confirmed.dueAt,
    confirmed.at,
    accountId,
    stream,
    confirmed.heldAt
  )
  return released.changes === 1
}

/** Records that the re-read has taken everything a stream's sweep handed it; a sweep in any other phase is left as it is. */
export function endSweepReading(db: Db, { accountId, stream }: StreamRef, at: string): void {
  db.run("UPDATE sweep SET phase = 'idle', updated_at = ? WHERE account_id = ? AND stream = ? AND phase = 'reading'", at, accountId, stream)
}

/**
 * At most `limit` of what a stream's sweep handed to the re-read and that is still as the sweep found it, in the order of
 * the ids, each with the kind of its head: an object that another read has moved since is passed over.
 */
export function sweepItemsToRead(db: Db, { accountId, stream }: StreamRef, page: { source: string; limit: number }): SweepItem[] {
  // A hidden object is handed on whatever stream its head names: any stream of its account that lists it reads it again.
  return db.all<SweepItem>(
    `SELECT s.object_id AS objectId, h.kind, s.found FROM sweep_item s INDEXED BY sweep_item_to_read
     JOIN object_head h ON h.account_id = s.account_id AND h.source = ? AND h.object_id = s.object_id
     JOIN sweep w ON w.account_id = s.account_id AND w.stream = s.stream
     WHERE s.account_id = ? AND s.stream = ? AND s.found <> 'listed'
       AND ((s.found = 'hidden' AND h.op = 'absent')
         OR (s.found = 'missing' AND h.op = 'upsert' AND h.stream = s.stream AND h.latest_seq <= coalesce(w.started_seq, 0)))
     ORDER BY s.object_id LIMIT ?`,
    page.source,
    accountId,
    stream,
    page.limit
  )
}

/** Forgets ids a stream's sweep gathered, once the re-read has asked the source about them. */
export function forgetSweepItems(db: Db, { accountId, stream }: StreamRef, objectIds: readonly string[]): void {
  for (const objectId of objectIds) {
    db.run("DELETE FROM sweep_item WHERE account_id = ? AND stream = ? AND object_id = ?", accountId, stream, objectId)
  }
}

/** What the list shows of the sweeps of an account, by the stream's name: only streams with a held or a given-up sweep. */
export function sweepsShown(db: Db, accountId: string): Map<string, SweepShown> {
  const rows = db.all<Pick<SweepRow, "phase" | "heldAt" | "missing" | "judged" | "failedAt" | "failedError"> & { stream: string }>(
    `SELECT stream, phase, held_at AS heldAt, missing, judged, failed_at AS failedAt, failed_error AS failedError FROM sweep
     WHERE account_id = ? AND ((phase = 'held' AND held_at IS NOT NULL) OR failed_at IS NOT NULL)`,
    accountId
  )
  return new Map(
    rows.map(({ stream, phase, heldAt, missing, judged, failedAt, failedError }) => [
      stream,
      {
        held: phase === "held" && heldAt !== null ? { at: heldAt, missing, of: judged } : null,
        failed: toFailure(failedAt, failedError)
      }
    ])
  )
}

/** The streams of an account that have something to be read again by id: an item set aside with a time, or a sweep's hand-over. */
export function streamsToReread(db: Db, accountId: string): string[] {
  return db
    .all<{ stream: string }>(
      `SELECT stream FROM sync_failure WHERE account_id = ?1 AND next_at IS NOT NULL
       UNION SELECT stream FROM sweep WHERE account_id = ?1 AND phase = 'reading' ORDER BY stream`,
      accountId
    )
    .map((row) => row.stream)
}

function toSweep({ cursorJson, failedAt, failedError, ...sweep }: SweepRow): Sweep {
  return { ...sweep, cursor: cursorJson === null ? null : JSON.parse(cursorJson), failed: toFailure(failedAt, failedError) }
}

function toFailure(failedAt: string | null, failedError: string | null): SweepFailure | null {
  // The table's check keeps the two together: a row holds both or neither.
  return failedAt === null || failedError === null ? null : { at: failedAt, error: failedError }
}
