import { KurokoError } from "../platform/errors"
import type { FactKey, ValueKind } from "./claims"
import type { Db } from "./database"

export type FactStatus = "asserted" | "proposed" | "disputed"
/** Why a version stopped being believed. Only `closed` is the world moving on; the other three correct what was believed. */
export type RetractReason = "closed" | "rebounded" | "restated" | "gone"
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

/** What a write did to the versions a key had: how many it retracted, how many it stored, how many it left as they were. */
export interface KeyChange {
  retracted: number
  inserted: number
  kept: number
}

interface BelievedRow {
  id: number
  episodeId: string
  single: number
  valueKind: string
  valueText: string
  valueCategory: string | null
  validTo: string | null
  closedBy: string | null
  status: string
  tier: number
}

/**
 * Makes the believed versions of one key equal to `stretches`, and returns what that took. A version is never changed:
 * one that is no longer so is retracted, and what is new is stored beside it. `at` is this installation's clock.
 */
export function writeKey(db: Db, key: FactKey, single: boolean, stretches: readonly Stretch[], at: string): KeyChange {
  if (stretches.some((stretch) => !stretch.claims.some((link) => link.role === "basis"))) {
    // Which stretch is not said: its start is a time a source gave, and the message of this error may be logged.
    throw new KurokoError(`a stretch of ${key.predicate} has no claim as its basis`)
  }
  return db.transaction(() => {
    const believed = db.all<BelievedRow>(
      `SELECT id, episode_id AS episodeId, single, value_kind AS valueKind, value_text AS valueText, value_category AS valueCategory,
         valid_to AS validTo, closed_by AS closedBy, status, tier
       FROM fact WHERE subject_id = ? AND predicate = ? AND retracted_at IS NULL`,
      key.subjectId,
      key.predicate
    )
    // A clock that was set back must not date this write before an earlier one of the key: the table refuses a retraction
    // dated before its version, and two versions written one after the other would both read as believed at one moment.
    const newest =
      db.get<{ at: string | null }>(
        "SELECT max(coalesce(retracted_at, recorded_at)) AS at FROM fact WHERE subject_id = ? AND predicate = ?",
        key.subjectId,
        key.predicate
      )?.at ?? at
    const now = newest > at ? newest : at
    const wanted = new Map(stretches.map((stretch) => [stretch.episodeId, stretch]))
    const kept = new Map<string, number>()
    let retracted = 0
    // Every retraction comes before any insert: the table judges each statement, not the transaction.
    for (const row of believed) {
      const want = wanted.get(row.episodeId)
      if (want !== undefined && isSame(row, want, single)) {
        kept.set(row.episodeId, row.id)
        continue
      }
      db.run("UPDATE fact SET retracted_at = ?, retract_reason = ? WHERE id = ?", now, retractReason(row, want), row.id)
      retracted += 1
    }
    let inserted = 0
    // Newest first, so that the stretch that closed another is there before the row that names it.
    for (const stretch of [...stretches].sort(newestFirst)) {
      const keptId = kept.get(stretch.episodeId)
      if (keptId !== undefined) {
        relink(db, keptId, stretch.claims)
        continue
      }
      const factId = db.run(
        `INSERT INTO fact (episode_id, subject_id, predicate, single, value_kind, value_key, value_text, value_category, valid_from,
           valid_to, closed_by, status, tier, recorded_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        stretch.episodeId,
        key.subjectId,
        key.predicate,
        single ? 1 : 0,
        stretch.valueKind,
        stretch.valueKey,
        stretch.valueText,
        stretch.valueCategory,
        stretch.validFrom,
        stretch.validTo,
        stretch.closedBy,
        stretch.status,
        stretch.tier,
        now
      ).lastInsertRowid
      link(db, factId, stretch.claims)
      inserted += 1
    }
    return { retracted, inserted, kept: kept.size }
  })
}

function isSame(row: BelievedRow, want: Stretch, single: boolean): boolean {
  return (
    row.validTo === want.validTo &&
    row.closedBy === want.closedBy &&
    row.status === want.status &&
    row.tier === want.tier &&
    row.valueKind === want.valueKind &&
    row.valueText === want.valueText &&
    row.valueCategory === want.valueCategory &&
    (row.single === 1) === single
  )
}

function retractReason(row: BelievedRow, want: Stretch | undefined): RetractReason {
  if (want === undefined) return "gone"
  if (row.validTo === null && want.validTo !== null) return "closed"
  return row.validTo === want.validTo ? "restated" : "rebounded"
}

function newestFirst(a: Stretch, b: Stretch): number {
  if (a.validFrom !== b.validFrom) return a.validFrom < b.validFrom ? 1 : -1
  if ((a.status === "asserted") !== (b.status === "asserted")) return a.status === "asserted" ? -1 : 1
  return a.episodeId < b.episodeId ? -1 : 1
}

function link(db: Db, factId: number, claims: readonly StretchLink[]): void {
  for (const { claimId, role } of claims) db.run("INSERT INTO fact_claim (fact_id, claim_id, role) VALUES (?, ?, ?)", factId, claimId, role)
}

// The evidence of a version that stays is the one thing of it that may change, and it is written only when it did.
function relink(db: Db, factId: number, claims: readonly StretchLink[]): void {
  const stored = db.all<StretchLink>("SELECT claim_id AS claimId, role FROM fact_claim WHERE fact_id = ?", factId)
  const names = (links: readonly StretchLink[]): string => JSON.stringify(links.map(({ claimId, role }) => [claimId, role]).sort())
  if (names(stored) === names(claims)) return
  db.run("DELETE FROM fact_claim WHERE fact_id = ?", factId)
  link(db, factId, claims)
}
