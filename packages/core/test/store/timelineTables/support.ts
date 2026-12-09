import path from "node:path"
import { insertAccount } from "../../../src/store/accounts"
import type { FactKey } from "../../../src/store/claims"
import { openDatabase, type Db } from "../../../src/store/database"
import { migrate } from "../../../src/store/migrate"
import { MIGRATIONS } from "../../../src/store/migrations"
import { MemoryLogger } from "../../../src/testing/index"
import { insert } from "../migrations/support"
import { closing, tempDir } from "../support"

export const ACCOUNT = "acct-work"
/** The issue the tests' claims and facts are about. */
export const ISSUE = "entity-eng-101"
/** When that issue was made, and when its owner changed. */
export const CREATED = "2026-10-01T09:30:00.000Z"
export const CHANGED = "2026-10-10T10:05:00.000Z"
/** When the store took that change in. */
export const RECORDED = "2026-10-10T10:06:00.000Z"

/** One stretch of the issue's timeline as a test writes it. What is left out is an open, asserted owner on the tracker's word. */
export interface Stretch {
  episode: string
  value: string
  from: string
  to?: string | null
  closedBy?: string | null
  predicate?: string
  single?: 0 | 1
  kind?: string
  status?: string
  tier?: number
  recordedAt?: string
}

/** A database at this build's newest schema that holds one account and one issue of it, closed when the test finishes. */
export function timelineDatabase(): Db {
  const db = closing(openDatabase({ file: path.join(tempDir(), "kuroko.db"), vecExtensionPath: null, logger: new MemoryLogger() }))
  migrate(db, MIGRATIONS, { logger: new MemoryLogger() })
  insertAccount(db, { id: ACCOUNT, source: "linear", label: "A made-up workspace", config: {}, status: "connected", createdAt: CREATED })
  insert(db, "entity", {
    id: ISSUE,
    type: "issue",
    account_id: ACCOUNT,
    source: "linear",
    object_id: "issue:ENG-101",
    label: "ENG-101",
    created_at: CREATED
  })
  return db
}

/** Stores one version of a stretch of the issue's timeline, and returns its row id. */
export function insertFact(db: Db, stretch: Stretch): number {
  const row = { to: null, closedBy: null, predicate: "owner", single: 1, kind: "identity", status: "asserted", tier: 1, ...stretch }
  return db.run(
    `INSERT INTO fact (episode_id, subject_id, predicate, single, value_kind, value_key, value_text, valid_from, valid_to,
       closed_by, status, tier, recorded_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    row.episode,
    ISSUE,
    row.predicate,
    row.single,
    row.kind,
    row.value,
    row.value,
    row.from,
    row.to,
    row.closedBy,
    row.status,
    row.tier,
    row.recordedAt ?? row.from
  ).lastInsertRowid
}

/** Retracts one version, as the only update the table takes. */
export function retract(db: Db, id: number, at: string, reason: string): void {
  db.run("UPDATE fact SET retracted_at = ?, retract_reason = ? WHERE id = ?", at, reason, id)
}

/** The believed stretches of a key, oldest first: "maya[10-01T09:30,10-10T10:05) theo[10-10T10:05,open)". */
export function believedOf(db: Db, { subjectId, predicate }: FactKey): string {
  return db
    .all<{ value: string; start: string; end: string | null; status: string }>(
      `SELECT value_key AS value, valid_from AS start, valid_to AS "end", status FROM fact
       WHERE subject_id = ? AND predicate = ? AND retracted_at IS NULL ORDER BY valid_from, status, value_key`,
      subjectId,
      predicate
    )
    .map(({ value, start, end, status }) => {
      const until = end === null ? "open" : end.slice(5, 16)
      return `${value}[${start.slice(5, 16)},${until})${status === "asserted" ? "" : `:${status}`}`
    })
    .join(" ")
}

/** The believed stretches of one of the issue's keys, in the same form. */
export function believed(db: Db, predicate = "owner"): string {
  return believedOf(db, { subjectId: ISSUE, predicate })
}

/** The three versions a change of owner leaves, written in the order the table takes them: Maya from the start, then Theo. */
export function plainChange(db: Db): { first: number; theo: number; maya: number } {
  const first = insertFact(db, { episode: "maya-1", value: "maya", from: CREATED, recordedAt: "2026-10-01T09:31:00.000Z" })
  retract(db, first, RECORDED, "closed")
  const theo = insertFact(db, { episode: "theo-1", value: "theo", from: CHANGED, recordedAt: RECORDED })
  const maya = insertFact(db, { episode: "maya-1", value: "maya", from: CREATED, to: CHANGED, closedBy: "theo-1", recordedAt: RECORDED })
  return { first, theo, maya }
}
