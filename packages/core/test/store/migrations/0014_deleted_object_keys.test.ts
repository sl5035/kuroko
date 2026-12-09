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
  migrateTo,
  rowsOf,
  strictTableNames,
  tableNames,
  TIME
} from "./support"

const NAME = "deleted_object_keys"
// The migration is found by its name and the tables are read from the database, so these tests hold wherever it is numbered.
const BEFORE = MIGRATIONS.findIndex((migration) => migration.name === NAME)
// The schema the helpers that fill a database were written for.
const FILLED_AT = MIGRATIONS.findIndex((migration) => migration.name === "erased_hashes") + 1
// A key that no other row holds, long enough to be told among the bytes of a file.
const DELETED_KEY = "ZEBRAKEY-7741"

type Op = "upsert" | "tombstone" | "absent"

/** The row of an issue's newest version as a build from before left it: with the issue's key, whatever became of the issue. */
function head(db: Db, objectId: string, op: Op, key: string | null): void {
  insert(db, "object_head", {
    account_id: "acct-work",
    source: "linear",
    object_id: objectId,
    kind: "issue",
    latest_seq: 1,
    op,
    occurred_at: TIME,
    source_version: "v1",
    created_at: TIME,
    parent_id: null,
    container_id: "team-platform",
    key
  })
}

/**
 * A database as the build before this migration left it: the rows of the helpers, and four issues. One was deleted, one is
 * live, one is out of sight, and one was deleted that never had a key.
 */
function leftBefore(): Db {
  const db = databaseAt(FILLED_AT)
  fillKnowledge(db)
  fillMeeting(db)
  fillModelsAndAnswers(db)
  migrateTo(db, BEFORE)
  head(db, "issue-deleted", "tombstone", DELETED_KEY)
  head(db, "issue-live", "upsert", "OPS-2")
  head(db, "issue-out-of-sight", "absent", "OPS-3")
  head(db, "issue-deleted-unkeyed", "tombstone", null)
  return db
}

/** The key each of the four issues' rows holds. */
function keys(db: Db): unknown[] {
  return db.all(
    "SELECT object_id AS objectId, key FROM object_head WHERE source = 'linear' AND object_id LIKE 'issue-%' ORDER BY object_id"
  )
}

describe("the migration that takes its key from the row of a deleted object's newest version", () => {
  test("is among the migrations, once", () => {
    expect(MIGRATIONS.filter((migration) => migration.name === NAME)).toHaveLength(1)
  })

  test("takes a database of the schema before it one version on, and keeps every row of every other table", () => {
    const db = leftBefore()
    const others = tableNames(db).filter((table) => table !== "object_head")
    const before = { version: schemaVersion(db), rows: rowsOf(db, others) }

    expect(migrateTo(db, BEFORE + 1)).toEqual({ from: BEFORE, to: BEFORE + 1 })

    expect(before.version).toBe(BEFORE)
    expect(schemaVersion(db)).toBe(BEFORE + 1)
    expect(rowsOf(db, others)).toEqual(before.rows)
  })

  test("clears the key of a deleted object, and leaves the key of one that is live or only out of sight", () => {
    const db = leftBefore()
    const before = keys(db)

    migrateTo(db, BEFORE + 1)

    expect(before).toEqual([
      { objectId: "issue-deleted", key: DELETED_KEY },
      { objectId: "issue-deleted-unkeyed", key: null },
      { objectId: "issue-live", key: "OPS-2" },
      { objectId: "issue-out-of-sight", key: "OPS-3" }
    ])
    expect(keys(db)).toEqual([
      { objectId: "issue-deleted", key: null },
      { objectId: "issue-deleted-unkeyed", key: null },
      { objectId: "issue-live", key: "OPS-2" },
      { objectId: "issue-out-of-sight", key: "OPS-3" }
    ])
  })

  test("changes nothing of a row but its key", () => {
    const db = leftBefore()
    const butKey = (): unknown[] =>
      db.all(
        `SELECT account_id, source, object_id, kind, latest_seq, op, occurred_at, source_version, created_at, parent_id, container_id, stream
         FROM object_head ORDER BY account_id, source, object_id`
      )
    const before = butKey()

    migrateTo(db, BEFORE + 1)

    // The helpers' one message, and the four issues.
    expect(before).toHaveLength(5)
    expect(butKey()).toEqual(before)
  })

  // The start that migrates empties the log itself, which the tests of the store's opening read the files for.
  test("overwrites a key it clears: the database file holds nothing of it once the log has been copied into it", () => {
    const db = leftBefore()
    db.exec("PRAGMA wal_checkpoint(TRUNCATE)")
    const before = fs.readFileSync(db.file).includes(DELETED_KEY)

    migrateTo(db, BEFORE + 1)
    db.exec("PRAGMA wal_checkpoint(TRUNCATE)")

    expect(before).toBe(true)
    expect(fs.readFileSync(db.file).includes(DELETED_KEY)).toBe(false)
  })

  test("adds no table, and leaves a database whose tables are strict, that enforces its references and passes its integrity check", () => {
    const db = leftBefore()
    const tables = tableNames(db)

    migrateTo(db, BEFORE + 1)

    expect(tableNames(db)).toEqual(tables)
    expect(strictTableNames(db)).toEqual(tables)
    expect(db.all("PRAGMA foreign_key_check")).toEqual([])
    expect(db.all("PRAGMA integrity_check")).toEqual([{ integrity_check: "ok" }])
  })
})
