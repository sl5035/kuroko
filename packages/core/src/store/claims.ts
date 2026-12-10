import type { Db } from "./database"
import type { ObjectRef } from "./events"

export type ClaimOp = "set" | "add" | "remove"
export type ValueKind = "none" | "identity" | "category" | "date" | "text"
export type EffectiveBasis = "recorded" | "created" | "observed" | "stated" | "said"
export type ClaimMethod = "code" | "llm" | "user"

/** Names one line of the timeline: a subject, which is an entity's id, and one of its properties. */
export interface FactKey {
  subjectId: string
  predicate: string
}

/** Where in the text of its stored version a model read a claim, and what kind of statement it took it for. */
export interface ClaimQuote {
  speechAct: string
  start: number
  end: number
}

/** One assertion read from one stored version of one object. The object is the one it was read from, not the one it is about. */
export interface NewClaim extends ObjectRef, FactKey {
  id: string
  /** The stored version it was read from. */
  eventSeq: number
  /** Its place in the object's whole record of changes, in the source's order: what orders two claims of one object at one instant. */
  ordinal: number
  op: ClaimOp
  valueKind: ValueKind
  /** What code compares: an identity's id, a state's id, a day. Empty, as the text is, for a stretch with no value. */
  valueKey: string
  /** What a person reads. */
  valueText: string
  /** A status's category, and null for every other value. */
  valueCategory: string | null
  /** Since when the value holds, and how that time is known. */
  effectiveFrom: string
  effectiveBasis: EffectiveBasis
  assertedAt: string
  actorIdentityId: string | null
  /** 0 is the user, 1 the subject's own tracker, 2 written text, 3 speech. */
  tier: number
  method: ClaimMethod
  /** Set exactly when a model read the claim. */
  quote: ClaimQuote | null
  derivationId: string
}

interface ClaimRow extends Omit<NewClaim, "quote"> {
  speechAct: string | null
  quoteStart: number | null
  quoteEnd: number | null
}

/** What the fold reads of a claim. */
export type KeyClaim = Pick<
  NewClaim,
  "id" | "op" | "valueKind" | "valueKey" | "valueText" | "valueCategory" | "effectiveFrom" | "tier" | "ordinal"
>

/** Stores a claim. A claim never changes: whoever reads an object again deletes its claims and stores the new ones. */
export function insertClaim(db: Db, claim: NewClaim): void {
  db.run(
    `INSERT INTO claim (id, account_id, source, object_id, event_seq, ordinal, subject_id, predicate, op, value_kind, value_key,
       value_text, value_category, effective_from, effective_basis, asserted_at, actor_identity_id, tier, method, speech_act,
       quote_start, quote_end, derivation_id)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    claim.id,
    claim.accountId,
    claim.source,
    claim.objectId,
    claim.eventSeq,
    claim.ordinal,
    claim.subjectId,
    claim.predicate,
    claim.op,
    claim.valueKind,
    claim.valueKey,
    claim.valueText,
    claim.valueCategory,
    claim.effectiveFrom,
    claim.effectiveBasis,
    claim.assertedAt,
    claim.actorIdentityId,
    claim.tier,
    claim.method,
    claim.quote?.speechAct ?? null,
    claim.quote?.start ?? null,
    claim.quote?.end ?? null,
    claim.derivationId
  )
}

/** Deletes every claim read from one object, and returns the keys they spoke of, each once, in the order of subject and predicate. */
export function deleteObjectClaims(db: Db, { accountId, source, objectId }: ObjectRef): FactKey[] {
  const deleted = db.all<FactKey>(
    "DELETE FROM claim WHERE account_id = ? AND source = ? AND object_id = ? RETURNING subject_id AS subjectId, predicate",
    accountId,
    source,
    objectId
  )
  return eachKeyOnce(deleted)
}

/** Deletes every claim of the readings named, and returns the keys they spoke of, each once, in the order of subject and predicate. */
export function deleteDerivationClaims(db: Db, derivationIds: readonly string[]): FactKey[] {
  const deleted = db.all<FactKey>(
    "DELETE FROM claim WHERE derivation_id IN (SELECT value FROM json_each(?)) RETURNING subject_id AS subjectId, predicate",
    JSON.stringify(derivationIds)
  )
  return eachKeyOnce(deleted)
}

/** Every claim about one key, as the fold takes them, in no order: the fold has its own. */
export function keyClaims(db: Db, { subjectId, predicate }: FactKey): KeyClaim[] {
  return db.all<KeyClaim>(
    `SELECT id, op, value_kind AS valueKind, value_key AS valueKey, value_text AS valueText, value_category AS valueCategory,
       effective_from AS effectiveFrom, tier, ordinal
     FROM claim WHERE subject_id = ? AND predicate = ?`,
    subjectId,
    predicate
  )
}

/** Every claim read from one object, whatever the state of its account, in the order of their ids. */
export function objectClaims(db: Db, { accountId, source, objectId }: ObjectRef): NewClaim[] {
  return db
    .all<ClaimRow>(
      `SELECT id, account_id AS accountId, source, object_id AS objectId, event_seq AS eventSeq, ordinal, subject_id AS subjectId,
         predicate, op, value_kind AS valueKind, value_key AS valueKey, value_text AS valueText, value_category AS valueCategory,
         effective_from AS effectiveFrom, effective_basis AS effectiveBasis, asserted_at AS assertedAt,
         actor_identity_id AS actorIdentityId, tier, method, speech_act AS speechAct, quote_start AS quoteStart, quote_end AS quoteEnd,
         derivation_id AS derivationId
       FROM claim WHERE account_id = ? AND source = ? AND object_id = ? ORDER BY id`,
      accountId,
      source,
      objectId
    )
    .map(({ speechAct, quoteStart, quoteEnd, ...claim }) => {
      const quote = speechAct === null || quoteStart === null || quoteEnd === null ? null : { speechAct, start: quoteStart, end: quoteEnd }
      return { ...claim, quote }
    })
}

/**
 * The derivations the claims read from one object carry, each once, whatever the state of its account: none for an object
 * nothing was read from.
 */
export function objectDerivations(db: Db, { accountId, source, objectId }: ObjectRef): string[] {
  return db
    .all<{ derivationId: string }>(
      "SELECT DISTINCT derivation_id AS derivationId FROM claim WHERE account_id = ? AND source = ? AND object_id = ?",
      accountId,
      source,
      objectId
    )
    .map((row) => row.derivationId)
}

/** The objects the claims of the readings named were read from, each once, in the order of account, source and id. */
export function derivationSpeakers(db: Db, derivationIds: readonly string[]): ObjectRef[] {
  return db.all<ObjectRef>(
    `SELECT DISTINCT account_id AS accountId, source, object_id AS objectId FROM claim
     WHERE derivation_id IN (SELECT value FROM json_each(?)) ORDER BY account_id, source, object_id`,
    JSON.stringify(derivationIds)
  )
}

/**
 * Every key the claims read from an object have spoken of while the object lasted, believed now or only in retracted history,
 * in the order of subject and predicate.
 */
export function objectKeys(db: Db, { accountId, source, objectId }: ObjectRef): FactKey[] {
  return db.all<FactKey>(
    `SELECT subject_id AS subjectId, predicate FROM object_key WHERE account_id = ? AND source = ? AND object_id = ?
     ORDER BY subject_id, predicate`,
    accountId,
    source,
    objectId
  )
}

/** Forgets the keys an object spoke of, once an erasure has folded them again; returns how many it forgot. */
export function deleteObjectKeys(db: Db, { accountId, source, objectId }: ObjectRef): number {
  return db.run("DELETE FROM object_key WHERE account_id = ? AND source = ? AND object_id = ?", accountId, source, objectId).changes
}

/**
 * The live objects of the given kinds that no claim was read from, in the order of account, source and id. The kinds are
 * ones whose objects carry a key, which is the index this reads; an account that is on its way out has none.
 */
export function liveObjectsWithoutClaims(db: Db, kinds: readonly string[]): ObjectRef[] {
  // Asked with no kind, the engine finds no way to read the index the statement holds it to, and refuses the statement.
  if (kinds.length === 0) return []
  return db.all<ObjectRef>(
    `SELECT h.account_id AS accountId, h.source, h.object_id AS objectId FROM object_head h INDEXED BY object_head_key
     WHERE h.key IS NOT NULL AND h.op = 'upsert' AND h.kind IN (${kinds.map(() => "?").join(", ")})
       AND h.account_id NOT IN (SELECT id FROM source_account WHERE status = 'disconnected')
       AND NOT EXISTS (SELECT 1 FROM claim c WHERE c.account_id = h.account_id AND c.source = h.source AND c.object_id = h.object_id)
     ORDER BY h.account_id, h.source, h.object_id`,
    ...kinds
  )
}

/**
 * Some of the objects an account's claims were read from, at most `limit`, in the order of source and id: for a removal,
 * which takes them a few at a time.
 */
export function accountClaimObjects(db: Db, accountId: string, limit: number): ObjectRef[] {
  return db.all<ObjectRef>(
    `SELECT DISTINCT account_id AS accountId, source, object_id AS objectId FROM claim
     WHERE account_id = ? ORDER BY source, object_id LIMIT ?`,
    accountId,
    limit
  )
}

/**
 * Some of the objects of an account that spoke of a key, at most `limit`, in the order of source and id: for a removal, a few
 * at a time.
 */
export function accountSpeakers(db: Db, accountId: string, limit: number): ObjectRef[] {
  return db.all<ObjectRef>(
    `SELECT DISTINCT account_id AS accountId, source, object_id AS objectId FROM object_key
     WHERE account_id = ? ORDER BY source, object_id LIMIT ?`,
    accountId,
    limit
  )
}

/** The keys as they come, each once, in the order of subject and predicate. */
function eachKeyOnce(keys: readonly FactKey[]): FactKey[] {
  const once = new Map(keys.map((key) => [JSON.stringify([key.subjectId, key.predicate]), key]))
  return [...once.entries()].sort(([a], [b]) => (a < b ? -1 : 1)).map(([, key]) => key)
}
