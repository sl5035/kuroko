import fs from "node:fs"
import path from "node:path"
import { PROTOCOL_VERSION, SOURCE_SECRET_SLOTS } from "@kuroko/protocol"
import { describe, expect, test } from "vitest"
import { createAnswerEngine } from "../../src/answer/engine"
import { CONNECTORS } from "../../src/connectors/registry"
import { createRanker } from "../../src/index/ranking"
import { createRetriever } from "../../src/index/retrieval"
import { servingExtractionModel } from "../../src/ingest/extract"
import { VERDICT_ROLE } from "../../src/ingest/verdictPrompt"
import { enqueue } from "../../src/ingest/jobs"
import { createBudget } from "../../src/models/budget"
import { CATALOG, costOf } from "../../src/models/catalog"
import { servingModel } from "../../src/models/config"
import { homePaths } from "../../src/platform/paths"
import { createBackups } from "../../src/server/backups"
import { createHandlers, type HandlerDependencies } from "../../src/server/handlers"
import { createMeetingCalendar } from "../../src/server/meetingCalendar"
import { createCoreSuggestions } from "../../src/server/suggestions"
import {
  insertManagedAccount,
  leaseJob,
  markErased,
  openJob,
  queueUnit,
  readAccount,
  readSettings,
  recordJobFailure,
  startBackupState,
  writeChunk,
  writeSettings
} from "../../src/store/index"
import { createTestPlatform, fakeLoopDelay, MemoryTimeMachine } from "../../src/testing/index"
import { upToDateOn } from "../answer/support"
import { chunkOf, embedded, openVectorBench, wordIndex } from "../index/support"
import { at, HOUR, openBench, type Bench } from "../ingest/support"
import { standInAnswers } from "../live/questions/support"
import { connectPeer, errorOf, greetedPeer, liveParts, modelsOver, serveRpc, STT_KEYS, successOf } from "./support"

const NOT_GREETED = "hello must succeed on a connection before it calls any other method"
const NO_JOBS = { pending: 0, running: 0, failed: 0 }
const NO_MODELS = { answer: false, embedding: false }
const NO_VECTORS = { embedded: 0, waiting: 0 }
const NO_READINGS = { read: 0, waiting: 0, failing: 0, failure: null, unembedded: 0 }
const NO_BACKUPS = { newestAt: null, owed: false, failed: false, secondFolder: "none" }

/**
 * The core's own handlers on a socket, over a store and seams the test controls; the core is taken to have started 250 ms in.
 * It holds the keys in `keys`, and its models are the scripted stand-ins.
 */
async function serveHandlers(overrides: Partial<HandlerDependencies> = {}, keys: Record<string, string> = {}, bench: Bench = openBench()) {
  bench.clock.advance(250)
  const loopDelay = fakeLoopDelay()
  const stops: string[] = []
  const { secrets, stt, sessionService, meetingLog, relay } = liveParts({ bench, secrets: keys })
  const { models, registry } = modelsOver(bench, [], secrets)
  const retrieve = createRetriever({ ...bench, models })
  const rank = createRanker({ ...bench, models })
  const { files, http, sockets, workers, allowList } = createTestPlatform({ clock: bench.clock, logger: bench.logger })
  const budget = createBudget({ ...bench, secrets, catalog: CATALOG, costOf })
  const suggestions = createCoreSuggestions({
    ...bench,
    answers: standInAnswers(bench.db, bench.clock),
    budget,
    publish: (event, params) => relay.publish(event, params),
    saidTo: (id) => sessionService.session.saidTo(id)
  })
  const paths = homePaths(path.dirname(path.dirname(bench.db.file)))
  // Never started, as in a core started for a command: they say how the backups of the data folder stand all the same.
  const backups = createBackups({
    ...bench,
    paths,
    timeMachine: new MemoryTimeMachine(),
    secondFolder: () => null,
    idle: () => true
  })
  const meetingCalendar = createMeetingCalendar({
    ...bench,
    standing: sessionService.standing,
    publish: (event, params) => relay.publish(event, params)
  })
  const dependencies: HandlerDependencies = {
    coreVersion: "9.8.7",
    pid: 4242,
    schemaVersion: 3,
    vectorSearch: true,
    ...bench,
    loopDelay,
    secrets,
    stt,
    sessionService,
    meetingLog,
    catalog: CATALOG,
    providers: registry,
    models,
    budget,
    retrieve,
    rank,
    extractionModel: () => servingExtractionModel(bench.db, secrets, CATALOG),
    verdictModel: () => servingModel(VERDICT_ROLE, readSettings(bench.db, bench.logger), secrets, CATALOG)?.model ?? null,
    answers: createAnswerEngine({
      ...bench,
      runner: models,
      retrieve: rank,
      bringUpToDate: upToDateOn(bench),
      sink: () => {},
      saidTo: (id) => sessionService.session.saidTo(id),
      briefFor: (id) => meetingCalendar.briefFor(id)
    }),
    suggestions,
    meetingCalendar,
    files,
    connectors: CONNECTORS,
    http,
    sockets,
    workers,
    allowList,
    knownHosts: [],
    settings: () => ({ "sources.endpoints": {} }),
    devMethods: true,
    candidates: new Map(),
    startedAt: bench.clock.monotonic(),
    backups,
    wake: () => {},
    configurationMayHaveChanged: () => {},
    secretSet: () => {},
    credentialsMayHaveChanged: () => {},
    foldersMayHaveChanged: () => {},
    stopReads: () => {},
    stopChecks: () => {},
    releaseGrant: () => {},
    resumed: () => {},
    stop: () => void stops.push("stop"),
    ...overrides
  }
  const served = await serveRpc(createHandlers(dependencies), undefined, { devMethods: true })
  relay.publish = served.rpc.publish
  return { ...served, bench, clock: bench.clock, loopDelay, secrets, stops, paths }
}

describe("hello", () => {
  test("answers with the protocol version, the core's version, its capabilities and the id of its process", async () => {
    const { socketPath } = await serveHandlers()
    const peer = await connectPeer(socketPath)

    expect(await peer.request(1, "hello", { client: "zebra-client", protocolVersion: PROTOCOL_VERSION })).toEqual(
      successOf(1, { protocolVersion: PROTOCOL_VERSION, coreVersion: "9.8.7", capabilities: [], pid: 4242 })
    )
  })

  test.each([PROTOCOL_VERSION + 1, PROTOCOL_VERSION - 1])(
    "refuses protocol version %i with version_mismatch, whose details carry both versions",
    async (protocolVersion) => {
      const { socketPath } = await serveHandlers()
      const peer = await connectPeer(socketPath)

      expect(await peer.request(1, "hello", { client: "zebra-client", protocolVersion })).toEqual(
        errorOf(1, "version_mismatch", `the client speaks protocol version ${protocolVersion}, the core ${PROTOCOL_VERSION}`, {
          details: { coreProtocolVersion: PROTOCOL_VERSION, clientProtocolVersion: protocolVersion }
        })
      )
      expect(await peer.request(2, "health", {})).toEqual(errorOf(2, "invalid_request", NOT_GREETED))
    }
  )
})

describe("health", () => {
  test("reports the core's version, its schema version and how long it has been up", async () => {
    const { socketPath, clock } = await serveHandlers()
    const peer = await greetedPeer(socketPath)
    const delay = { p50: 0, p99: 0 }
    const health = {
      status: "ok",
      coreVersion: "9.8.7",
      schemaVersion: 3,
      vectorSearch: true,
      eventLoopDelayMs: delay,
      jobs: NO_JOBS,
      sttProvider: null,
      session: "idle",
      models: NO_MODELS,
      vectors: NO_VECTORS,
      notes: NO_READINGS,
      backups: NO_BACKUPS
    }

    expect(await peer.request(1, "health", {})).toEqual(successOf(1, { ...health, uptimeMs: 0 }))
    clock.advance(1_499.6)

    expect(await peer.request(2, "health", {})).toEqual(successOf(2, { ...health, uptimeMs: 1_500 }))
  })

  test("reports the event loop's delay as the seam measures it", async () => {
    const { socketPath, loopDelay } = await serveHandlers()
    const peer = await greetedPeer(socketPath)
    loopDelay.set({ p50: 1.5, p99: 42 })

    expect(await peer.request(1, "health", {})).toMatchObject({ result: { eventLoopDelayMs: { p50: 1.5, p99: 42 } } })
  })

  test("is degraded when the store runs without vector search", async () => {
    const { socketPath } = await serveHandlers({ vectorSearch: false })
    const peer = await greetedPeer(socketPath)

    expect(await peer.request(1, "health", {})).toMatchObject({ result: { status: "degraded", vectorSearch: false } })
  })

  test("reports how many jobs wait, how many a runner holds and how many have failed for good, as the queue stands", async () => {
    const { socketPath, bench } = await serveHandlers()
    const peer = await greetedPeer(socketPath)
    for (const key of ["attic", "cellar", "shed", "loft"])
      enqueue(bench, { kind: "tidy", key, payload: {}, delayMs: key === "loft" ? HOUR : 0 })
    const idOf = (key: string): string => openJob(bench.db, "tidy", key)?.id ?? ""
    leaseJob(bench.db, idOf("cellar"), { until: at(5), at: at(0) })
    recordJobFailure(bench.db, idOf("shed"), { attempts: 5, error: "TypeError", runAt: null, at: at(0) })

    expect(await peer.request(1, "health", {})).toMatchObject({ result: { jobs: { pending: 2, running: 1, failed: 1 } } })
  })

  test("says when the newest backup in the data folder was taken, and that a fresh one is owed once something was erased", async () => {
    const { socketPath, bench, paths } = await serveHandlers()
    const peer = await greetedPeer(socketPath)
    for (const name of ["kuroko-2026-10-08T09-00-00-000Z.db", "kuroko-2026-10-09T09-00-00-000Z.db", "notes.txt"]) {
      fs.writeFileSync(path.join(paths.backupsDir, name), "")
    }
    const taken = await peer.request(1, "health", {})
    startBackupState(bench.db, at(0))
    markErased(bench.db, at(5))

    expect(taken).toMatchObject({ result: { status: "ok", backups: { ...NO_BACKUPS, newestAt: "2026-10-09T09:00:00.000Z" } } })
    expect(await peer.request(2, "health", {})).toMatchObject({
      result: { status: "ok", backups: { ...NO_BACKUPS, newestAt: "2026-10-09T09:00:00.000Z", owed: true } }
    })
  })
})

describe("health, of speech-to-text and the session", () => {
  test("names the provider a session would use: the one that has a key, AssemblyAI when both have, and none without a key", async () => {
    const named = async (keys: Record<string, string>): Promise<unknown> => {
      const peer = await greetedPeer((await serveHandlers({}, keys)).socketPath)
      return peer.request(1, "health", {})
    }

    expect(await named({})).toMatchObject({ result: { sttProvider: null } })
    expect(await named({ "deepgram.apiKey": STT_KEYS["deepgram.apiKey"] })).toMatchObject({ result: { sttProvider: "deepgram" } })
    expect(await named(STT_KEYS)).toMatchObject({ result: { sttProvider: "assemblyai" } })
  })

  test("names the provider the settings choose, and none while that one has no key, whatever key the other has", async () => {
    const { socketPath } = await serveHandlers({}, { "assemblyai.apiKey": STT_KEYS["assemblyai.apiKey"] })
    const peer = await greetedPeer(socketPath)

    await peer.request(1, "settings.set", { changes: { "stt.provider": "deepgram" } })
    const chosen = await peer.request(2, "health", {})
    await peer.request(3, "secrets.set", { name: "deepgram.apiKey", value: STT_KEYS["deepgram.apiKey"] })

    expect(chosen).toMatchObject({ result: { sttProvider: null } })
    expect(await peer.request(4, "health", {})).toMatchObject({ result: { sttProvider: "deepgram" } })
  })

  test("says where the session stands: live once one has started, paused, and idle again when it has finished", async () => {
    const { socketPath } = await serveHandlers()
    const peer = await greetedPeer(socketPath)
    const session = async (): Promise<unknown> => (await peer.request(9, "health", {})) as unknown

    const before = await session()
    await peer.request(1, "session.start", { source: "transcript" })
    const live = await session()
    await peer.request(2, "session.pause", {})
    const paused = await session()
    await peer.request(3, "session.finish", {})

    expect([before, live, paused, await session()]).toMatchObject([
      { result: { session: "idle" } },
      { result: { session: "live" } },
      { result: { session: "paused" } },
      { result: { session: "idle" } }
    ])
  })
})

describe("health, on the models", () => {
  test("says that neither a model that answers nor one that embeds is set up while the core holds no key", async () => {
    const { socketPath } = await serveHandlers()
    const peer = await greetedPeer(socketPath)

    expect(await peer.request(1, "health", {})).toMatchObject({ result: { models: NO_MODELS, vectors: NO_VECTORS } })
  })

  test("says that both are set up with the key of a provider that has both, from the moment the key is there", async () => {
    const { socketPath, secrets } = await serveHandlers()
    const peer = await greetedPeer(socketPath)
    const before = await peer.request(1, "health", {})
    secrets.set("openai.apiKey", "made-up-openai-key")

    expect(before).toMatchObject({ result: { models: NO_MODELS } })
    expect(await peer.request(2, "health", {})).toMatchObject({ result: { models: { answer: true, embedding: true } } })
  })

  test("says that a model answers and none embeds with the key of a provider that has no embedding model", async () => {
    const { socketPath } = await serveHandlers({}, { "anthropic.apiKey": "made-up-anthropic-key" })
    const peer = await greetedPeer(socketPath)

    expect(await peer.request(1, "health", {})).toMatchObject({ result: { models: { answer: true, embedding: false } } })
  })

  test("says that no model answers when the settings give the role to a provider whose key is missing, whatever other key is held", async () => {
    const { socketPath, bench } = await serveHandlers({}, { "openai.apiKey": "made-up-openai-key" })
    const peer = await greetedPeer(socketPath)
    const role = { provider: "anthropic", model: "made-up-bilby-5", effort: "low" } as const
    writeSettings(bench.db, { "models.roles": { "answer.fast": role, "answer.deep": null, classify: null, extract: null } }, bench.logger)

    expect(await peer.request(1, "health", {})).toMatchObject({ result: { models: { answer: false, embedding: true } } })
  })

  test("counts the chunks whose vector the embedding model's index holds, and those that wait for one", async () => {
    const bench = openVectorBench()
    const { socketPath } = await serveHandlers({}, { "openai.apiKey": "made-up-openai-key" }, bench)
    const peer = await greetedPeer(socketPath)
    const noIndexYet = await peer.request(1, "health", {})
    const index = wordIndex(bench.db, CATALOG.openai.embedding ?? undefined)
    for (const name of ["heron", "egret"]) embedded(bench.db, index, chunkOf(`${name} count`))
    const waiting = chunkOf("bittern count")
    writeChunk(bench.db, waiting)
    queueUnit(bench.db, index, waiting, at(0))

    expect(noIndexYet).toMatchObject({ result: { vectors: NO_VECTORS } })
    expect(await peer.request(2, "health", {})).toMatchObject({ result: { vectors: { embedded: 2, waiting: 1 } } })
  })

  test("counts no vectors of another model's index than the one in use", async () => {
    const bench = openVectorBench()
    const { socketPath } = await serveHandlers({}, { "openai.apiKey": "made-up-openai-key" }, bench)
    const peer = await greetedPeer(socketPath)
    embedded(bench.db, wordIndex(bench.db), chunkOf("heron count"))

    expect(await peer.request(1, "health", {})).toMatchObject({ result: { vectors: NO_VECTORS } })
  })
})

describe("shutdown", () => {
  test("answers first, and only then asks the core to stop, once", async () => {
    let closeAll = (): void => {}
    const stops: string[] = []
    const { socketPath, rpc } = await serveHandlers({
      stop: () => {
        stops.push("stop")
        closeAll()
      }
    })
    closeAll = () => rpc.closeAll()
    const peer = await greetedPeer(socketPath)

    // A stop that began before the answer was sent would have closed the connection without it.
    expect(await peer.request(1, "shutdown", {})).toEqual(successOf(1, {}))
    await peer.closed

    expect(stops).toEqual(["stop"])
  })

  test("does not ask the core to stop when its params are of the wrong shape", async () => {
    const { socketPath, stops } = await serveHandlers()
    const peer = await greetedPeer(socketPath)

    await peer.request(1, "shutdown", { surplus: true })
    await peer.request(2, "health", {})

    expect(stops).toEqual([])
  })
})

describe("system.resumed", () => {
  test("tells that the Mac woke, once, and answers at once", async () => {
    const wakes: string[] = []
    const { socketPath } = await serveHandlers({ resumed: () => void wakes.push("woke") })
    const peer = await greetedPeer(socketPath)

    // Nothing here moves the clock or runs a job: an answer that waited for what the wake set going would never come.
    expect(await peer.request(1, "system.resumed", {})).toEqual(successOf(1, {}))

    expect(wakes).toEqual(["woke"])
  })
})

describe("sources.remove", () => {
  test("gives up the account's grant once, after its removal is stored and before its secrets are forgotten", async () => {
    const bench = openBench()
    const accountId = "01JE0ACCT0000000000000000A"
    const config = { containers: [], since: null, options: {} }
    insertManagedAccount(bench.db, { id: accountId, source: "google", label: "google", config, status: "connected", createdAt: at(0) })
    const keys = Object.fromEntries(SOURCE_SECRET_SLOTS.google.map((slot) => [`source.${accountId}.${slot}`, `made-up-quoll-${slot}`]))
    const released: unknown[] = []
    const served = await serveHandlers(
      {
        releaseGrant({ id, source }) {
          released.push({ id, source, status: readAccount(bench.db, id)?.status, held: served.secrets.names() })
        }
      },
      keys,
      bench
    )
    const peer = await greetedPeer(served.socketPath)

    expect(await peer.request(1, "sources.remove", { accountId })).toEqual(successOf(1, {}))

    expect(released).toEqual([{ id: accountId, source: "google", status: "disconnected", held: Object.keys(keys) }])
    expect(served.secrets.names()).toEqual([])
  })
})
