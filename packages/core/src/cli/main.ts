import path from "node:path"
import { type Client, isSettingKey, RpcError, SETTING_CHANGES_SCHEMA, SETTING_KEYS, type SettingChanges } from "@kuroko/protocol"
import { describeFailure, type EntryHost, runCore } from "../entry"
import { withCore } from "../main"
import { KurokoError } from "../platform/errors"
import type { Platform } from "../platform/index"
import { defaultHome } from "../platform/paths"
import { memorySecrets, secretsFromEnv } from "../platform/secrets"
import { homeFlag, parseFlags, parseFlagsAndArgument, parseFlagsAndArguments, UNEXPECTED_ARGUMENT, UsageError } from "./flags"
import {
  describeNotDerived,
  describeRebuild,
  describeRejected,
  describeSearch,
  describeSecrets,
  describeSeed,
  describeSettings,
  describeSources,
  describeStatus,
  printable
} from "./print"

/** What the command line needs from the process it runs in. */
export interface CliIo extends EntryHost {
  /** The user's home directory, under which the default data folder lies. */
  homedir: string
  stdout: { write(text: string): unknown }
}

export type Command =
  | { name: "status" | "sources" | "secrets"; home: string; json: boolean }
  | { name: "settings"; home: string; json: boolean; changes?: SettingChanges }
  | { name: "serve"; home: string; dev: boolean }
  | { name: "seed"; home: string; folder: string }
  | { name: "search"; home: string; json: boolean; query: string; limit?: number; sources?: string[] }
  | { name: "rebuild"; home: string }

/** A command that asks a core something and prints the answer. */
type Question = Exclude<Command, { name: "serve" }>

/** What a command prints, and what went wrong with what it was asked to do, when something did. */
interface Answer {
  text: string
  problem?: string
}

const USAGE = `usage: kuroko <command> [options]

  status [--home <dir>] [--json]
      print the health of the core, its background work and its sources
  serve [--home <dir>] [--dev]
      run the core in the foreground until interrupted; --dev also serves the development methods
  seed <folder> [--home <dir>]
      load a folder of made-up events, such as fixtures/workspaces/small, as a source
  search "<query>" [--home <dir>] [--limit <n>] [--source <name>] [--json]
      search what the sources hold; --source may be given more than once
  sources [--home <dir>] [--json]
      list the connected sources
  rebuild index [--home <dir>]
      derive the search index again from the event log, in place
  settings [--home <dir>] [--json]
      print every setting the core keeps
  settings set <key> <value> [--home <dir>] [--json]
      change one setting, then print them all; the value is JSON, and text that is not JSON is taken as a string
  secrets [--home <dir>] [--json]
      print which keys the core holds, never a key; a core takes its keys from the environment of whatever starts it

--home defaults to KUROKO_HOME, or else to the development data folder.`
const CLIENT_NAME = "kuroko-cli"
const EXIT_OK = 0
const EXIT_FAILED = 1
const EXIT_USAGE = 2
const TEXT = { type: "string" } as const
const SWITCH = { type: "boolean" } as const
const MOST_HITS = 50
const REBUILD_WHAT = "rebuild needs to be told what to rebuild: index"
const SET_WHAT = "settings set needs a key and a value"
const SET_WHICH = `settings set needs the key of a setting: ${SETTING_KEYS.join(", ")}`

/**
 * Runs one `kuroko` command and resolves to its exit status: 0 when it worked, 1 when it failed, 2 when it was not understood.
 * `platform` holds seams to use in place of the real ones in whatever core the command starts, whose keys come from `io.env` all the same.
 */
export async function run(argv: string[], io: CliIo, platform?: Partial<Platform>): Promise<number> {
  try {
    const command = parseCommand(argv, io)
    if (command.name === "serve") return await runCore({ home: command.home, devMethods: command.dev }, io, platform)
    // A core this command starts serves the development methods, which is how `seed` loads a folder, and like the one
    // `serve` runs it takes its keys from the environment.
    const seams = { ...platform, secrets: memorySecrets(secretsFromEnv(io.env)) }
    const core = { home: command.home, platform: seams, devMethods: true, client: CLIENT_NAME }
    const { text, problem } = await withCore(core, (client) => answer(command, client))
    io.stdout.write(text)
    if (problem === undefined) return EXIT_OK
    io.stderr.write(`kuroko: ${problem}\n`)
    return EXIT_FAILED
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
  switch (name) {
    case "status":
    case "sources":
    case "secrets": {
      const flags = parseFlags(rest, { home: TEXT, json: SWITCH })
      return { name, home: homeOf(flags.home), json: flags.json ?? false }
    }
    case "settings": {
      const { flags, positionals } = parseFlagsAndArguments(rest, { home: TEXT, json: SWITCH })
      const settings = { name, home: homeOf(flags.home), json: flags.json ?? false }
      return positionals.length === 0 ? settings : { ...settings, changes: settingChange(positionals) }
    }
    case "serve": {
      const flags = parseFlags(rest, { home: TEXT, dev: SWITCH })
      return { name, home: homeOf(flags.home), dev: flags.dev ?? false }
    }
    case "seed": {
      const { flags, argument } = parseFlagsAndArgument(rest, { home: TEXT }, "seed needs a folder")
      return { name, home: homeOf(flags.home), folder: argument }
    }
    case "search": {
      const options = { home: TEXT, json: SWITCH, limit: TEXT, source: { ...TEXT, multiple: true } } as const
      const { flags, argument } = parseFlagsAndArgument(rest, options, "search needs a query")
      const search = { name, home: homeOf(flags.home), json: flags.json ?? false, query: argument }
      return { ...search, ...limitFlag(flags.limit), ...sourceFlags(flags.source) }
    }
    case "rebuild": {
      const { flags, argument } = parseFlagsAndArgument(rest, { home: TEXT }, REBUILD_WHAT)
      // The index is all that is derived from the log so far.
      if (argument !== "index") throw new UsageError(REBUILD_WHAT)
      return { name, home: homeOf(flags.home) }
    }
    default:
      throw new UsageError(name === undefined ? "no command given" : "unknown command")
  }
}

function limitFlag(value: string | undefined): { limit?: number } {
  if (value === undefined) return {}
  const limit = Number(value)
  if (!/^\d+$/.test(value) || limit < 1 || limit > MOST_HITS) throw new UsageError(`--limit needs a whole number from 1 to ${MOST_HITS}`)
  return { limit }
}

function sourceFlags(values: string[] | undefined): { sources?: string[] } {
  if (values === undefined) return {}
  if (values.includes("")) throw new UsageError("--source needs a name")
  return { sources: values }
}

/** The change `set <key> <value>` asks for, or throws UsageError. The value is JSON, and text that is not JSON is the string it is. */
function settingChange([verb, key, text, ...surplus]: string[]): SettingChanges {
  if (verb !== "set" || surplus.length > 0) throw new UsageError(UNEXPECTED_ARGUMENT)
  if (key === undefined || text === undefined) throw new UsageError(SET_WHAT)
  if (!isSettingKey(key)) throw new UsageError(SET_WHICH)
  const change = SETTING_CHANGES_SCHEMA.safeParse({ [key]: jsonOrText(text) })
  if (change.success) return change.data
  // The kinds of fault alone: the value is the user's own, and may be long.
  throw new UsageError(`the value does not fit ${key}: ${change.error.issues.map((issue) => issue.code).join(", ")}`)
}

function jsonOrText(text: string): unknown {
  try {
    return JSON.parse(text)
  } catch {
    // Not JSON, so the text is the value: a note is typed without the quotes and escapes JSON would ask of it.
    return text
  }
}

/** Asks a core what the command wants to know, and returns what the command prints. */
async function answer(command: Question, client: Client): Promise<Answer> {
  switch (command.name) {
    case "status": {
      const health = await client.call("health", {})
      const { accounts } = await client.call("sources.list", {})
      return { text: command.json ? json({ health, sources: accounts }) : describeStatus(health, accounts) }
    }
    case "sources": {
      const listed = await client.call("sources.list", {})
      return { text: command.json ? json(listed) : describeSources(listed.accounts) }
    }
    case "seed":
      return seed(command.folder, client)
    case "search": {
      const { query, limit, sources } = command
      const found = await client.call("search.query", { query, limit, sources })
      return { text: command.json ? json(found) : describeSearch(found) }
    }
    case "settings": {
      const { changes } = command
      const answered = changes === undefined ? await client.call("settings.get", {}) : await client.call("settings.set", { changes })
      return { text: command.json ? json(answered) : describeSettings(answered.settings) }
    }
    case "secrets": {
      const status = await client.call("secrets.status", {})
      return { text: command.json ? json(status) : describeSecrets(status.secrets) }
    }
    case "rebuild": {
      const rebuilt = await client.call("index.rebuild", {})
      const text = describeRebuild(rebuilt)
      const failed = rebuilt.accounts.reduce((units, account) => units + account.failed, 0)
      // A rebuild that left units as they were has not rebuilt the index, whatever else it cut again.
      return failed === 0 ? { text } : { text, problem: describeNotDerived(failed) }
    }
  }
}

async function seed(folder: string, client: Client): Promise<Answer> {
  try {
    // Resolved here: a core that is already running has a working directory of its own.
    const seeded = await client.call("dev.seed", { path: path.resolve(folder) })
    const text = describeSeed(seeded)
    // A load that left lines out has not loaded the folder, whatever else it stored.
    return seeded.rejected === 0 ? { text } : { text, problem: describeRejected(seeded.rejected) }
  } catch (err) {
    // A core this command starts serves the development methods, so only one that was already running can refuse.
    if (!(err instanceof RpcError) || err.code !== "method_not_found") throw err
    throw new KurokoError(
      "the core running on this data folder does not serve the development methods: stop it, or run it with `kuroko serve --dev`"
    )
  }
}

/** A value as one line of JSON, with nothing in it that a terminal would act on. */
function json(value: unknown): string {
  return `${printable(JSON.stringify(value))}\n`
}
