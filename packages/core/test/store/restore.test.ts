import { createHash } from "node:crypto"
import fs from "node:fs"
import path from "node:path"
import { describe, expect, onTestFinished, test } from "vitest"
import { KurokoError } from "../../src/platform/errors"
import { homePaths, prepareHome, type HomePaths } from "../../src/platform/paths"
import {
  backupDatabase,
  markErased,
  MIGRATIONS,
  openDatabase,
  openStore,
  readBackupState,
  takeBackup,
  truncateLog,
  type Db
} from "../../src/store"
import { finishRestore, RestoreRefusedError, settleRestore, swapInBackup, undoRestore } from "../../src/store/restore"
import { FakeClock, MemoryLogger } from "../../src/testing/index"
import { chunkOf, embedded, openVectorBench, wordIndex } from "../index/support"
import { ownTempHome } from "../platform/support"
import { closing, fileMode, tempDir, thrownBy } from "./support"

const NOON = Date.UTC(2026, 11, 8, 12)
const NEWEST = MIGRATIONS.length
const REPLACED_AT_NOON = "replaced-2026-12-08T12-00-00-000Z"
const DISCARDED_AT_NOON = "discarded-2026-12-08T12-00-00-000Z"
const EARLIER = "2026-12-07T09:00:00.000Z"
const LATER = "2026-12-08T09:00:00.000Z"
const NOTE = "INSERT INTO note (body) VALUES (?)"
const ROW = "INSERT INTO t (v) VALUES (?)"
const SIDES = ["", "-wal", "-shm"]

/** A store at this build's schema in a data folder, with a table of notes of the test's own. */
function openNotes(paths: HomePaths): Db {
  const db = closing(openStore({ paths, clock: new FakeClock(NOON), logger: new MemoryLogger(), vecExtensionPath: null }))
  db.exec("CREATE TABLE IF NOT EXISTS note (body TEXT NOT NULL) STRICT")
  return db
}

function write(db: Db, notes: readonly string[], erasedAt: readonly string[]): void {
  for (const body of notes) db.run(NOTE, body)
  for (const at of erasedAt) markErased(db, at)
}

/** A backup of a store of its own that holds the notes, with an erasure marked at each of the times, in `dir` when one is named. */
function backupHolding(notes: readonly string[], erasedAt: readonly string[] = [], dir?: string): string {
  const { paths } = ownTempHome()
  const db = openNotes(paths)
  write(db, notes, erasedAt)
  return backupDatabase(db, { dir: dir ?? paths.backupsDir, clock: new FakeClock(NOON), logger: new MemoryLogger() })
}

/** Leaves the store in a data folder as a core that stopped leaves it: the database file alone. */
function closedStore(paths: HomePaths, notes: readonly string[], erasedAt: readonly string[] = []): void {
  const db = openNotes(paths)
  write(db, notes, erasedAt)
  db.close()
}

/** Leaves in a data folder the files of a store that died with the notes and erasures in its log: copied while it was open. */
function crashedStore(paths: HomePaths, notes: readonly string[], erasedAt: readonly string[] = []): void {
  const db = openNotes(ownTempHome().paths)
  db.exec("PRAGMA wal_autocheckpoint = 0")
  if (!truncateLog(db)) throw new Error("the log was not emptied")
  write(db, notes, erasedAt)
  for (const side of SIDES) fs.copyFileSync(`${db.file}${side}`, `${paths.dbFile}${side}`)
}

function notesIn(file: string): string[] {
  const db = openDatabase({ file, vecExtensionPath: null, logger: new MemoryLogger() })
  try {
    return db.all<{ body: string }>("SELECT body FROM note ORDER BY rowid").map((row) => row.body)
  } finally {
    db.close()
  }
}

/** Every file and folder under a folder by its path from it, a file with a digest of its bytes. */
function contentsOf(folder: string): Record<string, string> {
  const entries = fs.readdirSync(folder, { recursive: true, withFileTypes: true }).map((entry) => path.join(entry.parentPath, entry.name))
  return Object.fromEntries(
    entries
      .sort()
      .map((entry) => [
        path.relative(folder, entry),
        fs.statSync(entry).isDirectory() ? "folder" : createHash("sha256").update(fs.readFileSync(entry)).digest("hex")
      ])
  )
}

function swap(paths: HomePaths, from: string, options: { force?: boolean; logger?: MemoryLogger } = {}): string {
  return swapInBackup(
    paths,
    { from, force: options.force ?? false },
    { clock: new FakeClock(NOON), logger: options.logger ?? new MemoryLogger(), newestVersion: NEWEST }
  )
}

/** Zeroes a closed database file from byte `from` of its page `page` to that page's end; page N begins at (N − 1) × the page size. */
function zeroed(file: string, page: number, from = 0): string {
  const db = openDatabase({ file, vecExtensionPath: null, logger: new MemoryLogger() })
  const pageSize = db.get<{ page_size: number }>("PRAGMA page_size")?.page_size ?? 0
  db.close()
  const handle = fs.openSync(file, "r+")
  try {
    fs.writeSync(handle, Buffer.alloc(pageSize - from), 0, pageSize - from, (page - 1) * pageSize + from)
  } finally {
    fs.closeSync(handle)
  }
  return file
}

/** A backup whose index on its own table has a root page of zeros: the whole check answers it with lines. */
function backupWithBrokenIndex(): string {
  const { paths } = ownTempHome()
  const db = openNotes(paths)
  db.exec("CREATE INDEX note_body ON note (body)")
  for (let row = 0; row < 2_000; row += 1) db.run(NOTE, `note ${row} ${"x".repeat(40)}`)
  const backup = backupDatabase(db, { dir: paths.backupsDir, clock: new FakeClock(NOON), logger: new MemoryLogger() })
  const copy = openDatabase({ file: backup, vecExtensionPath: null, logger: new MemoryLogger() })
  const root = copy.get<{ rootpage: number }>("SELECT rootpage FROM sqlite_schema WHERE name = 'note_body'")?.rootpage
  copy.close()
  if (root === undefined) throw new Error("the backup has no index note_body")
  return zeroed(backup, root)
}

/** The rows a scene's table holds, those written after its backup, and what the whole check says, or what reading them threw. */
function sceneIn(file: string): { rows: number; later: number; check: string[] } | { threw: string } {
  let db: Db | undefined
  try {
    db = openDatabase({ file, vecExtensionPath: null, logger: new MemoryLogger() })
    return {
      rows: db.get<{ n: number }>("SELECT count(*) AS n FROM t")?.n ?? -1,
      later: db.get<{ n: number }>("SELECT count(*) AS n FROM t WHERE v NOT LIKE 'early %'")?.n ?? -1,
      check: db.all<{ integrity_check: string }>("PRAGMA integrity_check").map((line) => line.integrity_check)
    }
  } catch (err) {
    return { threw: err instanceof Error ? err.message : String(err) }
  } finally {
    db?.close()
  }
}

/** Has a folder's mode put back to its owner's whatever the test does, under either name a restore gives it. */
function modeRestoredAfterTest(...folders: string[]): void {
  onTestFinished(() => {
    for (const folder of folders) if (fs.existsSync(folder)) fs.chmodSync(folder, 0o700)
  })
}

describe("swapInBackup", () => {
  test("a backup restored beside stale side files, with a checkpoint taken in between, gives the backup's rows", async () => {
    const clock = new FakeClock(NOON)
    const scene = ownTempHome()
    const db = closing(openStore({ paths: scene.paths, clock, logger: new MemoryLogger(), vecExtensionPath: null }))
    db.exec("PRAGMA wal_autocheckpoint = 0")
    db.exec("CREATE TABLE t (id INTEGER PRIMARY KEY, v TEXT NOT NULL); CREATE INDEX t_v ON t (v)")
    db.transaction(() => {
      for (let row = 0; row < 20_000; row += 1) db.run(ROW, `early ${row} ${"x".repeat(100)}`)
    })
    expect(truncateLog(db)).toBe(true)
    const between = async (): Promise<boolean> => {
      await clock.turn()
      return true
    }
    const backup = await takeBackup(db.file, { dir: scene.paths.backupsDir, clock, logger: new MemoryLogger(), between })
    // Work that a checkpoint copies into the file, the log then written again from its start, over what it held.
    db.transaction(() => {
      db.run("DELETE FROM t WHERE id % 5 = 0")
      for (let row = 0; row < 15_000; row += 1) db.run(ROW, `mid ${row} ${"m".repeat(120)}`)
    })
    db.exec("PRAGMA wal_checkpoint(FULL)")
    db.transaction(() => {
      db.run("DELETE FROM t WHERE id % 3 = 0")
      for (let row = 0; row < 300; row += 1) db.run(ROW, `late ${row} ${"y".repeat(150)}`)
      db.run("UPDATE t SET v = 'changed ' || v WHERE id % 7 = 0")
    })
    const crashed = ownTempHome()
    const careless = ownTempHome()
    for (const side of SIDES) {
      fs.copyFileSync(`${db.file}${side}`, `${crashed.paths.dbFile}${side}`)
      fs.copyFileSync(`${db.file}${side}`, `${careless.paths.dbFile}${side}`)
    }
    // The careless way: the backup copied over the database file, with the log and its index left beside it.
    fs.copyFileSync(backup, careless.paths.dbFile)
    const logger = new MemoryLogger()

    swapInBackup(crashed.paths, { from: backup, force: false }, { clock, logger, newestVersion: NEWEST })

    // It opens without an error as a mix of the two states, which only its check finds wrong: the counts are this recipe's.
    expect(sceneIn(careless.paths.dbFile)).toMatchObject({ rows: 10_689, later: 1_546, check: expect.not.arrayContaining(["ok"]) })
    expect(sceneIn(crashed.paths.dbFile)).toEqual({ rows: 20_000, later: 0, check: ["ok"] })
    expect(logger.records).toEqual([])
  })

  test("puts the backup in place once the database and both its side files are in a folder of their own, which it returns", () => {
    const { paths } = ownTempHome()
    crashedStore(paths, ["live"])
    const before = contentsOf(paths.dbDir)
    const backup = backupHolding(["backed up"])
    fs.chmodSync(backup, 0o644)
    const logger = new MemoryLogger()

    const replaced = swap(paths, backup, { logger })

    expect(replaced).toBe(path.join(paths.dbDir, REPLACED_AT_NOON))
    expect(fs.readdirSync(paths.dbDir).sort()).toEqual(["kuroko.db", REPLACED_AT_NOON])
    expect(contentsOf(replaced)).toEqual(before)
    expect(fs.readFileSync(paths.dbFile).equals(fs.readFileSync(backup))).toBe(true)
    expect([paths.dbFile, replaced].map(fileMode)).toEqual(["600", "700"])
    expect(logger.records).toEqual([])
    expect(notesIn(paths.dbFile)).toEqual(["backed up"])
  })

  // Each leaves the data folder as it found it, the database's files byte for byte, and the backup's copy gone.
  test.each<[string, (paths: HomePaths) => string, string]>([
    [
      "a path where nothing is",
      (paths) => path.join(paths.backupsDir, "kuroko-2026-12-01T09-00-00-000Z.db"),
      "the path given leads to no file: name the file of the backup to restore"
    ],
    ["a folder", (paths) => paths.backupsDir, "the path given leads to no file: name the file of the backup to restore"],
    [
      "the database itself",
      (paths) => paths.dbFile,
      "the file given lies in the database's own folder, whose files a restore moves away: name a backup kept outside it"
    ],
    [
      "the database's log",
      (paths) => `${paths.dbFile}-wal`,
      "the file given lies in the database's own folder, whose files a restore moves away: name a backup kept outside it"
    ],
    [
      "a database in a folder inside the database's",
      (paths) => {
        const folder = path.join(paths.dbDir, REPLACED_AT_NOON)
        fs.mkdirSync(folder)
        fs.copyFileSync(backupHolding(["set aside"]), path.join(folder, "kuroko.db"))
        return path.join(folder, "kuroko.db")
      },
      "the file given lies in the database's own folder, whose files a restore moves away: name a backup kept outside it"
    ],
    [
      "a link elsewhere that leads to the database",
      (paths) => {
        const link = path.join(paths.backupsDir, "kuroko-2026-12-01T09-00-00-000Z.db")
        fs.symlinkSync(paths.dbFile, link)
        return link
      },
      "the file given lies in the database's own folder, whose files a restore moves away: name a backup kept outside it"
    ],
    [
      "a file that is not a database",
      (paths) => {
        const file = path.join(paths.backupsDir, "notes.txt")
        fs.writeFileSync(file, "a list of things to do, and nothing a database would hold ".repeat(20))
        return file
      },
      "the file given is not a database: name one of Kuroko's backups"
    ],
    [
      "a backup whose index has a page that cannot be read",
      () => backupWithBrokenIndex(),
      "the backup failed its check, so it is damaged: restore another one"
    ],
    [
      "a backup whose schema's own page cannot be read, so that its whole check throws",
      () => zeroed(backupHolding(["backed up"]), 1, 100),
      "the backup failed its check, so it is damaged: restore another one"
    ],
    [
      "a database Kuroko did not write",
      (paths) => {
        const file = path.join(paths.backupsDir, "other.db")
        const other = openDatabase({ file, vecExtensionPath: null, logger: new MemoryLogger() })
        other.exec("CREATE TABLE note (body TEXT)")
        other.close()
        return file
      },
      "the file given holds no database Kuroko wrote: name one of Kuroko's backups"
    ],
    [
      "a backup of a schema newer than this build's",
      () => {
        const backup = backupHolding(["backed up"])
        const copy = openDatabase({ file: backup, vecExtensionPath: null, logger: new MemoryLogger() })
        copy.exec(`PRAGMA user_version = ${NEWEST + 1}`)
        copy.close()
        return backup
      },
      "the backup was taken by a newer Kuroko than this one: update Kuroko, then restore it"
    ],
    [
      "a backup taken before the database's newest erasure",
      () => backupHolding(["backed up"], [EARLIER]),
      `this backup was taken before something was erased on ${LATER}; restoring it would bring that back until its source deletes it again, and a deleted meeting would stay. Add --force to restore it anyway.`
    ]
  ])("refuses %s, and changes nothing in the data folder", (_what, arrange, words) => {
    const { home, paths } = ownTempHome()
    crashedStore(paths, ["live"], [EARLIER, LATER])
    const from = arrange(paths)
    const before = contentsOf(home)

    const refusal = thrownBy(() => swap(paths, from))

    expect(refusal).toBeInstanceOf(RestoreRefusedError)
    expect(refusal).toMatchObject({ message: words })
    expect(contentsOf(home)).toEqual(before)
  })

  test("refuses a backup older than an erasure the database's log alone holds, and writes nothing beside the database", () => {
    const { home, paths } = ownTempHome()
    crashedStore(paths, ["live"], [LATER])
    const before = contentsOf(home)

    const refusal = thrownBy(() => swap(paths, backupHolding(["backed up"])))

    expect(refusal).toMatchObject({ name: "RestoreRefusedError", message: expect.stringContaining(`erased on ${LATER};`) })
    expect(contentsOf(home)).toEqual(before)
    expect(fs.readdirSync(paths.dbDir).sort()).toEqual(["kuroko.db", "kuroko.db-shm", "kuroko.db-wal"])
  })

  test("refuses a backup older than the erasure in a database a core closed, and writes nothing beside the database", () => {
    const { home, paths } = ownTempHome()
    closedStore(paths, ["live"], [LATER])
    const before = contentsOf(home)

    const refusal = thrownBy(() => swap(paths, backupHolding(["backed up"])))

    expect(refusal).toMatchObject({ name: "RestoreRefusedError", message: expect.stringContaining(`erased on ${LATER};`) })
    expect(contentsOf(home)).toEqual(before)
    expect(fs.readdirSync(paths.dbDir)).toEqual(["kuroko.db"])
  })

  test("refuses a backup older than the erasure in a database whose closing left its log without the log's index, and logs nothing", () => {
    const { home, paths } = ownTempHome()
    closedStore(paths, ["live"], [LATER])
    // A closing connection deletes the log's index and then the log, which a truncating checkpoint had emptied into the file.
    fs.writeFileSync(`${paths.dbFile}-wal`, "")
    const before = contentsOf(home)
    const logger = new MemoryLogger()

    const refusal = thrownBy(() => swap(paths, backupHolding(["backed up"]), { logger }))

    expect(refusal).toMatchObject({ name: "RestoreRefusedError", message: expect.stringContaining(`erased on ${LATER};`) })
    expect(logger.records).toEqual([])
    expect(contentsOf(home)).toEqual(before)
    expect(fs.readdirSync(paths.dbDir).sort()).toEqual(["kuroko.db", "kuroko.db-wal"])
  })

  test("puts in place a backup taken before the newest erasure when forced, with the backup's own record", () => {
    const { paths } = ownTempHome()
    closedStore(paths, ["live"], [EARLIER, LATER])

    swap(paths, backupHolding(["backed up"], [EARLIER]), { force: true })

    expect(notesIn(paths.dbFile)).toEqual(["backed up"])
    const db = closing(openDatabase({ file: paths.dbFile, vecExtensionPath: null, logger: new MemoryLogger() }))
    expect(readBackupState(db)).toMatchObject({ erasures: 1, erasedAt: EARLIER })
  })

  test("takes a backup that counts as many erasures as the database, and one of this build's schema", () => {
    const { paths } = ownTempHome()
    closedStore(paths, ["live"], [EARLIER, LATER])
    const backup = backupHolding(["backed up"], [EARLIER, EARLIER])
    const db = openDatabase({ file: backup, vecExtensionPath: null, logger: new MemoryLogger() })
    expect(db.get<{ user_version: number }>("PRAGMA user_version")?.user_version).toBe(NEWEST)
    db.close()

    swap(paths, backup)

    expect(notesIn(paths.dbFile)).toEqual(["backed up"])
  })

  test("restores into a data folder whose name holds #, % and ?", () => {
    const paths = homePaths(path.join(tempDir(), "data #1 at 100% ?"))
    prepareHome(paths)
    crashedStore(paths, ["live"])

    swap(paths, backupHolding(["backed up"]))

    expect(notesIn(paths.dbFile)).toEqual(["backed up"])
    expect(fs.readdirSync(path.join(paths.dbDir, REPLACED_AT_NOON)).sort()).toEqual(["kuroko.db", "kuroko.db-shm", "kuroko.db-wal"])
  })

  test("restores into a data folder that has no database yet, and moves nothing", () => {
    const { paths } = ownTempHome()

    const replaced = swap(paths, backupHolding(["backed up"]))

    expect(fs.readdirSync(replaced)).toEqual([])
    expect(notesIn(paths.dbFile)).toEqual(["backed up"])
  })

  test("restores in place of a database that cannot be read a backup that counts the erasures of the data folder's, and says so", () => {
    const { paths } = ownTempHome()
    backupHolding(["the data folder's newest"], [EARLIER], paths.backupsDir)
    fs.writeFileSync(paths.dbFile, "what was left of a database ".repeat(40))
    const logger = new MemoryLogger()

    const replaced = swap(paths, backupHolding(["backed up"], [EARLIER]), { logger })

    expect(notesIn(paths.dbFile)).toEqual(["backed up"])
    expect(fs.readdirSync(replaced)).toEqual(["kuroko.db"])
    expect(logger.records).toEqual([
      { level: "warn", scope: "core", event: "live_database_unreadable", fields: { error: "Error", code: "ERR_SQLITE_ERROR" } }
    ])
  })

  // A damaged or lost database is often why a backup is restored, and the backup taken after an erasure still counts it.
  test.each<[string, (paths: HomePaths) => void]>([
    ["cannot be read", (paths) => fs.writeFileSync(paths.dbFile, "what was left of a database ".repeat(40))],
    ["is gone", () => {}],
    ["is an empty file", (paths) => fs.writeFileSync(paths.dbFile, "")]
  ])("refuses a backup older than an erasure a backup in the data folder counts where the database %s, unless forced", (_what, arrange) => {
    const { home, paths } = ownTempHome()
    backupHolding(["taken after the erasure"], [EARLIER, LATER], paths.backupsDir)
    arrange(paths)
    const backup = backupHolding(["backed up"], [EARLIER])
    const before = contentsOf(home)

    const refusal = thrownBy(() => swap(paths, backup))
    const after = contentsOf(home)
    swap(paths, backup, { force: true })

    expect(refusal).toBeInstanceOf(RestoreRefusedError)
    expect(refusal).toMatchObject({ message: expect.stringContaining(`erased on ${LATER};`) })
    expect(after).toEqual(before)
    expect(notesIn(paths.dbFile)).toEqual(["backed up"])
  })

  // A failed deletion after an erasure, or a forced restore, leaves backups in the data folder that count different erasures.
  test.each<[string, readonly string[], readonly string[]]>([
    ["first", [EARLIER, LATER], [EARLIER]],
    ["last", [EARLIER], [EARLIER, LATER]]
  ])(
    "holds the restore where the database is gone to the backup in the data folder that counts the most erasures, whose name comes %s",
    (_where, erasedInFirst, erasedInSecond) => {
      const { paths } = ownTempHome()
      // The same names made in the same order: however a disk lists a folder, one case reads the most first and the other last.
      fs.renameSync(
        backupHolding(["kept"], erasedInFirst, paths.backupsDir),
        path.join(paths.backupsDir, "kuroko-2026-12-08T10-00-00-000Z.db")
      )
      fs.renameSync(
        backupHolding(["kept"], erasedInSecond, paths.backupsDir),
        path.join(paths.backupsDir, "kuroko-2026-12-08T11-00-00-000Z.db")
      )

      const refusal = thrownBy(() => swap(paths, backupHolding(["backed up"], [EARLIER])))

      expect(refusal).toMatchObject({ name: "RestoreRefusedError", message: expect.stringContaining(`erased on ${LATER};`) })
    }
  )

  test("passes over a backup in the data folder that cannot be read, says so, and holds the restore to the others", () => {
    const { home, paths } = ownTempHome()
    backupHolding(["taken after the erasure"], [EARLIER, LATER], paths.backupsDir)
    fs.writeFileSync(path.join(paths.backupsDir, "kuroko-2026-12-08T13-00-00-000Z.db"), "what was left of a backup ".repeat(40))
    const before = contentsOf(home)
    const logger = new MemoryLogger()

    const refusal = thrownBy(() => swap(paths, backupHolding(["backed up"], [EARLIER]), { logger }))

    expect(refusal).toMatchObject({ name: "RestoreRefusedError", message: expect.stringContaining(`erased on ${LATER};`) })
    expect(contentsOf(home)).toEqual(before)
    expect(logger.records).toEqual([
      { level: "warn", scope: "core", event: "backup_unreadable", fields: { error: "Error", code: "ERR_SQLITE_ERROR" } }
    ])
  })

  test("holds the restore to a database that can be read, though a backup in the data folder counts more erasures", () => {
    const { paths } = ownTempHome()
    // As after a forced restore: the backups taken before it count erasures that the database it put in place does not.
    backupHolding(["taken before a forced restore"], [EARLIER, LATER], paths.backupsDir)
    closedStore(paths, ["live"], [EARLIER])

    swap(paths, backupHolding(["backed up"], [EARLIER]))

    expect(notesIn(paths.dbFile)).toEqual(["backed up"])
  })

  test("restores a backup of the store as migrated, vectors and full-text indexes included, without the vector extension", () => {
    const { db, clock } = openVectorBench()
    embedded(db, wordIndex(db), chunkOf("alpha bravo charlie"))
    const backup = backupDatabase(db, { dir: path.join(tempDir(), "backups"), clock, logger: new MemoryLogger() })
    const { paths } = ownTempHome()

    swap(paths, backup)

    expect(fs.readFileSync(paths.dbFile).equals(fs.readFileSync(backup))).toBe(true)
  })
})

describe("settleRestore", () => {
  test("changes nothing and returns nothing where no restore was cut short", () => {
    const { home, paths } = ownTempHome()
    crashedStore(paths, ["live"])
    const before = contentsOf(home)

    expect(settleRestore(paths, new MemoryLogger())).toBeUndefined()

    expect(contentsOf(home)).toEqual(before)
  })

  test("deletes a copy that was never swapped in, and nothing else", () => {
    const { home, paths } = ownTempHome()
    crashedStore(paths, ["live"])
    const before = contentsOf(home)
    fs.copyFileSync(backupHolding(["backed up"]), `${paths.dbFile}.restoring`)
    const logger = new MemoryLogger()

    expect(settleRestore(paths, logger)).toBeUndefined()

    expect(contentsOf(home)).toEqual(before)
    expect(logger.records).toEqual([])
  })

  test.each([
    ["before it moved anything", []],
    ["once it had moved the database", ["kuroko.db"]],
    ["once it had moved the database and its log", ["kuroko.db", "kuroko.db-wal"]],
    ["once it had moved all three", ["kuroko.db", "kuroko.db-wal", "kuroko.db-shm"]]
  ])("puts back what a swap cut short %s, and deletes its copy and its folder", (_when, moved) => {
    const { home, paths } = ownTempHome()
    crashedStore(paths, ["live"])
    const before = contentsOf(home)
    fs.copyFileSync(backupHolding(["backed up"]), `${paths.dbFile}.restoring`)
    const replaced = path.join(paths.dbDir, REPLACED_AT_NOON)
    fs.mkdirSync(replaced, { mode: 0o700 })
    for (const name of moved) fs.renameSync(path.join(paths.dbDir, name), path.join(replaced, name))
    const logger = new MemoryLogger()

    expect(settleRestore(paths, logger)).toBeUndefined()

    expect(contentsOf(home)).toEqual(before)
    expect(notesIn(paths.dbFile)).toEqual(["live"])
    expect(logger.records).toEqual([{ level: "info", scope: "core", event: "restore_settled", fields: { outcome: "undone" } }])
  })

  test("returns the folder of a swap that no open has confirmed, and changes nothing", () => {
    const { home, paths } = ownTempHome()
    crashedStore(paths, ["live"])
    const replaced = swap(paths, backupHolding(["backed up"]))
    const before = contentsOf(home)
    const logger = new MemoryLogger()

    expect(settleRestore(paths, logger)).toBe(replaced)

    expect(contentsOf(home)).toEqual(before)
    expect(logger.records).toEqual([])
  })

  test("deletes the folder of a finished restore, and still returns a swap to confirm beside it", () => {
    const { paths } = ownTempHome()
    crashedStore(paths, ["live"])
    const replaced = swap(paths, backupHolding(["backed up"]))
    const discarded = path.join(paths.dbDir, "discarded-2026-12-01T09-00-00-000Z")
    fs.mkdirSync(discarded)
    fs.writeFileSync(path.join(discarded, "kuroko.db"), "a database a finished restore replaced")
    const logger = new MemoryLogger()

    expect(settleRestore(paths, logger)).toBe(replaced)

    expect(fs.readdirSync(paths.dbDir).sort()).toEqual(["kuroko.db", REPLACED_AT_NOON])
    expect(logger.records).toEqual([])
  })

  test("logs the folder of a finished restore that cannot be deleted, and leaves it for a later start", () => {
    const { paths } = ownTempHome()
    closedStore(paths, ["live"])
    const discarded = path.join(paths.dbDir, DISCARDED_AT_NOON)
    fs.mkdirSync(discarded)
    fs.writeFileSync(path.join(discarded, "kuroko.db"), "a database a finished restore replaced")
    modeRestoredAfterTest(discarded)
    fs.chmodSync(discarded, 0o500)
    const logger = new MemoryLogger()

    expect(settleRestore(paths, logger)).toBeUndefined()

    expect(fs.readdirSync(paths.dbDir).sort()).toEqual([DISCARDED_AT_NOON, "kuroko.db"])
    expect(logger.records).toEqual([
      { level: "warn", scope: "core", event: "discarded_not_removed", fields: { error: "Error", code: expect.any(String) } }
    ])
  })

  test("stops, naming no path but the count, where two swaps wait to be confirmed", () => {
    const { home, paths } = ownTempHome()
    crashedStore(paths, ["live"])
    swap(paths, backupHolding(["backed up"]))
    const second = path.join(paths.dbDir, "replaced-2026-12-08T13-00-00-000Z")
    fs.mkdirSync(second)
    fs.writeFileSync(path.join(second, "kuroko.db"), "a database a second restore replaced")
    const before = contentsOf(home)

    const thrown = thrownBy(() => settleRestore(paths, new MemoryLogger()))

    expect(thrown).toBeInstanceOf(KurokoError)
    expect(thrown).toMatchObject({
      message:
        "2 restores were cut short in this data folder, and a start settles one at most: move all but one replaced-* folder out of its db folder, then start again"
    })
    expect(contentsOf(home)).toEqual(before)
  })
})

describe("undoRestore", () => {
  test.each([
    ["a database a core closed", closedStore],
    ["a database a crash left with its log", crashedStore]
  ])("puts back %s, and deletes the backup swapped in with what its open left beside it", (_what, leave) => {
    const { home, paths } = ownTempHome()
    leave(paths, ["live"])
    const before = contentsOf(home)
    const replaced = swap(paths, backupHolding(["backed up"]))
    // What an open that failed on the backup leaves beside it.
    fs.writeFileSync(`${paths.dbFile}-wal`, "the log of an open that failed")
    fs.writeFileSync(`${paths.dbFile}-shm`, "the index of that log")

    undoRestore(paths, replaced)

    expect(contentsOf(home)).toEqual(before)
    expect(notesIn(paths.dbFile)).toEqual(["live"])
  })
})

describe("finishRestore", () => {
  test("makes the swap final, then deletes what it replaced: neither folder is left", () => {
    const { paths } = ownTempHome()
    crashedStore(paths, ["live"])
    const replaced = swap(paths, backupHolding(["backed up"]))
    const logger = new MemoryLogger()

    finishRestore(replaced, logger)

    expect(fs.readdirSync(paths.dbDir)).toEqual(["kuroko.db"])
    expect(logger.records).toEqual([])
    expect(notesIn(paths.dbFile)).toEqual(["backed up"])
  })

  test("a restore whose leftover could not be deleted is never undone", () => {
    const { paths } = ownTempHome()
    crashedStore(paths, ["live"])
    const replaced = swap(paths, backupHolding(["backed up"]))
    const discarded = path.join(paths.dbDir, DISCARDED_AT_NOON)
    modeRestoredAfterTest(replaced, discarded)
    // Its files cannot be deleted, while the folder itself can still be renamed in its parent.
    fs.chmodSync(replaced, 0o500)
    const logger = new MemoryLogger()

    finishRestore(replaced, logger)

    expect(fs.readdirSync(paths.dbDir).sort()).toEqual([DISCARDED_AT_NOON, "kuroko.db"])
    expect(logger.records).toEqual([
      { level: "warn", scope: "core", event: "discarded_not_removed", fields: { error: "Error", code: expect.any(String) } }
    ])
    expect(settleRestore(paths, new MemoryLogger())).toBeUndefined()
    fs.chmodSync(discarded, 0o700)
    expect(settleRestore(paths, new MemoryLogger())).toBeUndefined()
    expect(fs.readdirSync(paths.dbDir)).toEqual(["kuroko.db"])
    expect(notesIn(paths.dbFile)).toEqual(["backed up"])
  })

  test("throws when the swap cannot be made final, and leaves its folder to the next start", () => {
    const { paths } = ownTempHome()
    crashedStore(paths, ["live"])
    const replaced = swap(paths, backupHolding(["backed up"]))
    // A file under the name the folder would take makes the rename fail.
    fs.writeFileSync(path.join(paths.dbDir, DISCARDED_AT_NOON), "in the way")

    expect(() => finishRestore(replaced, new MemoryLogger())).toThrow()

    expect(fs.readdirSync(replaced).sort()).toEqual(["kuroko.db", "kuroko.db-shm", "kuroko.db-wal"])
    fs.rmSync(path.join(paths.dbDir, DISCARDED_AT_NOON))
    expect(settleRestore(paths, new MemoryLogger())).toBe(replaced)
  })
})
