import type { Db } from "./database"
import type { ObjectRef } from "./events"

export type EntityType = "issue" | "pull_request" | "document" | "project" | "repository" | "channel"

/** What a fact can be about: an object of a source. */
export interface Entity {
  id: string
  type: EntityType
  accountId: string
  source: string
  objectId: string
  /** What a person calls it: an issue's key, a document's title. */
  label: string
  createdAt: string
}

const BEING_REMOVED = "(SELECT id FROM source_account WHERE status = 'disconnected')"

/** Stores an entity. One whose id is already there keeps its row and its date, and takes the type and the label where either differs. */
export function upsertEntity(db: Db, entity: Entity): void {
  db.run(
    `INSERT INTO entity (id, type, account_id, source, object_id, label, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)
     ON CONFLICT (id) DO UPDATE SET type = excluded.type, label = excluded.label
     WHERE entity.type <> excluded.type OR entity.label <> excluded.label`,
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
  return db.get<Entity>(
    `SELECT id, type, account_id AS accountId, source, object_id AS objectId, label, created_at AS createdAt
     FROM entity WHERE id = ? AND account_id NOT IN ${BEING_REMOVED}`,
    id
  )
}

/** The id of the entity that an object of a source is, whatever the state of its account; undefined when it is none. */
export function objectEntityId(db: Db, { accountId, source, objectId }: ObjectRef): string | undefined {
  return db.get<{ id: string }>("SELECT id FROM entity WHERE account_id = ? AND source = ? AND object_id = ?", accountId, source, objectId)
    ?.id
}

/** The ids of some of an account's entities, at most `limit`, in no order: for a removal, which takes them a few at a time. */
export function accountEntityIds(db: Db, accountId: string, limit: number): string[] {
  return db.all<{ id: string }>("SELECT id FROM entity WHERE account_id = ? LIMIT ?", accountId, limit).map((entity) => entity.id)
}

/**
 * Deletes an entity's own row, and with it every claim and fact about it and their links, but not its names, which refer
 * to nothing and go first, by the caller.
 */
export function deleteEntity(db: Db, id: string): void {
  db.run("DELETE FROM entity WHERE id = ?", id)
}
