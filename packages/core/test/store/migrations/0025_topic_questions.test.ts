import fs from "node:fs"
import path from "node:path"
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
  takes,
  TIME,
  TIMELINE_TABLES
} from "./support"

const NAME = "topic_questions"
// The migration is found by its name and the tables are read from the database, so these tests hold wherever it is numbered.
const BEFORE = MIGRATIONS.findIndex((migration) => migration.name === NAME)
// The schemas the helpers that fill a database were written for: the first for most of them, the timeline's for its own.
const FILLED_AT = MIGRATIONS.findIndex((migration) => migration.name === "erased_hashes") + 1
const TIMELINE_AT = MIGRATIONS.findIndex((migration) => migration.name === "fact_timeline") + 1
// The tables those helpers put a row in, by name, and the keys the claims spoke of, which the schema before this one keeps.
const FILLED = [
  ...KNOWLEDGE_TABLES,
  ...MEETING_TABLES,
  ...MODEL_AND_ANSWER_TABLES,
  "answer_object",
  ...TIMELINE_TABLES,
  "object_key"
].sort()
const TABLE = "decision_question"
// The streams of the sample workspace, whose words the migration's name must not hold: the name is logged as it is applied.
const SAMPLE = path.resolve(import.meta.dirname, "../../../../../fixtures/workspaces/small")
const ACCOUNT = "acct-work"
// A made-up topic as a statement founds one: its row holds no word.
const TOPIC = { id: "entity-topic", type: "topic", account_id: null, source: null, object_id: null, label: "", created_at: TIME }
// What the helpers' message stated of the topic, as the model read it from the reading the helpers noted.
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
  value_key: "sentence:made-up-digest",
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
// The question that statement was read with, which names its topic.
const QUESTION = {
  claim_id: "claim-said",
  question: "When does the rollout start?",
  question_norm: "when does the rollout start",
  names: 1
}

/**
 * A database as the build before this migration left it, holding the rows of every helper, a topic written by hand and what a
 * message said of it: each filled at the schema it was written for, the topic and its claim at the one before.
 */
function filledDatabase(): Db {
  const db = databaseAt(FILLED_AT)
  fillKnowledge(db)
  fillMeeting(db)
  fillModelsAndAnswers(db)
  insert(db, "answer_object", { answer_id: "answer-1", account_id: ACCOUNT, source: "slack", object_id: "m1" })
  migrateTo(db, TIMELINE_AT)
  fillTimeline(db)
  migrateTo(db, BEFORE)
  insert(db, "entity", TOPIC)
  insert(db, "claim", SAID)
  return db
}

function migrated(): Db {
  const db = filledDatabase()
  migrateTo(db, BEFORE + 1)
  return db
}

/** Every question the table holds, in the order of its key. */
function questions(db: Db): unknown[] {
  return db.all("SELECT * FROM decision_question ORDER BY claim_id")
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

describe("the migration that keeps the question each decision claim was read with", () => {
  test("is among the migrations once, and erases nothing: it adds a table and deletes no row", () => {
    expect(MIGRATIONS.filter((migration) => migration.name === NAME).map((migration) => migration.erases ?? false)).toEqual([false])
  })

  test("is named in words the sample workspace never writes, since its name is logged as it is applied", () => {
    const written = fs
      .readdirSync(SAMPLE)
      .filter((file) => file.endsWith(".jsonl"))
      .map((file) => fs.readFileSync(path.join(SAMPLE, file), "utf8").toLowerCase())

    expect(written).not.toHaveLength(0)
    expect(NAME.split("_").filter((word) => written.some((text) => text.includes(word)))).toEqual([])
  })

  test("takes a database of the schema before it one version on, keeps every row of every table it had, and holds no question", () => {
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
    expect([before.rows.entity, before.rows.claim, before.rows.alias].map((rows) => rows?.length)).toEqual([2, 2, 1])
    expect(schemaVersion(db)).toBe(BEFORE + 1)
    expect(rowsOf(db, tables)).toEqual(before.rows)
    expect(questions(db)).toEqual([])
  })

  test("adds the one table, strict and keeping no row ids, and no other", () => {
    const db = filledDatabase()
    const before = { tables: tableNames(db), strict: strictTableNames(db) }

    migrateTo(db, BEFORE + 1)

    expect(tableNames(db)).toEqual([...before.tables, TABLE].sort())
    expect(strictTableNames(db)).toEqual([...before.strict, TABLE].sort())
    expect(db.all("SELECT name, wr FROM pragma_table_list WHERE schema = 'main' AND name = ?", TABLE)).toEqual([{ name: TABLE, wr: 1 }])
  })

  test("gives the table these columns, each with its type, whether it may be empty and its place in the key", () => {
    const db = migrated()

    expect(columnsOf(db, TABLE)).toEqual([
      "claim_id TEXT NOT NULL KEY 1",
      "question TEXT NOT NULL",
      "question_norm TEXT NOT NULL",
      "names INTEGER NOT NULL"
    ])
  })

  test("indexes by their folded name the questions that name a topic, and only those", () => {
    const db = filledDatabase()
    const before = indexShapes(db)

    migrateTo(db, BEFORE + 1)

    expect(indexShapes(db).filter((shape) => !before.includes(shape))).toEqual(["decision_question_name: decision_question(question_norm)"])
    expect(db.all("SELECT name FROM pragma_index_list(?) WHERE partial = 1", TABLE)).toEqual([{ name: "decision_question_name" }])
  })

  test("finds the questions that name a topic by a folded name through that index, reading no other question", () => {
    const db = migrated()

    const plan = db.all<{ detail: string }>(
      "EXPLAIN QUERY PLAN SELECT claim_id FROM decision_question WHERE question_norm = ? AND names = 1",
      QUESTION.question_norm
    )

    expect(plan.map((step) => step.detail)).toEqual([
      "SEARCH decision_question USING COVERING INDEX decision_question_name (question_norm=?)"
    ])
  })

  test("refuses a question of no claim, and loses a question with its claim and with its claim's topic", () => {
    const db = migrated()
    const other = { ...SAID, id: "claim-said-again", ordinal: 1 }
    const notNaming = { ...QUESTION, claim_id: other.id, names: 0 }
    insert(db, "claim", other)
    insert(db, TABLE, QUESTION)
    insert(db, TABLE, notNaming)

    expect(() => insert(db, TABLE, { ...QUESTION, claim_id: "claim-nothing" })).toThrow(/^FOREIGN KEY constraint failed$/)
    const both = questions(db)
    db.run("DELETE FROM claim WHERE id = ?", QUESTION.claim_id)
    const one = questions(db)
    db.run("DELETE FROM entity WHERE id = ?", TOPIC.id)

    expect(db.get("PRAGMA foreign_keys")).toEqual({ foreign_keys: 1 })
    expect(both).toEqual([QUESTION, notNaming])
    expect(one).toEqual([notNaming])
    expect(questions(db)).toEqual([])
    expect(db.all("PRAGMA foreign_key_check")).toEqual([])
    expect(db.all("PRAGMA integrity_check")).toEqual([{ integrity_check: "ok" }])
  })

  test("holds whether a question names its claim's topic as 0 or 1, and refuses any other number", () => {
    const db = migrated()
    insert(db, TABLE, QUESTION)

    expect([0, 1, 2].map((names) => takes(db, TABLE, "names", names))).toEqual([true, true, false])
  })
})
