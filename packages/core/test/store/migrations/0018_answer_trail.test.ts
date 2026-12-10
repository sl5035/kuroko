import { describe, expect, test } from "vitest"
import { readAnswer } from "../../../src/store/answers"
import type { Db } from "../../../src/store/database"
import { schemaVersion } from "../../../src/store/migrate"
import { MIGRATIONS } from "../../../src/store/migrations"
import {
  databaseAt,
  fillKnowledge,
  fillMeeting,
  fillModelsAndAnswers,
  insert,
  migrateTo,
  rowsOf,
  strictTableNames,
  tableNames,
  TIME
} from "./support"

const NAME = "answer_trail"
// The migration is found by its name and the tables are read from the database, so these tests hold wherever it is numbered.
const BEFORE = MIGRATIONS.findIndex((migration) => migration.name === NAME)
// The schema the helpers that fill a database were written for.
const FILLED_AT = MIGRATIONS.findIndex((migration) => migration.name === "erased_hashes") + 1

/**
 * A database as the build before this migration left it, holding the rows of the helpers, one answer among them: filled at
 * the schema they were written for, and taken on from there by whatever migrations stand between that schema and this one.
 */
function filledDatabase(): Db {
  const db = databaseAt(FILLED_AT)
  fillKnowledge(db)
  fillMeeting(db)
  fillModelsAndAnswers(db)
  insert(db, "answer_object", { answer_id: "answer-1", account_id: "acct-work", source: "slack", object_id: "m1" })
  migrateTo(db, BEFORE)
  return db
}

/** The columns of the table of answers, in their order: the name, the type, and whether a row may go without. */
function answerColumns(db: Db): { name: string; type: string; notnull: number }[] {
  return db.all("SELECT name, type, \"notnull\" FROM pragma_table_info('answer') ORDER BY cid")
}

describe("the migration that keeps the steps of an answer's deeper search, and when such a search started", () => {
  test("is among the migrations, once", () => {
    expect(MIGRATIONS.filter((migration) => migration.name === NAME)).toHaveLength(1)
  })

  test("takes a database of the schema before it one version on, and keeps every row of every other table", () => {
    const db = filledDatabase()
    const others = tableNames(db).filter((table) => table !== "answer")
    const before = { version: schemaVersion(db), rows: rowsOf(db, others) }

    expect(migrateTo(db, BEFORE + 1)).toEqual({ from: BEFORE, to: BEFORE + 1 })

    expect(before.version).toBe(BEFORE)
    expect(schemaVersion(db)).toBe(BEFORE + 1)
    expect(rowsOf(db, others)).toEqual(before.rows)
  })

  test("gives an answer three columns behind those it had, each a text a row may go without", () => {
    const db = filledDatabase()
    const before = answerColumns(db)

    migrateTo(db, BEFORE + 1)

    expect(answerColumns(db)).toEqual([
      ...before,
      { name: "trail_json", type: "TEXT", notnull: 0 },
      { name: "follow_up_at", type: "TEXT", notnull: 0 },
      { name: "follow_up_version", type: "TEXT", notnull: 0 }
    ])
  })

  test("leaves an answer stored before it with none of the three, and otherwise as it was", () => {
    const db = filledDatabase()
    const columns = answerColumns(db).map((column) => column.name)
    // The columns are named: a statement that selects them all, once prepared, goes on answering without a column added later.
    const answers = (): unknown[] => db.all(`SELECT ${columns.join(", ")} FROM answer ORDER BY rowid`)
    const before = answers()

    migrateTo(db, BEFORE + 1)

    expect(before).toHaveLength(1)
    expect(answers()).toEqual(before)
    expect(db.all("SELECT id, trail_json, follow_up_at, follow_up_version FROM answer")).toEqual([
      { id: "answer-1", trail_json: null, follow_up_at: null, follow_up_version: null }
    ])
  })

  test("leaves an answer stored before it to be read back with no trail by the store as it is now", () => {
    const db = filledDatabase()
    // The timings of the helpers' answer are a stand-in no reader takes: this answer's are as the store writes them.
    const timings = { retrievalMs: 35, firstTextMs: 480, firstLineMs: 515, firstConfirmedMs: null, totalMs: 650 }
    insert(db, "answer", {
      id: "answer-2",
      meeting_id: null,
      asked_at: TIME,
      trigger: "typed",
      question: "Who runs the rollout?",
      state: "not_recorded",
      reason: "nothing_found",
      prompt_version: "made-up-prompt-1",
      timings_json: JSON.stringify(timings)
    })

    migrateTo(db, MIGRATIONS.length)

    expect(readAnswer(db, "answer-2")).toMatchObject({ state: "not_recorded", reason: "nothing_found", trail: null, timings })
  })

  test("adds no table, and leaves a database whose tables are strict, that enforces its references and passes its integrity check", () => {
    const db = filledDatabase()
    const tables = tableNames(db)

    migrateTo(db, BEFORE + 1)

    expect(tableNames(db)).toEqual(tables)
    expect(strictTableNames(db)).toEqual(tables)
    expect(db.all("PRAGMA foreign_key_check")).toEqual([])
    expect(db.all("PRAGMA integrity_check")).toEqual([{ integrity_check: "ok" }])
  })
})
