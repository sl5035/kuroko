import { describe, expect, test } from "vitest"
import type { Db, SqlValue } from "../../../src/store/database"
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
  TIME,
  TIMELINE_TABLES
} from "./support"

const NAME = "extraction_objects"
// The migration is found by its name and the tables are read from the database, so these tests hold wherever it is numbered.
const BEFORE = MIGRATIONS.findIndex((migration) => migration.name === NAME)
// The schemas the helpers that fill a database were written for: the first for most of them, the timeline's for its own.
const FILLED_AT = MIGRATIONS.findIndex((migration) => migration.name === "erased_hashes") + 1
const TIMELINE_AT = MIGRATIONS.findIndex((migration) => migration.name === "fact_timeline") + 1
// The tables those helpers put a row in, by name.
const FILLED = [...KNOWLEDGE_TABLES, ...MEETING_TABLES, ...MODEL_AND_ANSWER_TABLES, "answer_object", ...TIMELINE_TABLES].sort()
const TABLES = ["extraction_object", "object_key"]
const ACCOUNT = "acct-work"
// Each column as its name and type, then NOT NULL and its place in the key.
const COLUMNS = {
  extraction_object: [
    "derivation_id TEXT NOT NULL KEY 1",
    "account_id TEXT NOT NULL KEY 2",
    "source TEXT NOT NULL KEY 3",
    "object_id TEXT NOT NULL KEY 4"
  ],
  object_key: [
    "account_id TEXT NOT NULL KEY 1",
    "source TEXT NOT NULL KEY 2",
    "object_id TEXT NOT NULL KEY 3",
    "subject_id TEXT NOT NULL KEY 4",
    "predicate TEXT NOT NULL KEY 5"
  ]
}
// A made-up topic the helpers' message spoke of, which belongs to no account.
const TOPIC = { id: "entity-topic", type: "topic", account_id: null, source: null, object_id: null, label: "the rollout", created_at: TIME }
// What that message stated of the topic, as the model read it from the reading the helpers noted.
const SAID: Record<string, SqlValue> = {
  id: "claim-said",
  account_id: ACCOUNT,
  source: "slack",
  object_id: "m1",
  event_seq: 1,
  ordinal: 0,
  subject_id: TOPIC.id,
  predicate: "decision",
  op: "set",
  value_kind: "text",
  value_key: "the rollout starts on monday",
  value_text: "The rollout starts on Monday",
  value_category: null,
  effective_from: TIME,
  effective_basis: "stated",
  asserted_at: TIME,
  actor_identity_id: null,
  tier: 2,
  method: "llm",
  speech_act: "states",
  quote_start: 0,
  quote_end: 28,
  derivation_id: "derivation-2"
}
// The keys the claims stored before the migration spoke of: the tracker's owner of its issue, and the message's two keys.
const ISSUE_KEY = { account_id: ACCOUNT, source: "linear", object_id: "issue:ENG-101", subject_id: "entity-1", predicate: "owner" }
const KEYS_BEFORE = [
  ISSUE_KEY,
  { account_id: ACCOUNT, source: "slack", object_id: "m1", subject_id: "entity-1", predicate: "status" },
  { account_id: ACCOUNT, source: "slack", object_id: "m1", subject_id: TOPIC.id, predicate: "decision" }
]

/**
 * A database as the build before this migration left it, holding the rows of every helper and what a message said of a topic
 * and of the helpers' issue, twice of one key: each filled at the schema it was written for, then taken on to the one before.
 */
function filledDatabase(): Db {
  const db = databaseAt(FILLED_AT)
  fillKnowledge(db)
  fillMeeting(db)
  fillModelsAndAnswers(db)
  insert(db, "answer_object", { answer_id: "answer-1", account_id: ACCOUNT, source: "slack", object_id: "m1" })
  migrateTo(db, TIMELINE_AT)
  fillTimeline(db)
  insert(db, "entity", TOPIC)
  insert(db, "claim", SAID)
  insert(db, "claim", { ...SAID, id: "claim-said-again", ordinal: 1 })
  insert(db, "claim", {
    ...SAID,
    id: "claim-status",
    ordinal: 2,
    subject_id: "entity-1",
    predicate: "status",
    value_kind: "category",
    value_key: "started",
    value_text: "started",
    value_category: "started"
  })
  migrateTo(db, BEFORE)
  return db
}

function migrated(): Db {
  const db = filledDatabase()
  migrateTo(db, BEFORE + 1)
  return db
}

/** Every key the table holds, in the order of its key. */
function keys(db: Db): unknown[] {
  return db.all("SELECT * FROM object_key ORDER BY account_id, source, object_id, subject_id, predicate")
}

/** Every object a reading was sent, in the order of the table's key. */
function sent(db: Db): unknown[] {
  return db.all("SELECT * FROM extraction_object ORDER BY derivation_id, account_id, source, object_id")
}

function columnsOf(db: Db, table: string): string[] {
  return db
    .all<{ name: string; type: string; notnull: number; pk: number }>(
      'SELECT name, type, "notnull", pk FROM pragma_table_info(?) ORDER BY cid',
      table
    )
    .map(({ name, type, notnull, pk }) => `${name} ${type}${notnull === 1 ? " NOT NULL" : ""}${pk === 0 ? "" : ` KEY ${pk}`}`)
}

/** Each index the engine was not left to make for itself, as its name, its table and its columns. */
function indexShapes(db: Db): string[] {
  return db
    .all<{ shape: string }>(
      `SELECT s.name || ': ' || s.tbl_name || '(' || (
         SELECT group_concat(x.name, ', ' ORDER BY x.seqno) FROM pragma_index_xinfo(s.name) x WHERE x.key = 1
       ) || ')' AS shape
       FROM sqlite_schema s WHERE s.type = 'index' AND s.name NOT LIKE 'sqlite_%' ORDER BY s.name`
    )
    .map((row) => row.shape)
}

function triggerNames(db: Db): string[] {
  return db.all<{ name: string }>("SELECT name FROM sqlite_schema WHERE type = 'trigger' ORDER BY name").map((row) => row.name)
}

describe("the migration that keeps every key an object's claims spoke of and every object a reading of a unit was sent", () => {
  test("is among the migrations once, and erases nothing: its tables hold ids and the names of predicates", () => {
    expect(MIGRATIONS.filter((migration) => migration.name === NAME).map((migration) => migration.erases ?? false)).toEqual([false])
  })

  test("takes a database of the schema before it one version on, and keeps every row of every table it had", () => {
    const db = filledDatabase()
    const tables = tableNames(db)
    const before = { version: schemaVersion(db), rows: rowsOf(db, tables) }

    expect(migrateTo(db, BEFORE + 1)).toEqual({ from: BEFORE, to: BEFORE + 1 })

    expect(before.version).toBe(BEFORE)
    expect(
      Object.entries(before.rows)
        .filter(([, rows]) => rows.length > 0)
        .map(([table]) => table)
    ).toEqual(FILLED)
    expect(before.rows.claim).toHaveLength(4)
    expect(schemaVersion(db)).toBe(BEFORE + 1)
    expect(rowsOf(db, tables)).toEqual(before.rows)
  })

  test("adds the two tables, strict and keeping no row ids, and no other", () => {
    const db = filledDatabase()
    const before = { tables: tableNames(db), strict: strictTableNames(db) }

    migrateTo(db, BEFORE + 1)

    expect(tableNames(db)).toEqual([...before.tables, ...TABLES].sort())
    expect(strictTableNames(db)).toEqual([...before.strict, ...TABLES].sort())
    expect(db.all("SELECT name, wr FROM pragma_table_list WHERE schema = 'main' AND name IN (?, ?) ORDER BY name", ...TABLES)).toEqual([
      { name: "extraction_object", wr: 1 },
      { name: "object_key", wr: 1 }
    ])
  })

  test("gives each table these columns, each with its type, whether it may be empty and its place in the key", () => {
    const db = migrated()

    expect(Object.fromEntries(TABLES.map((table) => [table, columnsOf(db, table)]))).toEqual(COLUMNS)
  })

  test("indexes the keys by their subject and the objects sent by their account, source and id, and keeps the keys by a trigger", () => {
    const db = filledDatabase()
    const before = { indexes: indexShapes(db), triggers: triggerNames(db) }

    migrateTo(db, BEFORE + 1)

    expect(indexShapes(db).filter((shape) => !before.indexes.includes(shape))).toEqual([
      "extraction_object_object: extraction_object(account_id, source, object_id)",
      "object_key_subject: object_key(subject_id)"
    ])
    expect(triggerNames(db).filter((name) => !before.triggers.includes(name))).toEqual(["object_key_after_claim"])
  })

  test("names each key the claims stored before it spoke of once under each object that spoke of it, and no object sent", () => {
    const db = migrated()

    expect(keys(db)).toEqual(KEYS_BEFORE)
    expect(sent(db)).toEqual([])
  })

  test("names the key of a claim stored after it once, and nothing more for a second claim of that key from that object", () => {
    const db = migrated()
    const later = { ...SAID, object_id: "m2", event_seq: 2 }

    insert(db, "claim", { ...later, id: "claim-later" })
    const once = keys(db)
    insert(db, "claim", { ...later, id: "claim-later-again", ordinal: 1 })
    insert(db, "claim", { ...SAID, id: "claim-said-once-more", ordinal: 3 })

    expect(once).toEqual([
      ...KEYS_BEFORE,
      { account_id: ACCOUNT, source: "slack", object_id: "m2", subject_id: TOPIC.id, predicate: "decision" }
    ])
    expect(keys(db)).toEqual(once)
  })

  test("keeps a key when its claims go, and loses it with its subject", () => {
    const db = migrated()

    db.run("DELETE FROM claim WHERE subject_id = ?", TOPIC.id)
    const claimsGone = keys(db)
    db.run("DELETE FROM entity WHERE id = ?", TOPIC.id)

    expect(db.get("PRAGMA foreign_keys")).toEqual({ foreign_keys: 1 })
    expect(claimsGone).toEqual(KEYS_BEFORE)
    expect(keys(db)).toEqual(KEYS_BEFORE.filter((key) => key.subject_id !== TOPIC.id))
    expect(() => insert(db, "object_key", { ...ISSUE_KEY, subject_id: "entity-nothing" })).toThrow(/^FOREIGN KEY constraint failed$/)
    expect(db.all("PRAGMA foreign_key_check")).toEqual([])
    expect(db.all("PRAGMA integrity_check")).toEqual([{ integrity_check: "ok" }])
  })

  test("keeps each object a reading was sent once, and loses them with the reading, leaving another reading's", () => {
    const db = migrated()
    insert(db, "extraction_run", {
      derivation_id: "derivation-3",
      account_id: ACCOUNT,
      source: "slack",
      unit_key: "thread:m2",
      model: "made-up-model",
      prompt_version: "made-up-prompt-1",
      proposed: 0,
      kept: 0,
      at: TIME
    })
    const m1 = { derivation_id: "derivation-2", account_id: ACCOUNT, source: "slack", object_id: "m1" }
    const issue = { derivation_id: "derivation-2", account_id: ACCOUNT, source: "linear", object_id: "issue:ENG-101" }
    for (const row of [m1, issue, { ...m1, derivation_id: "derivation-3" }]) insert(db, "extraction_object", row)

    expect(() => insert(db, "extraction_object", m1)).toThrow(/UNIQUE constraint failed/)
    const both = sent(db)
    db.run("DELETE FROM extraction_run WHERE derivation_id = 'derivation-2'")

    expect(both).toEqual([issue, m1, { ...m1, derivation_id: "derivation-3" }])
    expect(sent(db)).toEqual([{ ...m1, derivation_id: "derivation-3" }])
    expect(() => insert(db, "extraction_object", { ...m1, derivation_id: "derivation-none" })).toThrow(/^FOREIGN KEY constraint failed$/)
    expect(db.all("PRAGMA foreign_key_check")).toEqual([])
    expect(db.all("PRAGMA integrity_check")).toEqual([{ integrity_check: "ok" }])
  })
})
