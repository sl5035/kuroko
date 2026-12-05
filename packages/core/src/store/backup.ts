import fs from "node:fs"
import path from "node:path"
import type { Clock } from "../platform/clock"
import { KurokoError } from "../platform/errors"
import { errorFields, type Logger } from "../platform/logger"
import { openDatabase, type Db } from "./database"
import { clearErasedHashes } from "./events"

const FILE_MODE = 0o600
const FOLDER_MODE = 0o700
const BACKUP_NAME = /^kuroko-\d{4}-\d{2}-\d{2}T\d{2}-\d{2}-\d{2}-\d{3}Z\.db$/
// A copy carries this ending until it is whole, so one cut short is never taken for a backup.
const UNFINISHED = ".partial"
const UNFINISHED_NAME = /^kuroko-\d{4}-\d{2}-\d{2}T\d{2}-\d{2}-\d{2}-\d{3}Z\.db\.partial(-journal)?$/
// A whole copy taken before a migration ends in the schema version it holds, until the schema has moved on from it.
const UNUSED = ".unused-"
const UNUSED_NAME = /^(kuroko-\d{4}-\d{2}-\d{2}T\d{2}-\d{2}-\d{2}-\d{3}Z\.db)\.unused-(\d+)$/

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
    // A link, unlike a rename, refuses to replace a copy that is already there.
    fs.linkSync(unfinished, target)
  } finally {
    fs.rmSync(unfinished, { force: true })
  }
}

// Tidying only: the backup beside it is whole whether or not this file goes, so a failure is logged and the work goes on.
function tidyAway(dir: string, name: string, logger: Logger): void {
  try {
    fs.rmSync(path.join(dir, name))
  } catch (err) {
    logger.warn("store", "backup_file_not_removed", { file: name, ...errorFields(err) })
  }
}
