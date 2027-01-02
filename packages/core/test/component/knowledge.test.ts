import fs from "node:fs"
import path from "node:path"
import type { MethodResult } from "@kuroko/protocol"
import { describe, expect, onTestFinished, test } from "vitest"
import { z } from "zod"
import { cursorSchema } from "../../src/connectors/contract"
import { appendBatch } from "../../src/ingest/append"
import { TRUNCATE_LOG_JOB, TRUNCATE_QUIET_MS } from "../../src/ingest/truncate"
import { seededRandom } from "../../src/platform/random"
import { leaseJob, openDatabase, openJob, openStore, readStream, type Db } from "../../src/store/index"
import { FakeClock, MemoryLogger, type TestCore } from "../../src/testing/index"
import { ACCOUNT, at, connect, document, issue, message, MINUTE, SECOND, TurnHoldingClock } from "../ingest/support"
import { ownTempHome } from "../platform/support"
import { clockAfter, eventLoopTurn, KEYWORD_LEGS, ownTestCore, SMALL_WORKSPACE } from "../server/support"

const OBJECT_SCHEMA = z.object({ source: z.string(), objectId: z.string() })
const QUESTION_SCHEMA = z.object({
  id: z.string(),
  kind: z.enum(["changed", "unchanged", "unanswerable"]),
  evidence: z.array(OBJECT_SCHEMA),
  previousEvidence: z.array(OBJECT_SCHEMA),
  terms: z.array(z.string()).min(1)
})
const QUESTIONS = z.array(QUESTION_SCHEMA).parse(JSON.parse(fs.readFileSync(path.join(SMALL_WORKSPACE, "questions.json"), "utf8")))
const ANSWERABLE = QUESTIONS.filter((question) => question.kind !== "unanswerable")
const UNANSWERABLE = QUESTIONS.filter((question) => question.kind === "unanswerable")

const SMALL = "fixture-small"
const DELETED_MESSAGE = "message:C01/1792587720.000000"
const EDITED_MESSAGE = "message:C01/1792492500.000000"
const TICKET = "issue:ENG-101"
const KNOWLEDGE_TABLES = ["source_account", "sync_stream", "sync_failure", "source_event", "object_head", "chunk", "job"]
// Words and titles that are in the workspace's files and in none of its identifiers, and the words the tests search for.
const WORKSPACE_TEXT = [
  "Kicking off",
  "got it from here",
  "idempotency",
  "webhook",
  "invoice",
  "kitchen",
  "badge",
  "backoff",
  "Okafor",
  "Whitlock",
  "tallybrook.example",
  "tbrandt",
  // The people's handles, all but "sam", too short for a sample, and "ines", which a record that counts lines would hold.
  "maya",
  "theo",
  "jonas",
  "whit",
  "Migrate billing to the new ledger service",
  // The project's title, which the title of the design document begins with: that sample would not find this one alone.
  "Billing migration",
  "Billing migration design",
  "Invoice PDF export",
  "Add the ledger write path",
  "read-only window",
  "retries",
  "cutover"
]

type Opened = MethodResult<"search.open">

/** A whole core that serves the development methods and has just loaded the small workspace, after all of it happened. */
async function seededCore(): Promise<TestCore & { seeded: MethodResult<"dev.seed"> }> {
  const testCore = await ownTestCore({ devMethods: true, clock: clockAfter(SMALL_WORKSPACE) })
  return { ...testCore, seeded: await testCore.client.call("dev.seed", { path: SMALL_WORKSPACE }) }
}

/**
 * Lets a core empty its database's log file of what the workspace's one deletion erased, which it does two seconds after
 * the load: nothing is queued once it has answered.
 */
async function logEmptied({ client, platform }: TestCore): Promise<void> {
  platform.clock.advance(TRUNCATE_QUIET_MS)
  await client.call("health", {})
}

/** A connection of the test's own to a running core's database, opened the way the core opens its own. */
function ownConnection({ core, platform }: TestCore): Db {
  const db = openDatabase({ file: core.paths.dbFile, logger: platform.logger })
  onTestFinished(() => db.close())
  return db
}

/** The first hits of a search, each opened. */
async function openedHits({ client }: TestCore, query: string, limit: number): Promise<Opened[]> {
  const { hits } = await client.call("search.query", { query, limit })
  return Promise.all(hits.map((hit) => client.call("search.open", { chunkId: hit.chunkId })))
}

function rowCounts(db: Db): Record<string, unknown> {
  return Object.fromEntries(
    KNOWLEDGE_TABLES.map((table) => [table, db.get<{ rows: number }>(`SELECT count(*) AS rows FROM ${table}`)?.rows])
  )
}

describe("a core that has loaded the small workspace", () => {
  test("holds every event of the workspace's files and the chunks cut from them, with nothing left to do but empty its log file", async () => {
    const testCore = await seededCore()
    const db = ownConnection(testCore)
    const lines = fs
      .readdirSync(SMALL_WORKSPACE)
      .filter((name) => name.endsWith(".jsonl"))
      .flatMap((name) =>
        fs
          .readFileSync(path.join(SMALL_WORKSPACE, name), "utf8")
          .split("\n")
          .filter((line) => line !== "")
      )

    expect(testCore.seeded).toEqual({ accountId: SMALL, streams: 6, events: lines.length, chunks: 34, rejected: 0, heldBack: 0 })
    expect(lines.length).toBeGreaterThan(50)
    expect(rowCounts(db)).toMatchObject({ source_account: 1, sync_stream: 6, source_event: lines.length, chunk: 34, job: 1 })
    // The workspace holds a deletion. What it erased is still in the database's log file, which is emptied two seconds on.
    expect(db.all("SELECT kind FROM job")).toEqual([{ kind: TRUNCATE_LOG_JOB }])
    expect(await testCore.client.call("health", {})).toMatchObject({ jobs: { pending: 1, running: 0, failed: 0 } })
    await logEmptied(testCore)
    expect(await testCore.client.call("health", {})).toMatchObject({ jobs: { pending: 0, running: 0, failed: 0 } })
  })

  test("lists the workspace as one connected account, with each of its streams read to its end", async () => {
    const { client, platform } = await seededCore()
    const now = new Date(platform.clock.now()).toISOString()

    expect(await client.call("sources.list", {})).toEqual({
      accounts: [
        {
          accountId: SMALL,
          source: "fixture",
          label: "small",
          status: "connected",
          // A loaded workspace is none of the accounts the core runs: nothing of it is chosen, checked or held, and no job reads it.
          managed: false,
          configured: false,
          containers: [],
          since: null,
          identity: null,
          checking: false,
          check: null,
          secrets: [],
          candidate: null,
          streams: ["docs", "github", "linear", "meetings", "people", "slack"].map((stream) => ({
            stream,
            lastOkAt: now,
            lastError: null,
            lagMs: null,
            nextRunAt: null,
            limitedUntil: null,
            setAside: null,
            sweepHeld: null,
            sweepFailed: null,
            reading: null
          })),
          reading: null,
          preparing: null,
          code: [],
          events: 70,
          chunks: 34,
          failures: 0
        }
      ]
    })
  })

  // The evidence of a question is what supports its answer as it stands: what states only a value since replaced is kept apart.
  test.each(ANSWERABLE)(
    "finds evidence for the answer to the question $id, as it stands now, among the first five hits for its terms",
    async ({ terms, evidence }) => {
      const testCore = await seededCore()

      const opened = await openedHits(testCore, terms.join(" "), 5)

      const cited = opened.flatMap((chunk) => chunk.spans.map((span) => ({ source: chunk.source, objectId: span.objectId })))
      expect(opened.length).toBeGreaterThan(0)
      expect(
        evidence.filter((wanted) => cited.some((found) => found.source === wanted.source && found.objectId === wanted.objectId))
      ).not.toEqual([])
    }
  )

  test("puts the task that names the migration's owner first among the hits for the owner's question", async () => {
    const testCore = await seededCore()
    const owner = QUESTIONS.find((question) => question.id === "owner")

    const [first] = await openedHits(testCore, owner?.terms.join(" ") ?? "", 1)

    expect(first?.spans.map((span) => span.objectId)).toEqual([TICKET])
    expect(first?.text).toContain("Assignee: Theo Brandt")
  })

  test.each(UNANSWERABLE.flatMap((question) => question.terms.map((term) => ({ id: question.id, term }))))(
    "finds nothing for $term, the word of the question $id that the workspace never uses",
    async ({ term }) => {
      const { client } = await seededCore()

      expect(await client.call("search.query", { query: term, limit: 50 })).toEqual({ hits: [], legs: KEYWORD_LEGS })
    }
  )

  test("covers every question of the workspace: ten that can be answered and two that cannot", () => {
    expect([ANSWERABLE.length, UNANSWERABLE.length]).toEqual([10, 2])
    expect(ANSWERABLE.every((question) => question.evidence.length > 0)).toBe(true)
  })

  test("is asked for evidence that is none of what only states a replaced value", () => {
    const stale = QUESTIONS.flatMap((question) => question.previousEvidence.map((ref) => ({ id: question.id, ...ref })))
    const both = stale.filter(({ id, source, objectId }) =>
      QUESTIONS.some(
        (question) => question.id === id && question.evidence.some((ref) => ref.source === source && ref.objectId === objectId)
      )
    )

    expect(stale.length).toBeGreaterThan(2)
    expect(both).toEqual([])
  })

  test("loaded a second time, changes no row count, writes no chunk and answers as it did the first time", async () => {
    const testCore = await seededCore()
    const db = ownConnection(testCore)
    // Every write to a chunk leaves a row here, whatever the write puts in the chunk.
    db.exec(`
      CREATE TABLE chunk_write (rowid INTEGER PRIMARY KEY, kind TEXT NOT NULL) STRICT;
      CREATE TRIGGER note_chunk_insert AFTER INSERT ON chunk BEGIN INSERT INTO chunk_write (kind) VALUES ('insert'); END;
      CREATE TRIGGER note_chunk_update AFTER UPDATE ON chunk BEGIN INSERT INTO chunk_write (kind) VALUES ('update'); END;
      CREATE TRIGGER note_chunk_delete AFTER DELETE ON chunk BEGIN INSERT INTO chunk_write (kind) VALUES ('delete'); END;
    `)
    // A minute on, the core has emptied its log file of what the first load erased, and nothing is queued.
    testCore.platform.clock.advance(MINUTE)
    await testCore.client.call("health", {})
    const before = {
      counts: rowCounts(db),
      events: db.all("SELECT * FROM source_event ORDER BY seq"),
      chunks: db.all("SELECT * FROM chunk")
    }

    const again = await testCore.client.call("dev.seed", { path: SMALL_WORKSPACE })

    expect(again).toEqual(testCore.seeded)
    expect(before.counts).toMatchObject({ job: 0 })
    expect(rowCounts(db)).toEqual(before.counts)
    expect(db.all("SELECT * FROM chunk_write")).toEqual([])
    expect(db.all("SELECT * FROM source_event ORDER BY seq")).toEqual(before.events)
    expect(db.all("SELECT * FROM chunk")).toEqual(before.chunks)
  })

  test("rebuilt from its log, has written every chunk again and holds each as it was, with the index in step and every search answered as before", async () => {
    const testCore = await seededCore()
    await logEmptied(testCore)
    const db = ownConnection(testCore)
    const searches = (): Promise<unknown[]> =>
      Promise.all(QUESTIONS.map(({ terms }) => testCore.client.call("search.query", { query: terms.join(" "), limit: 50 })))
    // Every write to a chunk leaves a row here, whatever the write puts in the chunk.
    db.exec(`
      CREATE TABLE chunk_write (rowid INTEGER PRIMARY KEY, kind TEXT NOT NULL) STRICT;
      CREATE TRIGGER note_chunk_insert AFTER INSERT ON chunk BEGIN INSERT INTO chunk_write (kind) VALUES ('insert'); END;
      CREATE TRIGGER note_chunk_update AFTER UPDATE ON chunk BEGIN INSERT INTO chunk_write (kind) VALUES ('update'); END;
      CREATE TRIGGER note_chunk_delete AFTER DELETE ON chunk BEGIN INSERT INTO chunk_write (kind) VALUES ('delete'); END;
    `)
    const before = { chunks: db.all("SELECT * FROM chunk ORDER BY rowid"), found: await searches() }

    const rebuilt = await testCore.client.call("index.rebuild", {})

    expect(rebuilt).toEqual({ accounts: [{ accountId: SMALL, units: 29, chunks: 34, failed: 0 }] })
    expect(db.all("SELECT kind, count(*) AS writes FROM chunk_write GROUP BY kind")).toEqual([{ kind: "update", writes: 34 }])
    expect(db.all("SELECT * FROM chunk ORDER BY rowid")).toEqual(before.chunks)
    expect(await searches()).toEqual(before.found)
    db.exec("INSERT INTO chunk_fts(chunk_fts, rank) VALUES ('integrity-check', 1)")
    expect(await testCore.client.call("health", {})).toMatchObject({ jobs: { pending: 0, running: 0, failed: 0 } })
    testCore.platform.logger.assertNoContent(WORKSPACE_TEXT)
  })

  test("keeps nothing of the message that was deleted: its events hold no content, no chunk holds it, and no search finds it", async () => {
    const testCore = await seededCore()
    const db = ownConnection(testCore)

    const versions = db.all("SELECT op, payload_json AS payload FROM source_event WHERE object_id = ? ORDER BY seq", DELETED_MESSAGE)
    const chunks = db.all<{ text: string; spans: string }>("SELECT text, spans_json AS spans FROM chunk")

    expect(versions).toEqual([
      { op: "upsert", payload: null },
      { op: "tombstone", payload: null }
    ])
    expect(chunks.filter((chunk) => chunk.spans.includes(DELETED_MESSAGE) || /badge|kitchen/i.test(chunk.text))).toEqual([])
    expect(await testCore.client.call("search.query", { query: "badge kitchen" })).toMatchObject({ hits: [] })
  })

  test("takes a message that could be found out of the search once its deletion is loaded, and keeps nothing of it", async () => {
    // A minute after the message was posted, and a minute before it was deleted.
    const clock = new FakeClock(Date.parse("2026-10-21T13:03:00.000Z"))
    const testCore = await ownTestCore({ devMethods: true, clock })
    const db = ownConnection(testCore)
    const holding = (): unknown[] =>
      db
        .all<{ text: string; spans: string }>("SELECT text, spans_json AS spans FROM chunk")
        .filter((chunk) => chunk.spans.includes(DELETED_MESSAGE))
    const found = async (): Promise<number> => (await testCore.client.call("search.query", { query: "badge kitchen" })).hits.length

    const early = await testCore.client.call("dev.seed", { path: SMALL_WORKSPACE })
    const whileItStood = { chunks: holding(), found: await found() }
    clock.advance(clockAfter(SMALL_WORKSPACE).now() - clock.now())
    const late = await testCore.client.call("dev.seed", { path: SMALL_WORKSPACE })

    expect(whileItStood).toEqual({
      chunks: [expect.objectContaining({ text: expect.stringContaining("left it in the kitchen") })],
      found: 1
    })
    expect(early.heldBack).toBe(70 - early.events)
    expect(late).toMatchObject({ events: 70, chunks: 34, heldBack: 0 })
    expect(holding()).toEqual([])
    expect(await found()).toBe(0)
    expect(db.all("SELECT op, payload_json AS payload FROM source_event WHERE object_id = ? ORDER BY seq", DELETED_MESSAGE)).toEqual([
      { op: "upsert", payload: null },
      { op: "tombstone", payload: null }
    ])
  })

  test("holds the message that was edited once, in its newer wording", async () => {
    const testCore = await seededCore()
    const chunks = ownConnection(testCore).all<{ id: string; spans: string }>("SELECT id, spans_json AS spans FROM chunk")

    const holding = chunks.filter((chunk) => chunk.spans.includes(EDITED_MESSAGE))
    const opened = await testCore.client.call("search.open", { chunkId: holding[0]?.id ?? "" })

    expect(holding).toHaveLength(1)
    expect(opened.text).toBe(
      "Theo Brandt (2026-10-20 10:35): The backfill dry run finished on staging: 2 invoices do not match, both of them test data."
    )
    expect(opened.spans).toEqual([{ objectId: EDITED_MESSAGE, start: 0, end: opened.text.length, current: true }])
    expect((await openedHits(testCore, "backfill dry run", 1))[0]?.text).toBe(opened.text)
    expect(await testCore.client.call("search.query", { query: "12 invoices", limit: 50 })).toMatchObject({
      hits: expect.not.arrayContaining([expect.objectContaining({ snippet: expect.stringContaining("12 invoices") })])
    })
  })

  test("marks a span as no longer current once a newer version of its object has arrived, until the chunk has been cut again", async () => {
    const testCore = await seededCore()
    const { client, platform } = testCore
    const db = ownConnection(testCore)
    const [hit] = (await client.call("search.query", { query: "ENG-101", limit: 1 })).hits
    const ticket = async (): Promise<Opened> => client.call("search.open", { chunkId: hit?.chunkId ?? "" })
    const before = await ticket()
    const newer = issue(TICKET, { key: "ENG-101", title: "Migrate billing to the new ledger service", text: "It is all done." })

    // The version arrives as a sync would bring it, on a connection the core's background work is not told of.
    const cursor = cursorSchema.parse(readStream(db, { accountId: SMALL, stream: "linear" })?.cursor)
    appendBatch(
      { db, clock: platform.clock, random: seededRandom(2) },
      {
        accountId: SMALL,
        stream: "linear",
        batch: {
          events: [{ ...newer, occurredAt: "2026-11-06T12:00:00.000Z", sourceVersion: "2026-11-06T12:00:00.000Z" }],
          cursor,
          failures: []
        },
        windowEnd: new Date(platform.clock.now()).toISOString()
      }
    )
    const stale = await ticket()
    await client.call("dev.seed", { path: SMALL_WORKSPACE })

    expect(before.spans).toEqual([{ objectId: TICKET, start: 0, end: before.text.length, current: true }])
    expect(stale).toEqual({ ...before, spans: [{ ...before.spans[0], current: false }] })
    expect(await ticket()).toMatchObject({ text: expect.stringContaining("It is all done."), spans: [{ objectId: TICKET, current: true }] })
    expect(readStream(db, { accountId: SMALL, stream: "linear" })?.cursor).toEqual(cursor)
    expect(cursor).toMatchObject({ line: 9 })
  })

  test("goes on answering other calls while it loads: the load gives way after every batch and every job", async () => {
    const clock = new TurnHoldingClock(clockAfter(SMALL_WORKSPACE).now())
    const { client } = await ownTestCore({ devMethods: true, clock })
    const load = { over: false }
    const seeding = client.call("dev.seed", { path: SMALL_WORKSPACE }).finally(() => (load.over = true))
    while (clock.waiting === 0 && !load.over) await eventLoopTurn()

    // The load waits for its turn after its first batch, and this call is answered meanwhile.
    const midway = await client.call("sources.list", {})
    const turnsHeld = clock.waiting
    while (!load.over) {
      clock.release()
      await eventLoopTurn()
    }

    expect(turnsHeld).toBe(1)
    expect(midway.accounts[0]?.events).toBeGreaterThan(0)
    expect(midway.accounts[0]?.events).toBeLessThan(70)
    expect(await seeding).toMatchObject({ events: 70, chunks: 34 })
  })

  test("writes none of the workspace's text, and none of what was searched for, to its log", async () => {
    const testCore = await seededCore()
    const { client, platform } = testCore

    for (const question of QUESTIONS) await openedHits(testCore, question.terms.join(" "), 3)
    await client.call("search.query", { query: "Who is Okafor, and what did Whitlock say about the kitchen?" })
    await client.call("search.open", { chunkId: "okapi-word" }).catch(() => {})
    await client.call("sources.list", {})
    await client.call("dev.seed", { path: SMALL_WORKSPACE })

    platform.logger.assertNoContent([...WORKSPACE_TEXT, "okapi-word"])
    expect(platform.logger.records.filter((record) => record.level === "warn" || record.level === "error")).toEqual([])
    expect(platform.logger.records.filter((record) => record.scope === "ingest")).toHaveLength(12)
  })
})

describe("a core that runs without the development methods", () => {
  test("answers dev.seed with method_not_found, as it answers a method nobody has heard of, and loads nothing", async () => {
    const { client, platform } = await ownTestCore({ clock: clockAfter(SMALL_WORKSPACE) })

    await expect(client.call("dev.seed", { path: SMALL_WORKSPACE })).rejects.toMatchObject({
      name: "RpcError",
      code: "method_not_found",
      message: "the request names a method that is not in the method table"
    })

    expect(await client.call("sources.list", {})).toEqual({ accounts: [] })
    expect(await client.call("search.query", { query: "billing migration" })).toEqual({ hits: [], legs: KEYWORD_LEGS })
    expect(platform.logger.records.filter((record) => record.scope === "ingest")).toEqual([])
  })
})

const START = Date.UTC(2026, 9, 10, 9)

describe("a load that fails part-way", () => {
  test("keeps what it had stored, and leaves what it had queued to the background work, which takes it up at once", async () => {
    const folder = path.join(ownTempHome().home, "workspace")
    fs.mkdirSync(folder)
    const lines = (events: object[]): string => events.map((event) => `${JSON.stringify(event)}\n`).join("")
    fs.writeFileSync(path.join(folder, "chat.jsonl"), lines([message("m1", { text: "The rollout starts on Monday." })]))
    fs.writeFileSync(
      path.join(folder, "tracker.jsonl"),
      lines([issue("issue-1"), issue("issue-2", { key: "ENG-143", title: "Renew the keys" })])
    )
    // A stream that cannot be read: its name is taken by a folder.
    fs.mkdirSync(path.join(folder, "zebra.jsonl"))
    const { client, platform } = await ownTestCore({ devMethods: true, clock: new FakeClock(START) })
    const jobs = async (): Promise<unknown> => (await client.call("health", {})).jobs

    await expect(client.call("dev.seed", { path: folder })).rejects.toMatchObject({
      code: "internal",
      message: "dev.seed failed inside the core"
    })
    const atOnce = await jobs()
    platform.clock.advance(0)
    await eventLoopTurn()
    const afterATurn = await jobs()
    // The facts of the two tasks are read next, one job each time the clock lets the background work go on.
    for (let job = 0; job < 2; job++) {
      platform.clock.advance(0)
      await eventLoopTurn()
    }
    const beforeTheQuietPeriodEnds = await jobs()
    platform.clock.advance(10 * SECOND)
    await eventLoopTurn()

    // The first of the two tasks was cut into chunks as soon as the load had failed; the message waits out its quiet period.
    expect([atOnce, afterATurn, beforeTheQuietPeriodEnds, await jobs()]).toEqual([
      { pending: 4, running: 0, failed: 0 },
      { pending: 3, running: 0, failed: 0 },
      { pending: 1, running: 0, failed: 0 },
      { pending: 0, running: 0, failed: 0 }
    ])
    expect(await client.call("sources.list", {})).toMatchObject({
      accounts: [
        {
          accountId: "fixture-workspace",
          streams: [
            { stream: "chat", lastError: null },
            { stream: "tracker", lastError: null },
            { stream: "zebra", lastOkAt: null, lastError: "EISDIR" }
          ],
          events: 3,
          chunks: 3
        }
      ]
    })
  })
})

describe("a core started on a data folder with work left in its queue", () => {
  /** A data folder in which an earlier run stored three objects and derived none of them; one job is still held by that run. */
  function folderWithQueuedWork() {
    const temp = ownTempHome()
    const clock = new FakeClock(START)
    const db = openStore({ paths: temp.paths, clock, logger: new MemoryLogger(), vecExtensionPath: null })
    connect(db, ACCOUNT)
    const events = [
      issue("issue-1"),
      document("doc-1", {}, { occurredAt: at(0, 1) }),
      message("m1", { text: "The rollout starts on Monday." })
    ]
    appendBatch(
      { db, clock, random: seededRandom(7) },
      { accountId: ACCOUNT, stream: "main", batch: { events, cursor: 1, failures: [] }, windowEnd: at(0) }
    )
    // The lease of a run that died: an hour is left of it.
    leaseJob(db, openJob(db, "derive", JSON.stringify([ACCOUNT, "linear", "object:issue-1"]))?.id ?? "", { until: at(60), at: at(0) })
    db.close()
    return temp
  }

  test("derives it in the background, one job each time the clock lets it go on, and reports the queue's depth meanwhile", async () => {
    const temp = folderWithQueuedWork()
    const { client, platform } = await ownTestCore({ clock: new FakeClock(START) }, temp)
    const jobs = async (): Promise<unknown> => (await client.call("health", {})).jobs
    const titles = async (): Promise<string[]> =>
      (await client.call("search.query", { query: "keys launch rollout" })).hits.map((hit) => hit.title).sort()

    const atStart = { jobs: await jobs(), titles: await titles() }
    platform.clock.advance(0)
    await eventLoopTurn()
    const afterATurn = { jobs: await jobs(), titles: await titles() }
    // The issue's facts are read next: a job that cuts no chunk.
    platform.clock.advance(0)
    await eventLoopTurn()
    platform.clock.advance(10 * SECOND - 1)
    await eventLoopTurn()
    const beforeTheQuietPeriodEnds = await jobs()
    platform.clock.advance(1)
    await eventLoopTurn()

    expect(atStart).toEqual({ jobs: { pending: 3, running: 0, failed: 0 }, titles: ["ENG-142 Rotate the signing keys"] })
    expect(afterATurn).toEqual({ jobs: { pending: 2, running: 0, failed: 0 }, titles: ["ENG-142 Rotate the signing keys", "Launch plan"] })
    expect(beforeTheQuietPeriodEnds).toEqual({ pending: 1, running: 0, failed: 0 })
    expect(await jobs()).toEqual({ pending: 0, running: 0, failed: 0 })
    expect(await titles()).toEqual(["#launch, 2026-10-10 09:00", "ENG-142 Rotate the signing keys", "Launch plan"])
    expect(platform.logger.records.filter((record) => record.scope === "jobs")).toEqual([
      { level: "info", scope: "jobs", event: "released", fields: { jobs: 1 } }
    ])
  })

  test("stops with work still queued, takes none of it once stopped, and leaves it for the next start", async () => {
    const temp = folderWithQueuedWork()
    const first = await ownTestCore({ clock: new FakeClock(START) }, { ...temp, remove: () => {} })
    await first.stop()
    // Past the time the last job was waiting for: a core that has stopped must not come back for it, its store being closed.
    first.platform.clock.advance(MINUTE)
    await eventLoopTurn()
    expect(first.platform.logger.records.filter((record) => record.level === "error")).toEqual([])

    const second = await ownTestCore({ clock: new FakeClock(START + MINUTE) }, temp)
    // Three jobs are left, two units to cut and the issue's facts to read: one runs as the core starts.
    for (let job = 0; job < 2; job++) {
      second.platform.clock.advance(0)
      await eventLoopTurn()
    }

    expect(await second.client.call("health", {})).toMatchObject({ jobs: { pending: 0, running: 0, failed: 0 } })
    expect((await second.client.call("search.query", { query: "keys launch rollout" })).hits).toHaveLength(3)
  })
})
