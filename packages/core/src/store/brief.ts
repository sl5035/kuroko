import type { Db } from "./database"
import type { Entity } from "./entities"

/** The live issues and pull requests, of accounts in use, that a GitHub key such as `#214` names in a repository, `owner/name` in any case. */
export function itemsInRepository(db: Db, repository: string, key: string): string[] {
  return db
    .all<{ id: string }>(
      `SELECT e.id FROM object_head h
       JOIN entity e ON e.account_id = h.account_id AND e.source = h.source AND e.object_id = h.object_id
       JOIN source_account s ON s.id = h.account_id
       WHERE h.key = ?1 AND h.source = 'github' AND lower(h.container_id) = lower(?2) AND h.op = 'upsert' AND s.status <> 'disconnected'
       ORDER BY e.id`,
      key,
      repository
    )
    .map((row) => row.id)
}

/** Whether a repository holds a live item, the condition under which `repositoryNames` gives it, asked of one repository. */
export function repositoryHoldsLiveItem(db: Db, repository: Pick<Entity, "accountId" | "source" | "label">): boolean {
  const found = db.get(
    "SELECT 1 AS found FROM object_head WHERE account_id = ? AND source = ? AND container_id = ? AND op = 'upsert' LIMIT 1",
    repository.accountId,
    repository.source,
    repository.label
  )
  return found !== undefined
}
