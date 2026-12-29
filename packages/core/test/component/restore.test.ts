import { createHash } from "node:crypto"
import fs from "node:fs"
import path from "node:path"
import { describe, expect, onTestFinished, test } from "vitest"
import { connectCore } from "../../src/client/index"
import { type Core, startCore } from "../../src/main"
import type { HomePaths } from "../../src/platform/paths"
import {
  backupDatabase,
  insertManagedAccount,
  markErased,
  markRewritten,
  MIGRATIONS,
  openDatabase,
  openStore,
  RestoreRefusedError,
  saveAccountConfig,
  setAccountPaused,
  swapInBackup,
  truncateLog,
  writeSetting,
  type Db,
  type RestoreRequest
} from "../../src/store/index"
import { createTestPlatform, FakeClock, MemoryLogger, ScriptedSource, type TempHome, type TestPlatform } from "../../src/testing/index"
import { ownTempHome, stoppedAfterTest, temporary } from "../platform/support"
import { tempDir } from "../store/support"

// Each store's clock begins at NOON, in milliseconds since the epoch, and each core's too where a test names no other time.
const NOON = Date.UTC(2026, 11, 8, 12)
const HOUR = 3_600_000
const NEWEST = MIGRATIONS.length
// The schema before the record of erasures, which an open of a backup taken under it migrates.
const BEFORE_THE_RECORD = MIGRATIONS.findIndex((migration) => migration.name === "backup_state")
// How the open of a backup that cannot be opened fails: at the first migration it needs, which finds a line of no meeting.
const OPEN_FAILED = `migration ${BEFORE_THE_RECORD + 1} (backup_state) failed and was rolled back`
const EARLIER = "2026-12-08T09:00:00.000Z"
const LATER = "2026-12-08T10:00:00.000Z"
// What the notes say in a backup, in the store a restore replaces, and in that store's log, which a crash left beside it.
const BACKED_UP = "notes as the backup holds them"
const SINCE = "notes the store took after the backup"
const IN_THE_LOG = "notes a crash left in the log"
// Two accounts the core runs, the first read and the second paused, each set to read the same two streams.
const READ = "01JE0ACCT0000000000000000A"
const PAUSED = "01JE0ACCT0000000000000000B"
const STREAMS = ["issues", "projects"]
const CUT_SHORT = "a restore that was cut short has to be settled first: start Kuroko or run `kuroko status` once, then restore again"

/** A store of this build's schema, unless it is handed the migrations to stop at, whose notes say `notes`. */
function storeSaying(notes: string, paths: HomePaths, migrations = MIGRATIONS): Db {
  const db = openStore({ paths, clock: new FakeClock(NOON), logger: new MemoryLogger(), vecExtensionPath: null, migrations })
  writeSetting(db, "answer.notes", notes)
  return db
}

/** A backup of a store of its own whose notes say `notes`, in a folder of the test's own outside every data folder. */
function backupSaying(notes: string, arrange: (db: Db) => void = () => {}, migrations = MIGRATIONS): string {
  const db = storeSaying(notes, ownTempHome().paths, migrations)
  try {
    arrange(db)
    return backupDatabase(db, { dir: tempDir(), clock: new FakeClock(NOON), logger: new MemoryLogger() })
  } finally {
    db.close()
  }
}

/** A data folder whose store's notes say `notes`, closed as a core that stopped leaves it. */
function folderSaying(notes: string, arrange: (db: Db) => void = () => {}): TempHome {
  const temp = ownTempHome()
  const db = storeSaying(notes, temp.paths)
  arrange(db)
  db.close()
  return temp
}

/**
 * A data folder whose store a crash left with its log beside it, and a backup taken before the store changed twice: once in its
 * file, and then in that log alone.
 */
function crashedAfterABackup(): { temp: TempHome; backup: string } {
  const db = storeSaying(BACKED_UP, ownTempHome().paths)
  const backup = backupDatabase(db, { dir: tempDir(), clock: new FakeClock(NOON), logger: new MemoryLogger() })
  writeSetting(db, "answer.notes", SINCE)
  if (!truncateLog(db)) throw new Error("the log was not emptied")
  db.exec("PRAGMA wal_autocheckpoint = 0")
  writeSetting(db, "answer.notes", IN_THE_LOG)
  const temp = ownTempHome()
  for (const side of ["", "-wal", "-shm"]) fs.copyFileSync(`${db.file}${side}`, `${temp.paths.dbFile}${side}`)
  db.close()
  return { temp, backup }
}

/** A backup that passes the restore's check, of an older schema, whose open fails: a line of it belongs to no meeting. */
function backupThatCannotOpen(): string {
  return backupSaying(
    BACKED_UP,
    (db) => {
      db.exec("PRAGMA foreign_keys = OFF")
      db.run(
        "INSERT INTO meeting_segment (meeting_id, seq, channel, start_ms, end_ms, text, created_at) VALUES ('gone', 1, 'system', 0, 1, 'a line', ?)",
        new Date(NOON).toISOString()
      )
    },
    MIGRATIONS.slice(0, BEFORE_THE_RECORD)
  )
}

/** Stores the two accounts, the first set to read its streams and the second paused. */
function twoAccounts(db: Db): void {
  const config = { containers: STREAMS, since: null, options: {} }
  for (const id of [READ, PAUSED]) {
    insertManagedAccount(db, { id, source: "fixture", label: "The tracker", config, status: "connected", createdAt: EARLIER })
    saveAccountConfig(db, id, config, STREAMS)
  }
  setAccountPaused(db, PAUSED, true)
}

/** Swaps a backup in as a start that was cut short before its open leaves it: the folder of what it replaced still there. */
function swapCutShort({ paths }: TempHome, backup: string): void {
  const seams = { clock: new FakeClock(NOON), logger: new MemoryLogger(), newestVersion: NEWEST }
  swapInBackup(paths, { from: backup, force: false }, seams)
}

/**
 * Starts a core on a data folder of the test's own, with the test's doubles for seams and a source of its own in the fixture's
 * place, which holds no credential. It is stopped when the test finishes.
 */
function startOn(temp: TempHome, platform: TestPlatform, restore?: RestoreRequest): Promise<Core> {
  const connectors = new ScriptedSource().registry
  return stoppedAfterTest(startCore({ home: temporary(temp.home), platform, connectors, restore }))
}

function platformAt(ms: number): TestPlatform {
  return createTestPlatform({ clock: new FakeClock(ms) })
}

/** What the notes say, as a core serves them, and whether a fresh backup is owed after an erasure. */
async function servedBy(core: Core): Promise<{ notes: string; owed: boolean }> {
  const client = await connectCore({ socketPath: core.socketPath, client: "restore-test" })
  onTestFinished(() => client.close())
  const { settings } = await client.call("settings.get", {})
  return { notes: settings["answer.notes"], owed: (await client.call("health", {})).backups.owed }
}

/** What a core logged of a restore at its start. */
function restoreRecords({ logger }: TestPlatform): unknown[] {
  return logger.records.filter((record) => record.scope === "core" && record.event.startsWith("restore"))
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

/** The sweeps a data folder's store holds that are due by `ms`: their jobs, and the rows that say when each stream is swept. */
function sweepsDueBy({ paths }: TempHome, ms: number): { jobs: unknown[]; rows: unknown[] } {
  const db = openDatabase({ file: paths.dbFile, vecExtensionPath: null, logger: new MemoryLogger() })
  try {
    const at = new Date(ms).toISOString()
    return {
      jobs: db.all("SELECT key, status, run_at AS runAt FROM job WHERE kind = 'sweep' AND run_at <= ? ORDER BY key", at),
      rows: db.all("SELECT account_id AS accountId, stream, due_at AS dueAt FROM sweep WHERE due_at <= ? ORDER BY account_id, stream", at)
    }
  } finally {
    db.close()
  }
}

/** The sweep of each stream the account that is read reads, due at `ms`, as its job and its row stand. */
function sweepsOfTheReadAccount(ms: number): { jobs: unknown[]; rows: unknown[] } {
  const at = new Date(ms).toISOString()
  return {
    jobs: STREAMS.map((stream) => ({ key: `${READ}:${stream}`, status: "pending", runAt: at })),
    rows: STREAMS.map((stream) => ({ accountId: READ, stream, dueAt: at }))
  }
}

describe("a core started with a backup to restore", () => {
  test("serves what the backup holds over a database that a crash left with its log beside it, and leaves nothing of what it replaced", async () => {
    const { temp, backup } = crashedAfterABackup()
    const platform = platformAt(NOON)

    const core = await startOn(temp, platform, { from: backup, force: false })
    const served = await servedBy(core)
    await core.stop()

    expect(served).toEqual({ notes: BACKED_UP, owed: false })
    expect(fs.readdirSync(temp.paths.dbDir)).toEqual(["code.db", "kuroko.db"])
    expect(restoreRecords(platform)).toEqual([
      { level: "info", scope: "core", event: "restored", fields: { schemaVersion: NEWEST, forced: false } }
    ])
  })

  test("refuses a backup taken before the newest erasure and leaves the data folder as it was, and restores it when forced", async () => {
    const backup = backupSaying(BACKED_UP)
    const temp = folderSaying(SINCE, (db) => markErased(db, EARLIER))
    const before = { db: contentsOf(temp.paths.dbDir), backups: contentsOf(temp.paths.backupsDir) }
    const refusing = platformAt(NOON)
    const forcing = platformAt(NOON)

    const refused = await startOn(temp, refusing, { from: backup, force: false }).catch((err: unknown) => err)
    const after = { db: contentsOf(temp.paths.dbDir), backups: contentsOf(temp.paths.backupsDir) }
    const served = await servedBy(await startOn(temp, forcing, { from: backup, force: true }))

    expect(refused).toBeInstanceOf(RestoreRefusedError)
    expect(refused).toHaveProperty(
      "message",
      `this backup was taken before something was erased on ${EARLIER}; restoring it would bring that back until its source deletes it again, and a deleted meeting would stay. Add --force to restore it anyway.`
    )
    expect(after).toEqual(before)
    expect(restoreRecords(refusing)).toEqual([])
    expect(served.notes).toBe(BACKED_UP)
    expect(restoreRecords(forcing)).toEqual([
      { level: "info", scope: "core", event: "restored", fields: { schemaVersion: NEWEST, forced: true } }
    ])
  })

  test("puts back the database it replaced when the backup cannot be opened, and fails", async () => {
    const backup = backupThatCannotOpen()
    const temp = folderSaying(SINCE)
    const before = { db: contentsOf(temp.paths.dbDir), backups: contentsOf(temp.paths.backupsDir) }
    const platform = platformAt(NOON)

    const failed = await startOn(temp, platform, { from: backup, force: false }).catch((err: unknown) => err)
    const after = { db: contentsOf(temp.paths.dbDir), backups: contentsOf(temp.paths.backupsDir) }
    const served = await servedBy(await startOn(temp, platformAt(NOON)))

    expect(failed).toHaveProperty("message", OPEN_FAILED)
    expect(failed).toHaveProperty("cause.message", "1 rows refer to rows that are gone, in meeting_segment")
    expect(after).toEqual(before)
    // The restore that was asked for hears of its failure from the start's error.
    expect(restoreRecords(platform)).toEqual([])
    expect(served.notes).toBe(SINCE)
  })

  test("refuses while a swap that a start cut short waits for its open, and changes nothing", async () => {
    const temp = folderSaying(SINCE)
    swapCutShort(temp, backupSaying(BACKED_UP))
    const before = contentsOf(temp.paths.dbDir)
    const platform = platformAt(NOON)

    const refused = await startOn(temp, platform, { from: backupSaying("other notes"), force: false }).catch((err: unknown) => err)

    expect(refused).toBeInstanceOf(RestoreRefusedError)
    expect(refused).toHaveProperty("message", CUT_SHORT)
    expect(contentsOf(temp.paths.dbDir)).toEqual(before)
    expect(restoreRecords(platform)).toEqual([])
  })

  test.each<[string, () => string, { schemaVersion: number; owed: boolean }]>([
    [
      "rewritten after its newest erasure, as a fresh backup is until its run has settled what was owed",
      () =>
        backupSaying(BACKED_UP, (db) => {
          markErased(db, EARLIER)
          markRewritten(db, 1)
        }),
      { schemaVersion: NEWEST, owed: false }
    ],
    [
      "taken while its newest erasure waited for the file's rewrite",
      () =>
        backupSaying(BACKED_UP, (db) => {
          markErased(db, EARLIER)
          markRewritten(db, 1)
          markErased(db, LATER)
        }),
      { schemaVersion: NEWEST, owed: true }
    ],
    [
      "of the schema before the record of erasures, whose migration marks one",
      () => backupSaying(BACKED_UP, () => {}, MIGRATIONS.slice(0, BEFORE_THE_RECORD)),
      { schemaVersion: BEFORE_THE_RECORD, owed: true }
    ]
  ])(
    "restores a backup %s, and owes a fresh one unless its file was rewritten after every erasure marked in it",
    async (_what, backup, { schemaVersion, owed }) => {
      const platform = platformAt(NOON)

      const served = await servedBy(await startOn(ownTempHome(), platform, { from: backup(), force: false }))

      expect(served).toEqual({ notes: BACKED_UP, owed })
      expect(restoreRecords(platform)).toEqual([
        { level: "info", scope: "core", event: "restored", fields: { schemaVersion, forced: false } }
      ])
    }
  )

  test("sweeps at once every stream of an account that is read, and none of a paused one's; a start with nothing restored sweeps none", async () => {
    const restoredTo = ownTempHome()
    const notRestored = folderSaying(BACKED_UP, twoAccounts)

    await (await startOn(restoredTo, platformAt(NOON + HOUR), { from: backupSaying(BACKED_UP, twoAccounts), force: false })).stop()
    await (await startOn(notRestored, platformAt(NOON + HOUR))).stop()

    expect(sweepsDueBy(restoredTo, NOON + HOUR)).toEqual(sweepsOfTheReadAccount(NOON + HOUR))
    expect(sweepsDueBy(notRestored, NOON + HOUR)).toEqual({ jobs: [], rows: [] })
  })
})

describe("a core that finds at its start what a restore left", () => {
  test("finishes a swap that a start cut short, says so, sweeps every stream that is read, and serves the backup", async () => {
    const temp = folderSaying(SINCE)
    swapCutShort(temp, backupSaying(BACKED_UP, twoAccounts))
    const platform = platformAt(NOON + HOUR)

    const core = await startOn(temp, platform)
    const served = await servedBy(core)
    await core.stop()

    expect(served.notes).toBe(BACKED_UP)
    expect(fs.readdirSync(temp.paths.dbDir)).toEqual(["code.db", "kuroko.db"])
    expect(restoreRecords(platform)).toEqual([{ level: "info", scope: "core", event: "restore_settled", fields: { outcome: "finished" } }])
    expect(sweepsDueBy(temp, NOON + HOUR)).toEqual(sweepsOfTheReadAccount(NOON + HOUR))
  })

  test("puts back what a swap that a start cut short replaced when the backup cannot be opened, says so, and fails", async () => {
    const temp = folderSaying(SINCE)
    const before = contentsOf(temp.paths.dbDir)
    swapCutShort(temp, backupThatCannotOpen())
    const platform = platformAt(NOON)

    const failed = await startOn(temp, platform).catch((err: unknown) => err)
    const after = contentsOf(temp.paths.dbDir)
    const served = await servedBy(await startOn(temp, platformAt(NOON)))

    expect(failed).toHaveProperty("message", OPEN_FAILED)
    expect(failed).toHaveProperty("cause.message", "1 rows refer to rows that are gone, in meeting_segment")
    expect(after).toEqual(before)
    expect(restoreRecords(platform)).toEqual([{ level: "info", scope: "core", event: "restore_settled", fields: { outcome: "undone" } }])
    expect(served.notes).toBe(SINCE)
  })

  test("deletes a copy that a restore cut short before its swap, and serves the database as it was", async () => {
    const temp = folderSaying(SINCE)
    fs.writeFileSync(`${temp.paths.dbFile}.restoring`, "a copy cut short")
    const platform = platformAt(NOON)

    const core = await startOn(temp, platform)
    const served = await servedBy(core)
    await core.stop()

    expect(served.notes).toBe(SINCE)
    expect(fs.readdirSync(temp.paths.dbDir)).toEqual(["code.db", "kuroko.db"])
    expect(restoreRecords(platform)).toEqual([])
  })

  test("deletes what a finished restore had not deleted yet, restores nothing and sweeps nothing", async () => {
    const temp = folderSaying(SINCE, twoAccounts)
    const discarded = path.join(temp.paths.dbDir, "discarded-2026-12-08T12-00-00-000Z")
    fs.mkdirSync(discarded)
    fs.writeFileSync(path.join(discarded, "kuroko.db"), "what a restore replaced")
    const platform = platformAt(NOON + HOUR)

    const core = await startOn(temp, platform)
    const served = await servedBy(core)
    await core.stop()

    expect(served.notes).toBe(SINCE)
    expect(fs.readdirSync(temp.paths.dbDir)).toEqual(["code.db", "kuroko.db"])
    expect(restoreRecords(platform)).toEqual([])
    expect(sweepsDueBy(temp, NOON + HOUR)).toEqual({ jobs: [], rows: [] })
  })
})
