import { claimIdOf } from "../../src/ledger/ids"
import type { FactKey, KeyClaim, NewClaim } from "../../src/store/claims"
import type { Db } from "../../src/store/database"
import type { ObjectRef } from "../../src/store/events"
import { ACCOUNT, ISSUE } from "../store/timelineTables/support"

/** Who owns the issue: the key most tests fold. */
export const OWNER: FactKey = { subjectId: ISSUE, predicate: "owner" }
/**
 * The issue as its tracker holds it: the object its own claims are read from. Its entity is stored by hand, under another
 * id than `ensureEntity` derives, so a test that calls `ensureEntity` names another object.
 */
export const ISSUE_OBJECT: ObjectRef = { accountId: ACCOUNT, source: "linear", objectId: "issue:ENG-101" }

/** What a test says of a claim. What is left out is the tracker's own word, by code, on who owns the issue. */
export interface Said {
  value: string
  at: string
  tier?: number
  op?: NewClaim["op"]
  kind?: NewClaim["valueKind"]
  text?: string
  category?: string | null
  ordinal?: number
  key?: FactKey
  object?: ObjectRef
}

/** A whole claim from what a test says of it. One that is weaker than a tracker's is a model's, with a quote. */
export function said(claim: Said): NewClaim {
  const tier = claim.tier ?? 1
  const name = {
    ...(claim.object ?? ISSUE_OBJECT),
    ...(claim.key ?? OWNER),
    op: claim.op ?? "set",
    valueKey: claim.value,
    effectiveFrom: claim.at,
    ordinal: claim.ordinal ?? 0
  }
  return {
    ...name,
    id: claimIdOf(name),
    eventSeq: 1,
    valueKind: claim.kind ?? (claim.value === "" ? "none" : "identity"),
    valueText: claim.text ?? claim.value,
    valueCategory: claim.category ?? null,
    effectiveBasis: tier <= 1 ? "recorded" : "said",
    assertedAt: claim.at,
    actorIdentityId: null,
    tier,
    method: tier <= 1 ? "code" : "llm",
    quote: tier <= 1 ? null : { speechAct: "states", start: 0, end: 10 },
    derivationId: "derivation-1"
  }
}

/** What the fold reads of such a claim. */
export function heard(claim: Said): KeyClaim {
  const { id, op, valueKind, valueKey, valueText, valueCategory, effectiveFrom, tier, ordinal } = said(claim)
  return { id, op, valueKind, valueKey, valueText, valueCategory, effectiveFrom, tier, ordinal }
}

/**
 * What is wrong with the believed versions of a key, none when they are sound: each rests on one basis, each closer is a
 * believed stretch of the same status that starts where the closed one ends, and all agree on whether the key holds one value.
 */
export function unsound(db: Db, { subjectId, predicate }: FactKey): string[] {
  const rows = db.all<{ id: number; closedBy: string | null; validTo: string | null; status: string; single: number; basis: number }>(
    `SELECT id, closed_by AS closedBy, valid_to AS validTo, status, single,
       (SELECT count(*) FROM fact_claim WHERE fact_id = fact.id AND role = 'basis') AS basis
     FROM fact WHERE subject_id = ? AND predicate = ? AND retracted_at IS NULL`,
    subjectId,
    predicate
  )
  const problems = rows.filter((row) => row.basis !== 1).map((row) => `version ${row.id} rests on ${row.basis} bases`)
  for (const row of rows.filter((each) => each.closedBy !== null)) {
    const closer = db.get<{ status: string }>(
      "SELECT status FROM fact WHERE episode_id = ? AND retracted_at IS NULL AND subject_id = ? AND predicate = ? AND valid_from = ?",
      row.closedBy,
      subjectId,
      predicate,
      row.validTo
    )
    if (closer?.status !== row.status)
      problems.push(`version ${row.id}, ${row.status}, is closed by ${closer?.status ?? "nothing believed"}`)
  }
  if (new Set(rows.map((row) => row.single)).size > 1) problems.push("the versions disagree on whether the key holds one value")
  return problems
}
