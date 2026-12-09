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
  tableNames,
  takes
} from "./support"

const NAME = "account_state"
// The migration is found by its name and the tables are read from the database, so these tests hold wherever it is numbered.
const BEFORE = MIGRATIONS.findIndex((migration) => migration.name === NAME)
// The schema the helpers that fill a database were written for.
const FILLED_AT = MIGRATIONS.findIndex((migration) => migration.name === "erased_hashes") + 1
// The two tables the migration adds columns to.
const CHANGED = ["source_account", "sync_stream"]
// What an account stored before the migration holds in the columns it adds, in the order it adds them.
const ADDED_TO_AN_ACCOUNT = {
  managed: 0,
  configured: 0,
  streams_json: null,
  identity_ref: null,
  identity_name: null,
  checked_at: null,
  check_error: null,
  check_problem: null,
  check_expires_at: null,
  check_json: null
}

/**
 * A database as the build before this migration left it, holding the rows of the helpers: filled at the schema they were
 * written for, and taken on from there by whatever migrations stand between that schema and this one.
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

function columnsOf(db: Db, table: string): string[] {
  return db.all<{ name: string }>("SELECT name FROM pragma_table_info(?) ORDER BY cid", table).map((column) => column.name)
}

describe("the migration that keeps how an account stands", () => {
  test("is among the migrations, once", () => {
    expect(MIGRATIONS.filter((migration) => migration.name === NAME)).toHaveLength(1)
  })

  test("takes a database of the schema before it one version on, and keeps every row of every other table", () => {
    const db = filledDatabase()
    const others = tableNames(db).filter((table) => !CHANGED.includes(table))
    const before = { version: schemaVersion(db), rows: rowsOf(db, others) }

    expect(migrateTo(db, BEFORE + 1)).toEqual({ from: BEFORE, to: BEFORE + 1 })

    expect(before.version).toBe(BEFORE)
    expect(schemaVersion(db)).toBe(BEFORE + 1)
    expect(rowsOf(db, others)).toEqual(before.rows)
  })

  test("an account stored before it is not the core's to run and not set up, has no streams, no identity and no check, and is otherwise what it was", () => {
    const db = filledDatabase()
    const columns = columnsOf(db, "source_account")
    // The columns are named: a statement that selects them all, once prepared, goes on answering without a column added later.
    const accounts = (): unknown[] => db.all(`SELECT ${columns.join(", ")} FROM source_account ORDER BY rowid`)
    const before = accounts()

    migrateTo(db, BEFORE + 1)

    expect(before).toHaveLength(1)
    expect(accounts()).toEqual(before)
    expect(columnsOf(db, "source_account")).toEqual([...columns, ...Object.keys(ADDED_TO_AN_ACCOUNT)])
    expect(db.all(`SELECT ${Object.keys(ADDED_TO_AN_ACCOUNT).join(", ")} FROM source_account`)).toEqual([ADDED_TO_AN_ACCOUNT])
  })

  test("a stream stored before it is not being read again from its start, and is otherwise what it was", () => {
    const db = filledDatabase()
    const columns = columnsOf(db, "sync_stream")
    const streams = (): unknown[] => db.all(`SELECT ${columns.join(", ")} FROM sync_stream ORDER BY rowid`)
    const before = streams()

    migrateTo(db, BEFORE + 1)

    expect(before).toHaveLength(1)
    expect(streams()).toEqual(before)
    expect(columnsOf(db, "sync_stream")).toEqual([...columns, "reconcile"])
    expect(db.all("SELECT stream, cursor_json, reconcile FROM sync_stream")).toEqual([
      { stream: "channel:launch", cursor_json: '{"line":2}', reconcile: 0 }
    ])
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

  test("holds each new flag to 0 and 1, and the problem to the two a check can answer", () => {
    const db = filledDatabase()
    migrateTo(db, BEFORE + 1)
    const flags = [
      ["source_account", "managed"],
      ["source_account", "configured"],
      ["sync_stream", "reconcile"]
    ] as const
    const problems = ["auth_failed", "forbidden", null, "unavailable"]

    expect(flags.map(([table, column]) => [0, 1, 2].map((value) => takes(db, table, column, value)))).toEqual(
      flags.map(() => [true, true, false])
    )
    for (const [table, column] of flags) {
      expect(() => db.run(`UPDATE ${table} SET ${column} = NULL`)).toThrow(/NOT NULL constraint failed/)
    }
    expect(problems.map((problem) => takes(db, "source_account", "check_problem", problem))).toEqual([true, true, true, false])
  })
})
