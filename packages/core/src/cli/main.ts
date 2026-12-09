import path from "node:path"
import {
  type Client,
  type EventParams,
  isSettingKey,
  type MethodResult,
  RpcError,
  saysSomething,
  SETTING_CHANGES_SCHEMA,
  SETTING_KEYS,
  type SettingChanges
} from "@kuroko/protocol"
import { describeFailure, type EntryHost, runCore } from "../entry"
import { withCore } from "../main"
import { keyNameOf } from "../models/config"
import { PROVIDER_NAMES } from "../models/types"
import type { Clock } from "../platform/clock"
import { KurokoError } from "../platform/errors"
import { type Files, nodeFiles } from "../platform/files"
import type { Platform } from "../platform/index"
import { defaultHome } from "../platform/paths"
import { memorySecrets, SECRET_VARIABLES, secretsFromEnv } from "../platform/secrets"
import { homeFlag, parseFlags, parseFlagsAndArgument, parseFlagsAndArguments, UNEXPECTED_ARGUMENT, UsageError } from "./flags"
import {
  describeAnswerEnd,
  describeAnswerFailure,
  describeAnswerLine,
  describeMeeting,
  describeMeetings,
  describeNotDerived,
  describeQuestion,
  describeRebuild,
  describeRejected,
  describeReplay,
  describeSearch,
  describeSecrets,
  describeSeed,
  describeSettings,
  describeSources,
  describeStatus,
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
  | { name: "status" | "sources" | "secrets" | "usage"; home: string; json: boolean }
  | { name: "settings"; home: string; json: boolean; changes?: SettingChanges }
  | { name: "serve"; home: string; dev: boolean }
  | { name: "seed"; home: string; folder: string }
  | { name: "search"; home: string; json: boolean; query: string; limit?: number; sources?: string[] }
  | { name: "ask"; home: string; json: boolean; question?: string; meetingId?: string }
  | { name: "rebuild"; home: string }
  | { name: "replay"; home: string; file: string; fast: boolean; keep: boolean }
  | { name: "meetings"; home: string; json: boolean; action?: { verb: "show" | "delete"; meetingId: string } }

/** A command that asks a core something and prints the answer. */
type Question = Exclude<Command, { name: "serve" }>

/**
 * What a command has of its own process besides a client: a clock to time by, files to read, where its lines go, and
 * the signal that aborts when the process is told to end.
 */
interface Means {
  clock: Clock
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

const USAGE = `usage: kuroko <command> [options]

  status [--home <dir>] [--json]
      print the health of the core, its background work and its sources
  serve [--home <dir>] [--dev]
      run the core in the foreground until interrupted; --dev also serves the development methods
  seed <folder> [--home <dir>]
      load a folder of made-up events, such as fixtures/workspaces/small, as a source
  search "<query>" [--home <dir>] [--limit <n>] [--source <name>] [--json]
      search what the sources hold; --source may be given more than once
  ask ["<question>"] [--meeting <id>] [--home <dir>] [--json]
      answer a question from what the sources hold, with the sources each line rests on, or say that it is not recorded;
      --meeting names the meeting it is asked in, and alone answers what the other side said last in that meeting
  usage [--home <dir>] [--json]
      print what the model calls used, by day and by role, and what the speech-to-text streams came to, by day and by provider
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
  replay <file> [--home <dir>] [--fast] [--keep]
      play a recorded session, such as fixtures/sessions/cutover-check-in.jsonl, and print its lines as the core stores them;
      --fast sends every event at once, and without --keep the meeting is erased when the replay ends
  meetings [--home <dir>] [--json]
      list the meetings the core keeps, newest first
  meetings show <id> [--home <dir>] [--json]
      print a meeting's lines
  meetings delete <id> [--home <dir>] [--json]
      erase a meeting: its lines, and what the event log and the search hold of them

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
const ASK_WHAT = "ask needs a question, or --meeting <id> alone to answer what the other side said last in that meeting"
const REBUILD_WHAT = "rebuild needs to be told what to rebuild: index"
const SET_WHAT = "settings set needs a key and a value"
const SET_WHICH = `settings set needs the key of a setting: ${SETTING_KEYS.join(", ")}`
const MEETINGS_A_PAGE = 200
const ANSWER_EVENTS = ["answer.state", "answer.line", "answer.citations", "answer.done"] as const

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
    const means = { files: platform?.files ?? nodeFiles, stdout: io.stdout, signal: interrupt.signal }
    const { text, problem } = await withCore(core, (client, clock) => answer(command, client, { clock, ...means }))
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
    case "sources":
    case "secrets":
    case "usage": {
      const flags = parseFlags(rest, { home: TEXT, json: SWITCH })
      return { name, home: homeOf(flags.home), json: flags.json ?? false }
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
    case "replay": {
      const { flags, argument } = parseFlagsAndArgument(rest, { home: TEXT, fast: SWITCH, keep: SWITCH }, "replay needs a file")
      return { name, home: homeOf(flags.home), file: argument, fast: flags.fast ?? false, keep: flags.keep ?? false }
    }
    case "meetings": {
      const { flags, positionals } = parseFlagsAndArguments(rest, { home: TEXT, json: SWITCH })
      const meetings = { name, home: homeOf(flags.home), json: flags.json ?? false }
      return positionals.length === 0 ? meetings : { ...meetings, action: meetingAction(positionals) }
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

/** Asks a core what the command wants to know, and returns what the command prints; `means.stdout` takes what is printed meanwhile. */
async function answer(command: Question, client: Client, means: Means): Promise<Answer> {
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
    case "ask":
      return ask(command, client, means.stdout)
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

/**
 * Asks a question and follows its answer to its end. Each line is printed as it arrives, unless JSON was asked for; what
 * is returned comes after them: the sources, how the answer ended, and how long it took.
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
  const text = asJson ? json({ ...end, question: taken, lines, citations }) : describeAnswerEnd(end, citations, lines)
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
