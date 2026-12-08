import { createHash } from "node:crypto"
import { z } from "zod"
import type { FileEntry } from "../../platform/files"
import { isoTimeSchema, type Cursor, type SyncWindow } from "../contract"
import type { FolderWalk, WalkedFile } from "./walk"

/** More files than this gone at once, where they are also more than one in HOLD_SHARE of the stream's, are hidden first. */
export const HOLD_LEAST = 20
/** More than one file in this many of a stream's gone at once, where they are also more than HOLD_LEAST, are hidden first. */
export const HOLD_SHARE = 5
/** How long a hidden file that stays gone waits for its removal, in milliseconds. */
export const HOLD_MS = 86_400_000

/** Why a file could not be read. */
export type ReadFailure =
  | "too_large"
  | "binary"
  | "encrypted"
  | "unreadable"
  | "no_text"
  | "timeout"
  | "not_downloaded"
  | "denied"
  | "read_error"
  | "no_worker"
  | "worker_exited"

// The file as it is would fail each of these again: it is read again only once lstat says it changed.
const SETTLED_FAILURES: ReadonlySet<string> = new Set<ReadFailure>(["too_large", "binary", "encrypted", "unreadable", "no_text", "timeout"])

const idSchema = z.string().regex(/^[0-9a-f]{24}$/)
const contentHashSchema = z.string().regex(/^[0-9a-f]{16}$/)

/** One file as the scans last saw it; its key in `files` is its path from the folder, in NFC, with "/" between names. */
const manifestFileSchema = z.tuple([
  // 0: its id, minted at first sight and never made again.
  idSchema,
  // 1 to 3: its size in bytes, its modified time in milliseconds and its inode, as lstat gave them.
  z.number().nonnegative(),
  z.number(),
  z.int().nonnegative(),
  // 4: the first 16 hex of the SHA-256 of the content it last yielded; null while it yielded none.
  contentHashSchema.nullable(),
  // 5: the time of its newest version yielded, an absence included; null while it yielded none.
  isoTimeSchema.nullable(),
  // 6: why it could not be read; null when it could.
  z.string().nullable(),
  // 7: since when it is hidden and its removal held back; null while it is in sight.
  isoTimeSchema.nullable()
])
export type ManifestFile = z.output<typeof manifestFileSchema>

/** A stream's cursor: what its scans saw of each file, and what it yielded. */
export const manifestSchema = z.strictObject({
  v: z.literal(1),
  /** The inode of the folder the stream reads, as the first scan found it. */
  root: z.int().nonnegative(),
  /** Whether a scan has gone through the stream whole: until then its events are `backfill`. */
  scanned: z.boolean(),
  /** The latest time of a version the stream has yielded, a removal included: a window that ends before it is a clock set back. */
  lastVersionAt: isoTimeSchema.nullable(),
  /** The latest time of a removal the stream has yielded, a tombstone or an absence: a file first seen is dated after it. */
  lastRemovalAt: isoTimeSchema.nullable(),
  files: z.record(z.string(), manifestFileSchema)
})
export type Manifest = z.output<typeof manifestSchema>

/** What a scan is planned and dated by. */
export interface Scan {
  /** The id of the stream's container, of which every id the stream mints is made. */
  container: string
  window: SyncWindow
  /** The stream's last removal as its cursor held it when the sync began: the first version of a file comes after it. */
  lastRemovalAt: string | null
}

/** A file the manifest holds, by its key. */
export interface KnownFile {
  key: string
  entry: ManifestFile
}

/** A file of the manifest that the walk did not find, and what the scan yields of it: nothing while its time has not come. */
export interface Missing extends KnownFile {
  op: "tombstone" | "absent" | null
}

/** A file of the walk, and how the scan takes it. */
export interface PlannedRead {
  /** A file unchanged is not read; a moved one is read as the missing file of its inode. */
  how: "unchanged" | "read" | "moved" | "new"
  file: WalkedFile
  /** The file it is read as: itself, or a missing one; null for a new file, until its content claims a file gone. */
  known: KnownFile | null
  /** Its id: that of the file it is read as, or for a new file one minted from what lstat says of it. */
  id: string
}

/** A scan's steps, in the order the scan yields them. */
export interface ScanPlan {
  /** The files gone that no file of the walk can claim: removed before any read, they leave search first. */
  removals: Missing[]
  /** Every file of the walk, in the walk's order. */
  reads: PlannedRead[]
  /** The files gone that a new file of their size may claim by its content: after the reads, those none claimed are removed. */
  claimable: Missing[]
}

/** How a read of a file ended: the hash of its bytes, read whole, or why it could not be read. */
export type ReadOutcome = { hash: string } | { failure: ReadFailure }

/** What a read of a file leaves; each member is null for nothing, so that a read that changes nothing writes nothing. */
export interface AfterRead {
  /** The file's entry from now on, under the key the walk found it at; null leaves the manifest as it was. */
  entry: ManifestFile | null
  /** The time of the version to yield, which is also its name. */
  version: string | null
  /** Why the file could not be read, where the stream was not told so already. */
  failure: ReadFailure | null
}

/** What a stored cursor says; null for none, and for one this build did not write, which counts as none. */
export function readManifest(cursor: Cursor | null): Manifest | null {
  return manifestSchema.safeParse(cursor).data ?? null
}

/** The manifest of a stream that no scan has stored anything of, for the folder of that inode. */
export function newManifest(root: number): Manifest {
  return { v: 1, root, scanned: false, lastVersionAt: null, lastRemovalAt: null, files: {} }
}

/** A file's id in a stream: of the stream's container, the file's inode and its birth time, so that it holds nothing of a name. */
export function mintId(container: string, { inode, createdAt }: Pick<FileEntry, "inode" | "createdAt">): string {
  return idOf(`${container}:${inode}:${createdAt}`)
}

/** The hash the manifest keeps of a file's content: the first 16 hex of the SHA-256 of its bytes, taken before anything parses them. */
export function contentHash(bytes: Uint8Array): string {
  return createHash("sha256").update(bytes).digest("hex").slice(0, 16)
}

/**
 * Plans the scan of a stream from its manifest and the walk of its folder: which files are gone, and how each file of the walk
 * is read. A file is gone when the walk did not find it, unless it lies under a folder the walk could not enter.
 */
export function planScan(manifest: Manifest, walk: FolderWalk, scan: Scan): ScanPlan {
  const known = new Map(Object.entries(manifest.files))
  const seen = new Set(walk.files.map(({ key }) => key))
  const unseen = new Set(walk.unseen)
  // Unseen, the folder a folder's stream reads hides every file of the stream, also where a rename gave it a name no key holds.
  const nothingSeen = scan.container.startsWith("dir-") && walk.unseen.some((key) => !key.includes("/"))
  // A stream whose folder is gone has walked no file and no unseen folder: every file it holds is missing.
  const missing = [...known]
    .filter(([key]) => !seen.has(key) && !nothingSeen && !isUnder(key, unseen))
    .sort(([key], [other]) => (key < other ? -1 : 1))
  const byInode = new Map<number, KnownFile>()
  for (const [key, entry] of missing) if (!byInode.has(entry[3])) byInode.set(entry[3], { key, entry })
  const taken = new Set([...known.values()].map(([id]) => id))
  const moved = new Set<string>()
  const reads = walk.files.map((file): PlannedRead => {
    const entry = known.get(file.key)
    if (entry !== undefined) {
      const how = isUnchanged(entry, file.entry) ? "unchanged" : "read"
      return { how, file, known: { key: file.key, entry }, id: entry[0] }
    }
    const from = byInode.get(file.entry.inode)
    if (from === undefined) return { how: "new", file, known: null, id: freshId(scan.container, file.entry, taken) }
    moved.add(from.key)
    return { how: "moved", file, known: from, id: from.entry[0] }
  })
  const newSizes = new Set(reads.flatMap(({ how, file }) => (how === "new" ? [file.entry.size] : [])))
  const left = missing.filter(([key]) => !moved.has(key)).map(([key, entry]) => ({ key, entry }))
  const gone = heldOf(left, manifest, scan.window)
  // Only content it last yielded claims a file gone, and only content of its size: every other leaves search before the reads.
  const isClaimable = ({ entry }: Missing): boolean => entry[4] !== null && newSizes.has(entry[1])
  return { removals: gone.filter((file) => !isClaimable(file)), reads, claimable: gone.filter(isClaimable) }
}

/** The first file of `claimable` whose content last yielded has the hash, of those no read has claimed yet; null for none. */
export function claimOf(claimable: readonly Missing[], hash: string, claimed: ReadonlySet<string>): Missing | null {
  return claimable.find(({ key, entry }) => entry[4] === hash && !claimed.has(key)) ?? null
}

/**
 * What a read of a planned file leaves. The content a file last yielded is no new version where the file is in sight under
 * its key: a touch, or after a failure the last version once more, which the log holds already and which ends the failure.
 */
export function afterRead(read: PlannedRead, outcome: ReadOutcome, scan: Scan): AfterRead {
  const { size, modifiedAt, inode } = read.file.entry
  // A file first seen has yielded nothing, failed in nothing and is in sight.
  const [, , , , hash = null, lastAt = null, failure = null, heldSince = null]: Partial<ManifestFile> = read.known?.entry ?? []
  if ("failure" in outcome) {
    // No hash is written: a read that ends the failure is compared with the content the file last yielded.
    const entry = written(read, [read.id, size, modifiedAt, inode, hash, lastAt, outcome.failure, heldSince])
    // A failure the stream was told of is not told again, so that a file that keeps failing so writes nothing.
    return { entry, version: null, failure: outcome.failure === failure ? null : outcome.failure }
  }
  if (read.known?.key === read.file.key && heldSince === null && outcome.hash === hash && lastAt !== null) {
    const entry = written(read, [read.id, size, modifiedAt, inode, hash, lastAt, null, null])
    return { entry, version: failure === null ? null : lastAt, failure: null }
  }
  // A hidden file comes back after its absence: never under the absence's name, whose event the log holds already.
  const at = occurredAtOf(modifiedAt, lastAt ?? scan.lastRemovalAt, scan.window)
  if (at === null) return { entry: null, version: null, failure: null }
  return { entry: [read.id, size, modifiedAt, inode, outcome.hash, at, null, null], version: at, failure: null }
}

/** A file's entry once its removal is yielded: none after its tombstone, and hidden from the window's end after its absence. */
export function afterRemoval({ entry, op }: Missing, window: SyncWindow): ManifestFile | null {
  if (op === "tombstone") return null
  if (op === null) return entry
  const [id, size, modifiedAt, inode, hash] = entry
  // The absence ends the file's failure, as any event of a file does.
  return [id, size, modifiedAt, inode, hash, window.end, null, window.end]
}

/**
 * When a version of a file happened: its modified time to the millisecond, but never before 1970 or before `after` plus 1 ms,
 * and never after the window's end. Null where `after` is not before the window's end, for a later scan to yield the version.
 */
export function occurredAtOf(modifiedAt: number, after: string | null, window: SyncWindow): string | null {
  const end = Date.parse(window.end)
  const floor = after === null ? 0 : Date.parse(after) + 1
  if (floor > end) return null
  // A Date drops the fraction of a millisecond, and every time here is past 1970: it floors the time.
  return new Date(Math.min(Math.max(modifiedAt, floor), end)).toISOString()
}

/**
 * What the scan yields of each file gone: its tombstone, or its absence where more than HOLD_LEAST files are gone and more than
 * one in HOLD_SHARE of the stream's. A hidden file is removed by the first scan HOLD_MS after it was hidden that finds it gone.
 */
function heldOf(missing: readonly KnownFile[], manifest: Manifest, window: SyncWindow): Missing[] {
  const holds = missing.length > HOLD_LEAST && missing.length * HOLD_SHARE > Object.keys(manifest.files).length
  return missing.map(({ key, entry }): Missing => {
    const [, , , , , lastAt, , heldSince] = entry
    // A removal is a version of the file, after its last: a window that ends at that one leaves the removal to a later scan.
    if (lastAt !== null && lastAt >= window.end) return { key, entry, op: null }
    if (heldSince === null) return { key, entry, op: holds ? "absent" : "tombstone" }
    return { key, entry, op: Date.parse(window.end) - Date.parse(heldSince) >= HOLD_MS ? "tombstone" : null }
  })
}

/** Whether a file known by its key needs no read: lstat says of it what it said, and it was read then or fails for good. */
function isUnchanged(entry: ManifestFile, { size, modifiedAt, inode }: FileEntry): boolean {
  const [, sizeThen, modifiedThen, inodeThen, , , failure, heldSince] = entry
  if (size !== sizeThen || modifiedAt !== modifiedThen || inode !== inodeThen) return false
  // A hidden file is read until a read brings it back, or fails for good.
  return failure === null ? heldSince === null : SETTLED_FAILURES.has(failure)
}

/** Whether a key lies under one of the folders the walk could not enter. */
function isUnder(key: string, unseen: ReadonlySet<string>): boolean {
  for (let end = key.indexOf("/"); end !== -1; end = key.indexOf("/", end + 1)) {
    if (unseen.has(key.slice(0, end))) return true
  }
  return false
}

/** A new file's id: minted from what lstat says of it, and minted again while another file of the stream holds that one. */
function freshId(container: string, entry: FileEntry, taken: Set<string>): string {
  let id = mintId(container, entry)
  // Another name of the same file holds it still where that name was saved through a temporary file, which gave it an inode of its own.
  for (let again = 1; taken.has(id); again += 1) id = idOf(`${container}:${entry.inode}:${entry.createdAt}:${again}`)
  taken.add(id)
  return id
}

/** The entry a read leaves, or null where the manifest holds that very entry under that key already. */
function written(read: PlannedRead, entry: ManifestFile): ManifestFile | null {
  const { known } = read
  return known?.key === read.file.key && entry.every((value, at) => value === known.entry[at]) ? null : entry
}

function idOf(text: string): string {
  return createHash("sha256").update(text).digest("hex").slice(0, 24)
}
