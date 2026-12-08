import path from "node:path"
import { errorCode } from "../platform/errors"
import { FileOutsideRootError, NotAFileError, type FileEntry, type Files } from "../platform/files"

/** One made-up name; the folders it lies in are implied by its path. */
export interface MadeUpEntry {
  /** From the folder, with "/" between names. */
  path: string
  /** "file" when omitted. */
  kind?: FileEntry["kind"]
  /** What a read of it answers; nothing when omitted. */
  bytes?: Uint8Array
  /** The bytes' length when omitted. */
  size?: number
  /** 0 when omitted. */
  modifiedAt?: number
  /** 0 when omitted. */
  createdAt?: number
  /**
   * Its place in the list, plus 1, when omitted; a folder only implied takes the first number past the list's that no name
   * has, in the order of the paths.
   */
  inode?: number
  /** 1 when omitted. */
  device?: number
  /** Enough 512-byte blocks for its size when omitted. */
  blocks?: number
}

/** A name in the made-up folder, the folder itself among them. */
interface Made {
  entry: FileEntry
  bytes: Uint8Array | undefined
  /** What a folder holds, by name once every name is in. */
  inside: Made[]
}

const BLOCK_BYTES = 512
const FOLDER = { kind: "directory", size: 0, modifiedAt: 0, createdAt: 0, device: 1, blocks: 0 } as const

/**
 * A folder of made-up files, for a test whose counts or errors no real folder in a test can give. Paths are taken from the
 * folder, whose own name is empty and whose inode is 0; a made-up link leads nowhere; and nothing can be written to it.
 */
export class MadeUpFiles implements Files {
  /** Each name by its path from the folder, "." being the folder itself. */
  private made: Map<string, Made>
  /** The folder scripted to take the folder's place as its next listing begins. */
  private replacement: Map<string, Made> | null = null
  /** The codes scripted for a path, each thrown once, in order. */
  private readonly failures = new Map<string, string[]>()

  constructor(entries: Iterable<MadeUpEntry>) {
    this.made = madeUpFolder(0, entries)
  }

  async readText(file: string): Promise<string> {
    const made = this.at(file, true)
    if (made.entry.kind === "directory") throw systemError("EISDIR", file)
    // A byte order mark is kept, as the real seam's readFile keeps it.
    return new TextDecoder("utf-8", { ignoreBOM: true }).decode(made.bytes)
  }

  async writeText(file: string, _text: string): Promise<void> {
    this.asked(file)
    throw systemError("EROFS", file)
  }

  async list(dir: string): Promise<string[]> {
    return this.listed(dir).inside.map(({ entry }) => entry.name)
  }

  async stat(file: string): Promise<{ size: number; modifiedAt: number; isDirectory: boolean } | null> {
    const entry = orNull(() => this.at(file, true).entry)
    return entry === null ? null : { size: entry.size, modifiedAt: entry.modifiedAt, isDirectory: entry.kind === "directory" }
  }

  async entries(dir: string): Promise<FileEntry[]> {
    return this.listed(dir).inside.map(({ entry }) => ({ ...entry }))
  }

  async entry(given: string): Promise<FileEntry | null> {
    const entry = orNull(() => this.at(given, false).entry)
    return entry === null ? null : { ...entry }
  }

  async readBytes(file: string, limit: number): Promise<Uint8Array> {
    const made = this.at(file, false)
    // The real seam opens a file so that a link in its place is refused, and checks that what it opened is a file.
    if (made.entry.kind === "symlink") throw systemError("ELOOP", file)
    if (made.entry.kind !== "file") throw new NotAFileError()
    return made.bytes?.slice(0, limit) ?? new Uint8Array(0)
  }

  /** Has the next call about the path, by any member, throw an error with the code, once; a listing of its folder asks nothing of it. */
  fail(given: string, code: string): void {
    const key = keyOf(given)
    this.failures.set(key, [...(this.failures.get(key) ?? []), code])
  }

  /**
   * Has another folder, of the inode and the names given, take the folder's place as the next listing of the folder itself
   * begins, as when the folder is moved away while it is read and another put where it was.
   */
  replaceAtNextListing(inode: number, entries: Iterable<MadeUpEntry>): void {
    this.replacement = madeUpFolder(inode, entries)
  }

  /** The folder a listing is of, once the folder scripted to take the folder's place has taken it. */
  private listed(given: string): Made {
    if (this.replacement !== null && keyOf(given) === ".") {
      this.made = this.replacement
      this.replacement = null
    }
    return this.folderAt(given)
  }

  /** The key of a path a member is asked about, or the failure scripted next for that path, thrown. */
  private asked(given: string): string {
    const key = keyOf(given)
    const code = this.failures.get(key)?.shift()
    if (code !== undefined) throw systemError(code, given)
    return key
  }

  /** What is at the path; with `follow`, a made-up link counts as nothing, since it leads nowhere. */
  private at(given: string, follow: boolean): Made {
    const key = this.asked(given)
    const made = this.made.get(key)
    if (made === undefined) throw systemError(this.missing(key), given)
    if (follow && made.entry.kind === "symlink") throw systemError("ENOENT", given)
    return made
  }

  private folderAt(given: string): Made {
    const made = this.at(given, true)
    if (made.entry.kind !== "directory") throw systemError("ENOTDIR", given)
    return made
  }

  /** Why nothing is at the key, as the system says it: ENOTDIR where the way there runs through something that holds no names. */
  private missing(key: string): "ENOENT" | "ENOTDIR" {
    const above = path.posix.dirname(key)
    const found = this.made.get(above)
    if (found === undefined) return this.missing(above)
    return found.entry.kind === "file" || found.entry.kind === "other" ? "ENOTDIR" : "ENOENT"
  }
}

/** A made-up folder of the inode given: each name in it by its path from it, "." being the folder itself. */
function madeUpFolder(inode: number, entries: Iterable<MadeUpEntry>): Map<string, Made> {
  const made = new Map<string, Made>([[".", { entry: { ...FOLDER, name: "", inode }, bytes: undefined, inside: [] }]])
  const listed: Array<[key: string, one: Made]> = []
  for (const given of entries) {
    const key = keyOf(given.path)
    if (made.has(key)) throw new Error(`the made-up folder holds ${given.path} already`)
    const size = given.size ?? given.bytes?.byteLength ?? 0
    const entry: FileEntry = {
      name: path.posix.basename(key),
      kind: given.kind ?? "file",
      size,
      modifiedAt: given.modifiedAt ?? 0,
      createdAt: given.createdAt ?? 0,
      inode: given.inode ?? listed.length + 1,
      device: given.device ?? 1,
      blocks: given.blocks ?? Math.ceil(size / BLOCK_BYTES)
    }
    // Copied, so that what a read answers never shares a buffer with what the test handed in, a pooled Buffer among them.
    const one: Made = { entry, bytes: given.bytes === undefined ? undefined : new Uint8Array(given.bytes), inside: [] }
    made.set(key, one)
    listed.push([key, one])
  }
  const taken = new Set([inode, ...listed.map(([, one]) => one.entry.inode)])
  let free = listed.length + 1
  const nextFree = (): number => {
    while (taken.has(free)) free += 1
    taken.add(free)
    return free
  }
  for (const [key, one] of listed) folderOf(made, key, nextFree).inside.push(one)
  for (const { inside } of made.values()) inside.sort(byName)
  return made
}

/** The folder a listed name lies in, made where the list only implies it, as is each folder above it, the outermost first. */
function folderOf(made: Map<string, Made>, key: string, nextFree: () => number): Made {
  const above = path.posix.dirname(key)
  const found = made.get(above)
  if (found !== undefined) {
    if (found.entry.kind !== "directory") throw new Error(`${above} is of kind ${found.entry.kind}, and cannot hold ${key}`)
    return found
  }
  const outer = folderOf(made, above, nextFree)
  const implied: Made = { entry: { ...FOLDER, name: path.posix.basename(above), inode: nextFree() }, bytes: undefined, inside: [] }
  made.set(above, implied)
  outer.inside.push(implied)
  return implied
}

/** A path as the made-up folder keys it, "." being the folder itself; one that leads out of it is refused, as the real seam refuses it. */
function keyOf(given: string): string {
  const key = path.posix.normalize(given)
  // The made-up folder has no place on a disk, so no absolute path is inside it.
  if (path.posix.isAbsolute(key) || key === ".." || key.startsWith("../")) {
    throw new FileOutsideRootError("a path leads outside the folder its files are confined to", given, ".")
  }
  return key.endsWith("/") ? key.slice(0, -1) : key
}

/** An error as Node's file calls throw one, with its code and the path in its message, so that a test sees a caller that passes it on. */
function systemError(code: string, given: string): Error {
  return Object.assign(new Error(`${code}: what the made-up folder says of '${given}'`), { code })
}

/** What the call answers, or null where it finds nothing, as the real seam's entry and stat answer then. */
function orNull<T>(call: () => T): T | null {
  try {
    return call()
  } catch (err) {
    if (errorCode(err) === "ENOENT" || errorCode(err) === "ENOTDIR") return null
    throw err
  }
}

/** The order the real seam lists names in, Array.prototype.sort's: by UTF-16 code units. */
function byName(one: Made, other: Made): number {
  if (one.entry.name === other.entry.name) return 0
  return one.entry.name < other.entry.name ? -1 : 1
}
