import type { Db } from "./database"

/** What the backups owe: the count and times of the erasures, how far the file was rewritten, and whether a fresh backup followed. */
export interface BackupState {
  startedAt: string
  erasures: number
  /** After how many of the erasures the file was last rewritten: when it equals `erasures`, the file holds nothing they erased. */
  rewrittenThrough: number
  /** The newest erasure; null before the first. */
  erasedAt: string | null
  /** The first erasure that no fresh backup has followed yet; null when nothing is owed. */
  owedSince: string | null
}

/** The record, or undefined before a running core or an erasure first wrote it. */
export function readBackupState(db: Db): BackupState | undefined {
  return db.get<BackupState>(
    `SELECT started_at AS startedAt, erasures, rewritten_through AS rewrittenThrough, erased_at AS erasedAt, owed_since AS owedSince
     FROM backup_state WHERE id = 1`
  )
}

/** Writes the record when there is none, with the time the store first ran with backups. */
export function startBackupState(db: Db, at: string): void {
  db.run("INSERT INTO backup_state (id, started_at) VALUES (1, ?) ON CONFLICT (id) DO NOTHING", at)
}

/**
 * Marks an erasure at `at`, in the caller's transaction: one more in the count, the newest time kept (a clock set back does not
 * move it back), and the owed time kept from the first erasure no fresh backup has followed.
 */
export function markErased(db: Db, at: string): void {
  // The engine's max of several values is null when one of them is, and a record startBackupState wrote has no erasure yet.
  db.run(
    `INSERT INTO backup_state (id, started_at, erasures, erased_at, owed_since) VALUES (1, ?1, 1, ?1, ?1)
     ON CONFLICT (id) DO UPDATE SET erasures = erasures + 1, erased_at = max(coalesce(erased_at, ''), excluded.erased_at),
       owed_since = coalesce(owed_since, excluded.owed_since)`,
    at
  )
}

/** Says that the file was rewritten after the first `through` erasures, in the turn of the rewrite. */
export function markRewritten(db: Db, through: number): void {
  db.run("UPDATE backup_state SET rewritten_through = ? WHERE id = 1", through)
}

/**
 * Owes nothing once the file was rewritten after the newest erasure: called when a fresh backup stands alone, and when the store
 * of a restore has opened. An erasure marked since the rewrite, a migration's included, keeps the debt.
 */
export function settleOwed(db: Db): void {
  db.run("UPDATE backup_state SET owed_since = NULL WHERE id = 1 AND erasures = rewritten_through")
}
