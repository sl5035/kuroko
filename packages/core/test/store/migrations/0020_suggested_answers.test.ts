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

const NAME = "suggested_answers"
// The migration is found by its name: its number is whatever the order of merging gives it.
const BEFORE = MIGRATIONS.findIndex((migration) => migration.name === NAME)
// The schemas the helpers that fill a database were written for: each fills its tables at its own.
const FILLED_AT = MIGRATIONS.findIndex((migration) => migration.name === "erased_hashes") + 1
const TIMELINE_AT = MIGRATIONS.findIndex((migration) => migration.name === "fact_timeline") + 1
const FILLED_TABLES = [
  ...KNOWLEDGE_TABLES,
  ...MEETING_TABLES,
  ...MODEL_AND_ANSWER_TABLES,
  "answer_object",
  ...TIMELINE_TABLES,
  "question_candidate"
]
// The table it makes again and the one it gives columns: their rows are read with the columns they had before it.
const CHANGED = ["answer", "question_candidate"]
// A line of the meeting that is over taken for a question, as its row holds it once the classifier has judged it an ask.
const CANDIDATE = {
  id: "candidate-1",
  meeting_id: "meeting-1",
  first_seq: 2,
  last_seq: 2,
  turn_end_ms: 9_000,
  words: 6,
  shape: "wh",
  mark: 1,
  names: 0,
  joined: 0,
  prompt_version: "made-up-prompt-1",
  verdict: "ask",
  kind: "date",
  outcome: "judged",
  classify_ms: 1_180,
  created_at: TIME
}
const ASKED_IN_THE_MEETING = {
  meeting_id: "meeting-1",
  question: "When does the rollout start?",
  prompt_version: "made-up-prompt-2",
  timings_json: '{"retrievalMs":35,"firstTextMs":480,"firstLineMs":515,"firstConfirmedMs":900,"totalMs":1900}',
  check_version: "made-up-check-1"
}
// Between them they set every column: a copy that lost one would compare the same over a column null in every row.
const ANSWERS = [
  {
    ...ASKED_IN_THE_MEETING,
    id: "answer-typed",
    asked_at: "2026-10-10T09:10:00.000Z",
    trigger: "typed",
    state: "cited",
    reason: null,
    text: "On Monday [E1].",
    lines_json: '[{"n":1,"kind":"headline","state":"confirmed","reason":"supported"}]',
    trail_json: '[{"round":1,"tool":"search","say":"rollout start date","found":2}]',
    follow_up_at: "2026-10-10T09:10:02.000Z",
    follow_up_version: "made-up-follow-up-1"
  },
  {
    ...ASKED_IN_THE_MEETING,
    id: "answer-manual",
    asked_at: "2026-10-10T09:11:00.000Z",
    trigger: "manual",
    state: "not_recorded",
    reason: "model_said_so",
    text: null,
    lines_json: '[{"n":1,"kind":"headline","state":"withdrawn","reason":"contradicted"}]'
  },
  {
    ...ASKED_IN_THE_MEETING,
    id: "answer-auto",
    asked_at: "2026-10-10T09:12:00.000Z",
    trigger: "auto",
    state: "failed",
    reason: "timeout",
    text: null,
    lines_json: '[{"n":1,"kind":"headline","state":"not_confirmed","reason":"unchecked"}]'
  }
]
const CHIP_CODES = [
  "budget",
  "capped",
  "paused",
  "topic",
  "off",
  "taken",
  "not_ready",
  "not_confirmed",
  "gap",
  "speaking",
  "ended",
  "opened",
  "dismissed",
  "expired",
  "replaced",
  "erased"
]

/**
 * A database as the build before this migration left it, with rows in every table the helpers fill, each written at the
 * schema its helper was written for: an answer asked outside any meeting with its citation, its verdict and its object, a
 * candidate taken in the meeting that is over, and three answers asked in that meeting.
 */
function earlierDatabase(): Db {
  const db = databaseAt(FILLED_AT)
  fillKnowledge(db)
  fillMeeting(db)
  fillModelsAndAnswers(db)
  insert(db, "answer_object", { answer_id: "answer-1", account_id: "acct-work", source: "slack", object_id: "m1" })
  migrateTo(db, TIMELINE_AT)
  fillTimeline(db)
  migrateTo(db, BEFORE)
  insert(db, "question_candidate", CANDIDATE)
  for (const answer of ANSWERS) insert(db, "answer", answer)
  return db
}

function migrated(): Db {
  const db = earlierDatabase()
  migrateTo(db, BEFORE + 1)
  return db
}

/** The columns of a table, in their order: the name, the type, whether a row may go without, and the place in the key. */
function columnsOf(db: Db, table: string): { name: string; type: string; notnull: number; pk: number }[] {
  return db.all('SELECT name, type, "notnull", pk FROM pragma_table_info(?) ORDER BY cid', table)
}

/** Every row of a table, in the order stored, with these columns alone. */
function rowsWith(db: Db, table: string, columns: readonly string[]): Record<string, SqlValue>[] {
  return db.all(`SELECT ${columns.join(", ")} FROM ${table} ORDER BY rowid`)
}

/** The indexes of the table of answers, the one its key keeps among them, and what made each. */
function answerIndexes(db: Db): unknown[] {
  return db.all("SELECT name, sql FROM sqlite_schema WHERE type = 'index' AND tbl_name = 'answer' ORDER BY name")
}

describe("the migration that lets an answer be prepared before anyone asked and kept hidden until it is shown", () => {
  test("is among the migrations once, after the migrations that brought the lines' checks and the candidates", () => {
    expect(MIGRATIONS.filter((migration) => migration.name === NAME)).toHaveLength(1)
    expect(BEFORE).toBeGreaterThan(MIGRATIONS.findIndex((migration) => migration.name === "answer_lines"))
    expect(BEFORE).toBeGreaterThan(MIGRATIONS.findIndex((migration) => migration.name === "question_candidates"))
  })

  test("takes a database of the schema before it one version on, and keeps every row of every other table and each answer with every column it had", () => {
    const db = earlierDatabase()
    const others = tableNames(db).filter((table) => !CHANGED.includes(table))
    // Read by name: both tables gain columns, and a statement that selects them all, once prepared, goes on answering without them.
    const answerColumns = columnsOf(db, "answer").map((column) => column.name)
    const candidateColumns = columnsOf(db, "question_candidate").map((column) => column.name)
    const before = {
      version: schemaVersion(db),
      tables: tableNames(db),
      rows: rowsOf(db, others),
      answers: rowsWith(db, "answer", answerColumns),
      candidates: rowsWith(db, "question_candidate", candidateColumns)
    }

    expect(migrateTo(db, BEFORE + 1)).toEqual({ from: BEFORE, to: BEFORE + 1 })

    expect(before.version).toBe(BEFORE)
    expect(FILLED_TABLES.filter((table) => !CHANGED.includes(table) && (before.rows[table] ?? []).length === 0)).toEqual([])
    expect([before.answers.length, before.candidates.length]).toEqual([4, 1])
    expect(answerColumns.filter((column) => before.answers.every((answer) => answer[column] === null))).toEqual([])
    expect(schemaVersion(db)).toBe(BEFORE + 1)
    expect(tableNames(db)).toEqual(before.tables)
    expect(rowsOf(db, others)).toEqual(before.rows)
    expect(rowsWith(db, "answer", answerColumns)).toEqual(before.answers)
    expect(rowsWith(db, "question_candidate", candidateColumns)).toEqual(before.candidates)
  })

  test("gives an answer the columns it had, in their order, and shown_at behind them, a text a row may go without; the table is strict and keeps its two indexes", () => {
    const db = earlierDatabase()
    const before = { columns: columnsOf(db, "answer"), strict: strictTableNames(db), indexes: answerIndexes(db) }

    migrateTo(db, BEFORE + 1)

    expect(columnsOf(db, "answer")).toEqual([...before.columns, { name: "shown_at", type: "TEXT", notnull: 0, pk: 0 }])
    expect(before.strict).toContain("answer")
    expect(strictTableNames(db)).toEqual(before.strict)
    expect(before.indexes).toEqual([
      { name: "answer_asked_at", sql: "CREATE INDEX answer_asked_at ON answer(asked_at)" },
      { name: "answer_meeting", sql: "CREATE INDEX answer_meeting ON answer(meeting_id)" },
      { name: "sqlite_autoindex_answer_1", sql: null }
    ])
    expect(answerIndexes(db)).toEqual(before.indexes)
  })

  test("sets shown_at of each answer it keeps to the time the answer was asked", () => {
    const db = migrated()

    expect(db.all("SELECT id, shown_at FROM answer ORDER BY asked_at")).toEqual([
      { id: "answer-1", shown_at: TIME },
      { id: "answer-typed", shown_at: "2026-10-10T09:10:00.000Z" },
      { id: "answer-manual", shown_at: "2026-10-10T09:11:00.000Z" },
      { id: "answer-auto", shown_at: "2026-10-10T09:12:00.000Z" }
    ])
  })

  test("takes the kinds typed, manual, auto and suggested and no other, and refuses an answer of each kind but suggested with no time it was shown", () => {
    const db = migrated()
    const kinds = ["typed", "manual", "auto", "suggested"]

    expect(kinds.map((kind) => takes(db, "answer", "trigger", kind))).toEqual([true, true, true, true])
    expect(takes(db, "answer", "trigger", "unasked")).toBe(false)
    // Each kind in turn, every answer of it, is tried without a time it was shown.
    expect(kinds.map((kind) => [takes(db, "answer", "trigger", kind), takes(db, "answer", "shown_at", null)])).toEqual([
      [true, false],
      [true, false],
      [true, false],
      [true, true]
    ])
    // A suggested answer takes a time it was shown, and none again; while it has none it can become no other kind.
    expect([takes(db, "answer", "shown_at", TIME), takes(db, "answer", "shown_at", null)]).toEqual([true, true])
    expect(takes(db, "answer", "trigger", "typed")).toBe(false)
  })

  test("keeps the tables that refer to an answer referring to it: deleting a kept answer takes its citation, its verdict and its object", () => {
    const db = migrated()
    const children = ["answer_citation", "answer_feedback", "answer_object"]
    const before = rowsOf(db, children)

    db.run("DELETE FROM answer WHERE id = ?", "answer-1")

    expect(children.map((table) => before[table]?.length)).toEqual([1, 1, 1])
    expect(rowsOf(db, children)).toEqual({ answer_citation: [], answer_feedback: [], answer_object: [] })
    expect(db.all("SELECT purpose_ref FROM read_audit")).toEqual([{ purpose_ref: "answer-1" }])
    expect(db.get("PRAGMA foreign_keys")).toEqual({ foreign_keys: 1 })
    expect(db.all("PRAGMA foreign_key_check")).toEqual([])
    expect(db.all("PRAGMA integrity_check")).toEqual([{ integrity_check: "ok" }])
  })

  test("gives a candidate's row three columns behind those it had: its prepared answer, which goes null with the answer, its chip's code, and when the chip appeared", () => {
    const db = earlierDatabase()
    const before = columnsOf(db, "question_candidate")

    migrateTo(db, BEFORE + 1)

    expect(columnsOf(db, "question_candidate")).toEqual([
      ...before,
      { name: "answer_id", type: "TEXT", notnull: 0, pk: 0 },
      { name: "chip", type: "TEXT", notnull: 0, pk: 0 },
      { name: "chip_ms", type: "INTEGER", notnull: 0, pk: 0 }
    ])
    expect(db.all("SELECT id, answer_id, chip, chip_ms FROM question_candidate")).toEqual([
      { id: "candidate-1", answer_id: null, chip: null, chip_ms: null }
    ])
    expect(() => db.run("UPDATE question_candidate SET answer_id = ?", "no-answer")).toThrow(/FOREIGN KEY constraint failed/)
    db.run("UPDATE question_candidate SET answer_id = ?", "answer-typed")
    db.run("DELETE FROM answer WHERE id = ?", "answer-typed")
    expect(db.all("SELECT id, answer_id FROM question_candidate")).toEqual([{ id: "candidate-1", answer_id: null }])
  })

  test.each([
    ["chip", [...CHIP_CODES, null], "shown"],
    ["chip_ms", [0, 1, 3_600_000, null], -1]
  ])("question_candidate.%s takes each of the values it has a meaning for, and no other", (column, values, other) => {
    const db = migrated()

    expect(values.map((value) => takes(db, "question_candidate", column, value))).toEqual(values.map(() => true))
    expect(takes(db, "question_candidate", column, other)).toBe(false)
  })
})
