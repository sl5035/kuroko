import type { Db } from "../store/database"
import { upsertEntity, type EntityType } from "../store/entities"
import type { ObjectRef } from "../store/events"
import { entityIdOf } from "./ids"

/** An object of a source as something facts can be about: what kind of thing it is, and what a person calls it. */
export interface SourceEntity extends ObjectRef {
  type: Exclude<EntityType, "topic">
  label: string
}

/**
 * The one way the entity of a source's object is made: its id is a hash of what names the object, so whoever meets the object
 * makes the same row. Returns that id. An entity that is already there keeps its row and takes the label; `at` dates a new one.
 */
export function ensureEntity(db: Db, entity: SourceEntity, at: string): string {
  const { accountId, source, objectId, type, label } = entity
  const id = entityIdOf(entity)
  upsertEntity(db, { id, type, accountId, source, objectId, label, createdAt: at })
  return id
}
