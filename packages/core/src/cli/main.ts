import os from "node:os"
import path from "node:path"
import type { Client, MethodResult } from "@kuroko/protocol"
import { connectCore } from "../client/index"
import { describeFailure, type EntryHost, runCore } from "../entry"
import { startCore } from "../main"
import { errorCode } from "../platform/errors"
import type { Platform } from "../platform/index"
import { defaultHome, homePaths } from "../platform/paths"
import { homeFlag, parseFlags, UsageError } from "./flags"

/** What the command line needs from the process it runs in. */
export interface CliIo extends EntryHost {
  /** The user's home directory, under which the default data folder lies. */
  homedir: string
  stdout: { write(text: string): unknown }
}

export type Command = { name: "status"; home: string; json: boolean } | { name: "serve"; home: string }

const USAGE = `usage: kuroko <command> [options]

  status [--home <dir>] [--json]   print the health of the core
  serve [--home <dir>]             run the core in the foreground until interrupted

--home defaults to KUROKO_HOME, or else to the development data folder.`
const CLIENT_NAME = "kuroko-cli"
const EXIT_OK = 0
const EXIT_FAILED = 1
const EXIT_USAGE = 2

/**
 * Runs one `kuroko` command and resolves to its exit status: 0 when it worked, 1 when it failed, 2 when it was not understood.
 * `platform` holds seams to use in place of the real ones in whatever core the command starts.
 */
export async function run(argv: string[], io: CliIo, platform?: Partial<Platform>): Promise<number> {
  try {
    const command = parseCommand(argv, io)
    if (command.name === "serve") return await runCore({ home: command.home }, io, platform)
    await printStatus(command, io, platform)
    return EXIT_OK
  } catch (err) {
    if (err instanceof UsageError) {
      io.stderr.write(`kuroko: ${err.message}\n${USAGE}\n`)
      return EXIT_USAGE
    }
    io.stderr.write(`kuroko: ${describeFailure(err)}\n`)
    return EXIT_FAILED
  }
}

/** Reads a command line, or throws UsageError; a command without `--home` gets the development data folder. */
export function parseCommand(argv: string[], io: Pick<CliIo, "env" | "homedir">): Command {
  const [name, ...rest] = argv
  // The development folder unless told otherwise, so the command line never touches the installed app's data by accident.
  const homeOf = (flag: string | undefined): string =>
    flag === undefined ? defaultHome({ env: io.env, homedir: io.homedir, development: true }) : homeFlag(flag)
  if (name === "status") {
    const flags = parseFlags(rest, { home: { type: "string" }, json: { type: "boolean" } })
    return { name, home: homeOf(flags.home), json: flags.json ?? false }
  }
  if (name === "serve") {
    const flags = parseFlags(rest, { home: { type: "string" } })
    return { name, home: homeOf(flags.home) }
  }
  throw new UsageError(name === undefined ? "no command given" : "unknown command")
}

async function printStatus(command: { home: string; json: boolean }, io: CliIo, platform?: Partial<Platform>): Promise<void> {
  const health = await withCore(command.home, platform, (client) => client.call("health", {}))
  io.stdout.write(command.json ? `${JSON.stringify(health)}\n` : describeHealth(health))
}

function describeHealth(health: MethodResult<"health">): string {
  const { p50, p99 } = health.eventLoopDelayMs
  return [
    `status: ${health.status}`,
    `core version: ${health.coreVersion}`,
    `uptime: ${health.uptimeMs} ms`,
    `schema version: ${health.schemaVersion}`,
    `vector search: ${health.vectorSearch ? "available" : "unavailable"}`,
    `event-loop delay: p50 ${p50.toFixed(1)} ms, p99 ${p99.toFixed(1)} ms`,
    ""
  ].join("\n")
}

/** Runs `use` against the core serving a data folder, or, when none is, against one started here for the length of the call. */
async function withCore<T>(home: string, platform: Partial<Platform> | undefined, use: (client: Client) => Promise<T>): Promise<T> {
  const running = await connectIfRunning(homePaths(path.resolve(home)).socket)
  if (running !== undefined) return closingAfter(running, use)
  const core = await startCore({ home, platform })
  try {
    return await closingAfter(await connectCore({ socketPath: core.socketPath, client: CLIENT_NAME }), use)
  } finally {
    await core.stop()
  }
}

async function connectIfRunning(socketPath: string): Promise<Client | undefined> {
  try {
    return await connectCore({ socketPath, client: CLIENT_NAME })
  } catch (err) {
    const code = errorCode(err)
    // No socket file, or one that nothing serves: no core is running on this data folder.
    if (code === "ENOENT" || code === "ECONNREFUSED") return undefined
    throw err
  }
}

async function closingAfter<T>(client: Client, use: (client: Client) => Promise<T>): Promise<T> {
  try {
    return await use(client)
  } finally {
    client.close()
  }
}

if (import.meta.main) {
  // Set rather than forced, so what was written to stdout has left before the process ends.
  process.exitCode = await run(process.argv.slice(2), {
    env: process.env,
    homedir: os.homedir(),
    stdout: process.stdout,
    stderr: process.stderr,
    once: (signal, listener) => process.once(signal, listener)
  })
}
