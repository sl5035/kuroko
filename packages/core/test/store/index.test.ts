import fs from "node:fs"
import path from "node:path"
import { describe, expect, test } from "vitest"
import { z } from "zod"
import { homePaths, type HomePaths } from "../../src/platform/paths"
import {
  backupDatabase,
  type Db,
  migrate,
  type Migration,
  MIGRATIONS,
  openDatabase,
  openStore,
  readBackupState,
  readSetting,
  schemaVersion,
  writeSetting
} from "../../src/store"
import { copyBeforeMigrating } from "../../src/store/backup"
import { FakeClock, MemoryLogger } from "../../src/testing/index"
import { filesHolding, startProcess, temporary } from "../platform/support"
import { insert } from "./migrations/support"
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

    expect(() => upgrade(paths, 1, [ADD_NOTE])).toThrow(`a copy named ${copyName(1)} is already in the backups folder`)

    expect(copies(paths)).toEqual([copyName(1)])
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

// The copy taken before a migration that erases holds what it took, as a backup taken before a deletion does.
describe("openStore and the erasures the backups owe a fresh copy for", () => {
  const RECORD_AT = MIGRATIONS.findIndex((migration) => migration.name === "backup_state") + 1

  test("marks the migration that brings the record as an erasure, at the clock's time, over a database of the schema before it", () => {
    const paths = preparedPaths(tempDir())
    const older = openDatabase({ file: paths.dbFile, vecExtensionPath: null, logger: new MemoryLogger() })
    migrate(older, MIGRATIONS.slice(0, RECORD_AT - 1), { logger: new MemoryLogger() })
    older.close()
    const at = new Date(NOON).toISOString()

    // Up to that migration alone: a later one that erases is marked too.
    const migrations = MIGRATIONS.slice(0, RECORD_AT)
    const db = closing(openStore({ paths, clock: new FakeClock(NOON), logger: new MemoryLogger(), vecExtensionPath: null, migrations }))

    expect(readBackupState(db)).toEqual({ startedAt: at, erasures: 1, rewrittenThrough: 0, erasedAt: at, owedSince: at })
  })

  test("writes no record for a new database, which held nothing to erase", () => {
    const db = closing(
      openStore({ paths: preparedPaths(tempDir()), clock: new FakeClock(NOON), logger: new MemoryLogger(), vecExtensionPath: null })
    )

    expect(readBackupState(db)).toBeUndefined()
  })

  test("marks each later migration that erases, and none that does not", () => {
    const paths = preparedPaths(tempDir())
    existingStore(paths, {})
    const at = new Date(NOON + DAY).toISOString()

    const { db } = upgrade(paths, 1, [ADD_NOTE, { ...ADD_OWNER, erases: true }, ADD_PINNED, { ...ADD_SEEN, erases: true }])

    expect(readBackupState(db)).toEqual({ startedAt: at, erasures: 2, rewrittenThrough: 0, erasedAt: at, owedSince: at })
  })
})

// A hash tells whether a guess at a short text is right, so a start that takes the hashes out of the log leaves them in no file.
describe("openStore on a database of a build that kept the hash of a content it had erased", () => {
  const ERASED_HASH = "c0ffee".repeat(10)
  const REMOVAL_HASH = "decade".repeat(10)
  const KEPT_HASH = "facade".repeat(10)
  // Every schema from the one that brought the event log to the last under which the log kept such a hash.
  const OLDER_SCHEMAS = [2, 3, 4, 5]
  const HASHES = "SELECT seq, content_hash, payload_json IS NULL AS erased FROM source_event ORDER BY seq"
  const CLEARED = [
    { seq: 1, content_hash: KEPT_HASH, erased: 0 },
    { seq: 2, content_hash: "", erased: 1 },
    { seq: 3, content_hash: "", erased: 1 }
  ]

  /**
   * A data folder as a build with the first `version` migrations left it. Its log holds a message with its content, an older
   * one whose content that build erased, keeping its hash, and the removal that erased it, which was given a hash as well.
   */
  function folderWithErasedContent(version: number): HomePaths {
    const paths = preparedPaths(tempDir())
    const db = openDatabase({ file: paths.dbFile, vecExtensionPath: null, logger: new MemoryLogger() })
    migrate(db, MIGRATIONS.slice(0, version), { logger: new MemoryLogger() })
    const at = new Date(NOON - DAY).toISOString()
    insert(db, "source_account", {
      id: "acct-work",
      source: "fixture",
      label: "Made up",
      config_json: "{}",
      status: "connected",
      created_at: at
    })
    const event = {
      account_id: "acct-work",
      source: "slack",
      kind: "message",
      via: "poll",
      occurred_at: at,
      received_at: at,
      visibility: "public"
    }
    const kept = { event_id: "event-1", object_id: "m1", source_version: "v1", op: "upsert", content_hash: KEPT_HASH }
    insert(db, "source_event", { ...event, ...kept, payload_json: '{"text":"The rollout starts on Monday."}' })
    const erased = { event_id: "event-2", object_id: "m0", source_version: "v1", op: "upsert", content_hash: ERASED_HASH }
    insert(db, "source_event", { ...event, ...erased, payload_json: null })
    const removal = { event_id: "event-3", object_id: "m0", source_version: "v2", op: "tombstone", content_hash: REMOVAL_HASH }
    insert(db, "source_event", { ...event, ...removal, payload_json: null })
    db.close()
    return paths
  }

  function holding(paths: HomePaths): string[][] {
    return [ERASED_HASH, REMOVAL_HASH].map((hash) => filesHolding(paths.home, hash))
  }

  function backup(paths: HomePaths, day: number): Db {
    return closing(openDatabase({ file: path.join(paths.backupsDir, copyName(day)), vecExtensionPath: null, logger: new MemoryLogger() }))
  }

  test.each(OLDER_SCHEMAS)("clears those hashes before it copies a database of schema %i, and leaves them in no file", (version) => {
    const paths = folderWithErasedContent(version)
    const before = holding(paths)
    const logger = new MemoryLogger()

    const db = closing(openStore({ paths, clock: new FakeClock(NOON), logger, vecExtensionPath: null }))

    expect(before).toEqual([["db/kuroko.db"], ["db/kuroko.db"]])
    // Read as the start left them, with no checkpoint of the test's own: the database's file, its log and the backup.
    expect(holding(paths)).toEqual([[], []])
    expect(filesHolding(paths.home, KEPT_HASH)).toEqual([`backups/${copyName(0)}`, "db/kuroko.db"])
    expect(db.all(HASHES)).toEqual(CLEARED)
    expect(
      logger.records.filter((record) => record.event !== "migration_applied").map(({ level, event, fields }) => [level, event, fields])
    ).toEqual([["info", "erased_hashes_cleared", { events: 2 }]])
  })

  test.each(OLDER_SCHEMAS)("leaves the copy of a database of schema %i as that build's database, under the rule its log had", (version) => {
    const paths = folderWithErasedContent(version)

    closing(openStore({ paths, clock: new FakeClock(NOON), logger: new MemoryLogger(), vecExtensionPath: null }))

    const copy = backup(paths, 0)
    expect(schemaVersion(copy)).toBe(version)
    expect(copy.all(HASHES)).toEqual(CLEARED)
    expect(copy.all("SELECT payload_json FROM source_event WHERE seq = 1")).toEqual([
      { payload_json: '{"text":"The rollout starts on Monday."}' }
    ])
    // That build's log let no hash go, not even with the content it was of.
    expect(() => copy.run("UPDATE source_event SET payload_json = NULL, content_hash = '' WHERE seq = 1")).toThrow(
      "source_event is append-only: an update may only erase a payload"
    )
    expect(copy.all("PRAGMA integrity_check")).toEqual([{ integrity_check: "ok" }])
  })

  test("clears them in the backups it keeps from earlier upgrades too, which stay the databases they were", () => {
    const paths = folderWithErasedContent(5)
    const live = openDatabase({ file: paths.dbFile, vecExtensionPath: null, logger: new MemoryLogger() })
    for (const day of [-2, -1])
      backupDatabase(live, { dir: paths.backupsDir, clock: new FakeClock(NOON + day * DAY), logger: new MemoryLogger() })
    live.close()
    const before = holding(paths)

    closing(openStore({ paths, clock: new FakeClock(NOON), logger: new MemoryLogger(), vecExtensionPath: null }))

    const everywhere = [`backups/${copyName(-2)}`, `backups/${copyName(-1)}`, "db/kuroko.db"]
    expect(before).toEqual([everywhere, everywhere])
    expect(holding(paths)).toEqual([[], []])
    expect(filesHolding(paths.home, KEPT_HASH)).toEqual([
      `backups/${copyName(-2)}`,
      `backups/${copyName(-1)}`,
      `backups/${copyName(0)}`,
      "db/kuroko.db"
    ])
    // Nothing is left beside a backup that was opened to be cleared.
    expect(copies(paths)).toEqual([-2, -1, 0].map(copyName))
    for (const day of [-2, -1]) {
      const earlier = backup(paths, day)
      expect([schemaVersion(earlier), earlier.all(HASHES), fileMode(earlier.file)]).toEqual([5, CLEARED, "600"])
      expect(earlier.all("PRAGMA integrity_check")).toEqual([{ integrity_check: "ok" }])
    }
  })

  test("starts all the same when a backup cannot be opened, leaves that file as it is, and logs which it was", () => {
    const paths = folderWithErasedContent(5)
    fs.mkdirSync(paths.backupsDir)
    fs.writeFileSync(path.join(paths.backupsDir, copyName(-1)), "no database at all")
    const logger = new MemoryLogger()

    const db = closing(openStore({ paths, clock: new FakeClock(NOON), logger, vecExtensionPath: null }))

    expect(schemaVersion(db)).toBe(BUILT_IN)
    expect(fs.readFileSync(path.join(paths.backupsDir, copyName(-1)), "utf8")).toBe("no database at all")
    expect(logger.records.filter((record) => record.level === "warn").map((record) => [record.event, record.fields.file])).toEqual([
      ["backup_hashes_not_cleared", copyName(-1)]
    ])
  })

  test("starts all the same while another program reads the database, which keeps the log from being emptied, and says so", () => {
    const paths = folderWithErasedContent(5)
    const reader = closing(openDatabase({ file: paths.dbFile, vecExtensionPath: null, logger: new MemoryLogger() }))
    // A reader in the middle of its transaction holds the log from where it began to read.
    reader.exec("BEGIN")
    reader.get("SELECT count(*) AS stored FROM source_event")
    const logger = new MemoryLogger()

    const db = closing(openStore({ paths, clock: new FakeClock(NOON), logger, vecExtensionPath: null }))
    reader.exec("COMMIT")

    expect([schemaVersion(db), db.all(HASHES)]).toEqual([BUILT_IN, CLEARED])
    expect(holding(paths).map((files) => files.filter((file) => file.startsWith("backups/")))).toEqual([[], []])
    expect(logger.records.filter((record) => record.level === "warn").map(({ scope, event, fields }) => [scope, event, fields])).toEqual([
      ["store", "log_not_emptied_after_migration", {}]
    ])
  })

  test("a migration that fails after the hashes went leaves the database at its schema, under the rule its log had", () => {
    const paths = folderWithErasedContent(5)
    const failing: Migration = { version: 6, name: "failing", sql: "CREATE TABLE settings (key TEXT)" }

    expect(() =>
      openStore({
        paths,
        clock: new FakeClock(NOON),
        logger: new MemoryLogger(),
        vecExtensionPath: null,
        migrations: [...MIGRATIONS.slice(0, 5), failing]
      })
    ).toThrow("migration 6 (failing) failed and was rolled back")

    expect(holding(paths)).toEqual([[], []])
    expect(copies(paths)).toEqual([])
    const db = closing(openDatabase({ file: paths.dbFile, vecExtensionPath: null, logger: new MemoryLogger() }))
    expect([schemaVersion(db), db.all(HASHES)]).toEqual([5, CLEARED])
    expect(() => db.run("UPDATE source_event SET payload_json = NULL, content_hash = '' WHERE seq = 1")).toThrow(
      "source_event is append-only: an update may only erase a payload"
    )
  })
})

describe("openStore on a data folder where a start was cut short behind its copy", () => {
  /** The store at this build's schema, and the copy a start on the given day took before migrating it and never settled. */
  function leftBehindItsCopy(day: number): { paths: HomePaths; live: Db } {
    const paths = preparedPaths(tempDir())
    existingStore(paths, { language: "English" })
    const live = closing(openDatabase({ file: paths.dbFile, vecExtensionPath: null, logger: new MemoryLogger() }))
    copyBeforeMigrating(live, BUILT_IN, { dir: paths.backupsDir, clock: new FakeClock(NOON + day * DAY), logger: new MemoryLogger() })
    return { paths, live }
  }

  test("deletes the copy when the schema never moved on from it, whether or not a migration is pending now", () => {
    const pending = leftBehindItsCopy(1)
    const none = leftBehindItsCopy(1)
    const left = [copies(pending.paths), copies(none.paths)]

    upgrade(pending.paths, 2, [ADD_NOTE])
    upgrade(none.paths, 2, [])

    expect(left).toEqual([[`${copyName(1)}.unused-${BUILT_IN}`], [`${copyName(1)}.unused-${BUILT_IN}`]])
    expect(copies(pending.paths)).toEqual([copyName(2)])
    expect(copies(none.paths)).toEqual([])
  })

  test("keeps the copy as the backup from before the migrations that went in, under the name of the moment it was taken", () => {
    const { paths, live } = leftBehindItsCopy(1)
    // The first of two migrations went in before the start was cut short.
    migrate(live, [...MIGRATIONS, ADD_NOTE], { logger: new MemoryLogger() })

    const { db } = upgrade(paths, 2, [ADD_NOTE, ADD_OWNER])

    expect(copies(paths)).toEqual([copyName(1), copyName(2)])
    const versions = [1, 2].map((day) =>
      schemaVersion(
        closing(openDatabase({ file: path.join(paths.backupsDir, copyName(day)), vecExtensionPath: null, logger: new MemoryLogger() }))
      )
    )
    expect(versions).toEqual([BUILT_IN, BUILT_IN + 1])
    expect(schemaVersion(db)).toBe(BUILT_IN + 2)
  })

  test("starts all the same when the copy cannot be settled, and logs which it was", () => {
    const paths = preparedPaths(tempDir())
    existingStore(paths, {})
    const stuck = `${copyName(1)}.unused-${BUILT_IN}`
    // A folder under the copy's name: removing a file there fails, as it does for one its owner has locked.
    fs.mkdirSync(path.join(paths.backupsDir, stuck), { recursive: true })

    const { db, logger } = upgrade(paths, 2, [ADD_NOTE])

    expect(schemaVersion(db)).toBe(BUILT_IN + 1)
    expect(copies(paths)).toEqual([stuck, copyName(2)])
    expect(logger.records.map((record) => [record.level, record.event, record.fields.file])).toEqual([
      ["warn", "unused_copy_not_settled", stuck],
      ["info", "migration_applied", undefined]
    ])
  })
})

describe("openStore after starts that were killed while they migrated", () => {
  /**
   * Starts a process that opens the store as a build with one more migration would, on the given day, and kills it once
   * its copy is whole. Returns the signal that ended the process.
   */
  async function killedBehindItsCopy(paths: HomePaths, day: number): Promise<string | null> {
    const before = copies(paths)
    const child = startProcess("test/store/upgrade-store.ts", [temporary(paths.home), String(NOON + day * DAY)])
    const ended = new Promise((resolve) => child.once("close", resolve))
    while (child.exitCode === null && child.signalCode === null) {
      const names = await fs.promises.readdir(paths.backupsDir)
      if (names.some((name) => !before.includes(name)) && names.every((name) => !name.includes(".partial"))) break
    }
    child.kill("SIGKILL")
    await ended
    return child.signalCode
  }

  // Starting a process takes a moment, and on a busy machine longer than a test usually gets.
  test(
    "leave one copy between them, which is no backup: the next start clears it away, and the earlier backups keep their places",
    { timeout: 60_000 },
    async () => {
      const paths = preparedPaths(tempDir())
      existingStore(paths, { language: "English" })
      const live = closing(openDatabase({ file: paths.dbFile, vecExtensionPath: null, logger: new MemoryLogger() }))
      for (const day of [-3, -2, -1])
        backupDatabase(live, { dir: paths.backupsDir, clock: new FakeClock(NOON + day * DAY), logger: new MemoryLogger() })
      // Held while the processes run: each takes its copy and then waits for this lock, which its migration needs.
      live.exec("BEGIN IMMEDIATE")

      const signals = [await killedBehindItsCopy(paths, 1), await killedBehindItsCopy(paths, 2), await killedBehindItsCopy(paths, 3)]
      const left = copies(paths)
      live.exec("ROLLBACK")
      const { db } = upgrade(paths, 4, [ADD_NOTE])

      expect(signals).toEqual(["SIGKILL", "SIGKILL", "SIGKILL"])
      expect(left).toEqual([...[-3, -2, -1].map(copyName), `${copyName(3)}.unused-${BUILT_IN}`])
      expect(copies(paths)).toEqual([-2, -1, 4].map(copyName))
      expect(schemaVersion(db)).toBe(BUILT_IN + 1)
      expect(db.all("SELECT * FROM settings")).toEqual([{ key: "language", value_json: '"English"', note: null }])
    }
  )
})
