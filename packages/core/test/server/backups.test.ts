import fs from "node:fs"
import path from "node:path"
import { DatabaseSync } from "node:sqlite"
import { describe, expect, onTestFinished, test } from "vitest"
import { TRUNCATE_LOG_JOB, truncateLogSoon } from "../../src/ingest/truncate"
import type { LogFields } from "../../src/platform/logger"
import { homePaths, type HomePaths } from "../../src/platform/paths"
import { TimeMachineError } from "../../src/platform/timeMachine"
import { backupDueAt, createBackups, type Backups } from "../../src/server/backups"
import {
  backupDatabase,
  deleteChunksFrom,
  fullTextIndexes,
  MERGE_SPACER_ROWID,
  MERGE_SPACER_WORD,
  readBackupState,
  startBackupState,
  truncateLog,
  writeChunk,
  type BackupState
} from "../../src/store/index"
import { FakeClock, MemoryLogger, MemoryTimeMachine, type LogRecord } from "../../src/testing/index"
import { chunkOf } from "../index/support"
import { ACCOUNT, openBench, START, type Bench } from "../ingest/support"
import { CountingClock, fileMode, filesHolding, lockFile } from "../platform/support"
import { tempDir } from "../store/support"

// Every time below is in milliseconds from T, the clock's reading.
const T = Date.parse("2026-12-08T09:00:00.000Z")

/** The time so many milliseconds from T, as the record and a backup's name write it. */
function at(ms: number): string {
  return new Date(T + ms).toISOString()
}

// When the store first ran with backups, where a test does not say: long before every backup and erasure in it.
const LONG_AGO = -30 * 86_400_000

/** The record of a store whose backups started at `started`, with no erasure. */
function nothingErased(started = LONG_AGO): BackupState {
  return { startedAt: at(started), erasures: 0, rewrittenThrough: 0, erasedAt: null, owedSince: null }
}

/** The record of a store with an erasure at `owedSince`, and one at `erasedAt` when that is later, that no fresh backup followed. */
function owing({ owedSince, erasedAt }: { owedSince: number; erasedAt: number }): BackupState {
  const erasures = erasedAt === owedSince ? 1 : 2
  return { startedAt: at(LONG_AGO), erasures, rewrittenThrough: 0, erasedAt: at(erasedAt), owedSince: at(owedSince) }
}

/** The record of a store with one erasure at `erased`, which a fresh backup has followed. */
function settled(erased: number): BackupState {
  return { startedAt: at(LONG_AGO), erasures: 1, rewrittenThrough: 1, erasedAt: at(erased), owedSince: null }
}

describe("backupDueAt", () => {
  test("with nothing erased, is a day after the newest backup", () => {
    const newest = -3_600_000

    expect(backupDueAt(nothingErased(), at(newest), T)).toBe(T + newest + 86_400_000)
  })

  test("with no backup yet, is a day after the store started with backups", () => {
    const started = -3_600_000

    expect(backupDueAt(nothingErased(started), undefined, T)).toBe(T + started + 86_400_000)
  })

  test("after an erasure long after the newest backup, is five minutes after the erasure", () => {
    const erased = -60_000

    expect(backupDueAt(owing({ owedSince: erased, erasedAt: erased }), at(erased - 7_200_000), T)).toBe(T + erased + 300_000)
  })

  test("after an erasure soon after the newest backup, is an hour after that backup", () => {
    const erased = -60_000

    expect(backupDueAt(owing({ owedSince: erased, erasedAt: erased }), at(erased - 600_000), T)).toBe(T + erased + 3_000_000)
  })

  test("after erasures that keep coming, is an hour after the first, however late the newest", () => {
    const first = -3_480_000

    expect(backupDueAt(owing({ owedSince: first, erasedAt: first + 3_480_000 }), at(first - 7_200_000), T)).toBe(T + first + 3_600_000)
  })

  test("after an erasure, is still the daily one when that comes first", () => {
    const erased = -60_000

    expect(backupDueAt(owing({ owedSince: erased, erasedAt: erased }), at(erased - 86_399_000), T)).toBe(T + erased + 1_000)
  })

  test("after an erasure with no backup yet, is five minutes after the erasure, with no backup's hour to keep", () => {
    const erased = -60_000
    const record = { ...owing({ owedSince: erased, erasedAt: erased }), startedAt: at(erased - 600_000) }

    expect(backupDueAt(record, undefined, T)).toBe(T + erased + 300_000)
  })

  test("after an erasure that a fresh backup has followed, is a day after the newest backup again", () => {
    const newest = -60_000

    expect(backupDueAt(settled(newest - 600_000), at(newest), T)).toBe(T + newest + 86_400_000)
  })

  test("counts a backup named later than the clock reads as none, which puts off no backup", () => {
    expect(backupDueAt(nothingErased(), at(18_000_000), T)).toBe(T + LONG_AGO + 86_400_000)
  })

  test("with the store's start written while the clock read later, and no backup yet, is due at once", () => {
    expect(backupDueAt(nothingErased(3_600_000), undefined, T)).toBe(T)
  })

  test("after an erasure marked while the clock read later, is due at once, but never sooner than an hour after the newest backup", () => {
    const ahead = 86_400_000

    expect(backupDueAt(owing({ owedSince: ahead, erasedAt: ahead }), at(-7_200_000), T)).toBe(T)
    expect(backupDueAt(owing({ owedSince: -60_000, erasedAt: ahead }), at(-7_200_000), T)).toBe(T)
    expect(backupDueAt(owing({ owedSince: ahead, erasedAt: ahead }), at(-600_000), T)).toBe(T + 3_000_000)
  })
})

/** The backups of a bench's store, with the folders it lies in and a Time Machine that touches nothing. */
interface BackingUp extends Bench {
  paths: HomePaths
  timeMachine: MemoryTimeMachine
  backups: Backups
}

// The made-up chunks of a store whose keyword index has a segment of content: written in one transaction, each text its own.
const CHUNKS = ["rota-1", "rota-2", "rota-3"]

/**
 * The backups of the bench's store, told that nothing live is under way unless `idle` says otherwise, and that no second folder
 * is named unless `secondFolder` names one. They are stopped when the test finishes, before the store is closed.
 */
function backingUp(
  bench: Bench,
  idle: () => boolean = () => true,
  timeMachine = new MemoryTimeMachine(),
  secondFolder: () => string | null = () => null
): BackingUp {
  const paths = homePaths(path.dirname(path.dirname(bench.db.file)))
  const backups = createBackups({ ...bench, paths, timeMachine, secondFolder, idle })
  onTestFinished(() => backups.stop())
  return { ...bench, paths, timeMachine, backups }
}

/** A backup in the data folder taken while the clock read `ms` later, and was set right since: its name is that far ahead of it. */
function backupAhead(bench: BackingUp, ms: number): string {
  const clock = new FakeClock(bench.clock.now() + ms)
  return path.basename(backupDatabase(bench.db, { dir: bench.paths.backupsDir, clock, logger: new MemoryLogger() }))
}

/** Starts the backups of a store whose backups began two days ago and which has none: one is overdue. */
function startOverdue(bench: BackingUp): void {
  startBackupState(bench.db, new Date(bench.clock.now() - 172_800_000).toISOString())
  bench.backups.start()
}

/** Moves the clock on, and waits for the look that falls due on the way, which runs at the clock's time then. */
async function after(bench: BackingUp, ms: number): Promise<void> {
  bench.clock.advance(ms)
  await bench.backups.settled()
}

/** What the backups folder holds, by name. */
function backupsFolder(bench: BackingUp): string[] {
  return fs.readdirSync(bench.paths.backupsDir).sort()
}

/** The name of a backup taken at `ms` since the epoch. */
function backupAt(ms: number): string {
  return `kuroko-${new Date(ms).toISOString().replace(/[:.]/g, "-")}.db`
}

/** The records the backups logged, in order. */
function backupRecords(bench: Bench): LogRecord[] {
  return bench.logger.records.filter((record) => record.scope === "backups")
}

function events(bench: Bench): string[] {
  return backupRecords(bench).map((record) => record.event)
}

function fieldsOf(bench: Bench, event: string): LogFields[] {
  return backupRecords(bench)
    .filter((record) => record.event === event)
    .map((record) => record.fields)
}

/** The made-up phrase a chunk's text begins with, which no other chunk's holds. */
function phraseOf(id: string): string {
  return `The ${id} plan moves the harbour ferry to the quiet slot`
}

/**
 * Writes the made-up chunks in one transaction, each text longer than a page: the deletion of a chunk frees pages, and its
 * phrase stays whole in the row's own page.
 */
function writeChunks(bench: Bench): void {
  bench.db.transaction(() => {
    for (const id of CHUNKS) {
      const words = Array.from({ length: 500 }, (_, k) => `${id.replace("-", "")}w${k}`)
      writeChunk(bench.db, chunkOf(`${phraseOf(id)} ${words.join(" ")}`, { id }))
    }
  })
}

/** Deletes a chunk as every erasure does: in a transaction that asks for the log to be emptied, which marks it for the backups. */
function erase(bench: Bench, id: string): void {
  bench.db.transaction(() => {
    expect(deleteChunksFrom(bench.db, { accountId: ACCOUNT, source: "gdrive", unitKey: `doc:${id}` }, 0)).toBe(1)
    truncateLogSoon(bench)
  })
}

/** Whether a merge of the keyword indexes is under way: their made-up entry is in one of them only then. */
function merging(bench: Bench): boolean {
  return fullTextIndexes(bench.db).some((index) => {
    const sql = `SELECT count(*) AS n FROM ${index} WHERE ${index} MATCH ? AND rowid = ${MERGE_SPACER_ROWID}`
    return (bench.db.get<{ n: number }>(sql, MERGE_SPACER_WORD)?.n ?? 0) > 0
  })
}

/** How many pages of the database file are free: none once it was written anew from its live rows. */
function freePages(bench: Bench): number | undefined {
  return bench.db.get<{ n: number }>("SELECT freelist_count AS n FROM pragma_freelist_count()")?.n
}

/** Whether a copy is under way: its unfinished file lies in the backups folder only then. */
function copying(bench: BackingUp): boolean {
  return backupsFolder(bench).some((name) => name.endsWith(".partial"))
}

/**
 * Takes a first backup at the first look of an overdue store of the made-up chunks, then erases the first chunk two hours
 * later, right after a look: the fresh backup is due five minutes after the erasure. Resolves to the first backup's name.
 */
async function erasedTwoHoursAfterABackup(bench: BackingUp): Promise<string> {
  writeChunks(bench)
  startOverdue(bench)
  await after(bench, 60_000)
  const first = backupAt(bench.clock.now())
  expect(backupsFolder(bench)).toEqual([first])
  await after(bench, 7_200_000)
  erase(bench, "rota-1")
  expect(filesHolding(bench.paths.home, phraseOf("rota-1"))).toContain(path.join("backups", first))
  return first
}

describe("createBackups", () => {
  test("says how the backups stand before they start: none taken, nothing owed, nothing failed, no second folder", () => {
    const { backups } = backingUp(openBench())

    expect(backups.standing()).toEqual({ newestAt: null, owed: false, failed: false, secondFolder: "none" })
  })

  test("keeps the database's folder and the backups folder out of Time Machine as they start", () => {
    const bench = backingUp(openBench())

    bench.backups.start()

    expect(bench.timeMachine.calls).toEqual([[bench.paths.dbDir, bench.paths.backupsDir]])
  })

  test("logs once that Time Machine did not exclude the folders, and goes on with the backups", async () => {
    const timeMachine = new MemoryTimeMachine()
    timeMachine.failWith(new TimeMachineError("tmutil addexclusion exited with 1"))
    const bench = backingUp(openBench(), undefined, timeMachine)

    startOverdue(bench)
    await after(bench, 60_000)
    await after(bench, 86_400_000)

    expect(fieldsOf(bench, "time_machine_not_excluded")).toEqual([
      { folders: 2, error: "TimeMachineError", message: "tmutil addexclusion exited with 1" }
    ])
    expect(events(bench)).toEqual(["time_machine_not_excluded", "backup_taken", "backup_taken"])
    expect(timeMachine.calls).toHaveLength(1)
  })

  test("takes an overdue backup at the first look, a minute after the start, and not before", async () => {
    const bench = backingUp(openBench())

    startOverdue(bench)
    await after(bench, 59_999)
    expect(backupsFolder(bench)).toEqual([])
    await after(bench, 1)

    const taken = backupAt(START + 60_000)
    expect(backupsFolder(bench)).toEqual([taken])
    const bytes = fs.statSync(path.join(bench.paths.backupsDir, taken)).size
    expect(fieldsOf(bench, "backup_taken")).toEqual([{ ms: 0, bytes, rewrote: false, pruned: 0 }])
    expect(bench.backups.standing()).toEqual({
      newestAt: new Date(START + 60_000).toISOString(),
      owed: false,
      failed: false,
      secondFolder: "none"
    })
    bench.logger.assertNoContent([bench.paths.home])
  })

  test("takes a backup a day after the newest, not a millisecond sooner, and keeps the three newest", async () => {
    const bench = backingUp(openBench())
    startOverdue(bench)
    await after(bench, 60_000)
    const taken = [backupAt(bench.clock.now())]

    for (let day = 1; day <= 4; day += 1) {
      await after(bench, 86_399_999)
      expect(backupsFolder(bench)).toEqual(taken.slice(-3))
      await after(bench, 1)
      taken.push(backupAt(bench.clock.now()))
      expect(backupsFolder(bench)).toEqual(taken.slice(-3))
    }

    expect(fieldsOf(bench, "backup_taken").map((fields) => fields.pruned)).toEqual([0, 0, 0, 1, 1])
    expect(bench.backups.standing().newestAt).toBe(new Date(bench.clock.now()).toISOString())
  })

  test("rewrites the file five minutes after an erasure, then takes a fresh backup and keeps it alone", async () => {
    const bench = backingUp(openBench())
    const first = await erasedTwoHoursAfterABackup(bench)

    expect(freePages(bench)).toBeGreaterThan(0)
    await after(bench, 299_999)
    expect(backupsFolder(bench)).toEqual([first])
    expect(bench.backups.standing().owed).toBe(true)
    await after(bench, 1)

    expect(events(bench)).toEqual(["backup_taken", "rewritten", "backup_taken"])
    const fresh = backupAt(bench.clock.now())
    expect(backupsFolder(bench)).toEqual([fresh])
    expect(fieldsOf(bench, "rewritten")).toEqual([
      { mergeSteps: expect.any(Number), mergeMs: 0, vacuumMs: 0, bytesBefore: expect.any(Number), bytesAfter: expect.any(Number) }
    ])
    const bytes = fs.statSync(path.join(bench.paths.backupsDir, fresh)).size
    expect(fieldsOf(bench, "backup_taken").at(-1)).toEqual({ ms: 0, bytes, rewrote: true, pruned: 1 })
    expect(bench.backups.standing()).toMatchObject({ owed: false, failed: false })
    expect(readBackupState(bench.db)).toMatchObject({ erasures: 1, rewrittenThrough: 1, owedSince: null })
    expect(freePages(bench)).toBe(0)
    expect(filesHolding(bench.paths.home, phraseOf("rota-1"))).toEqual([])
    expect(filesHolding(bench.paths.home, phraseOf("rota-2"))).toEqual([path.join("backups", fresh), path.join("db", "kuroko.db")])
  })

  test("takes an overdue backup at the first look though one named a year later than the clock is there, and the next a day after it", async () => {
    const bench = backingUp(openBench())
    const ahead = backupAhead(bench, 365 * 86_400_000)
    startOverdue(bench)
    expect(bench.backups.standing().newestAt).toBeNull()

    await after(bench, 60_000)
    const first = backupAt(bench.clock.now())
    expect(backupsFolder(bench)).toEqual([first, ahead])
    await after(bench, 86_399_999)
    expect(backupsFolder(bench)).toEqual([first, ahead])
    await after(bench, 1)

    expect(backupsFolder(bench)).toEqual([first, backupAt(bench.clock.now()), ahead])
    expect(bench.backups.standing().newestAt).toBe(new Date(bench.clock.now()).toISOString())
  })

  test("after an erasure, counts a backup named a day later than the clock as none: the run comes at the first look, and deletes it", async () => {
    const bench = backingUp(openBench())
    writeChunks(bench)
    const ahead = backupAhead(bench, 86_400_000)
    startOverdue(bench)
    erase(bench, "rota-1")
    expect(filesHolding(bench.paths.home, phraseOf("rota-1"))).toContain(path.join("backups", ahead))

    await after(bench, 59_999)
    expect(events(bench)).toEqual([])
    await after(bench, 1)

    expect(events(bench)).toEqual(["rewritten", "backup_taken"])
    expect(backupsFolder(bench)).toEqual([backupAt(bench.clock.now())])
    expect(bench.backups.standing()).toMatchObject({ newestAt: new Date(bench.clock.now()).toISOString(), owed: false })
    expect(filesHolding(bench.paths.home, phraseOf("rota-1"))).toEqual([])
  })

  test("takes the fresh backup after an erasure marked while the clock read a day later at the next look, not a day later", async () => {
    const bench = backingUp(openBench())
    writeChunks(bench)
    startOverdue(bench)
    await after(bench, 60_000)
    await after(bench, 7_200_000)
    const ahead = new FakeClock(bench.clock.now() + 86_400_000)
    bench.db.transaction(() => {
      expect(deleteChunksFrom(bench.db, { accountId: ACCOUNT, source: "gdrive", unitKey: "doc:rota-1" }, 0)).toBe(1)
      truncateLogSoon({ ...bench, clock: ahead })
    })
    expect(readBackupState(bench.db)).toMatchObject({
      erasedAt: new Date(ahead.now()).toISOString(),
      owedSince: new Date(ahead.now()).toISOString()
    })

    await after(bench, 300_000)

    expect(events(bench)).toEqual(["backup_taken", "rewritten", "backup_taken"])
    expect(backupsFolder(bench)).toEqual([backupAt(bench.clock.now())])
    expect(bench.backups.standing().owed).toBe(false)
    expect(filesHolding(bench.paths.home, phraseOf("rota-1"))).toEqual([])
  })

  test("takes no backup that falls due while live work is under way, and looks again five minutes later", async () => {
    const live = { idle: false }
    const bench = backingUp(openBench(), () => live.idle)

    startOverdue(bench)
    await after(bench, 60_000)
    expect(backupsFolder(bench)).toEqual([])
    live.idle = true
    await after(bench, 299_999)
    expect(backupsFolder(bench)).toEqual([])
    await after(bench, 1)

    expect(backupsFolder(bench)).toEqual([backupAt(bench.clock.now())])
    expect(events(bench)).toEqual(["backup_taken"])
  })

  test("gives up a rewrite when live work begins during the merge, and rewrites five minutes later", async () => {
    let armed = false
    let interrupted = false
    const bench: BackingUp = backingUp(openBench(), () => {
      if (!armed || interrupted || !merging(bench)) return true
      interrupted = true
      return false
    })
    const first = await erasedTwoHoursAfterABackup(bench)
    armed = true

    await after(bench, 300_000)
    expect(interrupted).toBe(true)
    expect(events(bench)).toEqual(["backup_taken", "backup_abandoned"])
    expect(fieldsOf(bench, "backup_abandoned")).toEqual([{ stage: "merge" }])
    expect(readBackupState(bench.db)).toMatchObject({ erasures: 1, rewrittenThrough: 0 })
    expect(backupsFolder(bench)).toEqual([first])
    await after(bench, 299_999)
    expect(events(bench)).toEqual(["backup_taken", "backup_abandoned"])
    await after(bench, 1)

    expect(events(bench)).toEqual(["backup_taken", "backup_abandoned", "rewritten", "backup_taken"])
    expect(backupsFolder(bench)).toEqual([backupAt(bench.clock.now())])
    expect(readBackupState(bench.db)).toMatchObject({ erasures: 1, rewrittenThrough: 1, owedSince: null })
    expect(merging(bench)).toBe(false)
  })

  test("gives up a rewrite when live work begins as the merge ends, before the file is written anew", async () => {
    let armed = false
    let merged = false
    let interrupted = false
    const bench: BackingUp = backingUp(openBench(), () => {
      if (!armed || interrupted) return true
      if (merging(bench)) merged = true
      if (!merged || merging(bench)) return true
      interrupted = true
      return false
    })
    await erasedTwoHoursAfterABackup(bench)
    armed = true

    await after(bench, 300_000)

    expect(interrupted).toBe(true)
    expect(events(bench)).toEqual(["backup_taken", "backup_abandoned"])
    expect(fieldsOf(bench, "backup_abandoned")).toEqual([{ stage: "merge" }])
    expect(readBackupState(bench.db)).toMatchObject({ erasures: 1, rewrittenThrough: 0 })
  })

  test("gives up a copy when live work begins once it is made, and copies five minutes later without a second rewrite", async () => {
    let armed = false
    let interrupted = false
    const bench: BackingUp = backingUp(openBench(), () => {
      if (!armed || interrupted || !copying(bench)) return true
      interrupted = true
      return false
    })
    const first = await erasedTwoHoursAfterABackup(bench)
    armed = true

    await after(bench, 300_000)
    expect(interrupted).toBe(true)
    expect(events(bench)).toEqual(["backup_taken", "rewritten", "backup_abandoned"])
    expect(fieldsOf(bench, "backup_abandoned")).toEqual([{ stage: "copy" }])
    expect(backupsFolder(bench)).toEqual([first])
    expect(bench.backups.standing().owed).toBe(true)
    await after(bench, 299_999)
    expect(backupsFolder(bench)).toEqual([first])
    await after(bench, 1)

    expect(events(bench)).toEqual(["backup_taken", "rewritten", "backup_abandoned", "backup_taken"])
    expect(fieldsOf(bench, "backup_taken").at(-1)).toMatchObject({ rewrote: false, pruned: 1 })
    expect(backupsFolder(bench)).toEqual([backupAt(bench.clock.now())])
    expect(bench.backups.standing().owed).toBe(false)
  })

  test("an erasure during the merge stays owed: the backup is taken, and the next run an hour after it rewrites again", async () => {
    let armed = false
    let erasedDuringMerge = false
    const bench: BackingUp = backingUp(openBench(), () => {
      if (armed && !erasedDuringMerge && merging(bench)) {
        erase(bench, "rota-2")
        erasedDuringMerge = true
      }
      return true
    })
    await erasedTwoHoursAfterABackup(bench)
    armed = true

    await after(bench, 300_000)
    expect(erasedDuringMerge).toBe(true)
    const run = backupAt(bench.clock.now())
    expect(backupsFolder(bench)).toEqual([run])
    expect(readBackupState(bench.db)).toMatchObject({ erasures: 2, rewrittenThrough: 1 })
    expect(bench.backups.standing().owed).toBe(true)
    await after(bench, 3_599_999)
    expect(backupsFolder(bench)).toEqual([run])
    await after(bench, 1)

    expect(events(bench)).toEqual(["backup_taken", "rewritten", "backup_taken", "rewritten", "backup_taken"])
    expect(backupsFolder(bench)).toEqual([backupAt(bench.clock.now())])
    expect(readBackupState(bench.db)).toMatchObject({ erasures: 2, rewrittenThrough: 2, owedSince: null })
    expect(filesHolding(bench.paths.home, phraseOf("rota-2"))).toEqual([])
  })

  test("an erasure during the copy stays owed: the copy is kept, and the next run an hour after it rewrites again", async () => {
    let armed = false
    let erasedDuringCopy = false
    const bench: BackingUp = backingUp(openBench(), () => {
      if (armed && !erasedDuringCopy && copying(bench)) {
        erase(bench, "rota-2")
        erasedDuringCopy = true
      }
      return true
    })
    await erasedTwoHoursAfterABackup(bench)
    armed = true

    await after(bench, 300_000)
    expect(erasedDuringCopy).toBe(true)
    const run = backupAt(bench.clock.now())
    expect(backupsFolder(bench)).toEqual([run])
    expect(filesHolding(bench.paths.backupsDir, phraseOf("rota-2"))).toEqual([run])
    expect(readBackupState(bench.db)).toMatchObject({ erasures: 2, rewrittenThrough: 1 })
    expect(bench.backups.standing().owed).toBe(true)
    await after(bench, 3_599_999)
    expect(backupsFolder(bench)).toEqual([run])
    await after(bench, 1)

    expect(events(bench)).toEqual(["backup_taken", "rewritten", "backup_taken", "rewritten", "backup_taken"])
    expect(backupsFolder(bench)).toEqual([backupAt(bench.clock.now())])
    expect(bench.backups.standing().owed).toBe(false)
    expect(filesHolding(bench.paths.home, phraseOf("rota-2"))).toEqual([])
  })

  test("a copy that fails keeps the older backups, says so, and is tried again an hour later", async () => {
    const bench = backingUp(openBench())
    const first = await erasedTwoHoursAfterABackup(bench)
    // A folder standing under the unfinished copy's name, which follows from the clock, keeps the copy from being written.
    const unfinished = `${backupAt(bench.clock.now() + 300_000)}.partial`
    fs.mkdirSync(path.join(bench.paths.backupsDir, unfinished))

    await after(bench, 300_000)
    expect(events(bench)).toEqual(["backup_taken", "rewritten", "backup_failed"])
    expect(fieldsOf(bench, "backup_failed")).toEqual([{ stage: "copy", error: "Error", code: "EEXIST" }])
    expect(backupsFolder(bench)).toEqual([first, unfinished])
    expect(bench.backups.standing()).toMatchObject({ owed: true, failed: true })
    fs.rmdirSync(path.join(bench.paths.backupsDir, unfinished))
    await after(bench, 3_599_999)
    expect(events(bench)).toEqual(["backup_taken", "rewritten", "backup_failed"])
    expect(backupsFolder(bench)).toEqual([first])
    await after(bench, 1)

    expect(events(bench)).toEqual(["backup_taken", "rewritten", "backup_failed", "backup_taken"])
    expect(fieldsOf(bench, "backup_taken").at(-1)).toMatchObject({ rewrote: false, pruned: 1 })
    expect(backupsFolder(bench)).toEqual([backupAt(bench.clock.now())])
    expect(bench.backups.standing()).toMatchObject({ owed: false, failed: false })
  })

  test("a copy that fails its check keeps the older backups, counts as failed, and says in how many tables it failed", async () => {
    const bench = backingUp(openBench())
    bench.db.exec("CREATE TABLE probe (v TEXT) STRICT; CREATE INDEX probe_v ON probe (v)")
    bench.db.transaction(() => {
      for (let row = 0; row < 2_000; row += 1) bench.db.run("INSERT INTO probe (v) VALUES (?)", `value ${row} ${"x".repeat(40)}`)
    })
    startOverdue(bench)
    await after(bench, 60_000)
    const first = backupAt(bench.clock.now())
    // Once the log is in the file, the index's root page there is zeroed: the copy takes the page as it is, and only its check finds it.
    expect(truncateLog(bench.db)).toBe(true)
    const root = bench.db.get<{ rootpage: number }>("SELECT rootpage FROM sqlite_schema WHERE name = 'probe_v'")?.rootpage
    const pageSize = bench.db.get<{ page_size: number }>("PRAGMA page_size")?.page_size
    if (root === undefined || pageSize === undefined) throw new Error("the store has no index probe_v")
    const handle = fs.openSync(bench.paths.dbFile, "r+")
    try {
      fs.writeSync(handle, Buffer.alloc(pageSize), 0, pageSize, (root - 1) * pageSize)
    } finally {
      fs.closeSync(handle)
    }

    await after(bench, 86_400_000)

    expect(events(bench)).toEqual(["backup_taken", "backup_failed"])
    expect(fieldsOf(bench, "backup_failed")).toEqual([
      { stage: "check", error: "CopyCheckFailedError", message: "the copy failed its check in 1 of its tables", tables: 1 }
    ])
    expect(backupsFolder(bench)).toEqual([first])
    expect(bench.backups.standing()).toMatchObject({ owed: false, failed: true })
  })

  test("a store the disk has no room to rewrite is left as it is, counts as failed, and is tried again an hour later", async () => {
    const bench = backingUp(openBench())
    const first = await erasedTwoHoursAfterABackup(bench)
    // A log far larger than any disk, which takes no room of its own: what it held is left where it was.
    const log = `${bench.paths.dbFile}-wal`
    const logBytes = fs.statSync(log).size
    fs.truncateSync(log, 2 ** 43)

    await after(bench, 300_000)
    fs.truncateSync(log, logBytes)
    expect(events(bench)).toEqual(["backup_taken", "rewrite_skipped", "backup_failed"])
    expect(fieldsOf(bench, "rewrite_skipped")).toEqual([
      { reason: "no_room", freeBytes: expect.any(Number), neededBytes: 2 * (fs.statSync(bench.paths.dbFile).size + 2 ** 43) }
    ])
    expect(fieldsOf(bench, "backup_failed")).toEqual([{ stage: "rewrite" }])
    expect(readBackupState(bench.db)).toMatchObject({ erasures: 1, rewrittenThrough: 0 })
    expect(backupsFolder(bench)).toEqual([first])
    expect(bench.backups.standing()).toMatchObject({ owed: true, failed: true })
    await after(bench, 3_599_999)
    expect(events(bench)).toEqual(["backup_taken", "rewrite_skipped", "backup_failed"])
    await after(bench, 1)

    expect(events(bench)).toEqual(["backup_taken", "rewrite_skipped", "backup_failed", "rewritten", "backup_taken"])
    expect(backupsFolder(bench)).toEqual([backupAt(bench.clock.now())])
    expect(bench.backups.standing()).toMatchObject({ owed: false, failed: false })
  })

  test("a rewrite that throws keeps the older backups, counts as failed, and is tried again an hour later", async () => {
    let armed = false
    let merged = false
    let inTransaction = false
    const bench: BackingUp = backingUp(openBench(), () => {
      if (!armed || inTransaction) return true
      if (merging(bench)) merged = true
      if (!merged || merging(bench)) return true
      // A transaction left open on the main connection as the merge ends: the VACUUM that comes next refuses to run inside it.
      bench.db.exec("BEGIN")
      inTransaction = true
      return true
    })
    const first = await erasedTwoHoursAfterABackup(bench)
    armed = true

    await after(bench, 300_000)
    bench.db.exec("ROLLBACK")
    expect(inTransaction).toBe(true)
    expect(events(bench)).toEqual(["backup_taken", "backup_failed"])
    expect(fieldsOf(bench, "backup_failed")).toEqual([{ stage: "rewrite", error: "Error", code: "ERR_SQLITE_ERROR" }])
    expect(readBackupState(bench.db)).toMatchObject({ erasures: 1, rewrittenThrough: 0 })
    expect(backupsFolder(bench)).toEqual([first])
    expect(bench.backups.standing()).toMatchObject({ owed: true, failed: true })
    await after(bench, 3_599_999)
    expect(events(bench)).toEqual(["backup_taken", "backup_failed"])
    await after(bench, 1)

    expect(events(bench)).toEqual(["backup_taken", "backup_failed", "rewritten", "backup_taken"])
    expect(backupsFolder(bench)).toEqual([backupAt(bench.clock.now())])
    expect(bench.backups.standing()).toMatchObject({ owed: false, failed: false })
  })

  test("copies, settles and prunes nothing until the log the rewrite filled is emptied into the file, and rewrites once", async () => {
    const bench = backingUp(openBench())
    const first = await erasedTwoHoursAfterABackup(bench)
    // A read transaction on a connection of the test's own: the rewrite runs beside it, and the log cannot be emptied under it.
    const reader = new DatabaseSync(bench.paths.dbFile, { readOnly: true })
    onTestFinished(() => reader.close())
    reader.exec("BEGIN")
    reader.prepare("SELECT count(*) AS n FROM chunk").get()
    const truncationJobs = (): number | undefined =>
      bench.db.get<{ n: number }>("SELECT count(*) AS n FROM job WHERE kind = ?", TRUNCATE_LOG_JOB)?.n
    const jobsBefore = truncationJobs()
    const stateBefore = readBackupState(bench.db)

    await after(bench, 300_000)
    expect(events(bench)).toEqual(["backup_taken", "rewritten", "log_not_emptied_after_rewrite"])
    expect(backupsFolder(bench)).toEqual([first])
    expect(bench.backups.standing().owed).toBe(true)
    expect(truncationJobs()).toBe(jobsBefore)
    expect(readBackupState(bench.db)).toEqual({ ...stateBefore, rewrittenThrough: 1 })
    await after(bench, 300_000)
    expect(events(bench)).toEqual(["backup_taken", "rewritten", "log_not_emptied_after_rewrite"])
    expect(backupsFolder(bench)).toEqual([first])
    reader.exec("COMMIT")
    await after(bench, 299_999)
    expect(backupsFolder(bench)).toEqual([first])
    await after(bench, 1)

    expect(events(bench)).toEqual(["backup_taken", "rewritten", "log_not_emptied_after_rewrite", "backup_taken"])
    expect(fieldsOf(bench, "backup_taken").at(-1)).toMatchObject({ rewrote: false, pruned: 1 })
    expect(backupsFolder(bench)).toEqual([backupAt(bench.clock.now())])
    expect(bench.backups.standing().owed).toBe(false)
    expect(truncationJobs()).toBe(jobsBefore)
    expect(filesHolding(bench.paths.home, phraseOf("rota-1"))).toEqual([])
  })

  test("says once for each rewrite, not once in the core's life, that the log the rewrite filled could not be emptied", async () => {
    const bench = backingUp(openBench())
    await erasedTwoHoursAfterABackup(bench)
    const reader = new DatabaseSync(bench.paths.dbFile, { readOnly: true })
    onTestFinished(() => reader.close())
    // A read transaction on a connection of the test's own, begun after an erasure: the log cannot be emptied under it.
    const holdTheLog = (): void => {
      reader.exec("BEGIN")
      reader.prepare("SELECT count(*) AS n FROM chunk").get()
    }

    holdTheLog()
    await after(bench, 300_000)
    await after(bench, 300_000)
    reader.exec("COMMIT")
    await after(bench, 300_000)
    erase(bench, "rota-2")
    holdTheLog()
    await after(bench, 3_600_000)
    await after(bench, 300_000)
    reader.exec("COMMIT")

    expect(events(bench)).toEqual([
      "backup_taken",
      "rewritten",
      "log_not_emptied_after_rewrite",
      "backup_taken",
      "rewritten",
      "log_not_emptied_after_rewrite"
    ])
    expect(readBackupState(bench.db)).toMatchObject({ erasures: 2, rewrittenThrough: 2 })
  })

  test("a stop during a copy resolves once the copy has ended, and leaves no unfinished copy and no new backup", async () => {
    let stopped: Promise<void> | undefined
    let leftWhenStopped: string[] | undefined
    const bench: BackingUp = backingUp(openBench(), () => {
      if (stopped === undefined && copying(bench)) {
        stopped = bench.backups.stop().then(() => {
          leftWhenStopped = backupsFolder(bench)
        })
      }
      return true
    })
    startOverdue(bench)

    await after(bench, 60_000)
    await stopped

    expect(stopped).toBeDefined()
    expect(leftWhenStopped).toEqual([])
    expect(events(bench)).toEqual(["backup_abandoned"])
    expect(fieldsOf(bench, "backup_abandoned")).toEqual([{ stage: "check" }])
  })

  test("a stop ends the exclusion the start asked Time Machine for while it is still under way, and says nothing of it", async () => {
    const timeMachine = new MemoryTimeMachine()
    timeMachine.hold()
    const bench = backingUp(openBench(), undefined, timeMachine)
    startOverdue(bench)
    expect(timeMachine.waiting).toBe(1)

    await bench.backups.stop()
    await bench.clock.turn()

    expect(timeMachine.waiting).toBe(0)
    expect(events(bench)).toEqual([])
  })

  test("a stop before the first look leaves no look and no timer", async () => {
    const clock = new CountingClock(START)
    const bench = backingUp(openBench(clock))
    startOverdue(bench)

    await bench.backups.stop()
    expect(clock.pendingTimers).toBe(0)
    await after(bench, 60_000)

    expect(backupsFolder(bench)).toEqual([])
    expect(events(bench)).toEqual([])
  })

  test("a stop that comes once the first look fell due, before it began, leaves no look", async () => {
    const bench = backingUp(openBench())
    startOverdue(bench)

    bench.clock.advance(60_000)
    await bench.backups.stop()
    await bench.backups.settled()

    expect(backupsFolder(bench)).toEqual([])
    expect(events(bench)).toEqual([])
  })

  test("logs whatever a look throws, and looks again five minutes later", async () => {
    const bench = backingUp(openBench())
    startOverdue(bench)
    fs.rmSync(bench.paths.backupsDir, { recursive: true })
    fs.writeFileSync(bench.paths.backupsDir, "")

    await after(bench, 60_000)
    expect(backupRecords(bench)).toEqual([
      { level: "error", scope: "backups", event: "look_failed", fields: { error: "Error", code: "ENOTDIR" } }
    ])
    fs.rmSync(bench.paths.backupsDir)
    fs.mkdirSync(bench.paths.backupsDir, { mode: 0o700 })
    await after(bench, 299_999)
    expect(backupsFolder(bench)).toEqual([])
    await after(bench, 1)

    expect(backupsFolder(bench)).toEqual([backupAt(bench.clock.now())])
    expect(events(bench)).toEqual(["look_failed", "backup_taken"])
  })
})

// The folder of Kuroko's own inside the one named, which alone holds the copies there.
const OWN_FOLDER = "Kuroko backups"
const NOT_MACOS = process.platform !== "darwin"

/** Puts a backup out of reach of every deletion for a while: its file goes into a folder under its own name, which no removal of a file takes. */
function undeletable(dir: string, name: string): void {
  const file = path.join(dir, name)
  fs.renameSync(file, `${file} kept`)
  fs.mkdirSync(file)
  fs.renameSync(`${file} kept`, path.join(file, name))
}

/** A folder of the test's own to name as the second one, beside the data folder, made unless told otherwise; its name holds #. */
function namedFolder(made = true): string {
  const named = path.join(tempDir(), "second #2")
  if (made) fs.mkdirSync(named)
  return named
}

/** What Kuroko's folder inside the one named holds, by name. */
function ownFolder(named: string): string[] {
  return fs.readdirSync(path.join(named, OWN_FOLDER)).sort()
}

/**
 * Two backups of another store in Kuroko's folder inside the one named, as a lost disk's Kuroko or another data folder naming the
 * same folder leaves them: the store began its backups at `startedAt`, or has no record of it. Resolves to their names.
 */
function backupsOfAnotherStore(named: string, startedAt: string | null): string[] {
  const own = path.join(named, OWN_FOLDER)
  fs.mkdirSync(own)
  const other = openBench()
  if (startedAt !== null) startBackupState(other.db, startedAt)
  return [5, 4].map((days) => {
    const clock = new FakeClock(START - days * 86_400_000)
    return path.basename(backupDatabase(other.db, { dir: own, clock, logger: new MemoryLogger() }))
  })
}

/** Whether a copy into Kuroko's folder is under way: its unfinished file lies there only then. */
function copyingInto(named: string): boolean {
  const own = path.join(named, OWN_FOLDER)
  return fs.existsSync(own) && fs.readdirSync(own).some((name) => name.endsWith(".partial"))
}

describe("createBackups with a second folder", () => {
  test("copies each backup into a folder of Kuroko's own inside the one named, for the owner only, and prunes it as the data folder", async () => {
    const named = namedFolder()
    const bench = backingUp(openBench(), undefined, undefined, () => named)
    startOverdue(bench)
    expect(bench.backups.standing().secondFolder).toBe("behind")

    await after(bench, 60_000)
    const first = backupAt(bench.clock.now())
    expect(fs.readdirSync(named)).toEqual([OWN_FOLDER])
    expect(ownFolder(named)).toEqual([first])
    expect([path.join(named, OWN_FOLDER), path.join(named, OWN_FOLDER, first)].map(fileMode)).toEqual(["700", "600"])
    expect(fs.readFileSync(path.join(named, OWN_FOLDER, first))).toEqual(fs.readFileSync(path.join(bench.paths.backupsDir, first)))
    expect(bench.backups.standing().secondFolder).toBe("current")
    const taken = [first]
    for (let day = 1; day <= 3; day += 1) {
      await after(bench, 86_400_000)
      taken.push(backupAt(bench.clock.now()))
      expect(ownFolder(named)).toEqual(taken.slice(-3))
    }

    expect(backupsFolder(bench)).toEqual(taken.slice(-3))
    expect(events(bench)).toEqual(["backup_taken", "backup_taken", "backup_taken", "backup_taken"])
    expect(bench.backups.standing().secondFolder).toBe("current")
    bench.logger.assertNoContent([named, path.basename(named), OWN_FOLDER])
  })

  test("after an erasure, leaves the fresh backup alone in both folders, and every file of the user's where it was", async () => {
    const named = namedFolder()
    const bench = backingUp(openBench(), undefined, undefined, () => named)
    const first = await erasedTwoHoursAfterABackup(bench)
    fs.writeFileSync(path.join(named, "notes.txt"), "the user's own")
    fs.writeFileSync(path.join(named, OWN_FOLDER, "read me.txt"), "the user's own")
    expect(filesHolding(named, phraseOf("rota-1"))).toEqual([path.join(OWN_FOLDER, first)])

    await after(bench, 300_000)

    const fresh = backupAt(bench.clock.now())
    expect(backupsFolder(bench)).toEqual([fresh])
    expect(fs.readdirSync(named).sort()).toEqual([OWN_FOLDER, "notes.txt"])
    expect(ownFolder(named)).toEqual([fresh, "read me.txt"])
    expect(filesHolding(named, phraseOf("rota-1"))).toEqual([])
    expect(filesHolding(named, phraseOf("rota-2"))).toEqual([path.join(OWN_FOLDER, fresh)])
    expect(bench.backups.standing()).toMatchObject({ owed: false, secondFolder: "current" })
  })

  // Health is asked every few seconds, and a share that stopped answering would hold the core's loop for as long as it waits.
  test("says how the second folder stands as the last look into it found, and reads none of it to say so", async () => {
    const named = namedFolder()
    const setting: { named: string | null } = { named }
    const bench = backingUp(openBench(), undefined, undefined, () => setting.named)
    startOverdue(bench)
    expect(bench.backups.standing().secondFolder).toBe("behind")
    await after(bench, 60_000)
    expect(bench.backups.standing().secondFolder).toBe("current")

    fs.renameSync(named, `${named} away`)
    expect(bench.backups.standing().secondFolder).toBe("current")
    await after(bench, 300_000)
    expect(bench.backups.standing().secondFolder).toBe("unreachable")
    fs.renameSync(`${named} away`, named)
    expect(bench.backups.standing().secondFolder).toBe("unreachable")
    setting.named = namedFolder()
    expect(bench.backups.standing().secondFolder).toBe("behind")
    setting.named = null
    expect(bench.backups.standing().secondFolder).toBe("none")
    setting.named = named
    expect(bench.backups.standing().secondFolder).toBe("unreachable")
    await after(bench, 300_000)

    expect(bench.backups.standing().secondFolder).toBe("current")
  })

  test("copies there the newest backup named no later than the clock, and none named later", async () => {
    const named = namedFolder()
    const bench = backingUp(openBench(), undefined, undefined, () => named)
    backupAhead(bench, 365 * 86_400_000)
    startOverdue(bench)

    await after(bench, 60_000)

    expect(ownFolder(named)).toEqual([backupAt(bench.clock.now())])
    expect(bench.backups.standing()).toMatchObject({ newestAt: new Date(bench.clock.now()).toISOString(), secondFolder: "current" })
  })

  test("leaves there the backups of another store at a quiet look before it has taken any of its own", async () => {
    const named = namedFolder()
    const others = backupsOfAnotherStore(named, null)
    const bench = backingUp(openBench(), undefined, undefined, () => named)
    // A store that has just begun its backups: its first is a day away, so its first look is a quiet one.
    startBackupState(bench.db, new Date(bench.clock.now()).toISOString())
    bench.backups.start()

    await after(bench, 60_000)

    expect(backupsFolder(bench)).toEqual([])
    expect(ownFolder(named)).toEqual(others)
  })

  test("after an erasure, prunes there the backups of its own store alone: another store's, and a file that cannot be read, stay", async () => {
    const named = namedFolder()
    const others = backupsOfAnotherStore(named, new Date(START - 10 * 86_400_000).toISOString())
    const unreadable = backupAt(START - 86_400_000)
    fs.writeFileSync(path.join(named, OWN_FOLDER, unreadable), "no database")
    const bench = backingUp(openBench(), undefined, undefined, () => named)
    const first = await erasedTwoHoursAfterABackup(bench)
    expect(ownFolder(named)).toEqual([...others, unreadable, first].sort())

    await after(bench, 300_000)

    const fresh = backupAt(bench.clock.now())
    expect(backupsFolder(bench)).toEqual([fresh])
    expect(ownFolder(named)).toEqual([...others, unreadable, fresh].sort())
    expect(filesHolding(named, phraseOf("rota-1"))).toEqual([])
    expect(bench.logger.records.filter((record) => record.scope === "store")).toEqual([])
  })

  test("after an erasure, keeps owing while an older backup in the data folder cannot be deleted, and settles at the first run after it went", async () => {
    const named = namedFolder()
    const bench = backingUp(openBench(), undefined, undefined, () => named)
    const first = await erasedTwoHoursAfterABackup(bench)
    undeletable(bench.paths.backupsDir, first)

    await after(bench, 300_000)
    const fresh = backupAt(bench.clock.now())
    expect(backupsFolder(bench)).toEqual([first, fresh])
    expect(ownFolder(named)).toEqual([first])
    expect(bench.backups.standing().owed).toBe(true)
    await after(bench, 3_599_999)
    expect(backupsFolder(bench)).toEqual([first, fresh])
    await after(bench, 1)
    const again = backupAt(bench.clock.now())
    expect(backupsFolder(bench)).toEqual([first, again])
    expect(bench.backups.standing().owed).toBe(true)
    fs.rmSync(path.join(bench.paths.backupsDir, first), { recursive: true })
    await after(bench, 3_600_000)

    const last = backupAt(bench.clock.now())
    expect(backupsFolder(bench)).toEqual([last])
    expect(ownFolder(named)).toEqual([last])
    expect(bench.backups.standing()).toMatchObject({ owed: false, secondFolder: "current" })
    expect([...filesHolding(bench.paths.home, phraseOf("rota-1")), ...filesHolding(named, phraseOf("rota-1"))]).toEqual([])
    expect(events(bench)).toEqual(["backup_taken", "rewritten", "backup_taken", "backup_taken", "backup_taken"])
  })

  test.skipIf(NOT_MACOS)(
    "after an erasure, keeps owing while an older backup in Kuroko's folder cannot be deleted, and settles at the first run after it went",
    async () => {
      const named = namedFolder()
      const bench = backingUp(openBench(), undefined, undefined, () => named)
      const first = await erasedTwoHoursAfterABackup(bench)
      const unlock = lockFile(path.join(named, OWN_FOLDER, first))

      await after(bench, 300_000)
      expect(backupsFolder(bench)).toEqual([backupAt(bench.clock.now())])
      expect(ownFolder(named)).toEqual([first])
      expect(bench.backups.standing().owed).toBe(true)
      unlock()
      await after(bench, 3_600_000)

      const last = backupAt(bench.clock.now())
      expect(backupsFolder(bench)).toEqual([last])
      expect(ownFolder(named)).toEqual([last])
      expect(bench.backups.standing()).toMatchObject({ owed: false, secondFolder: "current" })
      expect(filesHolding(named, phraseOf("rota-1"))).toEqual([])
    }
  )

  test("makes nothing while the folder named is not there and says so once, then copies the newest there at the next quiet look once it is back", async () => {
    const named = namedFolder(false)
    const live = { idle: true }
    const bench = backingUp(
      openBench(),
      () => live.idle,
      undefined,
      () => named
    )
    startOverdue(bench)

    await after(bench, 60_000)
    const taken = backupAt(bench.clock.now())
    expect(backupsFolder(bench)).toEqual([taken])
    expect(bench.backups.standing().secondFolder).toBe("unreachable")
    await after(bench, 300_000)
    expect(fs.readdirSync(path.dirname(named))).toEqual([])
    expect(fieldsOf(bench, "second_folder_unreachable")).toEqual([{ reason: "missing" }])
    fs.mkdirSync(named)
    // Health says what the last look found until a look reaches the folder: a busy core's look does not.
    expect(bench.backups.standing().secondFolder).toBe("unreachable")
    live.idle = false
    await after(bench, 300_000)
    expect(bench.backups.standing().secondFolder).toBe("unreachable")
    expect(fs.readdirSync(named)).toEqual([])
    expect(bench.timeMachine.calls).toHaveLength(1)
    live.idle = true
    await after(bench, 299_999)
    expect(fs.readdirSync(named)).toEqual([])
    await after(bench, 1)
    expect(ownFolder(named)).toEqual([taken])
    expect(bench.backups.standing().secondFolder).toBe("current")
    expect(bench.timeMachine.calls).toEqual([[bench.paths.dbDir, bench.paths.backupsDir], [path.join(named, OWN_FOLDER)]])
    // A disk taken away and brought back: each time it goes is said again, whether or not a copy was made between.
    const away = `${named} away`
    fs.renameSync(named, away)
    await after(bench, 300_000)
    expect(bench.backups.standing().secondFolder).toBe("unreachable")
    fs.renameSync(away, named)
    await after(bench, 300_000)
    expect(bench.backups.standing().secondFolder).toBe("current")
    fs.renameSync(named, away)
    await after(bench, 300_000)

    expect(bench.backups.standing().secondFolder).toBe("unreachable")
    expect(fieldsOf(bench, "second_folder_unreachable")).toEqual([{ reason: "missing" }, { reason: "missing" }, { reason: "missing" }])
    expect(events(bench)).toEqual(["backup_taken", "second_folder_unreachable", "second_folder_unreachable", "second_folder_unreachable"])
    expect(bench.timeMachine.calls).toHaveLength(2)
  })

  test("copies nothing there while an erasure is owed, and the fresh backup once it is taken", async () => {
    const named = namedFolder(false)
    const bench = backingUp(openBench(), undefined, undefined, () => named)
    writeChunks(bench)
    startOverdue(bench)
    await after(bench, 60_000)
    await after(bench, 7_200_000)
    // An erasure a minute after a look: the next look, four minutes later, finds it owed and not yet due.
    bench.clock.advance(60_000)
    erase(bench, "rota-1")
    fs.mkdirSync(named)

    await after(bench, 240_000)
    expect(fs.readdirSync(named)).toEqual([])
    // A look while an erasure is owed does not look into the folder, so health still says what the last one found there.
    expect(bench.backups.standing()).toMatchObject({ owed: true, secondFolder: "unreachable" })
    await after(bench, 59_999)
    expect(fs.readdirSync(named)).toEqual([])
    await after(bench, 1)

    const fresh = backupAt(bench.clock.now())
    expect(backupsFolder(bench)).toEqual([fresh])
    expect(ownFolder(named)).toEqual([fresh])
    expect(filesHolding(named, phraseOf("rota-1"))).toEqual([])
    expect(bench.backups.standing()).toMatchObject({ owed: false, secondFolder: "current" })
  })

  test("after a run an erasure during the copy left owed, copies nothing there, and prunes there what the data folder pruned", async () => {
    const named = namedFolder()
    let armed = false
    let erasedDuringCopy = false
    const bench: BackingUp = backingUp(
      openBench(),
      () => {
        if (armed && !erasedDuringCopy && copying(bench)) {
          erase(bench, "rota-2")
          erasedDuringCopy = true
        }
        return true
      },
      undefined,
      () => named
    )
    const first = await erasedTwoHoursAfterABackup(bench)
    expect(ownFolder(named)).toEqual([first])
    armed = true

    await after(bench, 300_000)
    expect(erasedDuringCopy).toBe(true)
    expect(backupsFolder(bench)).toEqual([backupAt(bench.clock.now())])
    expect(ownFolder(named)).toEqual([])
    expect(bench.backups.standing()).toMatchObject({ owed: true, secondFolder: "behind" })
    await after(bench, 3_599_999)
    expect(ownFolder(named)).toEqual([])
    await after(bench, 1)

    expect(ownFolder(named)).toEqual([backupAt(bench.clock.now())])
    expect(filesHolding(named, phraseOf("rota-2"))).toEqual([])
    expect(bench.backups.standing()).toMatchObject({ owed: false, secondFolder: "current" })
  })

  test.each([
    ["the data folder itself", (home: string) => home],
    [
      "a folder in it reached by a link from outside it",
      (home: string) => {
        const inside = path.join(home, "inside #3")
        fs.mkdirSync(inside)
        const link = path.join(tempDir(), "link #3")
        fs.symlinkSync(inside, link)
        return link
      }
    ]
  ])("counts %s as out of reach, and writes nothing in it", async (_label, nameIn) => {
    const opened = openBench()
    const home = path.dirname(path.dirname(opened.db.file))
    const named = nameIn(home)
    const before = fs.readdirSync(named).sort()
    const bench = backingUp(opened, undefined, undefined, () => named)
    startOverdue(bench)

    await after(bench, 60_000)

    expect(backupsFolder(bench)).toEqual([backupAt(bench.clock.now())])
    expect(fs.readdirSync(named).sort()).toEqual(before)
    expect(fs.readdirSync(home, { recursive: true }).filter((name) => name.includes(OWN_FOLDER))).toEqual([])
    expect(bench.backups.standing().secondFolder).toBe("unreachable")
    expect(fieldsOf(bench, "second_folder_unreachable")).toEqual([{ reason: "inside_data_folder" }])
    expect(bench.timeMachine.calls).toEqual([[bench.paths.dbDir, bench.paths.backupsDir]])
  })

  test("copies into a folder beside the data folder whose name begins with the data folder's own", async () => {
    const opened = openBench()
    const named = `${path.dirname(path.dirname(opened.db.file))} second`
    fs.mkdirSync(named)
    onTestFinished(() => fs.rmSync(named, { recursive: true, force: true }))
    const bench = backingUp(opened, undefined, undefined, () => named)
    startOverdue(bench)

    await after(bench, 60_000)

    expect(ownFolder(named)).toEqual([backupAt(bench.clock.now())])
    expect(bench.backups.standing().secondFolder).toBe("current")
  })

  test.each([
    ["a file", "not_a_folder", (named: string) => fs.writeFileSync(named, "the user's own")],
    ["a folder its user cannot write in", "not_writable", (named: string) => fs.mkdirSync(named, { mode: 0o500 })]
  ])("counts %s as out of reach, and writes nothing in it", async (_label, reason, make) => {
    const named = namedFolder(false)
    make(named)
    const held = (): unknown => (fs.statSync(named).isDirectory() ? fs.readdirSync(named) : fs.readFileSync(named, "utf8"))
    const before = held()
    const bench = backingUp(openBench(), undefined, undefined, () => named)
    startOverdue(bench)

    await after(bench, 60_000)

    expect(backupsFolder(bench)).toEqual([backupAt(bench.clock.now())])
    expect(fs.readdirSync(path.dirname(named))).toEqual([path.basename(named)])
    expect(held()).toEqual(before)
    expect(bench.backups.standing().secondFolder).toBe("unreachable")
    expect(fieldsOf(bench, "second_folder_unreachable")).toEqual([{ reason }])
  })

  test("keeps Kuroko's folder out of Time Machine before each copy into it, never the folder named, and copies when that fails", async () => {
    const named = namedFolder()
    const timeMachine = new MemoryTimeMachine()
    // For each copy into Kuroko's folder, by its unfinished name, how many calls Time Machine had when it was first seen.
    const callsAtCopy = new Map<string, number>()
    const bench = backingUp(
      openBench(),
      () => {
        for (const name of copyingInto(named) ? ownFolder(named) : []) {
          if (name.endsWith(".partial") && !callsAtCopy.has(name)) callsAtCopy.set(name, timeMachine.calls.length)
        }
        return true
      },
      timeMachine,
      () => named
    )
    startOverdue(bench)
    await after(bench, 60_000)
    timeMachine.failWith(new TimeMachineError("tmutil addexclusion exited with 1"))

    await after(bench, 86_400_000)
    await after(bench, 86_400_000)

    const own = path.join(named, OWN_FOLDER)
    expect(timeMachine.calls).toEqual([[bench.paths.dbDir, bench.paths.backupsDir], [own], [own], [own]])
    expect([...callsAtCopy.values()]).toEqual([2, 3, 4])
    expect(ownFolder(named)).toEqual(backupsFolder(bench))
    expect(ownFolder(named)).toHaveLength(3)
    expect(fieldsOf(bench, "time_machine_not_excluded")).toEqual([
      { folders: 1, error: "TimeMachineError", message: "tmutil addexclusion exited with 1" }
    ])
    expect(bench.backups.standing().secondFolder).toBe("current")
  })

  test("a stop while Time Machine is asked to exclude Kuroko's folder before a copy there ends that, and resolves without waiting for it", async () => {
    const named = namedFolder()
    const timeMachine = new MemoryTimeMachine()
    const bench = backingUp(openBench(), undefined, timeMachine, () => named)
    startOverdue(bench)
    timeMachine.hold()
    bench.clock.advance(60_000)
    // The first look takes its backup, then waits on Time Machine before its copy into Kuroko's folder.
    for (let turn = 0; turn < 1_000 && timeMachine.waiting === 0; turn += 1) await bench.clock.turn()
    expect(timeMachine.calls).toEqual([[bench.paths.dbDir, bench.paths.backupsDir], [path.join(named, OWN_FOLDER)]])
    let stopped = false

    const stopping = bench.backups.stop().then(() => {
      stopped = true
    })
    for (let turn = 0; turn < 100 && !stopped; turn += 1) await bench.clock.turn()

    expect(stopped).toBe(true)
    await stopping
    expect(timeMachine.waiting).toBe(0)
    expect(ownFolder(named)).toEqual([])
    expect(events(bench)).toEqual(["backup_taken", "backup_abandoned"])
    expect(fieldsOf(bench, "backup_abandoned")).toEqual([{ stage: "second_folder" }])
  })

  test("after an erasure, a copy into Kuroko's folder that fails takes the older backup there all the same, adds nothing, is said once, and stands unreachable until one passes", async () => {
    const named = namedFolder()
    const bench = backingUp(openBench(), undefined, undefined, () => named)
    const first = await erasedTwoHoursAfterABackup(bench)
    // A folder standing under the unfinished copy's name there, which follows from the clock, keeps the copy from being written.
    const unfinished = `${backupAt(bench.clock.now() + 300_000)}.partial`
    fs.mkdirSync(path.join(named, OWN_FOLDER, unfinished))
    expect(ownFolder(named)).toEqual([first, unfinished])

    await after(bench, 300_000)
    const fresh = backupAt(bench.clock.now())
    expect(backupsFolder(bench)).toEqual([fresh])
    expect(ownFolder(named)).toEqual([unfinished])
    expect(filesHolding(named, phraseOf("rota-1"))).toEqual([])
    expect(fieldsOf(bench, "second_folder_unreachable")).toEqual([{ reason: "not_writable", error: "Error", code: "EEXIST" }])
    expect(bench.backups.standing()).toMatchObject({ owed: false, failed: false, secondFolder: "unreachable" })
    await after(bench, 300_000)
    expect(ownFolder(named)).toEqual([unfinished])
    expect(bench.backups.standing().secondFolder).toBe("unreachable")
    fs.rmdirSync(path.join(named, OWN_FOLDER, unfinished))
    await after(bench, 300_000)

    expect(ownFolder(named)).toEqual([fresh])
    expect(bench.backups.standing().secondFolder).toBe("current")
    expect(events(bench)).toEqual(["backup_taken", "rewritten", "backup_taken", "second_folder_unreachable"])
  })

  test.each([
    ["as Time Machine was asked, before anything is written there", (named: string, calls: number) => calls === 3 && !copyingInto(named)],
    ["once the copy is written there, before its check", (named: string) => copyingInto(named)]
  ])(
    "after an erasure, gives up the copy into Kuroko's folder when live work began %s, having taken the older backup there, and copies five minutes later",
    async (_when, begins) => {
      const named = namedFolder()
      const timeMachine = new MemoryTimeMachine()
      let armed = false
      let interrupted = false
      const bench = backingUp(
        openBench(),
        () => {
          if (!armed || interrupted || !begins(named, timeMachine.calls.length)) return true
          interrupted = true
          return false
        },
        timeMachine,
        () => named
      )
      const first = await erasedTwoHoursAfterABackup(bench)
      expect(ownFolder(named)).toEqual([first])
      armed = true

      await after(bench, 300_000)
      const fresh = backupAt(bench.clock.now())
      expect(interrupted).toBe(true)
      expect(events(bench)).toEqual(["backup_taken", "rewritten", "backup_taken", "backup_abandoned"])
      expect(fieldsOf(bench, "backup_abandoned")).toEqual([{ stage: "second_folder" }])
      expect(backupsFolder(bench)).toEqual([fresh])
      expect(ownFolder(named)).toEqual([])
      expect(bench.backups.standing().secondFolder).toBe("behind")
      await after(bench, 299_999)
      expect(ownFolder(named)).toEqual([])
      await after(bench, 1)

      expect(ownFolder(named)).toEqual([fresh])
      expect(bench.backups.standing().secondFolder).toBe("current")
    }
  )

  test("prunes nothing in a folder that is no longer named", async () => {
    const named = namedFolder()
    const setting: { named: string | null } = { named }
    const bench = backingUp(openBench(), undefined, undefined, () => setting.named)
    const first = await erasedTwoHoursAfterABackup(bench)
    expect(ownFolder(named)).toEqual([first])
    setting.named = null
    expect(bench.backups.standing().secondFolder).toBe("none")

    await after(bench, 300_000)

    expect(backupsFolder(bench)).toEqual([backupAt(bench.clock.now())])
    expect(ownFolder(named)).toEqual([first])
    expect(events(bench)).toEqual(["backup_taken", "rewritten", "backup_taken"])
  })
})
