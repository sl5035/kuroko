import type { FactKey, KeyClaim } from "../store/claims"
import type { FactStatus, Stretch } from "../store/facts"
import { episodeIdOf } from "./ids"

/** How long before a subject's own tracker shows a change a weaker source may have announced it and still count as its evidence. */
export const LEAD_MS = 14 * 86_400_000

// By the claim's own time; at one instant the stronger claim comes later, and of two equally strong the later in its source's order.
function byTime(a: KeyClaim, b: KeyClaim): number {
  if (a.effectiveFrom !== b.effectiveFrom) return a.effectiveFrom < b.effectiveFrom ? -1 : 1
  return b.tier - a.tier || a.ordinal - b.ordinal || (a.id < b.id ? -1 : 1)
}

function open(key: FactKey, claim: KeyClaim, status: FactStatus): Stretch {
  return {
    episodeId: episodeIdOf(key, claim.valueKey, claim.effectiveFrom),
    valueKind: claim.valueKind,
    valueKey: claim.valueKey,
    valueText: claim.valueText,
    valueCategory: claim.valueCategory,
    validFrom: claim.effectiveFrom,
    validTo: null,
    closedBy: null,
    status,
    tier: claim.tier,
    claims: [{ claimId: claim.id, role: "basis" }]
  }
}

/**
 * The timeline of a key that holds one value at a time: the same claims give the same stretches in whatever order they arrived.
 * Claims as strong as `authoritativeTier` form the asserted line; a weaker one supports it, proposes or disputes.
 */
export function foldSingle(key: FactKey, claims: readonly KeyClaim[], authoritativeTier: number): Stretch[] {
  const said = claims.filter((claim) => claim.op !== "remove").sort(byTime)
  const asserted = assertedLine(key, strongEnough(said, authoritativeTier))
  const beside: Stretch[] = []
  for (const claim of said.filter((each) => each.tier > authoritativeTier)) placeWeaker(key, claim, asserted, beside)
  return [...asserted, ...beside]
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
    const next = open(key, claim, "asserted")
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

function placeWeaker(key: FactKey, claim: KeyClaim, asserted: readonly Stretch[], beside: Stretch[]): void {
  const at = claim.effectiveFrom
  const inForce = asserted.find((stretch) => stretch.validFrom <= at && (stretch.validTo === null || at < stretch.validTo))
  if (inForce?.valueKey === claim.valueKey) {
    inForce.claims.push({ claimId: claim.id, role: "corroborates" })
    return
  }
  const later = asserted.find((stretch) => stretch.validFrom > at)
  if (later?.valueKey === claim.valueKey && Date.parse(later.validFrom) - Date.parse(at) <= LEAD_MS) {
    // Said shortly before the tracker showed it: it supports the stretch that followed.
    later.claims.push({ claimId: claim.id, role: "corroborates" })
    return
  }
  const newest = asserted.at(-1)
  if (newest === undefined || at >= newest.validFrom) {
    const same = beside.find((stretch) => stretch.valueKey === claim.valueKey && stretch.validTo === null)
    if (same !== undefined) {
      // A proposal is as strong as the strongest claim behind it: what was said and then written is ended by no speech.
      same.tier = Math.min(same.tier, claim.tier)
      same.claims.push({ claimId: claim.id, role: "corroborates" })
      return
    }
    const proposal = open(key, claim, "proposed")
    // A newer proposal ends an older one only when it is at least as strong: speech never ends what was written.
    for (const older of beside) {
      if (older.validTo === null && claim.tier <= older.tier && at > older.validFrom) {
        older.validTo = at
        older.closedBy = proposal.episodeId
        older.claims.push({ claimId: claim.id, role: "closes" })
      }
    }
    beside.push(proposal)
    return
  }
  const disputed = open(key, claim, "disputed")
  disputed.validTo = later?.validFrom ?? null
  inForce?.claims.push({ claimId: claim.id, role: "disputes" })
  // Two claims of one value at one instant are one stretch with two pieces of evidence.
  const twin = beside.find((stretch) => stretch.episodeId === disputed.episodeId)
  if (twin === undefined) beside.push(disputed)
  else twin.claims.push({ claimId: claim.id, role: "corroborates" })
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
      const stretch = open(key, claim, "asserted")
      stretches.push(stretch)
      current.set(claim.valueKey, stretch)
    }
  }
  return stretches
}
