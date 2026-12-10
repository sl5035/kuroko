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

const NAME = "backup_state"
// The migration is found by its name and the tables are read from the database, so these tests hold wherever it is numbered.
const BEFORE = MIGRATIONS.findIndex((migration) => migration.name === NAME)
// The schemas the helpers that fill a database were written for: the first for most of them, the timeline's for its own.
const FILLED_AT = MIGRATIONS.findIndex((migration) => migration.name === "erased_hashes") + 1
const TIMELINE_AT = MIGRATIONS.findIndex((migration) => migration.name === "fact_timeline") + 1
// The tables those helpers put a row in, by name.
const FILLED = [...KNOWLEDGE_TABLES, ...MEETING_TABLES, ...MODEL_AND_ANSWER_TABLES, "answer_object", ...TIMELINE_TABLES].sort()
const LATER = "2026-10-10T10:00:00.000Z"

/**
 * A database as the build before this migration left it, holding the rows of every helper: each filled at the schema it was
 * written for, and taken on from there by the migrations in between.
 */
function filledDatabase(): Db {
  const db = databaseAt(FILLED_AT)
  fillKnowledge(db)
  fillMeeting(db)
  fillModelsAndAnswers(db)
  insert(db, "answer_object", { answer_id: "answer-1", account_id: "acct-work", source: "slack", object_id: "m1" })
  migrateTo(db, TIMELINE_AT)
  fillTimeline(db)
  migrateTo(db, BEFORE)
  return db
}

function migrated(): Db {
  const db = filledDatabase()
  migrateTo(db, BEFORE + 1)
  return db
}

/** What the record holds, every column of it. */
function record(db: Db): unknown[] {
  return db.all("SELECT * FROM backup_state")
}

describe("the migration that keeps the record of erasures the backups owe a fresh copy for", () => {
  test("is among the migrations once, and erases, as the first that does: an erasure is marked in the table it makes", () => {
    expect(MIGRATIONS.filter((migration) => migration.name === NAME)).toEqual([expect.objectContaining({ erases: true })])
    expect(MIGRATIONS.slice(0, BEFORE).filter((migration) => migration.erases === true)).toEqual([])
  })

  test("adds the record's table, strict and empty, and keeps every row of every other table", () => {
    const db = filledDatabase()
    const tables = tableNames(db)
    const strict = strictTableNames(db)
    const before = { version: schemaVersion(db), rows: rowsOf(db, tables) }

    expect(migrateTo(db, BEFORE + 1)).toEqual({ from: BEFORE, to: BEFORE + 1 })

    expect(before.version).toBe(BEFORE)
    expect(tableNames(db)).toEqual([...tables, "backup_state"].sort())
    expect(strictTableNames(db)).toEqual([...strict, "backup_state"].sort())
    expect(record(db)).toEqual([])
    expect(
      Object.entries(before.rows)
        .filter(([, rows]) => rows.length > 0)
        .map(([table]) => table)
    ).toEqual(FILLED)
    expect(rowsOf(db, tables)).toEqual(before.rows)
    expect(db.all("PRAGMA foreign_key_check")).toEqual([])
    expect(db.all("PRAGMA integrity_check")).toEqual([{ integrity_check: "ok" }])
  })

  test("gives the record its columns, each with its type, whether it may be empty and its default", () => {
    const db = migrated()

    expect(db.all("SELECT name, type, \"notnull\", dflt_value AS dflt, pk FROM pragma_table_info('backup_state') ORDER BY cid")).toEqual([
      { name: "id", type: "INTEGER", notnull: 0, dflt: null, pk: 1 },
      { name: "started_at", type: "TEXT", notnull: 1, dflt: null, pk: 0 },
      { name: "erasures", type: "INTEGER", notnull: 1, dflt: "0", pk: 0 },
      { name: "rewritten_through", type: "INTEGER", notnull: 1, dflt: "0", pk: 0 },
      { name: "erased_at", type: "TEXT", notnull: 0, dflt: null, pk: 0 },
      { name: "owed_since", type: "TEXT", notnull: 0, dflt: null, pk: 0 }
    ])
  })

  test("takes a record with nothing erased, then one owed and rewritten in part, then one settled", () => {
    const db = migrated()

    insert(db, "backup_state", { id: 1, started_at: TIME })
    const fresh = record(db)
    db.run("UPDATE backup_state SET erasures = 2, rewritten_through = 1, erased_at = ?, owed_since = ?", LATER, TIME)
    const owed = record(db)
    db.run("UPDATE backup_state SET rewritten_through = 2, owed_since = NULL")

    expect(fresh).toEqual([{ id: 1, started_at: TIME, erasures: 0, rewritten_through: 0, erased_at: null, owed_since: null }])
    expect(owed).toEqual([{ id: 1, started_at: TIME, erasures: 2, rewritten_through: 1, erased_at: LATER, owed_since: TIME }])
    expect(record(db)).toEqual([{ id: 1, started_at: TIME, erasures: 2, rewritten_through: 2, erased_at: LATER, owed_since: null }])
  })

  test("refuses counts below zero, a rewrite past the erasures, times the counts do not bear out, a debt left unsaid and a second row", () => {
    const db = migrated()
    const owed = { erased_at: TIME, owed_since: TIME }
    const inserting = (row: Record<string, SqlValue>) => () => insert(db, "backup_state", { id: 1, started_at: TIME, ...row })

    expect(inserting({ erasures: -1, ...owed })).toThrow("CHECK constraint failed: erasures >= 0")
    expect(inserting({ erasures: 1, rewritten_through: -1, ...owed })).toThrow("CHECK constraint failed: rewritten_through >= 0")
    expect(inserting({ erasures: 1, rewritten_through: 2, ...owed })).toThrow("CHECK constraint failed: rewritten_through <= erasures")
    expect(inserting({ erasures: 0, erased_at: TIME })).toThrow("CHECK constraint failed: (erasures = 0) = (erased_at IS NULL)")
    expect(inserting({ erasures: 0, owed_since: TIME })).toThrow("CHECK constraint failed: owed_since IS NULL OR erased_at IS NOT NULL")
    expect(inserting({ erasures: 2, rewritten_through: 1, erased_at: TIME })).toThrow(
      "CHECK constraint failed: owed_since IS NOT NULL OR rewritten_through = erasures"
    )
    expect(inserting({ id: 2 })).toThrow("CHECK constraint failed: id = 1")
    expect(record(db)).toEqual([])
  })
})
