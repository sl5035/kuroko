import fs from "node:fs"
import path from "node:path"
import { type DoctorCheck, JSON_RPC_SUCCESS_RESPONSE_SCHEMA, METHODS } from "@kuroko/protocol"
import { describe, expect, test } from "vitest"
import { CONNECTORS } from "../../src/connectors/registry"
import type { ProviderName } from "../../src/models/types"
import { createAllowList } from "../../src/platform/http"
import { doctorHandlers } from "../../src/server/doctor"
import type { CallContext } from "../../src/server/rpc"
import { type Db, MIGRATIONS, openDatabase, queueUnit, type SqlValue, truncateLog, writeChunk } from "../../src/store/index"
import { createTestPlatform, FakeClock, MemoryLogger, RecordedHttp, ScriptedSource } from "../../src/testing/index"
import { chunkOf, embedded, openVectorBench, wordIndex } from "../index/support"
import { at, NEVER, openBench, openTrackerBench, START, TRACKER_ACCOUNT, TurnHoldingClock, type Bench } from "../ingest/support"
import { closing, tempDir } from "../store/support"
import { eventLoopTurn, greetedPeer, liveParts, modelsOver, serveRpc, STT_KEYS } from "./support"

// The embedding model the OpenAI key gives a core whose settings choose none.
const OPENAI_EMBEDDING = { model: "text-embedding-3-small", dimensions: 512 }
// The tables whose rows SQLite keeps in pages of their own: a virtual table keeps its rows in tables of this kind.
const TABLES = "SELECT name FROM sqlite_schema WHERE type = 'table' AND rootpage > 0 ORDER BY name"
// A server whose reply tells the doctor of its clock, and what that reply's Date says: 14:00:00 on 8 December 2026.
const SERVER = "api.example.com"
const SERVER_DATE = "Tue, 08 Dec 2026 14:00:00 GMT"
const SERVER_DATE_AT = Date.UTC(2026, 11, 8, 14)

interface DoctorOptions {
  /** The model providers the core holds a made-up key for, which the doctor tries; none when omitted. */
  keys?: readonly ProviderName[]
  /** The store the doctor checks; the bench's own when omitted. */
  db?: Db
  /** What tells the doctor of servers' clocks; a double that no reply has reached when omitted. */
  http?: RecordedHttp
}

/**
 * The doctor's methods as a core builds them over a bench: with the models a bench builds, the session a core runs on the
 * bench and its speech-to-text provider, for which it holds no key, the real connectors, of which it runs no account (the
 * bench's own is a loaded workspace's), and what the options name.
 */
function doctorOn(bench: Bench, { keys = [], db = bench.db, http = unreplied(bench) }: DoctorOptions = {}) {
  const { stt, sessionService, secrets, sockets } = liveParts({ bench })
  const { files, workers } = createTestPlatform()
  // One store of keys, as a core has: the doctor finds the models' keys where the speech-to-text provider looks for its own.
  const { models, registry } = modelsOver(bench, keys, secrets)
  const sources = {
    connectors: CONNECTORS,
    secrets,
    sockets,
    files,
    workers,
    settings: () => ({ "sources.endpoints": {} })
  }
  return {
    sessionService,
    handlers: doctorHandlers({
      ...bench,
      ...sources,
      db,
      vectorSearch: db.vectorSearch,
      models,
      stt,
      sessionService,
      http,
      providers: registry
    })
  }
}

/** The doctor's method on a socket, over what `doctorOn` builds: each call of what it answers with runs the checks once. */
async function doctorOver(bench: Bench, options: DoctorOptions = {}): Promise<() => Promise<DoctorCheck[]>> {
  const { socketPath } = await serveRpc(doctorOn(bench, options).handlers)
  const peer = await greetedPeer(socketPath)
  return async () => {
    const { result } = JSON_RPC_SUCCESS_RESPONSE_SCHEMA.parse(await peer.request(1, "doctor.run", {}))
    return METHODS["doctor.run"].result.parse(result).checks
  }
}

/** A double of the HTTP seam on a bench's clock that no reply has reached: it knows nothing of any server's clock. */
function unreplied({ clock, logger }: Bench): RecordedHttp {
  return new RecordedHttp([], { allowList: createAllowList(), clock, logger })
}

/** A double of the HTTP seam on `clock` that has had one reply of the server, whose Date said `SERVER_DATE`. */
async function repliedOn(clock: FakeClock, logger: MemoryLogger): Promise<RecordedHttp> {
  const reply = { request: { method: "GET", url: `https://${SERVER}/v1` }, response: { status: 200, headers: { date: SERVER_DATE } } }
  const http = new RecordedHttp([reply], { allowList: createAllowList([SERVER]), clock, logger })
  await http.fetch(`https://${SERVER}/v1`)
  return http
}

/** Has the doctor's methods check every table once, over a socket, as the command line asks them to. */
async function checkedOver(handlers: ReturnType<typeof doctorHandlers>): Promise<DoctorCheck> {
  const { socketPath } = await serveRpc(handlers)
  const peer = await greetedPeer(socketPath)
  const { result } = JSON_RPC_SUCCESS_RESPONSE_SCHEMA.parse(await peer.request(1, "doctor.checkStore", {}))
  return METHODS["doctor.checkStore"].result.parse(result).check
}

/** What a handler is told of a call made on a connection that closes when `signal` aborts. */
function callOn(signal: AbortSignal): CallContext {
  return { connectionId: "connection-1", signal, afterResponse: () => {}, publish: () => {} }
}

/** A connection that notes the text of each statement it is given, and passes the call on to `db`. */
function noting(db: Db): { db: Db; ran: string[] } {
  const ran: string[] = []
  const noted: Db = {
    ...db,
    exec(sql: string) {
      ran.push(sql)
      db.exec(sql)
    },
    run(sql: string, ...params: SqlValue[]) {
      ran.push(sql)
      return db.run(sql, ...params)
    },
    get<T extends object>(sql: string, ...params: SqlValue[]): T | undefined {
      ran.push(sql)
      return db.get<T>(sql, ...params)
    },
    all<T extends object>(sql: string, ...params: SqlValue[]): T[] {
      ran.push(sql)
      return db.all<T>(sql, ...params)
    }
  }
  return { db: noted, ran }
}

/** The statements among those noted that had SQLite check a table. */
function quickChecks(ran: readonly string[]): string[] {
  return ran.filter((sql) => sql.startsWith("PRAGMA quick_check"))
}

/**
 * A database of its own, of the tables "a", 'q"q', "t" and "z", with the index "t_x" on "t". The first page of the table
 * or index `damaged` names is overwritten with zeros in the file while the database is closed.
 */
function damagedDatabase(damaged: string): Db {
  const file = path.join(tempDir(), "damaged.sqlite")
  const logger = new MemoryLogger()
  const db = openDatabase({ file, vecExtensionPath: null, logger })
  db.exec(`CREATE TABLE a (x); CREATE TABLE "q""q" (x); CREATE TABLE t (x TEXT); CREATE INDEX t_x ON t (x); CREATE TABLE z (x)`)
  for (let row = 0; row < 20; row++) db.run("INSERT INTO t VALUES (?)", `heron ${row}`)
  const root = db.get<{ rootpage: number }>("SELECT rootpage FROM sqlite_schema WHERE name = ?", damaged)?.rootpage
  const pageBytes = db.get<{ page_size: number }>("PRAGMA page_size")?.page_size
  if (root === undefined || pageBytes === undefined) throw new Error(`the database holds no first page of ${damaged}`)
  truncateLog(db)
  db.close()
  const opened = fs.openSync(file, "r+")
  fs.writeSync(opened, new Uint8Array(pageBytes), 0, pageBytes, (root - 1) * pageBytes)
  fs.closeSync(opened)
  return closing(openDatabase({ file, vecExtensionPath: null, logger }))
}

describe("doctor.run, on the database", () => {
  test("answers ok with its schema's version, its size and a log file of nothing while SQLite keeps none beside it", async () => {
    const bench = openBench()
    // Out of the write-ahead mode, SQLite folds its log into the database file and removes it.
    bench.db.get("PRAGMA journal_mode = DELETE")
    const run = await doctorOver(bench)

    const [store] = await run()

    expect(fs.existsSync(`${bench.db.file}-wal`)).toBe(false)
    expect(store).toEqual({
      id: "store",
      status: "ok",
      code: "store_ok",
      fields: { schemaVersion: MIGRATIONS.length, databaseBytes: fs.statSync(bench.db.file).size, logBytes: 0 }
    })
  })

  test("counts the pages still in the log file as the database's, and gives the size that file has", async () => {
    const bench = openBench()
    truncateLog(bench.db)
    writeChunk(bench.db, chunkOf(`heron ${"count ".repeat(2_000)}`))
    const run = await doctorOver(bench)
    const logged = fs.statSync(`${bench.db.file}-wal`).size
    const before = fs.statSync(bench.db.file).size

    const [store] = await run()
    truncateLog(bench.db)

    // Once the log is folded in, the file holds every page the check counted, which is more than it held while some were in the log.
    const folded = fs.statSync(bench.db.file).size
    expect(store?.fields).toEqual({ schemaVersion: MIGRATIONS.length, databaseBytes: folded, logBytes: logged })
    expect(logged).toBeGreaterThan(0)
    expect(before).toBeLessThan(folded)
  })
})

describe("doctor.run, on search by meaning", () => {
  test("says it is off when the vector extension did not load, though a key gives a model that embeds", async () => {
    const run = await doctorOver(openBench(), { keys: ["openai"] })

    const [, vectors] = await run()

    expect(vectors).toEqual({ id: "vectors", status: "warn", code: "vectors_off", fields: {} })
  })

  test.each<[string, ProviderName[]]>([
    ["no key at all", []],
    ["only the key of a provider that has no model that embeds", ["anthropic"]]
  ])("says that no model embeds while the core holds %s", async (_label, keys) => {
    const run = await doctorOver(openVectorBench(), { keys })

    const [, vectors] = await run()

    expect(vectors).toEqual({ id: "vectors", status: "warn", code: "no_embedding_model", fields: {} })
  })

  test("names the model in use and counts its chunks that have their vector and those that wait, as health does, and no other model's", async () => {
    const bench = openVectorBench()
    const run = await doctorOver(bench, { keys: ["openai"] })
    const [, noIndexYet] = await run()
    const index = wordIndex(bench.db, OPENAI_EMBEDDING)
    for (const name of ["heron", "egret"]) embedded(bench.db, index, chunkOf(`${name} count`))
    const waiting = chunkOf("bittern count")
    writeChunk(bench.db, waiting)
    queueUnit(bench.db, index, waiting, at(0))
    embedded(bench.db, wordIndex(bench.db), chunkOf("grebe count"))

    const [, counted] = await run()

    expect(noIndexYet).toEqual({
      id: "vectors",
      status: "ok",
      code: "vectors_ok",
      fields: { model: "text-embedding-3-small", embedded: 0, waiting: 0 }
    })
    expect(counted).toEqual({
      id: "vectors",
      status: "ok",
      code: "vectors_ok",
      fields: { model: "text-embedding-3-small", embedded: 2, waiting: 1 }
    })
  })
})

describe("doctor.run, on the clock", () => {
  test.each([
    [59_999, "ok", "clock_ok"],
    [60_000, "warn", "clock_off"],
    [-60_000, "warn", "clock_off"],
    [299_999, "warn", "clock_off"],
    [300_000, "fail", "clock_wrong"],
    [-300_000, "fail", "clock_wrong"]
  ] as const)("holds this Mac's clock to the server's that last told its time: %i ms ahead is %s", async (macAheadMs, status, code) => {
    const bench = openBench(new FakeClock(SERVER_DATE_AT + macAheadMs))
    const run = await doctorOver(bench, { http: await repliedOn(bench.clock, bench.logger) })

    const [, , clock] = await run()

    expect(clock).toEqual({ id: "clock", status, code, fields: { host: SERVER, macAheadMs } })
  })

  test("says that no server has told its time while no reply carried a Date", async () => {
    const run = await doctorOver(openBench())

    const [, , clock] = await run()

    expect(clock).toEqual({ id: "clock", status: "unknown", code: "no_server_time", fields: {} })
  })

  test("holds this Mac's clock to a server's time told 3,599,999 ms ago, and to none told 3,600,000 ms ago", async () => {
    const bench = openBench(new FakeClock(SERVER_DATE_AT))
    const run = await doctorOver(bench, { http: await repliedOn(bench.clock, bench.logger) })

    bench.clock.advance(3_599_999)
    const [, , lastHour] = await run()
    bench.clock.advance(1)
    const [, , older] = await run()

    expect(lastHour).toEqual({ id: "clock", status: "ok", code: "clock_ok", fields: { host: SERVER, macAheadMs: 0 } })
    expect(older).toEqual({ id: "clock", status: "unknown", code: "no_server_time", fields: {} })
  })

  test("holds this Mac's clock to no time told at a moment it has not reached, as after the clock was set back", async () => {
    const bench = openBench(new FakeClock(SERVER_DATE_AT))
    // The reply came a millisecond after the moment this Mac's clock now reads: the double took it on a clock that far ahead.
    const run = await doctorOver(bench, { http: await repliedOn(new FakeClock(SERVER_DATE_AT + 1), bench.logger) })

    const [, , clock] = await run()

    expect(clock).toEqual({ id: "clock", status: "unknown", code: "no_server_time", fields: {} })
  })
})

describe("doctor.checkStore", () => {
  test("has SQLite check each table once, one after another in the order of their names, and answers ok with how many", async () => {
    const bench = openVectorBench()
    embedded(bench.db, wordIndex(bench.db), chunkOf("heron count"))
    const { db, ran } = noting(bench.db)
    const tables = bench.db.all<{ name: string }>(TABLES)

    const check = await checkedOver(doctorOn(bench, { db }).handlers)

    expect(check).toEqual({ id: "store", status: "ok", code: "store_checked", fields: { tables: tables.length } })
    expect(quickChecks(ran)).toEqual(tables.map(({ name }) => `PRAGMA quick_check("${name}")`))
    expect(bench.logger.records.filter(({ scope }) => scope === "doctor")).toEqual([
      { level: "info", scope: "doctor", event: "checked", fields: { id: "store", status: "ok", code: "store_checked", ms: 0 } }
    ])
  })

  test.each([
    ["that SQLite cannot read, its first page overwritten with zeros", "t"],
    ["whose index SQLite finds fault with, the index's first page overwritten with zeros", "t_x"]
  ])("fails on the first table %s, names it, and checks no table after it", async (_label, damaged) => {
    const { db, ran } = noting(damagedDatabase(damaged))

    const check = await checkedOver(doctorOn(openBench(), { db }).handlers)

    expect(check).toEqual({ id: "store", status: "fail", code: "store_damaged", fields: { table: "t" } })
    expect(quickChecks(ran)).toEqual(['PRAGMA quick_check("a")', 'PRAGMA quick_check("q""q")', 'PRAGMA quick_check("t")'])
  })

  test.each(["live", "paused"] as const)(
    "says a meeting is in session, and has no table checked, while the session is %s",
    async (state) => {
      const bench = openBench()
      const { db, ran } = noting(bench.db)
      const { handlers, sessionService } = doctorOn(bench, { db })
      sessionService.session.start({ connectionId: "connection-1", keep: true, source: "transcript" })
      if (state === "paused") sessionService.session.pause()

      const check = await checkedOver(handlers)

      expect(sessionService.standing().state).toBe(state)
      expect(check).toEqual({ id: "store", status: "unknown", code: "meeting_live", fields: {} })
      expect(quickChecks(ran)).toEqual([])
    }
  )

  test("checks no table after the one under way once the caller's connection has closed, and ends as called off, unlogged", async () => {
    const clock = new TurnHoldingClock(START)
    const bench = openBench(clock)
    const { db, ran } = noting(bench.db)
    const caller = new AbortController()
    const walked = (): unknown => ({ checked: quickChecks(ran).length, waiting: clock.waiting })

    // The first table is checked at once, and the walk then waits for a turn of the event loop, which the clock holds.
    const checking = Promise.resolve(doctorOn(bench, { db }).handlers["doctor.checkStore"]({}, callOn(caller.signal)))
    const ended = checking.catch((err: unknown) => err)
    const firstTable = walked()
    caller.abort()
    clock.release()
    await eventLoopTurn()

    expect([firstTable, walked()]).toEqual([
      { checked: 1, waiting: 1 },
      { checked: 1, waiting: 0 }
    ])
    expect(await ended).toMatchObject({ code: "cancelled" })
    expect(bench.logger.records.filter(({ scope }) => scope === "doctor")).toEqual([])
  })

  test("checks no table after the one under way once a meeting has begun, and says one is in session", async () => {
    const clock = new TurnHoldingClock(START)
    const bench = openBench(clock)
    const { db, ran } = noting(bench.db)
    const { handlers, sessionService } = doctorOn(bench, { db })

    const checking = Promise.resolve(handlers["doctor.checkStore"]({}, callOn(NEVER)))
    sessionService.session.start({ connectionId: "connection-1", keep: true, source: "transcript" })
    clock.release()
    await eventLoopTurn()

    expect({ checked: quickChecks(ran).length, waiting: clock.waiting }).toEqual({ checked: 1, waiting: 0 })
    expect(await checking).toEqual({ check: { id: "store", status: "unknown", code: "meeting_live", fields: {} } })
  })
})

describe("doctor.run, on the checks that ask a provider or a source", () => {
  test("runs them side by side and logs each as it ends, then answers them after the clock: model keys, speech key, accounts", async () => {
    // The check of the tracker's account waits a second, OpenAI's listing a second and a half, and Anthropic's half a second.
    const bench = openTrackerBench(new ScriptedSource({ source: "linear" }).checking({ pauseMs: 1_000 }))
    const { stt, sessionService, sockets } = liveParts({ bench, secrets: { "deepgram.apiKey": STT_KEYS["deepgram.apiKey"] } })
    const { models, providers, registry } = modelsOver(bench, ["openai", "anthropic"], bench.seams.secrets)
    providers.openai.listReply([], [{ pauseMs: 1_500 }])
    providers.anthropic.listReply([], [{ pauseMs: 500 }])
    const handlers = doctorHandlers({ ...bench.seams, vectorSearch: false, models, stt, sessionService, providers: registry })
    const checking = Promise.resolve(handlers["doctor.run"]({}, callOn(NEVER)))
    await eventLoopTurn()
    // Each has asked, and none has an answer: the stream waits for the test to open it, the listings and the account's check for the clock.
    const atTheStart = {
      listings: [providers.openai.listings.length, providers.anthropic.listings.length],
      streams: sockets.sockets.length,
      checks: bench.tracker.calls.length
    }
    // Two seconds, half a second at a time, so that each check ends at its own moment.
    for (let halves = 0; halves < 4; halves++) {
      bench.clock.advance(500)
      await eventLoopTurn()
    }
    sockets.last().open()
    const { checks } = await checking

    expect(atTheStart).toEqual({ listings: [1, 1], streams: 1, checks: 1 })
    expect(checks.map(({ id }) => id)).toEqual([
      "store",
      "vectors",
      "clock",
      "key.openai",
      "key.anthropic",
      "key.deepgram",
      `source.${TRACKER_ACCOUNT}`
    ])
    expect(bench.logger.records.filter(({ scope }) => scope === "doctor").map(({ fields }) => fields)).toEqual([
      { id: "store", status: "ok", code: "store_ok", ms: 0 },
      { id: "vectors", status: "warn", code: "vectors_off", ms: 0 },
      { id: "key.anthropic", status: "ok", code: "key_ok", ms: 500 },
      { id: `source.${TRACKER_ACCOUNT}`, status: "ok", code: "source_ok", ms: 1_000 },
      { id: "key.openai", status: "ok", code: "key_ok", ms: 1_500 },
      { id: "key.deepgram", status: "ok", code: "key_ok", ms: 2_000 },
      { id: "clock", status: "unknown", code: "no_server_time", ms: 0 }
    ])
  })
})

describe("doctor.run, in the log", () => {
  test("logs each check once as it ends, by its id, status and code and how long it took, and nothing it found", async () => {
    const bench = openVectorBench()
    const run = await doctorOver(bench, { keys: ["openai"] })
    embedded(bench.db, wordIndex(bench.db, OPENAI_EMBEDDING), chunkOf("heron count"))
    bench.clock.advance(250)

    await run()

    expect(bench.logger.records.filter(({ scope }) => scope === "doctor")).toEqual([
      { level: "info", scope: "doctor", event: "checked", fields: { id: "store", status: "ok", code: "store_ok", ms: 0 } },
      { level: "info", scope: "doctor", event: "checked", fields: { id: "vectors", status: "ok", code: "vectors_ok", ms: 0 } },
      { level: "info", scope: "doctor", event: "checked", fields: { id: "key.openai", status: "ok", code: "key_ok", ms: 0 } },
      { level: "info", scope: "doctor", event: "checked", fields: { id: "clock", status: "unknown", code: "no_server_time", ms: 0 } }
    ])
    bench.logger.assertNoContent(["heron count", "text-embedding-3-small", "A made-up workspace", "made-up-openai-key"])
  })
})
