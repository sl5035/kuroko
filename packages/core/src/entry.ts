import { homeFlag, parseFlags, UsageError } from "./cli/flags"
import { printable } from "./cli/print"
import { type Core, startCore } from "./main"
import type { Platform } from "./platform/index"
import { errorFields } from "./platform/logger"
import { memorySecrets, secretsFromEnv } from "./platform/secrets"

export interface EntryArgs {
  home: string
  /** The sqlite-vec library to load; the installed package's own when omitted. */
  vecExtensionPath?: string
  /** Whether the core serves the development methods; when omitted it does not. */
  devMethods?: boolean
  /** Whether the core has tmutil keep its folders out of Time Machine; when omitted it does. */
  tmutil?: boolean
}

/** What a core's process needs from the process it runs in; Node's `process` is one. */
export interface EntryHost {
  env: Record<string, string | undefined>
  stderr: { write(text: string): unknown }
  once(signal: "SIGINT" | "SIGTERM", listener: () => void): unknown
}

const USAGE = "usage: --home <dir> [--vec-extension <path>] [--dev] [--no-tmutil]"
const STOP_SIGNALS = ["SIGINT", "SIGTERM"] as const
const EXIT_OK = 0
const EXIT_FAILED = 1
const EXIT_USAGE = 2

/** Reads the entry's arguments, or throws UsageError. */
export function parseEntryArgs(args: string[]): EntryArgs {
  const flags = parseFlags(args, {
    home: { type: "string" },
    "vec-extension": { type: "string" },
    dev: { type: "boolean" },
    "no-tmutil": { type: "boolean" }
  })
  if (flags.home === undefined) throw new UsageError("--home is required")
  const vecExtensionPath = flags["vec-extension"]
  if (vecExtensionPath === "") throw new UsageError("--vec-extension needs a path")
  const parsed: EntryArgs = { home: homeFlag(flags.home), devMethods: flags.dev ?? false, tmutil: flags["no-tmutil"] !== true }
  return vecExtensionPath === undefined ? parsed : { ...parsed, vecExtensionPath }
}

/**
 * What may be said of a failure on stderr: the message of an error Kuroko raised, otherwise only the error's name and code.
 * A message can name a folder or come from another process, so it is made fit to print.
 */
export function describeFailure(err: unknown): string {
  const { error, message, code } = errorFields(err)
  if (message !== undefined) return printable(`${error}: ${message}`)
  return printable(code === undefined ? `${error}` : `${error} (${code})`)
}

/**
 * Runs a core until a signal or the shutdown method stops it, and resolves to the exit status: 0 after a clean stop, 1 when
 * it could not start or could not close what it held. Its keys come from the environment, whatever seams `platform` brings,
 * and its worker threads start from `workerScript`.
 */
export async function runCore(args: EntryArgs, host: EntryHost, platform: Partial<Platform> = {}, workerScript?: string): Promise<number> {
  let core: Core
  try {
    core = await startCore({
      ...args,
      backups: true,
      platform: { ...platform, secrets: memorySecrets(secretsFromEnv(host.env)) },
      workerScript
    })
  } catch (err) {
    host.stderr.write(`kuroko core: start failed: ${describeFailure(err)}\n`)
    return EXIT_FAILED
  }
  // `stop` returns `stopped`, which is awaited below, so a failed stop is reported there.
  for (const signal of STOP_SIGNALS) host.once(signal, () => void core.stop())
  try {
    await core.stopped
  } catch (err) {
    host.stderr.write(`kuroko core: stop failed: ${describeFailure(err)}\n`)
    return EXIT_FAILED
  }
  return EXIT_OK
}

/** The whole life of a core's process, from its arguments to its exit status; `platform` and `workerScript` are handed on to `runCore`. */
export async function runEntry(args: string[], host: EntryHost, platform?: Partial<Platform>, workerScript?: string): Promise<number> {
  let parsed: EntryArgs
  try {
    parsed = parseEntryArgs(args)
  } catch (err) {
    if (!(err instanceof UsageError)) throw err
    host.stderr.write(`kuroko core: ${err.message}; ${USAGE}\n`)
    return EXIT_USAGE
  }
  return runCore(parsed, host, platform, workerScript)
}
