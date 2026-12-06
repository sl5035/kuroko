import type { Db } from "./database"
import type { ObjectRef } from "./events"

export type AliasTarget = "principal" | "identity" | "entity"

/** Deletes every name of one target, and returns how many it had. */
export function deleteAliases(db: Db, targetKind: AliasTarget, targetId: string): number {
  return db.run("DELETE FROM alias WHERE target_kind = ? AND target_id = ?", targetKind, targetId).changes
}

/**
 * Deletes, before those claims go, the names a model proposed from the claims read from one object, and returns how many:
 * nothing ties a name to its claim, whose id holds a hash of what the claim said.
 */
export function deleteAliasesReadFrom(db: Db, { accountId, source, objectId }: ObjectRef): number {
  return db.run(
    "DELETE FROM alias WHERE claim_id IN (SELECT id FROM claim WHERE account_id = ? AND source = ? AND object_id = ?)",
    accountId,
    source,
    objectId
  ).changes
}

/** Deletes, before the subject goes, the names a model proposed from the claims about it, whoever made them, and returns how many. */
export function deleteAliasesReadAbout(db: Db, subjectId: string): number {
  return db.run("DELETE FROM alias WHERE claim_id IN (SELECT id FROM claim WHERE subject_id = ?)", subjectId).changes
}
