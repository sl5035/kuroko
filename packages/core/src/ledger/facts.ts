import { deleteAliasesReadFrom, deleteAliasesReadFromRuns } from "../store/aliases"
import { deleteDerivationClaims, deleteObjectClaims, insertClaim, keyClaims, type FactKey, type NewClaim } from "../store/claims"
import type { Db } from "../store/database"
import { readEntity, upsertEntity, type EntityType } from "../store/entities"
import type { ObjectRef } from "../store/events"
import { writeKey, writeKeyCounted, type KeyChange, type KeyWrite, type Stretch } from "../store/facts"
import { foldMany, foldSingle } from "./fold"
import { entityIdOf } from "./ids"
import { holdsOneValue, predicateRule } from "./predicates"

/** An object of a source as something facts can be about: what kind of thing it is, and what a person calls it. */
export interface SourceEntity extends ObjectRef {
  type: Exclude<EntityType, "topic">
  label: string
}

/**
 * The one way the entity of a source's object is made: its id is a hash of what names the object, so whoever meets the object makes
 * the same row. Returns that id. An entity that is already there keeps its row and takes the type and the label; `at` dates a new one.
 */
export function ensureEntity(db: Db, entity: SourceEntity, at: string): string {
  const { accountId, source, objectId, type, label } = entity
  const id = entityIdOf(entity)
  upsertEntity(db, { id, type, accountId, source, objectId, label, createdAt: at })
  return id
}

/**
 * Brings the facts of one key up to date with its claims: folds every claim about it again and stores what changed, in one
 * transaction. A claim that arrived late and a claim that went are the same to it. `at` is this installation's clock.
 */
export function recomputeKey(db: Db, key: FactKey, at: string): KeyChange {
  const { authoritativeTier } = predicateRule(key.predicate)
  return db.transaction(() => {
    const folded = foldKey(db, key, authoritativeTier)
    if (folded === undefined) return { retracted: 0, inserted: 0, kept: 0 }
    return writeKey(db, key, folded.single, folded.stretches, at)
  })
}

/**
 * Folds a key again from its claims and writes only what differs from its believed versions, in one transaction at `at`, and says
 * what that took: undefined for a subject that is gone or that an account on its way out holds. Refuses a predicate not in `PREDICATES`.
 */
export function refoldKey(db: Db, key: FactKey, at: string): KeyWrite | undefined {
  const { authoritativeTier } = predicateRule(key.predicate)
  return db.transaction(() => {
    const folded = foldKey(db, key, authoritativeTier)
    return folded === undefined ? undefined : writeKeyCounted(db, key, folded.single, folded.stretches, at)
  })
}

// The one fold of a key, inside its writer's transaction, so that a rebuild finds a key as the jobs would have written it.
function foldKey(db: Db, key: FactKey, authoritativeTier: number): { single: boolean; stretches: Stretch[] } | undefined {
  const subject = readEntity(db, key.subjectId)
  // A subject of an account on its way out is folded no more: what it has goes with it.
  if (subject === undefined) return undefined
  const single = holdsOneValue(key.predicate, subject.source)
  const claims = keyClaims(db, key)
  return { single, stretches: single ? foldSingle(key, claims, authoritativeTier) : foldMany(key, claims, authoritativeTier) }
}

/** A claim as whoever read it from an object hands it on: the object itself is named once, for all of them. */
export type ObjectClaim = Omit<NewClaim, keyof ObjectRef>

/**
 * Replaces every claim read from one object by `claims`, takes the names read from those it replaces, and brings every key the old
 * or the new ones speak of up to date, in one transaction. Returns the keys whose facts changed, in the order of subject and predicate.
 */
export function replaceObjectClaims(db: Db, object: ObjectRef, claims: readonly ObjectClaim[], at: string): FactKey[] {
  const { accountId, source, objectId } = object
  return db.transaction(() => {
    deleteAliasesReadFrom(db, object)
    const replaced = deleteObjectClaims(db, object)
    for (const claim of claims) insertClaim(db, { ...claim, accountId, source, objectId })
    return foldChanged(db, [...replaced, ...claims], at)
  })
}

/**
 * Replaces every claim of the readings `previous` by `claims`, takes the names read from every claim it replaces (one stored again under
 * the same id too), and brings every key the old or the new ones speak of up to date, in one transaction. Returns the keys whose facts
 * changed, in the order of subject and predicate.
 */
export function replaceReadingClaims(db: Db, previous: readonly string[], claims: readonly NewClaim[], at: string): FactKey[] {
  return db.transaction(() => {
    deleteAliasesReadFromRuns(db, previous)
    const replaced = deleteDerivationClaims(db, previous)
    const stored = new Set<string>()
    for (const claim of claims) {
      // Two statements of one reply can make one claim: the same words of a line, of the same key and value.
      if (stored.has(claim.id)) continue
      stored.add(claim.id)
      insertClaim(db, claim)
    }
    return foldChanged(db, [...replaced, ...claims], at)
  })
}

// Each key once, in the order of subject and predicate, so that what is handed on does not hang on the order the claims came in.
function foldChanged(db: Db, touched: readonly FactKey[], at: string): FactKey[] {
  const keys = new Map(touched.map(({ subjectId, predicate }) => [JSON.stringify([subjectId, predicate]), { subjectId, predicate }]))
  return [...keys.entries()]
    .sort(([a], [b]) => (a < b ? -1 : 1))
    .map(([, key]) => key)
    .filter((key) => {
      const { retracted, inserted } = recomputeKey(db, key, at)
      return retracted + inserted > 0
    })
}
