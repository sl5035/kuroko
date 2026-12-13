import fs from "node:fs"
import path from "node:path"
import { describe, expect, test } from "vitest"
import type { Db } from "../../../src/store/database"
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

const NAME = "written_times"
// The migration is found by its name and the tables are read from the database, so these tests hold wherever it is numbered.
const BEFORE = MIGRATIONS.findIndex((migration) => migration.name === NAME)
// The schemas the helpers that fill a database were written for: the first for most of them, the timeline's for its own.
const FILLED_AT = MIGRATIONS.findIndex((migration) => migration.name === "erased_hashes") + 1
const TIMELINE_AT = MIGRATIONS.findIndex((migration) => migration.name === "fact_timeline") + 1
// The tables those helpers put a row in, by name, and the keys the claims spoke of, which the schemas before this one keep.
const FILLED = [
  ...KNOWLEDGE_TABLES,
  ...MEETING_TABLES,
  ...MODEL_AND_ANSWER_TABLES,
  "answer_object",
  ...TIMELINE_TABLES,
  "object_key"
].sort()
const TABLES = ["document_line", "document_line_seen"]
// The streams of the sample workspace, whose words the migration's name must not hold: the name is logged as it is applied.
const SAMPLE = path.resolve(import.meta.dirname, "../../../../../fixtures/workspaces/small")
const ACCOUNT = "acct-work"
// Each column as its name and type, then NOT NULL and its place in the key.
const COLUMNS = {
  document_line: [
    "account_id TEXT NOT NULL KEY 1",
    "source TEXT NOT NULL KEY 2",
    "object_id TEXT NOT NULL KEY 3",
    "line_hash TEXT NOT NULL KEY 4",
    "first_at TEXT NOT NULL",
    "last_seq INTEGER NOT NULL"
  ],
  document_line_seen: [
    "account_id TEXT NOT NULL KEY 1",
    "source TEXT NOT NULL KEY 2",
    "object_id TEXT NOT NULL KEY 3",
    "through_seq INTEGER NOT NULL",
    "latest_seq INTEGER NOT NULL",
    "latest_at TEXT NOT NULL"
  ]
}
// A line of the helpers' account's made-up document, by a made-up hash of its words, and how far its versions were read.
const LINE = { account_id: ACCOUNT, source: "gdrive", object_id: "doc-1", line_hash: "made-up-line-hash", first_at: TIME, last_seq: 1 }
const SEEN = { account_id: ACCOUNT, source: "gdrive", object_id: "doc-1", through_seq: 1, latest_seq: 1, latest_at: TIME }

/** A database as the build before this migration left it, holding every helper's rows, each filled at the schema it was written for. */
function filledDatabase(): Db {
  const db = databaseAt(FILLED_AT)
  fillKnowledge(db)
  fillMeeting(db)
  fillModelsAndAnswers(db)
  insert(db, "answer_object", { answer_id: "answer-1", account_id: ACCOUNT, source: "slack", object_id: "m1" })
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

function columnsOf(db: Db, table: string): string[] {
  return db
    .all<{ name: string; type: string; notnull: number; pk: number }>(
      'SELECT name, type, "notnull", pk FROM pragma_table_info(?) ORDER BY cid',
      table
    )
    .map(({ name, type, notnull, pk }) => `${name} ${type}${notnull === 1 ? " NOT NULL" : ""}${pk === 0 ? "" : ` KEY ${pk}`}`)
}

function held(db: Db): { lines: unknown[]; seen: unknown[] } {
  return { lines: db.all("SELECT * FROM document_line"), seen: db.all("SELECT * FROM document_line_seen") }
}

describe("the migration that keeps since when each line of a document has stood in it", () => {
  test("is among the migrations once, and erases nothing: it adds two tables and deletes no row", () => {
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

  test("takes a database of the schema before it one version on, keeps every row of every table it had, and notes no line", () => {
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
    expect(schemaVersion(db)).toBe(BEFORE + 1)
    expect(rowsOf(db, tables)).toEqual(before.rows)
    expect(held(db)).toEqual({ lines: [], seen: [] })
  })

  test("adds the two tables, strict and with row ids, by which a removal takes their rows a few at a time, and no other", () => {
    const db = filledDatabase()
    const before = { tables: tableNames(db), strict: strictTableNames(db) }

    migrateTo(db, BEFORE + 1)

    expect(tableNames(db)).toEqual([...before.tables, ...TABLES].sort())
    expect(strictTableNames(db)).toEqual([...before.strict, ...TABLES].sort())
    expect(db.all("SELECT name, wr FROM pragma_table_list WHERE schema = 'main' AND name IN (?, ?) ORDER BY name", ...TABLES)).toEqual([
      { name: "document_line", wr: 0 },
      { name: "document_line_seen", wr: 0 }
    ])
  })

  test("gives each table these columns, each with its type, whether it may be empty and its place in the key", () => {
    const db = migrated()

    expect(Object.fromEntries(TABLES.map((table) => [table, columnsOf(db, table)]))).toEqual(COLUMNS)
  })

  test("refuses a row of no account, and has every row of an account go with the account", () => {
    const db = migrated()
    insert(db, "document_line", LINE)
    insert(db, "document_line_seen", SEEN)

    expect(() => insert(db, "document_line", { ...LINE, account_id: "acct-nobody" })).toThrow(/^FOREIGN KEY constraint failed$/)
    expect(() => insert(db, "document_line_seen", { ...SEEN, account_id: "acct-nobody" })).toThrow(/^FOREIGN KEY constraint failed$/)
    expect(TABLES.map((table) => db.all('SELECT "table", "from", "to", on_delete FROM pragma_foreign_key_list(?)', table))).toEqual([
      [{ table: "source_account", from: "account_id", to: "id", on_delete: "CASCADE" }],
      [{ table: "source_account", from: "account_id", to: "id", on_delete: "CASCADE" }]
    ])
    expect(held(db)).toEqual({ lines: [LINE], seen: [SEEN] })
  })

  test("refuses a second row for a line of a document, and a second for a document", () => {
    const db = migrated()
    insert(db, "document_line", LINE)
    insert(db, "document_line_seen", SEEN)

    expect(() => insert(db, "document_line", { ...LINE, first_at: "2026-10-11T09:00:00.000Z" })).toThrow(/UNIQUE constraint failed/)
    expect(() => insert(db, "document_line_seen", { ...SEEN, through_seq: 2 })).toThrow(/UNIQUE constraint failed/)
  })
})
