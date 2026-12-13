import fs from "node:fs"
import path from "node:path"
import {
  type Client,
  type ErrorCode,
  type EventName,
  JSON_RPC_ERROR_NUMBERS,
  JSON_RPC_VERSION,
  type JsonRpcId,
  type MethodResult,
  PROTOCOL_VERSION,
  SETTING_KEYS,
  SETTINGS,
  SETTINGS_SCHEMA
} from "@kuroko/protocol"
import { onTestFinished } from "vitest"
import { z } from "zod"
import { isoTimeSchema } from "../../src/connectors/contract"
import { createFixtureConnector } from "../../src/connectors/fixture/index"
import { syncStream } from "../../src/ingest/sync"
import type { CandidateListener } from "../../src/live/questions/watch"
import { STT_PROVIDERS } from "../../src/live/stt/index"
import type { SttProvider } from "../../src/live/stt/types"
import { createBudget } from "../../src/models/budget"
import { CATALOG, costOf } from "../../src/models/catalog"
import { keyNameOf } from "../../src/models/config"
import { createProviderRegistry, type ProviderRegistry } from "../../src/models/registry"
import { createModelRunner } from "../../src/models/run"
import type { LlmRequest, ModelRunner, ProviderName } from "../../src/models/types"
import { createAllowList } from "../../src/platform/http"
import { seededRandom } from "../../src/platform/random"
import { memorySecrets, type Secrets } from "../../src/platform/secrets"
import { connectUnixSocket, listenUnixSocket } from "../../src/platform/unixSocket"
import { createKeytermSource } from "../../src/server/keyterms"
import type { MeetingCalendar } from "../../src/server/meetingCalendar"
import { createMeetingLog } from "../../src/server/meetingLog"
import { meetingsHandlers } from "../../src/server/meetings"
import { createCoreQuestionWatch } from "../../src/server/questions"
import { createRpcServer, type RpcServer, type RpcServerOptions, type ServiceHandlers } from "../../src/server/rpc"
import { createSessionService, sessionHandlers, type SessionSeams } from "../../src/server/session"
import { chooseStt, type SttProviderTable } from "../../src/server/stt"
import { readSettings } from "../../src/store/index"
import {
  createTestPlatform,
  FakeClock,
  MemoryLogger,
  RecordedHttp,
  ScriptedLlm,
  ScriptedSockets,
  startTestCore,
  type TempHome,
  type TestCore,
  type TestCoreOptions
} from "../../src/testing/index"
import { ACCOUNT, NEVER, openBench, type Bench } from "../ingest/support"
import { ownTempHome, stoppedAfterTest } from "../platform/support"

export type Frame = string | Uint8Array

/** One raw connection to a server: a frame that arrives waits in a queue until the test asks for it. */
export interface Peer {
  send(frame: Frame): void
  /** Sends a value as one JSON text frame. */
  sendJson(value: unknown): void
  /** Sends a request and returns the next message to arrive: its response, when nothing else is on its way. */
  request(id: JsonRpcId, method: string, params?: unknown): Promise<unknown>
  /** The next frame to arrive, read as JSON. */
  nextJson(): Promise<unknown>
  /** The frames that have arrived and that the test has not asked for. */
  unread(): Frame[]
  close(): void
  /** Resolves once the connection has closed, whichever side closed it. */
  closed: Promise<void>
}

export const HEALTH: MethodResult<"health"> = {
  status: "ok",
  coreVersion: "0.0.0-stand-in",
  uptimeMs: 0,
  schemaVersion: 1,
  vectorSearch: true,
  eventLoopDelayMs: { p50: 0, p99: 0 },
  jobs: { pending: 0, running: 0, failed: 0 },
  sttProvider: null,
  session: "idle",
  models: { answer: false, embedding: false },
  vectors: { embedded: 0, waiting: 0 },
  backups: { newestAt: null, owed: false, failed: false, secondFolder: "none" }
}

/** How the legs of a search end in a core that holds no vectors: by key and by word they searched, by meaning there was nothing to. */
export const KEYWORD_LEGS: MethodResult<"search.query">["legs"] = { exact: "ok", keyword: "ok", vector: "off" }

/** What the stand-in for answer.get answers with, whatever answer is asked for. */
export const STORED_ANSWER: MethodResult<"answer.get"> = {
  answerId: "answer-stand-in",
  askedAt: "2026-03-02T09:00:00.000Z",
  question: "When does the rollout start?",
  state: "not_recorded",
  reason: "nothing_found",
  error: null,
  lines: [],
  citations: [],
  timings: { retrievalMs: 1, firstTextMs: null, firstLineMs: null, firstConfirmedMs: null, totalMs: 2 },
  verdict: null,
  trail: []
}

/** What the stand-in for search.open answers with, whatever chunk is asked for. */
export const OPENED: MethodResult<"search.open"> = {
  text: "The rollout starts on Monday.",
  title: "A made-up chunk",
  url: null,
  source: "slack",
  ts: "2026-03-02T09:00:00.000Z",
  visibility: "public",
  spans: []
}

/** What the stand-ins for the settings methods answer with, whatever they are asked: every setting as a new core has it. */
export const SETTINGS_AS_NEW: MethodResult<"settings.get">["settings"] = SETTINGS_SCHEMA.parse(
  Object.fromEntries(SETTING_KEYS.map((key) => [key, SETTINGS[key].default]))
)

/** What the stand-in for diagnostics.report answers with: the report of a new core, which holds nothing and reaches no host. */
export const REPORT: MethodResult<"diagnostics.report"> = {
  store: { schemaVersion: 1, databaseBytes: 4_096, logBytes: 0, freePages: 0, rows: {} },
  jobs: [],
  accounts: [],
  settings: {
    roles: SETTINGS_AS_NEW["models.roles"],
    embedding: null,
    sttProvider: null,
    keyterms: false,
    ownTerms: 0,
    blockedTerms: 0,
    withdraw: false,
    notesLength: 0,
    endpoints: { models: [], stt: [], sources: [] }
  },
  modelCalls: [],
  speech: [],
  vectors: null,
  hosts: [],
  otherHosts: 0,
  knownHosts: ["api.openai.com"]
}

/** The meeting the stand-ins for the session and meetings methods answer with, whatever is asked. */
export const MEETING: MethodResult<"meetings.get">["meeting"] = {
  meetingId: "meeting-stand-in",
  title: null,
  startedAt: "2026-03-02T09:00:00.000Z",
  endedAt: null,
  status: "live",
  keep: true,
  lines: 0
}

/** What the stand-in for dev.seed answers with, whatever folder is named. */
export const SEEDED: MethodResult<"dev.seed"> = {
  accountId: "fixture-stand-in",
  streams: 0,
  events: 0,
  chunks: 0,
  rejected: 0,
  heldBack: 0
}

/** Handlers that answer at once with fixed values; a test replaces the ones it is about. */
export const STAND_IN_HANDLERS: ServiceHandlers = {
  hello: () => ({ protocolVersion: PROTOCOL_VERSION, coreVersion: HEALTH.coreVersion, capabilities: [], pid: 4242 }),
  health: () => HEALTH,
  shutdown: () => ({}),
  "system.resumed": () => ({}),
  "doctor.run": () => ({ checks: [] }),
  "doctor.checkStore": () => ({ check: { id: "store", status: "ok", code: "store_checked", fields: { tables: 0 } } }),
  "diagnostics.report": () => REPORT,
  "secrets.set": () => ({}),
  "secrets.status": () => ({ secrets: [] }),
  "settings.get": () => ({ settings: SETTINGS_AS_NEW }),
  "settings.update": () => ({ settings: SETTINGS_AS_NEW }),
  "settings.set": () => ({ settings: SETTINGS_AS_NEW }),
  "models.list": () => ({ models: [] }),
  "search.query": () => ({ hits: [], legs: KEYWORD_LEGS }),
  "search.open": () => OPENED,
  "sources.list": () => ({ accounts: [] }),
  "sources.connect": () => ({ accountId: "account-stand-in" }),
  "sources.setSecret": () => ({}),
  "sources.check": () => ({}),
  "sources.configure": () => ({}),
  "sources.pause": () => ({}),
  "sources.resume": () => ({}),
  "sources.syncNow": () => ({}),
  "sources.sweepNow": () => ({}),
  "sources.confirmSweep": () => ({}),
  "sources.remove": () => ({}),
  "sources.replaceCredential": () => ({ offerId: "offer-stand-in" }),
  "facts.get": () => ({ subject: null, facts: [] }),
  "people.list": () => ({ suggestions: [], merges: [] }),
  "people.merge": () => ({}),
  "people.undo": () => ({}),
  "answer.ask": () => ({ answerId: STORED_ANSWER.answerId }),
  "answer.cancel": () => ({ cancelled: false }),
  "answer.feedback": () => ({}),
  "answer.get": () => STORED_ANSWER,
  "usage.summary": () => ({ usage: [], speech: [] }),
  "usage.budget": () => ({ capUsd: 5, unpromptedUsd: 0, unpricedCalls: 0, askedUsd: 0, speechUsd: 0, paused: null }),
  "index.rebuild": () => ({ accounts: [] }),
  "facts.rebuild": () => ({
    items: 0,
    itemsReplaced: 0,
    itemsOwed: 0,
    keysChangedByItems: 0,
    keys: 0,
    keysRewritten: 0,
    versionsRetracted: 0,
    versionsInserted: 0,
    versionsRelinked: 0,
    failed: 0
  }),
  "session.start": () => ({ meetingId: MEETING.meetingId }),
  "session.pause": () => ({}),
  "session.resume": () => ({}),
  "session.finish": () => ({ meetingId: MEETING.meetingId, lines: 0 }),
  "session.discard": () => ({}),
  "session.get": () => ({ state: "idle", meetingId: null }),
  "session.transcriptEvent": () => ({}),
  "meetings.list": () => ({ meetings: [] }),
  "meetings.get": () => ({ meeting: MEETING, lines: [] }),
  "meetings.delete": () => ({}),
  "suggestion.get": () => ({ chip: null, paused: false }),
  "suggestion.open": () => ({}),
  "suggestion.dismiss": () => ({}),
  "calendar.events": () => ({ cue: null, match: null, candidates: [] }),
  "calendar.match": () => ({}),
  "audit.sends": () => ({ models: [], speech: [] }),
  "audit.reads": () => ({ reads: [] }),
  "dev.seed": () => SEEDED,
  "dev.embedQuestion": () => ({ model: "text-embedding-3-small", dimensions: 512, ms: 0 }),
  "dev.checkLine": () => ({ outcome: "dropped", check: "citation", chunks: ["made-up-chunk"] }),
  "dev.extractUnit": () => ({ outcome: "skipped", why: "no_model" }),
  "dev.judgeDecisions": () => ({ outcome: "skipped", why: "no_model" }),
  "dev.listUnits": () => ({ units: [] }),
  "dev.packEvidence": () => ({ excerpts: [], evidence: "", dropped: [] }),
  "dev.deepAnswer": () => ({
    answerId: "made-up-answer",
    state: "not_recorded",
    reason: "deep_unavailable",
    error: null,
    lines: [],
    citations: [],
    trail: [],
    calls: [],
    ms: 0
  }),
  "dev.answerCalls": () => ({ calls: [] })
}

/** The number the evidence a model was sent gives to the excerpt with this title: the number a reply cites it by. */
export function excerptTitled(request: LlmRequest, title: string): number {
  const label = request.messages[0]?.text.split("\n").find((line) => line.includes(`title: ${title} `))
  const number = /^\[E(\d+)\]/.exec(label ?? "")?.[1]
  if (number === undefined) throw new Error(`the evidence holds no excerpt titled ${title}`)
  return Number(number)
}

/** The number the evidence a model was sent gives to the tracker's record of the issue or pull request with this title. */
export function recordTitled(request: LlmRequest, title: string): number {
  const named = [`record of the issue: ${title} `, `record of the pull request: ${title} `]
  const label = request.messages[0]?.text.split("\n").find((line) => named.some((words) => line.includes(words)))
  const number = /^\[E(\d+)\]/.exec(label ?? "")?.[1]
  if (number === undefined) throw new Error(`the evidence holds no record of an item titled ${title}`)
  return Number(number)
}

/** A model runner over a bench's store, built as a core builds its own, with a scripted stand-in for each provider. */
export interface BenchModels {
  models: ModelRunner
  secrets: Secrets
  providers: Readonly<Record<ProviderName, ScriptedLlm>>
  /** What hands the runner each provider's stand-in while the provider's key is held, as a core's registry hands its clients. */
  registry: ProviderRegistry
}

/**
 * Builds the models of a bench; it holds a made-up key for each of the providers named, which is none unless the test names some.
 * The keys are kept in `secrets` when the test hands one over: the store the rest of what it builds reads its keys from.
 */
export function modelsOver(bench: Bench, keys: readonly ProviderName[] = [], secrets: Secrets = memorySecrets()): BenchModels {
  const { db, clock, logger } = bench
  for (const name of keys) secrets.set(keyNameOf(name), `made-up-${name}-key`)
  const allowList = createAllowList()
  const providers = { openai: new ScriptedLlm({ clock, name: "openai" }), anthropic: new ScriptedLlm({ clock, name: "anthropic" }) }
  const settings = (): ReturnType<typeof readSettings> => readSettings(db, logger)
  const registry = createProviderRegistry({
    adapters: { openai: () => providers.openai, anthropic: () => providers.anthropic },
    catalog: CATALOG,
    secrets,
    settings,
    http: new RecordedHttp([], { allowList, clock, logger }),
    allowList,
    logger
  })
  const models = createModelRunner({ ...bench, secrets, settings, catalog: CATALOG, costOf, providers: registry })
  return { models, secrets, providers, registry }
}

/** The small made-up workspace kept in the repository, found from this file's own place. */
export const SMALL_WORKSPACE = path.resolve(import.meta.dirname, "../../../../fixtures/workspaces/small")

/** The made-up recorded session kept in the repository, found from this file's own place. */
export const RECORDED_SESSION = path.resolve(import.meta.dirname, "../../../../fixtures/sessions/cutover-check-in.jsonl")

const WORKSPACE_SCHEMA = z.object({ end: isoTimeSchema })
const RECORDED_EVENT_SCHEMA = z.strictObject({
  atMs: z.int().nonnegative(),
  kind: z.enum(["partial", "final", "turnEnd"]),
  channel: z.enum(["microphone", "system"]),
  text: z.string(),
  startMs: z.int().nonnegative(),
  endMs: z.int().nonnegative()
})

/** What a client heard, with the moment of the session it was sent at. */
export type RecordedEvent = z.output<typeof RECORDED_EVENT_SCHEMA>

/** The events of the recorded session, in the order they were sent. */
export function recordedSession(): RecordedEvent[] {
  return fs
    .readFileSync(RECORDED_SESSION, "utf8")
    .split("\n")
    .filter((line) => line !== "")
    .map((line) => RECORDED_EVENT_SCHEMA.parse(JSON.parse(line)))
}

/**
 * A clock set just after the last moment of a workspace, as its workspace.json gives it, its calendar read in `zone`, UTC when
 * omitted: a seed then loads all of it.
 */
export function clockAfter(workspace: string, zone?: string): FakeClock {
  const { end } = WORKSPACE_SCHEMA.parse(JSON.parse(fs.readFileSync(path.join(workspace, "workspace.json"), "utf8")))
  return new FakeClock(Date.parse(end) + 1, zone)
}

/** A bench that holds the small workspace, read through the fixture connector, with the clock just after its last moment. */
export async function sampleBench(): Promise<Bench> {
  const bench = openBench(clockAfter(SMALL_WORKSPACE))
  const connector = createFixtureConnector({ files: createTestPlatform().files(SMALL_WORKSPACE) })
  for (const stream of await connector.streams()) await syncStream(bench, { account: { id: ACCOUNT }, connector, stream, signal: NEVER })
  return bench
}

/** Lets everything that is ready to run do so: one turn of the event loop, taken without a timer. */
export async function eventLoopTurn(): Promise<void> {
  await fs.promises.stat(import.meta.dirname)
}

export interface RpcFixture {
  rpc: RpcServer
  logger: MemoryLogger
  socketPath: string
}

/** A JSON-RPC server on a socket of the test's own, closed when the test finishes; it serves the development methods only if told to. */
export async function serveRpc(
  handlers: Partial<ServiceHandlers> = {},
  onAudio?: RpcServerOptions["onAudio"],
  { devMethods }: Pick<RpcServerOptions, "devMethods"> = {}
): Promise<RpcFixture> {
  const { paths } = ownTempHome()
  const logger = new MemoryLogger()
  const clock = new FakeClock()
  const random = seededRandom(1)
  const rpc = createRpcServer({ handlers: { ...STAND_IN_HANDLERS, ...handlers }, devMethods, logger, clock, random, onAudio })
  const server = await listenUnixSocket(paths.socket, (connection) => rpc.accept(connection), clock)
  onTestFinished(() => server.close())
  return { rpc, logger, socketPath: paths.socket }
}

/** A made-up key for each speech-to-text provider, as a core that was handed both holds them. */
export const STT_KEYS = { "assemblyai.apiKey": "made-up-quoll-key-0123456789", "deepgram.apiKey": "made-up-numbat-key-9876543210" }

/** Hands a candidate on to nobody, for a test of the watch alone. */
const NO_CANDIDATE_LISTENER: CandidateListener = { nominated: () => {}, asked: () => {} }

export interface LiveOptions {
  /** The store and seams to build on; a bench of the test's own when omitted. */
  bench?: Bench
  /** The keys the core holds; none when omitted. */
  secrets?: Record<string, string>
  /** A provider to hand the session whichever is configured, such as a ScriptedStt; the real ones on scripted sockets when omitted. */
  provider?: SttProvider
  /** The model providers the core holds a made-up key for; none when omitted. */
  modelKeys?: ProviderName[]
  /** Whoever the watch for questions hands a candidate on to; nobody when omitted. */
  listener?: CandidateListener
  /** What the session tells of the user's words and of its states; a stand-in that notes each call in `chipsTold` when omitted. */
  suggestions?: SessionSeams["suggestions"]
  /** What a start tells of the meeting it started; a stand-in that does nothing when omitted. */
  calendar?: Pick<MeetingCalendar, "started">
  /** The model that serves the `extract` role, which the meeting log asks before it queues a stretch's reading; none when omitted. */
  extractionModel?: () => string | null
}

/**
 * What a core builds for its meeting session on a bench, the watch for questions among it: `published` keeps what the session
 * told, `counts` the background work's wakes and each meeting whose answers the log ended, and `llms` the scripted model providers.
 */
export function liveParts({
  bench = openBench(),
  secrets: keys = {},
  provider,
  modelKeys = [],
  listener = NO_CANDIDATE_LISTENER,
  suggestions,
  extractionModel = () => null
}: LiveOptions = {}) {
  const secrets = memorySecrets(keys)
  const allowList = createAllowList()
  const sockets = new ScriptedSockets({ allowList, logger: bench.logger })
  const providers: SttProviderTable = provider === undefined ? STT_PROVIDERS : onlyProvider(provider)
  const stt = chooseStt({ ...bench, secrets, allowList, sockets, providers })
  const counts = { wakes: 0, answersEnded: [] as string[] }
  const meetingLog = createMeetingLog({
    ...bench,
    extractionModel,
    wake: () => void (counts.wakes += 1),
    endAnswers: (meetingId) => void counts.answersEnded.push(meetingId)
  })
  const published: { event: string; params: unknown }[] = []
  const relay: { publish: RpcServer["publish"] } = { publish: () => {} }
  const { models, providers: llms } = modelsOver(bench, modelKeys, secrets)
  // Each call of the stand-in, as "userSpoke meeting-1" or "sessionChanged meeting-1 live".
  const chipsTold: string[] = []
  const sessionService = createSessionService({
    ...bench,
    sttProvider: stt.provider,
    keyterms: createKeytermSource({ ...bench, attendees: () => [] }),
    meetingLog,
    questions: createCoreQuestionWatch({
      ...bench,
      runner: models,
      listener,
      budget: createBudget({ ...bench, secrets, catalog: CATALOG, costOf })
    }),
    suggestions: suggestions ?? {
      userSpoke: (meetingId) => void chipsTold.push(`userSpoke ${meetingId}`),
      sessionChanged: (meetingId, state) => void chipsTold.push(`sessionChanged ${meetingId} ${state}`)
    },
    calendar: { changed: () => {} },
    publish(event, params) {
      published.push({ event, params })
      relay.publish(event, params)
    }
  })
  return { bench, secrets, allowList, sockets, stt, meetingLog, sessionService, published, counts, relay, llms, chipsTold }
}

/**
 * The session and meetings methods on a socket, over what a core builds for its session on a bench. What the session
 * tells goes to the connections that asked to hear it, and audio frames go to the session.
 */
export async function serveLive(options: LiveOptions = {}) {
  const parts = liveParts(options)
  const { bench, meetingLog, sessionService } = parts
  const handlers = {
    ...sessionHandlers(sessionService, options.calendar ?? { started: () => {} }),
    ...meetingsHandlers({ db: bench.db, meetingLog, logger: bench.logger, standing: sessionService.standing })
  }
  const { rpc, socketPath, logger } = await serveRpc(handlers, (connectionId, frame) => sessionService.session.audio(connectionId, frame))
  parts.relay.publish = rpc.publish
  return { ...parts, rpc, socketPath, logs: [bench.logger, logger] }
}

/** A connection that has said hello and asked to hear these events. */
export async function listeningPeer(socketPath: string, topics: EventName[]): Promise<Peer> {
  const peer = await greetedPeer(socketPath)
  await peer.request("listen", "events.subscribe", { topics })
  return peer
}

/** An event as it travels to a connection that asked to hear it. */
export function eventOf(event: EventName, params: unknown): unknown {
  return { jsonrpc: JSON_RPC_VERSION, method: event, params }
}

/** A table in which every provider is the test's own, which reaches no host. */
function onlyProvider(provider: SttProvider): SttProviderTable {
  const entry = { hosts: [], create: () => provider }
  return { assemblyai: entry, deepgram: entry }
}

/**
 * A whole core on a data folder of the test's own, stopped and removed when the test finishes. The folder's removal and
 * the core's stop are both arranged before the core has started, so a test that ends during the start leaves neither.
 */
export function ownTestCore(options?: TestCoreOptions, temp: TempHome = ownTempHome()): Promise<TestCore> {
  return stoppedAfterTest(startTestCore(options, temp))
}

/**
 * Resolves with an account as a whole core lists it once no check of it is under way, looking again at each `sources.changed`
 * the client hears. The client has asked to hear them, and the check is asked for after this is called.
 */
export function checkEnded(client: Client, accountId: string): Promise<MethodResult<"sources.list">["accounts"][number]> {
  return new Promise((resolve, reject) => {
    const stop = client.on("sources.changed", ({ accountIds }) => {
      if (!accountIds.includes(accountId)) return
      // The check job tells as the last thing it does, so the first listing after its event names no check under way.
      void client.call("sources.list", {}).then(({ accounts }) => {
        const account = accounts.find((listed) => listed.accountId === accountId)
        if (account === undefined || account.checking) return
        stop()
        resolve(account)
      }, reject)
    })
  })
}

/** Connects without saying hello; the connection is closed when the test finishes. */
export async function connectPeer(socketPath: string): Promise<Peer> {
  const connection = await connectUnixSocket(socketPath)
  const arrived: Frame[] = []
  const waiting: ((frame: Frame) => void)[] = []
  connection.onMessage((frame) => {
    const deliver = waiting.shift()
    if (deliver === undefined) arrived.push(frame)
    else deliver(frame)
  })
  const closed = new Promise<void>((resolve) => connection.onClose(resolve))
  onTestFinished(() => connection.close())

  function next(): Promise<Frame> {
    const frame = arrived.shift()
    return frame === undefined ? new Promise((resolve) => waiting.push(resolve)) : Promise.resolve(frame)
  }
  async function nextJson(): Promise<unknown> {
    const frame = await next()
    if (typeof frame !== "string") throw new Error(`expected a text frame, but ${frame.byteLength} bytes arrived`)
    return JSON.parse(frame)
  }
  const sendJson = (value: unknown): void => connection.send(JSON.stringify(value))

  return {
    send: (frame) => connection.send(frame),
    sendJson,
    request(id, method, params) {
      sendJson(requestOf(id, method, params))
      return nextJson()
    },
    nextJson,
    unread: () => [...arrived],
    close: () => connection.close(),
    closed
  }
}

/** Connects and completes hello, as a client must before it calls anything else. */
export async function greetedPeer(socketPath: string): Promise<Peer> {
  const peer = await connectPeer(socketPath)
  const answer = await peer.request("greeting", "hello", { client: "stand-in-client", protocolVersion: PROTOCOL_VERSION })
  if (typeof answer !== "object" || answer === null || !("result" in answer)) throw new Error("the server refused hello")
  return peer
}

/** A request envelope; `params` is left out of it when undefined. */
export function requestOf(id: JsonRpcId, method: string, params?: unknown): unknown {
  return { jsonrpc: JSON_RPC_VERSION, id, method, params }
}

export function successOf(id: JsonRpcId, result: unknown): unknown {
  return { jsonrpc: JSON_RPC_VERSION, id, result }
}

/** An error response as it travels: `data` holds the stable code, and `messageKey` or `details` when the error has them. */
export function errorOf(id: JsonRpcId | null, code: ErrorCode, message: string, data: object = {}): unknown {
  return { jsonrpc: JSON_RPC_VERSION, id, error: { code: JSON_RPC_ERROR_NUMBERS[code], message, data: { code, ...data } } }
}

/** Resolves when the signal aborts; at once if it already has. */
export function aborted(signal: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    if (signal.aborted) resolve()
    else signal.addEventListener("abort", () => resolve(), { once: true })
  })
}
