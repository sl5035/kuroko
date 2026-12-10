import fs from "node:fs"
import path from "node:path"
import { pathToFileURL } from "node:url"
import type { Client, MethodResult } from "@kuroko/protocol"
import { describe, expect, onTestFinished, test } from "vitest"
import { isoTime } from "../../src/ingest/encoding"
import { TRUNCATE_QUIET_MS } from "../../src/ingest/truncate"
import { openDatabase, type Db } from "../../src/store/index"
import { FakeClock, ScriptedFolderWatch, type TestCore } from "../../src/testing/index"
import { ownTempHome } from "../platform/support"
import { ownTestCore } from "../server/support"

type Listed = MethodResult<"sources.list">["accounts"][number]

/** Where the core's clock stands: after every file of a test was last written. */
const NOW = "2026-12-01T00:00:00.000Z"
/** When a test's files were last written, and when one is saved again with nothing changed. */
const WRITTEN = "2026-11-02T09:00:00.000Z"
const SAVED = "2026-11-20T09:00:00.000Z"
// A process run as root may read any file, and CI runs the tests as another user.
const AS_ROOT = process.getuid?.() === 0

/** A folder of the test's own that holds each file with its text, each last written at WRITTEN. */
function folderOf(texts: Record<string, string>): string {
  const folder = path.join(ownTempHome().home, "notes")
  fs.mkdirSync(folder)
  for (const [name, text] of Object.entries(texts)) {
    const file = path.join(folder, name)
    fs.mkdirSync(path.dirname(file), { recursive: true })
    fs.writeFileSync(file, text)
    fs.utimesSync(file, new Date(WRITTEN), new Date(WRITTEN))
  }
  return folder
}

/** A connection of the test's own to the core's database. */
function ownConnection({ core, platform }: TestCore): Db {
  const db = openDatabase({ file: core.paths.dbFile, vecExtensionPath: null, logger: platform.logger })
  onTestFinished(() => db.close())
  return db
}

/**
 * Lets the background work take every job whose time has come, with no time passing: it rests on the core's clock after each
 * job, which only the test moves. A job that waits for a later time is left; a wait that never ends fails the test in words.
 */
async function caughtUp({ client, platform }: TestCore, own: Db): Promise<void> {
  const dueOrUnderWay = "SELECT 1 FROM job WHERE status = 'running' OR (status = 'pending' AND run_at <= ?) LIMIT 1"
  for (let turns = 0; turns < 500; turns++) {
    if (own.get(dueOrUnderWay, isoTime(platform.clock.now())) === undefined) return
    platform.clock.advance(0)
    await client.call("health", {})
  }
  throw new Error("the background work did not take every job that was due")
}

/**
 * Has the background work rest until its next job's time: after each job it waits for the clock to move, even by nothing, and
 * takes whatever is due then. From here on, a job queued for now runs only if whoever queued it wakes the work.
 */
async function atRest({ client, platform }: TestCore): Promise<void> {
  platform.clock.advance(0)
  await client.call("health", {})
}

/** Connects the folder, checks it and sets it up to be read whole, as the panel does, and lets the core read it. */
async function connectedFolder(testCore: TestCore, own: Db, folder: string): Promise<string> {
  const { client } = testCore
  const { accountId } = await client.call("sources.connect", { source: "localfs", label: "Notes", options: { path: folder } })
  await client.call("sources.check", { accountId })
  await caughtUp(testCore, own)
  await client.call("sources.configure", { accountId, containers: ["."], since: null })
  await caughtUp(testCore, own)
  return accountId
}

/** The account of that id as the core lists it now. */
async function listed(client: Client, accountId: string): Promise<Listed | undefined> {
  return (await client.call("sources.list", {})).accounts.find((account) => account.accountId === accountId)
}

/** The files of the database beside its main file, the write-ahead log among them, that hold the text as they are now. */
function filesHolding(dbFile: string, text: string): string[] {
  const folder = path.dirname(dbFile)
  const ofTheDatabase = fs.readdirSync(folder).filter((name) => name.startsWith(path.basename(dbFile)))
  return ofTheDatabase.filter((name) => fs.readFileSync(path.join(folder, name)).includes(text))
}

describe("a core that reads a folder on this Mac", () => {
  test("reads a folder once it is connected, checked and set up, and finds its words", async () => {
    const folder = folderOf({
      "Harbour plan.md": "# Harbour plan\n\nThe quillwort survey starts on Monday.\n",
      "archive/old.txt": "An old note.\n"
    })
    const testCore = await ownTestCore({ clock: new FakeClock(Date.parse(NOW)) })
    const { client } = testCore

    const accountId = await connectedFolder(testCore, ownConnection(testCore), folder)
    const { hits } = await client.call("search.query", { query: "quillwort", legs: ["keyword"] })

    // No secret is held or asked for: a folder is read with none, and its check offers it whole.
    expect(await listed(client, accountId)).toMatchObject({
      source: "localfs",
      configured: true,
      containers: ["."],
      secrets: [],
      check: { error: null, answer: { problem: null, containers: [{ id: ".", name: "notes", visibility: "private" }] } },
      streams: [{ stream: ".", lastOkAt: NOW, lastError: null }],
      events: 2,
      failures: 0
    })
    expect(hits.map(({ source, url }) => [source, url])).toEqual([["localfs", pathToFileURL(path.join(folder, "Harbour plan.md")).href]])
  })

  test.skipIf(AS_ROOT)("a file that could not be read and then reads as it was leaves no failure, and adds no event", async () => {
    const folder = folderOf({ "plan.md": "# Plan\n\nThe quillwort survey starts on Monday.\n" })
    const plan = path.join(folder, "plan.md")
    const testCore = await ownTestCore({ clock: new FakeClock(Date.parse(NOW)) })
    const { client } = testCore
    const own = ownConnection(testCore)
    const accountId = await connectedFolder(testCore, own, folder)
    const stored = (): unknown => ({
      events: own.get("SELECT count(*) AS events FROM source_event"),
      failures: own.all("SELECT reason FROM sync_failure")
    })
    const read = stored()
    onTestFinished(() => fs.chmodSync(plan, 0o644))
    // Saved with nothing changed, and out of reach when the core reads it.
    fs.utimesSync(plan, new Date(SAVED), new Date(SAVED))
    fs.chmodSync(plan, 0o000)
    await client.call("sources.syncNow", { accountId })
    await caughtUp(testCore, own)
    const denied = stored()
    fs.chmodSync(plan, 0o644)

    await client.call("sources.syncNow", { accountId })
    await caughtUp(testCore, own)

    expect(read).toEqual({ events: { events: 1 }, failures: [] })
    expect(denied).toEqual({ events: { events: 1 }, failures: [{ reason: "denied" }] })
    // The read yielded the version the log holds: the log stored nothing of it again, and the file's failure ended.
    expect(stored()).toEqual(read)
  })

  test("a deleted file that could only fail leaves its name in no file of the database once the log is emptied", async () => {
    const name = "kelpwort ledger.md"
    // A zero byte makes it a binary file, which is never read: only the manifest keeps its name.
    const folder = folderOf({ [name]: "# Ledger\n\0\n", "plain.md": "# Plain\n\nAnother note.\n" })
    const testCore = await ownTestCore({ clock: new FakeClock(Date.parse(NOW)) })
    const { core, client, platform } = testCore
    const own = ownConnection(testCore)
    const accountId = await connectedFolder(testCore, own, folder)
    const kept = { failures: own.all("SELECT reason FROM sync_failure"), named: filesHolding(core.paths.dbFile, "kelpwort") }

    fs.unlinkSync(path.join(folder, name))
    platform.clock.advance(60_000)
    await client.call("sources.syncNow", { accountId })
    await caughtUp(testCore, own)
    platform.clock.advance(TRUNCATE_QUIET_MS)
    await caughtUp(testCore, own)

    expect(kept).toEqual({ failures: [{ reason: "binary" }], named: expect.arrayContaining(["kuroko.db-wal"]) })
    expect(own.all("SELECT op FROM source_event ORDER BY seq")).toEqual([{ op: "upsert" }, { op: "tombstone" }])
    expect(filesHolding(core.paths.dbFile, "kelpwort")).toEqual([])
  })

  test("a change in a watched folder leads to a read of it", async () => {
    const folder = folderOf({ "Harbour plan.md": "# Harbour plan\n\nThe quillwort survey starts on Monday.\n" })
    const testCore = await ownTestCore({ clock: new FakeClock(Date.parse(NOW)) })
    const { client, platform } = testCore
    const own = ownConnection(testCore)
    const accountId = await connectedFolder(testCore, own, folder)
    // Until the stream's poll, ten minutes on: the read the change asks for is taken only if the watch wakes the work.
    await atRest(testCore)
    const watched = platform.folderWatch.watching()
    const runs = (): unknown[] =>
      platform.logger.records.flatMap(({ event, fields }) =>
        event === "sync_run" && fields.accountId === accountId ? [fields.inserted] : []
      )
    // Saved as its owner saves a note, and told as the system tells it: that something under the folder may have changed.
    const ferry = path.join(folder, "Ferry times.md")
    fs.writeFileSync(ferry, "# Ferry times\n\nThe first ferry to the skerry leaves at seven.\n")
    fs.utimesSync(ferry, new Date(SAVED), new Date(SAVED))
    platform.folderWatch.change(folder)

    platform.clock.advance(1_999)
    await caughtUp(testCore, own)
    const early = runs()
    platform.clock.advance(1)
    await caughtUp(testCore, own)
    const { hits } = await client.call("search.query", { query: "skerry", legs: ["keyword"] })

    expect(watched).toEqual([folder])
    // The stream's run before the change read one file, and the run the change led to read the new one.
    expect([early, runs()]).toEqual([[1], [1, 1]])
    expect(hits.map(({ url }) => url)).toEqual([pathToFileURL(ferry).href])
  })

  test("a core whose folder's watch never starts still serves", async () => {
    const folder = folderOf({ "plan.md": "# Plan\n\nThe quillwort survey starts on Monday.\n" })
    const temp = ownTempHome()
    const clock = new FakeClock(Date.parse(NOW))
    const first = await ownTestCore({ clock }, temp)
    const accountId = await connectedFolder(first, ownConnection(first), folder)
    await first.core.stop()
    await first.client.closed
    // A second core draws its ids from the same seed: on a clock that had not moved it would draw the first one's again.
    clock.advance(1_000)
    // As a folder on a disk that does not answer: the start of its watch is never answered.
    const folderWatch = new ScriptedFolderWatch()
    const answer = folderWatch.hold(folder)

    const { client } = await ownTestCore({ clock, folderWatch }, temp)
    const served = await listed(client, accountId)
    const unanswered = folderWatch.watching()
    answer()
    await client.call("health", {})

    expect(served).toMatchObject({ source: "localfs", configured: true, streams: [{ stream: "." }] })
    expect(unanswered).toEqual([])
    // It was asked for all the same, and the folder is watched once its start answers.
    expect(folderWatch.watching()).toEqual([folder])
  })

  test("a wake watches again a folder whose watch was refused", async () => {
    const folder = folderOf({ "plan.md": "# Plan\n\nThe quillwort survey starts on Monday.\n" })
    const testCore = await ownTestCore({ clock: new FakeClock(Date.parse(NOW)) })
    const { client, platform } = testCore
    platform.folderWatch.refuse(folder, "ENOENT")
    await connectedFolder(testCore, ownConnection(testCore), folder)
    const refused = platform.folderWatch.watching()

    await client.call("system.resumed", {})

    expect(refused).toEqual([])
    expect(platform.folderWatch.watching()).toEqual([folder])
  })

  test("a core that stops watches no folder", async () => {
    const folder = folderOf({ "plan.md": "# Plan\n\nThe quillwort survey starts on Monday.\n" })
    const testCore = await ownTestCore({ clock: new FakeClock(Date.parse(NOW)) })
    await connectedFolder(testCore, ownConnection(testCore), folder)
    const watched = testCore.platform.folderWatch.watching()

    await testCore.core.stop()

    expect(watched).toEqual([folder])
    expect(testCore.platform.folderWatch.watching()).toEqual([])
  })
})
