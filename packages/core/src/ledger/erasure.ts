import { deleteAliases, deleteAliasesReadAbout, deleteAliasesReadFrom, deleteAliasesReadFromRuns } from "../store/aliases"
import { deleteDerivationClaims, deleteObjectClaims, deleteObjectKeys, derivationSpeakers, objectKeys, type FactKey } from "../store/claims"
import type { Db } from "../store/database"
import { deleteEntity, deleteUnspokenTopic, objectEntityId } from "../store/entities"
import type { ObjectRef } from "../store/events"
import { deleteExtractionRuns, runsSentObject } from "../store/extractionRuns"
import { deleteKeyFacts } from "../store/facts"
import { recomputeKey } from "./facts"
import { isPredicate } from "./predicates"

/**
 * Erases what the timeline holds of an object its source deleted, every key it ever spoke of and all that the readings it was
 * sent gave, inside the transaction that stores the deletion and at its clock `at`, and returns the ids of the subjects whose
 * facts that changed, in order: none when it held nothing.
 */
export function eraseTimelineOf(db: Db, object: ObjectRef, at: string): string[] {
  return db.transaction(() => {
    const own = objectEntityId(db, object)
    // A reading goes whole: its model read every line with the object's words in front of it.
    const subjects = eraseReached(db, runsSentObject(db, object), { object, own }, at)
    if (own !== undefined) {
      eraseEntity(db, own)
      subjects.add(own)
    }
    return [...subjects].sort()
  })
}

/**
 * Erases what the readings named gave and all a model read in them could have shaped, at this installation's time `at`: every
 * claim of them with the names read from it, every version of each key those claims or the objects they were read from ever
 * spoke of, folded again from the claims that are left, and the readings' notes. Returns the ids of the subjects whose facts
 * that changed, in order.
 */
export function eraseReadings(db: Db, derivationIds: readonly string[], at: string): string[] {
  return db.transaction(() => [...eraseReached(db, derivationIds, undefined, at)].sort())
}

/** Erases an entity with its names, every claim and fact about it, and the names read from those claims. */
export function eraseEntity(db: Db, id: string): void {
  db.transaction(() => {
    deleteAliasesReadAbout(db, id)
    deleteAliases(db, "entity", id)
    deleteEntity(db, id)
  })
}

/** Erases the readings, and the deleted object's claims where there is one, and returns every subject it reached. */
function eraseReached(
  db: Db,
  readings: readonly string[],
  deleted: { object: ObjectRef; own: string | undefined } | undefined,
  at: string
): Set<string> {
  // A retracted version can hold what a line said before it was last read again: only the keys it spoke of lead there.
  const speakers = derivationSpeakers(db, readings)
  if (deleted !== undefined) speakers.push(deleted.object)
  const keys = speakers.flatMap((speaker) => objectKeys(db, speaker))
  deleteAliasesReadFromRuns(db, readings)
  if (deleted !== undefined) deleteAliasesReadFrom(db, deleted.object)
  keys.push(...deleteDerivationClaims(db, readings))
  if (deleted !== undefined) {
    keys.push(...deleteObjectClaims(db, deleted.object))
    // Only the deleted object's: another keeps the keys it spoke of named, for its own deletion to find.
    deleteObjectKeys(db, deleted.object)
  }
  deleteExtractionRuns(db, readings)
  const once = new Map(keys.map((key) => [JSON.stringify([key.subjectId, key.predicate]), key]))
  const subjects = new Set<string>()
  for (const [, key] of [...once.entries()].sort(([a], [b]) => (a < b ? -1 : 1))) {
    subjects.add(key.subjectId)
    // What is said of the object itself goes with its entity.
    if (key.subjectId !== deleted?.own) refoldErased(db, key, at)
  }
  for (const subjectId of subjects) {
    if (subjectId !== deleted?.own && deleteUnspokenTopic(db, subjectId)) deleteAliases(db, "entity", subjectId)
  }
  return subjects
}

// Every version, not only those that rest on the object's claims: another can end at a time such a claim gave,
// or name the stretch it opened by a hash of its value.
function refoldErased(db: Db, key: FactKey, at: string): void {
  deleteKeyFacts(db, key)
  // Under a name the table no longer has, the claims of other objects wait for the migration that takes the name.
  if (isPredicate(key.predicate)) recomputeKey(db, key, at)
}
