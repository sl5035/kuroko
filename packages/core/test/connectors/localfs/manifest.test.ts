import { createHash } from "node:crypto"
import { describe, expect, test } from "vitest"
import { cursorSchema, type Cursor } from "../../../src/connectors/contract"
import {
  afterRead,
  afterRemoval,
  claimOf,
  contentHash,
  HOLD_LEAST,
  HOLD_MS,
  HOLD_SHARE,
  mintId,
  newManifest,
  occurredAtOf,
  planScan,
  readManifest,
  type Manifest,
  type ManifestFile,
  type PlannedRead,
  type ReadFailure,
  type Scan,
  type ScanPlan
} from "../../../src/connectors/localfs/manifest"
import type { FolderWalk, WalkedFile } from "../../../src/connectors/localfs/walk"
import type { FileEntry } from "../../../src/platform/files"

/** Where a scan's window ends, unless a test says otherwise. */
const END = "2026-12-01T00:00:00.000Z"
const SCAN: Scan = { container: ".", window: { end: END }, lastRemovalAt: null }
/** When a file was last written, unless a test says otherwise, with the fraction of a millisecond a disk keeps. */
const WRITTEN = Date.parse("2026-11-02T09:00:00.000Z") + 0.25
/** When the stream yielded the version of a file it holds, unless a test says otherwise: the file's modified time. */
const YIELDED = "2026-11-02T09:00:00.000Z"
/** When the hold of a file a test hides began. */
const HELD = "2026-11-20T00:00:00.000Z"
const HASH = "0123456789abcdef"
const OTHER_HASH = "fedcba9876543210"
const NOTHING = { entry: null, version: null, failure: null }

/** What lstat says of a file at the key: made-up values, but for those the test sets. */
function lstatOf(key: string, set: Partial<FileEntry> = {}): FileEntry {
  const name = key.slice(key.lastIndexOf("/") + 1)
  return { name, kind: "file", size: 100, modifiedAt: WRITTEN, createdAt: WRITTEN - 3_600_000, inode: 10, device: 1, blocks: 8, ...set }
}

/** A file the walk found at the key, spelled on disk as the key is. */
function walked(key: string, set: Partial<FileEntry> = {}): WalkedFile {
  return { key, raw: key, entry: lstatOf(key, set) }
}

/** A walk that found these files, entered every folder, and walked a stream that is still there. */
function walkOf(files: WalkedFile[], rest: Partial<FolderWalk> = {}): FolderWalk {
  const root: FileEntry = { ...lstatOf("notes"), kind: "directory", inode: 2 }
  return { root, files, unseen: [], entries: files.length, duplicates: 0, scopeGone: false, ...rest }
}

/** What the manifest keeps of a file the walk found as `file`, once the stream has yielded its content. */
function kept(file: WalkedFile, at = YIELDED, hash = HASH): ManifestFile {
  const { size, modifiedAt, inode } = file.entry
  return [mintId(".", file.entry), size, modifiedAt, inode, hash, at, null, null]
}

/** What the manifest keeps of a file it hid at `at`, holding back its removal. */
function hiddenAt(file: WalkedFile, at: string): ManifestFile {
  const [id, size, modifiedAt, inode, hash] = kept(file)
  return [id, size, modifiedAt, inode, hash, at, null, at]
}

/** The manifest of a stream scanned whole once, which holds these files. */
function manifestOf(files: Record<string, ManifestFile>, rest: Partial<Manifest> = {}): Manifest {
  return { ...newManifest(2), scanned: true, lastVersionAt: YIELDED, files, ...rest }
}

/** The one read of a plan; the test fails where the plan holds another number of reads. */
function onlyRead({ reads }: ScanPlan): PlannedRead {
  const [read, ...more] = reads
  if (read === undefined || more.length > 0) throw new Error(`the plan holds ${reads.length} reads, not one`)
  return read
}

/** The one read of a scan of a stream whose manifest is `manifest`, in a folder that holds only `file`. */
const readOf = (manifest: Manifest, file: WalkedFile, scan = SCAN): PlannedRead => onlyRead(planScan(manifest, walkOf([file]), scan))

/** The keys of the files a step of a plan takes as gone, and what is yielded of each. */
const goneOf = (step: ScanPlan["removals"]): Array<[string, string | null]> => step.map(({ key, op }) => [key, op])

/** As many notes as asked, each of an inode and a size of its own, in the order of their keys. */
const notes = (count: number): WalkedFile[] =>
  Array.from({ length: count }, (_, at) => walked(`note-${String(at).padStart(3, "0")}.md`, { inode: 100 + at, size: 1_000 + at }))

/** The manifest's files once the stream has yielded each of these. */
const holding = (files: readonly WalkedFile[]): Record<string, ManifestFile> =>
  Object.fromEntries(files.map((file) => [file.key, kept(file)]))

describe("the manifest of a folder's stream", () => {
  test("holds each limit as the number it is", () => {
    expect({ HOLD_LEAST, HOLD_SHARE, HOLD_MS }).toEqual({ HOLD_LEAST: 20, HOLD_SHARE: 5, HOLD_MS: 86_400_000 })
  })

  test("mints 24 hex from the stream, a file's inode and its birth time, the same for the same and another for any of them changed", () => {
    const born = { inode: 4_711, createdAt: 1_775_984_400_250.5 }
    const id = mintId(".", born)

    expect(id).toBe(createHash("sha256").update(".:4711:1775984400250.5").digest("hex").slice(0, 24))
    // Nothing of a name goes into it: two names of one file mint one id.
    expect(mintId(".", lstatOf("plan.md", born))).toBe(id)
    expect(mintId(".", lstatOf("archive/Plan for 2026.md", born))).toBe(id)
    const others = [
      mintId("top", born),
      mintId("dir-4096", born),
      mintId(".", { ...born, inode: 4_712 }),
      mintId(".", { ...born, createdAt: 1_775_984_400_251.5 })
    ]
    expect(new Set([id, ...others]).size).toBe(5)
  })

  test("keeps the first 16 hex of the SHA-256 of a file's bytes as the hash of its content", () => {
    const bytes = new TextEncoder().encode("# Plan\nShip the folder reader.\n")
    const hash = contentHash(bytes)

    expect(hash).toBe(createHash("sha256").update(bytes).digest("hex").slice(0, 16))
    // It fits the manifest it is kept in.
    expect(readManifest(manifestOf({ "plan.md": kept(walked("plan.md"), YIELDED, hash) }))).not.toBeNull()
  })

  test("reads a cursor it did not write as none", () => {
    const file = walked("notes/plan.md")
    const manifest = manifestOf({ "notes/plan.md": kept(file) })
    const [id, size, modifiedAt, inode, hash, at, failure] = kept(file)
    const unreadable: Cursor[] = [
      "a cursor no connector wrote",
      { cursor: "of no connector" },
      { v: 2 },
      { ...manifest, v: 2 },
      { ...manifest, folder: "notes" },
      { ...manifest, files: { "notes/plan.md": [id, size, modifiedAt, inode, hash, at, failure] } },
      { ...manifest, files: { "notes/plan.md": [id.slice(1), size, modifiedAt, inode, hash, at, failure, null] } }
    ]

    for (const cursor of unreadable) expect(readManifest(cursor)).toBeNull()
    expect(readManifest(null)).toBeNull()
    // What it wrote, as the store hands it back.
    expect(readManifest(cursorSchema.parse(JSON.parse(JSON.stringify(manifest))))).toEqual(manifest)
  })
})

describe("the plan of a scan, and what a removal leaves", () => {
  test("plans a renamed file as moved by its inode, keeping its id", () => {
    const before = walked("notes/plan.md", { inode: 7 })
    const after = walked("archive/Plan for 2026.md", { inode: 7 })

    const plan = planScan(manifestOf({ "notes/plan.md": kept(before) }), walkOf([after]), SCAN)

    expect(plan).toEqual({
      removals: [],
      reads: [{ how: "moved", file: after, known: { key: "notes/plan.md", entry: kept(before) }, id: mintId(".", before.entry) }],
      claimable: []
    })
    // Of two files gone that hold one inode, as a disk that gives a freed inode again can leave them, the first by key moves.
    const older = walked("notes/old plan.md", { inode: 7, createdAt: WRITTEN - 7_200_000 })
    const both = planScan(manifestOf({ "notes/plan.md": kept(before), "notes/old plan.md": kept(older) }), walkOf([after]), SCAN)
    expect(both.reads.map(({ how, known }) => [how, known?.key])).toEqual([["moved", "notes/old plan.md"]])
    expect(goneOf(both.removals)).toEqual([["notes/plan.md", "tombstone"]])
  })

  test("keeps the id of a file saved through a temporary file, by its path", () => {
    const before = walked("plan.md", { inode: 7 })
    // The temporary file's own inode and birth time, and its time of writing.
    const saved = walked("plan.md", { inode: 9, createdAt: WRITTEN + 60_000, modifiedAt: WRITTEN + 60_000 })

    const plan = planScan(manifestOf({ "plan.md": kept(before) }), walkOf([saved]), SCAN)

    expect(plan).toEqual({
      removals: [],
      reads: [{ how: "read", file: saved, known: { key: "plan.md", entry: kept(before) }, id: mintId(".", before.entry) }],
      claimable: []
    })
    expect(mintId(".", saved.entry)).not.toBe(mintId(".", before.entry))
  })

  test("matches a file renamed and saved at once by its content's hash", () => {
    const before = walked("plan.md", { inode: 7, size: 120 })
    const saved = walked("plan-final.md", { inode: 9, size: 120, createdAt: WRITTEN + 60_000, modifiedAt: WRITTEN + 60_000 })
    const manifest = manifestOf({ "plan.md": kept(before) })

    const plan = planScan(manifest, walkOf([saved]), SCAN)
    const read = onlyRead(plan)

    expect(read).toEqual({ how: "new", file: saved, known: null, id: mintId(".", saved.entry) })
    expect(plan.claimable).toEqual([{ key: "plan.md", entry: kept(before), op: "tombstone" }])
    expect(claimOf(plan.claimable, OTHER_HASH, new Set())).toBeNull()
    expect(claimOf(plan.claimable, HASH, new Set(["plan.md"]))).toBeNull()
    const claim = claimOf(plan.claimable, HASH, new Set())
    if (claim === null) throw new Error("the file's content claims no file gone")
    // Read as the file it claimed: that file's id, under the new key, at the time of the save.
    expect(afterRead({ ...read, known: claim, id: claim.entry[0] }, { hash: HASH }, SCAN)).toEqual({
      entry: [mintId(".", before.entry), 120, WRITTEN + 60_000, 9, HASH, "2026-11-02T09:01:00.000Z", null, null],
      version: "2026-11-02T09:01:00.000Z",
      failure: null
    })
  })

  test("takes a file the manifest knows and the walk did not as missing, and none under a folder it could not enter", () => {
    const keys = ["deleted.md", "locked/kept.md", "locked/deep/kept.md", "lockedness/deleted.md", "seen.md"]
    const files = keys.map((key, at) => walked(key, { inode: 20 + at }))
    const manifest = manifestOf(Object.fromEntries(files.map((file) => [file.key, kept(file)])))

    const plan = planScan(manifest, walkOf(files.slice(4), { unseen: ["locked"] }), SCAN)

    expect(goneOf(plan.removals)).toEqual([
      ["deleted.md", "tombstone"],
      ["lockedness/deleted.md", "tombstone"]
    ])
    expect(plan.reads.map(({ how, file }) => [how, file.key])).toEqual([["unchanged", "seen.md"]])
    expect(plan.claimable).toEqual([])
  })

  test("takes every file of a stream whose folder is gone as missing", () => {
    const files = ["Projects/plan.md", "Projects/todo.txt", "Projects/2026/notes.md"].map((key, at) => walked(key, { inode: 20 + at }))
    const manifest = manifestOf(Object.fromEntries(files.map((file) => [file.key, kept(file)])))

    const plan = planScan(manifest, walkOf([], { scopeGone: true }), { ...SCAN, container: "dir-4096" })

    expect(goneOf(plan.removals)).toEqual([
      ["Projects/2026/notes.md", "tombstone"],
      ["Projects/plan.md", "tombstone"],
      ["Projects/todo.txt", "tombstone"]
    ])
  })

  test("takes no file of a folder's stream as missing while it cannot enter that folder, renamed or not", () => {
    const files = ["Projects/plan.md", "Projects/todo.txt"].map((key, at) => walked(key, { inode: 20 + at }))
    const manifest = manifestOf(Object.fromEntries(files.map((file) => [file.key, kept(file)])))
    const folders = { ...SCAN, container: "dir-4096" }

    expect(planScan(manifest, walkOf([], { unseen: ["Projects"] }), folders)).toEqual({ removals: [], reads: [], claimable: [] })
    expect(planScan(manifest, walkOf([], { unseen: ["Projects 2026"] }), folders)).toEqual({ removals: [], reads: [], claimable: [] })
    expect(planScan(manifest, walkOf([], { unseen: ["Projects"] }), SCAN).removals).toEqual([])
    // A folder inside the whole folder is known only by its key: renamed as it became one it cannot enter, its files look gone.
    expect(goneOf(planScan(manifest, walkOf([], { unseen: ["Projects 2026"] }), SCAN).removals)).toEqual([
      ["Projects/plan.md", "tombstone"],
      ["Projects/todo.txt", "tombstone"]
    ])
  })

  test("plans a removal no new file can claim before the reads, and one a new file of its size could claim after them", () => {
    const failed: ManifestFile = [mintId(".", { inode: 23, createdAt: 0 }), 20, WRITTEN, 23, null, null, "denied", null]
    const manifest = manifestOf({
      "a.md": kept(walked("a.md", { inode: 21, size: 10 })),
      "b.md": kept(walked("b.md", { inode: 22, size: 20 })),
      // A file that only ever failed yielded no content that another could match.
      "c.md": failed,
      "e.md": kept(walked("e.md", { inode: 25, size: 30 }))
    })
    // A file the manifest knows claims nothing, whatever its size.
    const edited = walked("e.md", { inode: 25, size: 10, modifiedAt: WRITTEN + 60_000 })

    const plan = planScan(manifest, walkOf([walked("d.md", { inode: 24, size: 20 }), edited]), SCAN)

    expect(goneOf(plan.removals)).toEqual([
      ["a.md", "tombstone"],
      ["c.md", "tombstone"]
    ])
    expect(plan.reads.map(({ how }) => how)).toEqual(["new", "read"])
    expect(goneOf(plan.claimable)).toEqual([["b.md", "tombstone"]])
  })

  test("holds 21 of 100 missing files, and removes 20 of 100 and 21 of 105", () => {
    /** The plan of a stream of `count` files whose first `gone` were deleted, with a new file of the size of the `claimed`th. */
    const planOf = (count: number, gone: number, claimed?: number): ScanPlan => {
      const files = notes(count)
      const added = claimed === undefined ? [] : [walked("added.md", { inode: 99, size: 1_000 + claimed })]
      return planScan(manifestOf(holding(files)), walkOf([...files.slice(gone), ...added]), SCAN)
    }
    const opsOf = ({ removals, claimable }: ScanPlan): Array<string | null> => [...removals, ...claimable].map(({ op }) => op)

    expect(opsOf(planOf(100, 21))).toEqual(Array(21).fill("absent"))
    expect(opsOf(planOf(100, 20))).toEqual(Array(20).fill("tombstone"))
    expect(opsOf(planOf(105, 21))).toEqual(Array(21).fill("tombstone"))
    // Twenty gone are no hold, also where they are more than a fifth of the stream's.
    expect(opsOf(planOf(99, 20))).toEqual(Array(20).fill("tombstone"))
    // Counted before anything is yielded, over the files removed first and those a new file may still claim.
    const split = planOf(100, 21, 0)
    expect(goneOf(split.claimable)).toEqual([["note-000.md", "absent"]])
    expect(opsOf(split)).toEqual(Array(21).fill("absent"))
  })

  test("hides a file at the window's end, its failure ended by the absence, and keeps no entry of a file removed", () => {
    const file = walked("plan.md", { inode: 7 })
    const id = mintId(".", file.entry)
    const failing: ManifestFile = [id, 100, WRITTEN, 7, HASH, YIELDED, "denied", null]

    expect(afterRemoval({ key: "plan.md", entry: failing, op: "absent" }, SCAN.window)).toEqual([id, 100, WRITTEN, 7, HASH, END, null, END])
    expect(afterRemoval({ key: "plan.md", entry: failing, op: "tombstone" }, SCAN.window)).toBeNull()
    expect(afterRemoval({ key: "plan.md", entry: failing, op: null }, SCAN.window)).toEqual(failing)
  })

  test("removes a held file 86,400,000 ms after its hold began, and not at 86,399,999", () => {
    const files = notes(100)
    const [first] = files
    if (first === undefined) throw new Error("the stream holds no file")
    const hidden = hiddenAt(first, HELD)
    const manifest = manifestOf({ ...holding(files), [first.key]: hidden }, { lastVersionAt: HELD, lastRemovalAt: HELD })
    const at = (end: string): Scan => ({ ...SCAN, window: { end } })

    expect(planScan(manifest, walkOf(files.slice(1)), at("2026-11-20T23:59:59.999Z")).removals).toEqual([
      { key: "note-000.md", entry: hidden, op: null }
    ])
    expect(planScan(manifest, walkOf(files.slice(1)), at("2026-11-21T00:00:00.000Z")).removals).toEqual([
      { key: "note-000.md", entry: hidden, op: "tombstone" }
    ])
    // Hidden already, it is not hidden again when more files go: the others are.
    const many = planScan(manifest, walkOf(files.slice(21)), at("2026-11-20T23:59:59.999Z"))
    expect(goneOf(many.removals).slice(0, 2)).toEqual([
      ["note-000.md", null],
      ["note-001.md", "absent"]
    ])
    expect(many.removals.filter(({ op }) => op === "absent")).toHaveLength(20)
  })

  test("skips a file that failed for good while it is unchanged, and plans one that failed for now", () => {
    const file = walked("report.pdf", { inode: 7 })
    const failedFor = (failure: ReadFailure): Manifest =>
      manifestOf({ "report.pdf": [mintId(".", file.entry), 100, WRITTEN, 7, null, null, failure, null] })

    for (const failure of ["too_large", "binary", "encrypted", "unreadable", "no_text", "timeout"] as const) {
      expect(readOf(failedFor(failure), file).how).toBe("unchanged")
    }
    for (const failure of ["not_downloaded", "denied", "read_error", "no_worker", "worker_exited"] as const) {
      expect(readOf(failedFor(failure), file).how).toBe("read")
    }
    // Once lstat says it changed, a file that failed for good is read again.
    for (const changed of [{ size: 101 }, { modifiedAt: WRITTEN + 1 }, { inode: 8 }]) {
      expect(readOf(failedFor("too_large"), walked("report.pdf", { inode: 7, ...changed })).how).toBe("read")
    }
  })

  test("mints another id for a new file whose own another file of the stream holds, and the same one each time", () => {
    // Two names of one file, of which the walk kept the first it met; that one was saved through a temporary file since.
    const born = { inode: 7, createdAt: WRITTEN - 3_600_000 }
    const first = walked("plan.md", born)
    const saved = walked("plan.md", { inode: 9, createdAt: WRITTEN })
    const other = walked("plans/plan.md", born)
    const manifest = manifestOf({ "plan.md": kept(first) })

    const plan = planScan(manifest, walkOf([saved, other]), SCAN)

    expect(plan.reads.map(({ how, id }) => [how, id])).toEqual([
      ["read", mintId(".", first.entry)],
      ["new", createHash("sha256").update(`.:7:${born.createdAt}:1`).digest("hex").slice(0, 24)]
    ])
    expect(planScan(manifest, walkOf([saved, other]), SCAN)).toEqual(plan)
  })
})

describe("what a read leaves, and when its version is dated", () => {
  test("dates an edit at its modified time, and one whose time went back at the last version plus 1 ms", () => {
    const before = walked("plan.md", { inode: 7 })
    const manifest = manifestOf({ "plan.md": kept(before) })
    const edited = walked("plan.md", { inode: 7, modifiedAt: Date.parse("2026-11-20T10:30:00.000Z") + 0.75 })
    const restored = walked("plan.md", { inode: 7, modifiedAt: Date.parse("2026-10-01T08:00:00.000Z") })

    expect(afterRead(readOf(manifest, edited), { hash: OTHER_HASH }, SCAN)).toEqual({
      entry: [mintId(".", before.entry), 100, edited.entry.modifiedAt, 7, OTHER_HASH, "2026-11-20T10:30:00.000Z", null, null],
      version: "2026-11-20T10:30:00.000Z",
      failure: null
    })
    expect(afterRead(readOf(manifest, restored), { hash: OTHER_HASH }, SCAN).version).toBe("2026-11-02T09:00:00.001Z")
  })

  test("dates a rename with the same content at the last version plus 1 ms", () => {
    const before = walked("plan.md", { inode: 7 })
    const read = readOf(manifestOf({ "plan.md": kept(before) }), walked("archive/plan.md", { inode: 7 }))

    expect(afterRead(read, { hash: HASH }, SCAN)).toEqual({
      entry: [mintId(".", before.entry), 100, WRITTEN, 7, HASH, "2026-11-02T09:00:00.001Z", null, null],
      version: "2026-11-02T09:00:00.001Z",
      failure: null
    })
  })

  test("dates a file first seen at its modified time, and after the stream's last removal plus 1 ms once there was one", () => {
    const read = readOf(manifestOf({}), walked("plan.md"))

    expect(afterRead(read, { hash: HASH }, SCAN).version).toBe("2026-11-02T09:00:00.000Z")
    expect(afterRead(read, { hash: HASH }, { ...SCAN, lastRemovalAt: "2026-10-01T00:00:00.000Z" }).version).toBe("2026-11-02T09:00:00.000Z")
    expect(afterRead(read, { hash: HASH }, { ...SCAN, lastRemovalAt: "2026-11-15T12:00:00.000Z" }).version).toBe("2026-11-15T12:00:00.001Z")
    // A file the manifest holds that never yielded a version is dated as one first seen: it may have been removed before.
    const failed: ManifestFile = [mintId(".", { inode: 10, createdAt: 0 }), 100, WRITTEN - 1, 10, null, null, "denied", null]
    const known = readOf(manifestOf({ "plan.md": failed }), walked("plan.md"))
    expect(afterRead(known, { hash: HASH }, { ...SCAN, lastRemovalAt: "2026-11-15T12:00:00.000Z" }).version).toBe(
      "2026-11-15T12:00:00.001Z"
    )
  })

  test("dates a time after the window's end at the window's end, and leaves a file whose floor would pass it", () => {
    const ahead = walked("plan.md", { modifiedAt: Date.parse(END) + 5_000 })
    expect(afterRead(readOf(manifestOf({}), ahead), { hash: HASH }, SCAN).version).toBe(END)

    // A version at the window's end leaves a later one, and the file's removal, to a later scan, which changes nothing meanwhile.
    const atEnd = manifestOf({ "plan.md": kept(walked("plan.md"), END) }, { lastVersionAt: END })
    expect(afterRead(readOf(atEnd, walked("plan.md", { modifiedAt: WRITTEN + 1 })), { hash: OTHER_HASH }, SCAN)).toEqual(NOTHING)
    expect(goneOf(planScan(atEnd, walkOf([]), SCAN).removals)).toEqual([["plan.md", null]])
    // So does a removal at the window's end for a file first seen after it.
    const first = readOf(manifestOf({}), walked("plan.md"))
    expect(afterRead(first, { hash: HASH }, { ...SCAN, lastRemovalAt: END })).toEqual(NOTHING)
    expect(afterRead(first, { hash: HASH }, { ...SCAN, lastRemovalAt: "2026-11-30T23:59:59.999Z" }).version).toBe(END)
  })

  test("dates no version before 1970, and none finer than a millisecond", () => {
    const window = { end: END }

    expect(occurredAtOf(-86_400_000, null, window)).toBe("1970-01-01T00:00:00.000Z")
    expect(occurredAtOf(Date.parse(YIELDED) + 0.999, null, window)).toBe(YIELDED)
    expect(occurredAtOf(Date.parse(YIELDED), YIELDED, window)).toBe("2026-11-02T09:00:00.001Z")
  })

  test("brings back a held file that is seen again, after its absence", () => {
    const file = walked("plan.md", { inode: 7 })
    const manifest = manifestOf({ "plan.md": hiddenAt(file, HELD) }, { lastVersionAt: HELD, lastRemovalAt: HELD })
    const back = {
      entry: [mintId(".", file.entry), 100, WRITTEN, 7, HASH, "2026-11-20T00:00:00.001Z", null, null],
      version: "2026-11-20T00:00:00.001Z",
      failure: null
    }

    // As it was where it was: read all the same, since only a version brings it back.
    const read = readOf(manifest, file)
    expect(read.how).toBe("read")
    expect(afterRead(read, { hash: HASH }, SCAN)).toEqual(back)
    const moved = readOf(manifest, walked("archive/plan.md", { inode: 7 }))
    expect(moved.how).toBe("moved")
    expect(afterRead(moved, { hash: HASH }, SCAN).version).toBe("2026-11-20T00:00:00.001Z")
  })

  test("keeps a held file hidden while its reads fail, and never yields it again under its absence's name", () => {
    const file = walked("plan.md", { inode: 7 })
    const manifest = manifestOf({ "plan.md": hiddenAt(file, HELD) }, { lastVersionAt: HELD, lastRemovalAt: HELD })
    const id = mintId(".", file.entry)
    const failing: ManifestFile = [id, 100, WRITTEN, 7, HASH, HELD, "too_large", HELD]

    expect(afterRead(readOf(manifest, file), { failure: "too_large" }, SCAN)).toEqual({
      entry: failing,
      version: null,
      failure: "too_large"
    })
    // Failing for good and unchanged, it is read no more; changed, it comes back after its absence, though it reads as it was.
    const failed = manifestOf({ "plan.md": failing }, { lastVersionAt: HELD, lastRemovalAt: HELD })
    expect(readOf(failed, file).how).toBe("unchanged")
    const changed = walked("plan.md", { inode: 7, modifiedAt: WRITTEN + 1 })
    expect(afterRead(readOf(failed, changed), { hash: HASH }, SCAN)).toEqual({
      entry: [id, 100, WRITTEN + 1, 7, HASH, "2026-11-20T00:00:00.001Z", null, null],
      version: "2026-11-20T00:00:00.001Z",
      failure: null
    })
  })

  test("takes a read with the hash it last yielded as a touch, or as the end of its failure, and writes no hash for a failed read", () => {
    const file = walked("plan.md", { inode: 7 })
    const id = mintId(".", file.entry)
    const touched = walked("plan.md", { inode: 7, modifiedAt: WRITTEN + 60_000 })
    const denied: ManifestFile = [id, 100, WRITTEN, 7, HASH, YIELDED, "denied", null]

    expect(afterRead(readOf(manifestOf({ "plan.md": kept(file) }), touched), { hash: HASH }, SCAN)).toEqual({
      entry: [id, 100, WRITTEN + 60_000, 7, HASH, YIELDED, null, null],
      version: null,
      failure: null
    })
    // Its last version once more: the log holds it, so the event stores nothing and ends the failure.
    expect(afterRead(readOf(manifestOf({ "plan.md": denied }), file), { hash: HASH }, SCAN)).toEqual({
      entry: [id, 100, WRITTEN, 7, HASH, YIELDED, null, null],
      version: YIELDED,
      failure: null
    })
    // Under another key it is renamed, and its new name is a new version.
    expect(afterRead(readOf(manifestOf({ "plan.md": denied }), walked("plan 2.md", { inode: 7 })), { hash: HASH }, SCAN).version).toBe(
      "2026-11-02T09:00:00.001Z"
    )
    const grown = walked("plan.md", { inode: 7, size: 2_097_153, modifiedAt: WRITTEN + 60_000 })
    expect(afterRead(readOf(manifestOf({ "plan.md": kept(file) }), grown), { failure: "too_large" }, SCAN)).toEqual({
      entry: [id, 2_097_153, WRITTEN + 60_000, 7, HASH, YIELDED, "too_large", null],
      version: null,
      failure: "too_large"
    })
    const added = walked("added.md", { inode: 8 })
    expect(afterRead(readOf(manifestOf({}), added), { failure: "binary" }, SCAN)).toEqual({
      entry: [mintId(".", added.entry), 100, WRITTEN, 8, null, null, "binary", null],
      version: null,
      failure: "binary"
    })
  })

  test("reports a failure when it begins and when its reason changes, and not when a file fails again for the same reason", () => {
    const file = walked("plan.md", { inode: 7 })
    const id = mintId(".", file.entry)
    const failing = (failure: ReadFailure | null): Manifest =>
      manifestOf({ "plan.md": [id, 100, WRITTEN, 7, HASH, YIELDED, failure, null] })
    const touched = walked("plan.md", { inode: 7, modifiedAt: WRITTEN + 60_000 })

    expect(afterRead(readOf(failing(null), touched), { failure: "denied" }, SCAN).failure).toBe("denied")
    expect(afterRead(readOf(failing("not_downloaded"), file), { failure: "denied" }, SCAN)).toEqual({
      entry: [id, 100, WRITTEN, 7, HASH, YIELDED, "denied", null],
      version: null,
      failure: "denied"
    })
    // The same failure of the same file adds nothing: no failure, and no entry to write.
    expect(afterRead(readOf(failing("not_downloaded"), file), { failure: "not_downloaded" }, SCAN)).toEqual(NOTHING)
    // A file that changed and fails for the same reason has its new times written, and nothing reported.
    expect(afterRead(readOf(failing("too_large"), touched), { failure: "too_large" }, SCAN)).toEqual({
      entry: [id, 100, WRITTEN + 60_000, 7, HASH, YIELDED, "too_large", null],
      version: null,
      failure: null
    })
  })
})
