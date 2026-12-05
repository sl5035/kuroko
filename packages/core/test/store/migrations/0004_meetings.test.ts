import { describe, expect, test } from "vitest"
import type { Db } from "../../../src/store/database"
import { schemaVersion } from "../../../src/store/migrate"
import { MIGRATIONS } from "../../../src/store/migrations"
import {
  databaseAt,
  fillKnowledge,
  fillModelsAndAnswers,
  insert,
  KNOWLEDGE_TABLES,
  migrateTo,
  MODEL_AND_ANSWER_TABLES,
  rowsOf,
  strictTableNames,
  tableNames
} from "./support"

const EARLIER_TABLES = [...KNOWLEDGE_TABLES, ...MODEL_AND_ANSWER_TABLES].sort()
const MEETING_TABLES = ["meeting", "meeting_segment"]
const TIME = "2026-10-10T09:00:00.000Z"

/** A database as the build before this migration left it, with a row in each of its tables. */
function answersDatabase(): Db {
  const db = databaseAt(3)
  fillKnowledge(db)
  fillModelsAndAnswers(db)
  return db
}

/** A meeting that is over, with one line heard on each channel. */
function fillMeeting(db: Db): void {
  insert(db, "meeting", {
    id: "meeting-1",
    title: "Launch review",
    started_at: TIME,
    ended_at: "2026-10-10T09:30:00.000Z",
    status: "finished",
    keep: 1,
    calendar_event_id: null
  })
  const line = { meeting_id: "meeting-1", speaker_ref: null, words_json: null, is_echo: 0, created_at: TIME }
  insert(db, "meeting_segment", { ...line, seq: 1, channel: "microphone", start_ms: 0, end_ms: 4000, text: "When does the rollout start?" })
  insert(db, "meeting_segment", { ...line, seq: 2, channel: "system", start_ms: 5000, end_ms: 9000, text: "On Monday." })
}

describe("the meetings migration", () => {
  test("is the fourth migration", () => {
    expect(MIGRATIONS.slice(3, 4).map((migration) => [migration.version, migration.name])).toEqual([[4, "meetings"]])
  })

  test("takes a database at version 3, with rows in every table it has, to version 4, and keeps those rows", () => {
    const db = answersDatabase()
    const before = { version: schemaVersion(db), tables: tableNames(db), rows: rowsOf(db, EARLIER_TABLES) }

    expect(migrateTo(db, 4)).toEqual({ from: 3, to: 4 })

    expect(before.version).toBe(3)
    expect(before.tables).toEqual(EARLIER_TABLES)
    expect(Object.values(before.rows).map((rows) => rows.length)).toEqual(EARLIER_TABLES.map(() => 1))
    expect(schemaVersion(db)).toBe(4)
    expect(rowsOf(db, EARLIER_TABLES)).toEqual(before.rows)
  })

  test("adds the tables for meetings and their lines, both strict and empty", () => {
    const db = answersDatabase()

    migrateTo(db, 4)

    expect(tableNames(db)).toEqual([...EARLIER_TABLES, ...MEETING_TABLES].sort())
    expect(strictTableNames(db)).toEqual([...EARLIER_TABLES, ...MEETING_TABLES].sort())
    expect(rowsOf(db, MEETING_TABLES)).toEqual({ meeting: [], meeting_segment: [] })
  })

  test("leaves a database that enforces its references and passes its integrity check", () => {
    const db = answersDatabase()

    migrateTo(db, 4)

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

  test("takes a meeting with its lines, and the lines go when the meeting does", () => {
    const db = answersDatabase()
    migrateTo(db, 4)
    fillMeeting(db)
    const filled = rowsOf(db, MEETING_TABLES)

    db.run("DELETE FROM meeting WHERE id = ?", "meeting-1")

    expect([filled.meeting?.length, filled.meeting_segment?.length]).toEqual([1, 2])
    expect(rowsOf(db, MEETING_TABLES)).toEqual({ meeting: [], meeting_segment: [] })
  })
})
