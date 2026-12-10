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
// Each column as its name and type, then NOT NULL, its default and its place in the key, where it has one.
const COLUMNS: Record<string, string[]> = {
  alias: [
    "rowid INTEGER KEY 1",
    "target_kind TEXT NOT NULL",
    "target_id TEXT NOT NULL",
    "alias TEXT NOT NULL",
    "alias_norm TEXT NOT NULL",
    "kind TEXT NOT NULL",
    "origin TEXT NOT NULL",
    "claim_id TEXT"
  ],
  claim: [
    "id TEXT NOT NULL KEY 1",
    "account_id TEXT NOT NULL",
    "source TEXT NOT NULL",
    "object_id TEXT NOT NULL",
    "event_seq INTEGER NOT NULL",
    "ordinal INTEGER NOT NULL",
    "subject_id TEXT NOT NULL",
    "predicate TEXT NOT NULL",
    "op TEXT NOT NULL",
    "value_kind TEXT NOT NULL",
    "value_key TEXT NOT NULL",
    "value_text TEXT NOT NULL",
    "value_category TEXT",
    "effective_from TEXT NOT NULL",
    "effective_basis TEXT NOT NULL",
    "asserted_at TEXT NOT NULL",
    "actor_identity_id TEXT",
    "tier INTEGER NOT NULL",
    "method TEXT NOT NULL",
    "speech_act TEXT",
    "quote_start INTEGER",
    "quote_end INTEGER",
    "derivation_id TEXT NOT NULL"
  ],
  entity: [
    "id TEXT NOT NULL KEY 1",
    "type TEXT NOT NULL",
    "account_id TEXT",
    "source TEXT",
    "object_id TEXT",
    "label TEXT NOT NULL",
    "created_at TEXT NOT NULL"
  ],
  extraction_run: [
    "derivation_id TEXT NOT NULL KEY 1",
    "account_id TEXT NOT NULL",
    "source TEXT NOT NULL",
    "unit_key TEXT NOT NULL",
    "model TEXT NOT NULL",
    "prompt_version TEXT NOT NULL",
    "proposed INTEGER NOT NULL",
    "kept INTEGER NOT NULL",
    "at TEXT NOT NULL"
  ],
  fact: [
    "id INTEGER KEY 1",
    "episode_id TEXT NOT NULL",
    "subject_id TEXT NOT NULL",
    "predicate TEXT NOT NULL",
    "single INTEGER NOT NULL",
    "value_kind TEXT NOT NULL",
    "value_key TEXT NOT NULL",
    "value_text TEXT NOT NULL",
    "value_category TEXT",
    "valid_from TEXT NOT NULL",
    "valid_to TEXT",
    "closed_by TEXT",
    "status TEXT NOT NULL",
    "tier INTEGER NOT NULL",
    "recorded_at TEXT NOT NULL",
    "retracted_at TEXT",
    "retract_reason TEXT"
  ],
  fact_claim: ["fact_id INTEGER NOT NULL KEY 1", "claim_id TEXT NOT NULL KEY 2", "role TEXT NOT NULL KEY 3"],
  identity: [
    "id TEXT NOT NULL KEY 1",
    "account_id TEXT NOT NULL",
    "source TEXT NOT NULL",
    "external_id TEXT NOT NULL",
    "handle TEXT",
    "display_name TEXT",
    "email_norm TEXT",
    "kind TEXT NOT NULL",
    "principal_id TEXT NOT NULL",
    "link_method TEXT NOT NULL",
    "pinned INTEGER NOT NULL DEFAULT 0",
    "first_seen_at TEXT NOT NULL",
    "last_seen_at TEXT NOT NULL"
  ],
  identity_decision: [
    "seq INTEGER KEY 1",
    "at TEXT NOT NULL",
    "identity_id TEXT NOT NULL",
    "from_principal TEXT NOT NULL",
    "to_principal TEXT NOT NULL",
    "action TEXT NOT NULL"
  ],
  principal: ["id TEXT NOT NULL KEY 1", "display_name TEXT", "is_self INTEGER NOT NULL DEFAULT 0", "created_at TEXT NOT NULL"]
}
// Each index as its table and columns, then whether it holds one row per value and, where it covers only some rows, which.
const INDEX_SHAPES = [
  "alias_claim: alias(claim_id) WHERE claim_id IS NOT NULL",
  "alias_norm: alias(alias_norm)",
  "claim_derivation: claim(derivation_id)",
  "claim_key: claim(subject_id, predicate)",
  "claim_object: claim(account_id, source, object_id)",
  "extraction_run_unit: extraction_run(account_id, source, unit_key)",
  "fact_claim_claim: fact_claim(claim_id)",
  "fact_episode: fact(episode_id)",
  "fact_key: fact(subject_id, predicate, valid_from DESC)",
  "fact_one_current: fact(subject_id, predicate) UNIQUE WHERE single = 1 AND status = 'asserted' AND valid_to IS NULL AND retracted_at IS NULL",
  "fact_one_version: fact(episode_id) UNIQUE WHERE retracted_at IS NULL",
  "fact_retracted: fact(retracted_at) WHERE retracted_at IS NOT NULL",
  "fact_value: fact(value_key, predicate) WHERE retracted_at IS NULL AND valid_to IS NULL",
  "identity_email: identity(email_norm) WHERE email_norm IS NOT NULL",
  "identity_principal: identity(principal_id)"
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

function columnsOf(db: Db, table: string): string[] {
  return db
    .all<{ name: string; type: string; notnull: number; dflt_value: string | null; pk: number }>(
      'SELECT name, type, "notnull", dflt_value, pk FROM pragma_table_info(?) ORDER BY cid',
      table
    )
    .map(({ name, type, notnull, dflt_value: preset, pk }) => {
      const rules = [notnull === 1 ? " NOT NULL" : "", preset === null ? "" : ` DEFAULT ${preset}`, pk === 0 ? "" : ` KEY ${pk}`]
      return `${name} ${type}${rules.join("")}`
    })
}

// No pragma gives the condition of a partial index: it is read from the statement the schema keeps for the index.
function indexShapes(db: Db): string[] {
  return db
    .all<{ shape: string }>(
      `SELECT s.name || ': ' || s.tbl_name || '(' || (
         SELECT group_concat(x.name || iif(x."desc" = 1, ' DESC', ''), ', ' ORDER BY x.seqno)
         FROM pragma_index_xinfo(s.name) x WHERE x.key = 1
       ) || ')' || iif(l."unique" = 1, ' UNIQUE', '')
         || iif(l.partial = 1, ' ' || substr(s.sql, instr(s.sql, 'WHERE ')), '') AS shape
       FROM sqlite_schema s JOIN pragma_index_list(s.tbl_name) l ON l.name = s.name
       WHERE s.type = 'index' AND s.name NOT LIKE 'sqlite_%' ORDER BY s.name`
    )
    .map((row) => row.shape)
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
    expect(() => insert(db, "fact_claim", { fact_id: 1, claim_id: "claim-none", role: "basis" })).toThrow(/^FOREIGN KEY constraint failed$/)
  })

  test("gives each table these columns, each with its type, whether it may be empty, its default and its place in the key", () => {
    const db = filledDatabase()

    migrateTo(db, VERSION)

    expect(Object.fromEntries(TIMELINE_TABLES.map((table) => [table, columnsOf(db, table)]))).toEqual(COLUMNS)
  })

  test("gives each index these columns, and keeps no row ids for the evidence links", () => {
    const db = filledDatabase()
    const before = indexShapes(db)

    migrateTo(db, VERSION)

    expect(indexShapes(db).filter((shape) => !before.includes(shape))).toEqual(INDEX_SHAPES)
    expect(db.get("SELECT wr FROM pragma_table_list WHERE schema = 'main' AND name = 'fact_claim'")).toEqual({ wr: 1 })
  })
})
