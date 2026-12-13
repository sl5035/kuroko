import { KurokoError } from "../platform/errors"
import type { ChunkRow } from "./chunks"
import type { EffectiveBasis, FactKey, ValueKind } from "./claims"
import type { Db, SqlValue } from "./database"
import type { ObjectRef } from "./events"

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
  /** The strength of its claims: the opener's tier, raised to that of a stronger claim that supports a proposal. */
  tier: number
  claims: StretchLink[]
}

/** One version of a stretch as a read gives it. No read gives a row's own number: the next row written may take it again. */
export interface Fact extends FactKey, Omit<Stretch, "claims"> {
  /** Whether the key holds one value at a time. */
  single: boolean
  /** The version was believed over `[recordedAt, retractedAt)`, on this installation's own clock. */
  recordedAt: string
  retractedAt: string | null
  retractReason: RetractReason | null
}

/** A believed stretch with how the moment it began at is known. */
export interface DatedFact extends Fact {
  /** The basis of the claim the stretch rests on. */
  basis: EffectiveBasis
}

/** What a write did to the versions a key had: how many it retracted, how many it stored, how many it left as they were. */
export interface KeyChange {
  retracted: number
  inserted: number
  kept: number
}

/** What a write did to the versions a key had, and how many of the versions it kept had the claims they rest on linked again. */
export interface KeyWrite extends KeyChange {
  relinked: number
}

/** A claim a believed version rests on: the stored version of the object it was read from, and where in that version's text. */
export interface FactEvidence extends ObjectRef {
  role: EvidenceRole
  eventSeq: number
  quoteStart: number | null
  quoteEnd: number | null
  assertedAt: string
  /** What the statement a model read it from did, such as decides or states; null for a claim code read. */
  speechAct: string | null
}

/** A chunk as a read of what its objects state is handed it: its account and source, and the objects it was cut from. */
export type StatingChunk = Pick<ChunkRow, "accountId" | "source" | "spans">

/**
 * A key whose value a chunk's objects state, in writing or in speech, in an asserted stretch that a later stretch has closed, where that
 * value does not hold now and no claim read from those objects supports the asserted stretch that holds now.
 */
export interface SupersededKey extends FactKey {
  /** What the subject is called now: an issue's or a pull request's key. */
  label: string
  /** The subject as an object of its source. */
  object: ObjectRef
  /** When the stretch the chunk states ended: when the stretch that closed it began. */
  endedAt: string
  /** How the closing stretch's beginning is known: only `recorded` dates a change its source recorded. */
  endedBasis: EffectiveBasis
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

interface StoredFact extends Omit<Fact, "single"> {
  single: number
}

interface SupersededRow extends FactKey, ObjectRef {
  label: string
  endedAt: string
  endedBasis: EffectiveBasis
}

const FACT_COLUMNS = `subject_id AS subjectId, predicate, episode_id AS episodeId, single, value_kind AS valueKind, value_key AS valueKey,
  value_text AS valueText, value_category AS valueCategory, valid_from AS validFrom, valid_to AS validTo, closed_by AS closedBy,
  status, tier, recorded_at AS recordedAt, retracted_at AS retractedAt, retract_reason AS retractReason`
const BEING_REMOVED = "(SELECT id FROM source_account WHERE status = 'disconnected')"
// What a chunk's objects state, never a tracker's own word: an item's own chunk holds a claim of every stretch the item had.
const STATED = "c.effective_basis IN ('stated', 'said') AND c.predicate IN (SELECT value FROM json_each(?4))"

// The condition that a key is still read: neither its subject nor any claim about it is of an account on its way out. The
// whole key, since a version can hold such a claim's time, or a hash of its value, without resting on it.
function stillRead(subject: string, predicate: string): string {
  return `NOT EXISTS (SELECT 1 FROM entity WHERE entity.id = ${subject} AND entity.account_id IN ${BEING_REMOVED})
    AND NOT EXISTS (SELECT 1 FROM claim AS said WHERE said.subject_id = ${subject} AND said.predicate = ${predicate}
      AND said.account_id IN ${BEING_REMOVED})`
}

/**
 * Makes the believed versions of one key equal to `stretches`, and returns what that took. A version is never changed:
 * one that is no longer so is retracted, and what is new is stored beside it. `at` is this installation's clock.
 */
export function writeKey(db: Db, key: FactKey, single: boolean, stretches: readonly Stretch[], at: string): KeyChange {
  const { retracted, inserted, kept } = writeKeyCounted(db, key, single, stretches, at)
  return { retracted, inserted, kept }
}

/**
 * Makes the believed versions of one key equal to `stretches`, as `writeKey` does, and also counts the kept versions whose evidence
 * it linked again, so that a rebuild can report every difference it puts right.
 */
export function writeKeyCounted(db: Db, key: FactKey, single: boolean, stretches: readonly Stretch[], at: string): KeyWrite {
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
    let relinked = 0
    // Newest first, so that the stretch that closed another is there before the row that names it.
    for (const stretch of [...stretches].sort(newestFirst)) {
      const keptId = kept.get(stretch.episodeId)
      if (keptId !== undefined) {
        if (relink(db, keptId, stretch.claims)) relinked += 1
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
    return { retracted, inserted, kept: kept.size, relinked }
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
function relink(db: Db, factId: number, claims: readonly StretchLink[]): boolean {
  const stored = db.all<StretchLink>("SELECT claim_id AS claimId, role FROM fact_claim WHERE fact_id = ?", factId)
  const names = (links: readonly StretchLink[]): string => JSON.stringify(links.map(({ claimId, role }) => [claimId, role]).sort())
  if (names(stored) === names(claims)) return false
  db.run("DELETE FROM fact_claim WHERE fact_id = ?", factId)
  link(db, factId, claims)
  return true
}

/** Deletes every version of a key, believed or not, with its evidence links, and returns how many there were. */
export function deleteKeyFacts(db: Db, { subjectId, predicate }: FactKey): number {
  return db.run("DELETE FROM fact WHERE subject_id = ? AND predicate = ?", subjectId, predicate).changes
}

/** When the version that stopped being believed longest ago was retracted, on this installation's clock; undefined when none was. */
export function oldestRetraction(db: Db): string | undefined {
  return db.get<{ at: string | null }>("SELECT min(retracted_at) AS at FROM fact WHERE retracted_at IS NOT NULL")?.at ?? undefined
}

/** Deletes, oldest first, at most `limit` versions retracted at `before` or earlier, with their links; returns the subject of each. */
export function deleteRetractedBefore(db: Db, before: string, limit: number): string[] {
  return db
    .all<{ subjectId: string }>(
      `DELETE FROM fact WHERE id IN (SELECT id FROM fact WHERE retracted_at IS NOT NULL AND retracted_at <= ? ORDER BY retracted_at LIMIT ?)
       RETURNING subject_id AS subjectId`,
      before,
      limit
    )
    .map((version) => version.subjectId)
}

/** Every believed stretch of a subject, of every key and status: by predicate, and within one newest first. */
export function subjectFacts(db: Db, subjectId: string): DatedFact[] {
  return db
    .all<StoredFact & { basis: EffectiveBasis }>(
      `SELECT ${FACT_COLUMNS},
         (SELECT claim.effective_basis FROM fact_claim AS link CROSS JOIN claim ON claim.id = link.claim_id
          WHERE link.fact_id = fact.id AND link.role = 'basis') AS basis
       FROM fact
       WHERE subject_id = ?1 AND retracted_at IS NULL AND ${stillRead("?1", "fact.predicate")}
       ORDER BY predicate, valid_from DESC, status, value_key`,
      subjectId
    )
    .map((row) => ({ ...row, single: row.single === 1 }))
}

/**
 * The asserted value of a key at the moment `at`, or its values where it holds several. With `believedAt`, as this installation believed
 * it then, as far as its record goes: nothing before an erasure of the key, and from more than 90 days back only part of what it believed.
 */
export function factsAsOf(db: Db, { subjectId, predicate }: FactKey, moment: { at: string; believedAt?: string }): Fact[] {
  const believed =
    moment.believedAt === undefined ? "retracted_at IS NULL" : "recorded_at <= ?4 AND (retracted_at IS NULL OR ?4 < retracted_at)"
  const params = moment.believedAt === undefined ? [] : [moment.believedAt]
  return db
    .all<StoredFact>(
      `SELECT ${FACT_COLUMNS} FROM fact
       WHERE subject_id = ?1 AND predicate = ?2 AND status = 'asserted' AND valid_from <= ?3 AND (valid_to IS NULL OR ?3 < valid_to)
         AND ${believed} AND ${stillRead("?1", "?2")}
       ORDER BY valid_from DESC, value_key`,
      subjectId,
      predicate,
      moment.at,
      ...params
    )
    .map(toFact)
}

/** The claims the believed version of a stretch rests on, by role and then oldest first; none when the stretch is not believed. */
export function factEvidence(db: Db, episodeId: string): FactEvidence[] {
  return db.all<FactEvidence>(
    `SELECT link.role, claim.account_id AS accountId, claim.source, claim.object_id AS objectId, claim.event_seq AS eventSeq,
       claim.quote_start AS quoteStart, claim.quote_end AS quoteEnd, claim.asserted_at AS assertedAt, claim.speech_act AS speechAct
     FROM fact CROSS JOIN fact_claim AS link ON link.fact_id = fact.id CROSS JOIN claim ON claim.id = link.claim_id
     WHERE fact.episode_id = ? AND fact.retracted_at IS NULL AND ${stillRead("fact.subject_id", "fact.predicate")}
     ORDER BY link.role, claim.asserted_at, claim.id`,
    episodeId
  )
}

/** Some of the keys the timeline holds a claim or a version of, at most `limit`, after `after` in the order of subject and predicate. */
export function timelineKeys(db: Db, page: { after?: FactKey; limit: number }): FactKey[] {
  return db.all<FactKey>(
    `SELECT subject_id AS subjectId, predicate FROM claim WHERE (subject_id, predicate) > (?1, ?2)
     UNION
     SELECT subject_id, predicate FROM fact WHERE (subject_id, predicate) > (?1, ?2)
     ORDER BY 1, 2 LIMIT ?3`,
    page.after?.subjectId ?? "",
    page.after?.predicate ?? "",
    page.limit
  )
}

/**
 * The subjects whose value of a predicate named the chunk's objects state in writing or in speech, each once and sorted, which a reader
 * brings up to date before `supersededKeys`; none while the chunk's account is on its way out.
 */
export function statedSubjects(db: Db, chunk: StatingChunk, predicates: readonly string[]): string[] {
  return db
    .all<{ subjectId: string }>(
      `SELECT DISTINCT c.subject_id AS subjectId
       FROM json_each(?1) AS part
       CROSS JOIN claim AS c ON c.account_id = ?2 AND c.source = ?3 AND c.object_id = part.value
       WHERE ${STATED} AND ?2 NOT IN ${BEING_REMOVED}
       ORDER BY c.subject_id`,
      ...statingParams(chunk, predicates)
    )
    .map((row) => row.subjectId)
}

/**
 * The keys of the predicates named that the chunk's objects state a replaced value of, a row for each closed stretch they state, by
 * label, subject and predicate and the latest end first; none of a key that is not read while an account is on its way out.
 */
export function supersededKeys(db: Db, chunk: StatingChunk, predicates: readonly string[]): SupersededKey[] {
  // A value back where it was holds now. An object of the chunk that supports what holds now speaks of now, but a proposal does not:
  // while one is open the record says nothing of the field.
  return db
    .all<SupersededRow>(
      `SELECT DISTINCT old.subject_id AS subjectId, old.predicate AS predicate, subject.label AS label, subject.account_id AS accountId,
         subject.source AS source, subject.object_id AS objectId, old.valid_to AS endedAt,
         (SELECT opener.effective_basis FROM fact_claim AS opened CROSS JOIN claim AS opener ON opener.id = opened.claim_id
          WHERE opened.fact_id = later.id AND opened.role = 'basis') AS endedBasis
       FROM json_each(?1) AS part
       CROSS JOIN claim AS c ON c.account_id = ?2 AND c.source = ?3 AND c.object_id = part.value
       CROSS JOIN fact_claim AS link ON link.claim_id = c.id
       CROSS JOIN fact AS old ON old.id = link.fact_id
       CROSS JOIN fact AS later ON later.episode_id = old.closed_by
       CROSS JOIN entity AS subject ON subject.id = old.subject_id
       WHERE ${STATED} AND link.role IN ('basis', 'corroborates')
         AND old.retracted_at IS NULL AND old.status = 'asserted' AND old.valid_to IS NOT NULL
         AND later.retracted_at IS NULL AND subject.object_id IS NOT NULL
         AND ${stillRead("old.subject_id", "old.predicate")}
         AND NOT EXISTS (
           SELECT 1 FROM fact AS now
           WHERE now.subject_id = old.subject_id AND now.predicate = old.predicate AND now.single = 1 AND now.status = 'asserted'
             AND now.valid_to IS NULL AND now.retracted_at IS NULL AND now.value_key = c.value_key)
         AND NOT EXISTS (
           SELECT 1 FROM json_each(?1) AS mine
           CROSS JOIN claim AS c2 ON c2.account_id = ?2 AND c2.source = ?3 AND c2.object_id = mine.value
           CROSS JOIN fact_claim AS link2 ON link2.claim_id = c2.id
           CROSS JOIN fact AS holding ON holding.id = link2.fact_id
           WHERE c2.subject_id = old.subject_id AND c2.predicate = old.predicate AND link2.role IN ('basis', 'corroborates')
             AND holding.retracted_at IS NULL AND holding.valid_to IS NULL AND holding.status = 'asserted')
       ORDER BY subject.label, old.subject_id, old.predicate, old.valid_to DESC`,
      ...statingParams(chunk, predicates)
    )
    .map(({ accountId, source, objectId, ...key }) => ({ ...key, object: { accountId, source, objectId } }))
}

// The reads join from these objects in the order CROSS JOIN forces: in one SQLite chose, two chunks took a third of a second.
function statingParams({ accountId, source, spans }: StatingChunk, predicates: readonly string[]): SqlValue[] {
  return [JSON.stringify([...new Set(spans.map((span) => span.objectId))]), accountId, source, JSON.stringify(predicates)]
}

function toFact(row: StoredFact): Fact {
  return { ...row, single: row.single === 1 }
}
