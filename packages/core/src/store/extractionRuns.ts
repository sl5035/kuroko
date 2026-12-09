import type { Db } from "./database"

/** Deletes some of the notes that an extraction ran for a unit of an account, at most `limit`, and returns how many. */
export function deleteAccountExtractionRuns(db: Db, accountId: string, limit: number): number {
  return db.run(
    "DELETE FROM extraction_run WHERE rowid IN (SELECT rowid FROM extraction_run WHERE account_id = ? LIMIT ?)",
    accountId,
    limit
  ).changes
}
