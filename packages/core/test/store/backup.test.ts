import fs from "node:fs"
import path from "node:path"
import { DatabaseSync } from "node:sqlite"
import { describe, expect, test } from "vitest"
import {
  backupDatabase,
  backupTakenAt,
  checkCopy,
  CopyAbandonedError,
  copyBeforeMigrating,
  immutableUrl,
  keepOnly,
  keepOnlyOwn,
  newestBackup,
  placeCopy,
  pruneBackups,
  settleCopy,
  settleUnusedCopies,
  takeBackup
} from "../../src/store/backup"
import { openDatabase, type Db } from "../../src/store/database"
import { FakeClock, MemoryLogger } from "../../src/testing/index"
import { chunkOf, embedded, openVectorBench, wordIndex } from "../index/support"
import { exfatDisk } from "../platform/support"
import { closing, fileMode, tempDir } from "./support"

const NOON = Date.UTC(2026, 11, 4, 12)
const HOUR = 3_600_000
const INSERT = "INSERT INTO note (body) VALUES (?)"
const PROBE = "INSERT INTO probe (kind, body) VALUES (?, ?)"
const ORDINARY_TABLES = "SELECT name FROM sqlite_schema WHERE type = 'table' AND rootpage > 0 ORDER BY name"
const NOT_MACOS = process.platform !== "darwin"
// Making a disk image, mounting it and putting it away takes seconds on a busy Mac.
const MOUNTING = { timeout: 60_000 }

function open(file: string): Db {
  return closing(openDatabase({ file, vecExtensionPath: null, logger: new MemoryLogger() }))
}

/** Gives the loop its turn and says to go on until its call numbered `stopAt` (the first is 1); `asked` counts its calls. */
function turnsUntil(clock: FakeClock, stopAt?: number): { between: () => Promise<boolean>; asked: () => number } {
  let asked = 0
  return {
    between: async () => {
      await clock.turn()
      asked += 1
      return asked !== stopAt
    },
    asked: () => asked
  }
}

/** The rows a statement reads from a copy opened as its check opens it: read-only, and with nothing written beside it. */
function readCopy(file: string, sql: string): Record<string, unknown>[] {
  const copy = new DatabaseSync(immutableUrl(file), { readOnly: true })
  try {
    return copy.prepare(sql).all()
  } finally {
    copy.close()
  }
}

/** A database of tables `a` and `b`, and a full-text index `f` whose content is `a`'s, as the store's own indexes keep theirs. */
function openWithIndex(dir: string): Db {
  const db = open(path.join(dir, "kuroko.db"))
  db.exec("CREATE TABLE a (x TEXT); CREATE TABLE b (y TEXT); CREATE VIRTUAL TABLE f USING fts5(x, content='a', content_rowid='rowid')")
  db.run("INSERT INTO a (x) VALUES (?)", "alpha bravo")
  db.run("INSERT INTO f (rowid, x) VALUES (1, ?)", "alpha bravo")
  return db
}

/**
 * A closed database file whose root page of `name` holds zeros, `backup()` copying such a page as it is: of the index `a_v` on
 * the table `a`, or of the table `b`. Page N begins at byte (N − 1) × the page size.
 */
function zeroedAtRootOf(name: "a_v" | "b"): string {
  const file = path.join(tempDir(), "kuroko.db")
  const db = open(file)
  db.exec("CREATE TABLE a (v TEXT) STRICT; CREATE INDEX a_v ON a (v); CREATE TABLE b (v TEXT) STRICT")
  db.transaction(() => {
    for (let row = 0; row < 2_000; row += 1) db.run("INSERT INTO a (v) VALUES (?)", `value ${row} ${"x".repeat(40)}`)
  })
  const root = db.get<{ rootpage: number }>("SELECT rootpage FROM sqlite_schema WHERE name = ?", name)?.rootpage
  const pageSize = db.get<{ page_size: number }>("PRAGMA page_size")?.page_size
  db.close()
  if (root === undefined || pageSize === undefined) throw new Error(`the database has no ${name}`)
  const handle = fs.openSync(file, "r+")
  try {
    fs.writeSync(handle, Buffer.alloc(pageSize), 0, pageSize, (root - 1) * pageSize)
  } finally {
    fs.closeSync(handle)
  }
  return file
}

function openWithNotes(dir: string): Db {
  const db = open(path.join(dir, "kuroko.db"))
  db.exec("CREATE TABLE note (body TEXT) STRICT")
  db.run(INSERT, "first")
  db.run(INSERT, "second")
  return db
}

function bodies(db: Db): string[] {
  return db.all<{ body: string }>("SELECT body FROM note ORDER BY rowid").map((row) => row.body)
}

/** The name a copy taken so many hours after noon gets. */
function copyName(hours: number): string {
  return `kuroko-2026-12-04T${12 + hours}-00-00-000Z.db`
}

/** The names in a folder, without the `._<name>` files in which macOS keeps each file's extended attributes on such a disk. */
function namesIn(folder: string): string[] {
  return fs
    .readdirSync(folder)
    .filter((name) => !name.startsWith("._"))
    .sort()
}

describe("backupDatabase", () => {
  test("writes a copy that another connection can read, with the rows as they were", () => {
    const dir = tempDir()
    const db = openWithNotes(dir)

    const copyFile = backupDatabase(db, { dir: path.join(dir, "backups"), clock: new FakeClock(NOON), logger: new MemoryLogger() })
    db.run(INSERT, "written after the backup")

    expect(bodies(open(copyFile))).toEqual(["first", "second"])
    expect(bodies(db)).toEqual(["first", "second", "written after the backup"])
  })

  test("names the copy after the clock's time in UTC, and leaves nothing else in the folder", () => {
    const dir = tempDir()
    const backups = path.join(dir, "backups")
    const db = openWithNotes(dir)
    const clock = new FakeClock(Date.UTC(2026, 11, 4, 9, 5, 7, 42))

    const copyFile = backupDatabase(db, { dir: backups, clock, logger: new MemoryLogger() })

    expect(copyFile).toBe(path.join(backups, "kuroko-2026-12-04T09-05-07-042Z.db"))
    expect(fs.readdirSync(backups)).toEqual(["kuroko-2026-12-04T09-05-07-042Z.db"])
  })

  test("makes the folder and the copy for the owner only", () => {
    const dir = tempDir()
    const backups = path.join(dir, "nested", "backups")
    const db = openWithNotes(dir)

    const copyFile = backupDatabase(db, { dir: backups, clock: new FakeClock(NOON), logger: new MemoryLogger() })

    expect([path.join(dir, "nested"), backups, copyFile].map(fileMode)).toEqual(["700", "700", "600"])
  })

  test("deletes nothing: copies pile up until they are pruned", () => {
    const dir = tempDir()
    const backups = path.join(dir, "backups")
    const db = openWithNotes(dir)

    for (const hours of [0, 1, 2, 3])
      backupDatabase(db, { dir: backups, clock: new FakeClock(NOON + hours * HOUR), logger: new MemoryLogger() })

    expect(fs.readdirSync(backups).sort()).toEqual([0, 1, 2, 3].map(copyName))
  })

  test("refuses to replace a copy taken at the same instant, and leaves that copy as the only file", () => {
    const dir = tempDir()
    const backups = path.join(dir, "backups")
    const db = openWithNotes(dir)
    const copyFile = backupDatabase(db, { dir: backups, clock: new FakeClock(NOON), logger: new MemoryLogger() })
    db.run(INSERT, "written after the backup")

    expect(() => backupDatabase(db, { dir: backups, clock: new FakeClock(NOON), logger: new MemoryLogger() })).toThrow(/EEXIST/)

    expect(fs.readdirSync(backups)).toEqual([copyName(0)])
    expect(bodies(open(copyFile))).toEqual(["first", "second"])
  })

  test("leaves no file behind when the copy fails", () => {
    const dir = tempDir()
    const backups = path.join(dir, "backups")
    const db = openWithNotes(dir)

    expect(() =>
      db.transaction(() => backupDatabase(db, { dir: backups, clock: new FakeClock(NOON), logger: new MemoryLogger() }))
    ).toThrow(/VACUUM/)

    expect(fs.readdirSync(backups)).toEqual([])
  })

  test("clears away what an interrupted backup left: the unfinished copy and its journal, and nothing else", () => {
    const dir = tempDir()
    const backups = path.join(dir, "backups")
    const db = openWithNotes(dir)
    fs.mkdirSync(backups)
    const unfinished = `${copyName(-2)}.partial`
    for (const name of [unfinished, `${unfinished}-journal`, "notes.partial", "kuroko-copied-by-hand.db"]) {
      fs.writeFileSync(path.join(backups, name), "left behind")
    }

    backupDatabase(db, { dir: backups, clock: new FakeClock(NOON), logger: new MemoryLogger() })

    expect(fs.readdirSync(backups).sort()).toEqual([copyName(0), "kuroko-copied-by-hand.db", "notes.partial"])
  })

  test("still writes its copy when what an interrupted backup left cannot be cleared away, and logs what stayed", () => {
    const dir = tempDir()
    const backups = path.join(dir, "backups")
    const db = openWithNotes(dir)
    const stuck = `${copyName(-2)}.partial`
    // A folder under the unfinished copy's name: removing a file there fails, as it does for one its owner has locked.
    fs.mkdirSync(path.join(backups, stuck), { recursive: true })
    const logger = new MemoryLogger()

    const copyFile = backupDatabase(db, { dir: backups, clock: new FakeClock(NOON), logger })

    expect(fs.readdirSync(backups).sort()).toEqual([stuck, copyName(0)].sort())
    expect(fs.existsSync(copyFile)).toBe(true)
    expect(logger.records).toEqual([
      {
        level: "warn",
        scope: "store",
        event: "backup_file_not_removed",
        fields: { file: stuck, error: "SystemError", code: "ERR_FS_EISDIR" }
      }
    ])
  })
})

describe("copyBeforeMigrating", () => {
  test("writes a whole copy for its owner only, under a name that tells the schema version it holds and is no backup's", () => {
    const dir = tempDir()
    const backups = path.join(dir, "backups")
    const db = openWithNotes(dir)

    const copy = copyBeforeMigrating(db, 7, { dir: backups, clock: new FakeClock(NOON), logger: new MemoryLogger() })
    db.run(INSERT, "written after the copy")

    expect(copy).toEqual({ file: path.join(backups, `${copyName(0)}.unused-7`), backup: path.join(backups, copyName(0)), version: 7 })
    expect(fs.readdirSync(backups)).toEqual([`${copyName(0)}.unused-7`])
    expect([backups, copy.file].map(fileMode)).toEqual(["700", "600"])
    expect(bodies(open(copy.file))).toEqual(["first", "second"])
  })

  test("refuses when a backup taken at the same instant has the name the copy would get, and writes nothing", () => {
    const dir = tempDir()
    const backups = path.join(dir, "backups")
    const db = openWithNotes(dir)
    backupDatabase(db, { dir: backups, clock: new FakeClock(NOON), logger: new MemoryLogger() })

    expect(() => copyBeforeMigrating(db, 7, { dir: backups, clock: new FakeClock(NOON), logger: new MemoryLogger() })).toThrow(
      `a copy named ${copyName(0)} is already in the backups folder`
    )

    expect(fs.readdirSync(backups)).toEqual([copyName(0)])
  })

  test("clears away what an interrupted backup left, as a backup does", () => {
    const dir = tempDir()
    const backups = path.join(dir, "backups")
    const db = openWithNotes(dir)
    fs.mkdirSync(backups)
    fs.writeFileSync(path.join(backups, `${copyName(-2)}.partial`), "left behind")

    copyBeforeMigrating(db, 7, { dir: backups, clock: new FakeClock(NOON), logger: new MemoryLogger() })

    expect(fs.readdirSync(backups)).toEqual([`${copyName(0)}.unused-7`])
  })
})

describe("settleCopy", () => {
  /** A backups folder that holds a backup from an hour before noon, and a copy taken at noon before a migration from version 7. */
  function folderWithCopy() {
    const dir = tempDir()
    const backups = path.join(dir, "backups")
    const db = openWithNotes(dir)
    backupDatabase(db, { dir: backups, clock: new FakeClock(NOON - HOUR), logger: new MemoryLogger() })
    const copy = copyBeforeMigrating(db, 7, { dir: backups, clock: new FakeClock(NOON), logger: new MemoryLogger() })
    return { backups, copy }
  }

  test("deletes a copy whose schema version the database still has, and nothing else", () => {
    const { backups, copy } = folderWithCopy()

    expect(settleCopy(copy, 7)).toBeUndefined()

    expect(fs.readdirSync(backups)).toEqual([copyName(-1)])
  })

  test("makes a backup of a copy the schema has moved on from, named after the moment it was taken", () => {
    const { backups, copy } = folderWithCopy()

    expect(settleCopy(copy, 8)).toBe(path.join(backups, copyName(0)))

    expect(fs.readdirSync(backups).sort()).toEqual([copyName(-1), copyName(0)])
    expect(fileMode(path.join(backups, copyName(0)))).toBe("600")
    expect(bodies(open(path.join(backups, copyName(0))))).toEqual(["first", "second"])
  })
})

describe("settleUnusedCopies", () => {
  test("settles each copy that was left unused by the version it holds, and touches no other file", () => {
    const dir = tempDir()
    const backups = path.join(dir, "backups")
    const db = openWithNotes(dir)
    backupDatabase(db, { dir: backups, clock: new FakeClock(NOON - 2 * HOUR), logger: new MemoryLogger() })
    copyBeforeMigrating(db, 6, { dir: backups, clock: new FakeClock(NOON - HOUR), logger: new MemoryLogger() })
    copyBeforeMigrating(db, 7, { dir: backups, clock: new FakeClock(NOON), logger: new MemoryLogger() })
    const others = [
      `${copyName(1)}.partial`,
      "kuroko-copied-by-hand.db.unused-7",
      `${copyName(1)}.unused-seven`,
      `${copyName(1)}.unused-7.txt`
    ]
    for (const name of others) fs.writeFileSync(path.join(backups, name), "not a copy left unused")
    const logger = new MemoryLogger()

    settleUnusedCopies(backups, 7, logger)

    expect(fs.readdirSync(backups).sort()).toEqual([copyName(-2), copyName(-1), ...others].sort())
    expect(logger.records).toEqual([])
  })

  test("does nothing in a folder that is not there, and does not make it", () => {
    const backups = path.join(tempDir(), "backups")

    settleUnusedCopies(backups, 7, new MemoryLogger())

    expect(fs.existsSync(backups)).toBe(false)
  })

  test("logs a copy it cannot settle by its name and goes on to settle the others", () => {
    const dir = tempDir()
    const backups = path.join(dir, "backups")
    const db = openWithNotes(dir)
    // A folder under a copy's name: removing a file there fails, as it does for a copy its owner has locked.
    fs.mkdirSync(path.join(backups, `${copyName(-2)}.unused-7`), { recursive: true })
    copyBeforeMigrating(db, 7, { dir: backups, clock: new FakeClock(NOON - HOUR), logger: new MemoryLogger() })
    const logger = new MemoryLogger()

    expect(() => settleUnusedCopies(backups, 7, logger)).not.toThrow()

    expect(fs.readdirSync(backups)).toEqual([`${copyName(-2)}.unused-7`])
    expect(logger.records).toEqual([
      {
        level: "warn",
        scope: "store",
        event: "unused_copy_not_settled",
        fields: { file: `${copyName(-2)}.unused-7`, error: "SystemError", code: "ERR_FS_EISDIR" }
      }
    ])
  })
})

describe("pruneBackups", () => {
  /** A backups folder holding a copy for each of the hours, and the path of the newest. */
  function backupsFolder(hours: number[]): { backups: string; newest: string } {
    const dir = tempDir()
    const backups = path.join(dir, "backups")
    const db = openWithNotes(dir)
    const files = hours.map((hour) =>
      backupDatabase(db, { dir: backups, clock: new FakeClock(NOON + hour * HOUR), logger: new MemoryLogger() })
    )
    return { backups, newest: files.at(-1) ?? "" }
  }

  test("deletes the oldest copies beyond keep and nothing else", () => {
    const { backups, newest } = backupsFolder([0, 1, 2, 3])
    fs.writeFileSync(path.join(backups, "notes.txt"), "not a backup")
    fs.writeFileSync(path.join(backups, "kuroko-copied-by-hand.db"), "not one of ours")
    const logger = new MemoryLogger()

    pruneBackups({ dir: backups, keep: 2, newest, logger })

    expect(fs.readdirSync(backups).sort()).toEqual([copyName(2), copyName(3), "kuroko-copied-by-hand.db", "notes.txt"])
    expect(logger.records).toEqual([])
  })

  test("deletes nothing while the folder holds no more copies than keep", () => {
    const { backups, newest } = backupsFolder([0, 1, 2])

    pruneBackups({ dir: backups, keep: 3, newest, logger: new MemoryLogger() })

    expect(fs.readdirSync(backups).sort()).toEqual([0, 1, 2].map(copyName))
  })

  test("never deletes the newest copy, even when the clock went backwards and its name sorts first", () => {
    const { backups, newest } = backupsFolder([2, 1, 0])

    pruneBackups({ dir: backups, keep: 2, newest, logger: new MemoryLogger() })

    expect(path.basename(newest)).toBe(copyName(0))
    expect(fs.readdirSync(backups).sort()).toEqual([copyName(0), copyName(2)])
  })

  test("does not count an unfinished copy as a copy, so it never takes a finished one's place", () => {
    const { backups, newest } = backupsFolder([0, 1])
    fs.writeFileSync(path.join(backups, `${copyName(3)}.partial`), "cut short")

    pruneBackups({ dir: backups, keep: 2, newest, logger: new MemoryLogger() })

    expect(fs.readdirSync(backups).sort()).toEqual([copyName(0), copyName(1), `${copyName(3)}.partial`])
  })

  test("does not count a copy that no migration has moved on from, so it never takes a backup's place nor is deleted as one", () => {
    const { backups, newest } = backupsFolder([0, 1])
    fs.writeFileSync(path.join(backups, `${copyName(-1)}.unused-7`), "taken before a migration")

    pruneBackups({ dir: backups, keep: 2, newest, logger: new MemoryLogger() })

    expect(fs.readdirSync(backups).sort()).toEqual([`${copyName(-1)}.unused-7`, copyName(0), copyName(1)].sort())
  })

  test("logs a copy it cannot delete by its name and goes on to delete the others", () => {
    const { backups, newest } = backupsFolder([2, 3])
    // A folder under a copy's name: removing a file there fails, as it does for a copy its owner has locked.
    fs.mkdirSync(path.join(backups, copyName(0)))
    fs.writeFileSync(path.join(backups, copyName(1)), "an older copy")
    const logger = new MemoryLogger()

    expect(() => pruneBackups({ dir: backups, keep: 2, newest, logger })).not.toThrow()

    expect(fs.readdirSync(backups).sort()).toEqual([copyName(0), copyName(2), copyName(3)])
    expect(logger.records).toEqual([
      {
        level: "warn",
        scope: "store",
        event: "backup_file_not_removed",
        fields: { file: copyName(0), error: "SystemError", code: "ERR_FS_EISDIR" }
      }
    ])
  })
})

describe("takeBackup", () => {
  test("takes a whole copy while the main connection commits and rolls back, and the copy holds no rolled-back row", async () => {
    const dir = tempDir()
    const db = open(path.join(dir, "kuroko.db"))
    db.exec("CREATE TABLE probe (kind TEXT NOT NULL, body TEXT NOT NULL) STRICT")
    db.transaction(() => {
      for (let row = 0; row < 20_000; row += 1) db.run(PROBE, "filled", "x".repeat(500))
    })
    const clock = new FakeClock(NOON)
    // Each in a write transaction of its own on the main connection, as the core's own work writes while a copy is taken.
    const writePair = (): void => {
      db.exec("BEGIN IMMEDIATE")
      db.run(PROBE, "rolledback", "x".repeat(500))
      db.exec("ROLLBACK")
      db.exec("BEGIN IMMEDIATE")
      db.run(PROBE, "committed", "x".repeat(500))
      db.exec("COMMIT")
    }
    let settled = false
    const markSettled = (): void => {
      settled = true
    }

    const copying = takeBackup(db.file, {
      dir: path.join(dir, "backups"),
      clock,
      logger: new MemoryLogger(),
      between: turnsUntil(clock).between
    })
    void copying.then(markSettled, markSettled)
    let pairs = 0
    do {
      writePair()
      pairs += 1
      await clock.turn()
    } while (!settled)
    const copy = await copying

    expect(readCopy(copy, "PRAGMA integrity_check")).toEqual([{ integrity_check: "ok" }])
    expect(readCopy(copy, "SELECT count(*) AS count FROM probe WHERE kind = 'rolledback'")).toEqual([{ count: 0 }])
    expect(pairs).toBeGreaterThan(1)
  })

  test("takes its copy while the main connection holds a write transaction open, and holds none of it", async () => {
    const dir = tempDir()
    const db = openWithNotes(dir)
    const clock = new FakeClock(NOON)
    db.exec("BEGIN IMMEDIATE")
    db.run(INSERT, "written in a transaction still open")

    const copy = await takeBackup(db.file, {
      dir: path.join(dir, "backups"),
      clock,
      logger: new MemoryLogger(),
      between: turnsUntil(clock).between
    })
    db.exec("COMMIT")

    expect(readCopy(copy, "SELECT body FROM note ORDER BY rowid")).toEqual([{ body: "first" }, { body: "second" }])
    expect(bodies(db)).toEqual(["first", "second", "written in a transaction still open"])
  })

  test("gives the copy mode 600 and the folder 700, and leaves nothing else in the folder", async () => {
    const dir = tempDir()
    const backups = path.join(dir, "nested", "backups")
    const db = openWithNotes(dir)
    const clock = new FakeClock(NOON)

    const copy = await takeBackup(db.file, { dir: backups, clock, logger: new MemoryLogger(), between: turnsUntil(clock).between })

    expect([path.join(dir, "nested"), backups, copy].map(fileMode)).toEqual(["700", "700", "600"])
    expect(fs.readdirSync(backups)).toEqual([copyName(0)])
  })

  test("names the copy after the clock in UTC", async () => {
    const dir = tempDir()
    const backups = path.join(dir, "backups")
    const db = openWithNotes(dir)
    const clock = new FakeClock(Date.UTC(2026, 11, 4, 9, 5, 7, 42))

    const copy = await takeBackup(db.file, { dir: backups, clock, logger: new MemoryLogger(), between: turnsUntil(clock).between })

    expect(copy).toBe(path.join(backups, "kuroko-2026-12-04T09-05-07-042Z.db"))
    expect(readCopy(copy, "SELECT body FROM note ORDER BY rowid")).toEqual([{ body: "first" }, { body: "second" }])
  })

  test("refuses to replace a backup taken at the same instant, and leaves that backup as it was", async () => {
    const dir = tempDir()
    const backups = path.join(dir, "backups")
    const db = openWithNotes(dir)
    const clock = new FakeClock(NOON)
    const first = await takeBackup(db.file, { dir: backups, clock, logger: new MemoryLogger(), between: turnsUntil(clock).between })
    const bytes = fs.readFileSync(first)
    db.run(INSERT, "third")

    await expect(
      takeBackup(db.file, { dir: backups, clock, logger: new MemoryLogger(), between: turnsUntil(clock).between })
    ).rejects.toMatchObject({ code: "EEXIST" })

    expect(fs.readdirSync(backups)).toEqual([copyName(0)])
    expect(fs.readFileSync(first).equals(bytes)).toBe(true)
  })

  test.each([
    ["before the check", 1],
    ["at its third table", 4]
  ])("gives a copy up when `between` says so %s, and leaves nothing", async (_when, stopAt) => {
    const dir = tempDir()
    const backups = path.join(dir, "backups")
    const db = openWithIndex(dir)
    const clock = new FakeClock(NOON)
    const turns = turnsUntil(clock, stopAt)

    await expect(takeBackup(db.file, { dir: backups, clock, logger: new MemoryLogger(), between: turns.between })).rejects.toThrow(
      CopyAbandonedError
    )

    expect(turns.asked()).toBe(stopAt)
    expect(fs.readdirSync(backups)).toEqual([])
  })

  test("deletes a copy that fails its check, and says how many tables failed", async () => {
    const source = zeroedAtRootOf("a_v")
    const backups = path.join(tempDir(), "backups")
    const other = path.join(tempDir(), "Kuroko backups")
    const clock = new FakeClock(NOON)
    // The check of the table answers its index's unreadable page with a line, where a table's own root page makes it throw.
    expect(readCopy(source, 'PRAGMA quick_check("a")')).not.toEqual([{ quick_check: "ok" }])

    await expect(
      takeBackup(source, { dir: backups, clock, logger: new MemoryLogger(), between: turnsUntil(clock).between })
    ).rejects.toMatchObject({ name: "CopyCheckFailedError", tables: 1 })
    await expect(placeCopy(source, other, { logger: new MemoryLogger(), between: turnsUntil(clock).between })).rejects.toMatchObject({
      name: "CopyCheckFailedError",
      tables: 1
    })

    expect(fs.readdirSync(backups)).toEqual([])
    expect(fs.readdirSync(other)).toEqual([])
    expect((await checkCopy(source, turnsUntil(clock).between)).map((problem) => problem.table)).toEqual(["a"])
  })

  test("counts a table whose check throws as failed", async () => {
    const source = zeroedAtRootOf("b")
    const backups = path.join(tempDir(), "backups")
    const clock = new FakeClock(NOON)
    expect(() => readCopy(source, 'PRAGMA quick_check("b")')).toThrow("database disk image is malformed")

    await expect(
      takeBackup(source, { dir: backups, clock, logger: new MemoryLogger(), between: turnsUntil(clock).between })
    ).rejects.toMatchObject({ name: "CopyCheckFailedError", tables: 1 })

    expect(fs.readdirSync(backups)).toEqual([])
    expect(await checkCopy(source, turnsUntil(clock).between)).toEqual([{ table: "b", lines: 1 }])
  })

  test("checks each ordinary table, the full-text index's own tables among them, and not the virtual tables themselves", async () => {
    const dir = tempDir()
    const db = openWithIndex(dir)
    const clock = new FakeClock(NOON)
    const turns = turnsUntil(clock)

    await takeBackup(db.file, { dir: path.join(dir, "backups"), clock, logger: new MemoryLogger(), between: turns.between })

    // Once before the check, and before each of a, b, f_config, f_data, f_docsize and f_idx: an index whose content is another
    // table's keeps no f_content.
    expect(turns.asked()).toBe(1 + 6)
  })

  test("checks a copy of the store as migrated, vectors and full-text indexes included, without the vector extension", async () => {
    const { db, clock } = openVectorBench()
    const index = wordIndex(db)
    embedded(db, index, chunkOf("alpha bravo charlie"))
    const tables = db.all<{ name: string }>(ORDINARY_TABLES).map((table) => table.name)
    const turns = turnsUntil(clock)

    await takeBackup(db.file, { dir: path.join(tempDir(), "backups"), clock, logger: new MemoryLogger(), between: turns.between })

    expect(tables).toEqual(expect.arrayContaining(["alias_tri_data", "chunk_fts_data"]))
    expect(tables.some((name) => name.startsWith(`${index.name}_`))).toBe(true)
    expect(turns.asked()).toBe(1 + tables.length)
  })

  test("takes and checks a copy in a folder whose name holds #, % and ?, and places one in such a folder", async () => {
    const dir = path.join(tempDir(), "data #1 at 100% ?")
    fs.mkdirSync(dir)
    const db = openWithNotes(dir)
    const other = path.join(path.dirname(dir), "second #2 at 50% ?")
    const clock = new FakeClock(NOON)

    const copy = await takeBackup(db.file, {
      dir: path.join(dir, "backups"),
      clock,
      logger: new MemoryLogger(),
      between: turnsUntil(clock).between
    })
    const placed = await placeCopy(copy, other, { logger: new MemoryLogger(), between: turnsUntil(clock).between })

    expect([copy, placed]).toEqual([path.join(dir, "backups", copyName(0)), path.join(other, copyName(0))])
    for (const file of [copy, placed]) {
      expect(readCopy(file, "SELECT body FROM note ORDER BY rowid")).toEqual([{ body: "first" }, { body: "second" }])
    }
  })

  test("clears what an interrupted copy left: a partial and its journal, and nothing else", async () => {
    const dir = tempDir()
    const backups = path.join(dir, "backups")
    const db = openWithNotes(dir)
    fs.mkdirSync(backups)
    const unfinished = `${copyName(-2)}.partial`
    for (const name of [unfinished, `${unfinished}-journal`, "notes.partial", "kuroko-copied-by-hand.db"]) {
      fs.writeFileSync(path.join(backups, name), "left behind")
    }
    const clock = new FakeClock(NOON)

    await takeBackup(db.file, { dir: backups, clock, logger: new MemoryLogger(), between: turnsUntil(clock).between })

    expect(fs.readdirSync(backups).sort()).toEqual([copyName(0), "kuroko-copied-by-hand.db", "notes.partial"])
  })
})

describe("placeCopy", () => {
  /** A backup of a database that holds two notes, taken at noon into the backups folder of a folder of its own. */
  function noonBackup(): { dir: string; backup: string; clock: FakeClock } {
    const dir = tempDir()
    const clock = new FakeClock(NOON)
    const backup = backupDatabase(openWithNotes(dir), { dir: path.join(dir, "backups"), clock, logger: new MemoryLogger() })
    return { dir, backup, clock }
  }

  test("puts a backup in another folder under its name, for the owner only, as a copy that passes its check", async () => {
    const { dir, backup, clock } = noonBackup()
    const other = path.join(dir, "Kuroko backups")

    const placed = await placeCopy(backup, other, { logger: new MemoryLogger(), between: turnsUntil(clock).between })

    expect(placed).toBe(path.join(other, copyName(0)))
    expect(fs.readdirSync(other)).toEqual([copyName(0)])
    expect([other, placed].map(fileMode)).toEqual(["700", "600"])
    expect(await checkCopy(placed, turnsUntil(clock).between)).toEqual([])
    expect(readCopy(placed, "SELECT body FROM note ORDER BY rowid")).toEqual([{ body: "first" }, { body: "second" }])
  })

  test("refuses to put a copy in place of a file already under the backup's name, and leaves that file as it was", async () => {
    const { dir, backup, clock } = noonBackup()
    const other = path.join(dir, "Kuroko backups")
    fs.mkdirSync(other)
    fs.writeFileSync(path.join(other, copyName(0)), "already here")

    await expect(placeCopy(backup, other, { logger: new MemoryLogger(), between: turnsUntil(clock).between })).rejects.toMatchObject({
      code: "EEXIST"
    })

    expect(fs.readdirSync(other)).toEqual([copyName(0)])
    expect(fs.readFileSync(path.join(other, copyName(0)), "utf8")).toBe("already here")
  })

  test.each([
    ["before the check", 1],
    ["at its first table", 2]
  ])("leaves nothing in the other folder when it is given up %s", async (_when, stopAt) => {
    const { dir, backup, clock } = noonBackup()
    const other = path.join(dir, "Kuroko backups")
    const turns = turnsUntil(clock, stopAt)

    await expect(placeCopy(backup, other, { logger: new MemoryLogger(), between: turns.between })).rejects.toThrow(CopyAbandonedError)

    expect(turns.asked()).toBe(stopAt)
    expect(fs.readdirSync(other)).toEqual([])
  })

  test("clears what an interrupted copy left in the other folder, and nothing else", async () => {
    const { dir, backup, clock } = noonBackup()
    const other = path.join(dir, "Kuroko backups")
    fs.mkdirSync(other)
    const unfinished = `${copyName(-2)}.partial`
    for (const name of [unfinished, `${unfinished}-journal`, "notes.txt"]) fs.writeFileSync(path.join(other, name), "left behind")

    await placeCopy(backup, other, { logger: new MemoryLogger(), between: turnsUntil(clock).between })

    expect(fs.readdirSync(other).sort()).toEqual([copyName(0), "notes.txt"])
  })

  test("makes no folder but its own: inside a folder that is not there it writes nothing", async () => {
    const { dir, backup, clock } = noonBackup()
    const unmounted = path.join(dir, "a disk that is not mounted")

    await expect(
      placeCopy(backup, path.join(unmounted, "Kuroko backups"), { logger: new MemoryLogger(), between: turnsUntil(clock).between })
    ).rejects.toMatchObject({ code: "ENOENT" })

    expect(fs.existsSync(unmounted)).toBe(false)
  })
})

describe.skipIf(NOT_MACOS)("on a disk that keeps no hard links, as exFAT, the usual format of a disk shared with other systems", () => {
  test("takes, places and writes each copy there under its own name, whole, and leaves nothing unfinished", MOUNTING, async () => {
    const dir = tempDir()
    const db = openWithNotes(dir)
    const clock = new FakeClock(NOON)
    const backup = backupDatabase(db, { dir: path.join(dir, "backups"), clock, logger: new MemoryLogger() })
    const disk = exfatDisk()

    const copies = [
      await takeBackup(db.file, { dir: path.join(disk, "backups"), clock, logger: new MemoryLogger(), between: turnsUntil(clock).between }),
      await placeCopy(backup, path.join(disk, "Kuroko backups"), { logger: new MemoryLogger(), between: turnsUntil(clock).between }),
      backupDatabase(db, { dir: path.join(disk, "written"), clock, logger: new MemoryLogger() })
    ]

    expect(copies).toEqual(["backups", "Kuroko backups", "written"].map((folder) => path.join(disk, folder, copyName(0))))
    for (const copy of copies) {
      expect(namesIn(path.dirname(copy))).toEqual([copyName(0)])
      expect(readCopy(copy, "SELECT body FROM note ORDER BY rowid")).toEqual([{ body: "first" }, { body: "second" }])
    }
  })

  test("refuses to put a copy in place of a backup already under its name there, and leaves that backup as it was", MOUNTING, async () => {
    const dir = tempDir()
    const clock = new FakeClock(NOON)
    const backup = backupDatabase(openWithNotes(dir), { dir: path.join(dir, "backups"), clock, logger: new MemoryLogger() })
    const other = path.join(exfatDisk(), "Kuroko backups")
    fs.mkdirSync(other)
    fs.writeFileSync(path.join(other, copyName(0)), "already here")

    await expect(placeCopy(backup, other, { logger: new MemoryLogger(), between: turnsUntil(clock).between })).rejects.toThrow()

    expect(namesIn(other)).toEqual([copyName(0)])
    expect(fs.readFileSync(path.join(other, copyName(0)), "utf8")).toBe("already here")
  })
})

describe("newestBackup", () => {
  test("is undefined for a folder that is not there, and for one that holds no backup", () => {
    const dir = tempDir()
    fs.writeFileSync(path.join(dir, `${copyName(0)}.partial`), "cut short")

    expect(newestBackup(path.join(dir, "backups"))).toBeUndefined()
    expect(newestBackup(dir)).toBeUndefined()
  })

  test("is the backup whose name says the latest time, past unfinished copies, copies taken before a migration and other files", () => {
    const dir = tempDir()
    const others = [
      `${copyName(3)}.partial`,
      `${copyName(3)}.unused-7`,
      "kuroko-copied-by-hand.db",
      "notes.txt",
      // The form of a backup's name, with a month no clock gives.
      "kuroko-2026-13-01T00-00-00-000Z.db"
    ]
    for (const name of [copyName(0), copyName(2), copyName(1), ...others]) fs.writeFileSync(path.join(dir, name), "")

    expect(newestBackup(dir)).toEqual({ file: path.join(dir, copyName(2)), takenAt: "2026-12-04T14:00:00.000Z" })
  })
})

describe("newestBackup with a time to go by", () => {
  test("passes over a backup named later than that time, as one taken while the clock ran ahead is", () => {
    const dir = tempDir()
    for (const hours of [0, 1, 3]) fs.writeFileSync(path.join(dir, copyName(hours)), "")
    const second = { file: path.join(dir, copyName(1)), takenAt: "2026-12-04T13:00:00.000Z" }

    expect(newestBackup(dir, Date.parse("2026-12-04T14:59:59.999Z"))).toEqual(second)
    expect(newestBackup(dir, Date.parse("2026-12-04T13:00:00.000Z"))).toEqual(second)
    expect(newestBackup(dir, Date.parse("2026-12-04T11:59:59.999Z"))).toBeUndefined()
    expect(newestBackup(dir)?.file).toBe(path.join(dir, copyName(3)))
  })
})

describe("backupTakenAt", () => {
  test("reads the time a backup's name says it was taken", () => {
    expect(backupTakenAt("kuroko-2026-12-04T09-05-07-042Z.db")).toBe("2026-12-04T09:05:07.042Z")
  })

  test.each([
    "kuroko-2026-12-04T09-05-07-042Z.db.partial",
    "kuroko-2026-12-04T09-05-07-042Z.db.partial-journal",
    "kuroko-2026-12-04T09-05-07-042Z.db.unused-7",
    "kuroko-copied-by-hand.db",
    "notes.txt",
    // The form of a backup's name, with a day no clock gives.
    "kuroko-2026-02-30T09-05-07-042Z.db"
  ])("is undefined for %s, which is no backup's name", (name) => {
    expect(backupTakenAt(name)).toBeUndefined()
  })
})

describe("keepOnly", () => {
  test("deletes the backups it is not told to keep, and no other file", () => {
    const dir = tempDir()
    const others = [`${copyName(4)}.partial`, `${copyName(4)}.unused-7`, "kuroko-copied-by-hand.db", "notes.txt"]
    for (const name of [...[0, 1, 2, 3].map(copyName), ...others]) fs.writeFileSync(path.join(dir, name), "")
    const logger = new MemoryLogger()

    keepOnly(dir, new Set([copyName(1), copyName(3)]), logger)

    expect(fs.readdirSync(dir).sort()).toEqual([copyName(1), copyName(3), ...others].sort())
    expect(logger.records).toEqual([])
  })

  test("logs a backup it cannot delete by its name, leaves it, and goes on to delete the others", () => {
    const dir = tempDir()
    // A folder under a backup's name: removing a file there fails, as it does for a copy its owner has locked.
    fs.mkdirSync(path.join(dir, copyName(0)))
    for (const hours of [1, 2]) fs.writeFileSync(path.join(dir, copyName(hours)), "")
    const logger = new MemoryLogger()

    keepOnly(dir, new Set([copyName(2)]), logger)

    expect(fs.readdirSync(dir).sort()).toEqual([copyName(0), copyName(2)])
    expect(logger.records).toEqual([
      {
        level: "warn",
        scope: "store",
        event: "backup_file_not_removed",
        fields: { file: copyName(0), error: "SystemError", code: "ERR_FS_EISDIR" }
      }
    ])
  })
})

describe("keepOnlyOwn", () => {
  const STARTED = "2026-11-01T09:00:00.000Z"

  /** A file under a backup's name holding a record of erasures, of a store that began its backups at `startedAt`, or with none. */
  function recordOnly(dir: string, name: string, startedAt: string | null): void {
    const db = new DatabaseSync(path.join(dir, name))
    try {
      db.exec("CREATE TABLE backup_state (id INTEGER PRIMARY KEY, started_at TEXT NOT NULL)")
      if (startedAt !== null) db.prepare("INSERT INTO backup_state (id, started_at) VALUES (1, ?)").run(startedAt)
    } finally {
      db.close()
    }
  }

  test("deletes the backups of the store it is told of that it is not told to keep, and those of no other", () => {
    const dir = tempDir()
    for (const hours of [0, 1, 2]) recordOnly(dir, copyName(hours), STARTED)
    recordOnly(dir, copyName(3), "2026-10-01T09:00:00.000Z")
    recordOnly(dir, copyName(4), null)
    const noRecord = new DatabaseSync(path.join(dir, copyName(5)))
    noRecord.exec("CREATE TABLE note (body TEXT)")
    noRecord.close()
    fs.writeFileSync(path.join(dir, copyName(6)), "no database")
    fs.writeFileSync(path.join(dir, "notes.txt"), "")
    const logger = new MemoryLogger()

    keepOnlyOwn(dir, new Set([copyName(2)]), STARTED, logger)

    expect(fs.readdirSync(dir).sort()).toEqual([...[2, 3, 4, 5, 6].map(copyName), "notes.txt"].sort())
    expect(logger.records).toEqual([])
  })
})
