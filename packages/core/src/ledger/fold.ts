import type { FactKey, KeyClaim } from "../store/claims"
import type { Stretch } from "../store/facts"
import { episodeIdOf } from "./ids"

// By the claim's own time; at one instant the stronger claim comes later, and of two equally strong the later in its source's order.
function byTime(a: KeyClaim, b: KeyClaim): number {
  if (a.effectiveFrom !== b.effectiveFrom) return a.effectiveFrom < b.effectiveFrom ? -1 : 1
  return b.tier - a.tier || a.ordinal - b.ordinal || (a.id < b.id ? -1 : 1)
}

function open(key: FactKey, claim: KeyClaim): Stretch {
  return {
    episodeId: episodeIdOf(key, claim.valueKey, claim.effectiveFrom),
    valueKind: claim.valueKind,
    valueKey: claim.valueKey,
    valueText: claim.valueText,
    valueCategory: claim.valueCategory,
    validFrom: claim.effectiveFrom,
    validTo: null,
    closedBy: null,
    status: "asserted",
    tier: claim.tier,
    claims: [{ claimId: claim.id, role: "basis" }]
  }
}

/**
 * The timeline of a key that holds one value at a time: the same claims give the same stretches in whatever order they arrived.
 * Claims as strong as `authoritativeTier` form it.
 */
export function foldSingle(key: FactKey, claims: readonly KeyClaim[], authoritativeTier: number): Stretch[] {
  const said = claims.filter((claim) => claim.op !== "remove").sort(byTime)
  return assertedLine(key, strongEnough(said, authoritativeTier))
}

function strongEnough(claims: readonly KeyClaim[], authoritativeTier: number): KeyClaim[] {
  return claims.filter((claim) => claim.tier <= authoritativeTier)
}

function assertedLine(key: FactKey, claims: readonly KeyClaim[]): Stretch[] {
  const stretches: Stretch[] = []
  let current: Stretch | undefined
  for (const claim of claims) {
    if (current?.valueKey === claim.valueKey) {
      current.claims.push({ claimId: claim.id, role: "corroborates" })
      continue
    }
    const next = open(key, claim)
    if (current?.validFrom === claim.effectiveFrom) {
      // Two values at one instant: the later stands, and the stretch of no length is not kept.
      stretches.pop()
      const before = stretches.at(-1)
      if (before !== undefined) before.closedBy = next.episodeId
    } else if (current !== undefined) {
      current.validTo = claim.effectiveFrom
      current.closedBy = next.episodeId
      current.claims.push({ claimId: claim.id, role: "closes" })
    }
    const before = stretches.at(-1)
    if (before?.validTo === next.validFrom && before.valueKey === next.valueKey) {
      // The value that stood before the stretch of no length is back at the same instant: that stretch goes on.
      before.validTo = null
      before.closedBy = null
      before.claims = before.claims.filter((link) => link.role !== "closes")
      before.claims.push({ claimId: claim.id, role: "corroborates" })
      current = before
      continue
    }
    stretches.push(next)
    current = next
  }
  return stretches
}

/**
 * The timeline of a key that holds several values at once: each value has stretches of its own, begun when it is added and
 * ended when it is removed. Only claims as strong as `authoritativeTier` count, and one that names no value adds nothing.
 */
export function foldMany(key: FactKey, claims: readonly KeyClaim[], authoritativeTier: number): Stretch[] {
  const stretches: Stretch[] = []
  const current = new Map<string, Stretch>()
  for (const claim of strongEnough(claims, authoritativeTier).sort(byTime)) {
    if (claim.valueKind === "none") continue
    const held = current.get(claim.valueKey)
    if (claim.op === "remove") {
      if (held === undefined) continue
      current.delete(claim.valueKey)
      if (held.validFrom === claim.effectiveFrom) {
        // Added and removed at one instant, which for a source that keeps whole seconds is within one second: no stretch.
        stretches.splice(stretches.indexOf(held), 1)
        continue
      }
      held.validTo = claim.effectiveFrom
      held.claims.push({ claimId: claim.id, role: "closes" })
    } else if (held !== undefined) {
      held.claims.push({ claimId: claim.id, role: "corroborates" })
    } else {
      const stretch = open(key, claim)
      stretches.push(stretch)
      current.set(claim.valueKey, stretch)
    }
  }
  return stretches
}
