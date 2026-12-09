import { describe, expect, test } from "vitest"
import type { Db } from "../../../src/store/database"
import { deleteMeeting, deleteUnkeptLeftovers } from "../../../src/store/meetings"
import { schemaVersion } from "../../../src/store/migrate"
import { MIGRATIONS } from "../../../src/store/migrations"
import {
  databaseAt,
  fillKnowledge,
  fillMeeting,
  fillModelsAndAnswers,
  insert,
  KNOWLEDGE_TABLES,
  MEETING_TABLES,
  migrateTo,
  MODEL_AND_ANSWER_TABLES,
  rowsOf,
  strictTableNames,
  tableNames,
  takes,
  TIME
} from "./support"

// The migration is found by its name: its number is whatever the order of merging gives it.
const BEFORE = MIGRATIONS.findIndex((migration) => migration.name === "stt_usage")
// The schema the helpers that fill a database were written for.
const FILLED_AT = MIGRATIONS.findIndex((migration) => migration.name === "erased_hashes") + 1
const FILLED_TABLES = [...KNOWLEDGE_TABLES, ...MEETING_TABLES, ...MODEL_AND_ANSWER_TABLES, "answer_object"]
// A stream of the meeting that is over, as its row holds it once the stream has closed.
const ROW = {
  id: "stream-1",
  meeting_id: "meeting-1",
  channel: "system",
  provider: "deepgram",
  model: "nova-3",
  opened_at: TIME,
  open_ms: 60_000,
  audio_ms: 45_000,
  keyterms: 0,
  cost_usd: 0.0036,
  closed: 1
}

/**
 * A database as the build before this migration left it, with rows in each of the tables the helpers fill. Beside the
 * meeting that is over it holds one that was not to be kept, left live by a process that died.
 */
function earlierDatabase(): Db {
  const db = databaseAt(FILLED_AT)
  fillKnowledge(db)
  fillMeeting(db)
  fillModelsAndAnswers(db)
  insert(db, "answer_object", { answer_id: "answer-1", account_id: "acct-work", source: "slack", object_id: "m1" })
  const unkept = { id: "meeting-unkept", title: null, started_at: TIME, ended_at: null, status: "live", keep: 0, calendar_event_id: null }
  insert(db, "meeting", unkept)
  migrateTo(db, BEFORE)
  return db
}

function migrated(): Db {
  const db = earlierDatabase()
  migrateTo(db, BEFORE + 1)
  return db
}

describe("the migration that brings a row for each speech-to-text stream", () => {
  test("comes after the migration that brought the meetings, which its rows refer to", () => {
    expect(BEFORE).toBeGreaterThan(MIGRATIONS.findIndex((migration) => migration.name === "meetings"))
  })

  test("takes a database of the schema before it, with rows in every table that was filled, to its own, and keeps those rows", () => {
    const db = earlierDatabase()
    const before = { version: schemaVersion(db), tables: tableNames(db), rows: rowsOf(db, tableNames(db)) }

    expect(migrateTo(db, BEFORE + 1)).toEqual({ from: BEFORE, to: BEFORE + 1 })

    expect(before.version).toBe(BEFORE)
    expect(FILLED_TABLES.filter((table) => (before.rows[table] ?? []).length === 0)).toEqual([])
    expect(schemaVersion(db)).toBe(BEFORE + 1)
    expect(tableNames(db)).toEqual([...before.tables, "stt_usage"].sort())
    expect(rowsOf(db, before.tables)).toEqual(before.rows)
  })

  test("adds one table, strict and empty, and leaves a database that enforces its references and passes its integrity check", () => {
    const db = migrated()

    expect(strictTableNames(db)).toContain("stt_usage")
    expect(db.all("SELECT * FROM stt_usage")).toEqual([])
    expect(db.get("PRAGMA foreign_keys")).toEqual({ foreign_keys: 1 })
    expect(db.all("PRAGMA foreign_key_check")).toEqual([])
    expect(db.all("PRAGMA integrity_check")).toEqual([{ integrity_check: "ok" }])
  })

  test("gives the table these columns, of which only the meeting and the cost may be missing", () => {
    const db = migrated()

    expect(db.all("SELECT name, type, \"notnull\", pk FROM pragma_table_info('stt_usage') ORDER BY cid")).toEqual([
      // A strict table reports its primary key as not null.
      { name: "id", type: "TEXT", notnull: 1, pk: 1 },
      { name: "meeting_id", type: "TEXT", notnull: 0, pk: 0 },
      { name: "channel", type: "TEXT", notnull: 1, pk: 0 },
      { name: "provider", type: "TEXT", notnull: 1, pk: 0 },
      { name: "model", type: "TEXT", notnull: 1, pk: 0 },
      { name: "opened_at", type: "TEXT", notnull: 1, pk: 0 },
      { name: "open_ms", type: "INTEGER", notnull: 1, pk: 0 },
      { name: "audio_ms", type: "INTEGER", notnull: 1, pk: 0 },
      { name: "keyterms", type: "INTEGER", notnull: 1, pk: 0 },
      { name: "cost_usd", type: "REAL", notnull: 0, pk: 0 },
      { name: "closed", type: "INTEGER", notnull: 1, pk: 0 }
    ])
  })

  test.each([
    ["channel", ["microphone", "system"], "screen"],
    ["keyterms", [0, 1], 2],
    ["closed", [0, 1], 2]
  ])("stt_usage.%s takes each of the values it has a meaning for, and no other", (column, values, other) => {
    const db = migrated()
    insert(db, "stt_usage", ROW)

    expect(values.map((value) => takes(db, "stt_usage", column, value))).toEqual(values.map(() => true))
    expect(takes(db, "stt_usage", column, other)).toBe(false)
  })

  test.each(["open_ms", "audio_ms"])("stt_usage.%s takes no time at all and any time above it, and nothing below", (column) => {
    const db = migrated()
    insert(db, "stt_usage", ROW)

    expect([0, 1, 3_600_000].map((ms) => takes(db, "stt_usage", column, ms))).toEqual([true, true, true])
    expect(takes(db, "stt_usage", column, -1)).toBe(false)
  })

  test.each([
    ["half a millisecond open", { open_ms: 0.5 }, "cannot store REAL value in INTEGER column stt_usage.open_ms"],
    ["a meeting that is not there", { meeting_id: "no-meeting" }, "FOREIGN KEY constraint failed"],
    ["no provider", { provider: null }, "NOT NULL constraint failed: stt_usage.provider"]
  ])("refuses a row with %s, and takes the same row without it", (_name, change, refusal) => {
    const db = migrated()

    expect(() => insert(db, "stt_usage", { ...ROW, ...change })).toThrow(refusal)

    expect(db.all("SELECT id FROM stt_usage")).toEqual([])
    insert(db, "stt_usage", ROW)
    expect(db.all("SELECT id FROM stt_usage")).toEqual([{ id: "stream-1" }])
  })

  test("refuses a second row under an id that is taken, and keeps the first", () => {
    const db = migrated()
    insert(db, "stt_usage", ROW)

    expect(() => insert(db, "stt_usage", { ...ROW, channel: "microphone" })).toThrow(/UNIQUE constraint failed/)

    expect(db.all("SELECT id, channel FROM stt_usage")).toEqual([{ id: "stream-1", channel: "system" }])
  })

  test("takes a stream whose cost is not known, and one that names no meeting", () => {
    const db = migrated()

    insert(db, "stt_usage", { ...ROW, cost_usd: null })
    insert(db, "stt_usage", { ...ROW, id: "stream-2", meeting_id: null })

    expect(db.all("SELECT id, meeting_id, cost_usd FROM stt_usage ORDER BY id")).toEqual([
      { id: "stream-1", meeting_id: "meeting-1", cost_usd: null },
      { id: "stream-2", meeting_id: null, cost_usd: 0.0036 }
    ])
  })
})

// A meeting that is not kept is deleted when it ends: what its streams cost must not go with it.
describe("the row of a stream whose meeting is deleted", () => {
  test("stays as it was but for the meeting, of which it names none, and no other meeting's row is touched", () => {
    const db = migrated()
    insert(db, "stt_usage", ROW)
    insert(db, "stt_usage", { ...ROW, id: "stream-2", meeting_id: "meeting-unkept" })

    expect(deleteMeeting(db, "meeting-1")).toBe(true)

    expect(db.all("SELECT * FROM stt_usage ORDER BY id")).toEqual([
      { ...ROW, meeting_id: null },
      { ...ROW, id: "stream-2", meeting_id: "meeting-unkept" }
    ])
  })

  // A start runs this erasure on a database it is about to migrate, with a statement that knows nothing of the table.
  test("names no meeting either once a start has erased what a process that died left of a meeting not to be kept, and stays open", () => {
    const db = migrated()
    insert(db, "stt_usage", { ...ROW, closed: 0 })
    insert(db, "stt_usage", { ...ROW, id: "stream-2", meeting_id: "meeting-unkept", closed: 0 })

    expect(deleteUnkeptLeftovers(db)).toBe(1)

    expect(db.all("SELECT id, meeting_id, closed FROM stt_usage ORDER BY id")).toEqual([
      { id: "stream-1", meeting_id: "meeting-1", closed: 0 },
      { id: "stream-2", meeting_id: null, closed: 0 }
    ])
  })

  test("is found by its meeting through an index, so that erasing a meeting does not read every stream there is", () => {
    const db = migrated()

    const plan = db.all<{ detail: string }>("EXPLAIN QUERY PLAN SELECT id FROM stt_usage WHERE meeting_id = ?", "meeting-1")

    expect(plan.map((step) => step.detail)).toEqual([expect.stringMatching(/^SEARCH stt_usage USING INDEX stt_usage_meeting /)])
  })
})
