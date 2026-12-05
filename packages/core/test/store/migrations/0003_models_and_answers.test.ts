import { describe, expect, test } from "vitest"
import { schemaVersion } from "../../../src/store/migrate"
import { MIGRATIONS } from "../../../src/store/migrations"
import {
  databaseAt,
  fillKnowledge,
  fillModelsAndAnswers,
  KNOWLEDGE_TABLES,
  migrateTo,
  MODEL_AND_ANSWER_TABLES,
  rowsOf,
  strictTableNames,
  tableNames
} from "./support"

/** A database as the build before this migration left it, with a row in each of its tables. */
function knowledgeDatabase() {
  const db = databaseAt(2)
  fillKnowledge(db)
  return db
}

describe("the models and answers migration", () => {
  test("is the third migration", () => {
    expect(MIGRATIONS.slice(2, 3).map((migration) => [migration.version, migration.name])).toEqual([[3, "models_and_answers"]])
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

  test("adds the tables for model calls, vectors and answers, every one of them strict and empty", () => {
    const db = knowledgeDatabase()

    migrateTo(db, 3)

    expect(tableNames(db)).toEqual([...KNOWLEDGE_TABLES, ...MODEL_AND_ANSWER_TABLES].sort())
    expect(strictTableNames(db)).toEqual([...KNOWLEDGE_TABLES, ...MODEL_AND_ANSWER_TABLES].sort())
    expect(Object.values(rowsOf(db, MODEL_AND_ANSWER_TABLES))).toEqual(MODEL_AND_ANSWER_TABLES.map(() => []))
  })

  test("leaves a database that enforces its references and passes its integrity check", () => {
    const db = knowledgeDatabase()

    migrateTo(db, 3)

    expect(db.get("PRAGMA foreign_keys")).toEqual({ foreign_keys: 1 })
    expect(db.all("PRAGMA foreign_key_check")).toEqual([])
    expect(db.all("PRAGMA integrity_check")).toEqual([{ integrity_check: "ok" }])
    expect(() => db.run("INSERT INTO answer_feedback (answer_id, verdict, at) VALUES (?, ?, ?)", "no-answer", "right", "now")).toThrow(
      /FOREIGN KEY constraint failed/
    )
  })

  test("takes a row in each of its tables, and what is kept for a chunk or an answer goes when that chunk or answer does", () => {
    const db = knowledgeDatabase()
    migrateTo(db, 3)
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
})
