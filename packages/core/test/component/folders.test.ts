import fs from "node:fs"
import path from "node:path"
import { pathToFileURL } from "node:url"
import type { Client, MethodResult } from "@kuroko/protocol"
import { describe, expect, onTestFinished, test } from "vitest"
import { isoTime } from "../../src/ingest/encoding"
import { openDatabase, type Db } from "../../src/store/index"
import { FakeClock, type TestCore } from "../../src/testing/index"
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
})
