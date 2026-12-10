import { KurokoError } from "../platform/errors"
import type { StreamRef } from "./accounts"
import type { Db } from "./database"

/** How the runs that read a stream stand, beside its cursor. */
export interface StreamRun {
  /** Whether the stream is being read again from its start: what that read stores is marked as reconciling. */
  reconcile: boolean
}

/** What a run of a stream must know as it starts; a stream no run has touched is not reconciling. */
export function readStreamRun(db: Db, { accountId, stream }: StreamRef): StreamRun {
  const row = db.get<{ reconcile: number }>("SELECT reconcile FROM sync_stream WHERE account_id = ? AND stream = ?", accountId, stream)
  return { reconcile: row?.reconcile === 1 }
}

/** Counts one more run in a row that found the source unavailable, and returns the count; from `shownFrom` on it is the stream's error. */
export function countUnavailableRun(db: Db, { accountId, stream }: StreamRef, counted: { shownFrom: number; at: string }): number {
  // One statement, so that a count is never stored without the error it brings up.
  const row = db.get<{ runs: number }>(
    `INSERT INTO sync_stream (account_id, stream, unavailable_runs, last_error, updated_at)
     VALUES (?1, ?2, 1, CASE WHEN ?3 <= 1 THEN 'unavailable' END, ?4)
     ON CONFLICT (account_id, stream) DO UPDATE SET
       unavailable_runs = unavailable_runs + 1,
       last_error = CASE WHEN unavailable_runs + 1 >= ?3 THEN 'unavailable' ELSE last_error END,
       updated_at = excluded.updated_at
     RETURNING unavailable_runs AS runs`,
    accountId,
    stream,
    counted.shownFrom,
    counted.at
  )
  if (row === undefined) throw new KurokoError("counting a stream's unavailable run returned no row")
  return row.runs
}

/** Ends a row of runs that found the source unavailable: the count starts again, and the error the count had shown goes with it. */
export function clearUnavailableRuns(db: Db, { accountId, stream }: StreamRef, at: string): void {
  db.run(
    `UPDATE sync_stream SET unavailable_runs = 0, last_error = CASE WHEN last_error = 'unavailable' THEN NULL ELSE last_error END,
       updated_at = ?
     WHERE account_id = ? AND stream = ? AND (unavailable_runs > 0 OR last_error = 'unavailable')`,
    at,
    accountId,
    stream
  )
}

/** Starts every stream's row of unavailable runs anew and leaves the error a row had shown: the next failure waits as a first one does. */
export function restartUnavailableWaits(db: Db, at: string): void {
  db.run("UPDATE sync_stream SET unavailable_runs = 0, updated_at = ? WHERE unavailable_runs > 0", at)
}

/** The codes a refused run of a stream's own read can leave that keep the stream from being swept or read again by id. */
export type StreamBlock = "forbidden" | "stream_gone"

/**
 * The code that keeps a stream from being swept or read again by id; null where no refused run left one, or a later run
 * read it through.
 */
export function streamBlockedBy(db: Db, { accountId, stream }: StreamRef): StreamBlock | null {
  const row = db.get<{ blockedBy: StreamBlock | null }>(
    "SELECT blocked_by AS blockedBy FROM sync_stream WHERE account_id = ? AND stream = ?",
    accountId,
    stream
  )
  return row?.blockedBy ?? null
}

/**
 * Records that a run of a stream's own read was refused with one of the two codes; only a run that reads it to the
 * window's end clears that.
 */
export function markStreamBlocked(db: Db, { accountId, stream }: StreamRef, blocked: { code: StreamBlock; at: string }): void {
  db.run(
    `INSERT INTO sync_stream (account_id, stream, blocked_by, updated_at) VALUES (?, ?, ?, ?)
     ON CONFLICT (account_id, stream) DO UPDATE SET blocked_by = excluded.blocked_by, updated_at = excluded.updated_at`,
    accountId,
    stream,
    blocked.code,
    blocked.at
  )
}

/** Records that a stream read again from its start has reached its window: what is read from now on is marked as any poll's is. */
export function endReconcile(db: Db, { accountId, stream }: StreamRef): void {
  db.run("UPDATE sync_stream SET reconcile = 0 WHERE account_id = ? AND stream = ?", accountId, stream)
}

/** Stores until when an account's source is asked nothing more, under the budget that ran out; null for one nobody named. */
export function saveLimit(db: Db, limit: { accountId: string; resource: string | null; until: string; at: string }): void {
  db.run(
    `INSERT INTO sync_limit (account_id, resource, limited_until, updated_at) VALUES (?, ?, ?, ?)
     ON CONFLICT (account_id, resource) DO UPDATE SET limited_until = excluded.limited_until, updated_at = excluded.updated_at`,
    limit.accountId,
    limit.resource ?? "",
    limit.until,
    limit.at
  )
}

/** Until when an account's source is asked nothing more: the latest of its limits that lies after `now`, or null. */
export function limitedUntil(db: Db, accountId: string, now: string): string | null {
  const row = db.get<{ until: string | null }>(
    "SELECT max(limited_until) AS until FROM sync_limit WHERE account_id = ? AND limited_until > ?",
    accountId,
    now
  )
  return row?.until ?? null
}

/** Forgets the limits of an account whose time has come. */
export function dropPassedLimits(db: Db, accountId: string, now: string): void {
  db.run("DELETE FROM sync_limit WHERE account_id = ? AND limited_until <= ?", accountId, now)
}

/** How many items of each stream of an account are set aside to be read again later, by the stream's name. */
export function setAsideCounts(db: Db, accountId: string): Map<string, number> {
  const rows = db.all<{ stream: string; held: number }>(
    "SELECT stream, count(*) AS held FROM sync_failure WHERE account_id = ? AND next_at IS NOT NULL GROUP BY stream",
    accountId
  )
  return new Map(rows.map(({ stream, held }) => [stream, held]))
}
