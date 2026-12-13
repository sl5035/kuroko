import fs from "node:fs"
import path from "node:path"
import { PROTOCOL_VERSION } from "@kuroko/protocol"
import { describe, expect, onTestFinished, test } from "vitest"
import * as z from "zod"
import packageJson from "../../package.json"
import { connectCore } from "../../src/client/index"
import { type Core, startCore, type StartCoreOptions } from "../../src/main"
import { KurokoError } from "../../src/platform/errors"
import { HomeInUseError, lockHome } from "../../src/platform/homeLock"
import type { LoopDelay } from "../../src/platform/loopDelay"
import { homePaths, type HomePaths } from "../../src/platform/paths"
import { memorySecrets, type Secrets } from "../../src/platform/secrets"
import { listenUnixSocket, SocketInUseError, SocketPathTooLongError } from "../../src/platform/unixSocket"
import { MIGRATIONS, openDatabase, readSetting, schemaVersion, writeSetting, type Db } from "../../src/store/index"
import { createTestPlatform, FakeClock, fakeLoopDelay, type TestPlatform } from "../../src/testing/index"
import {
  fileMode,
  leaveStaleSocket,
  logRecords,
  nextUncaughtException,
  ownTempHome,
  stoppedAfterTest,
  temporary,
  upgradedSocket
} from "../platform/support"
import { ownTestCore, SETTINGS_AS_NEW } from "../server/support"

const HEALTHY = {
  status: "ok",
  coreVersion: packageJson.version,
  uptimeMs: 0,
  schemaVersion: MIGRATIONS.length,
  vectorSearch: true,
  eventLoopDelayMs: { p50: 0, p99: 0 },
  jobs: { pending: 0, running: 0, failed: 0 },
  sttProvider: null,
  session: "idle",
  models: { answer: false, embedding: false },
  vectors: { embedded: 0, waiting: 0 },
  notes: { read: 0, waiting: 0, failing: 0, failure: null, unembedded: 0 },
  backups: { newestAt: null, owed: false, failed: false, secondFolder: "none" }
}

type Extras = Pick<StartCoreOptions, "vecExtensionPath" | "coreVersion">

/** Starts a core on a folder the test chose, which must lie in the temporary directory, with the test's doubles for seams. */
function start(home: string, platform: TestPlatform = createTestPlatform(), extras: Extras = {}): Promise<Core> {
  return startCore({ home: temporary(home), platform, ...extras })
}

/** A core on a folder the test chose, stopped when the test finishes. */
function startOn(home: string, platform?: TestPlatform, extras?: Extras): Promise<Core> {
  return stoppedAfterTest(start(home, platform, extras))
}

/** Whether a core, or anything else, holds the lock on the data folder at this moment. */
function isOwned(paths: HomePaths): boolean {
  try {
    lockHome(paths).release()
    return false
  } catch (err) {
    if (err instanceof HomeInUseError) return true
    throw err
  }
}

/** A connection of the test's own to a core's database file, opened the way the core opens its own. */
function openCoreDatabase(core: Core, platform: TestPlatform): Db {
  const db = openDatabase({ file: core.paths.dbFile, logger: platform.logger })
  onTestFinished(() => db.close())
  return db
}

function vector(values: number[]): Uint8Array {
  return new Uint8Array(new Float32Array(values).buffer)
}

function coreRecords(platform: TestPlatform): unknown[] {
  return platform.logger.records.filter((record) => record.scope === "core")
}

/** Secrets that cannot be listed, which a core finds out when it logs that it is ready: after its socket is listening. */
function unlistableSecrets(): Secrets {
  const names = (): never => {
    throw new KurokoError("the secrets could not be listed")
  }
  return { ...memorySecrets(), names }
}

/** A loop-delay monitor that cannot be stopped, among the last things a core closes; `attempted` resolves when the core tries. */
function unstoppableLoopDelay(): { loopDelay: LoopDelay; attempted: Promise<void> } {
  let markAttempted = (): void => {}
  const attempted = new Promise<void>((resolve) => {
    markAttempted = resolve
  })
  const stop = (): never => {
    markAttempted()
    throw new KurokoError("the monitor would not stop")
  }
  return { loopDelay: { ...fakeLoopDelay(), stop }, attempted }
}

describe("a started core", () => {
  test("serves on a socket only its owner can use, in a data folder only its owner can enter", async () => {
    const { core, home } = await ownTestCore()

    expect(core.paths).toEqual(homePaths(home))
    expect(core.socketPath).toBe(core.paths.socket)
    expect(fs.statSync(core.socketPath).isSocket()).toBe(true)
    expect(fileMode(core.socketPath)).toBe("600")
    expect([home, core.paths.runDir, core.paths.dbDir, core.paths.backupsDir, core.paths.logsDir].map(fileMode)).toEqual([
      "700",
      "700",
      "700",
      "700",
      "700"
    ])
  })

  test("keeps its database in files only their owner can read", async () => {
    const { core } = await ownTestCore()

    expect(fileMode(core.paths.dbFile)).toBe("600")
    // The write-ahead log exists while a connection is open, so its absence later shows the store was closed.
    expect(fileMode(`${core.paths.dbFile}-wal`)).toBe("600")
  })

  test("creates a data folder that does not exist yet, and resolves a folder named in a roundabout way", async () => {
    const { home } = ownTempHome()
    const fresh = path.join(home, "fresh")

    const core = await startOn(`${home}/unused/../fresh`)

    expect(core.paths).toEqual(homePaths(fresh))
    expect(fileMode(fresh)).toBe("700")
    expect(fs.statSync(core.socketPath).isSocket()).toBe(true)
  })

  test("reports over its socket the schema version and that vector search is available", async () => {
    const { client } = await ownTestCore()

    expect(await client.call("health", {})).toEqual(HEALTHY)
  })

  test("reports how long it has been up and how late its event loop runs, as its seams measure them", async () => {
    const loopDelay = fakeLoopDelay()
    const { client, platform } = await ownTestCore({ loopDelay })
    platform.clock.advance(90_061)
    loopDelay.set({ p50: 1.25, p99: 37.5 })

    expect(await client.call("health", {})).toEqual({ ...HEALTHY, uptimeMs: 90_061, eventLoopDelayMs: { p50: 1.25, p99: 37.5 } })
  })

  test("reports the version it was started as, and is degraded when it runs without the vector extension", async () => {
    const core = await startOn(ownTempHome().home, createTestPlatform(), { vecExtensionPath: null, coreVersion: "9.8.7" })
    const client = await connectCore({ socketPath: core.socketPath, client: "zebra-client" })

    expect(await client.call("health", {})).toEqual({ ...HEALTHY, status: "degraded", coreVersion: "9.8.7", vectorSearch: false })
    expect(await client.call("hello", { client: "zebra-client", protocolVersion: PROTOCOL_VERSION })).toMatchObject({
      coreVersion: "9.8.7"
    })
  })

  test("answers hello with the id of the process it runs in, which here is the test's own", async () => {
    const { core } = await ownTestCore()

    const connection = await connectCore({ socketPath: core.socketPath, client: "zebra-client" })
    onTestFinished(() => connection.close())

    expect(connection.hello).toEqual({
      protocolVersion: PROTOCOL_VERSION,
      coreVersion: packageJson.version,
      capabilities: [],
      pid: process.pid
    })
  })

  test("answers a keyword query on its database", async () => {
    const { core, platform } = await ownTestCore()
    const db = openCoreDatabase(core, platform)
    db.exec("CREATE VIRTUAL TABLE scratch_doc USING fts5(title, body, tokenize = 'porter')")
    const insert = "INSERT INTO scratch_doc (title, body) VALUES (?, ?)"
    db.run(insert, "Release checklist", "The service is deployed every Friday after the freeze")
    db.run(insert, "Lunch", "Friday lunch is pizza")
    db.run(insert, "Deploys", "We deploy on Fridays. Deploying twice is fine, and a failed deploy is repeated")

    const hits = db.all<{ title: string }>(
      "SELECT title FROM scratch_doc WHERE scratch_doc MATCH ? ORDER BY bm25(scratch_doc)",
      "deploying"
    )

    expect(hits).toEqual([{ title: "Deploys" }, { title: "Release checklist" }])
  })

  test("answers a nearest-neighbour query on its database", async () => {
    const { core, platform } = await ownTestCore()
    const db = openCoreDatabase(core, platform)
    expect(db.vectorSearch).toBe(true)
    db.exec("CREATE VIRTUAL TABLE scratch_item USING vec0(embedding float[4])")
    const insert = "INSERT INTO scratch_item (rowid, embedding) VALUES (?, ?)"
    db.run(insert, 1n, vector([1, 0, 0, 0]))
    db.run(insert, 2n, vector([0, 1, 0, 0]))
    db.run(insert, 3n, vector([0.9, 0.1, 0, 0]))

    const nearest = db.all<{ rowid: number; distance: number }>(
      "SELECT rowid, distance FROM scratch_item WHERE embedding MATCH ? AND k = ? ORDER BY distance",
      vector([1, 0, 0, 0]),
      2
    )

    expect(nearest).toEqual([
      { rowid: 1, distance: 0 },
      { rowid: 3, distance: expect.closeTo(0.1414, 4) }
    ])
  })

  test("logs one ready line, with the number of secrets it holds and none of them", async () => {
    const { platform } = await ownTestCore({ secrets: memorySecrets({ "openai.apiKey": "made-up-key", "voyage.apiKey": "made-up-key" }) })

    expect(coreRecords(platform)).toEqual([
      {
        level: "info",
        scope: "core",
        event: "ready",
        fields: {
          coreVersion: packageJson.version,
          schemaVersion: MIGRATIONS.length,
          vectorSearch: true,
          workerScript: false,
          secrets: 2,
          startMs: 0
        }
      }
    ])
    platform.logger.assertNoContent(["made-up-key", "openai.apiKey"])
  })

  test("holds the lock on its data folder, in a file beside its socket", async () => {
    const { core } = await ownTestCore()

    expect(isOwned(core.paths)).toBe(true)
    expect(fs.readdirSync(core.paths.runDir).sort()).toEqual(["core.lock", "core.sock"])
  })

  test("takes over a folder whose core died without stopping, replacing the socket file that core left", async () => {
    const { home, paths } = ownTempHome()
    await leaveStaleSocket(paths.socket)

    const core = await startOn(home)
    const client = await connectCore({ socketPath: core.socketPath, client: "zebra-client" })
    onTestFinished(() => client.close())

    expect(await client.call("health", {})).toEqual(HEALTHY)
  })
})

describe("a second core on the same data folder", () => {
  test("fails to start with an error that says a core already owns the folder, and leaves the first serving", async () => {
    const { core, client, home } = await ownTestCore()

    await expect(start(home)).rejects.toThrow(HomeInUseError)
    await expect(start(home)).rejects.toMatchObject({ message: `a running core already owns the data folder ${home}` })

    expect(await client.call("health", {})).toEqual(HEALTHY)
    const late = await connectCore({ socketPath: core.socketPath, client: "zebra-client" })
    onTestFinished(() => late.close())
    expect(await late.call("health", {})).toEqual(HEALTHY)
  })

  test("is refused before it has touched the folder: it logs nothing, and store, backups and socket stay as they were", async () => {
    const { core, home, platform } = await ownTestCore()
    const db = openCoreDatabase(core, platform)
    writeSetting(db, "meeting.language", "English")
    const before = { records: [...platform.logger.records], socket: fs.statSync(core.socketPath).ino }
    const refused = createTestPlatform()

    await expect(start(home, refused)).rejects.toThrow(HomeInUseError)

    expect(refused.logger.records).toEqual([])
    expect(platform.logger.records).toEqual(before.records)
    expect(schemaVersion(db)).toBe(MIGRATIONS.length)
    expect(readSetting(db, "meeting.language", z.string())).toBe("English")
    expect(fs.readdirSync(core.paths.backupsDir)).toEqual([])
    expect(fs.statSync(core.socketPath).ino).toBe(before.socket)
  })

  test("started at the same moment as the first: exactly one of the two starts, and that one answers", async () => {
    const { home } = ownTempHome()

    const attempts = await Promise.allSettled([stoppedAfterTest(start(home)), stoppedAfterTest(start(home))])

    const started = attempts.flatMap((attempt) => (attempt.status === "fulfilled" ? [attempt.value] : []))
    const refusals = attempts.flatMap((attempt): unknown[] => (attempt.status === "rejected" ? [attempt.reason] : []))
    expect([started.length, refusals]).toEqual([1, [expect.any(HomeInUseError)]])
    const client = await connectCore({ socketPath: homePaths(home).socket, client: "zebra-client" })
    onTestFinished(() => client.close())
    expect(await client.call("health", {})).toEqual(HEALTHY)
  })

  test("is refused, with no database made, when something that holds no lock answers on the folder's socket", async () => {
    const { home, paths } = ownTempHome()
    const squatter = await listenUnixSocket(paths.socket, () => {}, new FakeClock())
    onTestFinished(() => squatter.close())
    const platform = createTestPlatform()

    await expect(start(home, platform)).rejects.toThrow(SocketInUseError)
    await expect(start(home, platform)).rejects.toThrow(
      `something answers on ${paths.socket}: a running core already owns this data folder`
    )

    expect(fs.existsSync(paths.dbFile)).toBe(false)
    expect(platform.logger.records).toEqual([])
    expect(isOwned(paths)).toBe(false)
  })
})

describe("a core that fails to start", () => {
  test("after its socket was listening closes the socket with everything else, and leaves the folder free to start on", async () => {
    const { home, paths } = ownTempHome()
    let stops = 0
    const loopDelay = { ...fakeLoopDelay(), stop: () => void (stops += 1) }
    const platform = createTestPlatform({ loopDelay, secrets: unlistableSecrets() })

    await expect(start(home, platform)).rejects.toThrow("the secrets could not be listed")

    expect(stops).toBe(1)
    expect(fs.existsSync(paths.socket)).toBe(false)
    expect(fs.existsSync(`${paths.dbFile}-wal`)).toBe(false)
    expect(isOwned(paths)).toBe(false)
    const next = await startOn(home)
    const client = await connectCore({ socketPath: next.socketPath, client: "zebra-client" })
    onTestFinished(() => client.close())
    expect(await client.call("health", {})).toEqual(HEALTHY)
  })

  test("because its folder's path leaves no room for the socket fails before it opens the log or the store", async () => {
    const deep = path.join(ownTempHome().home, "d".repeat(90))
    const platform = createTestPlatform()

    await expect(start(deep, platform)).rejects.toThrow(SocketPathTooLongError)

    expect(platform.logger.records).toEqual([])
    expect(fs.existsSync(homePaths(deep).dbFile)).toBe(false)
    expect(isOwned(homePaths(deep))).toBe(false)
  })
})

describe("stop", () => {
  test("removes the socket file, closes the store, gives up the folder and resolves stopped", async () => {
    const { core, client, platform } = await ownTestCore()

    await core.stop()

    await expect(core.stopped).resolves.toBeUndefined()
    expect(fs.existsSync(core.socketPath)).toBe(false)
    expect(fs.existsSync(`${core.paths.dbFile}-wal`)).toBe(false)
    expect(isOwned(core.paths)).toBe(false)
    await client.closed
    await expect(connectCore({ socketPath: core.socketPath, client: "zebra-client" })).rejects.toMatchObject({ code: "ENOENT" })
    expect(coreRecords(platform)).toEqual([
      expect.objectContaining({ event: "ready" }),
      { level: "info", scope: "core", event: "stopped", fields: { uptimeMs: 0 } }
    ])
  })

  test("gives up the folder last: the lock is still held, and the store already closed, while the last seam is being closed", async () => {
    const temp = ownTempHome()
    const seen: { owned: boolean; storeOpen: boolean }[] = []
    // The loop-delay monitor is the last thing a core closes before it lets go of the folder.
    const stop = (): void => void seen.push({ owned: isOwned(temp.paths), storeOpen: fs.existsSync(`${temp.paths.dbFile}-wal`) })
    const { core } = await ownTestCore({ loopDelay: { ...fakeLoopDelay(), stop } }, temp)

    await core.stop()

    expect(seen).toEqual([{ owned: true, storeOpen: false }])
    expect(isOwned(temp.paths)).toBe(false)
  })

  test("can be called twice: each call returns the promise that stopped is, and only the first does anything", async () => {
    const { core, platform } = await ownTestCore()

    const first = core.stop()
    const second = core.stop()
    await first

    expect(first).toBe(core.stopped)
    expect(second).toBe(core.stopped)
    await expect(core.stop()).resolves.toBeUndefined()
    expect(coreRecords(platform)).toEqual([expect.objectContaining({ event: "ready" }), expect.objectContaining({ event: "stopped" })])
  })

  test("tells subscribers that the core is stopping before it closes their connections", async () => {
    const { core, client } = await ownTestCore()
    const statuses: string[] = []
    client.on("core.status", ({ status }) => statuses.push(status))
    await client.subscribe(["core.status"])

    await core.stop()
    await client.closed

    expect(statuses).toEqual(["stopping"])
  })

  test("rejects with unavailable a call that is still unanswered when the core stops", async () => {
    const { core, client } = await ownTestCore()

    const unanswered = expect(client.call("health", {})).rejects.toMatchObject({
      name: "RpcError",
      code: "unavailable",
      message: "connection closed before health call 2 got a response"
    })
    await core.stop()

    await unanswered
    await expect(client.call("health", {})).rejects.toMatchObject({ code: "unavailable" })
  })

  test("drops its connections at once, so a frame that arrives while they close is not served", async () => {
    // Answering a health call reads the loop delay, so the readings count the calls that were served.
    let readings = 0
    const loopDelay = { ...fakeLoopDelay(), p50: () => (readings += 1) }
    const { core, client, platform } = await ownTestCore({ loopDelay })

    // Sent before the stop, but still on its way when the stop drops the connection.
    const unanswered = expect(client.call("health", {})).rejects.toMatchObject({ code: "unavailable" })
    const stopping = core.stop()

    expect(platform.logger.records.filter((record) => record.event === "connection_closed")).toEqual([
      { level: "info", scope: "rpc", event: "connection_closed", fields: { connectionId: expect.any(String), connections: 0 } }
    ])
    await Promise.all([stopping, unanswered])
    expect(readings).toBe(0)
  })

  test("cuts off a client that never answers after two seconds, and keeps the folder until the store is closed", async () => {
    const { core, home, platform } = await ownTestCore()
    // It completes the handshake and then reads nothing more, as a suspended process would.
    const silent = await upgradedSocket(core.socketPath)
    silent.pause()
    const settled: string[] = []

    const stopping = core.stop().then(() => settled.push("stopped"))
    platform.clock.advance(1_999)
    // The socket file is gone by now, yet the folder is not free: the store is still open.
    await expect(start(home)).rejects.toThrow(HomeInUseError)
    const whileTheClientWasGivenTime = [fs.existsSync(core.socketPath), fs.existsSync(`${core.paths.dbFile}-wal`), [...settled]]
    platform.clock.advance(1)
    await stopping

    expect(whileTheClientWasGivenTime).toEqual([false, true, []])
    expect([fs.existsSync(`${core.paths.dbFile}-wal`), isOwned(core.paths)]).toEqual([false, false])
  })

  test("is not held up by a client whose listener throws, which hears of the stop and of its closed connection all the same", async () => {
    const { core, client } = await ownTestCore()
    const failure = new Error("the listener broke")
    const uncaught = nextUncaughtException()
    const statuses: string[] = []
    client.on("core.status", () => {
      throw failure
    })
    client.on("core.status", ({ status }) => statuses.push(status))
    await client.subscribe(["core.status"])

    await core.stop()
    await client.closed

    expect(statuses).toEqual(["stopping"])
    expect(await uncaught).toBe(failure)
    await expect(client.call("health", {})).rejects.toMatchObject({ code: "unavailable" })
  })

  test("rejects, as stopped does, when something could not be closed, having closed the rest and given up the folder", async () => {
    const { loopDelay } = unstoppableLoopDelay()
    const core = await start(ownTempHome().home, createTestPlatform({ loopDelay }))

    await expect(core.stop()).rejects.toThrow("the monitor would not stop")

    await expect(core.stopped).rejects.toThrow("the monitor would not stop")
    expect(fs.existsSync(core.socketPath)).toBe(false)
    expect(fs.existsSync(`${core.paths.dbFile}-wal`)).toBe(false)
    expect(isOwned(core.paths)).toBe(false)
  })

  test("leaves a data folder that a core can be started on again, with what was stored still there", async () => {
    const { home } = ownTempHome()
    const firstPlatform = createTestPlatform()
    const first = await startOn(home, firstPlatform)
    const written = openCoreDatabase(first, firstPlatform)
    writeSetting(written, "meeting.language", "English")
    written.close()
    await first.stop()

    const secondPlatform = createTestPlatform()
    const second = await startOn(home, secondPlatform)
    const client = await connectCore({ socketPath: second.socketPath, client: "zebra-client" })
    onTestFinished(() => client.close())

    expect(await client.call("health", {})).toEqual(HEALTHY)
    expect(readSetting(openCoreDatabase(second, secondPlatform), "meeting.language", z.string())).toBe("English")
    const migrations = (platform: TestPlatform): number =>
      platform.logger.records.filter((record) => record.event === "migration_applied").length
    expect([migrations(firstPlatform), migrations(secondPlatform)]).toEqual([MIGRATIONS.length, 0])
  })
})

describe("the shutdown method", () => {
  test("is answered, and then stops the core and resolves stopped", async () => {
    const { core, client } = await ownTestCore()

    expect(await client.call("shutdown", {})).toEqual({})
    await core.stopped

    expect(fs.existsSync(core.socketPath)).toBe(false)
    expect(fs.existsSync(`${core.paths.dbFile}-wal`)).toBe(false)
    await client.closed
    await expect(core.stop()).resolves.toBeUndefined()
  })

  test("leaves a stop that fails to whoever waits on stopped, and troubles nobody when nobody does", async () => {
    const { loopDelay, attempted } = unstoppableLoopDelay()
    const core = await start(ownTempHome().home, createTestPlatform({ loopDelay }))
    const client = await connectCore({ socketPath: core.socketPath, client: "zebra-client" })

    await client.call("shutdown", {})
    await attempted
    // One turn of the event loop: by now the stop has failed with nobody waiting, which must not count as an unhandled rejection.
    await fs.promises.stat(core.paths.home)

    await expect(core.stopped).rejects.toThrow("the monitor would not stop")
  })

  test("stops the core for every client, not only the one that asked", async () => {
    const { core, client } = await ownTestCore()
    const other = await connectCore({ socketPath: core.socketPath, client: "zebra-client" })
    const statuses: string[] = []
    other.on("core.status", ({ status }) => statuses.push(status))
    await other.subscribe(["core.status"])

    await client.call("shutdown", {})
    await other.closed

    expect(statuses).toEqual(["stopping"])
  })
})

describe("a key a core is handed", () => {
  const KEY = "made-up-quoll-key-0123456789"

  /** A core whose seams are the test's doubles except the log, which it opens in its data folder as it does outside a test. */
  function startWithItsOwnLog(home: string): Promise<Core> {
    return stoppedAfterTest(startCore({ home: temporary(home), platform: { ...createTestPlatform(), logger: undefined } }))
  }

  /** Every file under a folder, however deep. */
  function filesUnder(folder: string): string[] {
    return fs
      .readdirSync(folder, { recursive: true, encoding: "utf8" })
      .map((name) => path.join(folder, name))
      .filter((file) => fs.statSync(file).isFile())
  }

  test("is held in memory alone: no file of the data folder holds it, the log names it only, and the next core has none", async () => {
    const { home, paths } = ownTempHome()
    const first = await startWithItsOwnLog(home)
    const client = await connectCore({ socketPath: first.socketPath, client: "zebra-client" })

    await client.call("secrets.set", { name: "deepgram.apiKey", value: KEY })
    const held = await client.call("secrets.status", {})
    await first.stop()

    const files = filesUnder(home)
    expect(held.secrets.filter((secret) => secret.set)).toEqual([{ name: "deepgram.apiKey", set: true }])
    expect(files).toEqual(expect.arrayContaining([paths.dbFile, paths.coreLog]))
    expect(files.filter((file) => fs.readFileSync(file).includes(KEY))).toEqual([])
    // The same search finds the key's name, in the log and nowhere else: it reads what the files hold.
    expect(files.filter((file) => fs.readFileSync(file).includes("deepgram.apiKey"))).toEqual([paths.coreLog])
    expect(logRecords(paths.coreLog)).toContainEqual({
      t: expect.any(String),
      level: "info",
      scope: "secrets",
      event: "set",
      name: "deepgram.apiKey"
    })

    const second = await startWithItsOwnLog(home)
    const again = await connectCore({ socketPath: second.socketPath, client: "zebra-client" })
    onTestFinished(() => again.close())
    expect((await again.call("secrets.status", {})).secrets.filter((secret) => secret.set)).toEqual([])
  })
})

describe("the settings a core keeps", () => {
  const NOTES = "The okapi team is mine.\nAsk me about the ledger."

  test("are in its database: the core started next on the folder answers with what the last one was told", async () => {
    const { home } = ownTempHome()
    const firstPlatform = createTestPlatform()
    const first = await startOn(home, firstPlatform)
    const client = await connectCore({ socketPath: first.socketPath, client: "zebra-client" })
    const asNew = await client.call("settings.get", {})
    const told = await client.call("settings.set", { changes: { "answer.notes": NOTES } })
    await first.stop()

    const secondPlatform = createTestPlatform()
    const second = await startOn(home, secondPlatform)
    const again = await connectCore({ socketPath: second.socketPath, client: "zebra-client" })
    onTestFinished(() => again.close())

    expect(asNew).toEqual({ settings: SETTINGS_AS_NEW })
    expect(told).toEqual({ settings: { ...SETTINGS_AS_NEW, "answer.notes": NOTES } })
    expect(await again.call("settings.get", {})).toEqual({ settings: { ...SETTINGS_AS_NEW, "answer.notes": NOTES } })
    expect(openCoreDatabase(second, secondPlatform).all("SELECT key, value_json FROM settings")).toEqual([
      { key: "answer.notes", value_json: JSON.stringify(NOTES) }
    ])
    for (const platform of [firstPlatform, secondPlatform]) platform.logger.assertNoContent(["okapi", "ledger"])
  })

  test("tells the connections that asked to hear of it when one of them changes a setting, and which setting it was", async () => {
    const { core, client } = await ownTestCore()
    const window = await connectCore({ socketPath: core.socketPath, client: "zebra-client" })
    onTestFinished(() => window.close())
    const heard: string[][] = []
    client.on("settings.changed", ({ keys }) => heard.push(keys))
    await client.subscribe(["settings.changed"])

    await window.call("settings.update", { changes: { "answer.notes": NOTES } })
    await window.call("settings.update", { changes: { "answer.notes": NOTES } })
    // The core answers a connection in order, so by this answer the event of each change before it has arrived.
    await client.call("health", {})

    expect(heard).toEqual([["answer.notes"]])
  })
})
