import fs from "node:fs"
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
  TIME
} from "./support"

const TABLES = [...KNOWLEDGE_TABLES, ...MEETING_TABLES, ...MODEL_AND_ANSWER_TABLES, "answer_object"].sort()
// What the build before kept of a text it had erased, and of one it had been told was deleted.
const ERASED_HASH = "c0ffee".repeat(10)
const REMOVAL_HASH = "decade".repeat(10)
const REFUSAL = "source_event is append-only: an update may only erase a payload and its hash"

/**
 * A database as the build before this migration left it, with rows in each of its tables. Its log holds the message of
 * `fillKnowledge` with its content, an older version of it whose content was erased, and the removal that erased it.
 */
function erasedDatabase(): Db {
  const db = databaseAt(5)
  fillKnowledge(db)
  fillMeeting(db)
  fillModelsAndAnswers(db)
  insert(db, "answer_object", { answer_id: "answer-1", account_id: "acct-work", source: "slack", object_id: "m1" })
  const version = {
    account_id: "acct-work",
    source: "slack",
    kind: "message",
    object_id: "m0",
    via: "poll",
    received_at: TIME,
    actor_ref: null
  }
  insert(db, "source_event", {
    ...version,
    event_id: "event-2",
    source_version: "v1",
    op: "upsert",
    occurred_at: TIME,
    content_hash: ERASED_HASH,
    visibility: "public",
    payload_json: null
  })
  insert(db, "source_event", {
    ...version,
    event_id: "event-3",
    source_version: "v2",
    op: "tombstone",
    occurred_at: "2026-10-10T09:05:00.000Z",
    content_hash: REMOVAL_HASH,
    visibility: "public",
    payload_json: null
  })
  return db
}

function hashes(db: Db): unknown[] {
  return db.all("SELECT seq, content_hash, payload_json IS NULL AS erased FROM source_event ORDER BY seq")
}

describe("the migration that takes the hash of an erased content out of the log", () => {
  test("is the sixth migration", () => {
    expect(MIGRATIONS.slice(5, 6).map((migration) => [migration.version, migration.name])).toEqual([[6, "erased_hashes"]])
  })

  test("takes a database at version 5, with rows in every table it has, to version 6, and keeps those rows", () => {
    const db = erasedDatabase()
    const before = { version: schemaVersion(db), tables: tableNames(db), rows: rowsOf(db, TABLES) }

    expect(migrateTo(db, 6)).toEqual({ from: 5, to: 6 })

    expect(before.version).toBe(5)
    expect(before.tables).toEqual(TABLES)
    expect(Object.values(before.rows).every((rows) => rows.length > 0)).toBe(true)
    expect(schemaVersion(db)).toBe(6)
    // Every row is what it was, but for the hash of the two events that hold no content.
    const cleared = (before.rows.source_event ?? []).map((row) =>
      typeof row === "object" && row !== null && "payload_json" in row && row.payload_json === null ? { ...row, content_hash: "" } : row
    )
    expect(rowsOf(db, TABLES)).toEqual({ ...before.rows, source_event: cleared })
  })

  test("clears the hash of an event whose content was erased, and keeps the hash of one that holds its content", () => {
    const db = erasedDatabase()
    const before = hashes(db)

    migrateTo(db, 6)

    expect(before).toEqual([
      { seq: 1, content_hash: "none", erased: 0 },
      { seq: 2, content_hash: ERASED_HASH, erased: 1 },
      { seq: 3, content_hash: REMOVAL_HASH, erased: 1 }
    ])
    expect(hashes(db)).toEqual([
      { seq: 1, content_hash: "none", erased: 0 },
      { seq: 2, content_hash: "", erased: 1 },
      { seq: 3, content_hash: "", erased: 1 }
    ])
  })

  // The start that migrates empties the log itself, which the tests of the store's opening read the files for.
  test("overwrites a hash it clears: the database file holds nothing of it once the log has been copied into it", () => {
    const db = erasedDatabase()
    db.exec("PRAGMA wal_checkpoint(TRUNCATE)")
    const before = fs.readFileSync(db.file).includes(ERASED_HASH)

    migrateTo(db, 6)
    db.exec("PRAGMA wal_checkpoint(TRUNCATE)")

    expect(before).toBe(true)
    expect(fs.readFileSync(db.file).includes(ERASED_HASH)).toBe(false)
  })

  test("adds no table, and leaves a database that enforces its references and passes its integrity check", () => {
    const db = erasedDatabase()

    migrateTo(db, 6)

    expect(tableNames(db)).toEqual(TABLES)
    expect(strictTableNames(db)).toEqual(TABLES)
    expect(db.all("PRAGMA foreign_key_check")).toEqual([])
    expect(db.all("PRAGMA integrity_check")).toEqual([{ integrity_check: "ok" }])
  })
})

describe("the event log after that migration", () => {
  test("lets an update erase a payload together with its hash, or the payload alone", () => {
    const db = erasedDatabase()
    migrateTo(db, 6)
    // A second message that holds its content, stored as the first is.
    db.run(
      `INSERT INTO source_event SELECT NULL, 'event-4', account_id, source, kind, 'm2', source_version, op, via, occurred_at,
         received_at, actor_ref, content_hash, visibility, payload_json FROM source_event WHERE seq = 1`
    )

    expect(db.run("UPDATE source_event SET payload_json = NULL, content_hash = '' WHERE seq = 1").changes).toBe(1)
    expect(db.run("UPDATE source_event SET payload_json = NULL WHERE seq = 4").changes).toBe(1)

    expect(hashes(db)).toEqual([
      { seq: 1, content_hash: "", erased: 1 },
      { seq: 2, content_hash: "", erased: 1 },
      { seq: 3, content_hash: "", erased: 1 },
      { seq: 4, content_hash: "none", erased: 1 }
    ])
  })

  test("lets the hash of an event that already holds no content be cleared", () => {
    const db = erasedDatabase()
    migrateTo(db, 6)
    db.run("UPDATE source_event SET payload_json = NULL WHERE seq = 1")

    expect(db.run("UPDATE source_event SET content_hash = '' WHERE seq = 1").changes).toBe(1)
  })

  test("refuses a hash that changes on an event whose payload stays, to the empty string as to anything else", () => {
    const db = erasedDatabase()
    migrateTo(db, 6)
    const before = hashes(db)

    for (const hash of ["", "another-hash"]) {
      expect(() => db.run("UPDATE source_event SET content_hash = ? WHERE seq = 1", hash), hash).toThrow(REFUSAL)
    }
    expect(hashes(db)).toEqual(before)
  })

  test("refuses a hash set to anything but the empty string, with the payload's erasure or after it", () => {
    const db = erasedDatabase()
    migrateTo(db, 6)
    const before = hashes(db)

    expect(() => db.run("UPDATE source_event SET payload_json = NULL, content_hash = 'another-hash' WHERE seq = 1")).toThrow(REFUSAL)
    expect(() => db.run("UPDATE source_event SET content_hash = 'another-hash' WHERE seq = 2")).toThrow(REFUSAL)
    expect(hashes(db)).toEqual(before)
  })

  test("refuses every other change, with the erasure of a payload and its hash or without", () => {
    const db = erasedDatabase()
    migrateTo(db, 6)
    const before = rowsOf(db, ["source_event"])
    const changes = [
      "seq = 9",
      "event_id = 'another-event'",
      "account_id = 'acct-side'",
      "source = 'linear'",
      "kind = 'issue'",
      "object_id = 'm9'",
      "source_version = 'v9'",
      "op = 'absent'",
      "via = 'push'",
      "occurred_at = '2030-01-01T00:00:00.000Z'",
      "received_at = '2030-01-01T00:00:00.000Z'",
      "actor_ref = 'U-theo'",
      "visibility = 'dm'",
      "payload_json = '{}'"
    ]

    for (const change of changes) {
      expect(() => db.run(`UPDATE source_event SET ${change} WHERE seq = 1`), change).toThrow(REFUSAL)
      if (change.startsWith("payload_json")) continue
      expect(() => db.run(`UPDATE source_event SET payload_json = NULL, content_hash = '', ${change} WHERE seq = 1`), change).toThrow(
        REFUSAL
      )
    }
    expect(rowsOf(db, ["source_event"])).toEqual(before)
  })
})
