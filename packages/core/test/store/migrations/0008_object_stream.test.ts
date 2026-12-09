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

const NAME = "object_stream"
// The migration is found by its name and the tables are read from the database, so these tests hold wherever it is numbered.
const BEFORE = MIGRATIONS.findIndex((migration) => migration.name === NAME)
// The schema the helpers that fill a database were written for.
const FILLED_AT = MIGRATIONS.findIndex((migration) => migration.name === "erased_hashes") + 1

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

function headColumns(db: Db): string[] {
  return db.all<{ name: string }>("SELECT name FROM pragma_table_info('object_head') ORDER BY cid").map((column) => column.name)
}

/** The steps the engine takes to answer a query. */
function planOf(db: Db, query: string): string[] {
  return db.all<{ detail: string }>(`EXPLAIN QUERY PLAN ${query}`).map((step) => step.detail)
}

describe("the migration that records the stream an object was read in", () => {
  test("is among the migrations, once", () => {
    expect(MIGRATIONS.filter((migration) => migration.name === NAME)).toHaveLength(1)
  })

  test("takes a database of the schema before it one version on, and keeps every row of every other table", () => {
    const db = filledDatabase()
    const others = tableNames(db).filter((table) => table !== "object_head")
    const before = { version: schemaVersion(db), rows: rowsOf(db, others) }

    expect(migrateTo(db, BEFORE + 1)).toEqual({ from: BEFORE, to: BEFORE + 1 })

    expect(before.version).toBe(BEFORE)
    expect(schemaVersion(db)).toBe(BEFORE + 1)
    expect(rowsOf(db, others)).toEqual(before.rows)
  })

  test("an object stored before it has no stream, and its head is otherwise what it was", () => {
    const db = filledDatabase()
    const columns = headColumns(db)
    // The columns are named: a statement that selects them all, once prepared, goes on answering without a column added later.
    const heads = (): unknown[] => db.all(`SELECT ${columns.join(", ")} FROM object_head ORDER BY rowid`)
    const before = heads()

    migrateTo(db, BEFORE + 1)

    expect(before).toHaveLength(1)
    expect(heads()).toEqual(before)
    expect(headColumns(db)).toEqual([...columns, "stream"])
    expect(db.all("SELECT object_id, stream FROM object_head")).toEqual([{ object_id: "m1", stream: null }])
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

  test("adds the index a stream's live objects are found by, also a page at a time in the order of source and id, with no sort", () => {
    const db = filledDatabase()
    migrateTo(db, BEFORE + 1)
    const ofOneStream = "FROM object_head WHERE account_id = 'acct-work' AND stream = 'channel:launch' AND op = 'upsert'"
    // One step: a search of the index by account and stream. A sort would be a second.
    const searched = [expect.stringMatching(/^SEARCH object_head USING INDEX object_head_stream \(account_id=\? AND stream=\?/)]

    const whole = planOf(db, `SELECT object_id ${ofOneStream}`)
    const page = planOf(
      db,
      `SELECT source, object_id ${ofOneStream} AND (source, object_id) > ('slack', 'm1') ORDER BY source, object_id LIMIT 500`
    )

    expect(whole).toEqual(searched)
    expect(page).toEqual(searched)
  })

  test("keeps an object that has no stream out of that index", () => {
    const db = filledDatabase()

    migrateTo(db, BEFORE + 1)

    expect(db.get("SELECT partial FROM pragma_index_list('object_head') WHERE name = 'object_head_stream'")).toEqual({ partial: 1 })
  })
})
