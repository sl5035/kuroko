import path from "node:path"
import { SETTING_KEYS, SETTINGS } from "@kuroko/protocol"
import { describe, expect, test } from "vitest"
import { z } from "zod"
import { KurokoError } from "../../src/platform/errors"
import { openDatabase, type Db } from "../../src/store/database"
import { migrate } from "../../src/store/migrate"
import { MIGRATIONS } from "../../src/store/migrations"
import { readSetting, readSettings, writeSetting, writeSettings } from "../../src/store/settings"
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

describe("the product settings", () => {
  const NOTES = "I lead the wombat team.\nAsk me about the ledger."
  /** Every setting at its default. */
  const AS_NEW = Object.fromEntries(SETTING_KEYS.map((key) => [key, SETTINGS[key].default]))
  const stored = (db: Db): unknown[] => db.all("SELECT key, value_json FROM settings ORDER BY key")

  test("are every setting at its default in a database that holds none, and reading them stores nothing", () => {
    const db = openMigrated()
    const logger = new MemoryLogger()

    expect(readSettings(db, logger)).toEqual(AS_NEW)

    expect(stored(db)).toEqual([])
    expect(logger.records).toEqual([])
  })

  test("are read back as they were written, each stored as JSON under its own key", () => {
    const db = openMigrated()
    const logger = new MemoryLogger()

    writeSettings(db, { "answer.notes": NOTES }, logger)

    expect(readSettings(db, logger)).toEqual({ ...AS_NEW, "answer.notes": NOTES })
    expect(stored(db)).toEqual([{ key: "answer.notes", value_json: JSON.stringify(NOTES) }])
    expect(logger.records).toEqual([])
  })

  test("take null and an object for a value as they take a text: the speech-to-text provider and the addresses for it", () => {
    const db = openMigrated()
    const logger = new MemoryLogger()
    const local = { deepgram: "ws://localhost:8765/v1/listen" }

    const chosen = writeSettings(db, { "stt.provider": "deepgram", "stt.endpoints": local }, logger)
    const read = readSettings(db, logger)
    const same = writeSettings(db, { "stt.provider": "deepgram", "stt.endpoints": { ...local } }, logger)
    const left = writeSettings(db, { "stt.provider": null, "stt.endpoints": {} }, logger)

    expect([chosen, same, left]).toEqual([["stt.provider", "stt.endpoints"], [], ["stt.provider", "stt.endpoints"]])
    expect(read).toEqual({ ...AS_NEW, "stt.provider": "deepgram", "stt.endpoints": local })
    expect(readSettings(db, logger)).toEqual(AS_NEW)
    expect(stored(db)).toEqual([
      { key: "stt.endpoints", value_json: "{}" },
      { key: "stt.provider", value_json: "null" }
    ])
    expect(logger.records).toEqual([])
  })

  test("an address for speech-to-text that no longer fits reads as none, so that audio goes nowhere the settings do not allow", () => {
    const db = openMigrated()
    const logger = new MemoryLogger()
    writeSetting(db, "stt.endpoints", { deepgram: "ws://wombat.example.test/v1/listen" })

    expect(readSettings(db, logger)).toEqual(AS_NEW)

    expect(logger.records).toEqual([{ level: "warn", scope: "store", event: "setting_invalid", fields: { key: "stt.endpoints" } }])
    logger.assertNoContent(["wombat"])
  })

  test("leave alone whatever else the settings table holds", () => {
    const db = openMigrated()
    writeSetting(db, "meeting.language", "English")

    writeSettings(db, { "answer.notes": NOTES }, new MemoryLogger())

    expect(readSettings(db, new MemoryLogger())).toEqual({ ...AS_NEW, "answer.notes": NOTES })
    expect(readSetting(db, "meeting.language", z.string())).toBe("English")
  })

  test("writing names the settings whose value is now another, and no setting that was given the value it had", () => {
    const db = openMigrated()
    const logger = new MemoryLogger()

    const first = writeSettings(db, { "answer.notes": NOTES }, logger)
    const again = writeSettings(db, { "answer.notes": NOTES }, logger)
    const cleared = writeSettings(db, { "answer.notes": "" }, logger)

    expect([first, again, cleared]).toEqual([["answer.notes"], [], ["answer.notes"]])
  })

  test("writing a setting its default, which it had without being stored, changes nothing and stores the value all the same", () => {
    const db = openMigrated()

    expect(writeSettings(db, { "answer.notes": "" }, new MemoryLogger())).toEqual([])

    expect(stored(db)).toEqual([{ key: "answer.notes", value_json: '""' }])
  })

  test("writing nothing, or a value left undefined, stores nothing", () => {
    const db = openMigrated()

    expect(writeSettings(db, {}, new MemoryLogger())).toEqual([])
    expect(writeSettings(db, { "answer.notes": undefined }, new MemoryLogger())).toEqual([])

    expect(stored(db)).toEqual([])
  })

  // Without a transaction around them, the rows written before the failure would stay.
  test("takes back the changes of a write that fails after it has written: they are stored in one transaction", () => {
    const db = openMigrated()
    writeSetting(db, "meeting.language", "English")
    db.exec("CREATE TRIGGER refuse_settings AFTER INSERT ON settings BEGIN SELECT RAISE(FAIL, 'refused by the test'); END")

    expect(() => writeSettings(db, { "answer.notes": NOTES }, new MemoryLogger())).toThrow("refused by the test")

    expect(stored(db)).toEqual([{ key: "meeting.language", value_json: '"English"' }])
    expect(readSettings(db, new MemoryLogger())).toEqual(AS_NEW)
  })

  test("a stored value that no longer fits its schema reads as the default, with a warning that names the setting and not the value", () => {
    const db = openMigrated()
    const logger = new MemoryLogger()
    writeSetting(db, "answer.notes", { text: "what the wombat typed" })

    expect(readSettings(db, logger)).toEqual(AS_NEW)

    expect(logger.records).toEqual([{ level: "warn", scope: "store", event: "setting_invalid", fields: { key: "answer.notes" } }])
    logger.assertNoContent(["wombat"])
    // Reading repairs nothing: the value stays as it is until the setting is written again.
    expect(stored(db)).toEqual([{ key: "answer.notes", value_json: '{"text":"what the wombat typed"}' }])
  })

  test("a stored value that is too long for its schema reads as the default too", () => {
    const db = openMigrated()
    const logger = new MemoryLogger()
    writeSetting(db, "answer.notes", "n".repeat(4_001))

    expect(readSettings(db, logger)).toEqual(AS_NEW)

    expect(logger.records.map((record) => record.event)).toEqual(["setting_invalid"])
  })

  test("writing over a stored value that did not fit puts the setting right, and counts as a change only if the default is not what was written", () => {
    const db = openMigrated()
    writeSetting(db, "answer.notes", 7)
    const logger = new MemoryLogger()

    const toDefault = writeSettings(db, { "answer.notes": "" }, logger)
    const warnedWhileWriting = logger.records.length
    writeSetting(db, "answer.notes", 7)
    const toNotes = writeSettings(db, { "answer.notes": NOTES }, logger)

    expect([toDefault, toNotes]).toEqual([[], ["answer.notes"]])
    expect(warnedWhileWriting).toBe(1)
    expect(readSettings(db, new MemoryLogger())).toEqual({ ...AS_NEW, "answer.notes": NOTES })
  })

  test("a stored value that is not JSON is an error still: no change of a schema leaves one behind", () => {
    const db = openMigrated()
    db.run("INSERT INTO settings (key, value_json) VALUES (?, ?)", "answer.notes", "what the wombat typed")

    const thrown = thrownBy(() => readSettings(db, new MemoryLogger()))

    expect(thrown).toBeInstanceOf(KurokoError)
    expect(thrown).toMatchObject({ message: "setting answer.notes is not stored as valid JSON" })
  })
})
