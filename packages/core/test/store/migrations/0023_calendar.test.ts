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

const NAME = "calendar"
// The migration is found by its name and the tables are read from the database, so these tests hold wherever it is numbered.
const BEFORE = MIGRATIONS.findIndex((migration) => migration.name === NAME)
// The schema the helpers that fill a database were written for.
const FILLED_AT = MIGRATIONS.findIndex((migration) => migration.name === "erased_hashes") + 1
const TABLES = ["calendar_event", "calendar_read"]
// Each column as its name and type, then NOT NULL and its place in the key, where it has one.
const COLUMNS = {
  calendar_event: [
    "account_id TEXT NOT NULL KEY 1",
    "event_id TEXT NOT NULL KEY 2",
    "starts_at TEXT NOT NULL",
    "ends_at TEXT NOT NULL",
    "title TEXT NOT NULL",
    "description TEXT NOT NULL",
    "organizer_json TEXT",
    "attendees_json TEXT NOT NULL",
    "conference_url TEXT",
    "link TEXT",
    "updated_at TEXT",
    "fetched_at TEXT NOT NULL"
  ],
  calendar_read: ["account_id TEXT NOT NULL KEY 1", "last_ok_at TEXT", "last_error TEXT", "limited_until TEXT", "updated_at TEXT NOT NULL"]
}
// A made-up event of the account the helpers store, as a read found it, and how that read ended.
const EVENT = {
  account_id: "acct-work",
  event_id: "made-up-review",
  starts_at: "2026-10-10T10:00:00.000Z",
  ends_at: "2026-10-10T10:30:00.000Z",
  title: "Made-up ledger review",
  description: "",
  organizer_json: null,
  attendees_json: "[]",
  conference_url: null,
  link: null,
  updated_at: null,
  fetched_at: TIME
}
const READ = { account_id: "acct-work", last_ok_at: TIME, last_error: null, limited_until: null, updated_at: TIME }

/**
 * A database as the build before this migration left it, holding the rows of the helpers (an account with what was read through
 * it among them): filled at the schema they were written for, and taken on from there by the migrations in between.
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

describe("the migration that keeps a calendar's events and how each account's calendar was last read, apart from the log", () => {
  test("is among the migrations, once", () => {
    expect(MIGRATIONS.filter((migration) => migration.name === NAME)).toHaveLength(1)
  })

  test("takes a database of the schema before it one version on, and keeps every row of every table it had", () => {
    const db = filledDatabase()
    const tables = tableNames(db)
    const before = { version: schemaVersion(db), rows: rowsOf(db, tables) }

    expect(migrateTo(db, BEFORE + 1)).toEqual({ from: BEFORE, to: BEFORE + 1 })

    expect(before.version).toBe(BEFORE)
    expect(before.rows.source_account).toHaveLength(1)
    expect(before.rows.source_event).toHaveLength(1)
    expect(schemaVersion(db)).toBe(BEFORE + 1)
    expect(rowsOf(db, tables)).toEqual(before.rows)
  })

  test("adds the two tables of a calendar, empty and strict, and no other", () => {
    const db = filledDatabase()
    const before = { tables: tableNames(db), strict: strictTableNames(db) }

    migrateTo(db, BEFORE + 1)

    expect(tableNames(db)).toEqual([...before.tables, ...TABLES].sort())
    expect(strictTableNames(db)).toEqual([...before.strict, ...TABLES].sort())
    expect(rowsOf(db, TABLES)).toEqual({ calendar_event: [], calendar_read: [] })
  })

  test("gives each table these columns, each with its type, whether it may be empty and its place in the key", () => {
    const db = migrated()

    expect(Object.fromEntries(TABLES.map((table) => [table, columnsOf(db, table)]))).toEqual(COLUMNS)
  })

  test("indexes the events by their start and by their end", () => {
    const db = filledDatabase()
    const before = indexShapes(db)

    migrateTo(db, BEFORE + 1)

    expect(indexShapes(db).filter((shape) => !before.includes(shape))).toEqual([
      "calendar_event_by_end: calendar_event(ends_at)",
      "calendar_event_by_start: calendar_event(starts_at)"
    ])
  })

  test("keeps one row an event of an account and one read state an account, and takes the same event of another account", () => {
    const db = migrated()
    insert(db, "source_account", {
      id: "acct-side",
      source: "google",
      label: "A made-up calendar",
      config_json: "{}",
      status: "connected",
      created_at: TIME
    })
    insert(db, "calendar_event", EVENT)
    insert(db, "calendar_read", READ)
    insert(db, "calendar_event", { ...EVENT, account_id: "acct-side" })

    expect(() => insert(db, "calendar_event", { ...EVENT, title: "Made-up ledger review, moved" })).toThrow(/UNIQUE constraint failed/)
    expect(() => insert(db, "calendar_read", { ...READ, last_error: "unavailable" })).toThrow(/UNIQUE constraint failed/)
    expect(db.all("SELECT account_id, event_id, title FROM calendar_event ORDER BY account_id")).toEqual([
      { account_id: "acct-side", event_id: "made-up-review", title: "Made-up ledger review" },
      { account_id: "acct-work", event_id: "made-up-review", title: "Made-up ledger review" }
    ])
    expect(db.all("SELECT account_id, last_error FROM calendar_read")).toEqual([{ account_id: "acct-work", last_error: null }])
  })

  test("the rows go with their account, and none is taken for an account that is not there", () => {
    const db = migrated()
    insert(db, "source_account", {
      id: "acct-side",
      source: "google",
      label: "A made-up calendar",
      config_json: "{}",
      status: "connected",
      created_at: TIME
    })
    for (const accountId of ["acct-work", "acct-side"]) {
      insert(db, "calendar_event", { ...EVENT, account_id: accountId })
      insert(db, "calendar_read", { ...READ, account_id: accountId })
    }

    // The account the helpers filled has events in the log, which holds it: the one that goes is the one beside it.
    db.run("DELETE FROM source_account WHERE id = 'acct-side'")

    expect(db.all("SELECT account_id FROM calendar_event")).toEqual([{ account_id: "acct-work" }])
    expect(db.all("SELECT account_id FROM calendar_read")).toEqual([{ account_id: "acct-work" }])
    expect(() => insert(db, "calendar_event", { ...EVENT, account_id: "acct-nobody" })).toThrow(/FOREIGN KEY constraint failed/)
    expect(() => insert(db, "calendar_read", { ...READ, account_id: "acct-nobody" })).toThrow(/FOREIGN KEY constraint failed/)
    expect(db.all("PRAGMA foreign_key_check")).toEqual([])
    expect(db.all("PRAGMA integrity_check")).toEqual([{ integrity_check: "ok" }])
  })
})
