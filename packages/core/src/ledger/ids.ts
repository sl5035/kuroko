import { createHash } from "node:crypto"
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

/** The id of one stretch of a key's timeline: a value, and when it began to hold. It is the same through every version of the stretch. */
export function episodeIdOf({ subjectId, predicate }: FactKey, valueKey: string, validFrom: string): string {
  return hashOf([subjectId, predicate, valueKey, validFrom])
}
