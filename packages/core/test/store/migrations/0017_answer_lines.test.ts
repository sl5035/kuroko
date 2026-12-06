import { describe, expect, test } from "vitest"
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
  tableNames
} from "./support"

const NAME = "answer_lines"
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

describe("the migration that keeps what each line's check came to beside an answer's text", () => {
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

  test("gives an answer two columns behind those it had, each a text a row may go without", () => {
    const db = filledDatabase()
    const before = answerColumns(db)

    migrateTo(db, BEFORE + 1)

    expect(answerColumns(db)).toEqual([
      ...before,
      { name: "lines_json", type: "TEXT", notnull: 0 },
      { name: "check_version", type: "TEXT", notnull: 0 }
    ])
  })

  test("leaves an answer stored before it with neither, and otherwise as it was", () => {
    const db = filledDatabase()
    const columns = answerColumns(db).map((column) => column.name)
    // The columns are named: a statement that selects them all, once prepared, goes on answering without a column added later.
    const answers = (): unknown[] => db.all(`SELECT ${columns.join(", ")} FROM answer ORDER BY rowid`)
    const before = answers()

    migrateTo(db, BEFORE + 1)

    expect(before).toHaveLength(1)
    expect(answers()).toEqual(before)
    expect(db.all("SELECT id, lines_json, check_version FROM answer")).toEqual([{ id: "answer-1", lines_json: null, check_version: null }])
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
