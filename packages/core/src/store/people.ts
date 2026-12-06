import type { Db } from "./database"

/** A person as one account of one source knows them, and the person that is. */
export interface IdentityRef {
  id: string
  principalId: string
}

/** Some of the identities an account holds, at most `limit`, in no order: for a removal, which takes them a few at a time. */
export function accountIdentities(db: Db, accountId: string, limit: number): IdentityRef[] {
  return db.all<IdentityRef>("SELECT id, principal_id AS principalId FROM identity WHERE account_id = ? LIMIT ?", accountId, limit)
}

/** Deletes an identity's own row, and not its names, which refer to nothing and go first, by the caller. */
export function deleteIdentity(db: Db, id: string): void {
  db.run("DELETE FROM identity WHERE id = ?", id)
}

/** Whether any source still knows the person. */
export function hasIdentity(db: Db, principalId: string): boolean {
  return db.get("SELECT 1 AS found FROM identity WHERE principal_id = ? LIMIT 1", principalId) !== undefined
}

/** Deletes a person's own row, which the table refuses while an identity still names the person. */
export function deletePrincipal(db: Db, id: string): void {
  db.run("DELETE FROM principal WHERE id = ?", id)
}

/** Empties a person's name unless one of the identities the person still has carries it: the name is a copy, and says not whose. */
export function forgetUnsharedName(db: Db, principalId: string): void {
  db.run(
    `UPDATE principal SET display_name = NULL WHERE id = ?1 AND display_name IS NOT NULL
       AND NOT EXISTS (SELECT 1 FROM identity WHERE principal_id = ?1 AND display_name = principal.display_name)`,
    principalId
  )
}
