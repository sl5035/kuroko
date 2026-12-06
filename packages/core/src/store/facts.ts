import type { ValueKind } from "./claims"

export type FactStatus = "asserted" | "proposed" | "disputed"
export type EvidenceRole = "basis" | "corroborates" | "closes" | "disputes"

/** A claim a stretch rests on, and how. */
export interface StretchLink {
  claimId: string
  role: EvidenceRole
}

/** One stretch of a key's timeline, as the fold gives it and the writer stores it. */
export interface Stretch {
  /** Names the stretch through every version of it. It is a hash that includes the value. */
  episodeId: string
  valueKind: ValueKind
  valueKey: string
  valueText: string
  valueCategory: string | null
  /** The stretch is `[validFrom, validTo)`, and open while `validTo` is null. */
  validFrom: string
  validTo: string | null
  /** The stretch that follows this one and ended it, by its `episodeId`. */
  closedBy: string | null
  status: FactStatus
  /** The tier of the claim that opened it. */
  tier: number
  claims: StretchLink[]
}
