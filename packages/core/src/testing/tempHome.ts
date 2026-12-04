import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { errorCode } from "../platform/errors"
import { homePaths, prepareHome, type HomePaths } from "../platform/paths"

export interface TempHome {
  home: string
  paths: HomePaths
  /** Deletes the folder and everything in it. */
  remove(): void
}

/**
 * Throws unless the folder is inside the system's temporary directory, or would be once made, so that a test can never run
 * against real data. Call it wherever a test hands a core a folder that `tempHome` did not make.
 */
export function assertTemporaryHome(home: string): void {
  const root = fs.realpathSync(os.tmpdir())
  const inside = path.relative(root, realPathOf(path.resolve(home)))
  if (inside === "" || inside === ".." || inside.startsWith(`..${path.sep}`) || path.isAbsolute(inside)) {
    throw new Error(`${home} is not inside the temporary directory ${root}`)
  }
}

/**
 * Makes a data folder for one test, with its subfolders, directly under the system's temporary directory.
 * The name is short because a socket path has little room; symlinks are resolved so the path matches what the system reports.
 */
export function tempHome(): TempHome {
  const home = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), "k-"))
  const paths = homePaths(home)
  prepareHome(paths)
  return { home, paths, remove: () => fs.rmSync(home, { recursive: true, force: true }) }
}

/** Where a folder really is, symlinks resolved; one that does not exist yet is placed under its nearest folder that does. */
function realPathOf(folder: string): string {
  try {
    return fs.realpathSync(folder)
  } catch (err) {
    // A link that leads nowhere is not a missing folder: where a core would end up through it cannot be told.
    if (errorCode(err) !== "ENOENT" || fs.lstatSync(folder, { throwIfNoEntry: false }) !== undefined) throw err
    return path.join(realPathOf(path.dirname(folder)), path.basename(folder))
  }
}
