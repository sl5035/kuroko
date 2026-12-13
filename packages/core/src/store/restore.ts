import fs from "node:fs"
import path from "node:path"
import { DatabaseSync } from "node:sqlite"
import { pathToFileURL } from "node:url"
import { z } from "zod"
import type { Clock } from "../platform/clock"
import { KurokoError } from "../platform/errors"
import { canonicalPath, isInside } from "../platform/files"
import { errorFields, type Logger } from "../platform/logger"
import type { HomePaths } from "../platform/paths"
import { backupTakenAt, immutableUrl } from "./backup"

/** Raised when a backup is not restored, with words that say why and what to do; nothing in the data folder changed. */
export class RestoreRefusedError extends KurokoError {}

export interface RestoreRequest {
  /** The backup to put in place of the database. */
  from: string
  /** Puts in place a backup older than the newest erasure, which then holds again what was erased after it. */
  force: boolean
}

interface ErasureRecord {
  erasures: number
  erasedAt: string | null
}

// A restore is done at a core's start, before its store opens, so what it logs is told with the start's own records.
const SCOPE = "core"
const FILE_MODE = 0o600
const FOLDER_MODE = 0o700
// A log moves with its database, always: one left beside another database is read into it.
const SIDE_FILES = ["-wal", "-shm"]
const RESTORING = ".restoring"
const REPLACED = "replaced-"
const DISCARDED = "discarded-"
const REPLACED_NAME = /^replaced-\d{4}-\d{2}-\d{2}T\d{2}-\d{2}-\d{2}-\d{3}Z$/
const DISCARDED_NAME = /^discarded-\d{4}-\d{2}-\d{2}T\d{2}-\d{2}-\d{2}-\d{3}Z$/
const SQLITE_NOTADB = 26
// The low byte of SQLite's result code is the kind of failure; the rest only says more about it.
const PRIMARY_CODE = 0xff
const NO_ERASURES: ErasureRecord = { erasures: 0, erasedAt: null }
// As the record's table keeps it, and checked all the same: a backup is a file that can come from anywhere.
const ERASURE_RECORD_SCHEMA = z.object({ erasures: z.number().int().min(0), erasedAt: z.string().nullable() })
const NO_FILE = "the path given leads to no file: name the file of the backup to restore"
const IN_DATABASE_FOLDER =
  "the file given lies in the database's own folder, whose files a restore moves away: name a backup kept outside it"
const NOT_A_DATABASE = "the file given is not a database: name one of Kuroko's backups"
const DAMAGED = "the backup failed its check, so it is damaged: restore another one"
const NOT_KUROKOS = "the file given holds no database Kuroko wrote: name one of Kuroko's backups"
const NEWER = "the backup was taken by a newer Kuroko than this one: update Kuroko, then restore it"

/**
 * Swaps a backup in for the database of a data folder whose lock is held, before the store is opened: copied in beside the
 * database, checked, and renamed into place once the database and both its side files are in a folder of their own. Returns that folder.
 */
export function swapInBackup(
  paths: HomePaths,
  request: RestoreRequest,
  options: { clock: Clock; logger: Logger; newestVersion: number }
): string {
  const found = fs.statSync(request.from, { throwIfNoEntry: false })
  if (found === undefined || !found.isFile()) throw new RestoreRefusedError(NO_FILE)
  // By real paths, through links and in the disk's own letter case: what the swap moves away cannot be what it puts in place.
  if (isInside(canonicalPath(paths.dbDir), canonicalPath(request.from))) throw new RestoreRefusedError(IN_DATABASE_FOLDER)
  const restoring = `${paths.dbFile}${RESTORING}`
  try {
    fs.copyFileSync(request.from, restoring)
    fs.chmodSync(restoring, FILE_MODE)
    writeThrough(restoring)
    // The copy is what is checked, so nothing that becomes of the backup after its check can reach the data folder.
    const restored = checkedRecord(restoring, options.newestVersion)
    const known = liveRecord(paths, options.logger) ?? mostErasuresIn(paths.backupsDir, options.logger)
    if (restored.erasures < known.erasures && !request.force) {
      throw new RestoreRefusedError(
        `this backup was taken before something was erased on ${known.erasedAt}; restoring it would bring that back until its source deletes it again, and a deleted meeting would stay. Add --force to restore it anyway.`
      )
    }
  } catch (err) {
    fs.rmSync(restoring, { force: true })
    throw err
  }
  const replaced = path.join(paths.dbDir, `${REPLACED}${new Date(options.clock.now()).toISOString().replace(/[:.]/g, "-")}`)
  fs.mkdirSync(replaced, { mode: FOLDER_MODE })
  // All three before the rename: a start that finds the copy still beside this folder puts back whatever was moved.
  for (const file of databaseFiles(paths)) moveIfThere(file, path.join(replaced, path.basename(file)))
  fs.renameSync(restoring, paths.dbFile)
  return replaced
}

/**
 * Settles what a restore cut short left, before anything opens the store: a copy not yet swapped in goes and what was moved is put
 * back, a finished restore's leftovers go, and a swap no open has confirmed stays: its `replaced-*` folder is returned to finish or undo.
 */
export function settleRestore(paths: HomePaths, logger: Logger): string | undefined {
  for (const folder of foldersNamed(paths.dbDir, DISCARDED_NAME)) removeDiscarded(folder, logger)
  const replaced = foldersNamed(paths.dbDir, REPLACED_NAME)
  if (replaced.length > 1) {
    throw new KurokoError(
      `${replaced.length} restores were cut short in this data folder, and a start settles one at most: move all but one replaced-* folder out of its db folder, then start again`
    )
  }
  const [swapped] = replaced
  if (!fs.existsSync(`${paths.dbFile}${RESTORING}`)) return swapped
  if (swapped === undefined) {
    fs.rmSync(`${paths.dbFile}${RESTORING}`)
    return undefined
  }
  putBack(paths, swapped)
  logger.info(SCOPE, "restore_settled", { outcome: "undone" })
  return undefined
}

/**
 * Once the store has opened on the swap, makes it final by renaming the folder of what it replaced to `discarded-<time>`, then deletes
 * that, erased text and all: a failed rename throws, and a failed deletion is logged and left for the next start.
 */
export function finishRestore(replaced: string, logger: Logger): void {
  const discarded = path.join(path.dirname(replaced), `${DISCARDED}${path.basename(replaced).slice(REPLACED.length)}`)
  fs.renameSync(replaced, discarded)
  removeDiscarded(discarded, logger)
}

/** Once the store has failed to open on what was swapped in: deletes it, and puts back the database and side files it replaced. */
export function undoRestore(paths: HomePaths, replaced: string): void {
  // Its side files go first: a log left beside the database put back would be read into it.
  for (const side of SIDE_FILES) fs.rmSync(`${paths.dbFile}${side}`, { force: true })
  // Then it takes the copy's name, so that a start which finds this cut short puts back the rest as for a swap cut short.
  fs.renameSync(paths.dbFile, `${paths.dbFile}${RESTORING}`)
  putBack(paths, replaced)
}

/** The record of erasures of a copy that is whole and of a schema this build opens; any other copy is refused. */
function checkedRecord(file: string, newestVersion: number): ErasureRecord {
  const copy = new DatabaseSync(immutableUrl(file), { readOnly: true })
  try {
    if (!passesWholeCheck(copy)) throw new RestoreRefusedError(DAMAGED)
    const version = copy.prepare("PRAGMA user_version").get()?.user_version
    if (typeof version !== "number" || version < 1) throw new RestoreRefusedError(NOT_KUROKOS)
    if (version > newestVersion) throw new RestoreRefusedError(NEWER)
    return recordIn(copy)
  } finally {
    copy.close()
  }
}

// The whole check, the full-text indexes' own included: a restore is rare, and nothing is served until it is done.
function passesWholeCheck(copy: DatabaseSync): boolean {
  try {
    const answers = copy.prepare("PRAGMA quick_check").all()
    return answers.length === 1 && answers[0]?.quick_check === "ok"
  } catch (err) {
    if (isNotADatabase(err)) throw new RestoreRefusedError(NOT_A_DATABASE)
    // A page the check cannot read makes it throw where a bad entry gives an answer: either way the copy is damaged.
    return false
  }
}

/**
 * The record of erasures of the database a restore would replace, read without writing anything beside it; undefined where no
 * database of Kuroko's is there, and where it cannot be read, which is logged: either may be why a backup is restored.
 */
function liveRecord(paths: HomePaths, logger: Logger): ErasureRecord | undefined {
  if (!fs.existsSync(paths.dbFile)) return undefined
  try {
    const live = new DatabaseSync(readOnlyAddress(paths.dbFile), { readOnly: true })
    try {
      // An empty file opens as a database with no schema, which is what is left of one that is gone.
      const version = live.prepare("PRAGMA user_version").get()?.user_version
      return typeof version === "number" && version > 0 ? recordIn(live) : undefined
    } finally {
      live.close()
    }
  } catch (err) {
    logger.warn(SCOPE, "live_database_unreadable", errorFields(err))
    return undefined
  }
}

/**
 * The record that counts the most erasures among the backups in a folder, read as `checkedRecord` reads a copy: the backup taken
 * after an erasure still counts it once the database is lost. One that cannot be read is logged and passed over.
 */
function mostErasuresIn(dir: string, logger: Logger): ErasureRecord {
  if (!fs.existsSync(dir)) return NO_ERASURES
  let most = NO_ERASURES
  for (const name of fs.readdirSync(dir).filter((entry) => backupTakenAt(entry) !== undefined)) {
    try {
      const backup = new DatabaseSync(immutableUrl(path.join(dir, name)), { readOnly: true })
      try {
        const record = recordIn(backup)
        if (record.erasures > most.erasures) most = record
      } finally {
        backup.close()
      }
    } catch (err) {
      // One damaged backup must not stop the restore of another: the rest still count.
      logger.warn(SCOPE, "backup_unreadable", errorFields(err))
    }
  }
  return most
}

/**
 * Where a database is read with nothing written beside it. A log and its index hold what the file may lack, and the log is read
 * through an index of the reader's own; a log whose index is gone was copied into the file before, so the file alone is read.
 */
export function readOnlyAddress(file: string): URL {
  if (!SIDE_FILES.every((side) => fs.existsSync(`${file}${side}`))) return immutableUrl(file)
  const url = pathToFileURL(file)
  url.searchParams.set("readonly_shm", "1")
  return url
}

/** The record of erasures a database holds; none in one whose schema has no record yet, or that never wrote it. */
function recordIn(database: DatabaseSync): ErasureRecord {
  if (database.prepare("SELECT 1 FROM sqlite_schema WHERE type = 'table' AND name = 'backup_state'").get() === undefined) {
    return NO_ERASURES
  }
  const row = database.prepare("SELECT erasures, erased_at AS erasedAt FROM backup_state WHERE id = 1").get()
  return row === undefined ? NO_ERASURES : ERASURE_RECORD_SCHEMA.parse(row)
}

/** Moves back what a swap moved into `replaced`, removes that folder, and deletes the copy beside it last. */
function putBack(paths: HomePaths, replaced: string): void {
  for (const file of databaseFiles(paths)) moveIfThere(path.join(replaced, path.basename(file)), file)
  // Only once empty: anything else in it stays where it is, and the start stops on the error.
  fs.rmdirSync(replaced)
  // While the copy is there, a start that finds this cut short reads it as a swap cut short, and puts back the rest.
  fs.rmSync(`${paths.dbFile}${RESTORING}`)
}

/** Deletes what a finished restore replaced; one that cannot be deleted is logged and left for the next start. */
function removeDiscarded(folder: string, logger: Logger): void {
  try {
    fs.rmSync(folder, { recursive: true })
  } catch (err) {
    // Tidying only: the swap is final whatever becomes of this folder, so the start goes on.
    logger.warn(SCOPE, "discarded_not_removed", errorFields(err))
  }
}

/** The database and its side files, which move together. */
function databaseFiles(paths: HomePaths): string[] {
  return [paths.dbFile, ...SIDE_FILES.map((side) => `${paths.dbFile}${side}`)]
}

function moveIfThere(from: string, to: string): void {
  if (fs.existsSync(from)) fs.renameSync(from, to)
}

/** The folders in `dir` whose names the pattern takes. */
function foldersNamed(dir: string, name: RegExp): string[] {
  return fs
    .readdirSync(dir, { withFileTypes: true })
    .filter((entry) => entry.isDirectory() && name.test(entry.name))
    .map((entry) => path.join(dir, entry.name))
}

/** Writes a file's bytes through to the disk, so that a rename of it never outlasts what it holds. */
function writeThrough(file: string): void {
  const handle = fs.openSync(file, "r+")
  try {
    fs.fsyncSync(handle)
  } finally {
    fs.closeSync(handle)
  }
}

function isNotADatabase(err: unknown): boolean {
  if (typeof err !== "object" || err === null || !("errcode" in err) || typeof err.errcode !== "number") return false
  return (err.errcode & PRIMARY_CODE) === SQLITE_NOTADB
}
