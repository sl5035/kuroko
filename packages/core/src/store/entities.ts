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

export function readEntity(db: Db, id: string): Entity | undefined {
  return db.get<Entity>(`SELECT ${COLUMNS} FROM entity WHERE id = ?`, id)
}
