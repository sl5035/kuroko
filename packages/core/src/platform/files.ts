import { randomUUID } from "node:crypto"
import fs from "node:fs"
import path from "node:path"
import { errorCode, KurokoError } from "./errors"

/** What lstat says of one name. A symbolic link is reported as one and never followed. */
export interface FileEntry {
  /** The name as the disk spells it; of a path asked of `entry`, its last name as it was asked, and of the folder itself its own name. */
  name: string
  kind: "file" | "directory" | "symlink" | "other"
  size: number
  /** Milliseconds since the epoch, with the fraction the file system keeps. */
  modifiedAt: number
  /** When the file was made, as the file system keeps it; 0 where it keeps none. */
  createdAt: number
  inode: number
  device: number
  /** The 512-byte blocks the file takes on disk. 0 with a size above 0 is a file whose content is not on this Mac. */
  blocks: number
}

/** The only way the core reads or writes files outside its own database and log. */
export interface Files {
  readText(path: string): Promise<string>
  /** Writes through a temporary file and a rename, with mode 0600, so a crash never leaves half a file. */
  writeText(path: string, text: string): Promise<void>
  /** The names in a folder, sorted. */
  list(dir: string): Promise<string[]>
  /** Size and modification time, or null when nothing is there. */
  stat(path: string): Promise<{ size: number; modifiedAt: number; isDirectory: boolean } | null>
  /** Every name in a folder with what lstat says of it, by name; a name gone before it was looked at is left out. */
  entries(dir: string): Promise<FileEntry[]>
  /** What lstat says of one path, "." being the folder itself; null when nothing is there. A link at the path's end is reported as one. */
  entry(path: string): Promise<FileEntry | null>
  /** The file's first `limit` bytes at most, in an array that owns its whole buffer; a link there is not followed. */
  readBytes(path: string, limit: number): Promise<Uint8Array>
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

/** Thrown by `readBytes` for a path where the file system holds something other than a regular file. */
export class NotAFileError extends KurokoError {
  constructor() {
    super("the path to read leads to something other than a regular file")
  }
}

const FILE_MODE = 0o600
// Opened so: a link in the file's place is refused, and a FIFO opens at once rather than waiting for a writer for ever.
const READ_FLAGS = fs.constants.O_RDONLY | fs.constants.O_NONBLOCK | fs.constants.O_NOFOLLOW
// Node runs file calls on four threads that the log's writes and every host lookup share: a volume that stops answering
// holds no more than these.
const LOOKS_AT_ONCE = 2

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

/** Where `realPathOf` says, found on the threads Node runs file calls on: a volume that does not answer holds this call, not the core. */
async function findRealPath(target: string): Promise<string> {
  try {
    return await fs.promises.realpath(target)
  } catch (err) {
    if (errorCode(err) !== "ENOENT") throw err
    return path.join(await findRealPath(path.dirname(target)), path.basename(target))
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
  const outside = (given: string): FileOutsideRootError =>
    new FileOutsideRootError("a path leads outside the folder its files are confined to", given, folder)
  // Resolved afresh on every call, so a link made after this was built is still followed to where it leads.
  const confined = (given: string): string => {
    const target = realPathOf(path.resolve(folder, given))
    if (!isInside(realPathOf(folder), target)) throw outside(given)
    return target
  }
  const confinedFolder = async (given: string): Promise<string> => {
    const target = await findRealPath(path.resolve(folder, given))
    if (!isInside(await findRealPath(folder), target)) throw outside(given)
    return target
  }
  // The path's folder confined as any path is, and its last name kept as it is: a link there is looked at, never followed.
  const located = async (given: string): Promise<string> => {
    const target = path.resolve(folder, given)
    const realFolder = await findRealPath(folder)
    // The folder itself has no last name inside the folder.
    if (target === folder) return realFolder
    const found = path.join(await findRealPath(path.dirname(target)), path.basename(target))
    if (!isInside(realFolder, found)) throw outside(given)
    return found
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
    },
    async entries(dir) {
      const real = await confinedFolder(dir)
      return lookAtEach(real, (await fs.promises.readdir(real)).sort())
    },
    async entry(given) {
      try {
        const target = await located(given)
        return entryOf(path.basename(target), await fs.promises.lstat(target))
      } catch (err) {
        // ENOTDIR is a path that runs through a file: nothing is there either.
        if (errorCode(err) === "ENOENT" || errorCode(err) === "ENOTDIR") return null
        throw err
      }
    },
    async readBytes(file, limit) {
      const handle = await fs.promises.open(await located(file), READ_FLAGS)
      try {
        const stats = await handle.stat()
        if (!stats.isFile()) throw new NotAFileError()
        const bytes = new Uint8Array(Math.min(limit, stats.size))
        let filled = 0
        while (filled < bytes.length) {
          const { bytesRead } = await handle.read(bytes, filled, bytes.length - filled, filled)
          if (bytesRead === 0) break
          filled += bytesRead
        }
        // A file that shrank since it was looked at reads short: a copy of what was read owns a buffer of its own size.
        return filled === bytes.length ? bytes : bytes.slice(0, filled)
      } finally {
        await handle.close()
      }
    }
  }
}

/** What lstat says of each name in a folder, in the names' order, a few names at a time; a name gone meanwhile is left out. */
async function lookAtEach(folder: string, names: string[]): Promise<FileEntry[]> {
  const found: Array<FileEntry | null> = []
  // One queue for every look: each takes the next name that none has taken.
  const waiting = names.entries()
  let failed = false
  const lookInTurn = async (): Promise<void> => {
    // Once one look has failed, the other takes no further name of a folder whose listing nobody waits for.
    for (const [at, name] of waiting) {
      if (failed) return
      try {
        found[at] = entryOf(name, await fs.promises.lstat(path.join(folder, name)))
      } catch (err) {
        if (errorCode(err) !== "ENOENT") {
          failed = true
          throw err
        }
        found[at] = null
      }
    }
  }
  await Promise.all(Array.from({ length: LOOKS_AT_ONCE }, lookInTurn))
  return found.filter((entry) => entry !== null)
}

function entryOf(name: string, stats: fs.Stats): FileEntry {
  const kind = stats.isFile() ? "file" : stats.isDirectory() ? "directory" : stats.isSymbolicLink() ? "symlink" : "other"
  return {
    name,
    kind,
    size: stats.size,
    modifiedAt: stats.mtimeMs,
    createdAt: stats.birthtimeMs,
    inode: stats.ino,
    device: stats.dev,
    blocks: stats.blocks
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
