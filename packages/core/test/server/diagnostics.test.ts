import fs from "node:fs"
import { JSON_RPC_SUCCESS_RESPONSE_SCHEMA, type MethodResult, METHODS, type Settings } from "@kuroko/protocol"
import { describe, expect, test } from "vitest"
import type { ProviderName } from "../../src/models/types"
import { createAllowList } from "../../src/platform/http"
import { memorySecrets } from "../../src/platform/secrets"
import { diagnosticsHandlers } from "../../src/server/diagnostics"
import { accountFacts, databaseFacts } from "../../src/store/diagnostics"
import {
  insertJob,
  insertModelCall,
  insertSttUsage,
  type ModelCall,
  queueUnit,
  saveLimit,
  type SttUsage,
  truncateLog,
  writeChunk,
  writeSettings
} from "../../src/store/index"
import { FakeClock, type TestCore } from "../../src/testing/index"
import { chunkOf, embedded, openVectorBench, wordIndex } from "../index/support"
import { ACCOUNT, at, openBench, type Bench } from "../ingest/support"
import { clockAfter, eventLoopTurn, greetedPeer, modelsOver, ownTestCore, serveRpc, SETTINGS_AS_NEW, SMALL_WORKSPACE } from "./support"

type Report = MethodResult<"diagnostics.report">

// The hosts Kuroko's own tables name in these tests: two model providers', a speech-to-text provider's and a source's.
const KNOWN_HOSTS = ["api.openai.com", "api.anthropic.com", "api.deepgram.com", "api.github.com"]
// When the report is asked for, the moment seven days of 86,400,000 ms before that, and the millisecond before it.
const NOW = Date.UTC(2026, 11, 8, 14)
const SEVEN_DAYS_BEFORE = "2026-12-01T14:00:00.000Z"
const JUST_BEFORE = "2026-12-01T13:59:59.999Z"
// The embedding model the OpenAI key gives a core whose settings choose none.
const OPENAI_EMBEDDING = { model: "text-embedding-3-small", dimensions: 512 }
const KEYS = { "openai.apiKey": "made-up-openai-key-0123456789", "anthropic.apiKey": "made-up-anthropic-key-0123456789" }
const NOTES = "The okapi team is mine."
const OWN_TERMS = ["Tallybrook", "Quillmere"]
// Every setting the report holds something of, changed, each address to another host than any of the others.
const CHANGED: Settings = {
  ...SETTINGS_AS_NEW,
  "answer.notes": NOTES,
  "answer.withdraw": true,
  "stt.provider": "deepgram",
  "stt.endpoints": { deepgram: "wss://listener.example/v1/listen", assemblyai: "ws://localhost:8765/v3/ws" },
  "stt.keyterms": true,
  "stt.ownTerms": OWN_TERMS,
  "stt.blockedTerms": ["Project Heron"],
  "models.roles": {
    "answer.fast": { provider: "anthropic", model: "made-up-wombat-2", effort: "low" },
    "answer.deep": null,
    classify: null,
    extract: null
  },
  "models.embedding": { provider: "openai", model: "made-up-numbat-embedding", dimensions: 256 },
  "models.endpoints": { openai: "https://proxy.example/v1", anthropic: "https://gateway.example/v1" },
  "sources.endpoints": { github: "http://127.0.0.1:4010" }
}
// What none of the settings above may be seen by in a report: their texts, and the hosts of their addresses.
const SETTINGS_TEXT = [
  "okapi",
  ...OWN_TERMS,
  "Project Heron",
  "listener.example",
  "localhost",
  "proxy.example",
  "gateway.example",
  "127.0.0.1"
]

interface ReportOptions {
  /** The hosts the core may reach; none when omitted. */
  allowed?: string[]
  /** The hosts of Kuroko's own tables; `KNOWN_HOSTS` when omitted. */
  known?: string[]
  /** The providers the models hold a made-up key for; none when omitted. */
  keys?: readonly ProviderName[]
}

/**
 * The report's method on a socket, over a bench and the models a bench builds, with `KNOWN_HOSTS` as the hosts of Kuroko's
 * own tables unless the test says: each call of what it answers with asks for the report once.
 */
async function reportOver(
  bench: Bench,
  { allowed = [], known = KNOWN_HOSTS, keys = [] }: ReportOptions = {}
): Promise<() => Promise<Report>> {
  const { models } = modelsOver(bench, keys)
  const handlers = diagnosticsHandlers({ ...bench, models, allowList: createAllowList(allowed), knownHosts: known })
  const { socketPath } = await serveRpc(handlers)
  const peer = await greetedPeer(socketPath)
  return async () => {
    const { result } = JSON_RPC_SUCCESS_RESPONSE_SCHEMA.parse(await peer.request(1, "diagnostics.report", {}))
    return METHODS["diagnostics.report"].result.parse(result)
  }
}

/** A call that went well, to a made-up model, made as the report is asked for; `fields` says what is otherwise. */
function call(fields: Partial<ModelCall>): ModelCall {
  return {
    id: "call-1",
    role: "answer.fast",
    provider: "openai",
    model: "made-up-wombat-2",
    inputTokens: 1_000,
    cachedTokens: 0,
    outputTokens: 50,
    costUsd: 0.003,
    firstTokenMs: 300,
    totalMs: 900,
    outcome: "ok",
    errorCode: null,
    at: "2026-12-08T13:00:00.000Z",
    purposeRef: null,
    budget: "asked",
    ...fields
  }
}

/** A stream of a meeting's system audio that is closed; `fields` says what is otherwise. */
function stream(fields: Partial<SttUsage>): SttUsage {
  return {
    id: "stream-1",
    meetingId: null,
    channel: "system",
    provider: "deepgram",
    model: "nova-3",
    openedAt: "2026-12-08T13:00:00.000Z",
    openMs: 60_000,
    audioMs: 45_000,
    keyterms: false,
    costUsd: 0.0036,
    closed: true,
    ...fields
  }
}

/** Fails when the report, written as JSON, holds one of the words in any letter case. */
function expectNoneIn(report: Report, words: readonly string[]): void {
  const written = JSON.stringify(report).toLowerCase()
  for (const word of words) expect(written, word).not.toContain(word.toLowerCase())
}

/** A whole core that has loaded the small workspace, holding the keys it is given. */
async function loadedCore(secrets: Record<string, string> = {}): Promise<TestCore> {
  const testCore = await ownTestCore({ devMethods: true, clock: clockAfter(SMALL_WORKSPACE), secrets: memorySecrets(secrets) })
  await testCore.client.call("dev.seed", { path: SMALL_WORKSPACE })
  return testCore
}

/** Asks a question and waits for OpenAI's stand-in to have been sent the request that answers it. */
async function asked({ client, providers }: TestCore): Promise<void> {
  const sent = providers.openai.requests.length
  providers.openai.reply(["NOT_RECORDED\n"])
  await client.call("answer.ask", { question: "Who owns the billing migration now?" })
  for (let turns = 0; turns < 500 && providers.openai.requests.length === sent; turns++) await eventLoopTurn()
  expect(providers.openai.requests).toHaveLength(sent + 1)
}

describe("diagnostics.report, over a store", () => {
  test("gives the store's facts, with the size of the log file SQLite keeps beside the database", async () => {
    const bench = openBench()
    truncateLog(bench.db)
    writeChunk(bench.db, chunkOf(`heron ${"count ".repeat(2_000)}`))
    const report = await reportOver(bench)

    const { store } = await report()

    expect(store).toEqual({ ...databaseFacts(bench.db), logBytes: fs.statSync(`${bench.db.file}-wal`).size })
    expect(store.logBytes).toBeGreaterThan(0)
  })

  test("counts the model calls and the streams of seven days: those of 604,800,000 ms before now, and none of a millisecond earlier", async () => {
    const bench = openBench(new FakeClock(NOW))
    insertModelCall(bench.db, call({ id: "call-1", model: "made-up-wombat-2", at: SEVEN_DAYS_BEFORE }))
    insertModelCall(bench.db, call({ id: "call-2", model: "made-up-quoll-1", at: JUST_BEFORE }))
    insertSttUsage(bench.db, stream({ id: "stream-1", provider: "deepgram", openedAt: SEVEN_DAYS_BEFORE }))
    insertSttUsage(bench.db, stream({ id: "stream-2", provider: "assemblyai", openedAt: JUST_BEFORE }))
    const report = await reportOver(bench)

    const { modelCalls, speech } = await report()

    expect(modelCalls.map(({ day, model, calls }) => ({ day, model, calls }))).toEqual([
      { day: "2026-12-01", model: "made-up-wombat-2", calls: 1 }
    ])
    expect(speech.map(({ day, provider, streams }) => ({ day, provider, streams }))).toEqual([
      { day: "2026-12-01", provider: "deepgram", streams: 1 }
    ])
  })

  test("gives the jobs that are not done and every account as the store has them now: a limit that ended a minute ago holds no more", async () => {
    const bench = openBench(new FakeClock(NOW))
    insertJob(bench.db, { id: "job-1", kind: "embed", key: "chunk-1", payload: {}, runAt: SEVEN_DAYS_BEFORE, at: SEVEN_DAYS_BEFORE })
    saveLimit(bench.db, { accountId: ACCOUNT, resource: null, until: "2026-12-08T13:59:00.000Z", at: SEVEN_DAYS_BEFORE })
    const report = await reportOver(bench)

    const { jobs, accounts } = await report()

    expect(jobs).toEqual([{ kind: "embed", status: "pending", count: 1, oldestRunAt: SEVEN_DAYS_BEFORE, errors: {} }])
    expect(accounts).toEqual(accountFacts(bench.db, "2026-12-08T14:00:00.000Z"))
    expect(accounts.map(({ name, limitedUntil }) => ({ name, limitedUntil }))).toEqual([{ name: "fixture 1", limitedUntil: null }])
  })

  test("names the hosts of Kuroko's own tables that the core may reach, sorted, and counts the others without naming them", async () => {
    const report = await reportOver(openBench(), { allowed: ["api.openai.com", "proxy.example", "api.deepgram.com", "localhost:4010"] })

    const found = await report()

    expect({ hosts: found.hosts, otherHosts: found.otherHosts }).toEqual({ hosts: ["api.deepgram.com", "api.openai.com"], otherHosts: 2 })
    expectNoneIn(found, ["proxy.example", "localhost"])
  })

  // The core's log may name a host it reached before it stopped last: the shell tells Kuroko's own from the rest by this list.
  test("names every host of Kuroko's own tables, sorted and once, those the core may not reach now among them", async () => {
    const report = await reportOver(openBench(), {
      allowed: ["api.openai.com", "proxy.example"],
      known: [...KNOWN_HOSTS, "api.openai.com"]
    })

    const { knownHosts } = await report()

    expect(knownHosts).toEqual(["api.anthropic.com", "api.deepgram.com", "api.github.com", "api.openai.com"])
  })

  test("names the embedding model in use with its vectors counted as health counts them, no other model's, and none while no model embeds", async () => {
    const bench = openVectorBench()
    const [noModel, openai] = [await reportOver(bench), await reportOver(bench, { keys: ["openai"] })]
    const noIndexYet = await openai()
    const index = wordIndex(bench.db, OPENAI_EMBEDDING)
    for (const name of ["heron", "egret"]) embedded(bench.db, index, chunkOf(`${name} count`))
    const waiting = chunkOf("bittern count")
    writeChunk(bench.db, waiting)
    queueUnit(bench.db, index, waiting, at(0))
    embedded(bench.db, wordIndex(bench.db), chunkOf("grebe count"))

    const [none, counted] = [await noModel(), await openai()]

    expect(none.vectors).toBeNull()
    expect(noIndexYet.vectors).toEqual({ ...OPENAI_EMBEDDING, embedded: 0, waiting: 0 })
    expect(counted.vectors).toEqual({ ...OPENAI_EMBEDDING, embedded: 2, waiting: 1 })
  })

  test("gives each setting of its list as it stands, a text as its length or its count and an address as whose it is, sorted", async () => {
    const bench = openBench()
    writeSettings(bench.db, CHANGED, bench.logger)
    const report = await reportOver(bench)

    const found = await report()

    expect(found.settings).toEqual({
      roles: CHANGED["models.roles"],
      embedding: CHANGED["models.embedding"],
      sttProvider: "deepgram",
      keyterms: true,
      ownTerms: 2,
      blockedTerms: 1,
      withdraw: true,
      notesLength: 23,
      endpoints: { models: ["anthropic", "openai"], stt: ["assemblyai", "deepgram"], sources: ["github"] }
    })
    expectNoneIn(found, SETTINGS_TEXT)
  })

  test("logs once that it reported and how long that took, and nothing of what it reported", async () => {
    const bench = openBench()
    writeSettings(bench.db, CHANGED, bench.logger)
    const report = await reportOver(bench, { allowed: ["proxy.example"] })

    await report()

    expect(bench.logger.records.filter(({ scope }) => scope === "diagnostics")).toEqual([
      { level: "info", scope: "diagnostics", event: "reported", fields: { ms: 0 } }
    ])
    bench.logger.assertNoContent([...SETTINGS_TEXT, "made-up-wombat-2", "made-up-numbat-embedding", "A made-up workspace"])
  })
})

describe("diagnostics.report, called on a whole core over its socket", () => {
  test("gives the notes as their length and the user's own terms as their count, and names neither", async () => {
    const { client, platform } = await loadedCore()
    await client.call("settings.set", { changes: { "answer.notes": NOTES, "stt.ownTerms": OWN_TERMS } })

    const report = await client.call("diagnostics.report", {})

    expect(report.settings).toMatchObject({ notesLength: 23, ownTerms: 2, blockedTerms: 0 })
    expectNoneIn(report, ["okapi", ...OWN_TERMS])
    platform.logger.assertNoContent(["okapi", ...OWN_TERMS])
  })

  test("names the hosts of the providers whose clients the core built, sorted, and counts no other", async () => {
    const { client } = await ownTestCore({ secrets: memorySecrets(KEYS) })
    await client.call("models.list", { provider: "openai" })
    await client.call("models.list", { provider: "anthropic" })

    const { hosts, otherHosts } = await client.call("diagnostics.report", {})

    expect({ hosts, otherHosts }).toEqual({ hosts: ["api.anthropic.com", "api.openai.com"], otherHosts: 0 })
  })

  test("names the model providers' hosts among Kuroko's own before the core has built a client for either", async () => {
    const { client } = await ownTestCore()

    const { hosts, knownHosts } = await client.call("diagnostics.report", {})

    expect(hosts).toEqual([])
    expect(knownHosts).toEqual(expect.arrayContaining(["api.anthropic.com", "api.openai.com"]))
  })

  // Only a client built for the address puts its host on the list: one built before the setting was made is dropped with its host.
  test("names a provider whose address the settings replace, and counts that address's host without naming it", async () => {
    const testCore = await loadedCore({ "openai.apiKey": KEYS["openai.apiKey"] })
    const { client, platform } = testCore
    await client.call("settings.set", { changes: { "models.endpoints": { openai: "https://proxy.example/v1" } } })
    await asked(testCore)
    expect(platform.logger.records).toContainEqual({
      level: "info",
      scope: "models",
      event: "provider_built",
      fields: { provider: "openai", hosts: "proxy.example", ownAddress: false }
    })

    const report = await client.call("diagnostics.report", {})

    expect(report.settings.endpoints).toEqual({ models: ["openai"], stt: [], sources: [] })
    expect({ hosts: report.hosts, otherHosts: report.otherHosts }).toEqual({ hosts: [], otherHosts: 1 })
    expectNoneIn(report, ["proxy.example"])
  })
})
