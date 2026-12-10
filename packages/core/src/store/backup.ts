import fs from "node:fs"
import path from "node:path"
import { backup, DatabaseSync } from "node:sqlite"
import { pathToFileURL } from "node:url"
import { z } from "zod"
import type { Clock } from "../platform/clock"
import { errorCode, KurokoError } from "../platform/errors"
import { errorFields, type Logger } from "../platform/logger"
import { openDatabase, type Db } from "./database"
import { clearErasedHashes } from "./events"

/** How many backups a folder keeps when nothing was erased since the one before. */
export const BACKUPS_KEPT = 3

const FILE_MODE = 0o600
const FOLDER_MODE = 0o700
const BACKUP_NAME = /^kuroko-(\d{4}-\d{2}-\d{2})T(\d{2})-(\d{2})-(\d{2})-(\d{3})Z\.db$/
// A copy carries this ending until it is whole, so one cut short is never taken for a backup.
const UNFINISHED = ".partial"
const UNFINISHED_NAME = /^kuroko-\d{4}-\d{2}-\d{2}T\d{2}-\d{2}-\d{2}-\d{3}Z\.db\.partial(-journal)?$/
// A whole copy taken before a migration ends in the schema version it holds, until the schema has moved on from it.
const UNUSED = ".unused-"
const UNUSED_NAME = /^(kuroko-\d{4}-\d{2}-\d{2}T\d{2}-\d{2}-\d{2}-\d{3}Z\.db)\.unused-(\d+)$/
// Every page in one step: a write on another connection restarts a copy between its steps, and never within one.
const ALL_PAGES = 2_147_483_647
// The tables that keep pages of their own, those of each full-text index among them; a virtual table keeps none.
const ORDINARY_TABLES = "SELECT name FROM sqlite_schema WHERE type = 'table' AND rootpage > 0 ORDER BY name"
// Checked as it is read: a backup in a folder the user names can come from anywhere.
const STARTED_AT_SCHEMA = z.object({ startedAt: z.string() })

/** Raised when a copy was given up because live work began or the core is stopping; nothing of it is left. */
export class CopyAbandonedError extends KurokoError {}

/** Raised when a copy failed its check; nothing of it is left, and the older backups are kept. */
export class CopyCheckFailedError extends KurokoError {
  constructor(
    /** How many tables failed. */
    readonly tables: number
  ) {
    super(`the copy failed its check in ${tables} of its tables`)
  }
}

export interface BackupOptions {
  dir: string
  clock: Clock
  logger: Logger
}

/** A whole copy that is no backup yet: it was taken before a migration, and the schema has not moved on from its version. */
export interface UnusedCopy {
  file: string
  /** The path the copy takes when it becomes a backup. */
  backup: string
  /** The schema version the database had when the copy was taken. */
  version: number
}

export interface PruneOptions {
  dir: string
  /** How many copies stay in the folder, counting the newest. */
  keep: number
  /** The path of the copy written last, which is never deleted. */
  newest: string
  logger: Logger
}

export interface TakeBackupOptions {
  dir: string
  clock: Clock
  logger: Logger
  /** Gives the loop its turn and says whether to go on: false gives the copy up. Asked before the check and before each table. */
  between(): Promise<boolean>
}

/**
 * Writes a consistent copy of the database into `dir` and returns its path; `pruneBackups` deletes the copies it supersedes.
 * A copy cut short by the process ending is left under another name, and cleared away by the next backup.
 */
export function backupDatabase(db: Db, options: BackupOptions): string {
  const backup = backupPath(options)
  writeCopy(db, backup, backup, options)
  return backup
}

/**
 * Writes the copy a migration from schema `version` is run behind: as `backupDatabase` does, but under a name that is no
 * backup's. `settleCopy` makes a backup of it or deletes it, and a start cut short before then leaves that to a later one.
 */
export function copyBeforeMigrating(db: Db, version: number, options: BackupOptions): UnusedCopy {
  const backup = backupPath(options)
  // The copy takes this name once the schema has moved on, so the name has to be free before anything is migrated.
  if (fs.existsSync(backup)) throw new KurokoError(`a copy named ${path.basename(backup)} is already in the backups folder`)
  const file = `${backup}${UNUSED}${version}`
  writeCopy(db, backup, file, options)
  return { file, backup, version }
}

/**
 * Settles a copy taken before a migration, given the schema version the database has now. One the schema has moved on
 * from becomes a backup, whose path is returned; any other holds nothing the database does not, and is deleted.
 */
export function settleCopy(copy: UnusedCopy, version: number): string | undefined {
  if (version === copy.version) {
    fs.rmSync(copy.file)
    return undefined
  }
  // The name was free when the copy was taken, and a rename leaves no moment in which the copy has two names or none.
  fs.renameSync(copy.file, copy.backup)
  return copy.backup
}

/**
 * Settles, as `settleCopy` does, every copy in `dir` that a start took before a migration and was cut short before settling.
 * One that cannot be settled is logged and left where it is.
 */
export function settleUnusedCopies(dir: string, version: number, logger: Logger): void {
  for (const copy of unusedCopies(dir)) {
    try {
      settleCopy(copy, version)
    } catch (err) {
      // Tidying only: the database is whole whatever becomes of this file, so the start goes on.
      logger.warn("store", "unused_copy_not_settled", { file: path.basename(copy.file), ...errorFields(err) })
    }
  }
}

/**
 * Deletes the oldest copies in a backups folder beyond `keep`; one that cannot be deleted is logged and left where it is.
 * A copy made before a text was deleted still holds that text, and keeps it until it is pruned here: nothing else erases a copy.
 */
export function pruneBackups({ dir, keep, newest, logger }: PruneOptions): void {
  // The newest copy is never a candidate, so a clock that went backwards cannot make a backup delete itself.
  const earlier = fs
    .readdirSync(dir)
    .filter((name) => BACKUP_NAME.test(name) && name !== path.basename(newest))
    .sort()
  for (const name of earlier.slice(0, Math.max(0, earlier.length - (keep - 1)))) tidyAway(dir, name, logger)
}

/**
 * Clears the hash of every erased content in the backups of a folder but the newest, which was copied without any: a build
 * whose log kept such hashes copied them too. A backup that cannot be opened or written is logged and left as it is.
 */
export function clearErasedHashesInBackups({ dir, newest, logger }: Omit<PruneOptions, "keep">): void {
  for (const name of fs.readdirSync(dir).filter((entry) => BACKUP_NAME.test(entry) && entry !== path.basename(newest))) {
    try {
      const backup = openDatabase({ file: path.join(dir, name), vecExtensionPath: null, logger })
      try {
        clearErasedHashes(backup)
      } finally {
        backup.close()
      }
    } catch (err) {
      // The database is whole whatever a backup holds, so the start goes on; the next one that migrates tries this file again.
      logger.warn("store", "backup_hashes_not_cleared", { file: name, ...errorFields(err) })
    }
  }
}

/**
 * Copies the database file page by page into `dir`, from a read-only connection of its own in one step, then checks the copy
 * table by table; resolves to the backup's path. A writer on the main connection neither stops nor restarts it.
 */
export async function takeBackup(file: string, options: TakeBackupOptions): Promise<string> {
  fs.mkdirSync(options.dir, { recursive: true, mode: FOLDER_MODE })
  return writeChecked(backupPath(options), options, async (unfinished) => {
    const reader = new DatabaseSync(file, { readOnly: true })
    try {
      await backup(reader, unfinished, { rate: ALL_PAGES })
    } finally {
      reader.close()
    }
  })
}

/** Copies the backup `file`, which passed its check, into another folder, checks that copy too, and resolves to its path there. */
export async function placeCopy(file: string, dir: string, options: Omit<TakeBackupOptions, "dir" | "clock">): Promise<string> {
  // Only the folder itself is made, never one above it: a disk that is not mounted must not turn into folders on the boot disk.
  if (!fs.existsSync(dir)) fs.mkdirSync(dir, { mode: FOLDER_MODE })
  return writeChecked(path.join(dir, path.basename(file)), options, (unfinished) => fs.promises.copyFile(file, unfinished))
}

/**
 * The problems the check found, table by table, none for a copy that is whole: a table whose check answers anything but "ok",
 * or throws, is one (a throw counts as one line). Throws CopyAbandonedError when `between` says stop.
 */
export async function checkCopy(file: string, between: () => Promise<boolean>): Promise<{ table: string; lines: number }[]> {
  const copy = new DatabaseSync(immutableUrl(file), { readOnly: true })
  try {
    const problems: { table: string; lines: number }[] = []
    for (const { name } of copy.prepare(ORDINARY_TABLES).all()) {
      if (!(await between())) throw new CopyAbandonedError("the check of the copy was given up")
      const table = String(name)
      const lines = problemLines(copy, table)
      if (lines > 0) problems.push({ table, lines })
    }
    return problems
  } finally {
    copy.close()
  }
}

/**
 * The address that opens a copy read-only with nothing beside it (`immutable=1`), for a file of any name: a path pasted into
 * `file:…?immutable=1` cannot be opened when it holds `#`, `%` or `?`.
 */
export function immutableUrl(file: string): URL {
  const url = pathToFileURL(file)
  url.searchParams.set("immutable", "1")
  return url
}

/**
 * The newest backup in a folder, by the time in its name, of those named no later than `notAfter` when it is given: one named
 * later was taken while the clock ran ahead. Undefined for a folder that is missing or holds none.
 */
export function newestBackup(dir: string, notAfter?: number): { file: string; takenAt: string } | undefined {
  if (!fs.existsSync(dir)) return undefined
  let newest: { file: string; takenAt: string } | undefined
  for (const name of fs.readdirSync(dir)) {
    const takenAt = backupTakenAt(name)
    if (takenAt === undefined || (notAfter !== undefined && Date.parse(takenAt) > notAfter)) continue
    if (newest === undefined || takenAt > newest.takenAt) newest = { file: path.join(dir, name), takenAt }
  }
  return newest
}

/** The time a backup's file name says it was taken, or undefined for a name that is no backup's. */
export function backupTakenAt(name: string): string | undefined {
  if (!BACKUP_NAME.test(name)) return undefined
  const takenAt = name.replace(BACKUP_NAME, "$1T$2:$3:$4.$5Z")
  // A name of the form can still say 30 February, which no clock gives: the time has to read back as it is written.
  const time = Date.parse(takenAt)
  return !Number.isNaN(time) && new Date(time).toISOString() === takenAt ? takenAt : undefined
}

/** Deletes every backup in `dir` whose file name `keep` does not hold; one that cannot be deleted is logged and left. */
export function keepOnly(dir: string, keep: ReadonlySet<string>, logger: Logger): void {
  for (const name of fs.readdirSync(dir)) {
    if (backupTakenAt(name) !== undefined && !keep.has(name)) tidyAway(dir, name, logger)
  }
}

/**
 * Deletes, as `keepOnly` does, the backups in `dir` that `keep` does not hold and whose own record, read from the copy, says their
 * store began its backups at `startedAt`: another store's backup, and one with no record or that cannot be read, stay. Returns how
 * many of the store's own could not be deleted.
 */
export function keepOnlyOwn(dir: string, keep: ReadonlySet<string>, startedAt: string, logger: Logger): number {
  let stayed = 0
  for (const name of fs.readdirSync(dir)) {
    if (backupTakenAt(name) === undefined || keep.has(name)) continue
    if (startedAtOf(path.join(dir, name)) === startedAt && !tidyAway(dir, name, logger)) stayed += 1
  }
  return stayed
}

function backupPath({ dir, clock }: BackupOptions): string {
  return path.join(dir, `kuroko-${new Date(clock.now()).toISOString().replace(/[:.]/g, "-")}.db`)
}

/** The copies in a folder that were taken before a migration and are no backups yet; none when the folder is missing. */
function unusedCopies(dir: string): UnusedCopy[] {
  if (!fs.existsSync(dir)) return []
  return fs.readdirSync(dir).flatMap((name) => {
    const [, backup, version] = UNUSED_NAME.exec(name) ?? []
    if (backup === undefined || version === undefined) return []
    return [{ file: path.join(dir, name), backup: path.join(dir, backup), version: Number(version) }]
  })
}

/** Writes a whole copy of the database at `target`, by way of the unfinished name of the backup it is or may become. */
function writeCopy(db: Db, backup: string, target: string, { dir, logger }: BackupOptions): void {
  const unfinished = `${backup}${UNFINISHED}`
  fs.mkdirSync(dir, { recursive: true, mode: FOLDER_MODE })
  for (const name of fs.readdirSync(dir).filter((entry) => UNFINISHED_NAME.test(entry))) tidyAway(dir, name, logger)
  // VACUUM INTO accepts an empty file, so creating it first sets the copy's mode.
  fs.closeSync(fs.openSync(unfinished, "wx", FILE_MODE))
  try {
    db.run("VACUUM INTO ?", unfinished)
    nameCopy(unfinished, target)
  } finally {
    fs.rmSync(unfinished, { force: true })
  }
}

/**
 * Writes a copy at `target` by way of its unfinished name, in a folder that is there, and gives it that name only once it passed
 * its check: nothing of a copy that was given up or failed is left.
 */
async function writeChecked(
  target: string,
  { logger, between }: Pick<TakeBackupOptions, "logger" | "between">,
  copy: (unfinished: string) => Promise<void>
): Promise<string> {
  const dir = path.dirname(target)
  const unfinished = `${target}${UNFINISHED}`
  for (const name of fs.readdirSync(dir).filter((entry) => UNFINISHED_NAME.test(entry))) tidyAway(dir, name, logger)
  // The copy is written into this file as it is, so creating it first sets the copy's mode.
  fs.closeSync(fs.openSync(unfinished, "wx", FILE_MODE))
  try {
    await copy(unfinished)
    if (!(await between())) throw new CopyAbandonedError("the copy was given up before its check")
    const problems = await checkCopy(unfinished, between)
    if (problems.length > 0) throw new CopyCheckFailedError(problems.length)
    nameCopy(unfinished, target)
  } finally {
    fs.rmSync(unfinished, { force: true })
  }
  return target
}

/**
 * Gives a whole copy its name, never in place of a file that has it: by a link, which refuses a name that is taken, or on a disk
 * that keeps no hard links, such as exFAT, by a rename once the name is found free.
 */
function nameCopy(unfinished: string, target: string): void {
  try {
    fs.linkSync(unfinished, target)
  } catch (err) {
    if (errorCode(err) !== "ENOTSUP") throw err
    // Nothing runs between the check and the rename, and a copy's name is its time to the millisecond: no other copy takes it.
    if (fs.existsSync(target)) throw new KurokoError(`a copy named ${path.basename(target)} is already there`)
    fs.renameSync(unfinished, target)
  }
}

/** When the store a copy was taken of began its backups, as the copy's own record says; undefined when it says nothing of it. */
function startedAtOf(file: string): string | undefined {
  try {
    const copy = new DatabaseSync(immutableUrl(file), { readOnly: true })
    try {
      const recorded = copy.prepare("SELECT 1 FROM sqlite_schema WHERE type = 'table' AND name = 'backup_state'").get() !== undefined
      const row = recorded ? copy.prepare("SELECT started_at AS startedAt FROM backup_state WHERE id = 1").get() : undefined
      return STARTED_AT_SCHEMA.safeParse(row).data?.startedAt
    } finally {
      copy.close()
    }
  } catch {
    // A file that cannot be read is not known to be the store's own, and stays where it is.
    return undefined
  }
}

// One table at a time: the whole check would also run each full-text index's own, which holds the loop for seconds.
function problemLines(copy: DatabaseSync, table: string): number {
  try {
    const answers = copy.prepare(`PRAGMA quick_check("${table.replaceAll('"', '""')}")`).all()
    return answers.length === 1 && answers[0]?.quick_check === "ok" ? 0 : answers.length
  } catch {
    // A table's unreadable root page throws where an index's answers a line: either way the table has failed.
    return 1
  }
}

// Tidying only: the backup beside it is whole whether or not this file goes, so a failure is logged and the work goes on.
function tidyAway(dir: string, name: string, logger: Logger): boolean {
  try {
    fs.rmSync(path.join(dir, name))
    return true
  } catch (err) {
    logger.warn("store", "backup_file_not_removed", { file: name, ...errorFields(err) })
    return false
  }
}
