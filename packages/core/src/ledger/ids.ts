import { createHash } from "node:crypto"
import { foldName } from "../store/aliases"
import type { FactKey, NewClaim } from "../store/claims"
import type { ObjectRef } from "../store/events"

function hashOf(parts: readonly (string | number)[]): string {
  return createHash("sha256").update(JSON.stringify(parts)).digest("hex")
}

/** The id of the entity that an object of a source is. */
export function entityIdOf({ accountId, source, objectId }: ObjectRef): string {
  return hashOf(["entity", accountId, source, objectId])
}

/** The id of a person as one account of one source knows them. */
export function identityIdOf(accountId: string, source: string, externalId: string): string {
  return hashOf(["identity", accountId, source, externalId])
}

/** The id of the person who is made for an identity that no rule joins to anybody: the same however often the log is read again. */
export function principalIdOf(identityId: string): string {
  return hashOf(["principal", identityId])
}

/** What names a claim that code read from an object's own record. */
export type ClaimName = Pick<
  NewClaim,
  "accountId" | "source" | "objectId" | "subjectId" | "predicate" | "op" | "valueKey" | "effectiveFrom" | "ordinal"
>

/** The id of a claim that code read from an object's own record: the object, what it says of which key, since when, and its place. */
export function claimIdOf(claim: ClaimName): string {
  return hashOf([
    "claim",
    claim.accountId,
    claim.source,
    claim.objectId,
    claim.subjectId,
    claim.predicate,
    claim.op,
    claim.valueKey,
    claim.effectiveFrom,
    claim.ordinal
  ])
}

/**
 * What names one reading of an object's own record by code: the rules it was read under and the stored versions it was read
 * from, in any order. Another version, or other rules, give another name.
 */
export function recordDerivationIdOf(rules: string, eventIds: readonly string[]): string {
  return hashOf([rules, ...eventIds.toSorted()])
}

/**
 * What names a claim a model read: the unit it was read in, the object, the span of its version's text the quote stands at, the key,
 * the value and since when.
 */
export type ExtractedClaimName = Pick<
  NewClaim,
  "accountId" | "source" | "objectId" | "subjectId" | "predicate" | "valueKey" | "effectiveFrom"
> & {
  unitKey: string
  quoteStart: number
  quoteEnd: number
}

/** The id of a claim a model read: a statement read again in a new state of its unit keeps it, and has another in another unit. */
export function extractedClaimIdOf(claim: ExtractedClaimName): string {
  return hashOf([
    "extracted",
    claim.accountId,
    claim.source,
    claim.unitKey,
    claim.objectId,
    claim.subjectId,
    claim.predicate,
    "set",
    claim.valueKey,
    claim.effectiveFrom,
    claim.quoteStart,
    claim.quoteEnd
  ])
}

/** What names one reading of a unit by a model: the rules, the instructions, the model and the stored versions of its members, in any order. */
export function extractionDerivationIdOf(rules: string, promptVersion: string, model: string, eventIds: readonly string[]): string {
  return hashOf([rules, promptVersion, model, ...eventIds.toSorted()])
}

/** Where a statement a model read stands: an object, one stored version of it, and a span of that version's text. */
export interface StatementPlace extends ObjectRef {
  eventSeq: number
  quoteStart: number
  quoteEnd: number
}

/** The id of the topic a statement founds: made of where the statement stands and of nothing it says, so an erasure may hand it out. */
export function topicIdOf({ accountId, source, objectId, eventSeq, quoteStart, quoteEnd }: StatementPlace): string {
  return hashOf(["topic", accountId, source, objectId, eventSeq, quoteStart, quoteEnd])
}

/** What code compares of a decision whose words hold no bare value: a hash of the words folded, never the words. */
export function decisionSentenceKeyOf(text: string): string {
  return `sentence:${hashOf(["decision", foldName(text)])}`
}

/** The id of one stretch of a key's timeline: a value, and when it began to hold. It is the same through every version of the stretch. */
export function episodeIdOf({ subjectId, predicate }: FactKey, valueKey: string, validFrom: string): string {
  return hashOf([subjectId, predicate, valueKey, validFrom])
}
