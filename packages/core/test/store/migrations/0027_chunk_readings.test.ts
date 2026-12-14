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
  migrateTo,
  rowsOf,
  strictTableNames,
  tableNames,
  takes,
  TIME
} from "./support"

const NAME = "chunk_readings"
// The migration is found by its name and the tables are read from the database, so these tests hold wherever it is numbered.
const BEFORE = MIGRATIONS.findIndex((migration) => migration.name === NAME)
// The schemas the helpers that fill a database were written for: the first for most of them, the timeline's for its own.
const FILLED_AT = MIGRATIONS.findIndex((migration) => migration.name === "erased_hashes") + 1
const TIMELINE_AT = MIGRATIONS.findIndex((migration) => migration.name === "fact_timeline") + 1
const TABLES = ["chunk_note", "chunk_reading", "note_embed_queue", "note_embedding", "note_queue"]
// The streams of the sample workspace, whose words the migration's name must not hold: the name is logged as it is applied.
const SAMPLE = path.resolve(import.meta.dirname, "../../../../../fixtures/workspaces/small")
// The account, the chunk and the index the helpers leave.
const ACCOUNT = "acct-work"
const CHUNK = 1
const INDEX = "chunk_vec_1"
const READING = {
  chunk_rowid: CHUNK,
  text_hash: "text-hash",
  version: "find-1",
  model: "made-up-quoll-mini",
  outcome: "read",
  settles: 1,
  read_at: TIME
}
const NOTE = { rowid: 1, chunk_rowid: CHUNK, place: 0, side: "says", text: "The launch moves to Tuesday.", text_hash: "note-hash" }

/**
 * A database as the build before this migration left it, holding the rows of every helper, a question a claim was read with and a
 * line of a document with how far its versions were read, each filled at the schema it was written for.
 */
function filledDatabase(): Db {
  const db = databaseAt(FILLED_AT)
  fillKnowledge(db)
  fillMeeting(db)
  fillModelsAndAnswers(db)
  migrateTo(db, TIMELINE_AT)
  fillTimeline(db)
  migrateTo(db, BEFORE)
  insert(db, "decision_question", { claim_id: "claim-1", question: "When is the launch?", question_norm: "when is the launch", names: 0 })
  const document = { account_id: ACCOUNT, source: "gdrive", object_id: "doc-1" }
  insert(db, "document_line", { ...document, line_hash: "made-up-line-hash", first_at: TIME, last_seq: 1 })
  insert(db, "document_line_seen", { ...document, through_seq: 1, latest_seq: 1, latest_at: TIME })
  return db
}

function migrated(): Db {
  const db = filledDatabase()
  migrateTo(db, BEFORE + 1)
  return db
}

/** A reading of the helpers' chunk with one note, queued again and its note embedded and queued in the helpers' index. */
function filledReading(db: Db): void {
  insert(db, "chunk_reading", READING)
  insert(db, "chunk_note", NOTE)
  insert(db, "note_queue", { chunk_rowid: CHUNK, due_at: TIME })
  insert(db, "note_embedding", { note_rowid: NOTE.rowid, index_name: INDEX, text_hash: NOTE.text_hash, embedded_at: TIME })
  insert(db, "note_embed_queue", { note_rowid: NOTE.rowid, index_name: INDEX, next_at: TIME })
}

function counts(db: Db): Record<string, number> {
  return Object.fromEntries(TABLES.map((table) => [table, db.get<{ rows: number }>(`SELECT count(*) AS rows FROM ${table}`)?.rows ?? -1]))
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

describe("the migration that keeps what a reading for search found each chunk settles", () => {
  test("is among the migrations once, and erases nothing: it adds tables and deletes no row", () => {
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

  test("takes a database of the schema before it one version on, keeps every row of every table it had, and holds no reading", () => {
    const db = filledDatabase()
    const tables = tableNames(db)
    const before = { version: schemaVersion(db), rows: rowsOf(db, tables) }

    expect(migrateTo(db, BEFORE + 1)).toEqual({ from: BEFORE, to: BEFORE + 1 })

    expect(before.version).toBe(BEFORE)
    const filled = [before.rows.chunk, before.rows.chunk_embedding, before.rows.decision_question, before.rows.document_line]
    expect(filled.map((rows) => rows?.length)).toEqual([1, 1, 1, 1])
    expect(schemaVersion(db)).toBe(BEFORE + 1)
    expect(rowsOf(db, tables)).toEqual(before.rows)
    expect(counts(db)).toEqual({ chunk_note: 0, chunk_reading: 0, note_embed_queue: 0, note_embedding: 0, note_queue: 0 })
  })

  test("adds the five tables, each strict, and no other", () => {
    const db = filledDatabase()
    const before = { tables: tableNames(db), strict: strictTableNames(db) }

    migrateTo(db, BEFORE + 1)

    expect(tableNames(db)).toEqual([...before.tables, ...TABLES].sort())
    expect(strictTableNames(db)).toEqual([...before.strict, ...TABLES].sort())
  })

  test("gives each table these columns, each with its type, whether it may be empty and its place in the key", () => {
    const db = migrated()

    expect(Object.fromEntries(TABLES.map((table) => [table, columnsOf(db, table)]))).toEqual({
      chunk_note: [
        "rowid INTEGER KEY 1",
        "chunk_rowid INTEGER NOT NULL",
        "place INTEGER NOT NULL",
        "side TEXT NOT NULL",
        "text TEXT NOT NULL",
        "text_hash TEXT NOT NULL"
      ],
      chunk_reading: [
        "chunk_rowid INTEGER KEY 1",
        "text_hash TEXT NOT NULL",
        "version TEXT NOT NULL",
        "model TEXT NOT NULL",
        "outcome TEXT NOT NULL",
        "settles INTEGER NOT NULL",
        "read_at TEXT NOT NULL"
      ],
      note_embed_queue: [
        "note_rowid INTEGER NOT NULL KEY 1",
        "index_name TEXT NOT NULL KEY 2",
        "attempts INTEGER NOT NULL",
        "next_at TEXT NOT NULL",
        "last_error TEXT"
      ],
      note_embedding: [
        "note_rowid INTEGER NOT NULL KEY 1",
        "index_name TEXT NOT NULL KEY 2",
        "text_hash TEXT NOT NULL",
        "embedded_at TEXT NOT NULL"
      ],
      note_queue: [
        "chunk_rowid INTEGER KEY 1",
        "due_at TEXT NOT NULL",
        "long_reply INTEGER NOT NULL",
        "attempts INTEGER NOT NULL",
        "last_error TEXT",
        "failed_at TEXT"
      ]
    })
  })

  test("indexes the queue of chunks by when each is due, and the queue of notes by index and when each is due", () => {
    const db = filledDatabase()
    const before = indexShapes(db)

    migrateTo(db, BEFORE + 1)

    expect(indexShapes(db).filter((shape) => !before.includes(shape))).toEqual([
      "note_embed_queue_due: note_embed_queue(index_name, next_at)",
      "note_queue_due: note_queue(due_at)"
    ])
  })

  test("loses a chunk's reading, notes, place in the queue and notes' vectors with the chunk, and nothing of another", () => {
    const db = migrated()
    filledReading(db)
    const filled = counts(db)

    db.run("DELETE FROM chunk WHERE rowid = ?", CHUNK)

    expect(db.get("PRAGMA foreign_keys")).toEqual({ foreign_keys: 1 })
    expect(filled).toEqual({ chunk_note: 1, chunk_reading: 1, note_embed_queue: 1, note_embedding: 1, note_queue: 1 })
    expect(counts(db)).toEqual({ chunk_note: 0, chunk_reading: 0, note_embed_queue: 0, note_embedding: 0, note_queue: 0 })
    expect(db.all("PRAGMA foreign_key_check")).toEqual([])
    expect(db.all("PRAGMA integrity_check")).toEqual([{ integrity_check: "ok" }])
  })

  test("loses the notes and their vectors with their reading, and keeps the chunk's place in the queue", () => {
    const db = migrated()
    filledReading(db)

    db.run("DELETE FROM chunk_reading WHERE chunk_rowid = ?", CHUNK)

    expect(counts(db)).toEqual({ chunk_note: 0, chunk_reading: 0, note_embed_queue: 0, note_embedding: 0, note_queue: 1 })
  })

  test("loses the notes' marks of an index with the index, and keeps the notes", () => {
    const db = migrated()
    filledReading(db)

    db.run("DELETE FROM chunk_embedding")
    db.run("DELETE FROM embed_queue")
    db.run("DELETE FROM vector_index WHERE name = ?", INDEX)

    expect(counts(db)).toEqual({ chunk_note: 1, chunk_reading: 1, note_embed_queue: 0, note_embedding: 0, note_queue: 1 })
  })

  test("refuses a reading of no chunk, a note of no reading, a place in the queue of no chunk and a note's mark of no note", () => {
    const db = migrated()

    expect(() => insert(db, "chunk_reading", { ...READING, chunk_rowid: 99 })).toThrow(/^FOREIGN KEY constraint failed$/)
    expect(() => insert(db, "chunk_note", NOTE)).toThrow(/^FOREIGN KEY constraint failed$/)
    expect(() => insert(db, "note_queue", { chunk_rowid: 99, due_at: TIME })).toThrow(/^FOREIGN KEY constraint failed$/)
    expect(() => insert(db, "note_embedding", { note_rowid: 99, index_name: INDEX, text_hash: "h", embedded_at: TIME })).toThrow(
      /^FOREIGN KEY constraint failed$/
    )
  })

  test("holds a reading's outcome, whether it settles something, a note's side and a long reply as the words and numbers they are", () => {
    const db = migrated()
    insert(db, "chunk_reading", READING)
    insert(db, "chunk_note", NOTE)
    insert(db, "note_queue", { chunk_rowid: CHUNK, due_at: TIME })
    const queued = db.get("SELECT long_reply AS longReply, attempts, last_error AS lastError, failed_at AS failedAt FROM note_queue")

    expect(["read", "unanswered", "failed"].map((outcome) => takes(db, "chunk_reading", "outcome", outcome))).toEqual([true, true, false])
    expect([0, 1, 2].map((settles) => takes(db, "chunk_reading", "settles", settles))).toEqual([true, true, false])
    expect(["says", "answers", "asks"].map((side) => takes(db, "chunk_note", "side", side))).toEqual([true, true, false])
    expect([0, 1, 2].map((longReply) => takes(db, "note_queue", "long_reply", longReply))).toEqual([true, true, false])
    expect(queued).toEqual({
      longReply: 0,
      attempts: 0,
      lastError: null,
      failedAt: null
    })
  })

  test("holds one note to a statement's side", () => {
    const db = migrated()
    insert(db, "chunk_reading", READING)
    insert(db, "chunk_note", NOTE)

    expect(() => insert(db, "chunk_note", { ...NOTE, rowid: 2 })).toThrow(/UNIQUE constraint failed/)
    insert(db, "chunk_note", { ...NOTE, rowid: 3, side: "answers" })
    expect(db.get<{ rows: number }>("SELECT count(*) AS rows FROM chunk_note")?.rows).toBe(2)
  })
})
