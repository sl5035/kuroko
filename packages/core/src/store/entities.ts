import type { Db } from "./database"
import type { ObjectRef } from "./events"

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

/**
 * The entity with this id, unless an account on its way out is where it comes from: such an entity is read no more. A topic's
 * label is the question its earliest decision claim of an account in use was read with, and empty where none kept one.
 */
export function readEntity(db: Db, id: string): Entity | undefined {
  // A topic has no account, and its label is made of what was said of it: it goes unread while accounts on their way out
  // alone speak of it. One that nothing speaks of yet is read.
  return db.get<Entity>(
    `SELECT id, type, account_id AS accountId, source, object_id AS objectId,
       CASE WHEN type = 'topic' THEN coalesce((
         SELECT q.question FROM claim c JOIN decision_question q ON q.claim_id = c.id
         WHERE c.subject_id = ?1 AND c.predicate = 'decision' AND c.account_id NOT IN ${BEING_REMOVED}
         ORDER BY c.effective_from, c.id LIMIT 1
       ), '') ELSE label END AS label,
       created_at AS createdAt
     FROM entity
     WHERE id = ?1 AND CASE
       WHEN account_id IS NOT NULL THEN account_id NOT IN ${BEING_REMOVED}
       ELSE EXISTS (SELECT 1 FROM claim WHERE subject_id = ?1 AND account_id NOT IN ${BEING_REMOVED})
         OR NOT EXISTS (SELECT 1 FROM claim WHERE subject_id = ?1 AND account_id IN ${BEING_REMOVED})
     END`,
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

/** Deletes a topic that no claim speaks of any more, and says whether it did: its label is made of what was said of it. */
export function deleteUnspokenTopic(db: Db, id: string): boolean {
  const deleted = db.run(
    "DELETE FROM entity WHERE id = ? AND type = 'topic' AND NOT EXISTS (SELECT 1 FROM claim WHERE claim.subject_id = entity.id)",
    id
  )
  return deleted.changes === 1
}

/**
 * Deletes a topic that no claim speaks of and no version of a fact names, believed or retracted, and says whether it did: what
 * pruning leaves of a topic a re-read left with nothing. Its names refer to nothing and go after it, by the caller.
 */
export function deleteBareTopic(db: Db, id: string): boolean {
  const deleted = db.run(
    `DELETE FROM entity WHERE id = ? AND type = 'topic' AND NOT EXISTS (SELECT 1 FROM claim WHERE claim.subject_id = entity.id)
       AND NOT EXISTS (SELECT 1 FROM fact WHERE fact.subject_id = entity.id)`,
    id
  )
  return deleted.changes === 1
}
