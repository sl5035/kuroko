import path from "node:path"
import { buildErrorResponse, buildSuccessResponse, type JsonRpcRequest, PROTOCOL_VERSION, RpcError } from "@kuroko/protocol"
import { type CliIo, run } from "../../src/cli/main"
import { createTestPlatform, type FakeClock, type TestPlatform } from "../../src/testing/index"
import { standInCore } from "../client/support"
import { ownTempHome, temporary } from "../platform/support"
import { eventLoopTurn } from "../server/support"

type StopSignal = "SIGINT" | "SIGTERM"

/** What a command line is told whose word after `sources` is no verb of it. */
export const SOURCES_WHAT = "sources takes one of: connect, configure, check, pause, resume, sync, remove"

/** A stand-in for the process a command runs in: its output is kept, and its signals arrive when the test sends them. */
export interface FakeProcess {
  io: CliIo
  /** Everything written to stdout so far. */
  stdout(): string
  /** Everything written to stderr so far. */
  stderr(): string
  /** Resolves once the code under test listens for both stop signals, which it does when its core is serving. */
  listening: Promise<void>
  /** Delivers a signal to the listener waiting for it; like the real thing, a listener hears one signal only. */
  signal(name: StopSignal): void
}

export function fakeProcess(options: { homedir: string; env?: Record<string, string | undefined> }): FakeProcess {
  const stdout: string[] = []
  const stderr: string[] = []
  const listeners = new Map<StopSignal, () => void>()
  let markListening = (): void => {}
  const listening = new Promise<void>((resolve) => {
    markListening = resolve
  })
  return {
    io: {
      env: options.env ?? {},
      homedir: options.homedir,
      stdout: { write: (text) => stdout.push(text) },
      stderr: { write: (text) => stderr.push(text) },
      once(signal, listener) {
        listeners.set(signal, listener)
        if (listeners.size === 2) markListening()
      }
    },
    stdout: () => stdout.join(""),
    stderr: () => stderr.join(""),
    listening,
    signal(name) {
      const listener = listeners.get(name)
      listeners.delete(name)
      listener?.()
    }
  }
}

/** A stand-in process whose user's home directory is a temporary folder, so a mistaken default cannot reach real data. */
export function ownHost(env?: Record<string, string | undefined>): FakeProcess {
  return fakeProcess({ homedir: ownTempHome().home, env })
}

/** `--home` and a folder for it, which must lie in the temporary directory: no command in a test may be pointed at real data. */
export function homeFlag(folder: string): string[] {
  return ["--home", temporary(folder)]
}

/** Runs a command so that any core it starts gets the test's doubles for seams: nothing here reads the clock or opens a real log. */
export function runCommand(argv: string[], host: FakeProcess, platform: TestPlatform = createTestPlatform()): Promise<number> {
  return run(argv, host.io, platform)
}

/** Lets commands that wait on the clock run to their ends: what is ready runs, then the clock moves on by one wait, again and again. */
export async function settled<T>(clock: FakeClock, commands: Promise<T>): Promise<T> {
  const state = { over: false }
  const watched = commands.finally(() => (state.over = true))
  while (!state.over) {
    for (let turn = 0; turn < 20; turn++) await eventLoopTurn()
    clock.advance(100)
  }
  return watched
}

/**
 * A stand-in for a running core that answers hello, and every other call with what `results` holds for its method: an
 * RpcError there is the refusal it answers with. Once it has answered a call of `hangsUpAfter` it closes the connection, as
 * a core that stops then does. `calls` are the calls it got besides hello, oldest first.
 */
export async function answeringCore(results: Record<string, unknown>, { hangsUpAfter }: { hangsUpAfter?: string } = {}) {
  const greeting = { protocolVersion: PROTOCOL_VERSION, coreVersion: "9.8.7", capabilities: [], pid: 4242 }
  const standIn = await standInCore((request, connection) => {
    const result = request.method === "hello" ? greeting : results[request.method]
    const answer = result instanceof RpcError ? buildErrorResponse(request.id, result) : buildSuccessResponse(request.id, result)
    connection.send(JSON.stringify(answer))
    if (request.method === hangsUpAfter) connection.close()
  })
  const calls = (): Pick<JsonRpcRequest, "method" | "params">[] =>
    standIn.requests.filter((request) => request.method !== "hello").map(({ method, params }) => ({ method, params }))
  return { home: path.dirname(path.dirname(standIn.socketPath)), calls, connectionClosed: standIn.connectionClosed }
}
