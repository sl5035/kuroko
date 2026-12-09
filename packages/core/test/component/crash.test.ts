import fs from "node:fs"
import path from "node:path"
import type { Client, EventParams } from "@kuroko/protocol"
import { expect, onTestFinished, test } from "vitest"
import { connectCore, type CoreConnection } from "../../src/client/index"
import type { SourceEvent } from "../../src/connectors/contract"
import { TRUNCATE_LOG_JOB } from "../../src/ingest/truncate"
import { errorCode } from "../../src/platform/errors"
import type { HomePaths } from "../../src/platform/paths"
import { openDatabase, type Db } from "../../src/store/index"
import { MemoryLogger } from "../../src/testing/index"
import { logRecords, ownTempHome, startProcess, temporary } from "../platform/support"
import { checkEnded, ownTestCore, recordedSession } from "../server/support"

type CoreProcess = ReturnType<typeof startProcess>

// Many streams of one small batch each: the core's event loop turns between two streams, so a second connection can watch
// the load advance, and the kill that follows lands among hundreds of small transactions.
const STREAMS = 200
const LINES_PER_STREAM = 30
const EVENTS = STREAMS * LINES_PER_STREAM
// The core is killed once this many events are stored: far enough into the load to leave it plenty to pick up again.
const KILL_AT = EVENTS / 3
// A smaller workspace for an account that is read in the background: two lines to a batch and five batches to a run, so each
// stream takes four runs, and a kill at a third of the events lands between two runs of a stream or in one.
const STREAMS_READ = 40
const EVENTS_READ = STREAMS_READ * LINES_PER_STREAM
const LINES_PER_BATCH = 2
const KILL_READ_AT = EVENTS_READ / 3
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

/** Writes a workspace of so many streams into a folder of the test's own and returns the folder with every event that is in it. */
function largeWorkspace(streams = STREAMS): { folder: string; events: SourceEvent[] } {
  const folder = path.join(ownTempHome().home, "workspace")
  fs.mkdirSync(folder)
  const events: SourceEvent[] = []
  for (let stream = 0; stream < streams; stream++) {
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
    // A load that brings deletions asks for the database's log file to be emptied two seconds on. A core that stops sooner
    // empties it by closing the database and leaves that one request for the next start; nothing else is left to do.
    expect(db.all("SELECT kind, status FROM job WHERE kind <> ?", TRUNCATE_LOG_JOB)).toEqual([])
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

// Starting a process twice takes seconds, and so do the hundred and sixty runs the streams are read in; longer on a busy machine.
test(
  "a core killed while it reads a fixture account in runs, and started again, holds every event once and each stream read to its end",
  { timeout: 180_000 },
  async () => {
    const { folder, events } = largeWorkspace(STREAMS_READ)
    const { home, paths } = ownTempHome()

    const first = startCoreProcess(home)
    const client = await connectWhenServing(paths, first)
    await client.subscribe(["sources.changed"])
    const options = { path: folder, batchSize: LINES_PER_BATCH }
    const { accountId } = await client.call("sources.connect", { source: "fixture", options })
    const checked = checkEnded(client, accountId)
    await client.call("sources.check", { accountId })
    const offered = (await checked).check?.answer?.containers.map((container) => container.id) ?? []
    await client.call("sources.configure", { accountId, containers: offered, since: null })
    let seen = 0
    while (seen < KILL_READ_AT) seen = await eventsStored(client)
    first.kill("SIGKILL")
    const firstEnding = { status: await ended(first), signal: first.signalCode }

    // A folder takes no credential, so the core that starts next reads on by itself.
    const second = startCoreProcess(home)
    const again = await connectWhenServing(paths, second)
    const storedAtTheStart = await eventsStored(again)
    let unread = STREAMS_READ
    while (unread > 0) {
      const { accounts } = await again.call("sources.list", {})
      unread = accounts[0]?.streams.filter((stream) => stream.lastOkAt === null).length ?? STREAMS_READ
    }
    await again.call("shutdown", {})
    const secondEnding = await ended(second)

    // The kill landed while the account was being read: some events were stored by then, and not all.
    expect(offered).toHaveLength(STREAMS_READ)
    expect(seen).toBeGreaterThanOrEqual(KILL_READ_AT)
    expect(seen).toBeLessThan(EVENTS_READ)
    expect(firstEnding).toEqual({ status: null, signal: "SIGKILL" })
    expect(storedAtTheStart).toBeGreaterThanOrEqual(seen)
    expect(secondEnding).toBe(0)

    const db = ownConnection(paths.dbFile)
    const versions = (event: { objectId: string; sourceVersion: string }): string => `${event.objectId} @ ${event.sourceVersion}`
    const stored = db.all<{ objectId: string; sourceVersion: string }>(
      "SELECT object_id AS objectId, source_version AS sourceVersion FROM source_event"
    )
    expect(stored).toHaveLength(EVENTS_READ)
    expect(stored.map(versions).sort()).toEqual(events.map(versions).sort())
    expect(
      db.all("SELECT stream, json_extract(cursor_json, '$.line') AS linesRead, last_error AS lastError FROM sync_stream ORDER BY stream")
    ).toEqual(
      Array.from({ length: STREAMS_READ }, (_, stream) => ({ stream: streamName(stream), linesRead: LINES_PER_STREAM, lastError: null }))
    )
    expect(db.all("SELECT kind, status FROM job WHERE status = 'failed'")).toEqual([])
    expect(db.all("PRAGMA integrity_check")).toEqual([{ integrity_check: "ok" }])
  }
)

/** Resolves with the lines a core has told of as stored, once there are so many of them. */
function linesStored(client: Client, count: number): Promise<EventParams<"session.transcript">[]> {
  return new Promise((resolve) => {
    const stored: EventParams<"session.transcript">[] = []
    client.on("session.transcript", (line) => {
      if (line.final && stored.push(line) === count) resolve(stored)
    })
  })
}

// Starting a process twice takes seconds, and the microphone's lines are stored a second after they are heard.
test(
  "a core killed in the middle of a meeting holds every line it had stored, once each, and the meeting is carried on in after the next start",
  { timeout: 120_000 },
  async () => {
    const recording = recordedSession().map(({ atMs: _atMs, ...event }) => event)
    // The recording's first half ends with the echo of the other side, its second begins with the question after it.
    const [firstHalf, secondHalf] = [recording.slice(0, 22), recording.slice(22)]
    const finals = (events: typeof recording): string[] => events.filter((event) => event.kind === "final").map((event) => event.text)
    const { home, paths } = ownTempHome()

    const first = startCoreProcess(home)
    const client = await connectWhenServing(paths, first)
    await client.subscribe(["session.transcript"])
    const told = linesStored(client, finals(firstHalf).length)
    const { meetingId } = await client.call("session.start", { title: "Cutover check-in", source: "transcript" })
    for (const event of firstHalf) await client.call("session.transcriptEvent", event)
    // The core holds a line of the microphone for its echo filter before it stores it, so the test waits to be told of each.
    const toldBeforeTheKill = await told
    const before = await client.call("meetings.get", { meetingId })
    first.kill("SIGKILL")
    const firstEnding = { status: await ended(first), signal: first.signalCode }

    const second = startCoreProcess(home)
    const again = await connectWhenServing(paths, second)
    const afterTheKill = await again.call("meetings.get", { meetingId })
    const carriedOn = await again.call("session.start", { source: "transcript", continues: meetingId })
    for (const event of secondHalf) await again.call("session.transcriptEvent", event)
    const finished = await again.call("session.finish", {})
    const whole = await again.call("meetings.get", { meetingId })
    await again.call("shutdown", {})
    const secondEnding = await ended(second)

    expect(firstEnding).toEqual({ status: null, signal: "SIGKILL" })
    expect(secondEnding).toBe(0)
    // Every line the first core had told of was stored, and the core started next holds each of them once, as it was.
    expect(before.meeting).toMatchObject({ status: "live", lines: 6 })
    // Their numbers follow the order they were said in, though each line of the microphone was stored after the line that answered it.
    expect(before.lines.map((line) => line.text)).toEqual(finals(firstHalf))
    const byNumber = toldBeforeTheKill.toSorted((first, second) => (first.seq ?? 0) - (second.seq ?? 0))
    expect(byNumber.map(({ seq, text, echo }) => ({ seq, text, echo }))).toEqual(
      before.lines.map(({ seq, text, echo }) => ({ seq, text, echo }))
    )
    expect(before.lines.filter((line) => line.echo).map((line) => line.channel)).toEqual(["microphone"])
    expect(afterTheKill).toEqual({ meeting: { ...before.meeting, status: "interrupted" }, lines: before.lines })

    // The session that carries the meeting on puts its lines after the ones the meeting held, in number and in time.
    expect(carriedOn).toEqual({ meetingId })
    expect(finished).toEqual({ meetingId, lines: 11 })
    expect(whole.meeting).toMatchObject({ title: "Cutover check-in", status: "finished", lines: 11 })
    expect(whole.lines.slice(0, 6)).toEqual(before.lines)
    expect(whole.lines.map((line) => line.seq)).toEqual([1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11])
    const heldTo = Math.max(...before.lines.map((line) => line.endMs))
    const recorded = new Map(secondHalf.map((event) => [event.text, event]))
    expect(whole.lines.slice(6).map((line) => line.text)).toEqual(finals(secondHalf))
    for (const line of whole.lines.slice(6)) {
      expect([line.startMs, line.endMs]).toEqual([
        heldTo + (recorded.get(line.text)?.startMs ?? 0),
        heldTo + (recorded.get(line.text)?.endMs ?? 0)
      ])
      expect(line.startMs).toBeGreaterThan(heldTo)
    }

    // The log holds each line that is no echo once, and the core's own log none of what was said.
    const db = ownConnection(paths.dbFile)
    expect(db.all("SELECT object_id AS objectId FROM source_event WHERE source = 'meeting' AND op = 'upsert' ORDER BY object_id")).toEqual(
      whole.lines
        .filter((line) => !line.echo)
        .map((line) => ({ objectId: `transcript_segment:${meetingId}/${line.seq}` }))
        .sort((a, b) => (a.objectId < b.objectId ? -1 : 1))
    )
    expect(db.all("PRAGMA integrity_check")).toEqual([{ integrity_check: "ok" }])
    const logged = JSON.stringify(logRecords(paths.coreLog)).toLowerCase()
    for (const words of [...finals(recording), "cutover", "dual-write", "backfill", "whitlock", "checklist"]) {
      expect(logged).not.toContain(words.toLowerCase())
    }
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
