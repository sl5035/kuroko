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
  takes,
  TIME
} from "./support"

const NAME = "sweeps"
// The migration is found by its name and the tables are read from the database, so these tests hold wherever it is numbered.
const BEFORE = MIGRATIONS.findIndex((migration) => migration.name === NAME)
// The schema the helpers that fill a database were written for.
const FILLED_AT = MIGRATIONS.findIndex((migration) => migration.name === "erased_hashes") + 1
// A sweep of the stream the helpers store, idle until it is due, and an id its listing named.
const SWEEP = { account_id: "acct-work", stream: "channel:launch", phase: "idle", due_at: TIME, updated_at: TIME }
const ITEM = { account_id: "acct-work", stream: "channel:launch", object_id: "m1", found: "listed" }

/**
 * A database as the build before this migration left it, holding the rows of the helpers (an account, a stream, an event and
 * a failure among them): filled at the schema they were written for, and taken on from there by the migrations in between.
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
  return db.all<{ name: string }>("SELECT name FROM pragma_table_info(?) ORDER BY cid", table).map((column) => column.name)
}

describe("the migration that keeps how a stream's sweep stands, the ids it gathered, and a stream's block", () => {
  test("is among the migrations, once", () => {
    expect(MIGRATIONS.filter((migration) => migration.name === NAME)).toHaveLength(1)
  })

  test("adds the two tables of a sweep and the column of a stream's block, and leaves every row that was there", () => {
    const db = filledDatabase()
    const tables = tableNames(db)
    const strict = strictTableNames(db)
    const others = tables.filter((table) => table !== "sync_stream")
    const columns = columnsOf(db, "sync_stream")
    // The columns are named: a statement that selects them all, once prepared, goes on answering without a column added later.
    const streams = (): unknown[] => db.all(`SELECT ${columns.join(", ")} FROM sync_stream ORDER BY rowid`)
    const before = { version: schemaVersion(db), rows: rowsOf(db, others), streams: streams() }

    expect(migrateTo(db, BEFORE + 1)).toEqual({ from: BEFORE, to: BEFORE + 1 })

    expect(before.version).toBe(BEFORE)
    expect(tableNames(db)).toEqual([...tables, "sweep", "sweep_item"].sort())
    expect(strictTableNames(db)).toEqual([...strict, "sweep", "sweep_item"].sort())
    expect(columnsOf(db, "sweep")).toEqual([
      "account_id",
      "stream",
      "phase",
      "due_at",
      "started_seq",
      "cursor_json",
      "position",
      "judged",
      "missing",
      "held_at",
      "failed_at",
      "failed_error",
      "updated_at"
    ])
    expect(columnsOf(db, "sweep_item")).toEqual(["account_id", "stream", "object_id", "found"])
    // A removal deletes an account's rows by their row ids.
    expect(db.all("SELECT name, wr FROM pragma_table_list WHERE name IN ('sweep', 'sweep_item') ORDER BY name")).toEqual([
      { name: "sweep", wr: 0 },
      { name: "sweep_item", wr: 0 }
    ])
    expect(columnsOf(db, "sync_stream")).toEqual([...columns, "blocked_by"])
    expect(db.all("SELECT stream, blocked_by FROM sync_stream")).toEqual([{ stream: "channel:launch", blocked_by: null }])
    expect(before.streams).toHaveLength(1)
    expect(streams()).toEqual(before.streams)
    expect(rowsOf(db, others)).toEqual(before.rows)
    expect(db.all("PRAGMA foreign_key_check")).toEqual([])
    expect(db.all("PRAGMA integrity_check")).toEqual([{ integrity_check: "ok" }])
  })

  test("refuses a phase, a finding and a block it does not know", () => {
    const db = migrated()
    insert(db, "sweep", SWEEP)
    insert(db, "sweep_item", ITEM)
    const phases = ["idle", "clearing", "listing", "comparing", "held", "reading"]
    const findings = ["listed", "hidden", "missing"]
    const blocks = ["forbidden", "stream_gone", null]

    expect(phases.map((phase) => takes(db, "sweep", "phase", phase))).toEqual(phases.map(() => true))
    expect(takes(db, "sweep", "phase", "done")).toBe(false)
    expect(findings.map((found) => takes(db, "sweep_item", "found", found))).toEqual(findings.map(() => true))
    expect(takes(db, "sweep_item", "found", "seen")).toBe(false)
    expect(blocks.map((block) => takes(db, "sync_stream", "blocked_by", block))).toEqual(blocks.map(() => true))
    expect(takes(db, "sync_stream", "blocked_by", "schema_drift")).toBe(false)
  })

  test("keeps a failure's time and its code together", () => {
    const db = migrated()
    const failed = (stream: string, at: string | null, error: string | null) => ({ ...SWEEP, stream, failed_at: at, failed_error: error })

    expect(() => insert(db, "sweep", failed("channel:launch", TIME, null))).toThrow(/CHECK constraint failed/)
    expect(() => insert(db, "sweep", failed("channel:launch", null, "stream_gone"))).toThrow(/CHECK constraint failed/)
    insert(db, "sweep", failed("channel:launch", null, null))
    insert(db, "sweep", failed("channel:general", TIME, "stream_gone"))

    expect(db.all("SELECT stream, failed_at, failed_error FROM sweep ORDER BY stream")).toEqual([
      { stream: "channel:general", failed_at: TIME, failed_error: "stream_gone" },
      { stream: "channel:launch", failed_at: null, failed_error: null }
    ])
  })

  test("keeps one row a stream, and one row an id of a stream", () => {
    const db = migrated()
    insert(db, "sweep", SWEEP)
    insert(db, "sweep_item", ITEM)
    // Another stream of the account takes a row of its own, and so does the same id gathered there.
    insert(db, "sweep", { ...SWEEP, stream: "channel:general" })
    insert(db, "sweep_item", { ...ITEM, stream: "channel:general" })

    expect(() => insert(db, "sweep", { ...SWEEP, phase: "listing" })).toThrow(/UNIQUE constraint failed/)
    expect(() => insert(db, "sweep_item", { ...ITEM, found: "missing" })).toThrow(/UNIQUE constraint failed/)
    expect(db.all("SELECT stream, phase FROM sweep ORDER BY stream")).toEqual([
      { stream: "channel:general", phase: "idle" },
      { stream: "channel:launch", phase: "idle" }
    ])
    expect(db.all("SELECT stream, object_id, found FROM sweep_item ORDER BY stream")).toEqual([
      { stream: "channel:general", object_id: "m1", found: "listed" },
      { stream: "channel:launch", object_id: "m1", found: "listed" }
    ])
  })

  test("indexes the ids that are to be read, and no id that was only listed", () => {
    const db = migrated()

    expect(db.all("SELECT name FROM pragma_index_info('sweep_item_to_read') ORDER BY seqno")).toEqual([
      { name: "account_id" },
      { name: "stream" },
      { name: "object_id" }
    ])
    expect(db.get("SELECT partial FROM pragma_index_list('sweep_item') WHERE name = 'sweep_item_to_read'")).toEqual({ partial: 1 })
    expect(db.get<{ sql: string }>("SELECT sql FROM sqlite_master WHERE name = 'sweep_item_to_read'")?.sql).toContain(
      "WHERE found <> 'listed'"
    )
  })

  test("the rows go with their account, and none is taken for an account that is not there", () => {
    const db = migrated()
    insert(db, "source_account", {
      id: "acct-side",
      source: "fixture",
      label: "A made-up workspace",
      config_json: "{}",
      status: "connected",
      created_at: TIME
    })
    for (const accountId of ["acct-work", "acct-side"]) {
      insert(db, "sweep", { ...SWEEP, account_id: accountId })
      insert(db, "sweep_item", { ...ITEM, account_id: accountId })
    }

    // The account the helpers filled has events in the log, which holds it: the one that goes is the one beside it.
    db.run("DELETE FROM source_account WHERE id = 'acct-side'")

    expect(db.all("SELECT account_id FROM sweep")).toEqual([{ account_id: "acct-work" }])
    expect(db.all("SELECT account_id FROM sweep_item")).toEqual([{ account_id: "acct-work" }])
    expect(() => insert(db, "sweep", { ...SWEEP, account_id: "acct-nobody" })).toThrow(/FOREIGN KEY constraint failed/)
    expect(() => insert(db, "sweep_item", { ...ITEM, account_id: "acct-nobody" })).toThrow(/FOREIGN KEY constraint failed/)
  })
})
