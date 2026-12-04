import fs from "node:fs"
import path from "node:path"
import { describe, expect, test } from "vitest"
import { backupDatabase, pruneBackups } from "../../src/store/backup"
import { openDatabase, type Db } from "../../src/store/database"
import { FakeClock, MemoryLogger } from "../../src/testing/index"
import { closing, fileMode, tempDir } from "./support"

const NOON = Date.UTC(2026, 11, 4, 12)
const HOUR = 3_600_000
const INSERT = "INSERT INTO note (body) VALUES (?)"

function open(file: string): Db {
  return closing(openDatabase({ file, vecExtensionPath: null, logger: new MemoryLogger() }))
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
