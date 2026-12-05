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

const EARLIER_TABLES = [...KNOWLEDGE_TABLES, ...MEETING_TABLES].sort()

/** A database as the build before this migration left it, with rows in each of its tables. */
function meetingsDatabase(): Db {
  const db = databaseAt(3)
  fillKnowledge(db)
  fillMeeting(db)
  return db
}

describe("the models and answers migration", () => {
  test("is the fourth migration", () => {
    expect(MIGRATIONS.slice(3, 4).map((migration) => [migration.version, migration.name])).toEqual([[4, "models_and_answers"]])
  })

  test("takes a database at version 3, with rows in every table it has, to version 4, and keeps those rows", () => {
    const db = meetingsDatabase()
    const before = { version: schemaVersion(db), tables: tableNames(db), rows: rowsOf(db, EARLIER_TABLES) }

    expect(migrateTo(db, 4)).toEqual({ from: 3, to: 4 })

    expect(before.version).toBe(3)
    expect(before.tables).toEqual(EARLIER_TABLES)
    // One row in each, and the two lines of the meeting.
    expect(Object.values(before.rows).map((rows) => rows.length)).toEqual(
      EARLIER_TABLES.map((table) => (table === "meeting_segment" ? 2 : 1))
    )
    expect(schemaVersion(db)).toBe(4)
    expect(rowsOf(db, EARLIER_TABLES)).toEqual(before.rows)
  })

  test("leaves the full-text index holding what the chunks hold", () => {
    const db = meetingsDatabase()

    migrateTo(db, 4)

    expect(db.all("SELECT rowid FROM chunk_fts WHERE chunk_fts MATCH 'rollout'")).toEqual([{ rowid: 1 }])
    expect(() => db.exec("INSERT INTO chunk_fts(chunk_fts, rank) VALUES ('integrity-check', 1)")).not.toThrow()
  })

  test("adds the tables for model calls, vectors and answers, every one of them strict and empty", () => {
    const db = meetingsDatabase()

    migrateTo(db, 4)

    expect(tableNames(db)).toEqual([...EARLIER_TABLES, ...MODEL_AND_ANSWER_TABLES].sort())
    expect(strictTableNames(db)).toEqual([...EARLIER_TABLES, ...MODEL_AND_ANSWER_TABLES].sort())
    expect(Object.values(rowsOf(db, MODEL_AND_ANSWER_TABLES))).toEqual(MODEL_AND_ANSWER_TABLES.map(() => []))
  })

  test("leaves a database that enforces its references and passes its integrity check", () => {
    const db = meetingsDatabase()

    migrateTo(db, 4)

    expect(db.get("PRAGMA foreign_keys")).toEqual({ foreign_keys: 1 })
    expect(db.all("PRAGMA foreign_key_check")).toEqual([])
    expect(db.all("PRAGMA integrity_check")).toEqual([{ integrity_check: "ok" }])
    expect(() => db.run("INSERT INTO answer_feedback (answer_id, verdict, at) VALUES (?, ?, ?)", "no-answer", "right", "now")).toThrow(
      /FOREIGN KEY constraint failed/
    )
  })

  test("refuses what is kept for a chunk under a vector index that is not there, and takes it under one that is", () => {
    const db = meetingsDatabase()
    migrateTo(db, 4)
    insert(db, "vector_index", { name: "chunk_vec_1", model: "made-up-embedding", dimensions: 512, created_at: TIME })
    const embedded = { chunk_rowid: 1, text_hash: "text-hash", embedded_at: TIME }
    const queued = { chunk_rowid: 1, text_hash: "text-hash", next_at: TIME }

    expect(() => insert(db, "chunk_embedding", { ...embedded, index_name: "no-index" })).toThrow(/FOREIGN KEY constraint failed/)
    expect(() => insert(db, "embed_queue", { ...queued, index_name: "no-index" })).toThrow(/FOREIGN KEY constraint failed/)
    insert(db, "chunk_embedding", { ...embedded, index_name: "chunk_vec_1" })
    insert(db, "embed_queue", { ...queued, index_name: "chunk_vec_1" })
    expect(rowsOf(db, ["chunk_embedding", "embed_queue"])).toMatchObject({
      chunk_embedding: [{ index_name: "chunk_vec_1" }],
      embed_queue: [{ index_name: "chunk_vec_1", attempts: 0 }]
    })
  })

  test("takes a row in each of its tables, and what is kept for a chunk or an answer goes when that chunk or answer does", () => {
    const db = meetingsDatabase()
    migrateTo(db, 4)
    fillModelsAndAnswers(db)
    const filled = Object.values(rowsOf(db, MODEL_AND_ANSWER_TABLES)).map((rows) => rows.length)

    db.run("DELETE FROM chunk WHERE id = ?", "chunk-1")
    db.run("DELETE FROM answer WHERE id = ?", "answer-1")

    expect(filled).toEqual(MODEL_AND_ANSWER_TABLES.map(() => 1))
    const left = rowsOf(db, MODEL_AND_ANSWER_TABLES)
    expect(Object.keys(left).filter((table) => left[table]?.length === 0)).toEqual([
      "answer",
      "answer_citation",
      "answer_feedback",
      "chunk_embedding",
      "embed_queue"
    ])
  })

  test("what is kept under a vector index goes when that index does, and nothing else goes", () => {
    const db = meetingsDatabase()
    migrateTo(db, 4)
    fillModelsAndAnswers(db)

    db.run("DELETE FROM vector_index WHERE name = ?", "chunk_vec_1")

    const left = rowsOf(db, MODEL_AND_ANSWER_TABLES)
    expect(Object.keys(left).filter((table) => left[table]?.length === 0)).toEqual(["chunk_embedding", "embed_queue", "vector_index"])
    expect(rowsOf(db, ["chunk"]).chunk).toHaveLength(1)
  })

  test("refuses a second vector index for a model and its dimensions, and takes one that differs in either", () => {
    const db = meetingsDatabase()
    migrateTo(db, 4)
    fillModelsAndAnswers(db)
    const second = { name: "chunk_vec_2", model: "made-up-embedding", dimensions: 512, created_at: TIME }

    expect(() => insert(db, "vector_index", second)).toThrow(/UNIQUE constraint failed/)
    insert(db, "vector_index", { ...second, dimensions: 1024 })
    insert(db, "vector_index", { ...second, name: "chunk_vec_3", model: "another-made-up-embedding" })
    expect(db.all("SELECT name FROM vector_index ORDER BY name")).toEqual([
      { name: "chunk_vec_1" },
      { name: "chunk_vec_2" },
      { name: "chunk_vec_3" }
    ])
  })

  test.each([
    ["model_call", "outcome", ["ok", "error", "cancelled", "timeout", "stalled"], "unknown"],
    ["answer", "trigger", ["typed", "manual", "auto"], "spoken"],
    ["answer", "state", ["running", "cited", "partial", "conflicting", "not_recorded", "failed", "cancelled"], "done"],
    ["answer_feedback", "verdict", ["right", "wrong"], "unsure"]
  ])("%s.%s takes each of the values it has a meaning for, and no other", (table, column, values, other) => {
    const db = meetingsDatabase()
    migrateTo(db, 4)
    fillModelsAndAnswers(db)

    expect(values.map((value) => takes(db, table, column, value))).toEqual(values.map(() => true))
    expect(takes(db, table, column, other)).toBe(false)
  })
})

// A question asked in a meeting, and its answer, are part of what was said there: erasing the meeting has to erase them.
describe("an answer asked in a meeting", () => {
  const ASKED = { asked_at: TIME, trigger: "auto", question: "When does the rollout start?", state: "cited", text: "On Monday [1]." }

  /** A database at version 4 that holds an answer asked outside any meeting and one asked in the meeting, each cited and judged. */
  function answeredDatabase(): Db {
    const db = meetingsDatabase()
    migrateTo(db, 4)
    fillModelsAndAnswers(db)
    insert(db, "answer", { ...ASKED, id: "answer-2", meeting_id: "meeting-1" })
    insert(db, "answer_citation", { answer_id: "answer-2", n: 1, chunk_id: "chunk-1", source: "slack", object_id: "m1", event_seq: 1 })
    insert(db, "answer_feedback", { answer_id: "answer-2", verdict: "wrong", at: TIME })
    return db
  }

  test("goes with its citation and its verdict when the meeting does, and one asked outside any meeting stays", () => {
    const db = answeredDatabase()

    db.run("DELETE FROM meeting WHERE id = ?", "meeting-1")

    expect(db.all("SELECT id, meeting_id FROM answer")).toEqual([{ id: "answer-1", meeting_id: null }])
    expect(db.all("SELECT answer_id FROM answer_citation")).toEqual([{ answer_id: "answer-1" }])
    expect(db.all("SELECT answer_id FROM answer_feedback")).toEqual([{ answer_id: "answer-1" }])
  })

  test("is refused when the meeting it names is not there", () => {
    const db = answeredDatabase()

    expect(() => insert(db, "answer", { ...ASKED, id: "answer-3", meeting_id: "no-meeting" })).toThrow(/FOREIGN KEY constraint failed/)
    expect(db.all("SELECT id FROM answer ORDER BY id")).toEqual([{ id: "answer-1" }, { id: "answer-2" }])
  })

  test("is found by its meeting through an index, so that erasing a meeting does not read every answer there is", () => {
    const db = answeredDatabase()

    const plan = db.all<{ detail: string }>("EXPLAIN QUERY PLAN SELECT id FROM answer WHERE meeting_id = ?", "meeting-1")

    expect(plan.map((step) => step.detail)).toEqual([expect.stringMatching(/^SEARCH answer USING INDEX answer_meeting /)])
  })
})
