import fs from "node:fs"
import path from "node:path"
import type { Client } from "@kuroko/protocol"
import { expect, onTestFinished, test } from "vitest"
import { connectCore, type CoreConnection } from "../../src/client/index"
import type { SourceEvent } from "../../src/connectors/contract"
import { errorCode } from "../../src/platform/errors"
import type { HomePaths } from "../../src/platform/paths"
import { openDatabase, type Db } from "../../src/store/index"
import { MemoryLogger } from "../../src/testing/index"
import { ownTempHome, startProcess, temporary } from "../platform/support"
import { ownTestCore } from "../server/support"

type CoreProcess = ReturnType<typeof startProcess>

// Many streams of one small batch each: the core's event loop turns between two streams, so a second connection can watch
// the load advance, and the kill that follows lands among hundreds of small transactions.
const STREAMS = 200
const LINES_PER_STREAM = 30
const EVENTS = STREAMS * LINES_PER_STREAM
// The core is killed once this many events are stored: far enough into the load to leave it plenty to pick up again.
const KILL_AT = EVENTS / 3
// Years before whatever the real clock of the core's process reads, so that every event lies inside the window of a sync.
const FIRST_MOMENT = Date.UTC(2020, 0, 6, 9)
const MINUTE = 60_000

function streamName(stream: number): string {
  return `channel-${String(stream).padStart(3, "0")}`
}

/** One made-up message of a stream's channel, or a later version of it. */
function note(stream: number, line: number, change: { text?: string; parentLine?: number; secondsLater?: number } = {}): SourceEvent {
  const createdAt = new Date(FIRST_MOMENT + line * MINUTE).toISOString()
  const occurredAt = new Date(FIRST_MOMENT + line * MINUTE + (change.secondsLater ?? 0) * 1000).toISOString()
  return {
    source: "slack",
    kind: "message",
    objectId: `note-${stream}-${line}`,
    sourceVersion: occurredAt,
    op: "upsert",
    via: "backfill",
    occurredAt,
    actorRef: "robin",
    visibility: "public",
    payload: {
      url: null,
      createdAt,
      authorName: "Robin Sample",
      containerId: `C${stream}`,
      containerName: streamName(stream),
      parentId: change.parentLine === undefined ? null : `note-${stream}-${change.parentLine}`,
      text: change.text ?? `Made-up note ${line} of channel ${stream}: the heron count stood at ${line * 7 + stream}.`
    }
  }
}

/** One made-up task. Unlike a message it is cut into chunks without a quiet period, so its job is due the moment it is stored. */
function task(stream: number, line: number): SourceEvent {
  const occurredAt = new Date(FIRST_MOMENT + line * MINUTE).toISOString()
  return {
    source: "linear",
    kind: "issue",
    objectId: `task-${stream}`,
    sourceVersion: occurredAt,
    op: "upsert",
    via: "backfill",
    occurredAt,
    actorRef: "robin",
    visibility: "public",
    payload: {
      url: null,
      createdAt: occurredAt,
      authorName: "Robin Sample",
      key: `HERON-${stream}`,
      title: `Count the herons of channel ${stream}`,
      text: "A made-up task.",
      containerId: null,
      fields: { status: "Todo" },
      changes: []
    }
  }
}

/**
 * The lines of one stream. Most are new messages a minute apart; two answer an earlier one, one is a later version of
 * the one before, one is a task, and the last deletes the first: a load has threads, an edit and a deletion to get right.
 */
function streamEvents(stream: number): SourceEvent[] {
  return Array.from({ length: LINES_PER_STREAM }, (_, line): SourceEvent => {
    if (line === LINES_PER_STREAM - 1) {
      const occurredAt = new Date(FIRST_MOMENT + line * MINUTE).toISOString()
      return { ...note(stream, 0), sourceVersion: occurredAt, occurredAt, op: "tombstone", payload: null }
    }
    if (line === 10) return task(stream, line)
    if (line === 20) return note(stream, line - 1, { text: `Made-up note ${line - 1} of channel ${stream}, corrected.`, secondsLater: 90 })
    if (line % 10 === 5) return note(stream, line, { parentLine: line - 2 })
    return note(stream, line)
  })
}

/** Writes the large workspace into a folder of the test's own and returns the folder with every event that is in it. */
function largeWorkspace(): { folder: string; events: SourceEvent[] } {
  const folder = path.join(ownTempHome().home, "workspace")
  fs.mkdirSync(folder)
  const events: SourceEvent[] = []
  for (let stream = 0; stream < STREAMS; stream++) {
    const lines = streamEvents(stream)
    fs.writeFileSync(path.join(folder, `${streamName(stream)}.jsonl`), lines.map((event) => `${JSON.stringify(event)}\n`).join(""))
    events.push(...lines)
  }
  return { folder, events }
}

/**
 * Starts a core that serves the development methods as a process of its own, on a folder inside the temporary directory.
 * It is the core's entry, started so that it also ends when this test's process does.
 */
function startCoreProcess(home: string): CoreProcess {
  return startProcess("test/component/core-process.ts", ["--home", temporary(home), "--dev"])
}

/** Resolves once the process has ended, with its exit status, or null when a signal ended it. */
function ended(child: CoreProcess): Promise<number | null> {
  return new Promise((resolve) => {
    if (child.exitCode !== null || child.signalCode !== null) resolve(child.exitCode)
    else child.once("close", (status) => resolve(status))
  })
}

/** Connects once the core's process serves its socket: accepting a connection is how a core says that it is ready. */
async function connectWhenServing(paths: HomePaths, child: CoreProcess): Promise<CoreConnection> {
  for (;;) {
    try {
      const client = await connectCore({ socketPath: paths.socket, client: "zebra-client" })
      onTestFinished(() => client.close())
      return client
    } catch (err) {
      // No socket yet, or the one a dead core left: the process is still starting, unless it has given up.
      if (errorCode(err) !== "ENOENT" && errorCode(err) !== "ECONNREFUSED") throw err
      if (child.exitCode !== null)
        throw new Error(`the core's process ended with status ${child.exitCode} before it served`, { cause: err })
    }
  }
}

/** How many events of the workspace the core holds at this moment. */
async function eventsStored(client: Client): Promise<number> {
  const { accounts } = await client.call("sources.list", {})
  return accounts[0]?.events ?? 0
}

function ownConnection(file: string): Db {
  const db = openDatabase({ file, vecExtensionPath: null, logger: new MemoryLogger() })
  onTestFinished(() => db.close())
  return db
}

function chunksOf(db: Db): unknown[] {
  return db.all("SELECT id, text_hash, title, ordinal FROM chunk ORDER BY id")
}

// Starting a process three times and loading several thousand events twice takes seconds, and longer on a busy machine.
test(
  "a core killed while it loads a large workspace, started again and asked to load it again, holds what an undisturbed load gives",
  { timeout: 180_000 },
  async () => {
    const { folder, events } = largeWorkspace()
    const { home, paths } = ownTempHome()

    const first = startCoreProcess(home)
    const seeder = await connectWhenServing(paths, first)
    const watcher = await connectWhenServing(paths, first)
    const load: { outcome?: "answered" | "cut off" } = {}
    const seeding = seeder.call("dev.seed", { path: folder }).then(
      () => (load.outcome = "answered"),
      () => (load.outcome = "cut off")
    )
    let seen = 0
    while (seen < KILL_AT && load.outcome === undefined) seen = await eventsStored(watcher)
    first.kill("SIGKILL")
    const firstEnding = { status: await ended(first), signal: first.signalCode, seeding: await seeding }

    const second = startCoreProcess(home)
    const client = await connectWhenServing(paths, second)
    const storedBeforeTheSecondLoad = await eventsStored(client)
    const loaded = await client.call("dev.seed", { path: folder })
    await client.call("shutdown", {})
    const secondEnding = await ended(second)

    // The kill landed while the load was under way: some events were stored by then, and not all.
    expect(seen).toBeGreaterThanOrEqual(KILL_AT)
    expect(seen).toBeLessThan(EVENTS)
    expect(firstEnding).toEqual({ status: null, signal: "SIGKILL", seeding: "cut off" })
    expect(storedBeforeTheSecondLoad).toBeGreaterThanOrEqual(seen)
    expect(secondEnding).toBe(0)

    const db = ownConnection(paths.dbFile)
    const versions = (event: { objectId: string; sourceVersion: string }): string => `${event.objectId} @ ${event.sourceVersion}`
    const stored = db.all<{ objectId: string; sourceVersion: string }>(
      "SELECT object_id AS objectId, source_version AS sourceVersion FROM source_event"
    )
    expect(loaded).toMatchObject({ accountId: "fixture-workspace", streams: STREAMS, events: EVENTS })
    expect(stored).toHaveLength(EVENTS)
    expect(stored.map(versions).sort()).toEqual(events.map(versions).sort())
    expect(
      db.all("SELECT stream, json_extract(cursor_json, '$.line') AS linesRead, last_error AS lastError FROM sync_stream ORDER BY stream")
    ).toEqual(
      Array.from({ length: STREAMS }, (_, stream) => ({ stream: streamName(stream), linesRead: LINES_PER_STREAM, lastError: null }))
    )
    expect(db.all("SELECT status, count(*) AS jobs FROM job GROUP BY status")).toEqual([])
    db.exec("INSERT INTO chunk_fts(chunk_fts, rank) VALUES ('integrity-check', 1)")
    expect(db.all("PRAGMA integrity_check")).toEqual([{ integrity_check: "ok" }])

    const undisturbed = await ownTestCore({ devMethods: true })
    const reference = await undisturbed.client.call("dev.seed", { path: folder })
    const expected = chunksOf(ownConnection(undisturbed.core.paths.dbFile))
    expect(loaded).toEqual(reference)
    expect(expected.length).toBeGreaterThan(STREAMS * 3)
    expect(chunksOf(db)).toEqual(expected)
  }
)

// Starting a process takes a moment, and on a busy machine longer than a test usually gets.
test(
  "a core started as a process for a test ends when the test's end of its input closes, as when the test's process dies",
  { timeout: 60_000 },
  async () => {
    const { home, paths } = ownTempHome()
    const core = startCoreProcess(home)
    const client = await connectWhenServing(paths, core)
    const health = await client.call("health", {})

    // What the system does to the core's input when the process that started it is gone.
    core.stdin.end()

    expect(health).toMatchObject({ status: "ok" })
    expect(await ended(core)).toBe(1)
    await expect(client.closed).resolves.toBeUndefined()
  }
)

// Starting a process takes a moment, and on a busy machine longer than a test usually gets.
test("a core run as a process of its own answers hello with the id of that process", { timeout: 60_000 }, async () => {
  const { home, paths } = ownTempHome()
  const core = startCoreProcess(home)
  const client = await connectWhenServing(paths, core)

  await client.call("shutdown", {})

  expect(client.hello.pid).toBe(core.pid)
  expect(client.hello.pid).not.toBe(process.pid)
  expect(await ended(core)).toBe(0)
})
