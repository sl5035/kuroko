import { deleteAliases, deleteAliasesReadAbout, deleteAliasesReadFrom } from "../store/aliases"
import { deleteObjectClaims, type FactKey } from "../store/claims"
import type { Db } from "../store/database"
import { deleteEntity, deleteUnspokenTopic, objectEntityId } from "../store/entities"
import type { ObjectRef } from "../store/events"
import { deleteKeyFacts } from "../store/facts"
import { recomputeKey } from "./facts"
import { isPredicate } from "./predicates"

/**
 * Erases what the timeline holds of an object its source deleted, inside the transaction that stores the deletion and at
 * its clock `at`, and returns the ids of the subjects whose facts that changed, in order: none when it held nothing.
 */
export function eraseTimelineOf(db: Db, object: ObjectRef, at: string): string[] {
  return db.transaction(() => {
    const own = objectEntityId(db, object)
    deleteAliasesReadFrom(db, object)
    const subjects = new Set<string>()
    for (const key of deleteObjectClaims(db, object)) {
      subjects.add(key.subjectId)
      // What is said of the object itself goes with its entity below.
      if (key.subjectId === own) continue
      refoldErased(db, key, at)
    }
    for (const subjectId of subjects) if (subjectId !== own && deleteUnspokenTopic(db, subjectId)) deleteAliases(db, "entity", subjectId)
    if (own !== undefined) {
      eraseEntity(db, own)
      subjects.add(own)
    }
    return [...subjects].sort()
  })
}

/** Erases an entity with its names, every claim and fact about it, and the names read from those claims. */
export function eraseEntity(db: Db, id: string): void {
  db.transaction(() => {
    deleteAliasesReadAbout(db, id)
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
