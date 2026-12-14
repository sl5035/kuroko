import fs from "node:fs"
import path from "node:path"
import { pathToFileURL } from "node:url"
import { describe, expect, onTestFinished, test } from "vitest"
import {
  PAYLOAD_SCHEMAS,
  sourceEventSchema,
  type Batch,
  type Connector,
  type Cursor,
  type ItemFailure,
  type PayloadOf,
  type SourceEvent
} from "../../../src/connectors/contract"
import { ForbiddenError, StreamGoneError, UnavailableError } from "../../../src/connectors/errors"
import {
  BATCH_CHARACTERS,
  BATCH_FILES,
  BATCH_READ_MS,
  createLocalFolderConnector,
  LARGE_BATCH_FILES,
  LARGE_MANIFEST_ENTRIES,
  localfsOptionsSchema,
  TEXT_CAP_BYTES,
  type LocalFolderOptions
} from "../../../src/connectors/localfs/index"
import { contentHash, HOLD_MS, mintId, readManifest, type Manifest } from "../../../src/connectors/localfs/manifest"
import { PDF_CAP_BYTES, PDF_HEAP_MB, PDF_MEMORY_BYTES, PDF_TIME_MS } from "../../../src/connectors/localfs/pdf"
import { PDF_TEXT_CAP, textWithinCap } from "../../../src/connectors/localfs/pdfText"
import { createTestPlatform, FakeClock, InlineWorkers, type MadeUpEntry, MadeUpFiles, type TestPlatform } from "../../../src/testing/index"
import { ownTempHome } from "../../platform/support"

/** Where a scan's window ends unless a test says otherwise, and where the two scans after it end, a minute apart. */
const END = "2026-12-01T00:00:00.000Z"
const LATER = "2026-12-01T00:01:00.000Z"
const LATEST = "2026-12-01T00:02:00.000Z"
/** When a test's files were last written unless it says otherwise, and when one is written again: made-up days before END. */
const WRITTEN = "2026-11-02T09:00:00.000Z"
const EDITED = "2026-11-20T09:00:00.000Z"
/** Where a made-up folder would be: nothing is read there, and only the addresses of its files are made of it. */
const MADE_UP_FOLDER = "/made-up/notes"
const NEVER = new AbortController().signal
// A process run as root may read any file, and CI runs the tests as another user.
const AS_ROOT = process.getuid?.() === 0

interface Built {
  platform: TestPlatform
  connector: Connector
}

/** The time `ms` milliseconds after `time`, in the form every time has. */
function plus(time: string, ms: number): string {
  return new Date(Date.parse(time) + ms).toISOString()
}

/** A folder of the test's own that holds each file with its content, each last written at WRITTEN. */
function folderOf(contents: Record<string, string | Uint8Array>): string {
  const folder = path.join(ownTempHome().home, "notes")
  fs.mkdirSync(folder)
  for (const [name, content] of Object.entries(contents)) write(folder, name, content)
  return folder
}

/** Writes a file of the folder, and the folders on the way to it, as last written at `at`. */
function write(folder: string, name: string, content: string | Uint8Array, at = WRITTEN): void {
  const file = path.join(folder, name)
  fs.mkdirSync(path.dirname(file), { recursive: true })
  fs.writeFileSync(file, content)
  touch(file, at)
}

/** Sets a file's modified time, as a save that changes nothing sets it. */
function touch(file: string, at: string): void {
  fs.utimesSync(file, new Date(at), new Date(at))
}

/** Makes a file of `size` bytes with no block on disk, as iCloud Drive leaves a file whose content it took off this Mac. */
function sparse(folder: string, name: string, size = 10_240): void {
  const file = path.join(folder, name)
  fs.writeFileSync(file, "")
  fs.truncateSync(file, size)
  touch(file, WRITTEN)
}

/**
 * A PDF of one page in Helvetica that shows each line under the one before, with the cross-reference table a writer would count
 * out, and a comment of `padding` bytes after its header that makes it larger and that no reader parses.
 */
function pdfOf(lines: readonly string[], padding = 0): Buffer {
  const content = `BT /F1 12 Tf 14 TL 72 712 Td\n${lines.map((line) => `(${line}) Tj T*\n`).join("")}ET`
  const objects = [
    "<< /Type /Catalog /Pages 2 0 R >>",
    "<< /Type /Pages /Kids [4 0 R] /Count 1 >>",
    "<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>",
    "<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Resources << /Font << /F1 3 0 R >> >> /Contents 5 0 R >>",
    `<< /Length ${content.length} >>\nstream\n${content}\nendstream`
  ].map((body, at) => `${at + 1} 0 obj\n${body}\nendobj\n`)
  const head = padding === 0 ? "%PDF-1.4\n" : `%PDF-1.4\n%${"x".repeat(padding)}\n`
  const offsets = objects.map((_, at) => head.length + objects.slice(0, at).join("").length)
  const table = offsets.map((offset) => `${String(offset).padStart(10, "0")} 00000 n \n`).join("")
  const size = objects.length + 1
  const trailer = `trailer\n<< /Size ${size} /Root 1 0 R >>\nstartxref\n${head.length + objects.join("").length}\n%%EOF\n`
  return Buffer.from(`${head}${objects.join("")}xref\n0 ${size}\n0000000000 65535 f \n${table}${trailer}`)
}

/** The lines of a PDF's page, the second going on with the key the first broke at its end, and the text they read as. */
const PLAN_LINES = ["The rollout of the weekly plan waits on QRT-", "5010 until the review."]
const PLAN_TEXT = "The rollout of the weekly plan waits on QRT-5010 until the review."

/** The connector of the whole folder at `folder` on a platform of doubles, reading the folder's real files unless told otherwise. */
function connectorOf(folder: string, rest: Partial<LocalFolderOptions> = {}): Built {
  const platform = createTestPlatform()
  const { workers, clock, logger } = platform
  const files = rest.files ?? platform.files(folder)
  return { platform, connector: createLocalFolderConnector({ folder, files, workers, clock, logger, containers: ["."], ...rest }) }
}

/** The connector of a made-up folder of these files. */
function madeUp(entries: MadeUpEntry[], rest: Partial<LocalFolderOptions> = {}): Built {
  return connectorOf(MADE_UP_FOLDER, { files: new MadeUpFiles(entries), ...rest })
}

/** As many made-up notes as asked, each with a text, an inode and a birth time of its own, and last written at WRITTEN. */
function notes(count: number): MadeUpEntry[] {
  return Array.from({ length: count }, (_, at) => {
    const number = String(at).padStart(5, "0")
    return {
      path: `note-${number}.md`,
      bytes: Buffer.from(`note ${number}`),
      modifiedAt: Date.parse(WRITTEN),
      createdAt: Date.parse("2026-10-01T09:00:00.000Z") + at,
      inode: 1_000 + at
    }
  })
}

/** The batches of one scan of the whole folder from `cursor`: all of them, or the first few, as a run that stops after them stores them. */
async function scanned(connector: Connector, cursor: Cursor | null = null, end = END, stopAfter = Infinity): Promise<Batch[]> {
  const batches: Batch[] = []
  for await (const batch of connector.sync(".", cursor, { end }, NEVER)) {
    batches.push(batch)
    if (batches.length === stopAfter) break
  }
  return batches
}

/** The batches of one whole scan of one stream of a folder read in parts, from `cursor`. */
async function scannedPart(connector: Connector, stream: string, cursor: Cursor | null = null, end = END): Promise<Batch[]> {
  const batches: Batch[] = []
  for await (const batch of connector.sync(stream, cursor, { end }, NEVER)) batches.push(batch)
  return batches
}

/** What a read yielded before it ended, and what it threw: null where it ended by itself. */
async function endOf(read: AsyncIterable<Batch>): Promise<{ batches: Batch[]; thrown: unknown }> {
  const batches: Batch[] = []
  try {
    for await (const batch of read) batches.push(batch)
  } catch (err) {
    return { batches, thrown: err }
  }
  return { batches, thrown: null }
}

/** The cursor a stream holds once these batches are stored: the last one's, or the one it held where they are none. */
function cursorAfter(batches: Batch[], held: Cursor | null = null): Cursor | null {
  return batches.at(-1)?.cursor ?? held
}

/** The manifest the last of these batches holds. */
function manifestOf(batches: Batch[]): Manifest {
  const manifest = readManifest(cursorAfter(batches))
  if (manifest === null) throw new Error("no batch holds a manifest")
  return manifest
}

const eventsOf = (batches: Batch[]): SourceEvent[] => batches.flatMap(({ events }) => events)
const failuresOf = (batches: Batch[]): ItemFailure[] => batches.flatMap(({ failures }) => failures)
/** The events and failures of each batch, without its cursor. */
const contentsOf = (batches: Batch[]): Array<Omit<Batch, "cursor">> => batches.map(({ events, failures }) => ({ events, failures }))

/** What each event does to its object, in brief. */
function briefly(events: SourceEvent[]): Array<{ op: string; objectId: string; sourceVersion: string }> {
  return events.map(({ op, objectId, sourceVersion }) => ({ op, objectId, sourceVersion }))
}

/** The document an event carries; throws for an event that carries none. */
function documentOf(event: SourceEvent | undefined): PayloadOf<"document"> {
  if (event?.op !== "upsert" || event.kind !== "document") throw new Error("the event carries no document")
  return PAYLOAD_SCHEMAS.document.parse(event.payload)
}

/** The failure a file of the folder's stream is reported with. */
function failureOf(objectId: string, reason: string): ItemFailure {
  return { source: "localfs", kind: "document", objectId, reason }
}

/** The id a stream mints for a file on disk, from what lstat says of it: the whole folder's stream unless another is named. */
function idOf(file: string, stream = "."): string {
  const { ino, birthtimeMs } = fs.lstatSync(file)
  return mintId(stream, { inode: ino, createdAt: birthtimeMs })
}

/** The id a stream mints for a made-up file: the whole folder's stream unless another is named. */
function madeUpIdOf(entry: MadeUpEntry | undefined, stream = "."): string {
  if (entry?.inode === undefined || entry.createdAt === undefined) throw new Error("the made-up file has no inode or birth time of its own")
  return mintId(stream, { inode: entry.inode, createdAt: entry.createdAt })
}

/** The stream of the folder directly inside `folder` by that name, as a check of a folder too large to read whole offers it. */
function partOf(folder: string, name: string): string {
  return `dir-${fs.lstatSync(path.join(folder, name)).ino}`
}

describe("the connector of a folder on this Mac", () => {
  test("says what it is: its source, that it reads its folder whole, and how often it is polled", () => {
    const { connector } = connectorOf(folderOf({}))

    expect(connector.source).toBe("localfs")
    expect(connector.capabilities).toStrictEqual({ incremental: true, fidelity: "mirror", push: false, listed: [], pollSeconds: 600 })
    // Nothing reads a folder by id, so no sweep and no re-read serves it, and nothing is pushed to it.
    expect([typeof connector.fetch, typeof connector.listIds, typeof connector.subscribe]).toEqual(["undefined", "undefined", "undefined"])
  })

  test("takes an absolute path and a batch size as its options, and nothing else", () => {
    const taken = [{ path: "/made-up/notes" }, { path: "/Volumes/Made Up/notes", batchSize: 3 }]
    const refused = [
      {},
      { path: "notes" },
      { path: "./notes" },
      { path: "" },
      { path: "/made-up/notes", batchSize: 0 },
      { path: "/made-up/notes", batchSize: 2.5 },
      { path: "/made-up/notes", since: null }
    ]

    expect(taken.map((options) => localfsOptionsSchema.safeParse(options).success)).toEqual(taken.map(() => true))
    expect(refused.map((options) => localfsOptionsSchema.safeParse(options).success)).toEqual(refused.map(() => false))
  })

  test("offers the folder as one container, and names nobody", async () => {
    const { connector, platform } = connectorOf(folderOf({ "plan.md": "# Plan\n" }))

    expect(await connector.check(NEVER)).toEqual({
      problem: null,
      identity: null,
      missing: [],
      containers: [{ id: ".", name: "notes", visibility: "private" }],
      expiresAt: null
    })
    expect(await connector.streams()).toEqual(["."])
    // A check reads no file and stores nothing: it says what can be read.
    expect(platform.logger.records).toEqual([])
  })

  test.skipIf(AS_ROOT)("answers forbidden with Files & Folders for a folder it may not read", async () => {
    const folder = folderOf({ "plan.md": "# Plan\n" })
    onTestFinished(() => fs.chmodSync(folder, 0o700))
    fs.chmodSync(folder, 0o000)

    expect(await connectorOf(folder).connector.check(NEVER)).toEqual({
      problem: "forbidden",
      identity: null,
      missing: ["Files & Folders"],
      containers: [],
      expiresAt: null
    })
  })

  test("rejects a check and a first scan of a folder that is not there, and of a file in its place", async () => {
    const { home } = ownTempHome()
    fs.writeFileSync(path.join(home, "notes.md"), "# Notes\n")
    const gone = connectorOf(path.join(home, "notes")).connector
    const file = connectorOf(path.join(home, "notes.md")).connector

    await expect(gone.check(NEVER)).rejects.toBeInstanceOf(UnavailableError)
    await expect(file.check(NEVER)).rejects.toBeInstanceOf(StreamGoneError)
    expect(await endOf(gone.sync(".", null, { end: END }, NEVER))).toEqual({ batches: [], thrown: expect.any(UnavailableError) })
    expect(await endOf(file.sync(".", null, { end: END }, NEVER))).toEqual({ batches: [], thrown: expect.any(StreamGoneError) })
  })

  test("reads no stream of a name it never offers", async () => {
    const { connector } = connectorOf(folderOf({ "plan.md": "# Plan\n" }))
    // A folder's own files are "top", and a folder inside it "dir-" and its inode as a number is written: nothing else.
    const names = [
      "notes",
      "plan.md",
      "..",
      "/",
      "Top",
      "top/",
      "dir-",
      "dir-notes",
      "dir-012",
      "dir--1",
      "dir-1.5",
      "dir-99999999999999999999"
    ]

    for (const stream of names) {
      expect(await endOf(connector.sync(stream, null, { end: END }, NEVER))).toEqual({ batches: [], thrown: expect.any(StreamGoneError) })
    }
  })
})

describe("a scan of a folder's text and Markdown files", () => {
  test("maps a Markdown file to the event the contract takes", async () => {
    const text = "# Weekly plan\n\nShip QRT-5010 before the review.\n"
    const folder = folderOf({ "2026/Weekly plan.md": text })
    const file = path.join(folder, "2026/Weekly plan.md")
    const { size, mtimeMs, ino } = fs.lstatSync(file)

    const batches = await scanned(connectorOf(folder).connector)

    const event: SourceEvent = {
      source: "localfs",
      kind: "document",
      objectId: idOf(file),
      sourceVersion: WRITTEN,
      op: "upsert",
      via: "backfill",
      occurredAt: WRITTEN,
      actorRef: null,
      visibility: "private",
      payload: {
        // The path as the disk spells it: the folder's names are in the address and in no other field.
        url: `${pathToFileURL(folder).href}/2026/Weekly%20plan.md`,
        createdAt: WRITTEN,
        authorName: null,
        title: "Weekly plan",
        text,
        containerId: null
      }
    }
    const manifest: Manifest = {
      v: 1,
      root: fs.lstatSync(folder).ino,
      scanned: true,
      lastVersionAt: WRITTEN,
      lastRemovalAt: null,
      files: { "2026/Weekly plan.md": [idOf(file), size, mtimeMs, ino, contentHash(fs.readFileSync(file)), WRITTEN, null, null] }
    }
    expect(batches).toEqual([{ events: [event], failures: [], cursor: manifest }])
    expect(sourceEventSchema.parse(batches[0]?.events[0])).toEqual(event)
  })

  test("reads a UTF-16 file into a document", async () => {
    const text = "# Notes\nna\u00efve caf\u00e9\n"
    const folder = folderOf({ "Minutes.txt": Buffer.concat([Buffer.of(0xff, 0xfe), Buffer.from(text, "utf16le")]) })

    const events = eventsOf(await scanned(connectorOf(folder).connector))

    expect(events.map(documentOf)).toMatchObject([{ title: "Minutes", text }])
  })

  test("dates a document's making at the earlier of its birth and its last write, at its last write where the disk keeps none, and never after its version", async () => {
    const written = Date.parse(WRITTEN)
    const copied: MadeUpEntry = { path: "f.md", bytes: Buffer.from("f"), modifiedAt: written, createdAt: written - 3_600_000 }
    const files: MadeUpEntry[] = [
      { path: "a.md", bytes: Buffer.from("a"), modifiedAt: written, createdAt: Date.parse("2026-10-01T09:00:00.000Z") },
      { path: "b.md", bytes: Buffer.from("b"), modifiedAt: written, createdAt: 0 },
      { path: "c.md", bytes: Buffer.from("c"), modifiedAt: written, createdAt: written + 1_000 },
      { path: "d.md", bytes: Buffer.from("d"), modifiedAt: written, createdAt: -1_000 },
      // Made and written by a clock ahead of this Mac's: the version is dated at the window's end, and so is the making.
      { path: "e.md", bytes: Buffer.from("e"), modifiedAt: Date.parse(LATER), createdAt: Date.parse(LATER) },
      copied
    ]
    const first = await scanned(madeUp(files).connector)
    // Copied over with the time of the copy's source kept: written before it was made, and dated a millisecond after its last version.
    const copiedOver = { ...copied, bytes: Buffer.from("f, copied over"), modifiedAt: written - 7_200_000 }

    const second = await scanned(madeUp([...files.slice(0, 5), copiedOver]).connector, cursorAfter(first), LATER)

    const datesOf = (batches: Batch[]): string[][] => eventsOf(batches).map((event) => [event.occurredAt, documentOf(event).createdAt])
    expect(datesOf(first)).toEqual([
      [WRITTEN, "2026-10-01T09:00:00.000Z"],
      [WRITTEN, WRITTEN],
      [WRITTEN, WRITTEN],
      [WRITTEN, "1970-01-01T00:00:00.000Z"],
      [END, END],
      [WRITTEN, plus(WRITTEN, -3_600_000)]
    ])
    expect(datesOf(second)).toEqual([[plus(WRITTEN, 1), plus(WRITTEN, -7_200_000)]])
  })

  test("keeps a file's id when it is renamed and moved to another folder, and its next version carries the new title and address", async () => {
    const folder = folderOf({ "plan.md": "# Plan\n" })
    const id = idOf(path.join(folder, "plan.md"))
    const { connector, platform } = connectorOf(folder)
    const first = await scanned(connector)
    fs.mkdirSync(path.join(folder, "archive/2026"), { recursive: true })
    fs.renameSync(path.join(folder, "plan.md"), path.join(folder, "archive/2026/Plan for Q4.md"))

    const second = await scanned(connector, cursorAfter(first), LATER)

    expect(briefly(eventsOf(first))).toEqual([{ op: "upsert", objectId: id, sourceVersion: WRITTEN }])
    // The same content under another name is a version of its own, a millisecond after the last, and no tombstone is left.
    expect(briefly(eventsOf(second))).toEqual([{ op: "upsert", objectId: id, sourceVersion: plus(WRITTEN, 1) }])
    expect(documentOf(eventsOf(second)[0])).toMatchObject({
      title: "Plan for Q4",
      url: `${pathToFileURL(folder).href}/archive/2026/Plan%20for%20Q4.md`,
      text: "# Plan\n"
    })
    expect(Object.keys(manifestOf(second).files)).toEqual(["archive/2026/Plan for Q4.md"])
    expect(platform.logger.records.map(({ fields }) => [fields.moved, fields.removed])).toEqual([
      [0, 0],
      [1, 0]
    ])
  })

  test("titles a file in the spelling of its key, and addresses it as the disk spells it", async () => {
    const folder = folderOf({ "Cafe\u0301 notes.md": "Notes\n" })

    const batches = await scanned(connectorOf(folder).connector)

    expect(documentOf(eventsOf(batches)[0])).toMatchObject({
      title: "Caf\u00e9 notes",
      url: `${pathToFileURL(folder).href}/Cafe%CC%81%20notes.md`
    })
    expect(Object.keys(manifestOf(batches).files)).toEqual(["Caf\u00e9 notes.md"])
  })

  test("keeps the id of a file saved through a temporary file renamed over it", async () => {
    const folder = folderOf({ "plan.md": "# Plan\n" })
    const plan = path.join(folder, "plan.md")
    const id = idOf(plan)
    const { connector } = connectorOf(folder)
    const first = await scanned(connector)
    // An editor writes the new content beside the file and renames it over the file: another inode at the same path.
    write(folder, "plan.md.saving", "# Plan, as saved\n", EDITED)
    fs.renameSync(path.join(folder, "plan.md.saving"), plan)

    const second = await scanned(connector, cursorAfter(first), LATER)

    expect(idOf(plan)).not.toBe(id)
    expect(briefly(eventsOf(second))).toEqual([{ op: "upsert", objectId: id, sourceVersion: EDITED }])
    expect(documentOf(eventsOf(second)[0]).text).toBe("# Plan, as saved\n")
  })

  test("yields nothing for a file that was only touched, and records its new time", async () => {
    const folder = folderOf({ "plan.md": "# Plan\n" })
    const { connector } = connectorOf(folder)
    const first = await scanned(connector)
    const kept = manifestOf(first).files["plan.md"]
    touch(path.join(folder, "plan.md"), EDITED)

    const touched = await scanned(connector, cursorAfter(first), LATER)

    // What the batch stores is the file's new time, so that the next scan does not read it again; its version stays the last.
    expect(contentsOf(touched)).toEqual([{ events: [], failures: [] }])
    expect(manifestOf(touched)).toMatchObject({ lastVersionAt: WRITTEN, files: { "plan.md": kept?.with(2, Date.parse(EDITED)) } })
    expect(await scanned(connector, cursorAfter(touched), LATEST)).toEqual([])
  })

  test("yields no batch for a scan that finds nothing changed, nor for one that meets only files that fail again as they failed before", async () => {
    const { connector, platform } = connectorOf(folderOf({ "plan.md": "# Plan\n", "notes/minutes.md": "Minutes\n" }))
    const evicted = folderOf({})
    sparse(evicted, "plan.md")
    sparse(evicted, "minutes.txt")
    const onEvicted = connectorOf(evicted).connector

    const first = await scanned(connector)
    const failing = await scanned(onEvicted)

    expect(await scanned(connector, cursorAfter(first), LATER)).toEqual([])
    expect(failuresOf(failing).map(({ reason }) => reason)).toEqual(["not_downloaded", "not_downloaded"])
    // Each is looked at again and fails as it failed: the stream was told so, and nothing of what the cursor holds changed.
    expect(await scanned(onEvicted, cursorAfter(failing), LATER)).toEqual([])
    expect(platform.logger.records.map(({ fields }) => [fields.read, fields.unchanged])).toEqual([
      [2, 0],
      [0, 2]
    ])
  })

  test("removes a file that is gone with a tombstone at the window's end, in the scan's first batch, ahead of 300 files to read", async () => {
    const folder = folderOf({ "old.md": "An old note, of a length no new note has.\n" })
    const id = idOf(path.join(folder, "old.md"))
    const { connector } = connectorOf(folder)
    const first = await scanned(connector)
    // The new files are made first: a disk that hands out a freed inode again would have one of them read as the old note moved.
    for (let at = 0; at < 300; at++) write(folder, `new/note-${String(at).padStart(3, "0")}.md`, `note ${at}`)
    fs.unlinkSync(path.join(folder, "old.md"))

    const second = await scanned(connector, cursorAfter(first), LATER)

    expect(second.map(({ events }) => events.length)).toEqual([50, 50, 50, 50, 50, 50, 1])
    expect(second[0]?.events[0]).toEqual({
      source: "localfs",
      kind: "document",
      objectId: id,
      sourceVersion: LATER,
      op: "tombstone",
      via: "poll",
      occurredAt: LATER,
      actorRef: null,
      visibility: "private",
      payload: null
    })
    // The batch that holds the tombstone moves the cursor's last removal, and each cursor stays as it was yielded.
    expect(readManifest(second[0]?.cursor ?? null)).toMatchObject({ lastVersionAt: LATER, lastRemovalAt: LATER })
    expect(second.map(({ cursor }) => Object.keys(readManifest(cursor)?.files ?? {}).length)).toEqual([49, 99, 149, 199, 249, 299, 300])
  })

  test("keeps the id of a file renamed and saved at once, whose removal waited for the reads", async () => {
    const folder = folderOf({ "draft.md": "# Draft of the plan\n", "list.md": "1, 2, 3\n" })
    const draft = idOf(path.join(folder, "draft.md"))
    const list = idOf(path.join(folder, "list.md"))
    const { connector } = connectorOf(folder)
    const first = await scanned(connector)
    // The draft saved under a new name, which is a new file with the content of one gone; a new file of the list's size says otherwise.
    write(folder, "final.md", "# Draft of the plan\n", EDITED)
    write(folder, "a-list.md", "3, 2, 1\n", EDITED)
    fs.unlinkSync(path.join(folder, "draft.md"))
    fs.unlinkSync(path.join(folder, "list.md"))

    const second = await scanned(connector, cursorAfter(first), LATER)

    // A file gone that a new file of its size might be waits for the reads: the draft was found again, and the list was not.
    expect(briefly(eventsOf(second))).toEqual([
      { op: "upsert", objectId: idOf(path.join(folder, "a-list.md")), sourceVersion: EDITED },
      { op: "upsert", objectId: draft, sourceVersion: EDITED },
      { op: "tombstone", objectId: list, sourceVersion: LATER }
    ])
    expect(documentOf(eventsOf(second)[1]).title).toBe("final")
  })

  test("brings back a file put back where it was, as a newer version of its id, also when the run that removed it ended after that batch", async () => {
    const folder = folderOf({ "plan.md": "# Plan\n" })
    const plan = path.join(folder, "plan.md")
    const outside = path.join(path.dirname(folder), "plan.md")
    const id = idOf(plan)
    // A batch holds one event, so the scan that removes the plan has another batch after it.
    const { connector, platform } = connectorOf(folder, { batchSize: 1 })
    const first = await scanned(connector)
    fs.renameSync(plan, outside)
    write(folder, "agenda.md", "# Agenda\n")

    // The run stops after the batch of the tombstone, and the next begins the scan again from that batch's cursor.
    const removing = await scanned(connector, cursorAfter(first), LATER, 1)
    fs.renameSync(outside, plan)
    const back = await scanned(connector, cursorAfter(removing), LATEST)

    expect(briefly(eventsOf(removing))).toEqual([{ op: "tombstone", objectId: id, sourceVersion: LATER }])
    // It came back with its inode and birth time, and so with its id: dated after the tombstone, which the log keeps.
    expect(briefly(eventsOf(back))).toEqual([
      { op: "upsert", objectId: idOf(path.join(folder, "agenda.md")), sourceVersion: plus(LATER, 1) },
      { op: "upsert", objectId: id, sourceVersion: plus(LATER, 1) }
    ])
    // A scan cut short is not recorded as one that went through the folder.
    expect(platform.logger.records.map(({ fields }) => fields.removed)).toEqual([0, 0])
  })

  test("reads one name of a file with two links, and moves its id to the other name when that name is deleted", async () => {
    const folder = folderOf({ "plan.md": "# Plan\n" })
    fs.linkSync(path.join(folder, "plan.md"), path.join(folder, "same-plan.md"))
    const id = idOf(path.join(folder, "plan.md"))
    const { connector, platform } = connectorOf(folder)
    const first = await scanned(connector)
    fs.unlinkSync(path.join(folder, "plan.md"))

    const second = await scanned(connector, cursorAfter(first), LATER)

    expect(briefly(eventsOf(first))).toEqual([{ op: "upsert", objectId: id, sourceVersion: WRITTEN }])
    // No tombstone: the text the other name holds stays, under the id it had and with the name it has now.
    expect(briefly(eventsOf(second))).toEqual([{ op: "upsert", objectId: id, sourceVersion: plus(WRITTEN, 1) }])
    expect(documentOf(eventsOf(second)[0]).title).toBe("same-plan")
    expect(platform.logger.records.map(({ fields }) => [fields.duplicates, fields.moved])).toEqual([
      [1, 0],
      [0, 1]
    ])
  })

  test("takes 2,097,152 bytes of text and calls 2,097,153 too_large", async () => {
    const folder = folderOf({ "at the cap.txt": "x".repeat(2_097_152), "past the cap.txt": "x".repeat(2_097_153) })

    const batches = await scanned(connectorOf(folder).connector)

    expect(TEXT_CAP_BYTES).toBe(2_097_152)
    expect(eventsOf(batches).map((event) => documentOf(event).text.length)).toEqual([2_097_152])
    expect(failuresOf(batches)).toEqual([failureOf(idOf(path.join(folder, "past the cap.txt")), "too_large")])
  })

  test("calls a file that grew past the cap after the walk looked at it too_large, and decodes nothing of it", async () => {
    // lstat said the file was within the cap; a read of one byte more than the cap found that byte.
    const grown: MadeUpEntry = { path: "log.txt", size: 2_097_152, bytes: Buffer.alloc(2_097_153, "x"), createdAt: 0, inode: 7 }

    const batches = await scanned(madeUp([grown]).connector)

    expect(contentsOf(batches)).toEqual([{ events: [], failures: [failureOf(madeUpIdOf(grown), "too_large")] }])
  })

  test("leaves a file with no block on disk unread as not_downloaded, but not an empty one, and reads it once its content is there", async () => {
    const folder = folderOf({ "empty.md": "" })
    sparse(folder, "evicted.md")
    const file = path.join(folder, "evicted.md")
    const id = idOf(file)
    const { connector } = connectorOf(folder)
    const first = await scanned(connector)
    fs.writeFileSync(file, "# Downloaded\n")
    touch(file, EDITED)

    const second = await scanned(connector, cursorAfter(first), LATER)

    // Read, its 10,240 bytes of nothing would have been binary; an empty file has no block on disk either, and is read.
    expect(eventsOf(first).map((event) => [event.objectId, documentOf(event).text])).toEqual([[idOf(path.join(folder, "empty.md")), ""]])
    expect(failuresOf(first)).toEqual([failureOf(id, "not_downloaded")])
    expect(contentsOf(second).map(({ events, failures }) => ({ events: briefly(events), failures }))).toEqual([
      { events: [{ op: "upsert", objectId: id, sourceVersion: EDITED }], failures: [] }
    ])
  })

  test("records a file with a NUL byte among its first bytes as binary, and reads it again only once it changed", async () => {
    const folder = folderOf({ "notes.txt": "a\u0000b" })
    const file = path.join(folder, "notes.txt")
    const { connector, platform } = connectorOf(folder)
    const first = await scanned(connector)
    const unchanged = await scanned(connector, cursorAfter(first), LATER)
    write(folder, "notes.txt", "Notes\n", EDITED)

    const changed = await scanned(connector, cursorAfter(first), LATEST)

    expect(contentsOf(first)).toEqual([{ events: [], failures: [failureOf(idOf(file), "binary")] }])
    expect(unchanged).toEqual([])
    expect(briefly(eventsOf(changed))).toEqual([{ op: "upsert", objectId: idOf(file), sourceVersion: EDITED }])
    // The file as it was would fail again: the scan between did not read it.
    expect(platform.logger.records.map(({ fields }) => fields.read)).toEqual([1, 0, 1])
  })

  test.skipIf(AS_ROOT)(
    "stops with nothing yielded when the folder is not there, may not be read, or is another folder at the same place",
    async () => {
      const folder = folderOf({ "plan.md": "# Plan\n" })
      const away = path.join(path.dirname(folder), "away")
      const { connector } = connectorOf(folder)
      const cursor = cursorAfter(await scanned(connector))
      const scan = (): AsyncIterable<Batch> => connector.sync(".", cursor, { end: LATER }, NEVER)

      fs.renameSync(folder, away)
      const missing = await endOf(scan())
      fs.renameSync(away, folder)
      onTestFinished(() => fs.chmodSync(folder, 0o700))
      fs.chmodSync(folder, 0o000)
      const forbidden = await endOf(scan())
      fs.chmodSync(folder, 0o700)
      fs.renameSync(folder, away)
      fs.mkdirSync(folder)
      write(folder, "plan.md", "# Plan\n")
      const another = await endOf(scan())
      fs.chmodSync(folder, 0o000)
      const anotherForbidden = await endOf(scan())

      expect(missing).toEqual({ batches: [], thrown: expect.any(UnavailableError) })
      expect(forbidden).toEqual({ batches: [], thrown: expect.any(ForbiddenError) })
      // Nothing of a stranger's folder is read, and nothing the stream holds is removed for what it lacks.
      expect(another).toEqual({ batches: [], thrown: expect.any(StreamGoneError) })
      // What it finds first is that the folder is another: one it may not read is not walked to find that out.
      expect(anotherForbidden).toEqual({ batches: [], thrown: expect.any(StreamGoneError) })
    }
  )

  test("stops with nothing yielded when another folder takes the folder's place while the walk lists it, a first scan too", async () => {
    const stranger: MadeUpEntry[] = [{ path: "stranger.md", bytes: Buffer.from("A stranger's notes.\n"), inode: 6_000 }]
    const later = new MadeUpFiles(notes(2))
    const { connector } = connectorOf(MADE_UP_FOLDER, { files: later })
    const first = await scanned(connector)
    const atFirst = new MadeUpFiles(notes(2))
    later.replaceAtNextListing(5_000, stranger)
    atFirst.replaceAtNextListing(5_000, stranger)

    const replacedLater = await endOf(connector.sync(".", cursorAfter(first), { end: LATER }, NEVER))
    const replacedAtFirst = await endOf(connectorOf(MADE_UP_FOLDER, { files: atFirst }).connector.sync(".", null, { end: END }, NEVER))

    // Nothing of a stranger's folder is read, and nothing the stream holds is removed for what it lacks.
    expect(replacedLater).toEqual({ batches: [], thrown: expect.any(StreamGoneError) })
    expect(replacedAtFirst).toEqual({ batches: [], thrown: expect.any(StreamGoneError) })
  })

  test.skipIf(AS_ROOT)("removes nothing under a folder it could not enter", async () => {
    const folder = folderOf({ "plan.md": "# Plan\n", "locked/minutes.md": "Minutes\n" })
    const locked = path.join(folder, "locked")
    const { connector, platform } = connectorOf(folder)
    const first = await scanned(connector)
    onTestFinished(() => fs.chmodSync(locked, 0o700))
    fs.chmodSync(locked, 0o000)

    const unseen = await scanned(connector, cursorAfter(first), LATER)
    fs.chmodSync(locked, 0o700)
    const seen = await scanned(connector, cursorAfter(first), LATEST)

    // Its file is kept as it was: not missing while its folder cannot be entered, and unchanged once it can.
    expect(unseen).toEqual([])
    expect(seen).toEqual([])
    expect(platform.logger.records.map(({ fields }) => fields.unseenFolders)).toEqual([0, 1, 0])
  })

  test("hides 21 of 100 missing files in the scan's first batch, and removes them a day on", async () => {
    const all = notes(100)
    const gone = all.slice(0, 21)
    const first = await scanned(madeUp(all).connector)
    const { connector, platform } = madeUp(all.slice(21))

    const hidden = await scanned(connector, cursorAfter(first), LATER)
    const waiting = await scanned(connector, cursorAfter(hidden), plus(LATER, HOLD_MS - 1))
    const removed = await scanned(connector, cursorAfter(hidden), plus(LATER, HOLD_MS))

    // More than 20 and more than a fifth of the stream's are hidden at once: out of search, their text kept, and no failure told.
    expect(contentsOf(hidden).map(({ events, failures }) => ({ events: briefly(events), failures }))).toEqual([
      { events: gone.map((file) => ({ op: "absent", objectId: madeUpIdOf(file), sourceVersion: LATER })), failures: [] }
    ])
    expect(waiting).toEqual([])
    expect(briefly(eventsOf(removed))).toEqual(
      gone.map((file) => ({ op: "tombstone", objectId: madeUpIdOf(file), sourceVersion: plus(LATER, HOLD_MS) }))
    )
    expect(platform.logger.records.map(({ fields }) => [fields.hidden, fields.removed])).toEqual([
      [21, 0],
      [0, 0],
      [0, 21]
    ])
  })

  test("brings back a hidden file that is seen again, as a version after its absence", async () => {
    const all = notes(100)
    const first = await scanned(madeUp(all).connector)
    const hidden = await scanned(madeUp(all.slice(21)).connector, cursorAfter(first), LATER)

    const seen = await scanned(madeUp([...all.slice(0, 1), ...all.slice(21)]).connector, cursorAfter(hidden), LATEST)

    expect(briefly(eventsOf(seen))).toEqual([{ op: "upsert", objectId: madeUpIdOf(all[0]), sourceVersion: plus(LATER, 1) }])
  })

  test("closes a batch at 50 files, at 500 once the manifest holds 5,000 entries, and at 4,000,000 characters", async () => {
    const sizesOf = (batches: Batch[]): number[] => batches.map(({ events, failures }) => events.length + failures.length)
    /** The sizes of the batches of a scan that finds `added` new files where the manifest holds `held`. */
    const rescanned = async (held: number, added: number): Promise<number[]> => {
      const all = notes(held + added)
      const first = await scanned(madeUp(all.slice(0, held)).connector)
      return sizesOf(await scanned(madeUp(all).connector, cursorAfter(first), LATER))
    }
    const texts = madeUp([
      { path: "a.txt", bytes: Buffer.alloc(1_999_999, "a") },
      { path: "b.txt", bytes: Buffer.alloc(2_000_000, "b") },
      { path: "c.txt", bytes: Buffer.from("c") },
      { path: "d.txt", bytes: Buffer.from("d") },
      { path: "e.txt", bytes: Buffer.from("e") }
    ])
    const sixty = notes(60)
    const before = await scanned(madeUp(sixty).connector)

    expect([BATCH_FILES, LARGE_MANIFEST_ENTRIES, LARGE_BATCH_FILES, BATCH_CHARACTERS]).toEqual([50, 5_000, 500, 4_000_000])
    // The last batch of a first scan says that the scan went through the stream whole, also where the batch before it was full.
    expect(sizesOf(await scanned(madeUp(notes(49)).connector))).toEqual([49])
    expect(sizesOf(await scanned(madeUp(notes(50)).connector))).toEqual([50, 0])
    expect(sizesOf(await scanned(madeUp(notes(7), { batchSize: 3 }).connector))).toEqual([3, 3, 1])
    // Removals fill batches as reads do: 51 of 60 files gone are hidden in two.
    expect(sizesOf(await scanned(madeUp(sixty.slice(51)).connector, cursorAfter(before), LATER))).toEqual([50, 1])
    // Decided as a batch opens: the first opens on 4,999 entries, and each after it on 5,000 or more.
    expect(await rescanned(4_999, 600)).toEqual([50, 500, 50])
    expect(await rescanned(5_000, 600)).toEqual([500, 100])
    // 3,999,999 characters leave the batch open, and the next file's one closes it; the next batch counts from nothing.
    expect(sizesOf(await scanned(texts.connector))).toEqual([3, 2])
  })

  test("marks a first scan backfill and later ones poll", async () => {
    const all = notes(3)
    const { connector } = madeUp(all, { batchSize: 2 })
    // The first scan takes two runs: the first stops after a batch, and the second begins the scan again from its cursor.
    const stopped = await scanned(connector, null, END, 1)
    const resumed = await scanned(connector, cursorAfter(stopped), LATER)
    const edited = all.map((file, at) =>
      at === 0 ? { ...file, bytes: Buffer.from("note 00000, edited"), modifiedAt: Date.parse(EDITED) } : file
    )

    const later = await scanned(madeUp(edited).connector, cursorAfter(resumed), LATEST)

    expect([...stopped, ...resumed].map(({ events, cursor }) => [events.map(({ via }) => via), readManifest(cursor)?.scanned])).toEqual([
      [["backfill", "backfill"], false],
      [["backfill"], true]
    ])
    expect(eventsOf(later).map(({ via }) => via)).toEqual(["poll"])
  })

  test("says how many files of the walk a first scan has gone past, also where a run before it stopped, and nothing once through", async () => {
    const all = notes(5)
    const { connector } = madeUp(all, { batchSize: 2 })
    const stopped = await scanned(connector, null, END, 1)
    const resumed = await scanned(connector, cursorAfter(stopped), LATER)
    const edited = all.map((file, at) =>
      at === 0 ? { ...file, bytes: Buffer.from("note 00000, edited"), modifiedAt: Date.parse(EDITED) } : file
    )

    const later = await scanned(madeUp(edited).connector, cursorAfter(resumed), LATEST)

    // The second run finds unchanged the two files the first one read, and goes past them first.
    expect([...stopped, ...resumed].map(({ progress }) => progress)).toEqual([{ done: 2, total: 5 }, { done: 4, total: 5 }, undefined])
    expect(later.map(({ progress }) => progress)).toEqual([undefined])
  })

  test("yields nothing when its window ends before the newest version it yielded", async () => {
    const plan: MadeUpEntry = { path: "plan.md", bytes: Buffer.from("# Plan\n"), modifiedAt: Date.parse(WRITTEN), createdAt: 0, inode: 1 }
    const late: MadeUpEntry = {
      path: "late.md",
      bytes: Buffer.from("# Late\n"),
      modifiedAt: Date.parse(WRITTEN) - 3_600_000,
      createdAt: 0,
      inode: 2
    }
    const first = await scanned(madeUp([plan]).connector)
    const { connector } = madeUp([plan, late])

    // The clock was set back: a version dated in this window would come before the one the stream holds.
    const setBack = await scanned(connector, cursorAfter(first), plus(WRITTEN, -1))
    const atIt = await scanned(connector, cursorAfter(first), WRITTEN)

    expect(manifestOf(first).lastVersionAt).toBe(WRITTEN)
    expect(setBack).toEqual([])
    expect(briefly(eventsOf(atIt))).toEqual([{ op: "upsert", objectId: madeUpIdOf(late), sourceVersion: plus(WRITTEN, -3_600_000) }])
  })

  test.skipIf(AS_ROOT)(
    "yields the version it last yielded again, and no failure, for a file that reads as it was after a failure",
    async () => {
      const folder = folderOf({ "plan.md": "# Plan\n" })
      const plan = path.join(folder, "plan.md")
      const id = idOf(plan)
      const { connector } = connectorOf(folder)
      const first = await scanned(connector)
      onTestFinished(() => fs.chmodSync(plan, 0o644))
      // Saved with nothing changed, and out of reach when the scan reads it.
      touch(plan, EDITED)
      fs.chmodSync(plan, 0o000)
      const denied = await scanned(connector, cursorAfter(first), LATER)
      fs.chmodSync(plan, 0o644)

      const again = await scanned(connector, cursorAfter(denied), LATEST)

      expect(contentsOf(denied)).toEqual([{ events: [], failures: [failureOf(id, "denied")] }])
      // The log holds that version already: it stores nothing of it again, and the failure ends.
      expect(contentsOf(again).map(({ events, failures }) => ({ events: briefly(events), failures }))).toEqual([
        { events: [{ op: "upsert", objectId: id, sourceVersion: WRITTEN }], failures: [] }
      ])
    }
  )

  test.skipIf(AS_ROOT)("logs no file's name or text", async () => {
    const planted = ["sorrel-wharf", "Harbour ledger", "eel-grass tally", "locked minutes"]
    const folder = folderOf({
      "Harbour ledger sorrel-wharf.md": "The eel-grass tally is due on Friday.\n",
      "sorrel-wharf minutes.md": "The locked minutes.\n",
      "sorrel-wharf archive/old.md": "An archived note.\n"
    })
    const locked = [path.join(folder, "sorrel-wharf minutes.md"), path.join(folder, "sorrel-wharf archive")]
    onTestFinished(() => locked.forEach((name) => fs.chmodSync(name, 0o700)))
    for (const name of locked) fs.chmodSync(name, 0o000)
    const { connector, platform } = connectorOf(folder)

    // The run stops after the scan's one batch: the scan went through whole all the same, and its record is written.
    const batches = await scanned(connector, null, END, 1)

    // The scan read the planted text, and met errors whose messages name the planted paths.
    expect(eventsOf(batches).map((event) => documentOf(event).title)).toEqual(["Harbour ledger sorrel-wharf"])
    expect(failuresOf(batches).map(({ reason }) => reason)).toEqual(["denied"])
    expect(platform.logger.records).toEqual([
      {
        level: "info",
        scope: "localfs",
        event: "scan",
        fields: { files: 2, read: 2, unchanged: 0, moved: 0, removed: 0, hidden: 0, failed: 1, unseenFolders: 1, duplicates: 0 }
      }
    ])
    platform.logger.assertNoContent([...planted, folder])
  })

  test("gives the event loop a turn before it reads the cursor it is handed", async () => {
    const { connector } = connectorOf(folderOf({ "plan.md": "# Plan\n" }))
    const stored = manifestOf(await scanned(connector))
    let looked = 0
    // A cursor that counts the looks at its files: reading the cursor of 50,000 files takes the event loop for tens of milliseconds.
    const watched: Manifest = { ...stored }
    Object.defineProperty(watched, "files", {
      enumerable: true,
      get: () => {
        looked += 1
        return stored.files
      }
    })

    const reading = connector.sync(".", watched, { end: LATER }, NEVER)[Symbol.asyncIterator]()
    const next = reading.next()
    const lookedAtTheCall = looked

    // The sync job parses the stored cursor just before it calls the read: the read parses it once something else could run.
    expect(await next).toEqual({ done: true, value: undefined })
    expect(lookedAtTheCall).toBe(0)
    expect(looked).toBeGreaterThan(0)
  })
})

describe("a scan of a folder's PDFs, and why a file could not be read", () => {
  test("reads a PDF's pages in the worker with 30,000 ms and 256 MB", async () => {
    const folder = folderOf({ "Weekly plan.pdf": pdfOf(PLAN_LINES) })
    const { connector, platform } = connectorOf(folder)

    const batches = await scanned(connector)

    expect([PDF_TIME_MS, PDF_HEAP_MB, PDF_MEMORY_BYTES]).toEqual([30_000, 256, 1_073_741_824])
    // The memory bound counts the array buffers pdf.js decodes a stream into, which the heap cap does not.
    expect(platform.workers.runs).toEqual([{ task: "pdf", limits: { timeMs: 30_000, heapMb: 256, memoryBytes: 1_073_741_824 } }])
    // Its lines as the thread read them, with the key that a line's end broke in two made whole.
    expect(eventsOf(batches).map(documentOf)).toMatchObject([{ title: "Weekly plan", text: PLAN_TEXT }])
    expect(failuresOf(batches)).toEqual([])
  })

  test("reads a PDF larger than a text file may be, whole", async () => {
    const report: MadeUpEntry = { path: "Annual report.pdf", bytes: pdfOf(PLAN_LINES, TEXT_CAP_BYTES), createdAt: 0, inode: 1 }

    const batches = await scanned(madeUp([report]).connector)

    expect(report.bytes?.length).toBeGreaterThan(TEXT_CAP_BYTES + 1)
    expect(contentsOf(batches).map(({ events, failures }) => ({ texts: events.map((event) => documentOf(event).text), failures }))).toEqual(
      [{ texts: [PLAN_TEXT], failures: [] }]
    )
  })

  test("runs no thread for a PDF that was only touched, and records its new time", async () => {
    const folder = folderOf({ "Weekly plan.pdf": pdfOf(PLAN_LINES) })
    const { connector, platform } = connectorOf(folder)
    const first = await scanned(connector)
    touch(path.join(folder, "Weekly plan.pdf"), EDITED)

    const touched = await scanned(connector, cursorAfter(first), LATER)

    // Its bytes hash as the content the stream holds: that it is still the same PDF is known without parsing it.
    expect(contentsOf(touched)).toEqual([{ events: [], failures: [] }])
    expect(manifestOf(touched).files["Weekly plan.pdf"]?.[2]).toBe(Date.parse(EDITED))
    expect(platform.workers.runs).toHaveLength(1)
  })

  test("records a PDF whose worker ran out of memory as too_large, and stores every other file of the scan", async () => {
    const folder = folderOf({
      "agenda.md": "# Agenda\n",
      "bomb.pdf": pdfOf(["A content stream made to inflate past what the thread may hold."]),
      "minutes.txt": "Minutes\n",
      "report.pdf": pdfOf(PLAN_LINES)
    })
    const { connector, platform } = connectorOf(folder)
    // The seam ended the first PDF's thread at its bounds, and reads the next PDF in a new one.
    platform.workers.answer("pdf", { ok: false, reason: "out_of_memory" })

    const batches = await scanned(connector)

    expect(eventsOf(batches).map((event) => documentOf(event).title)).toEqual(["agenda", "minutes", "report"])
    expect(failuresOf(batches)).toEqual([failureOf(idOf(path.join(folder, "bomb.pdf")), "too_large")])
    expect(platform.workers.runs.map(({ task }) => task)).toEqual(["pdf", "pdf"])
  })

  test("records a PDF whose text passed the cap as too_large", async () => {
    const folder = folderOf({ "Long report.pdf": pdfOf(PLAN_LINES) })
    // The thread's own cap throws before any of the text crosses to the core's thread.
    const workers = new InlineWorkers({ pdf: async () => ({ pages: textWithinCap(["x".repeat(PDF_TEXT_CAP + 1)]) }) })

    const batches = await scanned(connectorOf(folder, { workers }).connector)

    expect(contentsOf(batches)).toEqual([{ events: [], failures: [failureOf(idOf(path.join(folder, "Long report.pdf")), "too_large")] }])
  })

  test("records an encrypted PDF, one that ran out of time and one the parser refused, and reads none again while it is unchanged", async () => {
    const folder = folderOf({
      "encrypted.pdf": pdfOf(PLAN_LINES),
      "slow.pdf": pdfOf(["A page that takes the parser longer than its thread may run."]),
      "torn.pdf": "%PDF-1.7\n"
    })
    const { connector, platform } = connectorOf(folder)
    // The first two end as a thread ends them; the third is no PDF, and the parser itself refuses it.
    platform.workers.answer("pdf", { ok: false, reason: "threw", error: "PasswordException" })
    platform.workers.answer("pdf", { ok: false, reason: "timeout" })
    const first = await scanned(connector)

    const second = await scanned(connector, cursorAfter(first), LATER)

    expect(failuresOf(first)).toEqual([
      failureOf(idOf(path.join(folder, "encrypted.pdf")), "encrypted"),
      failureOf(idOf(path.join(folder, "slow.pdf")), "timeout"),
      failureOf(idOf(path.join(folder, "torn.pdf")), "unreadable")
    ])
    // Each would fail again as it failed while the file is as it was: the second scan reads none of them.
    expect(second).toEqual([])
    expect(platform.workers.runs).toHaveLength(3)
    expect(platform.logger.records.map(({ fields }) => fields.read)).toEqual([3, 0])
  })

  test("records a PDF with too little text as no_text, and one whose thread answered no pages as unreadable", async () => {
    const folder = folderOf({ "Answered oddly.pdf": pdfOf(PLAN_LINES), "Scanned letter.pdf": pdfOf(["Weekly plan QRT-5010"]) })
    const { connector, platform } = connectorOf(folder)
    // What crosses from a thread is checked as anything that crosses a boundary is.
    platform.workers.answer("pdf", { ok: true, value: { pages: "The rollout waits on QRT-5010." } })

    const batches = await scanned(connector)

    expect(failuresOf(batches)).toEqual([
      failureOf(idOf(path.join(folder, "Answered oddly.pdf")), "unreadable"),
      // Eighteen characters on its one page, where a page of text holds twenty at the least.
      failureOf(idOf(path.join(folder, "Scanned letter.pdf")), "no_text")
    ])
  })

  test("reads at the next scan a PDF that met no worker, or whose thread ended without an answer, once one answers", async () => {
    const review = "The review of the weekly plan moved to the second week of December."
    const folder = folderOf({ "a report.pdf": pdfOf(PLAN_LINES), "b report.pdf": pdfOf([review]) })
    const first = idOf(path.join(folder, "a report.pdf"))
    const second = idOf(path.join(folder, "b report.pdf"))
    const { connector, platform } = connectorOf(folder)
    // A core given no script to start a thread from, then a thread that ended before it answered.
    platform.workers.answer("pdf", { ok: false, reason: "unavailable" })
    platform.workers.answer("pdf", { ok: false, reason: "exited" })
    const failing = await scanned(connector)

    const read = await scanned(connector, cursorAfter(failing), LATER)

    expect(failuresOf(failing)).toEqual([failureOf(first, "no_worker"), failureOf(second, "worker_exited")])
    // Unchanged on disk, each is read again, as a failure for now is, and its text is yielded once a thread answers.
    expect(eventsOf(read).map((event) => [event.objectId, documentOf(event).text])).toEqual([
      [first, PLAN_TEXT],
      [second, review]
    ])
    expect(failuresOf(read)).toEqual([])
  })

  test("records a PDF that met no worker as no_worker, and tells it once while it is unchanged", async () => {
    const folder = folderOf({ "report.pdf": pdfOf(PLAN_LINES), "plan.md": "# Plan\n" })
    // A core given no script to start a thread from, as a command's own core is: every run answers unavailable.
    const workers = new InlineWorkers({})
    const { connector, platform } = connectorOf(folder, { workers })

    const first = await scanned(connector)
    const second = await scanned(connector, cursorAfter(first), LATER)

    expect(failuresOf(first)).toEqual([failureOf(idOf(path.join(folder, "report.pdf")), "no_worker")])
    // It is read again at each scan, as a failure for now is, and not told again: the scan stores nothing.
    expect(second).toEqual([])
    expect(platform.logger.records.map(({ fields }) => [fields.read, fields.failed])).toEqual([
      [2, 1],
      [1, 1]
    ])
    expect(workers.runs).toHaveLength(2)
  })

  test("calls a PDF of 52,428,801 bytes too_large and lets one of 52,428,800 reach the block check", async () => {
    const folder = folderOf({})
    sparse(folder, "at the cap.pdf", 52_428_800)
    sparse(folder, "past the cap.pdf", 52_428_801)
    const { connector, platform } = connectorOf(folder)

    const batches = await scanned(connector)

    expect(PDF_CAP_BYTES).toBe(52_428_800)
    // A PDF is not held to the cap of a text file: the first is read once its content is on this Mac.
    expect(failuresOf(batches)).toEqual([
      failureOf(idOf(path.join(folder, "at the cap.pdf")), "not_downloaded"),
      failureOf(idOf(path.join(folder, "past the cap.pdf")), "too_large")
    ])
    expect(platform.workers.runs).toEqual([])
  })

  test("closes a batch once its reads took 10,000 ms, and not at 9,999", async () => {
    const clock = new FakeClock()
    // The thread takes 9,999 ms over the first PDF, 1 ms over the second and none over the third.
    const took = [9_999, 1, 0]
    const workers = new InlineWorkers({
      pdf: async () => {
        clock.advance(took.shift() ?? 0)
        return { pages: [PLAN_TEXT] }
      }
    })
    const reports = ["a.pdf", "b.pdf", "c.pdf"].map((name, at): MadeUpEntry => ({
      path: name,
      bytes: pdfOf([name]),
      createdAt: 0,
      inode: at + 1
    }))

    const batches = await scanned(madeUp(reports, { clock, workers }).connector)

    expect(BATCH_READ_MS).toBe(10_000)
    expect(batches.map(({ events }) => events.length)).toEqual([2, 1])
  })

  test("yields no batch for a rescan whose reads took 10,000 ms and failed again as they had failed", async () => {
    const clock = new FakeClock()
    const workers = new InlineWorkers()
    const reports = ["a.pdf", "b.pdf"].map((name, at): MadeUpEntry => ({ path: name, bytes: pdfOf([name]), createdAt: 0, inode: at + 1 }))
    const { connector } = madeUp(reports, { clock, workers })
    workers.answer("pdf", { ok: false, reason: "exited" })
    workers.answer("pdf", { ok: false, reason: "exited" })
    const failing = await scanned(connector)
    // Read again, as such a failure is, each thread ends once more without an answer after 5,000 ms.
    workers.answer("pdf", { ok: false, reason: "exited" }, { clock, ms: 5_000 })
    workers.answer("pdf", { ok: false, reason: "exited" }, { clock, ms: 5_000 })

    const again = await scanned(connector, cursorAfter(failing), LATER)

    expect(failuresOf(failing).map(({ reason }) => reason)).toEqual(["worker_exited", "worker_exited"])
    expect(clock.monotonic()).toBe(BATCH_READ_MS)
    expect(again).toEqual([])
  })

  test("records a file whose read met EIO as read_error, and reads it at the next scan", async () => {
    const plan: MadeUpEntry = {
      path: "notes/plan.md",
      bytes: Buffer.from("# Plan\n"),
      modifiedAt: Date.parse(WRITTEN),
      createdAt: 0,
      inode: 1
    }
    const files = new MadeUpFiles([plan])
    // The disk failed the read once, as one going bad or a network volume that dropped does.
    files.fail("notes/plan.md", "EIO")
    const { connector } = connectorOf(MADE_UP_FOLDER, { files })
    const failing = await scanned(connector)

    const read = await scanned(connector, cursorAfter(failing), LATER)

    expect(contentsOf(failing)).toEqual([{ events: [], failures: [failureOf(madeUpIdOf(plan), "read_error")] }])
    // Unchanged on disk, it is read again, as a failure for now is.
    expect(contentsOf(read).map(({ events, failures }) => ({ events: briefly(events), failures }))).toEqual([
      { events: [{ op: "upsert", objectId: madeUpIdOf(plan), sourceVersion: WRITTEN }], failures: [] }
    ])
  })

  test("records a file whose read met EACCES or EPERM as denied", async () => {
    const locked: MadeUpEntry = { path: "locked.md", bytes: Buffer.from("# Plan\n"), createdAt: 0, inode: 1 }
    const guarded: MadeUpEntry = { path: "guarded.md", bytes: Buffer.from("# Minutes\n"), createdAt: 0, inode: 2 }
    const files = new MadeUpFiles([locked, guarded])
    // A file's own permissions refuse with EACCES; a place macOS protects refuses with EPERM until Kuroko is allowed it.
    files.fail("locked.md", "EACCES")
    files.fail("guarded.md", "EPERM")

    const batches = await scanned(connectorOf(MADE_UP_FOLDER, { files }).connector)

    expect(contentsOf(batches)).toEqual([
      { events: [], failures: [failureOf(madeUpIdOf(guarded), "denied"), failureOf(madeUpIdOf(locked), "denied")] }
    ])
  })

  test("ends a scan whose signal aborts with nothing more yielded", async () => {
    const paused = new Error("the account was paused")
    const written = Date.parse(WRITTEN)
    const agenda: MadeUpEntry = { path: "agenda.md", bytes: Buffer.from("# Agenda\n"), modifiedAt: written, createdAt: 0, inode: 1 }
    const budget: MadeUpEntry = { path: "budget.pdf", bytes: pdfOf(PLAN_LINES), modifiedAt: written, createdAt: 0, inode: 2 }
    const minutes: MadeUpEntry = { path: "minutes.md", bytes: Buffer.from("# Minutes\n"), modifiedAt: written, createdAt: 0, inode: 3 }
    const whileRead = new AbortController()
    // Called off while a thread reads the PDF: the seam ends the thread, and the run rejects with the signal's reason.
    const workers = new InlineWorkers({
      pdf: async () => {
        whileRead.abort(paused)
        return { pages: [PLAN_TEXT] }
      }
    })
    const inThread = madeUp([agenda, budget, minutes], { workers, batchSize: 1 })
    const betweenBatches = new AbortController()
    const textsOnly = madeUp([agenda, minutes], { batchSize: 1 }).connector
    const reading = textsOnly.sync(".", null, { end: END }, betweenBatches.signal)[Symbol.asyncIterator]()

    const calledOff = await endOf(inThread.connector.sync(".", null, { end: END }, whileRead.signal))
    const firstBatch = await reading.next()
    betweenBatches.abort(paused)

    // What was yielded before is stored; the PDF is no failure, and nothing after it is read.
    expect(calledOff.thrown).toBe(paused)
    expect(calledOff.batches.map(({ events, failures }) => ({ events: briefly(events), failures }))).toEqual([
      { events: [{ op: "upsert", objectId: madeUpIdOf(agenda), sourceVersion: WRITTEN }], failures: [] }
    ])
    expect(inThread.platform.logger.records).toEqual([])
    expect(firstBatch.done).toBe(false)
    // Called off between two batches, the scan reads no further file: the minutes are never yielded.
    await expect(reading.next()).rejects.toBe(paused)
  })
})

describe("a folder too large to read whole, read as its own files and the folders inside it", () => {
  test("offers the folder whole at 50,000 files, and its top-level folders and its own files at 50,001", async () => {
    /** A made-up folder that holds so many notes in two folders inside it, the names given, and what a walk never enters or reads. */
    const holding = (count: number, own: MadeUpEntry[]): MadeUpEntry[] => [
      { path: "Archive", kind: "directory", inode: 900_001 },
      { path: "Projects", kind: "directory", inode: 900_002 },
      { path: ".obsidian", kind: "directory", inode: 900_003 },
      { path: "node_modules", kind: "directory", inode: 900_004 },
      { path: "Talk.key", kind: "directory", inode: 900_005 },
      { path: "Disk", kind: "directory", inode: 900_006, device: 2 },
      { path: "photo.png" },
      ...own,
      ...Array.from({ length: count }, (_, at) => ({ path: `${at % 2 === 0 ? "Archive" : "Projects"}/note-${at}.md` }))
    ]
    const top: MadeUpEntry = { path: "top.md" }
    // The made-up folder's own name is empty, as a disk's is: the names of its parts are what a disk's would be.
    const part = (id: string, name: string): { id: string; name: string; visibility: string } => ({ id, name, visibility: "private" })

    const whole = await madeUp(holding(49_999, [top])).connector.check(NEVER)
    const inParts = await madeUp(holding(50_000, [top])).connector.check(NEVER)
    const noneOfItsOwn = await madeUp(holding(50_001, [])).connector.check(NEVER)

    expect(whole.containers).toEqual([part(".", "")])
    // A folder of a dot, node_modules, a package or another disk is never offered, as it is never entered.
    expect(inParts).toEqual({
      problem: null,
      identity: null,
      missing: [],
      containers: [part("top", ""), part("dir-900001", "/Archive"), part("dir-900002", "/Projects")],
      expiresAt: null
    })
    // With no file to read directly in it, the folder offers no stream of its own files.
    expect(noneOfItsOwn.containers).toEqual([part("dir-900001", "/Archive"), part("dir-900002", "/Projects")])
  })

  test("reads a top-level folder's stream, also after the folder was renamed", async () => {
    const folder = folderOf({
      "Projects/plan.md": "# Plan\n",
      "Projects/2026/q4.md": "# Q4\n",
      "top.md": "# Top\n",
      "Other/else.md": "# Else\n"
    })
    const projects = partOf(folder, "Projects")
    const ids = ["Projects/2026/q4.md", "Projects/plan.md"].map((name) => idOf(path.join(folder, name), projects))
    const { connector } = connectorOf(folder, { containers: [projects] })
    const first = await scannedPart(connector, projects)
    fs.renameSync(path.join(folder, "Projects"), path.join(folder, "Work"))

    const second = await scannedPart(connector, projects, cursorAfter(first), LATER)

    const addressed = (batches: Batch[]): Array<Array<string | null>> =>
      eventsOf(batches).map((event) => [event.op, event.objectId, event.sourceVersion, documentOf(event).url])
    expect(await connector.streams()).toEqual([projects])
    // Its files are addressed from the folder chosen, as the whole folder's would be, under ids of the stream's own.
    expect(addressed(first)).toEqual([
      ["upsert", ids[0], WRITTEN, `${pathToFileURL(folder).href}/Projects/2026/q4.md`],
      ["upsert", ids[1], WRITTEN, `${pathToFileURL(folder).href}/Projects/plan.md`]
    ])
    // Found again by its inode: each file keeps its id, and its next version carries the address it has now.
    expect(addressed(second)).toEqual([
      ["upsert", ids[0], plus(WRITTEN, 1), `${pathToFileURL(folder).href}/Work/2026/q4.md`],
      ["upsert", ids[1], plus(WRITTEN, 1), `${pathToFileURL(folder).href}/Work/plan.md`]
    ])
    expect(Object.keys(manifestOf(second).files)).toEqual(["Work/2026/q4.md", "Work/plan.md"])
  })

  test("removes the files of a top-level folder that is gone, and hides 21 of them a day first", async () => {
    const folder = folderOf({ "Projects/a.md": "a", "Projects/b.md": "b", "Projects/c.md": "c", "top.md": "# Top\n" })
    const projects = partOf(folder, "Projects")
    const ids = ["a", "b", "c"].map((name) => idOf(path.join(folder, `Projects/${name}.md`), projects))
    const onDisk = connectorOf(folder, { containers: [projects] }).connector
    const first = await scannedPart(onDisk, projects)
    fs.rmSync(path.join(folder, "Projects"), { recursive: true })
    const inside = notes(21).map((note) => ({ ...note, path: `Projects/${note.path}` }))
    const kept: MadeUpEntry = { path: "top.md", bytes: Buffer.from("# Top\n") }
    const madeUpFirst = await scannedPart(madeUp([{ path: "Projects", kind: "directory", inode: 40 }, ...inside, kept]).connector, "dir-40")
    const { connector, platform } = madeUp([kept])

    const removed = await scannedPart(onDisk, projects, cursorAfter(first), LATER)
    const hidden = await scannedPart(connector, "dir-40", cursorAfter(madeUpFirst), LATER)
    const waiting = await scannedPart(connector, "dir-40", cursorAfter(hidden), plus(LATER, HOLD_MS - 1))
    const removedAfterADay = await scannedPart(connector, "dir-40", cursorAfter(hidden), plus(LATER, HOLD_MS))

    // The folder chosen is still there: its folder gone, the stream's files are gone with it, as they would be from the whole.
    expect(briefly(eventsOf(removed))).toEqual(ids.map((id) => ({ op: "tombstone", objectId: id, sourceVersion: LATER })))
    expect(manifestOf(removed).files).toEqual({})
    // More than 20 and more than a fifth of the stream's at once are hidden first, and removed a day on.
    expect(briefly(eventsOf(hidden))).toEqual(
      inside.map((file) => ({ op: "absent", objectId: madeUpIdOf(file, "dir-40"), sourceVersion: LATER }))
    )
    expect(waiting).toEqual([])
    expect(briefly(eventsOf(removedAfterADay))).toEqual(
      inside.map((file) => ({ op: "tombstone", objectId: madeUpIdOf(file, "dir-40"), sourceVersion: plus(LATER, HOLD_MS) }))
    )
    expect(platform.logger.records.map(({ fields }) => [fields.hidden, fields.removed])).toEqual([
      [21, 0],
      [0, 0],
      [0, 21]
    ])
  })

  test("takes a top-level folder renamed to a dot name as gone", async () => {
    const folder = folderOf({ "Projects/plan.md": "# Plan\n", "top.md": "# Top\n" })
    const projects = partOf(folder, "Projects")
    const id = idOf(path.join(folder, "Projects/plan.md"), projects)
    const { connector } = connectorOf(folder, { containers: [projects] })
    const first = await scannedPart(connector, projects)
    fs.renameSync(path.join(folder, "Projects"), path.join(folder, ".Projects"))

    const second = await scannedPart(connector, projects, cursorAfter(first), LATER)

    // A folder of a dot is one the walk never enters: what it holds is gone from the stream, as from the whole folder's.
    expect(briefly(eventsOf(second))).toEqual([{ op: "tombstone", objectId: id, sourceVersion: LATER }])
  })

  test("reads only the files directly in the folder for top", async () => {
    const folder = folderOf({ "top.md": "# Top\n", "notes.txt": "Notes\n", "photo.png": "", "Projects/plan.md": "# Plan\n" })
    const { connector } = connectorOf(folder, { containers: ["top"] })
    const first = await scannedPart(connector, "top")
    write(folder, "Projects/later.md", "# Later\n", EDITED)

    const second = await scannedPart(connector, "top", cursorAfter(first), LATER)

    expect(briefly(eventsOf(first))).toEqual([
      { op: "upsert", objectId: idOf(path.join(folder, "notes.txt"), "top"), sourceVersion: WRITTEN },
      { op: "upsert", objectId: idOf(path.join(folder, "top.md"), "top"), sourceVersion: WRITTEN }
    ])
    expect(Object.keys(manifestOf(first).files)).toEqual(["notes.txt", "top.md"])
    // A file written in a folder inside is no file of this stream: the scan finds nothing changed and writes nothing.
    expect(second).toEqual([])
  })

  test("removes from one stream and reads in the other a file moved between two top-level folders", async () => {
    const folder = folderOf({ "Projects/plan.md": "# Plan\n", "Archive/old.md": "# Old\n" })
    const [archive, projects] = [partOf(folder, "Archive"), partOf(folder, "Projects")]
    const left = idOf(path.join(folder, "Projects/plan.md"), projects)
    const { connector } = connectorOf(folder, { containers: [archive, projects] })
    const archiveFirst = await scannedPart(connector, archive)
    const projectsFirst = await scannedPart(connector, projects)
    fs.renameSync(path.join(folder, "Projects/plan.md"), path.join(folder, "Archive/plan.md"))
    const reached = idOf(path.join(folder, "Archive/plan.md"), archive)

    const leftScan = await scannedPart(connector, projects, cursorAfter(projectsFirst), LATER)
    const reachedScan = await scannedPart(connector, archive, cursorAfter(archiveFirst), LATER)

    expect(reached).not.toBe(left)
    expect(briefly(eventsOf(leftScan))).toEqual([{ op: "tombstone", objectId: left, sourceVersion: LATER }])
    expect(briefly(eventsOf(reachedScan))).toEqual([{ op: "upsert", objectId: reached, sourceVersion: WRITTEN }])
    // No event of the stream it left names the id it has now: its tombstone erases nothing of what the other stream read.
    expect(eventsOf([...projectsFirst, ...leftScan]).map(({ objectId }) => objectId)).not.toContain(reached)
  })
})
