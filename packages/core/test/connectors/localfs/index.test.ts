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
  createLocalFolderConnector,
  LARGE_BATCH_FILES,
  LARGE_MANIFEST_ENTRIES,
  localfsOptionsSchema,
  TEXT_CAP_BYTES,
  type LocalFolderOptions
} from "../../../src/connectors/localfs/index"
import { contentHash, HOLD_MS, mintId, readManifest, type Manifest } from "../../../src/connectors/localfs/manifest"
import { createTestPlatform, type MadeUpEntry, MadeUpFiles, type TestPlatform } from "../../../src/testing/index"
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

/** Makes a file of 10,240 bytes with no block on disk, as iCloud Drive leaves a file whose content it took off this Mac. */
function sparse(folder: string, name: string): void {
  const file = path.join(folder, name)
  fs.writeFileSync(file, "")
  fs.truncateSync(file, 10_240)
  touch(file, WRITTEN)
}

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

/** The id the whole folder's stream mints for a file on disk, from what lstat says of it. */
function idOf(file: string): string {
  const { ino, birthtimeMs } = fs.lstatSync(file)
  return mintId(".", { inode: ino, createdAt: birthtimeMs })
}

/** The id the whole folder's stream mints for a made-up file. */
function madeUpIdOf(entry: MadeUpEntry | undefined): string {
  if (entry?.inode === undefined || entry.createdAt === undefined) throw new Error("the made-up file has no inode or birth time of its own")
  return mintId(".", { inode: entry.inode, createdAt: entry.createdAt })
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

  test.skipIf(AS_ROOT)("answers forbidden with Files and Folders for a folder it may not read", async () => {
    const folder = folderOf({ "plan.md": "# Plan\n" })
    onTestFinished(() => fs.chmodSync(folder, 0o700))
    fs.chmodSync(folder, 0o000)

    expect(await connectorOf(folder).connector.check(NEVER)).toEqual({
      problem: "forbidden",
      identity: null,
      missing: ["Files and Folders"],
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

  test("reads no stream but the whole folder's", async () => {
    const { connector } = connectorOf(folderOf({ "plan.md": "# Plan\n" }))

    for (const stream of ["notes", "plan.md", "..", "/"]) {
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

  test("leaves a file with no block on disk unread as not_downloaded, and reads it once its content is there", async () => {
    const folder = folderOf({})
    sparse(folder, "evicted.md")
    const file = path.join(folder, "evicted.md")
    const id = idOf(file)
    const { connector } = connectorOf(folder)
    const first = await scanned(connector)
    fs.writeFileSync(file, "# Downloaded\n")
    touch(file, EDITED)

    const second = await scanned(connector, cursorAfter(first), LATER)

    // Read, its 10,240 bytes of nothing would have been binary.
    expect(contentsOf(first)).toEqual([{ events: [], failures: [failureOf(id, "not_downloaded")] }])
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

  test("leaves a PDF unread as no_worker, and tells it once while it is unchanged", async () => {
    const folder = folderOf({ "report.pdf": "%PDF-1.7\n", "plan.md": "# Plan\n" })
    const { connector, platform } = connectorOf(folder)

    const first = await scanned(connector)
    const second = await scanned(connector, cursorAfter(first), LATER)

    expect(failuresOf(first)).toEqual([failureOf(idOf(path.join(folder, "report.pdf")), "no_worker")])
    // It is looked at again at each scan, as a failure for now is, and not told again: the scan stores nothing.
    expect(second).toEqual([])
    expect(platform.logger.records.map(({ fields }) => [fields.read, fields.failed])).toEqual([
      [2, 1],
      [1, 1]
    ])
    expect(platform.workers.runs).toEqual([])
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
