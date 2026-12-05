import path from "node:path"
import { describe, expect, test } from "vitest"
import { openDatabase, type Db } from "../../../src/store/database"
import { migrate } from "../../../src/store/migrate"
import { MIGRATIONS } from "../../../src/store/migrations"
import { MemoryLogger } from "../../../src/testing/index"
import { closing, tempDir } from "../support"

function openMigrated(): Db {
  const db = closing(openDatabase({ file: path.join(tempDir(), "kuroko.db"), vecExtensionPath: null, logger: new MemoryLogger() }))
  migrate(db, MIGRATIONS, { logger: new MemoryLogger() })
  return db
}

describe("MIGRATIONS", () => {
  test("are numbered from 1 without gaps, each with its own name", () => {
    expect(MIGRATIONS.map((migration) => migration.version)).toEqual(MIGRATIONS.map((_, index) => index + 1))
    expect(new Set(MIGRATIONS.map((migration) => migration.name)).size).toBe(MIGRATIONS.length)
  })

  test("bring a new database to the newest version", () => {
    const db = openMigrated()

    expect(db.get("PRAGMA user_version")).toEqual({ user_version: MIGRATIONS.length })
  })
})

describe("the settings table", () => {
  const insert = "INSERT INTO settings (key, value_json) VALUES (?, ?)"

  test("is a strict table with a text key and JSON text", () => {
    const db = openMigrated()

    expect(db.get("SELECT strict FROM pragma_table_list('settings')")).toEqual({ strict: 1 })
    expect(db.all("SELECT name, type, \"notnull\", pk FROM pragma_table_info('settings') ORDER BY cid")).toEqual([
      { name: "key", type: "TEXT", notnull: 1, pk: 1 },
      { name: "value_json", type: "TEXT", notnull: 1, pk: 0 }
    ])
  })

  test("refuses a second row for a key, a missing key, a missing value and a value that is not text", () => {
    const db = openMigrated()
    db.run(insert, "language", '"English"')

    expect(() => db.run(insert, "language", '"French"')).toThrow(/UNIQUE constraint failed/)
    expect(() => db.run(insert, null, '"English"')).toThrow(/NOT NULL constraint failed/)
    expect(() => db.run(insert, "paused", null)).toThrow(/NOT NULL constraint failed/)
    expect(() => db.run(insert, "weights", Uint8Array.from([1, 2]))).toThrow(/cannot store BLOB value in TEXT column/)
    expect(db.all("SELECT key, value_json FROM settings")).toEqual([{ key: "language", value_json: '"English"' }])
  })
})
