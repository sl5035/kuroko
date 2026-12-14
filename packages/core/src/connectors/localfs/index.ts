import path from "node:path"
import { pathToFileURL } from "node:url"
import { z } from "zod"
import type { Clock } from "../../platform/clock"
import { errorCode } from "../../platform/errors"
import type { FileEntry, Files } from "../../platform/files"
import type { Logger } from "../../platform/logger"
import type { Workers } from "../../platform/workers"
import type { Batch, Connector, Container, Cursor, ItemFailure, SourceEvent, SyncWindow } from "../contract"
import { ForbiddenError, StreamGoneError } from "../errors"
import { FolderTooLargeError } from "./errors"
import {
  afterRead,
  afterRemoval,
  claimOf,
  contentHash,
  newManifest,
  planScan,
  readManifest,
  type AfterRead,
  type Manifest,
  type Missing,
  type PlannedRead,
  type ReadFailure,
  type Scan
} from "./manifest"
import { PDF_CAP_BYTES, pdfTextOf } from "./pdf"
import { decodeText } from "./text"
import { folderItself, topLevelOf, walkFolder, type WalkScope } from "./walk"

/** The source of every event a folder yields. */
export const LOCALFS_SOURCE = "localfs"

/** The folder, as an absolute path, and a batch size that no user sets and no panel offers. */
export const localfsOptionsSchema = z.strictObject({
  path: z.string().refine((folder) => path.isAbsolute(folder)),
  batchSize: z.int().positive().optional()
})

export interface LocalFolderOptions {
  /** The folder's absolute path, of which each file's address is made. */
  folder: string
  /** The folder's files, confined to it. */
  files: Files
  /** Where a PDF's text is read, in a thread of its own. */
  workers: Workers
  clock: Clock
  logger: Logger
  /** The streams the account chose: "." for the whole folder, or "top" and "dir-<inode>" for the parts of one too large for that. */
  containers: readonly string[]
  /** The events and failures a batch holds while the manifest holds fewer than LARGE_MANIFEST_ENTRIES files; BATCH_FILES when omitted. */
  batchSize?: number
}

/** The most bytes of a text or Markdown file that are read: a larger one is too large. */
export const TEXT_CAP_BYTES = 2_097_152
/** The events and failures a batch holds, unless the account's options name another number. */
export const BATCH_FILES = 50
/** From this many files in the manifest as a batch opens, it holds LARGE_BATCH_FILES: each batch writes the whole manifest. */
export const LARGE_MANIFEST_ENTRIES = 5_000
export const LARGE_BATCH_FILES = 500
/** The characters of text, in UTF-16 units, at which a batch closes. */
export const BATCH_CHARACTERS = 4_000_000
/** The milliseconds of reads at which a batch closes: the sync job looks at the time its run took only between batches. */
export const BATCH_READ_MS = 10_000

/** The whole folder, as a container and as a stream. */
const WHOLE_FOLDER = "."
/** The files directly in a folder too large to read whole, as a container and as a stream. */
const OWN_FILES = "top"
// A scan finds what changed whatever told it to look, and one that finds nothing changed writes nothing.
const POLL_SECONDS = 600
// What macOS calls the pane, under Privacy & Security, of the permission that lets an app read a folder the user chose.
const FILES_AND_FOLDERS = "Files & Folders"
const PDF = /\.pdf$/i

/** What a read of one file left: the file as read, what it leaves, its text where a version is yielded, and whether it failed. */
interface FileRead {
  read: PlannedRead
  after: AfterRead
  text: string | null
  failed: boolean
}

/**
 * Reads one folder on this Mac: its text, Markdown and PDF files, in it and in the folders inside it, each as a document. A
 * scan walks what its stream reads of the folder and keeps in the stream's cursor what it saw of each file, so a moved file
 * keeps its id. A folder too large to read whole is read as its own files and each folder directly inside it, a stream each.
 */
export function createLocalFolderConnector(options: LocalFolderOptions): Connector {
  const { files, containers } = options
  return {
    source: LOCALFS_SOURCE,
    capabilities: { incremental: true, fidelity: "mirror", push: false, listed: [], pollSeconds: POLL_SECONDS },
    // A folder holds no credential: what is asked is whether Kuroko may read it, and nobody is acted as.
    async check() {
      try {
        return { problem: null, identity: null, missing: [], containers: await containersOf(files), expiresAt: null }
      } catch (err) {
        if (!(err instanceof ForbiddenError)) throw err
        return { problem: "forbidden", identity: null, missing: [FILES_AND_FOLDERS], containers: [], expiresAt: null }
      }
    },
    streams: () => Promise.resolve([...containers]),
    async *sync(stream, cursor, window, signal) {
      yield* scanFolder(options, stream, cursor, window, signal)
    }
  }
}

/**
 * What a folder offers to read: the whole of it, or past the walk's limits its own files, where it holds any to read, and each
 * folder directly inside it that a walk enters, found by its inode so that a rename keeps it.
 */
async function containersOf(files: Files): Promise<Container[]> {
  try {
    const { root } = await walkFolder(files, { whole: true })
    return [{ id: WHOLE_FOLDER, name: root.name, visibility: "private" }]
  } catch (err) {
    if (!(err instanceof FolderTooLargeError)) throw err
  }
  const { root, ownFiles, folders } = await topLevelOf(files)
  const own: Container[] = ownFiles ? [{ id: OWN_FILES, name: root.name, visibility: "private" }] : []
  return [
    ...own,
    ...folders.map((folder): Container => ({ id: `dir-${folder.inode}`, name: `${root.name}/${folder.name}`, visibility: "private" }))
  ]
}

/**
 * Whether streams chosen read the folder the other way than streams the account read or is set to read: whole where those
 * read its parts, or in parts where those read it whole. Each way mints ids of its own, so every file would be held twice.
 */
export function readsAnotherWay(read: readonly string[], chosen: readonly string[]): boolean {
  const readWhole = read.includes(WHOLE_FOLDER)
  const readInParts = read.some((stream) => stream !== WHOLE_FOLDER)
  return chosen.some((stream) => (stream === WHOLE_FOLDER ? readInParts : readWhole))
}

/** What a stream reads of the folder, by its name; null for a name no check offers. */
function scopeOf(stream: string): WalkScope | null {
  if (stream === WHOLE_FOLDER) return { whole: true }
  if (stream === OWN_FILES) return { top: true }
  const inode = Number(/^dir-(\d+)$/.exec(stream)?.[1])
  // Only as a check writes it: no leading zero, and a number held exactly.
  return Number.isSafeInteger(inode) && stream === `dir-${inode}` ? { inode } : null
}

/**
 * One scan of a stream from its cursor: its part of the folder is walked, the files gone that no file found can be are removed
 * first, each file that changed is read, and the files gone that a new file could have been are removed last, where none was.
 */
async function* scanFolder(
  options: LocalFolderOptions,
  stream: string,
  cursor: Cursor | null,
  window: SyncWindow,
  signal: AbortSignal
): AsyncIterable<Batch> {
  const { files, clock, logger, batchSize = BATCH_FILES } = options
  const scope = scopeOf(stream)
  if (scope === null) throw new StreamGoneError()
  // The sync job parsed the stored cursor just now: a manifest of 50,000 files is not parsed again in the same turn.
  await clock.turn()
  const stored = readManifest(cursor)
  // A window that ends before the newest version yielded is a clock set back: a version dated in it would come before that one.
  if (stored !== null && stored.lastVersionAt !== null && window.end < stored.lastVersionAt) return
  // Another folder at the same place is not the one chosen: it is looked for before the walk, so that it is never walked, and
  // looked at afresh after it, for one put there while the walk listed the folder, which a first scan's walk can meet too.
  const isAnother = (root: FileEntry): boolean => stored !== null && root.inode !== stored.root
  if (isAnother(await folderItself(files))) throw new StreamGoneError()
  const walk = await walkFolder(files, scope)
  const manifest = stored ?? newManifest(walk.root.inode)
  if ((await folderItself(files)).inode !== manifest.root) throw new StreamGoneError()
  // Taken once: a removal yielded here moves the cursor's own, and a file first seen would then be dated past the window.
  const scan: Scan = { container: stream, window, lastRemovalAt: manifest.lastRemovalAt }
  const plan = planScan(manifest, walk, scan)
  const via = manifest.scanned ? "poll" : "backfill"
  const entries = new Map(Object.entries(manifest.files))
  const claimed = new Set<string>()
  const counts = { read: 0, unchanged: 0, moved: 0, removed: 0, hidden: 0, failed: 0 }
  let { scanned, lastVersionAt, lastRemovalAt } = manifest
  let events: SourceEvent[] = []
  let failures: ItemFailure[] = []
  let characters = 0
  let readMs = 0
  let changed = false
  let closesAt = batchSizeFor(entries.size, batchSize)
  // The files of the walk the scan has gone past, read or found unchanged: a first scan cut short finds those it read unchanged.
  let passed = 0

  /** What the scan stored since the last batch, under a cursor of its own that nothing changes once it is yielded. */
  function batch(): Batch {
    const kept: Manifest = { v: 1, root: manifest.root, scanned, lastVersionAt, lastRemovalAt, files: Object.fromEntries(entries) }
    const progress = scanned || plan.reads.length === 0 ? {} : { progress: { done: passed, total: plan.reads.length } }
    const made = { events, failures, cursor: kept, ...progress }
    events = []
    failures = []
    characters = 0
    readMs = 0
    changed = false
    closesAt = batchSizeFor(entries.size, batchSize)
    return made
  }

  /** Whether the batch holds as many events and failures, or as many characters of text, as it may, or its reads took as long. */
  function isFull(): boolean {
    const counted = events.length + failures.length >= closesAt || characters >= BATCH_CHARACTERS
    // Reads that changed nothing close no batch, however long they took: a scan yields only what it has to store.
    return counted || (changed && readMs >= BATCH_READ_MS)
  }

  /** Takes a file's removal into the batch where its time has come, and keeps what its absence leaves of the file. */
  function remove(gone: Missing): void {
    if (gone.op === null) return
    const entry = afterRemoval(gone, window)
    if (entry === null) entries.delete(gone.key)
    else entries.set(gone.key, entry)
    events.push(removalOf(gone.entry[0], gone.op, window.end, via))
    lastVersionAt = later(lastVersionAt, window.end)
    lastRemovalAt = later(lastRemovalAt, window.end)
    changed = true
    counts[gone.op === "tombstone" ? "removed" : "hidden"] += 1
  }

  /** A new file read as the file gone whose content it holds, where the scan has one that no file claimed yet. */
  function claiming(read: PlannedRead, hash: string): PlannedRead {
    const gone = read.how === "new" ? claimOf(plan.claimable, hash, claimed) : null
    if (gone === null) return read
    claimed.add(gone.key)
    return { ...read, known: gone, id: gone.entry[0] }
  }

  /** Keeps what a file's read left: its entry under the key it was found at, its version and its failure. */
  function keep({ read, after, text, failed }: FileRead): void {
    if (after.entry !== null) {
      entries.set(read.file.key, after.entry)
      // The file is read as the one it moved from, whose key goes with it.
      if (read.known !== null && read.known.key !== read.file.key) {
        entries.delete(read.known.key)
        counts.moved += 1
      }
      changed = true
    }
    if (after.version !== null && text !== null) {
      events.push(upsertOf(options.folder, read, after.version, text, via))
      characters += text.length
      lastVersionAt = later(lastVersionAt, after.version)
    }
    if (after.failure !== null) failures.push({ source: LOCALFS_SOURCE, kind: "document", objectId: read.id, reason: after.failure })
    if (failed) counts.failed += 1
  }

  for (const gone of plan.removals) {
    remove(gone)
    if (isFull()) yield batch()
  }
  for (const planned of plan.reads) {
    passed += 1
    if (planned.how === "unchanged") {
      counts.unchanged += 1
      continue
    }
    // Called off, the scan reads no further file, and rejects with the signal's reason as the sync job expects.
    signal.throwIfAborted()
    counts.read += 1
    const startedAt = clock.monotonic()
    keep(await readFile(options, planned, scan, claiming, signal))
    readMs += clock.monotonic() - startedAt
    if (isFull()) yield batch()
  }
  for (const gone of plan.claimable) {
    if (claimed.has(gone.key)) continue
    remove(gone)
    if (isFull()) yield batch()
  }
  if (!scanned) {
    scanned = true
    changed = true
  }
  // Written before the last batch is yielded: a run that stops after that batch has still gone through the scan whole.
  logger.info("localfs", "scan", { files: walk.files.length, ...counts, unseenFolders: walk.unseen.length, duplicates: walk.duplicates })
  if (changed) yield batch()
}

/** Reads a file planned for reading, and says what that leaves. A file that cannot be read is a failure: only a scan called off rejects. */
async function readFile(
  { files, workers }: LocalFolderOptions,
  planned: PlannedRead,
  scan: Scan,
  claiming: (read: PlannedRead, hash: string) => PlannedRead,
  signal: AbortSignal
): Promise<FileRead> {
  const failed = (read: PlannedRead, failure: ReadFailure): FileRead => ({
    read,
    after: afterRead(read, { failure }, scan),
    text: null,
    failed: true
  })
  const isPdf = PDF.test(planned.file.key)
  const cap = isPdf ? PDF_CAP_BYTES : TEXT_CAP_BYTES
  const { size, blocks } = planned.file.entry
  if (size > cap) return failed(planned, "too_large")
  // Opening a file whose content is not on this Mac would download it, which can take minutes, and for ever offline.
  if (blocks === 0 && size > 0) return failed(planned, "not_downloaded")
  let bytes: Uint8Array
  try {
    // A byte past the cap tells a file that grew since the walk: cut at the cap, it would decode as another text.
    bytes = await files.readBytes(planned.file.raw, cap + 1)
  } catch (err) {
    // The error names the file's path: only its code is kept.
    const code = errorCode(err)
    return failed(planned, code === "EACCES" || code === "EPERM" ? "denied" : "read_error")
  }
  if (bytes.length > cap) return failed(planned, "too_large")
  const hash = contentHash(bytes)
  const read = claiming(planned, hash)
  const after = afterRead(read, { hash }, scan)
  if (after.version === null) return { read, after, text: null, failed: false }
  // A PDF's bytes are handed to the thread that parses them, where a hostile file meets the thread's bounds: nothing here reads them after.
  const parsed = isPdf ? await pdfTextOf(workers, bytes, signal) : decodeText(bytes)
  if ("failure" in parsed) return failed(read, parsed.failure)
  return { read, after, text: parsed.text, failed: false }
}

/** The number of events and failures at which a batch that opens on a manifest of so many entries closes. */
function batchSizeFor(entries: number, batchSize: number): number {
  return entries >= LARGE_MANIFEST_ENTRIES ? LARGE_BATCH_FILES : batchSize
}

/** A version of a file read whole, as the document it is. */
function upsertOf(folder: string, { file, id }: PlannedRead, version: string, text: string, via: SourceEvent["via"]): SourceEvent {
  return {
    source: LOCALFS_SOURCE,
    kind: "document",
    objectId: id,
    sourceVersion: version,
    op: "upsert",
    via,
    occurredAt: version,
    actorRef: null,
    visibility: "private",
    payload: {
      // The address spells the path as the disk does, so that it leads to the file.
      url: pathToFileURL(path.join(folder, file.raw)).href,
      createdAt: createdAtOf(file.entry, version),
      authorName: null,
      title: titleOf(file.key),
      text,
      // A folder's name would outlive the files deleted from it in their objects' heads, and nothing reads it.
      containerId: null
    }
  }
}

/** A file's removal: its tombstone, or its absence while its removal is held back; neither carries anything of it. */
function removalOf(objectId: string, op: "tombstone" | "absent", at: string, via: SourceEvent["via"]): SourceEvent {
  return {
    source: LOCALFS_SOURCE,
    kind: "document",
    objectId,
    sourceVersion: at,
    op,
    via,
    occurredAt: at,
    actorRef: null,
    visibility: "private",
    payload: null
  }
}

/** When a file was made: its birth time, or its modified time where that is earlier or the disk keeps no birth time. */
function createdAtOf({ createdAt, modifiedAt }: FileEntry, version: string): string {
  const made = createdAt === 0 ? modifiedAt : Math.min(createdAt, modifiedAt)
  // Held within what a version's own time may be: never before 1970, and never after the version.
  return new Date(Math.min(Math.max(made, 0), Date.parse(version))).toISOString()
}

/** A file's name without its last extension, in the spelling of its key. */
function titleOf(key: string): string {
  const name = key.slice(key.lastIndexOf("/") + 1)
  return name.slice(0, name.lastIndexOf("."))
}

/** The later of two times in the form every time has, the one given where the other is none. */
function later(time: string | null, other: string): string {
  return time === null || other > time ? other : time
}
