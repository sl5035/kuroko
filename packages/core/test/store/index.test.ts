import fs from "node:fs"
import path from "node:path"
import { describe, expect, test } from "vitest"
import { z } from "zod"
import { homePaths, type HomePaths } from "../../src/platform/paths"
import {
  backupDatabase,
  type Migration,
  MIGRATIONS,
  openDatabase,
  openStore,
  readSetting,
  schemaVersion,
  writeSetting
} from "../../src/store"
import { FakeClock, MemoryLogger } from "../../src/testing/index"
import { closing, fileMode, tempDir } from "./support"

const NOON = Date.UTC(2026, 11, 4, 12)
const DAY = 86_400_000
const BUILT_IN = MIGRATIONS.length

/** One more schema change than this build has, and the ones after it: what later builds will bring to an existing database. */
function later(step: number, sql: string): Migration {
  return { version: BUILT_IN + step, name: `later_${step}`, sql }
}
const ADD_NOTE = later(1, "ALTER TABLE settings ADD COLUMN note TEXT")
const ADD_OWNER = later(2, "ALTER TABLE settings ADD COLUMN owner TEXT")
const ADD_PINNED = later(3, "ALTER TABLE settings ADD COLUMN pinned INTEGER")
const ADD_SEEN = later(4, "ALTER TABLE settings ADD COLUMN seen INTEGER")
// Fails on a database in which two settings hold the same value.
const UNIQUE_VALUES = (step: number): Migration => later(step, "CREATE UNIQUE INDEX settings_value ON settings (value_json)")

/** The paths of a data folder whose database folder exists, as it does once the platform has prepared the home. */
function preparedPaths(home: string): HomePaths {
  const paths = homePaths(home)
  fs.mkdirSync(paths.dbDir)
  return paths
}

function copies(paths: HomePaths): string[] {
  return fs.existsSync(paths.backupsDir) ? fs.readdirSync(paths.backupsDir).sort() : []
}

/** The name of the copy taken so many days after noon on the fourth. */
function copyName(days: number): string {
  return `kuroko-2026-12-${String(4 + days).padStart(2, "0")}T12-00-00-000Z.db`
}

/** Opens the store at this build's schema, stores the settings, and closes it again. */
function existingStore(paths: HomePaths, settings: Record<string, string>): void {
  const db = openStore({ paths, clock: new FakeClock(NOON), logger: new MemoryLogger(), vecExtensionPath: null })
  for (const [key, value] of Object.entries(settings)) writeSetting(db, key, value)
  db.close()
}

/** Opens the store as a build with these further migrations would, on the given day. */
function upgrade(paths: HomePaths, day: number, further: Migration[]) {
  const logger = new MemoryLogger()
  const db = openStore({
    paths,
    clock: new FakeClock(NOON + day * DAY),
    logger,
    vecExtensionPath: null,
    migrations: [...MIGRATIONS, ...further]
  })
  return { db: closing(db), logger }
}

function isOpen(paths: HomePaths): boolean {
  // The write-ahead log exists for as long as a connection to the database does.
  return fs.existsSync(`${paths.dbFile}-wal`)
}

describe("openStore", () => {
  test("creates the database in a new data folder at the newest schema, without a backup", () => {
    const paths = preparedPaths(tempDir())
    const logger = new MemoryLogger()

    const db = closing(openStore({ paths, clock: new FakeClock(0), logger, vecExtensionPath: null }))

    expect(db.file).toBe(paths.dbFile)
    expect(fileMode(paths.dbFile)).toBe("600")
    expect(db.get("PRAGMA user_version")).toEqual({ user_version: BUILT_IN })
    expect(logger.records.map((record) => record.event)).toEqual(MIGRATIONS.map(() => "migration_applied"))
    expect(fs.existsSync(paths.backupsDir)).toBe(false)
  })

  test("keeps what was stored when it is opened again, and takes no backup when nothing is pending", () => {
    const paths = preparedPaths(tempDir())
    existingStore(paths, { language: "English" })
    const logger = new MemoryLogger()

    const second = closing(openStore({ paths, clock: new FakeClock(0), logger, vecExtensionPath: null }))

    expect(readSetting(second, "language", z.string())).toBe("English")
    expect(logger.records).toEqual([])
    expect(fs.existsSync(paths.backupsDir)).toBe(false)
  })

  test("loads the vector extension unless it is told not to", () => {
    const withVectors = closing(openStore({ paths: preparedPaths(tempDir()), clock: new FakeClock(0), logger: new MemoryLogger() }))
    const withoutVectors = closing(
      openStore({ paths: preparedPaths(tempDir()), clock: new FakeClock(0), logger: new MemoryLogger(), vecExtensionPath: null })
    )

    expect([withVectors.vectorSearch, withoutVectors.vectorSearch]).toEqual([true, false])
  })

  test("refuses a database that a newer build wrote, and does not leave it open", () => {
    const paths = preparedPaths(tempDir())
    const newer = openDatabase({ file: paths.dbFile, vecExtensionPath: null, logger: new MemoryLogger() })
    newer.exec(`PRAGMA user_version = ${BUILT_IN + 1}`)
    newer.close()

    expect(() => openStore({ paths, clock: new FakeClock(0), logger: new MemoryLogger(), vecExtensionPath: null })).toThrow(
      /a newer Kuroko wrote this file/
    )
    expect(isOpen(paths)).toBe(false)
  })
})

describe("openStore on a database that has a schema and a migration pending", () => {
  test("first copies it into the backups folder, as it was before the migration, for its owner only", () => {
    const paths = preparedPaths(tempDir())
    existingStore(paths, { language: "English" })

    const { db, logger } = upgrade(paths, 1, [ADD_NOTE])

    expect(copies(paths)).toEqual([copyName(1)])
    expect(fileMode(path.join(paths.backupsDir, copyName(1)))).toBe("600")
    const copy = closing(
      openDatabase({ file: path.join(paths.backupsDir, copyName(1)), vecExtensionPath: null, logger: new MemoryLogger() })
    )
    expect(schemaVersion(copy)).toBe(BUILT_IN)
    expect(copy.all("SELECT * FROM settings")).toEqual([{ key: "language", value_json: '"English"' }])
    expect(schemaVersion(db)).toBe(BUILT_IN + 1)
    expect(db.all("SELECT * FROM settings")).toEqual([{ key: "language", value_json: '"English"', note: null }])
    expect(logger.records.map((record) => record.event)).toEqual(["migration_applied"])
  })

  test("takes one copy for the whole upgrade, however many migrations are pending", () => {
    const paths = preparedPaths(tempDir())
    existingStore(paths, {})

    upgrade(paths, 1, [ADD_NOTE, ADD_OWNER, ADD_PINNED])

    expect(copies(paths)).toEqual([copyName(1)])
  })

  test("keeps the three newest copies once the migration is in", () => {
    const paths = preparedPaths(tempDir())
    existingStore(paths, {})

    upgrade(paths, 1, [ADD_NOTE]).db.close()
    upgrade(paths, 2, [ADD_NOTE, ADD_OWNER]).db.close()
    upgrade(paths, 3, [ADD_NOTE, ADD_OWNER, ADD_PINNED]).db.close()
    const afterThree = copies(paths)
    upgrade(paths, 4, [ADD_NOTE, ADD_OWNER, ADD_PINNED, ADD_SEEN])

    expect(afterThree).toEqual([1, 2, 3].map(copyName))
    expect(copies(paths)).toEqual([2, 3, 4].map(copyName))
  })

  test("does not migrate when the copy cannot be written: the database stays as it was, and is closed", () => {
    const paths = preparedPaths(tempDir())
    existingStore(paths, { language: "English" })
    fs.mkdirSync(paths.backupsDir)
    fs.writeFileSync(path.join(paths.backupsDir, copyName(1)), "a copy from the same instant")

    expect(() => upgrade(paths, 1, [ADD_NOTE])).toThrow(/EEXIST/)

    expect(isOpen(paths)).toBe(false)
    const { db } = upgrade(paths, 0, [])
    expect(schemaVersion(db)).toBe(BUILT_IN)
    expect(db.all("SELECT * FROM settings")).toEqual([{ key: "language", value_json: '"English"' }])
  })

  test("a migration that fails costs no copy: the earlier ones stay and none is added, however often the start is tried", () => {
    const paths = preparedPaths(tempDir())
    existingStore(paths, { first: "same", second: "same" })
    const live = openDatabase({ file: paths.dbFile, vecExtensionPath: null, logger: new MemoryLogger() })
    for (const day of [-3, -2, -1])
      backupDatabase(live, { dir: paths.backupsDir, clock: new FakeClock(NOON + day * DAY), logger: new MemoryLogger() })
    live.close()
    const earlier = [-3, -2, -1].map(copyName)

    for (const day of [1, 2, 3, 4]) {
      expect(() => upgrade(paths, day, [UNIQUE_VALUES(1)])).toThrow(`migration ${BUILT_IN + 1} (later_1) failed and was rolled back`)
      expect(isOpen(paths)).toBe(false)
    }

    expect(copies(paths)).toEqual(earlier)
    expect(schemaVersion(upgrade(paths, 0, []).db)).toBe(BUILT_IN)
  })

  test("when one migration went in before another failed, keeps the copy from before the first and prunes nothing", () => {
    const paths = preparedPaths(tempDir())
    existingStore(paths, { first: "same", second: "same" })
    const live = openDatabase({ file: paths.dbFile, vecExtensionPath: null, logger: new MemoryLogger() })
    for (const day of [-3, -2, -1])
      backupDatabase(live, { dir: paths.backupsDir, clock: new FakeClock(NOON + day * DAY), logger: new MemoryLogger() })
    live.close()

    expect(() => upgrade(paths, 1, [ADD_NOTE, UNIQUE_VALUES(2)])).toThrow(/later_2\) failed and was rolled back/)
    const afterTheFirstTry = copies(paths)
    // The retries find the first migration in and only the failing one pending: they change nothing, so they keep nothing.
    expect(() => upgrade(paths, 2, [ADD_NOTE, UNIQUE_VALUES(2)])).toThrow(/later_2\) failed and was rolled back/)
    expect(() => upgrade(paths, 3, [ADD_NOTE, UNIQUE_VALUES(2)])).toThrow(/later_2\) failed and was rolled back/)

    expect(afterTheFirstTry).toEqual([-3, -2, -1, 1].map(copyName))
    expect(copies(paths)).toEqual(afterTheFirstTry)
    const beforeTheFirst = closing(
      openDatabase({ file: path.join(paths.backupsDir, copyName(1)), vecExtensionPath: null, logger: new MemoryLogger() })
    )
    expect(schemaVersion(beforeTheFirst)).toBe(BUILT_IN)
  })
})
