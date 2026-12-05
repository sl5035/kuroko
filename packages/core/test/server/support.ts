import fs from "node:fs"
import path from "node:path"
import {
  type ErrorCode,
  JSON_RPC_ERROR_NUMBERS,
  JSON_RPC_VERSION,
  type JsonRpcId,
  type MethodResult,
  PROTOCOL_VERSION
} from "@kuroko/protocol"
import { onTestFinished } from "vitest"
import { z } from "zod"
import { isoTimeSchema } from "../../src/connectors/contract"
import { seededRandom } from "../../src/platform/random"
import { connectUnixSocket, listenUnixSocket } from "../../src/platform/unixSocket"
import { createRpcServer, type RpcServer, type RpcServerOptions, type ServiceHandlers } from "../../src/server/rpc"
import { FakeClock, MemoryLogger, startTestCore, type TempHome, type TestCore, type TestCoreOptions } from "../../src/testing/index"
import { ownTempHome } from "../platform/support"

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
  jobs: { pending: 0, running: 0, failed: 0 }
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
export const SETTINGS_AS_NEW: MethodResult<"settings.get">["settings"] = { "answer.notes": "" }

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
  "secrets.set": () => ({}),
  "secrets.status": () => ({ secrets: [] }),
  "settings.get": () => ({ settings: SETTINGS_AS_NEW }),
  "settings.update": () => ({ settings: SETTINGS_AS_NEW }),
  "settings.set": () => ({ settings: SETTINGS_AS_NEW }),
  "search.query": () => ({ hits: [], vectorSearch: "off" }),
  "search.open": () => OPENED,
  "sources.list": () => ({ accounts: [] }),
  "index.rebuild": () => ({ accounts: [] }),
  "dev.seed": () => SEEDED
}

/** The small made-up workspace kept in the repository, found from this file's own place. */
export const SMALL_WORKSPACE = path.resolve(import.meta.dirname, "../../../../fixtures/workspaces/small")

const WORKSPACE_SCHEMA = z.object({ end: isoTimeSchema })

/** A clock set just after the last moment of a workspace, as its workspace.json gives it: a seed then loads all of it. */
export function clockAfter(workspace: string): FakeClock {
  const { end } = WORKSPACE_SCHEMA.parse(JSON.parse(fs.readFileSync(path.join(workspace, "workspace.json"), "utf8")))
  return new FakeClock(Date.parse(end) + 1)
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

/** A whole core on a data folder of the test's own, stopped and removed when the test finishes. */
export async function ownTestCore(options?: TestCoreOptions, temp?: TempHome): Promise<TestCore> {
  const testCore = await startTestCore(options, temp)
  onTestFinished(() => testCore.stop())
  return testCore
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
