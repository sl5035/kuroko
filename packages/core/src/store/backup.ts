import fs from "node:fs"
import path from "node:path"
import type { Clock } from "../platform/clock"
import { errorFields, type Logger } from "../platform/logger"
import type { Db } from "./database"

const FILE_MODE = 0o600
const FOLDER_MODE = 0o700
const BACKUP_NAME = /^kuroko-\d{4}-\d{2}-\d{2}T\d{2}-\d{2}-\d{2}-\d{3}Z\.db$/
// A copy carries this ending until it is whole, so one cut short is never taken for a backup.
const UNFINISHED = ".partial"
const UNFINISHED_NAME = /^kuroko-\d{4}-\d{2}-\d{2}T\d{2}-\d{2}-\d{2}-\d{3}Z\.db\.partial(-journal)?$/

export interface BackupOptions {
  dir: string
  clock: Clock
  logger: Logger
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
export function backupDatabase(db: Db, { dir, clock, logger }: BackupOptions): string {
  const file = path.join(dir, `kuroko-${new Date(clock.now()).toISOString().replace(/[:.]/g, "-")}.db`)
  const unfinished = `${file}${UNFINISHED}`
  fs.mkdirSync(dir, { recursive: true, mode: FOLDER_MODE })
  for (const name of fs.readdirSync(dir).filter((entry) => UNFINISHED_NAME.test(entry))) tidyAway(dir, name, logger)
  // VACUUM INTO accepts an empty file, so creating it first sets the copy's mode.
  fs.closeSync(fs.openSync(unfinished, "wx", FILE_MODE))
  try {
    db.run("VACUUM INTO ?", unfinished)
    // A link, unlike a rename, refuses to replace a copy that is already there.
    fs.linkSync(unfinished, file)
  } finally {
    fs.rmSync(unfinished, { force: true })
  }
  return file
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

// Tidying only: the backup beside it is whole whether or not this file goes, so a failure is logged and the work goes on.
function tidyAway(dir: string, name: string, logger: Logger): void {
  try {
    fs.rmSync(path.join(dir, name))
  } catch (err) {
    logger.warn("store", "backup_file_not_removed", { file: name, ...errorFields(err) })
  }
}
