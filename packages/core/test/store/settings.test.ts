import path from "node:path"
import { describe, expect, test } from "vitest"
import { z } from "zod"
import { KurokoError } from "../../src/platform/errors"
import { openDatabase, type Db } from "../../src/store/database"
import { migrate } from "../../src/store/migrate"
import { MIGRATIONS } from "../../src/store/migrations"
import { readSetting, writeSetting } from "../../src/store/settings"
import { MemoryLogger } from "../../src/testing/index"
import { closing, tempDir, thrownBy } from "./support"

const ANSWER = z.object({ model: z.string(), autoAsk: z.boolean() })

function openMigrated(): Db {
  const db = closing(openDatabase({ file: path.join(tempDir(), "kuroko.db"), vecExtensionPath: null, logger: new MemoryLogger() }))
  migrate(db, MIGRATIONS, { logger: new MemoryLogger() })
  return db
}

describe("settings", () => {
  test("reads undefined for a key that was never written", () => {
    const db = openMigrated()

    expect(readSetting(db, "answer", ANSWER)).toBeUndefined()
  })

  test("reads back what was written, whatever its JSON shape", () => {
    const db = openMigrated()
    writeSetting(db, "answer", { model: "fast", autoAsk: true })
    writeSetting(db, "weights", [1, 2.5])
    writeSetting(db, "language", "English")
    writeSetting(db, "paused", false)
    writeSetting(db, "cleared", null)

    expect(readSetting(db, "answer", ANSWER)).toEqual({ model: "fast", autoAsk: true })
    expect(readSetting(db, "weights", z.array(z.number()))).toEqual([1, 2.5])
    expect(readSetting(db, "language", z.string())).toBe("English")
    expect(readSetting(db, "paused", z.boolean())).toBe(false)
    expect(readSetting(db, "cleared", z.null())).toBeNull()
  })

  test("stores the value as JSON text under its key", () => {
    const db = openMigrated()
    writeSetting(db, "answer", { model: "fast", autoAsk: true })

    expect(db.all("SELECT key, value_json FROM settings")).toEqual([{ key: "answer", value_json: '{"model":"fast","autoAsk":true}' }])
  })

  test("overwrites an earlier value", () => {
    const db = openMigrated()
    writeSetting(db, "answer", { model: "fast", autoAsk: true })
    writeSetting(db, "language", "English")
    writeSetting(db, "answer", { model: "careful", autoAsk: false })

    expect(readSetting(db, "answer", ANSWER)).toEqual({ model: "careful", autoAsk: false })
    expect(readSetting(db, "language", z.string())).toBe("English")
    expect(db.get("SELECT count(*) AS total FROM settings")).toEqual({ total: 2 })
  })

  test("returns the value as its schema parses it", () => {
    const db = openMigrated()
    writeSetting(db, "answer", { model: "fast" })

    expect(readSetting(db, "answer", ANSWER.extend({ autoAsk: z.boolean().default(true) }))).toEqual({ model: "fast", autoAsk: true })
  })

  test("a stored value that no longer matches its schema is an error that names the key", () => {
    const db = openMigrated()
    writeSetting(db, "answer", { model: "what the user typed", autoAsk: "yes" })

    const thrown = thrownBy(() => readSetting(db, "answer", ANSWER))

    expect(thrown).toBeInstanceOf(KurokoError)
    expect(thrown).toMatchObject({ message: "setting answer does not match its schema", cause: expect.any(z.ZodError) })
  })

  test("a stored value that is not JSON is an error that names the key without quoting the text", () => {
    const db = openMigrated()
    db.run("INSERT INTO settings (key, value_json) VALUES (?, ?)", "language", "what the user typed")

    const thrown = thrownBy(() => readSetting(db, "language", z.string()))

    expect(thrown).toBeInstanceOf(KurokoError)
    expect(thrown).toMatchObject({ message: "setting language is not stored as valid JSON" })
    expect(thrown).not.toHaveProperty("cause")
  })

  test("refuses a value that has no JSON form", () => {
    const db = openMigrated()

    expect(() => writeSetting(db, "answer", undefined)).toThrow("setting answer cannot be stored")

    expect(db.all("SELECT key FROM settings")).toEqual([])
  })
})
