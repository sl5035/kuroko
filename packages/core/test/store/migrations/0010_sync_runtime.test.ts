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
  TIME
} from "./support"

const NAME = "sync_runtime"
// The migration is found by its name and the tables are read from the database, so these tests hold wherever it is numbered.
const BEFORE = MIGRATIONS.findIndex((migration) => migration.name === NAME)
// The schema the helpers that fill a database were written for.
const FILLED_AT = MIGRATIONS.findIndex((migration) => migration.name === "erased_hashes") + 1
// A limit of the account the helpers store, under a budget its source names.
const LIMIT = { account_id: "acct-work", resource: "search", limited_until: TIME, updated_at: TIME }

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

function migrated(): Db {
  const db = filledDatabase()
  migrateTo(db, BEFORE + 1)
  return db
}

function streamColumns(db: Db): string[] {
  return db.all<{ name: string }>("SELECT name FROM pragma_table_info('sync_stream') ORDER BY cid").map((column) => column.name)
}

function limits(db: Db): unknown[] {
  return db.all("SELECT account_id, resource FROM sync_limit ORDER BY account_id, resource")
}

describe("the migration that keeps a source's limits and a stream's unavailable runs", () => {
  test("is among the migrations, once", () => {
    expect(MIGRATIONS.filter((migration) => migration.name === NAME)).toHaveLength(1)
  })

  test("takes a database of the schema before it one version on, and keeps every row of every other table", () => {
    const db = filledDatabase()
    const others = tableNames(db).filter((table) => table !== "sync_stream")
    const before = { version: schemaVersion(db), rows: rowsOf(db, others) }

    expect(migrateTo(db, BEFORE + 1)).toEqual({ from: BEFORE, to: BEFORE + 1 })

    expect(before.version).toBe(BEFORE)
    expect(schemaVersion(db)).toBe(BEFORE + 1)
    expect(rowsOf(db, others)).toEqual(before.rows)
  })

  test("a stream stored before it has no run counted, and is otherwise what it was", () => {
    const db = filledDatabase()
    const columns = streamColumns(db)
    // The columns are named: a statement that selects them all, once prepared, goes on answering without a column added later.
    const streams = (): unknown[] => db.all(`SELECT ${columns.join(", ")} FROM sync_stream ORDER BY rowid`)
    const before = streams()

    migrateTo(db, BEFORE + 1)

    expect(before).toHaveLength(1)
    expect(streams()).toEqual(before)
    expect(streamColumns(db)).toEqual([...columns, "unavailable_runs"])
    expect(db.all("SELECT stream, cursor_json, unavailable_runs FROM sync_stream")).toEqual([
      { stream: "channel:launch", cursor_json: '{"line":2}', unavailable_runs: 0 }
    ])
  })

  test("adds one table, sync_limit, and leaves a database whose tables are strict, that enforces its references and passes its integrity check", () => {
    const db = filledDatabase()
    const tables = tableNames(db)

    migrateTo(db, BEFORE + 1)

    expect(tableNames(db)).toEqual([...tables, "sync_limit"].sort())
    expect(strictTableNames(db)).toEqual([...tables, "sync_limit"].sort())
    expect(db.all("SELECT * FROM sync_limit")).toEqual([])
    expect(db.all("PRAGMA foreign_key_check")).toEqual([])
    expect(db.all("PRAGMA integrity_check")).toEqual([{ integrity_check: "ok" }])
  })

  test("sync_limit refuses a second row for a budget of an account, a row for an account that is not there, and a row without a time", () => {
    const db = migrated()
    insert(db, "sync_limit", LIMIT)
    // The budget nobody named is one more budget of the account, and takes a row of its own.
    insert(db, "sync_limit", { ...LIMIT, resource: "" })

    expect(() => insert(db, "sync_limit", { ...LIMIT, limited_until: "2026-10-10T10:00:00.000Z" })).toThrow(/UNIQUE constraint failed/)
    expect(() => insert(db, "sync_limit", { ...LIMIT, account_id: "acct-nobody" })).toThrow(/FOREIGN KEY constraint failed/)
    expect(() => insert(db, "sync_limit", { ...LIMIT, resource: "graphql", limited_until: null })).toThrow(/NOT NULL constraint failed/)
    expect(limits(db)).toEqual([
      { account_id: "acct-work", resource: "" },
      { account_id: "acct-work", resource: "search" }
    ])
  })

  test("what it keeps for an account goes when the account does", () => {
    const db = migrated()
    const side = {
      id: "acct-side",
      source: "fixture",
      label: "A made-up workspace",
      config_json: "{}",
      status: "connected",
      created_at: TIME
    }
    insert(db, "source_account", side)
    insert(db, "sync_limit", LIMIT)
    insert(db, "sync_limit", { ...LIMIT, account_id: "acct-side" })

    // The account the helpers filled has events in the log, which holds it: the one that goes is the one beside it.
    db.run("DELETE FROM source_account WHERE id = 'acct-side'")

    expect(limits(db)).toEqual([{ account_id: "acct-work", resource: "search" }])
  })
})
