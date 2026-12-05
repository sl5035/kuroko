import fs from "node:fs"
import { DatabaseSync } from "node:sqlite"
import { KurokoError } from "./errors"
import type { HomePaths } from "./paths"

/**
 * Ownership of a data folder: held from before anything in the folder is opened until after it has all been closed.
 * It lasts only while this object is kept: one that is dropped without `release` lets go whenever it is collected.
 */
export interface HomeLock {
  /** Gives the folder up; calling it again does nothing. */
  release(): void
}

/** Thrown when a running core holds the data folder's lock: that core owns the folder, and nothing in it was touched. */
export class HomeInUseError extends KurokoError {}

const FILE_MODE = 0o600
const SQLITE_BUSY = 5
// The low byte of SQLite's result code is the kind of failure; the rest only says more about it.
const PRIMARY_CODE = 0xff

/**
 * Takes the lock on a data folder that `prepareHome` has made, or throws HomeInUseError when a running core holds it.
 * The system drops the lock when its process ends, however it ends, so a lock never outlives its core.
 */
export function lockHome(paths: HomePaths): HomeLock {
  // A write transaction in SQLite is the one file lock Node takes by itself that dies with its process, and taking it
  // is a single step: of any number that try at once, exactly one succeeds. The file stays empty and is never removed.
  const holder = new DatabaseSync(paths.lock)
  try {
    holder.exec("PRAGMA journal_mode = MEMORY; BEGIN IMMEDIATE")
    fs.chmodSync(paths.lock, FILE_MODE)
  } catch (err) {
    holder.close()
    if (isBusy(err)) throw new HomeInUseError(`a running core already owns the data folder ${paths.home}`)
    throw err
  }
  return {
    release() {
      if (holder.isOpen) holder.close()
    }
  }
}

function isBusy(err: unknown): boolean {
  if (typeof err !== "object" || err === null || !("errcode" in err) || typeof err.errcode !== "number") return false
  return (err.errcode & PRIMARY_CODE) === SQLITE_BUSY
}
