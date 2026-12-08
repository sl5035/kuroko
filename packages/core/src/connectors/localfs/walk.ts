import { errorCode } from "../../platform/errors"
import type { FileEntry, Files } from "../../platform/files"
import { ForbiddenError, StreamGoneError, UnavailableError } from "../errors"
import { FolderTooLargeError } from "./errors"

/** A file the walk found to read. */
export interface WalkedFile {
  /** Its path from the folder in NFC, with "/" between names: one key however the disk spells the name. */
  key: string
  /** Its path from the folder as the disk spells it, which is what the files seam is asked for. */
  raw: string
  entry: FileEntry
}

/** What one stream reads of the folder: all of it, only the files directly in it, or one folder directly inside it, by its inode. */
export type WalkScope = { whole: true } | { top: true } | { inode: number }

/** How far one walk goes: past its entries or its files, the folder is offered as its top-level folders, a stream each. */
export interface WalkLimits {
  /** The most levels below the folder at which a folder is entered. */
  depth: number
  /** The most names the walk's listings may hold together. */
  entries: number
  /** The most files to read. */
  files: number
}

/** What one walk found. */
export interface FolderWalk {
  /** The folder itself. */
  root: FileEntry
  /** The files to read, depth first and by name. */
  files: WalkedFile[]
  /** The keys of the folders it could not enter, too deep or failing to list: what lies under them is not missing. */
  unseen: string[]
  /** How many names its listings held; the folder's own are not counted for a stream of one folder inside it. */
  entries: number
  /** The files left out as a second name of one key, or of one file. */
  duplicates: number
  /** Whether a stream of one folder found that folder no longer among the folder's own names, or become one the walk never enters. */
  scopeGone: boolean
}

export const WALK_LIMITS: Readonly<WalkLimits> = { depth: 32, entries: 200_000, files: 50_000 }

const READ_EXTENSIONS = /\.(md|markdown|txt|pdf)$/i
// A drawing that Excalidraw keeps as Markdown holds the drawing's data, not text to read.
const DRAWING = /\.excalidraw\.md$/i
// Packages are one item to their user. Library, build, dist and the like are entered: a notes vault may have a folder so named.
const PACKAGE = /\.(app|bundle|framework|photoslibrary|xcodeproj|xcworkspace|rtfd|pages|numbers|key|sparsebundle)$/i

/** One walk under way: what it found so far, and the keys and inodes of the files it kept. */
interface Walking {
  files: Files
  limits: Readonly<WalkLimits>
  found: FolderWalk
  keys: Set<string>
  inodes: Set<number>
}

/**
 * Walks the folder for the files Kuroko reads, depth first, by name and one listing a folder. A folder that is not there, may
 * not be read or is no folder stops it with the source's own error, and a walk past its limits with FolderTooLargeError.
 */
export async function walkFolder(files: Files, scope: WalkScope, limits: Readonly<WalkLimits> = WALK_LIMITS): Promise<FolderWalk> {
  const root = await folderItself(files)
  const names = await aboutTheFolder(() => files.entries("."))
  const walking: Walking = {
    files,
    limits,
    found: { root, files: [], unseen: [], entries: 0, duplicates: 0, scopeGone: false },
    keys: new Set(),
    inodes: new Set()
  }
  if ("inode" in scope) {
    // Found by its inode at each walk, so that a renamed folder is still the stream's.
    const folder = names.find((entry) => entry.kind === "directory" && entry.inode === scope.inode && isEntered(entry, root))
    if (folder === undefined) walking.found.scopeGone = true
    else await enter(walking, folder.name, 1)
  } else if ("top" in scope) {
    for (const entry of counted(walking, names)) if (isRead(entry)) take(walking, entry, entry.name)
  } else {
    await walkThrough(walking, counted(walking, names), "", 0)
  }
  return walking.found
}

/**
 * What lstat says of the folder itself, or the source's own error: UnavailableError where nothing is there, ForbiddenError where
 * it may not be looked at, and StreamGoneError where it is no folder.
 */
export async function folderItself(files: Files): Promise<FileEntry> {
  const root = await aboutTheFolder(() => files.entry("."))
  if (root === null) throw new UnavailableError()
  if (root.kind !== "directory") throw new StreamGoneError()
  return root
}

/** What lies directly in a folder, by the walk's rules: the parts it is read in once it is too large to read whole. */
export interface TopLevel {
  root: FileEntry
  /** Whether files to read lie directly in the folder. */
  ownFiles: boolean
  /** The folders directly in the folder that a walk enters, by name. */
  folders: FileEntry[]
}

/** Looks at the folder's own names alone, with the errors a walk stops with. */
export async function topLevelOf(files: Files): Promise<TopLevel> {
  const root = await folderItself(files)
  const names = await aboutTheFolder(() => files.entries("."))
  return { root, ownFiles: names.some(isRead), folders: names.filter((entry) => entry.kind === "directory" && isEntered(entry, root)) }
}

/** What a call about the folder itself answers; a failure becomes the source's own error, since Node's names the folder's path. */
async function aboutTheFolder<T>(call: () => Promise<T>): Promise<T> {
  try {
    return await call()
  } catch (err) {
    const code = errorCode(err)
    if (code === "EACCES" || code === "EPERM") throw new ForbiddenError()
    // Read again later, and nothing taken as removed meanwhile: a disk not mounted or a folder being moved can be back then.
    throw new UnavailableError()
  }
}

/** Lists a folder inside, `level` folders below the folder, and walks what it holds. */
async function enter(walking: Walking, raw: string, level: number): Promise<void> {
  let names: FileEntry[]
  try {
    names = await walking.files.entries(raw)
  } catch {
    // What the stream holds under it is kept as it was; the error names the folder, and nothing of it is kept.
    walking.found.unseen.push(raw.normalize("NFC"))
    return
  }
  await walkThrough(walking, counted(walking, names), raw, level)
}

/** Takes the files to read among a folder's names, and enters its folders as it meets them. */
async function walkThrough(walking: Walking, names: readonly FileEntry[], folder: string, level: number): Promise<void> {
  for (const entry of names) {
    const raw = folder === "" ? entry.name : `${folder}/${entry.name}`
    if (isRead(entry)) take(walking, entry, raw)
    else if (entry.kind === "directory" && isEntered(entry, walking.found.root)) {
      // Deeper than this, a folder is more likely a loop or a whole disk than a user's notes.
      if (level >= walking.limits.depth) walking.found.unseen.push(raw.normalize("NFC"))
      else await enter(walking, raw, level + 1)
    }
  }
}

/** Keeps a file to read, unless the walk kept another name of its key or of its inode. */
function take(walking: Walking, entry: FileEntry, raw: string): void {
  const { found, keys, inodes, limits } = walking
  const key = raw.normalize("NFC")
  // Two names of one file would mint one id, and the deletion of either would erase the text the other still holds.
  if (keys.has(key) || inodes.has(entry.inode)) {
    found.duplicates += 1
    return
  }
  keys.add(key)
  inodes.add(entry.inode)
  found.files.push({ key, raw, entry })
  if (found.files.length > limits.files) throw new FolderTooLargeError("files", limits.files)
}

/** The names of one listing, counted toward the walk's limit. */
function counted(walking: Walking, names: FileEntry[]): FileEntry[] {
  walking.found.entries += names.length
  if (walking.found.entries > walking.limits.entries) throw new FolderTooLargeError("entries", walking.limits.entries)
  return names
}

function isEntered(folder: FileEntry, root: FileEntry): boolean {
  return folder.device === root.device && !folder.name.startsWith(".") && folder.name !== "node_modules" && !PACKAGE.test(folder.name)
}

function isRead(file: FileEntry): boolean {
  return file.kind === "file" && !file.name.startsWith(".") && READ_EXTENSIONS.test(file.name) && !DRAWING.test(file.name)
}
