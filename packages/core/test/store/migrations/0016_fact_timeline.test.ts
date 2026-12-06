import { describe, expect, test } from "vitest"
import type { Db } from "../../../src/store/database"
import { schemaVersion } from "../../../src/store/migrate"
import { MIGRATIONS } from "../../../src/store/migrations"
import {
  databaseAt,
  fillKnowledge,
  fillMeeting,
  fillModelsAndAnswers,
  fillTimeline,
  insert,
  KNOWLEDGE_TABLES,
  MEETING_TABLES,
  migrateTo,
  MODEL_AND_ANSWER_TABLES,
  rowsOf,
  strictTableNames,
  tableNames,
  TIMELINE_TABLES
} from "./support"

function versionOf(name: string): number {
  return MIGRATIONS.findIndex((migration) => migration.name === name) + 1
}

// Where this migration stands is found by its name: a schema change that is merged first takes the place before it.
const VERSION = versionOf("fact_timeline")
const BEFORE = VERSION - 1
// The schema the rows below are written for. A migration placed between that one and this runs over them.
const FILLED_AT = versionOf("erased_hashes")
const FILLED = [...KNOWLEDGE_TABLES, ...MEETING_TABLES, ...MODEL_AND_ANSWER_TABLES, "answer_object"]
const INDEXES = [
  "alias_claim",
  "alias_norm",
  "claim_derivation",
  "claim_key",
  "claim_object",
  "extraction_run_unit",
  "fact_claim_claim",
  "fact_episode",
  "fact_key",
  "fact_one_current",
  "fact_one_version",
  "fact_retracted",
  "fact_value",
  "identity_email",
  "identity_principal"
]
const TRIGGERS = [
  "alias_tri_after_delete",
  "alias_tri_after_insert",
  "alias_tri_after_update",
  "fact_closed_by_later",
  "fact_no_overlap",
  "fact_update_only_retracts"
]

/** A database as the build before this migration left it, with a row in every table that build's first schemas had. */
function filledDatabase(): Db {
  const db = databaseAt(FILLED_AT)
  fillKnowledge(db)
  fillMeeting(db)
  fillModelsAndAnswers(db)
  insert(db, "answer_object", { answer_id: "answer-1", account_id: "acct-work", source: "slack", object_id: "m1" })
  migrateTo(db, BEFORE)
  return db
}

function named(db: Db, type: "index" | "trigger"): string[] {
  return db
    .all<{ name: string }>("SELECT name FROM sqlite_schema WHERE type = ? AND name NOT LIKE 'sqlite_%' ORDER BY name", type)
    .map((row) => row.name)
}

describe("the migration that brings the timeline's tables", () => {
  test("is one of this build's migrations, after the schema its test's rows are written for", () => {
    expect(MIGRATIONS[VERSION - 1]).toMatchObject({ version: VERSION, name: "fact_timeline" })
    expect(FILLED_AT).toBeGreaterThan(0)
    expect(VERSION).toBeGreaterThan(FILLED_AT)
  })

  test("takes a database at the version before, with rows in its tables, to its own version, and keeps every row", () => {
    const db = filledDatabase()
    const tables = tableNames(db)
    const before = { version: schemaVersion(db), rows: rowsOf(db, tables) }

    expect(migrateTo(db, VERSION)).toEqual({ from: BEFORE, to: VERSION })

    expect(before.version).toBe(BEFORE)
    expect(FILLED.filter((table) => (before.rows[table] ?? []).length === 0)).toEqual([])
    expect(schemaVersion(db)).toBe(VERSION)
    expect(rowsOf(db, tables)).toEqual(before.rows)
  })

  test("adds the nine tables of the timeline, every one of them strict, and no other", () => {
    const db = filledDatabase()
    const before = { tables: tableNames(db), strict: strictTableNames(db) }

    migrateTo(db, VERSION)

    expect(tableNames(db)).toEqual([...before.tables, ...TIMELINE_TABLES].sort())
    expect(strictTableNames(db)).toEqual([...before.strict, ...TIMELINE_TABLES].sort())
  })

  test("adds their fifteen indexes and six triggers, by these names", () => {
    const db = filledDatabase()
    const before = { indexes: named(db, "index"), triggers: named(db, "trigger") }

    migrateTo(db, VERSION)

    expect(named(db, "index").filter((name) => !before.indexes.includes(name))).toEqual(INDEXES)
    expect(named(db, "trigger").filter((name) => !before.triggers.includes(name))).toEqual(TRIGGERS)
  })

  test("adds the index of name parts, set to take a deleted name out of its own rows at once", () => {
    const db = filledDatabase()

    migrateTo(db, VERSION)

    expect(db.get("SELECT v FROM alias_tri_config WHERE k = 'secure-delete'")).toEqual({ v: 1 })
    expect(db.get("SELECT count(*) AS found FROM alias_tri WHERE alias_tri MATCH '\"any\"'")).toEqual({ found: 0 })
  })

  test("leaves a database that takes a row in each new table, enforces its references and passes its integrity check", () => {
    const db = filledDatabase()
    migrateTo(db, VERSION)

    fillTimeline(db)

    expect(Object.entries(rowsOf(db, TIMELINE_TABLES)).map(([table, rows]) => [table, rows.length])).toEqual(
      TIMELINE_TABLES.map((table) => [table, 1])
    )
    expect(db.get("PRAGMA foreign_keys")).toEqual({ foreign_keys: 1 })
    expect(db.all("PRAGMA foreign_key_check")).toEqual([])
    expect(db.all("PRAGMA integrity_check")).toEqual([{ integrity_check: "ok" }])
    expect(() => insert(db, "fact_claim", { fact_id: 1, claim_id: "claim-none", role: "basis" })).toThrow(/FOREIGN KEY constraint failed/)
  })
})
