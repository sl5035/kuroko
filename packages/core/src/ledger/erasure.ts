import { deleteAliases } from "../store/aliases"
import { deleteObjectClaims, deleteObjectKeys, eachKeyOnce, objectKeys, type FactKey } from "../store/claims"
import type { Db } from "../store/database"
import { deleteEntity, objectEntityId } from "../store/entities"
import type { ObjectRef } from "../store/events"
import { deleteKeyFacts } from "../store/facts"
import { recomputeKey } from "./facts"
import { isPredicate } from "./predicates"

/**
 * Erases what the timeline holds of an object its source deleted, every key it ever spoke of, in the deletion's transaction at its
 * clock `at`; returns the ids of the subjects whose facts changed, in order: none when it held nothing.
 */
export function eraseTimelineOf(db: Db, object: ObjectRef, at: string): string[] {
  return db.transaction(() => {
    const own = objectEntityId(db, object)
    const keys = [...objectKeys(db, object), ...deleteObjectClaims(db, object)]
    // Only the deleted object's: another keeps the keys it spoke of named, for its own deletion to find.
    deleteObjectKeys(db, object)
    const subjects = new Set<string>()
    for (const key of eachKeyOnce(keys)) {
      subjects.add(key.subjectId)
      // What is said of the object itself goes with its entity.
      if (key.subjectId !== own) refoldErased(db, key, at)
    }
    if (own !== undefined) {
      eraseEntity(db, own)
      subjects.add(own)
    }
    return [...subjects].sort()
  })
}

/** Erases an entity with its names, and every claim and fact about it. */
export function eraseEntity(db: Db, id: string): void {
  db.transaction(() => {
    deleteAliases(db, "entity", id)
    deleteEntity(db, id)
  })
}

// Every version, not only those that rest on the object's claims: another can end at a time such a claim gave,
// or name the stretch it opened by a hash of its value.
function refoldErased(db: Db, key: FactKey, at: string): void {
  deleteKeyFacts(db, key)
  // Under a name the table no longer has, the claims of other objects wait for the migration that takes the name.
  if (isPredicate(key.predicate)) recomputeKey(db, key, at)
}
