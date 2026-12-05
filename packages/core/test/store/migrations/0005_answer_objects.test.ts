import { describe, expect, test } from "vitest"
import type { Db } from "../../../src/store/database"
import { schemaVersion } from "../../../src/store/migrate"
import { MIGRATIONS } from "../../../src/store/migrations"
import {
  databaseAt,
  fillKnowledge,
  fillMeeting,
  fillModelsAndAnswers,
  KNOWLEDGE_TABLES,
  MEETING_TABLES,
  migrateTo,
  MODEL_AND_ANSWER_TABLES,
  rowsOf,
  strictTableNames,
  tableNames
} from "./support"

const EARLIER_TABLES = [...KNOWLEDGE_TABLES, ...MEETING_TABLES, ...MODEL_AND_ANSWER_TABLES].sort()

/** A database as the build before this migration left it, with rows in each of its tables: one answer, which cites the one message. */
function answersDatabase(): Db {
  const db = databaseAt(4)
  fillKnowledge(db)
  fillMeeting(db)
  fillModelsAndAnswers(db)
  return db
}

function objectsOf(db: Db): unknown[] {
  return db.all("SELECT answer_id, account_id, source, object_id FROM answer_object ORDER BY answer_id, object_id")
}

describe("the migration that keeps which objects an answer was cut from", () => {
  test("is the fifth migration", () => {
    expect(MIGRATIONS.slice(4, 5).map((migration) => [migration.version, migration.name])).toEqual([[5, "answer_objects"]])
  })

  test("takes a database at version 4, with rows in every table it has, to version 5, and keeps those rows", () => {
    const db = answersDatabase()
    const before = { version: schemaVersion(db), tables: tableNames(db), rows: rowsOf(db, EARLIER_TABLES) }

    expect(migrateTo(db, 5)).toEqual({ from: 4, to: 5 })

    expect(before.version).toBe(4)
    expect(before.tables).toEqual(EARLIER_TABLES)
    expect(Object.values(before.rows).every((rows) => rows.length > 0)).toBe(true)
    expect(schemaVersion(db)).toBe(5)
    expect(rowsOf(db, EARLIER_TABLES)).toEqual(before.rows)
  })

  test("adds one table, which is strict, and leaves a database that enforces its references and passes its integrity check", () => {
    const db = answersDatabase()

    migrateTo(db, 5)

    expect(tableNames(db)).toEqual([...EARLIER_TABLES, "answer_object"].sort())
    expect(strictTableNames(db)).toEqual([...EARLIER_TABLES, "answer_object"].sort())
    expect(db.all("PRAGMA foreign_key_check")).toEqual([])
    expect(db.all("PRAGMA integrity_check")).toEqual([{ integrity_check: "ok" }])
  })

  test("names, for an answer stored before it, the object its citation names and every object its cited chunk holds", () => {
    const db = answersDatabase()
    const spans = [
      { objectId: "m1", eventSeq: 1, start: 0, end: 12 },
      { objectId: "m2", eventSeq: 1, start: 12, end: 29 }
    ]
    db.run("UPDATE chunk SET spans_json = ? WHERE id = 'chunk-1'", JSON.stringify(spans))

    migrateTo(db, 5)

    expect(objectsOf(db)).toEqual([
      { answer_id: "answer-1", account_id: "acct-work", source: "slack", object_id: "m1" },
      { answer_id: "answer-1", account_id: "acct-work", source: "slack", object_id: "m2" }
    ])
  })

  test("names the object a citation names by the log's row of its version, also when the cited chunk is gone", () => {
    const db = answersDatabase()
    db.run("DELETE FROM chunk")

    migrateTo(db, 5)

    expect(objectsOf(db)).toEqual([{ answer_id: "answer-1", account_id: "acct-work", source: "slack", object_id: "m1" }])
    expect(db.get("SELECT text FROM answer")).toEqual({ text: "On Monday [1]." })
  })

  test("erases what an answer said when an object it was cut from has been deleted since, and keeps the answer", () => {
    const db = answersDatabase()
    db.run("UPDATE object_head SET op = 'tombstone' WHERE object_id = 'm1'")

    migrateTo(db, 5)

    expect(db.get("SELECT state, question, text FROM answer")).toEqual({
      state: "cited",
      question: "When does the rollout start?",
      text: null
    })
    expect(Object.values(rowsOf(db, ["answer_citation", "answer_feedback"])).map((rows) => rows.length)).toEqual([1, 1])
  })

  test("erases what an answer said when the log no longer holds the version it cites: its account has been removed", () => {
    const db = answersDatabase()
    db.run("UPDATE answer_citation SET event_seq = 99")

    migrateTo(db, 5)

    expect(db.get("SELECT state, text FROM answer")).toEqual({ state: "cited", text: null })
  })

  test("what it keeps for an answer goes when the answer does", () => {
    const db = answersDatabase()
    migrateTo(db, 5)

    db.run("DELETE FROM answer")

    expect(objectsOf(db)).toEqual([])
  })
})
