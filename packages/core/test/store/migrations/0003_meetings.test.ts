import { describe, expect, test } from "vitest"
import type { Db } from "../../../src/store/database"
import { schemaVersion } from "../../../src/store/migrate"
import { MIGRATIONS } from "../../../src/store/migrations"
import {
  databaseAt,
  fillKnowledge,
  fillMeeting,
  insert,
  KNOWLEDGE_TABLES,
  MEETING_TABLES,
  migrateTo,
  rowsOf,
  strictTableNames,
  tableNames,
  takes,
  TIME
} from "./support"

/** A database as the build before this migration left it, with a row in each of its tables. */
function knowledgeDatabase(): Db {
  const db = databaseAt(2)
  fillKnowledge(db)
  return db
}

describe("the meetings migration", () => {
  test("is the third migration", () => {
    expect(MIGRATIONS.slice(2, 3).map((migration) => [migration.version, migration.name])).toEqual([[3, "meetings"]])
  })

  test("takes a database at version 2, with rows in every table it has, to version 3, and keeps those rows", () => {
    const db = knowledgeDatabase()
    const before = { version: schemaVersion(db), tables: tableNames(db), rows: rowsOf(db, KNOWLEDGE_TABLES) }

    expect(migrateTo(db, 3)).toEqual({ from: 2, to: 3 })

    expect(before.version).toBe(2)
    expect(before.tables).toEqual(KNOWLEDGE_TABLES)
    expect(Object.values(before.rows).map((rows) => rows.length)).toEqual(KNOWLEDGE_TABLES.map(() => 1))
    expect(schemaVersion(db)).toBe(3)
    expect(rowsOf(db, KNOWLEDGE_TABLES)).toEqual(before.rows)
  })

  test("leaves the full-text index holding what the chunks hold", () => {
    const db = knowledgeDatabase()

    migrateTo(db, 3)

    expect(db.all("SELECT rowid FROM chunk_fts WHERE chunk_fts MATCH 'rollout'")).toEqual([{ rowid: 1 }])
    expect(() => db.exec("INSERT INTO chunk_fts(chunk_fts, rank) VALUES ('integrity-check', 1)")).not.toThrow()
  })

  test("adds the tables for meetings and their lines, both strict and empty", () => {
    const db = knowledgeDatabase()

    migrateTo(db, 3)

    expect(tableNames(db)).toEqual([...KNOWLEDGE_TABLES, ...MEETING_TABLES].sort())
    expect(strictTableNames(db)).toEqual([...KNOWLEDGE_TABLES, ...MEETING_TABLES].sort())
    expect(rowsOf(db, MEETING_TABLES)).toEqual({ meeting: [], meeting_segment: [] })
  })

  test("leaves a database that enforces its references and passes its integrity check", () => {
    const db = knowledgeDatabase()

    migrateTo(db, 3)

    expect(db.get("PRAGMA foreign_keys")).toEqual({ foreign_keys: 1 })
    expect(db.all("PRAGMA foreign_key_check")).toEqual([])
    expect(db.all("PRAGMA integrity_check")).toEqual([{ integrity_check: "ok" }])
    const line = {
      meeting_id: "no-meeting",
      seq: 1,
      channel: "system",
      start_ms: 0,
      end_ms: 1,
      text: "Nobody said this.",
      created_at: TIME
    }
    expect(() => insert(db, "meeting_segment", line)).toThrow(/FOREIGN KEY constraint failed/)
  })

  test.each([
    ["meeting", "status", ["live", "paused", "finished", "interrupted"], "ended"],
    ["meeting", "keep", [0, 1], 2],
    ["meeting_segment", "channel", ["microphone", "system"], "room"],
    ["meeting_segment", "is_echo", [0, 1], 2]
  ])("%s.%s takes each of the values it has a meaning for, and no other", (table, column, values, other) => {
    const db = knowledgeDatabase()
    migrateTo(db, 3)
    fillMeeting(db)

    expect(values.map((value) => takes(db, table, column, value))).toEqual(values.map(() => true))
    expect(takes(db, table, column, other)).toBe(false)
  })

  test("takes a meeting with its lines, and the lines go when the meeting does", () => {
    const db = knowledgeDatabase()
    migrateTo(db, 3)
    fillMeeting(db)
    const filled = rowsOf(db, MEETING_TABLES)

    db.run("DELETE FROM meeting WHERE id = ?", "meeting-1")

    expect([filled.meeting?.length, filled.meeting_segment?.length]).toEqual([1, 2])
    expect(rowsOf(db, MEETING_TABLES)).toEqual({ meeting: [], meeting_segment: [] })
  })
})
