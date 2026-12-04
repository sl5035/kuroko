import { randomUUID } from "node:crypto"
import fs from "node:fs"
import path from "node:path"
import { errorCode, KurokoError } from "./errors"

/** The only way the core reads or writes files outside its own database and log. */
export interface Files {
  readText(path: string): Promise<string>
  /** Writes through a temporary file and a rename, with mode 0600, so a crash never leaves half a file. */
  writeText(path: string, text: string): Promise<void>
  /** The names in a folder, sorted. */
  list(dir: string): Promise<string[]>
  /** Size and modification time, or null when nothing is there. */
  stat(path: string): Promise<{ size: number; modifiedAt: number; isDirectory: boolean } | null>
}

/**
 * Thrown for a path that leads out of the folder its Files is confined to, as written or through a symlink, and for
 * a write to that folder itself. Nothing was touched.
 */
export class FileOutsideRootError extends KurokoError {
  // The path and the folder can be a user's own names, so they are carried beside the message, which may be logged.
  constructor(
    message: string,
    /** The path as it was asked for. */
    readonly path: string,
    /** The folder the files are confined to. */
    readonly folder: string
  ) {
    super(message)
  }
}

const FILE_MODE = 0o600

/**
 * Where an absolute path really is, symlinks resolved. A name that is not there yet, or a link that leads nowhere,
 * is placed under its nearest folder that does exist.
 */
export function realPathOf(target: string): string {
  try {
    return fs.realpathSync(target)
  } catch (err) {
    if (errorCode(err) !== "ENOENT") throw err
    return path.join(realPathOf(path.dirname(target)), path.basename(target))
  }
}

/**
 * The one path that names what is at `target`, which must exist: symlinks resolved, and each name spelled as the disk
 * spells it, whatever letter case it was typed in.
 */
export function canonicalPath(target: string): string {
  return fs.realpathSync.native(target)
}

/** Whether `target` is `folder` itself or lies under it. The two are compared as written, so pass real paths. */
export function isInside(folder: string, target: string): boolean {
  const relative = path.relative(folder, target)
  return relative !== ".." && !relative.startsWith(`..${path.sep}`)
}

/**
 * The real file system, confined to one folder. A relative path is taken from that folder, and any path that leads
 * out of it, symlinks followed, is refused with FileOutsideRootError.
 */
export function nodeFiles(root: string): Files {
  const folder = path.resolve(root)
  // Resolved afresh on every call, so a link made after this was built is still followed to where it leads.
  const confined = (given: string): string => {
    const target = realPathOf(path.resolve(folder, given))
    if (!isInside(realPathOf(folder), target)) {
      throw new FileOutsideRootError("a path leads outside the folder its files are confined to", given, folder)
    }
    return target
  }
  return {
    readText: async (file) => fs.promises.readFile(confined(file), "utf8"),
    async writeText(file, text) {
      const target = confined(file)
      // A write makes its temporary file beside the target, and beside the folder itself is outside the folder.
      if (target === realPathOf(folder)) {
        throw new FileOutsideRootError("a path names the folder its files are confined to, not a file inside it", file, folder)
      }
      await replaceFile(target, text)
    },
    list: async (dir) => (await fs.promises.readdir(confined(dir))).sort(),
    async stat(file) {
      let stats: fs.Stats
      try {
        stats = await fs.promises.stat(confined(file))
      } catch (err) {
        // ENOTDIR is a path that runs through a file: nothing is there either.
        if (errorCode(err) === "ENOENT" || errorCode(err) === "ENOTDIR") return null
        throw err
      }
      return { size: stats.size, modifiedAt: stats.mtimeMs, isDirectory: stats.isDirectory() }
    }
  }
}

/** Writes the text beside the file and moves it into place, so the file is the old one or the new one, never part of either. */
async function replaceFile(file: string, text: string): Promise<void> {
  const temporary = path.join(path.dirname(file), `.kuroko-${randomUUID()}.tmp`)
  try {
    // Flushed before the rename: otherwise a power cut could leave the new name on a file whose text never reached the disk.
    await fs.promises.writeFile(temporary, text, { flag: "wx", mode: FILE_MODE, flush: true })
    await fs.promises.rename(temporary, file)
  } catch (err) {
    // The failed write is the error to report; a leftover that cannot be removed adds nothing to it.
    await fs.promises.rm(temporary, { force: true }).catch(() => {})
    throw err
  }
}
