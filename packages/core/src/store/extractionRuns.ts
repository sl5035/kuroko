import type { UnitRef } from "./chunks"
import type { Db } from "./database"
import type { ObjectRef } from "./events"
import { MEETINGS_ACCOUNT } from "./meetings"

/** One reading of a unit by the extraction model: the state it was read in, under which model and instructions, and what it gave. */
export interface ExtractionRun {
  /** Names the rules, the instructions, the model and the stored versions of the unit's members it was read in. */
  derivationId: string
  accountId: string
  source: string
  unitKey: string
  model: string
  promptVersion: string
  /** The statements the model listed. */
  proposed: number
  /** The claims stored from them. */
  kept: number
  at: string
}

/** Stores a reading with every object its model was sent, each once. */
export function insertExtractionRun(db: Db, run: ExtractionRun, sent: readonly ObjectRef[]): void {
  db.transaction(() => {
    db.run(
      `INSERT INTO extraction_run (derivation_id, account_id, source, unit_key, model, prompt_version, proposed, kept, at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      run.derivationId,
      run.accountId,
      run.source,
      run.unitKey,
      run.model,
      run.promptVersion,
      run.proposed,
      run.kept,
      run.at
    )
    for (const { accountId, source, objectId } of sent) {
      db.run(
        `INSERT INTO extraction_object (derivation_id, account_id, source, object_id) VALUES (?, ?, ?, ?)
         ON CONFLICT (derivation_id, account_id, source, object_id) DO NOTHING`,
        run.derivationId,
        accountId,
        source,
        objectId
      )
    }
  })
}

/** Whether a unit was read in the state a derivation names. */
export function hasExtractionRun(db: Db, derivationId: string): boolean {
  return db.get("SELECT 1 AS found FROM extraction_run WHERE derivation_id = ?", derivationId) !== undefined
}

/** The derivations of the readings of a unit that are stored: one, as a rule, and none before its first. */
export function unitRuns(db: Db, { accountId, source, unitKey }: UnitRef): string[] {
  return db
    .all<{ derivationId: string }>(
      `SELECT derivation_id AS derivationId FROM extraction_run WHERE account_id = ? AND source = ? AND unit_key = ?
       ORDER BY derivation_id`,
      accountId,
      source,
      unitKey
    )
    .map((reading) => reading.derivationId)
}

/** Deletes readings with the objects they were sent, and returns how many. */
export function deleteExtractionRuns(db: Db, derivationIds: readonly string[]): number {
  return db.run("DELETE FROM extraction_run WHERE derivation_id IN (SELECT value FROM json_each(?))", JSON.stringify(derivationIds)).changes
}

/** The objects any of the readings named was sent, each once, in the order of account, source and id. */
export function objectsSentTo(db: Db, derivationIds: readonly string[]): ObjectRef[] {
  return db.all<ObjectRef>(
    `SELECT DISTINCT account_id AS accountId, source, object_id AS objectId FROM extraction_object
     WHERE derivation_id IN (SELECT value FROM json_each(?)) ORDER BY account_id, source, object_id`,
    JSON.stringify(derivationIds)
  )
}

/** The readings that were sent an object, each once. */
export function runsSentObject(db: Db, { accountId, source, objectId }: ObjectRef): string[] {
  return db
    .all<{ derivationId: string }>(
      `SELECT derivation_id AS derivationId FROM extraction_object WHERE account_id = ? AND source = ? AND object_id = ?
       ORDER BY derivation_id`,
      accountId,
      source,
      objectId
    )
    .map((reading) => reading.derivationId)
}

/** Some of the readings that were sent an object of an account, at most `limit`: for a removal, a few at a time. */
export function runsSentAccount(db: Db, accountId: string, limit: number): string[] {
  // In no order: the first readings found end the statement, where an order would have it walk every object the account was sent.
  return db
    .all<{ derivationId: string }>(
      "SELECT DISTINCT derivation_id AS derivationId FROM extraction_object WHERE account_id = ? LIMIT ?",
      accountId,
      limit
    )
    .map((reading) => reading.derivationId)
}

/**
 * Units of the kinds named that hold a chunk and were never read, of an account the core runs or of the user's kept meetings, at
 * most `limit` after `after` in the order of account, source and key: what a start owes extraction. A direct message's are none.
 */
export function unitsOwedExtraction(db: Db, page: { kinds: readonly string[]; after: UnitRef | null; limit: number }): UnitRef[] {
  // A unit is found by its first chunk, which carries its kind and its visibility. The chunks come first in the join, in the
  // order of their unique index, so a page ends at its limit.
  return db.all<UnitRef>(
    `SELECT c.account_id AS accountId, c.source, c.unit_key AS unitKey
     FROM chunk c CROSS JOIN source_account s ON s.id = c.account_id
     WHERE (c.account_id, c.source, c.unit_key) > (?, ?, ?) AND c.ordinal = 0
       AND c.unit_kind IN (${page.kinds.map(() => "?").join(", ")}) AND c.visibility <> 'dm'
       AND (s.managed = 1 OR s.id = ?) AND s.status <> 'disconnected'
       AND NOT EXISTS (
         SELECT 1 FROM extraction_run r WHERE r.account_id = c.account_id AND r.source = c.source AND r.unit_key = c.unit_key
       )
     ORDER BY c.account_id, c.source, c.unit_key LIMIT ?`,
    page.after?.accountId ?? "",
    page.after?.source ?? "",
    page.after?.unitKey ?? "",
    ...page.kinds,
    MEETINGS_ACCOUNT,
    page.limit
  )
}

/** Deletes some of the notes that an extraction ran for a unit of an account, at most `limit`, and returns how many. */
export function deleteAccountExtractionRuns(db: Db, accountId: string, limit: number): number {
  return db.run(
    "DELETE FROM extraction_run WHERE rowid IN (SELECT rowid FROM extraction_run WHERE account_id = ? LIMIT ?)",
    accountId,
    limit
  ).changes
}
