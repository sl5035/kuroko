import fs from "node:fs"
import path from "node:path"
import { isoTime } from "../ingest/encoding"
import type { Clock } from "../platform/clock"
import { KurokoError } from "../platform/errors"
import { errorFields, type LogFields, type Logger } from "../platform/logger"
import type { HomePaths } from "../platform/paths"
import type { TimeMachine } from "../platform/timeMachine"
import {
  BACKUPS_KEPT,
  backupTakenAt,
  CopyAbandonedError,
  CopyCheckFailedError,
  keepOnly,
  keepOnlyOwn,
  newestBackup,
  placeCopy,
  pruneBackups,
  takeBackup
} from "../store/backup"
import { markRewritten, readBackupState, settleOwed, startBackupState, type BackupState } from "../store/backupState"
import { truncateLog, type Db } from "../store/database"
import { freeBytesAt, hasRoomToRewrite, mergeFullTextIndexes, rewriteDatabase } from "../store/rewrite"

/** A day: the newest backup's age at which the next is due, or the store's while it has none. */
export const BACKUP_EVERY_MS = 86_400_000
/** How long the backups wait after the newest erasure, so that a burst of them is one rewrite. */
export const ERASURE_QUIET_MS = 300_000
/** A fresh backup comes at most this long after the first erasure it follows. */
export const ERASURE_BACKUP_WITHIN_MS = 3_600_000
/** A fresh backup comes no sooner than this long after the newest backup: erasures inside an hour share one. */
export const ERASURE_BACKUP_SPACING_MS = 3_600_000
/** The longest the backups go without looking whether something is due. */
export const LOOK_EVERY_MS = 300_000
/** How long after a start the backups first look: the start and the first calls of windows never wait for a rewrite. */
export const START_GRACE_MS = 60_000
/** How long the backups wait after a rewrite or a copy failed, before they try again. */
export const RETRY_AFTER_FAILURE_MS = 3_600_000
/** The folder of Kuroko's own, inside the second folder, that holds the copies there and alone is kept out of Time Machine. */
export const SECOND_FOLDER_NAME = "Kuroko backups"

/** How the backups stand, as health reports it. */
export interface BackupStanding {
  /** When the newest backup in the data folder named no later than the clock was taken; null while there is none. */
  newestAt: string | null
  /** Whether an erasure still waits for the file's rewrite, the log emptied after it, and a fresh backup the prune left alone. */
  owed: boolean
  /** Whether the latest rewrite or copy failed; the older backups were kept. */
  failed: boolean
  /**
   * None named; or as the last look into it found: Kuroko's folder there holding the data folder's newest backup, reachable without
   * it yet (as a folder no look has reached yet is taken to be), or out of reach.
   */
  secondFolder: "none" | "current" | "behind" | "unreachable"
}

export interface BackupsOptions {
  db: Db
  paths: Pick<HomePaths, "home" | "dbDir" | "dbFile" | "backupsDir">
  clock: Clock
  logger: Logger
  timeMachine: TimeMachine
  /** The folder the settings name for a second copy of each backup, or null. */
  secondFolder(): string | null
  /** Whether nothing the user waits on is under way: no meeting in session and no answer being worked out. */
  idle(): boolean
}

/** The backups of a core. They do nothing until `start`; `standing` answers either way. */
export interface Backups {
  /** Excludes the folders from Time Machine at once, then looks after START_GRACE_MS and whenever something falls due. */
  start(): void
  /** Stops looking; resolves once a look under way has ended, a copy under way included. */
  stop(): Promise<void>
  /** Resolves once the look under way, if any, has ended; the loop is given a turn first. */
  settled(): Promise<void>
  standing(): BackupStanding
}

/** Why Kuroko's folder cannot be kept in the folder named. */
type OutOfReach = "missing" | "not_a_folder" | "inside_data_folder" | "not_writable"

const SCOPE = "backups"
const FOLDER_MODE = 0o700

/** When the next backup is due, in milliseconds since the epoch: a day after the newest, or sooner after an erasure. */
export function backupDueAt(state: BackupState, newestAt: string | undefined, now: number): number {
  // A time later than the clock was written while it ran ahead: a backup named so counts as none, and a start or an erasure
  // marked so makes its backup due now, so that a clock set back puts no backup off.
  const ahead = (time: string): boolean => Date.parse(time) > now
  const newest = newestAt === undefined || ahead(newestAt) ? undefined : Date.parse(newestAt)
  const daily = newest === undefined && ahead(state.startedAt) ? now : (newest ?? Date.parse(state.startedAt)) + BACKUP_EVERY_MS
  if (state.owedSince === null || state.erasedAt === null) return daily
  const afterErasure =
    ahead(state.erasedAt) || ahead(state.owedSince)
      ? now
      : Math.min(Date.parse(state.erasedAt) + ERASURE_QUIET_MS, Date.parse(state.owedSince) + ERASURE_BACKUP_WITHIN_MS)
  return Math.min(daily, newest === undefined ? afterErasure : Math.max(newest + ERASURE_BACKUP_SPACING_MS, afterErasure))
}

/** Builds the backups of a core: daily, and within the hour after an erasure, with the database file rewritten first. */
export function createBackups({ db, paths, clock, logger, timeMachine, secondFolder, idle }: BackupsOptions): Backups {
  // Aborted by the stop: it cuts a rest short, and the next turn between two pieces of a look gives the look up.
  const stopping = new AbortController()
  let finished = Promise.resolve()
  let underWay: Promise<unknown> = Promise.resolve()
  let failed = false
  // Until when a rewrite or a copy that failed is not tried again.
  let failedUntil = Number.NEGATIVE_INFINITY
  // Said once for each rewrite: a reader that holds the log can hold it through many looks.
  let notEmptiedSaid = false
  // The folder named when a copy into Kuroko's folder there failed: it stands out of reach until a copy into it passes.
  let failedInto: string | undefined
  // Why the second folder was last found out of reach, so that each change is said once; undefined once it is reached.
  let outOfReachSaid: OutOfReach | undefined
  // Said once: a Time Machine that refused Kuroko's folder once refuses it again.
  let secondNotExcludedSaid = false
  // How the second folder stood at the end of the last look into it, which health reports without reading any of it.
  let found: { named: string; standing: Exclude<BackupStanding["secondFolder"], "none"> } | undefined

  /** Gives the loop its turn, and says whether the look goes on: not once live work began or the backups are stopping. */
  const between = async (): Promise<boolean> => {
    await clock.turn()
    return !stopping.signal.aborted && idle()
  }

  /** Rests so many milliseconds, and says whether to look then: not once the backups are stopping. */
  function rest(ms: number): Promise<boolean> {
    // Only the stop aborts a rest, so a rest that rejects says to stop.
    return clock.sleep(ms, stopping.signal).then(
      () => !stopping.signal.aborted,
      () => false
    )
  }

  async function run(): Promise<void> {
    let wait = START_GRACE_MS
    while (await rest(wait)) {
      const looking = lookSafely()
      underWay = looking
      wait = await looking
    }
  }

  async function lookSafely(): Promise<number> {
    try {
      return await look()
    } catch (err) {
      // The isolation boundary: whatever a look throws is logged by name, and the backups look again later.
      logger.error(SCOPE, "look_failed", errorFields(err))
      return LOOK_EVERY_MS
    }
  }

  /** Takes a backup when one is due and nothing live is under way, and says how long to rest before the next look. */
  async function look(): Promise<number> {
    const now = clock.now()
    if (failedUntil > now) return Math.min(failedUntil - now, LOOK_EVERY_MS)
    const state = stateOf()
    const owed = state.owedSince !== null
    const wait = untilDue(state, now)
    if (wait > 0) {
      // A quiet look brings the second folder into step, which a disk plugged in again since the last backup needs.
      if (idle() && !owed && !(await intoSecondFolder())) return LOOK_EVERY_MS
      return wait
    }
    if (!idle()) return LOOK_EVERY_MS
    const rewriting = owed && state.rewrittenThrough !== state.erasures
    // The rewrite covers the erasures counted before it began: one made between two steps of its merge edits merged pages in place.
    // A look given up or failed rests the usual time, never until the due time, which has passed.
    if (rewriting && !(await rewrite(state.erasures))) return LOOK_EVERY_MS
    // Until the log is in the file, the file keeps its pages from before the rewrite.
    if (owed && !logEmptied()) return LOOK_EVERY_MS
    const started = clock.monotonic()
    const backup = await copy()
    if (backup === undefined) return LOOK_EVERY_MS
    const ms = clock.monotonic() - started
    failed = false
    const pruned = prune(backup, owed)
    // An older backup the prune could not delete may hold what was erased: the debt stays, and the next run prunes again.
    if (owed && standsAlone(backup)) settleOwed(db)
    logger.info(SCOPE, "backup_taken", { ms, bytes: fs.statSync(backup).size, rewrote: rewriting, pruned })
    if (!(await intoSecondFolder())) return LOOK_EVERY_MS
    return untilDue(stateOf(), clock.now())
  }

  /** How long to rest before the next look: until the next backup falls due, LOOK_EVERY_MS at most, and 0 or less once it is due. */
  function untilDue(state: BackupState, now: number): number {
    return Math.min(backupDueAt(state, newestBackup(paths.backupsDir, now)?.takenAt, now) - now, LOOK_EVERY_MS)
  }

  /** Merges each full-text index whole and writes the file anew; false when that was given up or failed, which is logged. */
  async function rewrite(covered: number): Promise<boolean> {
    const bytes = sizeOf(paths.dbFile) + sizeOf(`${paths.dbFile}-wal`)
    const freeBytes = freeBytesAt(paths.dbDir)
    if (!hasRoomToRewrite(bytes, freeBytes)) {
      logger.warn(SCOPE, "rewrite_skipped", { reason: "no_room", freeBytes, neededBytes: 2 * bytes })
      fail("rewrite", {})
      return false
    }
    try {
      const bytesBefore = databaseBytes(db)
      const merging = clock.monotonic()
      let mergeSteps = 0
      const merged = await mergeFullTextIndexes(db, () => {
        mergeSteps += 1
        return between()
      })
      // The merge's last step ran after its last turn: live work that began meanwhile is not kept waiting through the rewrite.
      if (!merged || !(await between())) {
        giveUp("merge")
        return false
      }
      const mergeMs = clock.monotonic() - merging
      const vacuuming = clock.monotonic()
      rewriteDatabase(db)
      markRewritten(db, covered)
      notEmptiedSaid = false
      const vacuumMs = clock.monotonic() - vacuuming
      logger.info(SCOPE, "rewritten", { mergeSteps, mergeMs, vacuumMs, bytesBefore, bytesAfter: databaseBytes(db) })
      return true
    } catch (err) {
      fail("rewrite", errorFields(err))
      return false
    }
  }

  /** Empties the log into the file, and says whether it could: not while another connection reads it. */
  function logEmptied(): boolean {
    if (truncateLog(db)) return true
    if (!notEmptiedSaid) logger.info(SCOPE, "log_not_emptied_after_rewrite")
    notEmptiedSaid = true
    return false
  }

  /** Takes the backup into the data folder; undefined when it was given up or failed, which is logged. */
  async function copy(): Promise<string | undefined> {
    let asked = 0
    const counted = (): Promise<boolean> => {
      asked += 1
      return between()
    }
    try {
      return await takeBackup(paths.dbFile, { dir: paths.backupsDir, clock, logger, between: counted })
    } catch (err) {
      // The copy asks once it is written, then before each table of its check.
      if (err instanceof CopyAbandonedError) giveUp(asked > 1 ? "check" : "copy")
      else if (err instanceof CopyCheckFailedError) fail("check", { ...errorFields(err), tables: err.tables })
      else fail("copy", errorFields(err))
      return undefined
    }
  }

  /** Deletes the backups the new one replaces, and says how many went. */
  function prune(backup: string, owed: boolean): number {
    const before = backupNamesIn(paths.backupsDir).size
    // Every older one was taken before the rewrite that followed the erasure, and may hold what it erased.
    if (owed) keepOnly(paths.backupsDir, new Set([path.basename(backup)]), logger)
    else pruneBackups({ dir: paths.backupsDir, keep: BACKUPS_KEPT, newest: backup, logger })
    return before - backupNamesIn(paths.backupsDir).size
  }

  /**
   * Whether the prune left the backup alone in the data folder and, of this store's backups, in Kuroko's folder in the second one:
   * a folder out of reach is pruned at the next look that reaches it.
   */
  function standsAlone(backup: string): boolean {
    const names = backupNamesIn(paths.backupsDir)
    if (names.size !== 1 || !names.has(path.basename(backup))) return false
    const named = secondFolder()
    return named === null || outOfReachOf(named, paths.home) !== undefined || pruneOwn(path.join(named, SECOND_FOLDER_NAME)) === 0
  }

  /** Deletes this store's backups in Kuroko's folder that the data folder no longer holds, and says how many of them stayed. */
  function pruneOwn(folder: string): number {
    // Only this store's go: another install's, or another data folder's that names the same folder, are not its to delete.
    return fs.existsSync(folder) ? keepOnlyOwn(folder, backupNamesIn(paths.backupsDir), stateOf().startedAt, logger) : 0
  }

  /**
   * Brings Kuroko's folder inside the second folder into step with the backups folder, as `bringIntoStep` does, and keeps how it
   * stands then for health. False when the copy there was given up, which is logged.
   */
  async function intoSecondFolder(): Promise<boolean> {
    const done = await bringIntoStep()
    const named = secondFolder()
    found = named === null ? undefined : { named, standing: secondFolderStanding(named) }
    return done
  }

  /**
   * Prunes there what was pruned here, then copies the newest backup there unless an erasure is owed. False when that copy was
   * given up, which is logged.
   */
  async function bringIntoStep(): Promise<boolean> {
    const named = secondFolder()
    if (named === null) {
      outOfReachSaid = undefined
      return true
    }
    const outOfReach = outOfReachOf(named, paths.home)
    if (outOfReach !== undefined) {
      sayOutOfReach(outOfReach, {})
      return true
    }
    // In reach again, unless a copy into it failed since: whatever puts it out of reach next is said.
    if (named !== failedInto) outOfReachSaid = undefined
    const folder = path.join(named, SECOND_FOLDER_NAME)
    // Pruned before the copy, so that a copy given up or failed leaves there no backup the data folder has pruned.
    pruneOwn(folder)
    const newest = newestBackup(paths.backupsDir, clock.now())
    // A backup taken while an erasure is owed can hold what it erased.
    if (newest === undefined || stateOf().owedSince !== null) return true
    if (fs.existsSync(path.join(folder, path.basename(newest.file)))) return true
    try {
      // Made before Time Machine is asked: tmutil refuses a folder that is not there.
      if (!fs.existsSync(folder)) fs.mkdirSync(folder, { mode: FOLDER_MODE })
      await keepOutOfTimeMachine(folder)
      // tmutil can take seconds, during which live work may have begun.
      if (!(await between())) throw new CopyAbandonedError("the copy into the second folder was given up before it began")
      await placeCopy(newest.file, folder, { logger, between })
    } catch (err) {
      if (err instanceof CopyAbandonedError) {
        giveUp("second_folder")
        return false
      }
      failedInto = named
      sayOutOfReach("not_writable", errorFields(err))
      return true
    }
    failedInto = undefined
    outOfReachSaid = undefined
    return true
  }

  /** Keeps Kuroko's folder in the second folder out of Time Machine; a refusal is logged once, and the copy goes on. */
  async function keepOutOfTimeMachine(folder: string): Promise<void> {
    try {
      await timeMachine.exclude([folder], stopping.signal)
    } catch (err) {
      // The stop ended it, which is no refusal: the turn that follows gives the copy up.
      if (stopping.signal.aborted) return
      if (!secondNotExcludedSaid) logger.warn(SCOPE, "time_machine_not_excluded", { folders: 1, ...errorFields(err) })
      secondNotExcludedSaid = true
    }
  }

  /** Logs why the second folder is out of reach, once for each change of the reason. */
  function sayOutOfReach(outOfReach: OutOfReach, fields: LogFields): void {
    if (outOfReach !== outOfReachSaid) logger.warn(SCOPE, "second_folder_unreachable", { reason: outOfReach, ...fields })
    outOfReachSaid = outOfReach
  }

  /** How a folder named stands, worked out now: by its rules, and a copy into it that failed counts until one passes. */
  function secondFolderStanding(named: string): Exclude<BackupStanding["secondFolder"], "none"> {
    if (named === failedInto || outOfReachOf(named, paths.home) !== undefined) return "unreachable"
    const newest = newestBackup(paths.backupsDir, clock.now())
    const held = newest !== undefined && fs.existsSync(path.join(named, SECOND_FOLDER_NAME, path.basename(newest.file)))
    return held ? "current" : "behind"
  }

  /** How the second folder stands for health, which reads no file of it: a share that stopped answering would hold the loop. */
  function secondFolderFound(): BackupStanding["secondFolder"] {
    const named = secondFolder()
    if (named === null) return "none"
    return found?.named === named ? found.standing : "behind"
  }

  /** Counts the rewrite or the copy as failed: the older backups stay, and the next try comes RETRY_AFTER_FAILURE_MS later. */
  function fail(stage: "rewrite" | "copy" | "check", fields: LogFields): void {
    failed = true
    failedUntil = clock.now() + RETRY_AFTER_FAILURE_MS
    logger.warn(SCOPE, "backup_failed", { stage, ...fields })
  }

  /** Logs that the look gave its run up: live work began, the backups are stopping, or the merge used every step a rewrite gives it. */
  function giveUp(stage: "merge" | "copy" | "check" | "second_folder"): void {
    logger.info(SCOPE, "backup_abandoned", { stage })
  }

  function stateOf(): BackupState {
    const state = readBackupState(db)
    // Written at the start, and nothing takes the row away.
    if (state === undefined) throw new KurokoError("the record of erasures the backups follow is missing")
    return state
  }

  return {
    start() {
      startBackupState(db, isoTime(clock.now()))
      const folders = [paths.dbDir, paths.backupsDir]
      // Not awaited: tmutil can take seconds a folder, and the first look does not wait for it; a stop ends it.
      void timeMachine.exclude(folders, stopping.signal).catch((err: unknown) => {
        if (!stopping.signal.aborted) logger.warn(SCOPE, "time_machine_not_excluded", { folders: folders.length, ...errorFields(err) })
      })
      finished = run()
    },
    stop() {
      stopping.abort()
      return finished
    },
    async settled() {
      await clock.turn()
      await underWay
    },
    standing() {
      return {
        newestAt: newestBackup(paths.backupsDir, clock.now())?.takenAt ?? null,
        owed: (readBackupState(db)?.owedSince ?? null) !== null,
        failed,
        secondFolder: secondFolderFound()
      }
    }
  }
}

/** The names of the backups a folder holds, by the names a backup has. */
function backupNamesIn(dir: string): Set<string> {
  return new Set(fs.readdirSync(dir).filter((name) => backupTakenAt(name) !== undefined))
}

/** Why Kuroko's folder cannot be kept in the folder named, by the rules alone; undefined when it can. */
function outOfReachOf(named: string, home: string): OutOfReach | undefined {
  let real: string
  try {
    if (!fs.statSync(named).isDirectory()) return "not_a_folder"
    real = fs.realpathSync.native(named)
  } catch {
    // Nothing the name leads to: gone, on a disk that is not mounted, or behind a folder this user cannot open.
    return "missing"
  }
  // Compared by real paths, through links and in the letter case the disk keeps: a copy inside the data folder is no second copy.
  const data = fs.realpathSync.native(home)
  if (real === data || real.startsWith(`${data}${path.sep}`)) return "inside_data_folder"
  const folder = path.join(named, SECOND_FOLDER_NAME)
  return isWritableFolder(fs.existsSync(folder) ? folder : named) ? undefined : "not_writable"
}

/** Whether a folder is there, and this user can list it, enter it and write in it. */
function isWritableFolder(folder: string): boolean {
  try {
    fs.accessSync(folder, fs.constants.R_OK | fs.constants.W_OK | fs.constants.X_OK)
    return fs.statSync(folder).isDirectory()
  } catch {
    // The access check says no by throwing.
    return false
  }
}

/** A file's size in bytes, 0 for one that is not there. */
function sizeOf(file: string): number {
  return fs.statSync(file, { throwIfNoEntry: false })?.size ?? 0
}

/** The database's size by its pages, whatever of it is still in the log. */
function databaseBytes(db: Db): number {
  return db.get<{ bytes: number }>("SELECT page_count * page_size AS bytes FROM pragma_page_count(), pragma_page_size()")?.bytes ?? 0
}
