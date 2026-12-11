import path from "node:path"
import {
  type Client,
  type EventParams,
  isSettingKey,
  isSourceName,
  type MethodResult,
  RpcError,
  saysSomething,
  SETTING_CHANGES_SCHEMA,
  SETTING_KEYS,
  type SettingChanges,
  SOURCE_NAMES,
  SOURCE_SECRET_SLOTS,
  type SourceName,
  TIME_SCHEMA
} from "@kuroko/protocol"
import { describeFailure, type EntryHost, runCore } from "../entry"
import { isoTime } from "../ingest/encoding"
import { type Core, startCore, withCore } from "../main"
import { keyNameOf } from "../models/config"
import { PROVIDER_NAMES } from "../models/types"
import type { Clock } from "../platform/clock"
import { KurokoError } from "../platform/errors"
import { type Files, nodeFiles } from "../platform/files"
import { HomeInUseError } from "../platform/homeLock"
import type { Platform } from "../platform/index"
import { defaultHome, homePaths } from "../platform/paths"
import { memorySecrets, SECRET_VARIABLES, secretsFromEnv, sourceSecretFromEnv, sourceSecretVariable } from "../platform/secrets"
import { newestBackup } from "../store/index"
import { homeFlag, parseFlags, parseFlagsAndArgument, parseFlagsAndArguments, UNEXPECTED_ARGUMENT, UsageError } from "./flags"
import {
  counted,
  describeAnswerEnd,
  describeAnswerFailure,
  describeAnswerLine,
  describeCheck,
  describeChecks,
  describeConnected,
  describeFacts,
  describeMeeting,
  describeMeetings,
  describeNotDerived,
  describeNotRebuilt,
  describeQuestion,
  describeRebuild,
  describeRejected,
  describeReplay,
  describeRestored,
  describeSearch,
  describeSecrets,
  describeSeed,
  describeSettings,
  describeSources,
  describeStatus,
  describeTimelineRebuild,
  describeUsage,
  printable
} from "./print"
import { replay } from "./replay"

/** What the command line needs from the process it runs in. */
export interface CliIo extends EntryHost {
  /** The user's home directory, under which the default data folder lies. */
  homedir: string
  stdout: { write(text: string): unknown }
}

export type Command =
  | { name: "status" | "secrets" | "usage"; home: string; json: boolean }
  | { name: "doctor"; home: string; json: boolean; deep: boolean }
  | { name: "diagnostics"; home: string }
  | { name: "sources"; home: string; json: boolean; action?: SourceAction }
  | { name: "settings"; home: string; json: boolean; changes?: SettingChanges }
  | { name: "serve"; home: string; dev: boolean }
  | { name: "seed"; home: string; folder: string }
  | { name: "search"; home: string; json: boolean; query: string; limit?: number; sources?: string[] }
  | { name: "ask"; home: string; json: boolean; question?: string; meetingId?: string }
  | { name: "facts"; home: string; json: boolean; key: string }
  | { name: "rebuild"; home: string; what: "index" | "facts" }
  | { name: "replay"; home: string; file: string; fast: boolean; keep: boolean }
  | { name: "meetings"; home: string; json: boolean; action?: { verb: "show" | "delete"; meetingId: string } }
  | { name: "restore"; home: string; from?: string; force: boolean }

/** What `kuroko sources <verb>` asks for of an account, or of a source to connect one of. */
export type SourceAction =
  | { verb: "connect"; source: SourceName; label?: string; options?: unknown }
  | { verb: "check" | "pause" | "resume" | "sync" | "sweep" | "remove"; accountId: string }
  | { verb: "configure"; accountId: string; containers: string[]; since: string | null }

/** A command that asks a core something and prints the answer. */
type Question = Exclude<Command, { name: "serve" | "restore" }>

/**
 * What a command has of its own process besides a client: a clock to time by, its environment, files to read, where its
 * lines go, and the signal that aborts when the process is told to end.
 */
interface Means {
  clock: Clock
  /** Whether the core the command asks was started for it, and so stops when the command ends. */
  ownCore: boolean
  /** The environment of the command's process, which `sources connect` reads a credential from. */
  env: CliIo["env"]
  files(root: string): Files
  stdout: CliIo["stdout"]
  signal: AbortSignal
}

/** What a command prints once it is done, and what went wrong with what it was asked to do, when something did. */
interface Answer {
  text: string
  problem?: string
}

type AnswerLine = EventParams<"answer.line">["line"]
type Account = MethodResult<"sources.list">["accounts"][number]

const USAGE = `usage: kuroko <command> [options]

  status [--home <dir>] [--json]
      print the health of the core, its background work and its sources
  doctor [--deep] [--home <dir>] [--json]
      run the core's checks: the database, search by meaning, the clock, each model provider's key,
      the speech-to-text key, each source's credential;
      --deep also has SQLite check every table, which holds the core meanwhile and is not done during a meeting
  diagnostics [--home <dir>]
      print the core's part of a diagnostics export, as JSON: counts, sizes, codes and settings, nothing a source or a meeting said
  serve [--home <dir>] [--dev]
      run the core in the foreground until interrupted; --dev also serves the development methods
  seed <folder> [--home <dir>]
      load a folder of made-up events, such as fixtures/workspaces/small, as a source
  search "<query>" [--home <dir>] [--limit <n>] [--source <name>] [--json]
      search what the sources hold; --source may be given more than once
  ask ["<question>"] [--meeting <id>] [--home <dir>] [--json]
      answer a question from the sources, the meeting or general knowledge, with what each line rests on, or say it is not recorded;
      --meeting names the meeting it is asked in, and alone answers what the other side said last in that meeting
  facts <key> [--home <dir>] [--json]
      print what the fact timeline holds of an issue or a pull request, named by its key such as ENG-101: who owns it,
      what state it is in and when it is due, each value with the days it held
  usage [--home <dir>] [--json]
      print what the model calls used, by day and by role, and what the speech-to-text streams came to, by day and by provider
  sources [--home <dir>] [--json]
      list the connected sources
  sources connect <source> [--label <text>] [--options <json>] [--home <dir>] [--json]
      connect an account of a source, for development: its credential is read from KUROKO_SOURCE_<SOURCE>_<SLOT>, as
      KUROKO_SOURCE_FIXTURE_TOKEN, and handed to the core that serves the folder, which holds it until it stops and saves it nowhere
  sources check <account> [--home <dir>] [--json]
      ask the source who the account's credential acts as, what it lacks and what can be read with it
  sources configure <account> [--container <id>] [--since <date>] [--home <dir>] [--json]
      choose what the account reads, of what its last check offered, and how far back; --container may be given more than once
  sources pause | resume | sync | remove <account> [--home <dir>] [--json]
      stop reading an account, read it again, read it now, or take it away with everything read through it
  sources sweep <account> [--home <dir>] [--json]
      compare now what Kuroko holds of each stream of the account with everything its source lists, as it does once a day:
      what the source then says was deleted is erased, and what it does not show is hidden
  rebuild index [--home <dir>]
      derive the search index again from the event log, in place
  rebuild facts [--home <dir>]
      read every issue's and pull request's record again from the event log and fold the fact timeline again, in place,
      writing only what differs from what is stored
  settings [--home <dir>] [--json]
      print every setting the core keeps
  settings set <key> <value> [--home <dir>] [--json]
      change one setting, then print them all; the value is JSON, and text that is not JSON is taken as a string
  secrets [--home <dir>] [--json]
      print which keys the core holds, never a key; a core takes its keys from the environment of whatever starts it
  replay <file> [--home <dir>] [--fast] [--keep]
      play a recorded session, such as fixtures/sessions/cutover-check-in.jsonl, and print its lines as the core stores them;
      --fast sends every event at once, and without --keep the meeting is erased when the replay ends
  meetings [--home <dir>] [--json]
      list the meetings the core keeps, newest first
  meetings show <id> [--home <dir>] [--json]
      print a meeting's lines
  meetings delete <id> [--home <dir>] [--json]
      erase a meeting: its lines, and what the event log and the search hold of them
  restore [--from <file>] [--force] [--home <dir>]
      put a backup in place of the database, the data folder's newest when --from is not given; no core may run on the folder,
      and a backup older than the newest erasure is refused unless --force: it would bring back what was erased after it

--home defaults to KUROKO_HOME, or else to the development data folder.`
const CLIENT_NAME = "kuroko-cli"
const EXIT_OK = 0
const EXIT_FAILED = 1
const EXIT_USAGE = 2
// What a shell reports of a command that a signal ended, 128 and the signal's number: here once its own core has stopped.
const EXIT_INTERRUPTED = { SIGINT: 130, SIGTERM: 143 } as const
const STOP_SIGNALS = ["SIGINT", "SIGTERM"] as const
const TEXT = { type: "string" } as const
const SWITCH = { type: "boolean" } as const
const MOST_HITS = 50
// As long a key as facts.get takes.
const MOST_KEY_CHARACTERS = 200
const ASK_WHAT = "ask needs a question, or --meeting <id> alone to answer what the other side said last in that meeting"
const FACTS_WHAT = "facts needs the key of an issue or a pull request, such as ENG-101"
const REBUILD_WHAT = "rebuild needs to be told what to rebuild: index or facts"
const SET_WHAT = "settings set needs a key and a value"
const SET_WHICH = `settings set needs the key of a setting: ${SETTING_KEYS.join(", ")}`
const MEETINGS_A_PAGE = 200
// The verbs of `sources` that take an account and nothing more. Each but `check` calls one method, and says one thing once it answered.
const SOURCE_VERBS = ["check", "pause", "resume", "sync", "sweep", "remove"] as const
const SOURCE_CALLS = {
  pause: "sources.pause",
  resume: "sources.resume",
  sync: "sources.syncNow",
  sweep: "sources.sweepNow",
  remove: "sources.remove"
} as const
const SOURCE_DONE = { pause: "paused", resume: "resumed", sync: "queued a read of", sweep: "queued a sweep of", remove: "removed" } as const
const SOURCES_WHAT = `sources takes one of: connect, configure, ${SOURCE_VERBS.join(", ")}`
const CONNECT_WHAT = `sources connect needs a source: ${SOURCE_NAMES.join(", ")}`
const SINCE_WHAT = "--since needs a date, as 2026-01-31, or a time, as 2026-01-31T09:00:00.000Z"
const NO_LASTING_CORE =
  "no core serves this data folder, and one started for this command forgets the credential as it stops: run `kuroko serve --dev` first"
const NO_CORE_TO_ERASE =
  "no core serves this data folder, and an account is erased in the background, by a core that goes on running: run `kuroko serve` first"
const NO_BACKUP = "no backup is in this data folder's backups: name one with --from <file>"
const RESTORE_WHILE_SERVED = "a core serves this data folder: quit Kuroko, or stop `kuroko serve`, then restore"
// Said first on a core the command started: the environment gives it no source's credential, so its source checks find none.
const CORE_OF_ITS_OWN =
  "No core runs on this data folder, so this command started one: it holds only the keys the environment gives, and no source's credential."
// The flags each verb of `sources` takes: those of the listing, and beside them its own.
const SOURCE_FLAGS = { home: TEXT, json: SWITCH } as const
const CONNECT_FLAGS = { ...SOURCE_FLAGS, label: TEXT, options: TEXT } as const
const CONFIGURE_FLAGS = { ...SOURCE_FLAGS, container: { ...TEXT, multiple: true }, since: TEXT } as const
const DAY = /^\d{4}-\d{2}-\d{2}$/
const ANSWER_EVENTS = ["answer.state", "answer.line", "answer.check", "answer.citations", "answer.done"] as const

/**
 * Runs one `kuroko` command to its exit status: 0 when it worked, 1 when it failed, 2 when it was not understood, 130 or 143 on a signal.
 * `platform` holds seams to use in place of the real ones in whatever core the command starts, whose keys come from `io.env` all the same.
 */
export async function run(argv: string[], io: CliIo, platform?: Partial<Platform>): Promise<number> {
  const interrupt = new AbortController()
  let endedBy: (typeof STOP_SIGNALS)[number] | undefined
  try {
    const command = parseCommand(argv, io)
    if (command.name === "serve") return await runCore({ home: command.home, devMethods: command.dev }, io, platform)
    if (command.name === "restore") {
      io.stdout.write(await restore(command, platform))
      return EXIT_OK
    }
    // Left to itself a signal ends the process at once, and with it a core the command started: whatever that core
    // would have erased or closed as it stopped would be left in the data folder.
    for (const signal of STOP_SIGNALS) {
      io.once(signal, () => {
        endedBy ??= signal
        interrupt.abort()
      })
    }
    // A core this command starts serves the development methods, which is how `seed` loads a folder, and like the one
    // `serve` runs it takes its keys from the environment.
    const seams = { ...platform, secrets: memorySecrets(secretsFromEnv(io.env)) }
    const core = { home: command.home, platform: seams, devMethods: true, client: CLIENT_NAME, signal: interrupt.signal }
    const means = { env: io.env, files: platform?.files ?? nodeFiles, stdout: io.stdout, signal: interrupt.signal }
    const { text, problem } = await withCore(core, (client, clock, ownCore) => answer(command, client, { clock, ownCore, ...means }))
    io.stdout.write(text)
    if (problem === undefined) return EXIT_OK
    io.stderr.write(`kuroko: ${problem}\n`)
    return EXIT_FAILED
  } catch (err) {
    if (err instanceof UsageError) {
      io.stderr.write(`kuroko: ${err.message}\n${USAGE}\n`)
      return EXIT_USAGE
    }
    // Whatever failed once the command was told to end, failed because of that: there is nothing to report but the signal.
    if (endedBy !== undefined) return EXIT_INTERRUPTED[endedBy]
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
    case "secrets":
    case "usage": {
      const flags = parseFlags(rest, { home: TEXT, json: SWITCH })
      return { name, home: homeOf(flags.home), json: flags.json ?? false }
    }
    case "doctor": {
      const flags = parseFlags(rest, { home: TEXT, json: SWITCH, deep: SWITCH })
      return { name, home: homeOf(flags.home), json: flags.json ?? false, deep: flags.deep ?? false }
    }
    case "diagnostics": {
      const flags = parseFlags(rest, { home: TEXT })
      return { name, home: homeOf(flags.home) }
    }
    case "sources": {
      // Read once with every flag a verb takes, to find the verb, and then with that verb's own: another verb's flag is unknown.
      const [verb] = parseFlagsAndArguments(rest, { ...CONNECT_FLAGS, ...CONFIGURE_FLAGS }).positionals
      const { flags, action } = sourceAction(verb, rest)
      const sources = { name, home: homeOf(flags.home), json: flags.json ?? false }
      return action === undefined ? sources : { ...sources, action }
    }
    case "ask": {
      const { flags, positionals } = parseFlagsAndArguments(rest, { home: TEXT, json: SWITCH, meeting: TEXT })
      const [question, ...surplus] = positionals
      if (surplus.length > 0) throw new UsageError(UNEXPECTED_ARGUMENT)
      if (flags.meeting === "") throw new UsageError("--meeting needs the id of a meeting")
      // Blanks alone are no question, and the core would refuse them: said here, where the message can say what to type.
      if (question === undefined ? flags.meeting === undefined : !saysSomething(question)) throw new UsageError(ASK_WHAT)
      return { name, home: homeOf(flags.home), json: flags.json ?? false, question, meetingId: flags.meeting }
    }
    case "facts": {
      const { flags, argument } = parseFlagsAndArgument(rest, { home: TEXT, json: SWITCH }, FACTS_WHAT)
      // Blanks alone name nothing, and the core refuses a longer key with less to say: said here, with what to type.
      if (!saysSomething(argument) || argument.length > MOST_KEY_CHARACTERS) throw new UsageError(FACTS_WHAT)
      return { name, home: homeOf(flags.home), json: flags.json ?? false, key: argument }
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
      if (argument !== "index" && argument !== "facts") throw new UsageError(REBUILD_WHAT)
      return { name, home: homeOf(flags.home), what: argument }
    }
    case "replay": {
      const { flags, argument } = parseFlagsAndArgument(rest, { home: TEXT, fast: SWITCH, keep: SWITCH }, "replay needs a file")
      return { name, home: homeOf(flags.home), file: argument, fast: flags.fast ?? false, keep: flags.keep ?? false }
    }
    case "meetings": {
      const { flags, positionals } = parseFlagsAndArguments(rest, { home: TEXT, json: SWITCH })
      const meetings = { name, home: homeOf(flags.home), json: flags.json ?? false }
      return positionals.length === 0 ? meetings : { ...meetings, action: meetingAction(positionals) }
    }
    case "restore": {
      const flags = parseFlags(rest, { home: TEXT, from: TEXT, force: SWITCH })
      if (flags.from === "") throw new UsageError("--from needs the file of a backup")
      return { name, home: homeOf(flags.home), from: flags.from, force: flags.force ?? false }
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

/** What a verb of `sources` asks for, read with the flags that verb takes, or throws UsageError; no verb at all lists the sources. */
function sourceAction(verb: string | undefined, rest: string[]): { flags: { home?: string; json?: boolean }; action?: SourceAction } {
  if (verb === undefined) return { flags: parseFlags(rest, SOURCE_FLAGS) }
  if (verb === "connect") {
    const { flags, positionals } = parseFlagsAndArguments(rest, CONNECT_FLAGS)
    const [, source, ...surplus] = positionals
    if (surplus.length > 0) throw new UsageError(UNEXPECTED_ARGUMENT)
    if (source === undefined || !isSourceName(source)) throw new UsageError(CONNECT_WHAT)
    if (flags.label === "") throw new UsageError("--label needs a name for the account")
    const options = flags.options === undefined ? undefined : jsonObject(flags.options)
    return { flags, action: { verb, source, label: flags.label, options } }
  }
  if (verb === "configure") {
    const { flags, positionals } = parseFlagsAndArguments(rest, CONFIGURE_FLAGS)
    const accountId = accountArgument(verb, positionals)
    const { container: containers = [] } = flags
    if (containers.includes("")) throw new UsageError("--container needs the id of something the last check offered")
    return { flags, action: { verb, accountId, containers, since: sinceFlag(flags.since) } }
  }
  const known = SOURCE_VERBS.find((other) => other === verb)
  if (known === undefined) throw new UsageError(SOURCES_WHAT)
  const { flags, positionals } = parseFlagsAndArguments(rest, SOURCE_FLAGS)
  return { flags, action: { verb: known, accountId: accountArgument(known, positionals) } }
}

/** The account that a verb of `sources` is followed by, or throws UsageError. */
function accountArgument(verb: SourceAction["verb"], [, accountId, ...surplus]: string[]): string {
  if (surplus.length > 0) throw new UsageError(UNEXPECTED_ARGUMENT)
  if (accountId === undefined || accountId === "") throw new UsageError(`sources ${verb} needs the id of an account`)
  return accountId
}

/** The time `--since` names, a date being its first moment in UTC; null, which reads everything, when the flag is left out. */
function sinceFlag(value: string | undefined): string | null {
  if (value === undefined) return null
  const time = DAY.test(value) ? `${value}T00:00:00.000Z` : value
  const read = Date.parse(time)
  // A day its month lacks is read as a day of the month after: only a time that reads back as it was written is taken.
  if (!TIME_SCHEMA.safeParse(time).success || Number.isNaN(read) || isoTime(read) !== time) throw new UsageError(SINCE_WHAT)
  return time
}

/** The object `--options` holds as JSON, or throws UsageError. */
function jsonObject(text: string): unknown {
  const value = jsonOrText(text)
  if (typeof value !== "object" || value === null || Array.isArray(value)) throw new UsageError("--options needs a JSON object")
  return value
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

/** What `show <id>` or `delete <id>` asks for, or throws UsageError. */
function meetingAction([verb, meetingId, ...surplus]: string[]): { verb: "show" | "delete"; meetingId: string } {
  if ((verb !== "show" && verb !== "delete") || surplus.length > 0) throw new UsageError(UNEXPECTED_ARGUMENT)
  if (meetingId === undefined || meetingId === "") throw new UsageError(`meetings ${verb} needs the id of a meeting`)
  return { verb, meetingId }
}

function jsonOrText(text: string): unknown {
  try {
    return JSON.parse(text)
  } catch {
    // Not JSON, so the text is the value: a note is typed without the quotes and escapes JSON would ask of it.
    return text
  }
}

/**
 * Puts a backup in place of the database, the data folder's newest unless one is named, through a core started for that alone
 * and stopped at once: none may serve the folder meanwhile. Returns what the command prints.
 */
async function restore({ home, from, force }: Extract<Command, { name: "restore" }>, platform?: Partial<Platform>): Promise<string> {
  const backup = from ?? newestBackup(homePaths(path.resolve(home)).backupsDir)?.file
  if (backup === undefined) throw new KurokoError(NO_BACKUP)
  let core: Core
  try {
    core = await startCore({ home, platform, restore: { from: backup, force } })
  } catch (err) {
    if (err instanceof HomeInUseError) throw new KurokoError(RESTORE_WHILE_SERVED, { cause: err })
    throw err
  }
  await core.stop()
  return describeRestored(path.basename(backup))
}

/** Asks a core what the command wants to know, and returns what the command prints; `means.stdout` takes what is printed meanwhile. */
async function answer(command: Question, client: Client, means: Means): Promise<Answer> {
  switch (command.name) {
    case "status": {
      const health = await client.call("health", {})
      const { accounts } = await client.call("sources.list", {})
      return { text: command.json ? json({ health, sources: accounts }) : describeStatus(health, accounts) }
    }
    case "doctor":
      return doctor(command, client, means.ownCore)
    case "diagnostics": {
      const health = await client.call("health", {})
      const report = await client.call("diagnostics.report", {})
      // Each line is made printable apart: JSON writes a line break inside a string as \n, so every one left is the layout's.
      const lines = JSON.stringify({ health, report }, null, 2).split("\n").map(printable)
      return { text: `${lines.join("\n")}\n` }
    }
    case "sources":
      return sources(command, client, means)
    case "seed":
      return seed(command.folder, client)
    case "search": {
      const { query, limit, sources } = command
      const found = await client.call("search.query", { query, limit, sources })
      return { text: command.json ? json(found) : describeSearch(found) }
    }
    case "ask":
      return ask(command, client, means.stdout)
    case "facts": {
      const held = await client.call("facts.get", { key: command.key })
      return { text: command.json ? json(held) : describeFacts(command.key, held) }
    }
    case "usage": {
      const used = await client.call("usage.summary", {})
      return { text: command.json ? json(used) : describeUsage(used) }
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
      if (command.what === "facts") return rebuildFacts(client)
      const rebuilt = await client.call("index.rebuild", {})
      const text = describeRebuild(rebuilt)
      const failed = rebuilt.accounts.reduce((units, account) => units + account.failed, 0)
      // A rebuild that left units as they were has not rebuilt the index, whatever else it cut again.
      return failed === 0 ? { text } : { text, problem: describeNotDerived(failed) }
    }
    case "replay": {
      // Resolved here: the recording is read by this process, wherever the core runs.
      const ended = await replay({ ...command, file: path.resolve(command.file) }, { client, ...means })
      return { text: describeReplay(ended, command.keep) }
    }
    case "meetings":
      return meetings(command, client)
  }
}

/**
 * Runs the core's checks and, when `deep` asks for it, then has SQLite check every table, whose check takes the place of the
 * store's. A check that failed fails the command; one that warns, or could not tell, does not.
 */
async function doctor({ json: asJson, deep }: Extract<Command, { name: "doctor" }>, client: Client, ownCore: boolean): Promise<Answer> {
  const { checks: ran } = await client.call("doctor.run", {})
  // Asked only once the run has answered: holding the core table by table would eat into the time the run's checks have.
  const stored = deep ? (await client.call("doctor.checkStore", {})).check : undefined
  const checks = stored === undefined ? ran : ran.map((check) => (check.id === "store" ? stored : check))
  const text = asJson ? json({ checks }) : `${ownCore ? `${CORE_OF_ITS_OWN}\n` : ""}${describeChecks(checks)}`
  return checks.some(({ status }) => status === "fail") ? { text, problem: "a check failed" } : { text }
}

async function sources({ json: asJson, action }: Extract<Command, { name: "sources" }>, client: Client, means: Means): Promise<Answer> {
  if (action === undefined) {
    const listed = await client.call("sources.list", {})
    return { text: asJson ? json(listed) : describeSources(listed.accounts) }
  }
  if (action.verb === "connect") return connect(action, asJson, client, means)
  const { accountId } = action
  if (action.verb === "check") return check(accountId, asJson, client)
  if (action.verb === "configure") {
    const { containers, since } = action
    const chosen = await client.call("sources.configure", { accountId, containers, since })
    // The core reads a container that is named twice once.
    const reads = `account ${printable(accountId)} reads ${counted(new Set(containers).size, "container")}\n`
    return { text: asJson ? json(chosen) : reads }
  }
  // Refused before the core is asked: one started for the command stops with it, and so with the removal it was asked for.
  if (action.verb === "remove" && means.ownCore) throw new KurokoError(NO_CORE_TO_ERASE)
  const done = await client.call(SOURCE_CALLS[action.verb], { accountId })
  return { text: asJson ? json(done) : `${SOURCE_DONE[action.verb]} account ${printable(accountId)}\n` }
}

/**
 * Connects an account of a source and hands the core each secret of it that the environment holds. A core that was started
 * for the command is handed none: it would forget the secret as the command ends, and nothing hands one to an account later.
 */
async function connect(
  { source, label, options }: Extract<SourceAction, { verb: "connect" }>,
  asJson: boolean,
  client: Client,
  { env, ownCore }: Pick<Means, "env" | "ownCore">
): Promise<Answer> {
  const found = SOURCE_SECRET_SLOTS[source].map((slot) => ({ slot, value: sourceSecretFromEnv(env, source, slot) }))
  // Refused before an account is made: one that can never be handed its credential would be left in the folder.
  if (ownCore && found.some(({ value }) => value !== undefined)) throw new KurokoError(NO_LASTING_CORE)
  const { accountId } = await client.call("sources.connect", { source, label, options })
  const notSet: string[] = []
  try {
    for (const { slot, value } of found) {
      if (value === undefined) notSet.push(sourceSecretVariable(source, slot))
      else await client.call("sources.setSecret", { accountId, slot, value })
    }
  } catch (err) {
    if (!(err instanceof RpcError) || err.code !== "unavailable") throw err
    // Not let out as it is: a command that only lost its core is run again from its start, and would connect a second account.
    const lost = `the connection to the core was lost after account ${accountId} was connected`
    const mend = `remove the account with \`kuroko sources remove ${accountId}\` before you connect again`
    throw new KurokoError(`${lost}, and its credential may not have been handed over: ${mend}`, { cause: err })
  }
  return { text: asJson ? json({ accountId, notSet }) : describeConnected(accountId, source, notSet) }
}

/**
 * Asks for a check of an account's credential, waits for it to end and says what the core then lists of it. A check that
 * stored nothing, as one made with a secret missing does, is told by the time of the last check being what it was before.
 */
async function check(accountId: string, asJson: boolean, client: Client): Promise<Answer> {
  await client.subscribe(["sources.changed"])
  const before = await listedAccount(client, accountId)
  await client.call("sources.check", { accountId })
  try {
    const account = await checkEnded(client, accountId)
    const { text, problem } = describeCheck(account, account.check?.at === before?.check?.at)
    return { text: asJson ? json(account) : text, problem }
  } catch (err) {
    if (!(err instanceof RpcError) || err.code !== "unavailable") throw err
    // Not let out as it is: a command that only lost its core is run again from its start, and would ask the source once more.
    throw new KurokoError(`the connection to the core was lost before the check of account ${accountId} had ended`, { cause: err })
  }
}

/**
 * An account as its core lists it once no check of it is under way: looked at now, and again whenever the core tells of it.
 * It is called once the check was asked for: a change the core told of before that says nothing of this check's end.
 */
function checkEnded(client: Client, accountId: string): Promise<Account> {
  const ended = new Promise<Account>((resolve, reject) => {
    const look = (): void => {
      void listedAccount(client, accountId).then((account) => {
        if (account === undefined) reject(new KurokoError("the account was removed before its check had ended"))
        else if (!account.checking) resolve(account)
      }, reject)
    }
    client.on("sources.changed", ({ accountIds }) => {
      if (accountIds.includes(accountId)) look()
    })
    look()
  })
  // A core that stops takes the connection with it: without this, a check whose end is never told would be waited for without end.
  const cutOff = client.closed.then((): never => {
    throw new RpcError("unavailable", "the connection to the core closed before the check had ended")
  })
  return Promise.race([ended, cutOff])
}

/** The account of that id as the core lists it now, or undefined when it lists none. */
async function listedAccount(client: Client, accountId: string): Promise<Account | undefined> {
  return (await client.call("sources.list", {})).accounts.find((account) => account.accountId === accountId)
}

async function meetings({ json: asJson, action }: Extract<Command, { name: "meetings" }>, client: Client): Promise<Answer> {
  if (action === undefined) {
    const listed = { meetings: await everyMeeting(client) }
    return { text: asJson ? json(listed) : describeMeetings(listed.meetings) }
  }
  const { verb, meetingId } = action
  if (verb === "show") {
    const shown = await client.call("meetings.get", { meetingId })
    return { text: asJson ? json(shown) : describeMeeting(shown) }
  }
  const erased = await client.call("meetings.delete", { meetingId })
  return { text: asJson ? json(erased) : `erased meeting ${printable(meetingId)}\n` }
}

/** Every meeting the core keeps, newest first, asked for a page at a time. */
async function everyMeeting(client: Client): Promise<MethodResult<"meetings.list">["meetings"]> {
  const all: MethodResult<"meetings.list">["meetings"] = []
  for (;;) {
    const { meetings: page } = await client.call("meetings.list", { limit: MEETINGS_A_PAGE, before: all.at(-1)?.startedAt })
    all.push(...page)
    if (page.length < MEETINGS_A_PAGE) return all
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

async function rebuildFacts(client: Client): Promise<Answer> {
  const rebuilt = await client.call("facts.rebuild", {})
  const text = describeTimelineRebuild(rebuilt)
  // A difference was put right, and is no problem; an item or a key that could not be read again keeps what it had.
  return rebuilt.failed === 0 ? { text } : { text, problem: describeNotRebuilt(rebuilt.failed) }
}

/**
 * Asks a question and follows its answer to its end. Each line is printed as it arrives, unless JSON was asked for; what is
 * returned comes after them: how the answer ended, what each line's check came to, the sources, and how long it took.
 */
async function ask(
  { question, meetingId, json: asJson }: Extract<Question, { name: "ask" }>,
  client: Client,
  stdout: CliIo["stdout"]
): Promise<Answer> {
  const lines: AnswerLine[] = []
  let citations: EventParams<"answer.citations">["citations"] = []
  // The question the core took from the meeting, when the command brought none: what its answer is an answer to.
  let taken: string | undefined
  // Known only once the core has taken the question; events that arrive before that are kept in `early`.
  const asked: { answerId: string | undefined } = { answerId: undefined }
  const early: (() => void)[] = []
  // The connection carries the events of every answer its core works out: this one's are known by the id the core gives it.
  const ofThisAnswer = <P extends { answerId: string }>(take: (params: P) => void) => {
    return function hear(params: P): void {
      if (asked.answerId === undefined) early.push(() => hear(params))
      else if (params.answerId === asked.answerId) take(params)
    }
  }
  const ended = new Promise<EventParams<"answer.done">>((resolve) => {
    client.on(
      "answer.state",
      ofThisAnswer((told: EventParams<"answer.state">) => {
        if (question !== undefined || told.question === undefined) return
        taken = told.question
        if (!asJson) stdout.write(describeQuestion(taken))
      })
    )
    client.on(
      "answer.line",
      ofThisAnswer(({ line }) => {
        lines.push(line)
        if (!asJson) stdout.write(describeAnswerLine(line))
      })
    )
    client.on(
      "answer.check",
      ofThisAnswer(({ n, state, reason }) => {
        const at = lines.findIndex((line) => line.n === n)
        const line = lines[at]
        if (line === undefined) return
        // A line that is withdrawn keeps its number and nothing else, as the core hands it back when it is read later.
        const withdrawn = state === "withdrawn" ? { text: "", citations: [], screenOnly: false, general: false, meeting: false } : {}
        lines[at] = { ...line, ...withdrawn, state, reason, confirmed: state === "confirmed" }
      })
    )
    client.on(
      "answer.citations",
      ofThisAnswer((told) => {
        citations = told.citations
      })
    )
    client.on(
      "answer.done",
      ofThisAnswer((end: EventParams<"answer.done">) => resolve(end))
    )
  })
  await client.subscribe([...ANSWER_EVENTS])
  asked.answerId = (await client.call("answer.ask", { question, meetingId })).answerId
  for (const hear of early.splice(0)) hear()
  // A core that stops takes the connection with it: without this, an answer whose end never came would be waited for without end.
  const cutOff = client.closed.then((): never => {
    throw new RpcError("unavailable", "the connection to the core closed before the answer had ended")
  })
  const end = await Promise.race([ended, cutOff])
  // A source that only a withdrawn line cited is no source of the answer any more.
  const cited = citations.filter(({ n }) => lines.some((line) => line.citations.includes(n)))
  const text = asJson ? json({ ...end, question: taken, lines, citations: cited }) : describeAnswerEnd(end, cited, lines)
  if (end.error === undefined) return { text }
  // Which key is missing is the first thing to know of a model that is not set up.
  const keysNotSet = end.error === "not_configured" ? await modelKeysNotSet(client) : []
  return { text, problem: describeAnswerFailure(end.error, keysNotSet) }
}

/** The keys a model provider's calls are made with that the core does not hold, each with the variable a core reads it from. */
async function modelKeysNotSet(client: Client): Promise<string[]> {
  const { secrets } = await client.call("secrets.status", {})
  const modelKeys = new Set<string>(PROVIDER_NAMES.map(keyNameOf))
  return secrets.filter(({ name, set }) => modelKeys.has(name) && !set).map(({ name }) => `${name} (${SECRET_VARIABLES[name]})`)
}

/** A value as one line of JSON, with nothing in it that a terminal would act on. */
function json(value: unknown): string {
  return `${printable(JSON.stringify(value))}\n`
}
