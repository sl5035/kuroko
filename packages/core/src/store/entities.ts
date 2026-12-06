import type { Db } from "./database"

export type EntityType = "issue" | "pull_request" | "document" | "project" | "repository" | "channel" | "topic"

/** What a fact can be about. A topic belongs to no account, and so names no source and no object. */
export interface Entity {
  id: string
  type: EntityType
  accountId: string | null
  source: string | null
  objectId: string | null
  /** What a person calls it: an issue's key, a document's title. */
  label: string
  createdAt: string
}

const COLUMNS = "id, type, account_id AS accountId, source, object_id AS objectId, label, created_at AS createdAt"
const BEING_REMOVED = "(SELECT id FROM source_account WHERE status = 'disconnected')"

/** Stores an entity. One whose id is already there keeps its row and takes the label, when that differs. */
export function upsertEntity(db: Db, entity: Entity): void {
  db.run(
    `INSERT INTO entity (id, type, account_id, source, object_id, label, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)
     ON CONFLICT (id) DO UPDATE SET label = excluded.label WHERE entity.label <> excluded.label`,
    entity.id,
    entity.type,
    entity.accountId,
    entity.source,
    entity.objectId,
    entity.label,
    entity.createdAt
  )
}

/** The entity with this id, unless an account on its way out is where it comes from: such an entity is read no more. */
export function readEntity(db: Db, id: string): Entity | undefined {
  // A topic has no account, and its label is made of what was said of it: it goes unread while accounts on their way out
  // alone speak of it. One that nothing speaks of yet is read.
  return db.get<Entity>(
    `SELECT ${COLUMNS} FROM entity
     WHERE id = ?1 AND CASE
       WHEN account_id IS NOT NULL THEN account_id NOT IN ${BEING_REMOVED}
       ELSE EXISTS (SELECT 1 FROM claim WHERE subject_id = ?1 AND account_id NOT IN ${BEING_REMOVED})
         OR NOT EXISTS (SELECT 1 FROM claim WHERE subject_id = ?1 AND account_id IN ${BEING_REMOVED})
     END`,
    id
  )
}
