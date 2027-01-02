import fs from "node:fs"
import path from "node:path"
import {
  buildErrorResponse,
  buildNotification,
  buildSuccessResponse,
  type EventParams,
  type MethodResult,
  METHODS,
  PROTOCOL_VERSION,
  RpcError,
  SECRET_NAMES,
  SETTING_KEYS,
  SETTINGS
} from "@kuroko/protocol"
import { describe, expect, onTestFinished, test } from "vitest"
import { z } from "zod"
import packageJson from "../../package.json"
import { UsageError } from "../../src/cli/flags"
import { parseCommand } from "../../src/cli/main"
import { describeAnswerEnd, describeSearch } from "../../src/cli/print"
import { connectCore } from "../../src/client/index"
import { TRUNCATE_LOG_JOB } from "../../src/ingest/truncate"
import { ECHO_HOLD_MS } from "../../src/live/echo"
import { MEETING_REST_MS } from "../../src/server/scheduler"
import { backupDatabase, markErased, MIGRATIONS, openDatabase, openStore, writeSetting, type Db } from "../../src/store/index"
import { lockHome } from "../../src/platform/homeLock"
import type { HomePaths } from "../../src/platform/paths"
import { memorySecrets } from "../../src/platform/secrets"
import {
  confirming,
  createTestPlatform,
  FakeClock,
  fakeLoopDelay,
  isLineCheck,
  MemoryLogger,
  type TestPlatform
} from "../../src/testing/index"
import { standInCore } from "../client/support"
import { cutOffAtTheDoor, leaveStaleSocket, logRecords, ownTempHome, runProcess, temporary } from "../platform/support"
import { clockAfter, eventLoopTurn, excerptTitled, ownTestCore, REPORT, SETTINGS_AS_NEW, SMALL_WORKSPACE } from "../server/support"
import { tempDir } from "../store/support"
import { answeringCore, homeFlag, ownHost, runCommand, settled, SOURCES_WHAT } from "./support"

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

--home defaults to KUROKO_HOME, or else to the development data folder.
`

const HEALTHY = {
  status: "ok",
  coreVersion: packageJson.version,
  uptimeMs: 0,
  schemaVersion: MIGRATIONS.length,
  vectorSearch: true,
  eventLoopDelayMs: { p50: 0, p99: 0 },
  jobs: { pending: 0, running: 0, failed: 0 },
  sttProvider: null,
  session: "idle",
  models: { answer: false, embedding: false },
  vectors: { embedded: 0, waiting: 0 },
  notes: { read: 0, waiting: 0, failing: 0, failure: null, unembedded: 0 },
  backups: { newestAt: null, owed: false, failed: false, secondFolder: "none" }
}
// What `status --json` prints: the result of each of the two methods the command calls.
const STATUS_SCHEMA = z.strictObject({ health: METHODS.health.result, sources: METHODS["sources.list"].result.shape.accounts })
const DEV_METHODS_OFF =
  "kuroko: KurokoError: the core running on this data folder does not serve the development methods: " +
  "stop it, or run it with `kuroko serve --dev`\n"
const KEYWORD_ONLY = "keyword search only: search by meaning is off\n"
const KEYWORD_LEGS = { exact: "ok", keyword: "ok", vector: "off" }
// What status prints of the models and the vectors of a core that holds no key.
const NO_MODELS = ["answer model: not set up", "embedding model: not set up", "vectors: 0 embedded, 0 waiting"]
const ASK_WHAT = "ask needs a question, or --meeting <id> alone to answer what the other side said last in that meeting"
const FACTS_WHAT = "facts needs the key of an issue or a pull request, such as ENG-101"
const REBUILD_WHAT = "rebuild needs to be told what to rebuild: index or facts"
const SET_WHAT = "settings set needs a key and a value"
const SET_WHICH = `settings set needs the key of a setting: ${SETTING_KEYS.join(", ").replaceAll(".", "\\.")}`
// What the settings command prints after the notes: every other setting at its default, a line apiece.
const OTHER_SETTINGS_PRINTED = SETTING_KEYS.filter((key) => key !== "answer.notes")
  .map((key) => `${key}: ${JSON.stringify(SETTINGS[key].default)}\n`)
  .join("")
const NO_KEY_SET = SECRET_NAMES.map((name) => `${name}: not set\n`).join("")
const SMALL_ACCOUNT = 'fixture-small: fixture "small", connected, 70 events, 34 chunks, 0 failures'
const SMALL_STREAMS = ["docs", "github", "linear", "meetings", "people", "slack"].map(
  (stream) => `  ${stream}: last read at 2026-11-07T00:00:00.000Z`
)
// A hit and an account as a stand-in for a core answers with them, unless a test says otherwise.
const HIT = {
  chunkId: "c0ffee",
  source: "gdrive",
  unitKind: "document",
  title: "Quarterly plan",
  snippet: "The plan is ready.",
  url: null,
  ts: "2026-11-01T09:00:00.000Z",
  visibility: "private",
  score: 1.5,
  legs: ["keyword"]
}
// How a core lists an account it does not run itself, beside what the account holds, and a stream that no job reads.
const UNMANAGED = {
  managed: false,
  reading: null,
  preparing: null,
  configured: false,
  containers: [],
  since: null,
  identity: null,
  checking: false,
  check: null,
  secrets: [],
  candidate: null,
  code: []
}
const NOT_RUN = { lagMs: null, nextRunAt: null, limitedUntil: null, setAside: null, sweepHeld: null, sweepFailed: null, reading: null }
const ACCOUNT = {
  accountId: "fixture-plans",
  source: "fixture",
  label: "plans",
  status: "connected",
  ...UNMANAGED,
  streams: [],
  events: 1,
  chunks: 1,
  failures: 0
}
// What the stand-in for a core answers dev.seed with, unless a test says otherwise.
const SEEDED_ONE = { accountId: "fixture-stand-in", streams: 1, events: 1, chunks: 1, rejected: 0, heldBack: 0 }
// What a stand-in for a core tells of an answer: its source, the line that cites it, what the line's check came to and
// its end. Under them, what the command prints of such an answer.
const SOURCE_TOLD = {
  n: 1,
  chunkId: "c0ffee",
  source: "gdrive",
  title: "Quarterly plan",
  url: null,
  ts: "2026-11-01T09:00:00.000Z",
  visibility: "public" as const
}
const LINE_TOLD: EventParams<"answer.line">["line"] = {
  n: 1,
  kind: "headline",
  text: "The plan is ready.",
  citations: [1],
  screenOnly: false,
  general: false,
  meeting: false,
  state: "checking",
  reason: null,
  confirmed: false
}
const CHECK_TOLD = { n: 1, state: "not_confirmed", reason: "not_stated" } as const
const END_TOLD = {
  outcome: "cited",
  timings: { retrievalMs: 1, firstTextMs: 2, firstLineMs: 3, firstConfirmedMs: null, totalMs: 4 },
  legs: { exact: "ok", keyword: "ok", vector: "ok" }
} as const
const NOT_CONFIRMED =
  "not confirmed: the check did not find that a line's sources say it, or could not be made: read each such line with its source"
const WITHDRAWN = "withdrawn: the check found against a line printed above: disregard it"
const ANSWER_PRINTED = [
  "The plan is ready. [1]",
  "checks:",
  "  line 1: not confirmed (not_stated)",
  NOT_CONFIRMED,
  "sources:",
  "  [1] Quarterly plan (gdrive, 2026-11-01)",
  "timings: search 1 ms, first text 2 ms, first line 3 ms, total 4 ms",
  ""
]
const EVENTS_OF_ONE_STATUS = [
  "random_seeded",
  ...MIGRATIONS.map(() => "migration_applied"),
  "ready",
  "connection_opened",
  "connection_closed",
  "stopped"
]

/** A running core that serves the development methods and has loaded the small workspace, at a moment after all of it happened. */
async function loadedCore() {
  const testCore = await ownTestCore({ devMethods: true, clock: clockAfter(SMALL_WORKSPACE) })
  await testCore.client.call("dev.seed", { path: SMALL_WORKSPACE })
  return testCore
}

/**
 * A running core like `loadedCore`'s that also holds the key of the provider whose scripted stand-in answers, and in
 * which every chunk has its vector, unless it runs without the vector extension.
 */
async function coreWithModels(options: { vecExtensionPath?: null } = {}) {
  const secrets = memorySecrets({ "openai.apiKey": "made-up-openai-key-0123456789" })
  const testCore = await ownTestCore({ devMethods: true, clock: clockAfter(SMALL_WORKSPACE), secrets, ...options })
  const { chunks } = await testCore.client.call("dev.seed", { path: SMALL_WORKSPACE })
  const embedded = async (): Promise<boolean> => (await testCore.client.call("health", {})).vectors.embedded === chunks
  // The embedding worker takes a batch each time the clock lets the background work go on.
  for (let turns = 0; options.vecExtensionPath !== null && !(await embedded()); turns++) {
    if (turns === 500) throw new Error("the chunks did not get their vectors")
    testCore.platform.clock.advance(0)
    await eventLoopTurn()
  }
  return { ...testCore, llm: testCore.providers.openai }
}

/** What a stand-in for a core can do with a question it is asked. */
interface AskedCore {
  /** Answers the call with the id of the answer that was asked for. */
  answer(answerId: string): void
  /** Sends an event of an answer, as a core sends it to every connection that listens for it. */
  tell<E extends "answer.line" | "answer.check" | "answer.citations" | "answer.done">(event: E, params: EventParams<E>): void
  /** Closes the connection, as a core that dies does. */
  hangUp(): void
}

/**
 * A stand-in for a running core that answers hello, takes any subscription, and leaves each question it is asked to
 * `onAsk`, with the question's number among them. `questions` says how many it was asked.
 */
async function coreAsked(onAsk: (core: AskedCore, question: number) => void) {
  const greeting = { protocolVersion: PROTOCOL_VERSION, coreVersion: "9.8.7", capabilities: [], pid: 4242 }
  let questions = 0
  const standIn = await standInCore((request, connection) => {
    const send = (message: object): void => connection.send(JSON.stringify(message))
    if (request.method === "hello") send(buildSuccessResponse(request.id, greeting))
    // A subscription is answered with the topics it named.
    else if (request.method === "events.subscribe") send(buildSuccessResponse(request.id, request.params))
    else {
      questions += 1
      const answer = (answerId: string): void => send(buildSuccessResponse(request.id, { answerId }))
      onAsk({ answer, tell: (event, params) => send(buildNotification(event, params)), hangUp: () => connection.close() }, questions)
    }
  })
  return { home: path.dirname(path.dirname(standIn.socketPath)), questions: () => questions }
}

describe("parseCommand", () => {
  const io = { env: {}, homedir: "/Users/made-up" }

  test("reads status with the folder it names and whether JSON was asked for", () => {
    expect(parseCommand(["status", "--home", "/data/kuroko"], io)).toEqual({ name: "status", home: "/data/kuroko", json: false })
    expect(parseCommand(["status", "--json", "--home=/data/kuroko"], io)).toEqual({ name: "status", home: "/data/kuroko", json: true })
  })

  test("reads doctor with the folder it names, whether JSON was asked for and whether every table is to be checked", () => {
    const doctor = { name: "doctor", home: "/data/kuroko", json: false, deep: false }

    expect(parseCommand(["doctor", "--home", "/data/kuroko"], io)).toEqual(doctor)
    expect(parseCommand(["doctor", "--deep", "--json", "--home=/data/kuroko"], io)).toEqual({ ...doctor, json: true, deep: true })
  })

  test("reads diagnostics with the folder it names", () => {
    expect(parseCommand(["diagnostics", "--home", "/data/kuroko"], io)).toEqual({ name: "diagnostics", home: "/data/kuroko" })
    expect(parseCommand(["diagnostics", "--home=/data/kuroko"], io)).toEqual({ name: "diagnostics", home: "/data/kuroko" })
  })

  test("reads serve with the folder it names and whether the development methods were asked for", () => {
    expect(parseCommand(["serve", "--home", "relative/folder"], io)).toEqual({ name: "serve", home: "relative/folder", dev: false })
    expect(parseCommand(["serve", "--dev", "--home=/data/kuroko"], io)).toEqual({ name: "serve", home: "/data/kuroko", dev: true })
  })

  test("reads sources as it reads status", () => {
    expect(parseCommand(["sources", "--home", "/data/kuroko"], io)).toEqual({ name: "sources", home: "/data/kuroko", json: false })
    expect(parseCommand(["sources", "--json", "--home=/data/kuroko"], io)).toEqual({ name: "sources", home: "/data/kuroko", json: true })
  })

  test("reads seed with the folder to load, wherever among the options it stands", () => {
    const seed = { name: "seed", home: "/data/kuroko", folder: "fixtures/made-up" }

    expect(parseCommand(["seed", "fixtures/made-up", "--home", "/data/kuroko"], io)).toEqual(seed)
    expect(parseCommand(["seed", "--home", "/data/kuroko", "fixtures/made-up"], io)).toEqual(seed)
  })

  test("reads rebuild when it is told to rebuild the index, wherever among the options that stands", () => {
    const rebuild = { name: "rebuild", home: "/data/kuroko", what: "index" }

    expect(parseCommand(["rebuild", "index", "--home", "/data/kuroko"], io)).toEqual(rebuild)
    expect(parseCommand(["rebuild", "--home=/data/kuroko", "index"], io)).toEqual(rebuild)
  })

  test("reads rebuild when it is told to rebuild the facts, wherever among the options that stands", () => {
    const rebuild = { name: "rebuild", home: "/data/kuroko", what: "facts" }

    expect(parseCommand(["rebuild", "facts", "--home", "/data/kuroko"], io)).toEqual(rebuild)
    expect(parseCommand(["rebuild", "--home", "/data/kuroko", "facts"], io)).toEqual(rebuild)
  })

  test("reads secrets as it reads status", () => {
    expect(parseCommand(["secrets", "--home", "/data/kuroko"], io)).toEqual({ name: "secrets", home: "/data/kuroko", json: false })
    expect(parseCommand(["secrets", "--json", "--home=/data/kuroko"], io)).toEqual({ name: "secrets", home: "/data/kuroko", json: true })
  })

  test("reads settings alone as the wish to see them, as it reads status", () => {
    expect(parseCommand(["settings", "--home", "/data/kuroko"], io)).toEqual({ name: "settings", home: "/data/kuroko", json: false })
    expect(parseCommand(["settings", "--json", "--home=/data/kuroko"], io)).toEqual({ name: "settings", home: "/data/kuroko", json: true })
  })

  test("reads settings set with the setting and its new value, wherever among the options they stand", () => {
    const set = { name: "settings", home: "/data/kuroko", json: false, changes: { "answer.notes": "I lead the wombat team." } }

    expect(parseCommand(["settings", "set", "answer.notes", "I lead the wombat team.", "--home", "/data/kuroko"], io)).toEqual(set)
    expect(parseCommand(["settings", "--home", "/data/kuroko", "set", "answer.notes", "I lead the wombat team."], io)).toEqual(set)
    expect(parseCommand(["settings", "set", "--json", "answer.notes", "I lead the wombat team.", "--home=/data/kuroko"], io)).toEqual({
      ...set,
      json: true
    })
  })

  test.each([
    ["a JSON string, for the string it writes", '"Two lines:\\nthe second."', "Two lines:\nthe second."],
    ["a JSON string that holds what JSON would read otherwise", '"12"', "12"],
    ["text that is not JSON, for the text it is", "wombat team, since March", "wombat team, since March"],
    ["text that only begins like JSON, for the text it is", '{"lead": wombat', '{"lead": wombat'],
    ["nothing at all, for the empty string", "", ""]
  ])("reads the value of settings set as JSON: %s", (_label, typed, value) => {
    expect(parseCommand(["settings", "set", "answer.notes", typed], io)).toMatchObject({ changes: { "answer.notes": value } })
  })

  test("reads what follows -- as the value of settings set even when it begins with a dash", () => {
    expect(parseCommand(["settings", "set", "answer.notes", "--", "-wombat"], io)).toMatchObject({ changes: { "answer.notes": "-wombat" } })
  })

  test("reads search with its query alone, leaving the limit and the sources to the core", () => {
    expect(parseCommand(["search", "who owns the rollout", "--home", "/data/kuroko"], io)).toEqual({
      name: "search",
      home: "/data/kuroko",
      json: false,
      query: "who owns the rollout"
    })
  })

  test("reads search with a limit, with each source it names, and with whether JSON was asked for", () => {
    const argv = ["search", "--limit", "5", "--source", "slack", "rollout", "--json", "--source=linear", "--home", "/data/kuroko"]

    expect(parseCommand(argv, io)).toEqual({
      name: "search",
      home: "/data/kuroko",
      json: true,
      query: "rollout",
      limit: 5,
      sources: ["slack", "linear"]
    })
    expect(parseCommand(["search", "rollout", "--limit=1"], io)).toMatchObject({ limit: 1 })
    expect(parseCommand(["search", "rollout", "--limit", "50"], io)).toMatchObject({ limit: 50 })
  })

  test("reads replay with the recording to play, and whether to send it at once and whether to keep the meeting", () => {
    const replay = { name: "replay", home: "/data/kuroko", file: "sessions/made-up.jsonl", fast: false, keep: false }

    expect(parseCommand(["replay", "sessions/made-up.jsonl", "--home", "/data/kuroko"], io)).toEqual(replay)
    expect(parseCommand(["replay", "--fast", "--home=/data/kuroko", "sessions/made-up.jsonl"], io)).toEqual({ ...replay, fast: true })
    expect(parseCommand(["replay", "sessions/made-up.jsonl", "--keep", "--fast", "--home", "/data/kuroko"], io)).toEqual({
      ...replay,
      fast: true,
      keep: true
    })
  })

  test("reads meetings alone as the wish to list them, and with show or delete as the wish for one meeting", () => {
    const meetings = { name: "meetings", home: "/data/kuroko", json: false }

    expect(parseCommand(["meetings", "--home", "/data/kuroko"], io)).toEqual(meetings)
    expect(parseCommand(["meetings", "--json", "--home=/data/kuroko"], io)).toEqual({ ...meetings, json: true })
    expect(parseCommand(["meetings", "show", "meeting-1", "--home", "/data/kuroko"], io)).toEqual({
      ...meetings,
      action: { verb: "show", meetingId: "meeting-1" }
    })
    expect(parseCommand(["meetings", "--home", "/data/kuroko", "delete", "--json", "meeting-1"], io)).toEqual({
      ...meetings,
      json: true,
      action: { verb: "delete", meetingId: "meeting-1" }
    })
  })

  test("reads restore with the backup it names, if any, and whether it is to be put in place though it is older than an erasure", () => {
    const restore = { name: "restore", home: "/data/kuroko", force: false }

    expect(parseCommand(["restore", "--home", "/data/kuroko"], io)).toEqual(restore)
    expect(parseCommand(["restore", "--from", "backups/made-up.db", "--home=/data/kuroko"], io)).toEqual({
      ...restore,
      from: "backups/made-up.db"
    })
    expect(parseCommand(["restore", "--force", "--home", "/data/kuroko", "--from=/kept/made-up.db"], io)).toEqual({
      ...restore,
      from: "/kept/made-up.db",
      force: true
    })
  })

  test("reads ask with its question, wherever among the options it stands, and whether JSON was asked for", () => {
    const asked = { name: "ask", home: "/data/kuroko", json: false, question: "Who owns the rollout?" }

    expect(parseCommand(["ask", "Who owns the rollout?", "--home", "/data/kuroko"], io)).toEqual(asked)
    expect(parseCommand(["ask", "--home", "/data/kuroko", "--json", "Who owns the rollout?"], io)).toEqual({ ...asked, json: true })
    expect(parseCommand(["ask", "--home", "/data/kuroko", "--", "-who owns it?"], io)).toMatchObject({ question: "-who owns it?" })
  })

  test("reads ask with the meeting the question is asked in, and with a meeting alone, which leaves the question to be taken from it", () => {
    const asked = { name: "ask", home: "/data/kuroko", json: false, question: "Who owns it?", meetingId: "meeting-1" }

    expect(parseCommand(["ask", "Who owns it?", "--meeting", "meeting-1", "--home", "/data/kuroko"], io)).toEqual(asked)
    expect(parseCommand(["ask", "--meeting=meeting-1", "--home", "/data/kuroko", "--json", "Who owns it?"], io)).toEqual({
      ...asked,
      json: true
    })
    expect(parseCommand(["ask", "--home", "/data/kuroko", "--meeting", "meeting-1"], io)).toStrictEqual({
      name: "ask",
      home: "/data/kuroko",
      json: false,
      question: undefined,
      meetingId: "meeting-1"
    })
  })

  test("reads facts with the key to look up, wherever among the options it stands, and whether JSON was asked for", () => {
    const facts = { name: "facts", home: "/data/kuroko", json: false, key: "ENG-101" }

    expect(parseCommand(["facts", "ENG-101", "--home", "/data/kuroko"], io)).toEqual(facts)
    expect(parseCommand(["facts", "--json", "--home=/data/kuroko", "#214"], io)).toEqual({ ...facts, json: true, key: "#214" })
    // As long a key as the core takes.
    expect(parseCommand(["facts", "k".repeat(200), "--home", "/data/kuroko"], io)).toEqual({ ...facts, key: "k".repeat(200) })
  })

  test("reads usage as it reads status", () => {
    expect(parseCommand(["usage", "--home", "/data/kuroko"], io)).toEqual({ name: "usage", home: "/data/kuroko", json: false })
    expect(parseCommand(["usage", "--json", "--home", "/data/kuroko"], io)).toEqual({ name: "usage", home: "/data/kuroko", json: true })
  })

  test("reads what follows -- as the query even when it begins with a dash", () => {
    expect(parseCommand(["search", "--home", "/data/kuroko", "--", "-rollout"], io)).toMatchObject({ query: "-rollout" })
  })

  test("a command without --home gets the development data folder, never the installed app's", () => {
    const development = "/Users/made-up/Library/Application Support/Kuroko-dev"

    expect(parseCommand(["status"], io)).toEqual({ name: "status", home: development, json: false })
    expect(parseCommand(["serve"], io)).toEqual({ name: "serve", home: development, dev: false })
    expect(parseCommand(["doctor", "--deep"], io)).toMatchObject({ home: development })
    expect(parseCommand(["diagnostics"], io)).toEqual({ name: "diagnostics", home: development })
    expect(parseCommand(["sources"], io)).toMatchObject({ home: development })
    expect(parseCommand(["seed", "fixtures/made-up"], io)).toMatchObject({ home: development })
    expect(parseCommand(["search", "rollout"], io)).toMatchObject({ home: development })
    expect(parseCommand(["facts", "ENG-101"], io)).toMatchObject({ home: development })
    expect(parseCommand(["rebuild", "index"], io)).toMatchObject({ home: development })
    expect(parseCommand(["rebuild", "facts"], io)).toMatchObject({ home: development })
    expect(parseCommand(["settings"], io)).toMatchObject({ home: development })
    expect(parseCommand(["settings", "set", "answer.notes", "made-up notes"], io)).toMatchObject({ home: development })
    expect(parseCommand(["secrets"], io)).toMatchObject({ home: development })
    expect(parseCommand(["replay", "sessions/made-up.jsonl"], io)).toMatchObject({ home: development })
    expect(parseCommand(["meetings"], io)).toMatchObject({ home: development })
    expect(parseCommand(["meetings", "show", "meeting-1"], io)).toMatchObject({ home: development })
  })

  test("a command without --home gets KUROKO_HOME when it is set", () => {
    const withOverride = { env: { KUROKO_HOME: "/data/elsewhere" }, homedir: "/Users/made-up" }

    expect(parseCommand(["serve"], withOverride)).toEqual({ name: "serve", home: "/data/elsewhere", dev: false })
    expect(parseCommand(["serve", "--home", "/data/kuroko"], withOverride)).toEqual({ name: "serve", home: "/data/kuroko", dev: false })
    expect(parseCommand(["seed", "fixtures/made-up"], withOverride)).toMatchObject({ home: "/data/elsewhere" })
  })

  test.each([
    [[], "no command given"],
    [["wombat-value"], "unknown command"],
    [["--home", "/data/kuroko", "status"], "unknown command"],
    [["status", "--wombat-value"], "unknown option"],
    [["status", "-h"], "unknown option"],
    [["serve", "--json"], "unknown option"],
    [["status", "--home"], "an option is missing its value, or was given one it does not take"],
    [["status", "--json=wombat-value"], "an option is missing its value, or was given one it does not take"],
    [["status", "wombat-value"], "unexpected argument"],
    [["status", "--home="], "--home needs a folder"],
    [["serve", "--home", ""], "--home needs a folder"],
    [["serve", "--dev=wombat-value"], "an option is missing its value, or was given one it does not take"],
    [["doctor", "store"], "unexpected argument"],
    [["doctor", "--dev"], "unknown option"],
    [["doctor", "--deep=wombat-value"], "an option is missing its value, or was given one it does not take"],
    [["doctor", "--home="], "--home needs a folder"],
    [["diagnostics", "report"], "unexpected argument"],
    [["diagnostics", "--json"], "unknown option"],
    [["diagnostics", "--home="], "--home needs a folder"],
    [["sources", "wombat-value"], SOURCES_WHAT],
    [["sources", "--dev"], "unknown option"],
    [["seed"], "seed needs a folder"],
    [["seed", "--home", "/data/kuroko"], "seed needs a folder"],
    [["seed", ""], "seed needs a folder"],
    [["seed", "wombat-value", "numbat-value"], "unexpected argument"],
    [["seed", "wombat-value", "--json"], "unknown option"],
    [["seed", "wombat-value", "--home="], "--home needs a folder"],
    [["search"], "search needs a query"],
    [["search", "--limit", "5"], "search needs a query"],
    [["search", ""], "search needs a query"],
    [["search", "wombat-value", "numbat-value"], "unexpected argument"],
    [["search", "wombat-value", "--limit", "0"], "--limit needs a whole number from 1 to 50"],
    [["search", "wombat-value", "--limit", "51"], "--limit needs a whole number from 1 to 50"],
    [["search", "wombat-value", "--limit", "2.5"], "--limit needs a whole number from 1 to 50"],
    [["search", "wombat-value", "--limit", "numbat-value"], "--limit needs a whole number from 1 to 50"],
    [["search", "wombat-value", "--limit="], "--limit needs a whole number from 1 to 50"],
    [["search", "wombat-value", "--limit", "0x10"], "--limit needs a whole number from 1 to 50"],
    [["search", "wombat-value", "--limit"], "an option is missing its value, or was given one it does not take"],
    [["search", "wombat-value", "--source="], "--source needs a name"],
    [["search", "wombat-value", "--source", "slack", "--source", ""], "--source needs a name"],
    [["search", "-wombat-value"], "unknown option"],
    [["ask"], ASK_WHAT],
    [["ask", "--json"], ASK_WHAT],
    [["ask", ""], ASK_WHAT],
    [["ask", "", "--meeting", "wombat-value"], ASK_WHAT],
    [["ask", "  "], ASK_WHAT],
    [["ask", " \t", "--meeting", "wombat-value"], ASK_WHAT],
    [["ask", "\u200B", "--meeting", "wombat-value"], ASK_WHAT],
    [["ask", "--meeting", ""], "--meeting needs the id of a meeting"],
    [["ask", "wombat-value", "--meeting="], "--meeting needs the id of a meeting"],
    [["ask", "wombat-value", "--meeting"], "an option is missing its value, or was given one it does not take"],
    [["ask", "--meeting", "wombat-value", "numbat-value", "quokka-value"], "unexpected argument"],
    [["ask", "wombat-value", "numbat-value"], "unexpected argument"],
    [["ask", "wombat-value", "--limit", "3"], "unknown option"],
    [["ask", "wombat-value", "--home="], "--home needs a folder"],
    [["facts"], FACTS_WHAT],
    [["facts", "--json"], FACTS_WHAT],
    [["facts", ""], FACTS_WHAT],
    [["facts", "  "], FACTS_WHAT],
    [["facts", "\u200B"], FACTS_WHAT],
    [["facts", "k".repeat(201)], FACTS_WHAT],
    [["facts", "wombat-value", "numbat-value"], "unexpected argument"],
    [["facts", "wombat-value", "--limit", "2"], "unknown option"],
    [["facts", "wombat-value", "--home="], "--home needs a folder"],
    [["usage", "wombat-value"], "unexpected argument"],
    [["usage", "--since", "2026-12-01"], "unknown option"],
    [["rebuild"], REBUILD_WHAT],
    [["rebuild", "--home", "/data/kuroko"], REBUILD_WHAT],
    [["rebuild", ""], REBUILD_WHAT],
    [["rebuild", "wombat-value"], REBUILD_WHAT],
    [["rebuild", "Index"], REBUILD_WHAT],
    [["rebuild", "index", "wombat-value"], "unexpected argument"],
    [["rebuild", "index", "--json"], "unknown option"],
    [["rebuild", "index", "--home="], "--home needs a folder"],
    [["rebuild", "Facts"], REBUILD_WHAT],
    [["rebuild", "facts", "wombat-value"], "unexpected argument"],
    [["rebuild", "facts", "--json"], "unknown option"],
    [["secrets", "wombat-value"], "unexpected argument"],
    [["secrets", "set", "openai.apiKey", "wombat-value"], "unexpected argument"],
    [["secrets", "--dev"], "unknown option"],
    [["settings", "wombat-value"], "unexpected argument"],
    [["settings", "get", "answer.notes"], "unexpected argument"],
    [["settings", "--dev"], "unknown option"],
    [["settings", "--home="], "--home needs a folder"],
    [["settings", "set"], SET_WHAT],
    [["settings", "set", "answer.notes"], SET_WHAT],
    [["settings", "set", "--home", "/data/kuroko"], SET_WHAT],
    [["settings", "set", "answer.notes", "wombat-value", "numbat-value"], "unexpected argument"],
    [["settings", "set", "wombat-key", "numbat-value"], SET_WHICH],
    [["settings", "set", "Answer.Notes", "numbat-value"], SET_WHICH],
    [["settings", "set", "__proto__", "numbat-value"], SET_WHICH],
    [["settings", "set", "answer.notes", "7"], "the value does not fit answer\\.notes: invalid_type"],
    [["settings", "set", "answer.notes", "null"], "the value does not fit answer\\.notes: invalid_type"],
    [["settings", "set", "answer.notes", '["wombat-value"]'], "the value does not fit answer\\.notes: invalid_type"],
    [["settings", "set", "answer.notes", "w".repeat(4_001)], "the value does not fit answer\\.notes: too_big"],
    [
      ["settings", "set", "models.endpoints", '{"openai":"http://192.168.1.20:8787/v1"}'],
      "the value does not fit models\\.endpoints: custom"
    ],
    [["settings", "set", "answer.notes", "-wombat-value"], "unknown option"],
    [["settings", "set", "stt.provider", "wombat-value"], "the value does not fit stt\\.provider: invalid_value"],
    [["settings", "set", "stt.endpoints", '{"deepgram":"ws://wombat.example.test"}'], "the value does not fit stt\\.endpoints: custom"],
    [["replay"], "replay needs a file"],
    [["replay", "--fast", "--home", "/data/kuroko"], "replay needs a file"],
    [["replay", ""], "replay needs a file"],
    [["replay", "wombat-value", "numbat-value"], "unexpected argument"],
    [["replay", "wombat-value", "--json"], "unknown option"],
    [["replay", "wombat-value", "--fast=numbat-value"], "an option is missing its value, or was given one it does not take"],
    [["replay", "wombat-value", "--home="], "--home needs a folder"],
    [["meetings", "wombat-value"], "unexpected argument"],
    [["meetings", "list"], "unexpected argument"],
    [["meetings", "show"], "meetings show needs the id of a meeting"],
    [["meetings", "show", ""], "meetings show needs the id of a meeting"],
    [["meetings", "delete", "--home", "/data/kuroko"], "meetings delete needs the id of a meeting"],
    [["meetings", "show", "wombat-value", "numbat-value"], "unexpected argument"],
    [["meetings", "Delete", "wombat-value"], "unexpected argument"],
    [["meetings", "--keep"], "unknown option"],
    [["meetings", "--home="], "--home needs a folder"],
    [["restore", "wombat-value"], "unexpected argument"],
    [["restore", "--from", "wombat-value", "numbat-value"], "unexpected argument"],
    [["restore", "--from"], "an option is missing its value, or was given one it does not take"],
    [["restore", "--from="], "--from needs the file of a backup"],
    [["restore", "--force=wombat-value"], "an option is missing its value, or was given one it does not take"],
    [["restore", "--json"], "unknown option"],
    [["restore", "--home="], "--home needs a folder"]
  ])("%j is a usage error that says what is wrong without repeating what was typed", (argv, reason) => {
    expect(() => parseCommand(argv, io)).toThrow(UsageError)
    expect(() => parseCommand(argv, io)).toThrow(new RegExp(`^${reason}$`))
  })
})

describe("kuroko status", () => {
  test("prints the health of the core that is running on the data folder, and leaves it running", async () => {
    const loopDelay = fakeLoopDelay()
    const { home, client, platform } = await ownTestCore({ loopDelay })
    platform.clock.advance(90_061)
    loopDelay.set({ p50: 1.26, p99: 37.449 })
    const host = ownHost()

    expect(await runCommand(["status", ...homeFlag(home)], host)).toBe(0)

    expect(host.stdout()).toBe(
      [
        "status: ok",
        `core version: ${packageJson.version}`,
        "uptime: 90061 ms",
        `schema version: ${MIGRATIONS.length}`,
        "vector search: available",
        ...NO_MODELS,
        "event-loop delay: p50 1.3 ms, p99 37.4 ms",
        "background jobs: 0 waiting, 0 running, 0 failed",
        "speech-to-text: not set up",
        "session: idle",
        "backups: newest none, second folder none",
        "sources: none",
        ""
      ].join("\n")
    )
    expect(host.stderr()).toBe("")
    expect(await client.call("health", {})).toMatchObject({ status: "ok" })
    // The harness's own client and the command's: the command talked to this core instead of starting another.
    expect(platform.logger.records.filter((record) => record.event === "connection_opened")).toHaveLength(2)
  })

  test("prints the queue's depth as the core reports it, and each source with what it holds and how its streams stand", async () => {
    const jobs = { pending: 7, running: 1, failed: 2 }
    const accounts: MethodResult<"sources.list">["accounts"] = [
      {
        accountId: "acct-work",
        source: "slack",
        label: 'The "made-up" workspace',
        status: "error",
        ...UNMANAGED,
        streams: [
          { stream: "channel:launch", lastOkAt: "2026-03-02T09:00:00.000Z", lastError: null, ...NOT_RUN },
          { stream: "channel:random", lastOkAt: "2026-03-01T09:00:00.000Z", lastError: "ECONNRESET", ...NOT_RUN },
          { stream: "channel:new", lastOkAt: null, lastError: null, ...NOT_RUN }
        ],
        events: 1,
        chunks: 2,
        failures: 1
      },
      {
        accountId: "acct-side",
        source: "linear",
        label: "Tickets",
        status: "paused",
        ...UNMANAGED,
        streams: [],
        events: 0,
        chunks: 0,
        failures: 0
      }
    ]
    const standIn = await answeringCore({ health: { ...HEALTHY, jobs }, "sources.list": { accounts } })
    const host = ownHost()

    expect(await runCommand(["status", ...homeFlag(standIn.home)], host)).toBe(0)

    expect(host.stdout().split("\n").slice(9)).toEqual([
      "background jobs: 7 waiting, 1 running, 2 failed",
      "speech-to-text: not set up",
      "session: idle",
      "backups: newest none, second folder none",
      "sources:",
      '  acct-work: slack "The \\"made-up\\" workspace", error, 1 event, 2 chunks, 1 failure',
      "    channel:launch: last read at 2026-03-02T09:00:00.000Z",
      "    channel:random: last read at 2026-03-01T09:00:00.000Z, last run failed with ECONNRESET",
      "    channel:new: never read through",
      '  acct-side: linear "Tickets", paused, 0 events, 0 chunks, 0 failures',
      ""
    ])
  })

  test("prints how far each stream's first read has got and its time left, then how far the work that makes it searchable has got", async () => {
    const streams = [
      { stream: "channel:launch", lastOkAt: null, lastError: null, ...NOT_RUN, reading: { fraction: 0.425, leftMs: 480_000 } },
      { stream: "channel:new", lastOkAt: null, lastError: null, ...NOT_RUN, reading: { fraction: null, leftMs: null } }
    ]
    const account = { source: "slack", status: "connected", ...UNMANAGED, events: 1, chunks: 2, failures: 0 }
    const accounts = [
      { ...account, accountId: "acct-reading", label: "Reading", streams },
      { ...account, accountId: "acct-ready", label: "Going", streams: [], preparing: { fraction: 0.75, leftMs: 89_999, held: null } },
      { ...account, accountId: "acct-new", label: "Untimed", streams: [], preparing: { fraction: 0, leftMs: null, held: null } },
      { ...account, accountId: "acct-held", label: "Held", streams: [], preparing: { fraction: 0.5, leftMs: null, held: "meeting" } }
    ]
    const standIn = await answeringCore({ health: HEALTHY, "sources.list": { accounts } })
    const host = ownHost()

    expect(await runCommand(["status", ...homeFlag(standIn.home)], host)).toBe(0)

    expect(host.stdout().split("\n").slice(14)).toEqual([
      '  acct-reading: slack "Reading", connected, 1 event, 2 chunks, 0 failures',
      "    channel:launch: never read through, first read under way, 42% of it, about 8 min left",
      "    channel:new: never read through, first read under way",
      '  acct-ready: slack "Going", connected, 1 event, 2 chunks, 0 failures, getting ready for search, 75% of it, about 1 min left',
      '  acct-new: slack "Untimed", connected, 1 event, 2 chunks, 0 failures, getting ready for search, 0% of it',
      '  acct-held: slack "Held", connected, 1 event, 2 chunks, 0 failures, getting ready for search, 50% of it, paused until the meeting ends',
      ""
    ])
  })

  test("prints how the copy of each repository's code stands, by the name the account's last check gave it", async () => {
    const answer = {
      problem: null,
      missing: [],
      containers: [{ id: "7001", name: "made-up/ledger", visibility: "private" }],
      expiresAt: null
    }
    const copy = { committedAt: "2026-03-01T09:00:00.000Z", files: 1_270, checkedAt: null, reading: null, error: null }
    const code = [
      { ...copy, container: "7001" },
      { ...copy, container: "7002", files: 1, reading: { done: 40, total: 100 } },
      { ...copy, container: "7003", committedAt: null, files: 0, error: "forbidden" }
    ]
    const account = {
      ...UNMANAGED,
      accountId: "acct-code",
      source: "github",
      label: "Code",
      status: "connected",
      streams: [],
      events: 1,
      chunks: 2,
      failures: 0
    }
    const standIn = await answeringCore({
      health: HEALTHY,
      "sources.list": { accounts: [{ ...account, check: { at: "2026-03-02T09:00:00.000Z", error: null, answer }, code }] }
    })
    const host = ownHost()

    expect(await runCommand(["status", ...homeFlag(standIn.home)], host)).toBe(0)

    expect(host.stdout().split("\n").slice(14)).toEqual([
      '  acct-code: github "Code", connected, 1 event, 2 chunks, 0 failures',
      "    code of made-up/ledger: 1270 files as of 2026-03-01T09:00:00.000Z",
      "    code of 7002: 1 file as of 2026-03-01T09:00:00.000Z, reading 40 of 100 files",
      "    code of 7003: not read yet, last read failed with forbidden",
      ""
    ])
  })

  test("prints when the newest backup was taken, and after it whether a fresh one is owed, whether the latest failed and how the second folder stands", async () => {
    const printed = async (backups: MethodResult<"health">["backups"]) => {
      const standIn = await answeringCore({ health: { ...HEALTHY, backups }, "sources.list": { accounts: [] } })
      const host = ownHost()
      const exit = await runCommand(["status", ...homeFlag(standIn.home)], host)
      const printedLines = host.stdout().split("\n")
      return { exit, line: printedLines.find((line) => line.startsWith("backups: ")) }
    }
    const newestAt = "2026-12-08T09:00:00.000Z"

    expect(await printed({ newestAt, owed: false, failed: false, secondFolder: "current" })).toEqual({
      exit: 0,
      line: "backups: newest 2026-12-08T09:00:00.000Z, second folder current"
    })
    expect(await printed({ newestAt, owed: true, failed: true, secondFolder: "unreachable" })).toEqual({
      exit: 0,
      line: "backups: newest 2026-12-08T09:00:00.000Z, a fresh one owed after an erasure, the latest rewrite or copy failed, second folder unreachable"
    })
    expect(await printed({ newestAt: null, owed: true, failed: false, secondFolder: "behind" })).toEqual({
      exit: 0,
      line: "backups: newest none, a fresh one owed after an erasure, second folder behind"
    })
  })

  test("closes its connection to the core it found running, so the command can end", async () => {
    const health = { ...HEALTHY, coreVersion: "9.8.7", uptimeMs: 5 }
    const standIn = await answeringCore({ health, "sources.list": { accounts: [] } })
    const host = ownHost()

    expect(await runCommand(["status", ...homeFlag(standIn.home), "--json"], host)).toBe(0)

    // The stand-in never closes a connection itself, so this resolves only because the command closed its own.
    await expect(standIn.connectionClosed).resolves.toBeUndefined()
    expect(JSON.parse(host.stdout())).toEqual({ health, sources: [] })
    expect(standIn.calls()).toEqual([
      { method: "health", params: {} },
      { method: "sources.list", params: {} }
    ])
  })

  test("--json prints the health and the sources as one line of JSON, each fitting the schema of its method", async () => {
    const { home, platform } = await loadedCore()
    platform.clock.advance(12)
    const host = ownHost()

    expect(await runCommand(["status", ...homeFlag(home), "--json"], host)).toBe(0)

    expect(host.stdout()).toMatch(/^\{.*\}\n$/)
    // One job waits: the workspace holds a deletion, and the core empties its log file of it two seconds after the load. The
    // deletion is an erasure, which a fresh backup is owed for: no core keeps the backups of this folder to take it.
    expect(STATUS_SCHEMA.parse(JSON.parse(host.stdout()))).toEqual({
      health: { ...HEALTHY, uptimeMs: 12, jobs: { pending: 1, running: 0, failed: 0 }, backups: { ...HEALTHY.backups, owed: true } },
      sources: [expect.objectContaining({ accountId: "fixture-small", events: 70, chunks: 34 })]
    })
  })

  test("starts a core of its own when none is running, prints its health, and leaves no socket behind", async () => {
    const { home, paths } = ownTempHome()
    const host = ownHost()
    const platform = createTestPlatform()

    expect(await runCommand(["status", ...homeFlag(home), "--json"], host, platform)).toBe(0)

    expect(JSON.parse(host.stdout())).toEqual({ health: HEALTHY, sources: [] })
    expect(host.stderr()).toBe("")
    expect(fs.existsSync(paths.socket)).toBe(false)
    expect(fs.existsSync(`${paths.dbFile}-wal`)).toBe(false)
    expect(platform.logger.records.map((record) => record.event)).toEqual(EVENTS_OF_ONE_STATUS)
  })

  test("starts a core of its own on a folder whose socket file a dead core left behind, and leaves no socket behind", async () => {
    const { home, paths } = ownTempHome()
    await leaveStaleSocket(paths.socket)
    const host = ownHost()

    expect(await runCommand(["status", ...homeFlag(home), "--json"], host)).toBe(0)

    expect(JSON.parse(host.stdout())).toEqual({ health: HEALTHY, sources: [] })
    expect(host.stderr()).toBe("")
    expect(fs.existsSync(paths.socket)).toBe(false)
  })

  test("can be run again on the folder it left, and the folder can then be served", async () => {
    const { home, paths } = ownTempHome()

    expect(await runCommand(["status", ...homeFlag(home)], ownHost())).toBe(0)
    expect(await runCommand(["status", ...homeFlag(home)], ownHost())).toBe(0)

    expect(fs.existsSync(paths.socket)).toBe(false)
  })

  test("without --home it uses KUROKO_HOME", async () => {
    const { home } = await ownTestCore()
    const host = ownHost({ KUROKO_HOME: temporary(home) })

    expect(await runCommand(["status"], host)).toBe(0)

    expect(host.stdout()).toContain("status: ok\n")
  })

  test("prints one line to stderr and exits with 1 when the core speaks another protocol version", async () => {
    const refusal = new RpcError("version_mismatch", `the client speaks protocol version ${PROTOCOL_VERSION}, the core 99`)
    const standIn = await standInCore((request, connection) => connection.send(JSON.stringify(buildErrorResponse(request.id, refusal))))
    const host = ownHost()

    expect(await runCommand(["status", ...homeFlag(path.dirname(path.dirname(standIn.socketPath)))], host)).toBe(1)

    expect(host.stderr()).toBe(`kuroko: RpcError: the client speaks protocol version ${PROTOCOL_VERSION}, the core 99\n`)
    expect(host.stdout()).toBe("")
  })

  test("prints one line to stderr and exits with 1 when the data folder's path leaves no room for a socket", async () => {
    const deep = path.join(ownTempHome().home, "d".repeat(90))
    const host = ownHost()

    expect(await runCommand(["status", ...homeFlag(deep)], host)).toBe(1)

    expect(host.stderr()).toMatch(/^kuroko: SocketPathTooLongError: the socket path .*core\.sock is \d+ bytes long; the limit is 103\n$/)
    expect(fs.existsSync(deep)).toBe(false)
  })

  test("prints one line to stderr and exits with 1 when KUROKO_HOME is not an absolute path", async () => {
    const host = ownHost({ KUROKO_HOME: "relative/folder" })

    expect(await runCommand(["status"], host)).toBe(1)

    expect(host.stderr()).toBe('kuroko: KurokoError: KUROKO_HOME = "relative/folder" is not an absolute path\n')
  })
})

describe("kuroko doctor", () => {
  // What a stand-in for a core answers doctor.run with, unless a test says otherwise: a check with nothing more to say, one
  // with two fields, and one whose field names its source. None failed. Under them, what the command prints of them.
  const CHECKS = [
    { id: "vectors", status: "warn", code: "no_embedding_model", fields: {} },
    { id: "clock", status: "ok", code: "clock_ok", fields: { host: "api.github.com", macAheadMs: -1_200 } },
    { id: "source.github-1", status: "unknown", code: "no_credential", fields: { source: "github" } }
  ]
  const PRINTED = [
    "warn     vectors          no_embedding_model",
    "ok       clock            clock_ok            host=api.github.com macAheadMs=-1200",
    "unknown  source.github-1  no_credential       source=github"
  ]
  const STORE_OK = { id: "store", status: "ok", code: "store_ok", fields: { schemaVersion: 14, databaseBytes: 4_096_000, logBytes: 0 } }
  const STARTED_ONE =
    "No core runs on this data folder, so this command started one: it holds only the keys the environment gives, and no source's credential."

  test("prints a line for each check, its status, id and code in columns and after them its fields, and exits with 0 when none failed", async () => {
    const standIn = await answeringCore({ "doctor.run": { checks: CHECKS } })
    const host = ownHost()

    expect(await runCommand(["doctor", ...homeFlag(standIn.home)], host)).toBe(0)

    expect(host.stdout()).toBe([...PRINTED, ""].join("\n"))
    expect(host.stderr()).toBe("")
    expect(standIn.calls()).toEqual([{ method: "doctor.run", params: {} }])
  })

  test("--json prints the checks as one line of JSON, exactly as the core answered, and nothing else", async () => {
    const standIn = await answeringCore({ "doctor.run": { checks: CHECKS } })
    const host = ownHost()

    expect(await runCommand(["doctor", "--json", ...homeFlag(standIn.home)], host)).toBe(0)

    expect(host.stdout()).toBe(`${JSON.stringify({ checks: CHECKS })}\n`)
    expect(host.stderr()).toBe("")
  })

  test("--deep then has SQLite check every table, and prints that check where the store's stood, with --json too", async () => {
    const stored = { id: "store", status: "ok", code: "store_checked", fields: { tables: 31 } }
    const standIn = await answeringCore({ "doctor.run": { checks: [STORE_OK, ...CHECKS] }, "doctor.checkStore": { check: stored } })
    const [text, asJson] = [ownHost(), ownHost()]

    expect(await runCommand(["doctor", "--deep", ...homeFlag(standIn.home)], text)).toBe(0)
    expect(await runCommand(["doctor", "--deep", "--json", ...homeFlag(standIn.home)], asJson)).toBe(0)

    expect(text.stdout()).toBe(["ok       store            store_checked       tables=31", ...PRINTED, ""].join("\n"))
    expect(JSON.parse(asJson.stdout())).toEqual({ checks: [stored, ...CHECKS] })
    expect(standIn.calls()).toEqual([
      { method: "doctor.run", params: {} },
      { method: "doctor.checkStore", params: {} },
      { method: "doctor.run", params: {} },
      { method: "doctor.checkStore", params: {} }
    ])
  })

  test("exits with 1 and says on stderr that a check failed once every check is printed, and with --json too", async () => {
    const rejected = {
      id: "key.deepgram",
      status: "fail",
      code: "key_rejected",
      fields: { provider: "deepgram", customAddress: false, status: 401 }
    }
    const limited = { id: "source.linear-1", status: "warn", code: "rate_limited", fields: { source: "linear", until: null } }
    const checks = [...CHECKS, rejected, limited]
    const standIn = await answeringCore({ "doctor.run": { checks } })
    const [text, asJson] = [ownHost(), ownHost()]

    expect(await runCommand(["doctor", ...homeFlag(standIn.home)], text)).toBe(1)
    expect(await runCommand(["doctor", "--json", ...homeFlag(standIn.home)], asJson)).toBe(1)

    expect(text.stdout()).toBe(
      [
        ...PRINTED,
        "fail     key.deepgram     key_rejected        provider=deepgram customAddress=false status=401",
        "warn     source.linear-1  rate_limited        source=linear until=null",
        ""
      ].join("\n")
    )
    expect(JSON.parse(asJson.stdout())).toEqual({ checks })
    expect([text.stderr(), asJson.stderr()]).toEqual(["kuroko: a check failed\n", "kuroko: a check failed\n"])
  })

  test("exits with 1 when SQLite finds a table damaged, though no check before it failed", async () => {
    const damaged = { id: "store", status: "fail", code: "store_damaged", fields: { table: "chunk" } }
    const standIn = await answeringCore({ "doctor.run": { checks: [STORE_OK, ...CHECKS] }, "doctor.checkStore": { check: damaged } })
    const host = ownHost()

    expect(await runCommand(["doctor", "--deep", ...homeFlag(standIn.home)], host)).toBe(1)

    expect(host.stdout()).toBe(["fail     store            store_damaged       table=chunk", ...PRINTED, ""].join("\n"))
    expect(host.stderr()).toBe("kuroko: a check failed\n")
  })

  test("on a core of its own says first that it started one, which holds only the keys the environment gives and no source's credential", async () => {
    const { home, paths } = ownTempHome()
    const host = ownHost()

    expect(await runCommand(["doctor", ...homeFlag(home)], host)).toBe(0)

    expect(host.stdout().split("\n")).toEqual([
      STARTED_ONE,
      expect.stringMatching(
        new RegExp(`^ok       store    store_ok            schemaVersion=${MIGRATIONS.length} databaseBytes=\\d+ logBytes=\\d+$`)
      ),
      "warn     vectors  no_embedding_model",
      "unknown  clock    no_server_time",
      ""
    ])
    expect(host.stderr()).toBe("")
    expect(fs.existsSync(paths.socket)).toBe(false)
  })

  test("--json on a core of its own prints the checks alone, as one line of JSON that fits the method's schema", async () => {
    const { home } = ownTempHome()
    const host = ownHost()

    expect(await runCommand(["doctor", "--json", ...homeFlag(home)], host)).toBe(0)

    expect(host.stdout()).toMatch(/^\{.*\}\n$/)
    const { checks } = METHODS["doctor.run"].result.parse(JSON.parse(host.stdout()))
    expect(checks.map(({ status, id, code }) => `${status} ${id} ${code}`)).toEqual([
      "ok store store_ok",
      "warn vectors no_embedding_model",
      "unknown clock no_server_time"
    ])
  })

  test("on a core that already serves the folder says nothing of starting one, and --deep prints that core's check of every table", async () => {
    const { home, client } = await ownTestCore()
    const { check } = await client.call("doctor.checkStore", {})
    const host = ownHost()

    expect(await runCommand(["doctor", "--deep", ...homeFlag(home)], host)).toBe(0)

    expect(host.stdout().split("\n")).toEqual([
      `ok       store    store_checked       tables=${String(check.fields.tables)}`,
      "warn     vectors  no_embedding_model",
      "unknown  clock    no_server_time",
      ""
    ])
    expect(host.stderr()).toBe("")
  })
})

describe("kuroko diagnostics", () => {
  // What the command prints: the results of the two methods it calls, each under a name of its own.
  const PRINTED_SCHEMA = z.strictObject({ health: METHODS.health.result, report: METHODS["diagnostics.report"].result })

  test("prints the core's health and then its report as JSON laid out over lines, exactly as the core answered", async () => {
    const standIn = await answeringCore({ health: HEALTHY, "diagnostics.report": REPORT })
    const host = ownHost()

    expect(await runCommand(["diagnostics", ...homeFlag(standIn.home)], host)).toBe(0)

    expect(host.stdout()).toBe(`${JSON.stringify({ health: HEALTHY, report: REPORT }, null, 2)}\n`)
    expect(host.stderr()).toBe("")
    expect(standIn.calls()).toEqual([
      { method: "health", params: {} },
      { method: "diagnostics.report", params: {} }
    ])
  })

  test("on a core of its own prints JSON alone, whose report fits the method's schema and whose health fits health's", async () => {
    const { home, paths } = ownTempHome()
    const host = ownHost()

    expect(await runCommand(["diagnostics", ...homeFlag(home)], host)).toBe(0)

    const { health, report } = PRINTED_SCHEMA.parse(JSON.parse(host.stdout()))
    expect([health.schemaVersion, report.store.schemaVersion]).toEqual([MIGRATIONS.length, MIGRATIONS.length])
    expect(host.stderr()).toBe("")
    expect(fs.existsSync(paths.socket)).toBe(false)
  })
})

describe("kuroko serve", () => {
  test("runs a core on the data folder in the foreground until it is interrupted", async () => {
    const { home, paths } = ownTempHome()
    const host = ownHost()

    const exit = runCommand(["serve", ...homeFlag(home)], host)
    await Promise.race([host.listening, exit])
    const client = await connectCore({ socketPath: paths.socket, client: "zebra-client" })
    onTestFinished(() => client.close())
    const health = await client.call("health", {})
    host.signal("SIGINT")

    expect(await exit).toBe(0)
    expect(health).toEqual(HEALTHY)
    expect(fs.existsSync(paths.socket)).toBe(false)
    expect(host.stdout()).toBe("")
    expect(host.stderr()).toBe("")
  })

  test("prints one line to stderr and exits with 1 when a core already serves the data folder", async () => {
    const { home } = await ownTestCore()
    const host = ownHost()

    expect(await runCommand(["serve", ...homeFlag(home)], host)).toBe(1)

    expect(host.stderr()).toBe(`kuroko core: start failed: HomeInUseError: a running core already owns the data folder ${home}\n`)
  })

  test("serves the development methods with --dev, and does not know them without it", async () => {
    const answers: unknown[] = []
    for (const flags of [[], ["--dev"]]) {
      const { home, paths } = ownTempHome()
      const host = ownHost()
      const exit = runCommand(["serve", ...homeFlag(home), ...flags], host)
      await Promise.race([host.listening, exit])
      const client = await connectCore({ socketPath: paths.socket, client: "zebra-client" })
      onTestFinished(() => client.close())

      // No folder is there, which only a core that serves the method gets as far as finding out.
      answers.push(await client.call("dev.seed", { path: path.join(home, "no-workspace") }).catch((err: unknown) => err))
      host.signal("SIGINT")
      await exit
    }

    expect(answers).toMatchObject([
      { name: "RpcError", code: "method_not_found" },
      { name: "RpcError", code: "not_found" }
    ])
  })
})

describe("kuroko seed", () => {
  test("loads the folder into the core that is running on the data folder, and prints what the account then holds", async () => {
    const { home, client } = await ownTestCore({ devMethods: true, clock: clockAfter(SMALL_WORKSPACE) })
    const host = ownHost()

    expect(await runCommand(["seed", SMALL_WORKSPACE, ...homeFlag(home)], host)).toBe(0)

    expect(host.stdout()).toBe("seeded fixture-small: 6 streams, 70 events, 34 chunks\n")
    expect(host.stderr()).toBe("")
    expect(await client.call("sources.list", {})).toMatchObject({ accounts: [{ accountId: "fixture-small", events: 70, chunks: 34 }] })
  })

  test("starts a core of its own when none is running, which serves the development methods, and leaves what it loaded", async () => {
    const { home, paths } = ownTempHome()
    const platform = (): TestPlatform => createTestPlatform({ clock: clockAfter(SMALL_WORKSPACE) })
    const seeding = ownHost()
    const listing = ownHost()

    expect(await runCommand(["seed", SMALL_WORKSPACE, ...homeFlag(home)], seeding, platform())).toBe(0)
    expect(await runCommand(["sources", ...homeFlag(home)], listing, platform())).toBe(0)

    expect(seeding.stdout()).toBe("seeded fixture-small: 6 streams, 70 events, 34 chunks\n")
    expect(listing.stdout()).toBe([SMALL_ACCOUNT, ...SMALL_STREAMS, ""].join("\n"))
    expect(fs.existsSync(paths.socket)).toBe(false)
  })

  test("sends the folder as an absolute path, since a running core has a working directory of its own", async () => {
    const standIn = await answeringCore({ "dev.seed": { ...SEEDED_ONE, accountId: "fixture-one" } })
    const host = ownHost()

    expect(await runCommand(["seed", path.relative(process.cwd(), SMALL_WORKSPACE), ...homeFlag(standIn.home)], host)).toBe(0)

    expect(standIn.calls()).toEqual([{ method: "dev.seed", params: { path: SMALL_WORKSPACE } }])
    expect(host.stdout()).toBe("seeded fixture-one: 1 stream, 1 event, 1 chunk\n")
  })

  test.each([
    [1, "1 event was left for a later seed: a stream is read up to its first event dated after now"],
    [7, "7 events were left for a later seed: a stream is read up to its first event dated after now"]
  ])("says so when the load held %s back for a later one, and still exits with 0", async (heldBack, said) => {
    const standIn = await answeringCore({ "dev.seed": { ...SEEDED_ONE, heldBack } })
    const host = ownHost()

    expect(await runCommand(["seed", SMALL_WORKSPACE, ...homeFlag(standIn.home)], host)).toBe(0)

    expect(host.stdout()).toBe(`seeded fixture-stand-in: 1 stream, 1 event, 1 chunk\n${said}\n`)
    expect(host.stderr()).toBe("")
  })

  test.each([
    [1, "kuroko: 1 item was left out, as no event or as one the log refused: correct its line and seed again\n"],
    [28, "kuroko: 28 items were left out, as no events or as ones the log refused: correct their lines and seed again\n"]
  ])("exits with 1 when the load left %s out, having printed what was loaded all the same", async (rejected, complaint) => {
    const standIn = await answeringCore({ "dev.seed": { ...SEEDED_ONE, events: 0, chunks: 0, rejected } })
    const host = ownHost()

    expect(await runCommand(["seed", SMALL_WORKSPACE, ...homeFlag(standIn.home)], host)).toBe(1)

    expect(host.stdout()).toBe("seeded fixture-stand-in: 1 stream, 0 events, 0 chunks\n")
    expect(host.stderr()).toBe(complaint)
  })

  test("through a core of its own, reports a folder whose lines are not events, and loads it once they are put right", async () => {
    const { home } = ownTempHome()
    const folder = path.join(ownTempHome().home, "typo")
    const spoilt = fs.readFileSync(path.join(SMALL_WORKSPACE, "slack.jsonl"), "utf8").replaceAll('"visibility":', '"visibilty":')
    fs.mkdirSync(folder)
    fs.writeFileSync(path.join(folder, "slack.jsonl"), spoilt)
    const platform = (): TestPlatform => createTestPlatform({ clock: clockAfter(SMALL_WORKSPACE) })
    const [first, second] = [ownHost(), ownHost()]

    const failed = await runCommand(["seed", folder, ...homeFlag(home)], first, platform())
    fs.copyFileSync(path.join(SMALL_WORKSPACE, "slack.jsonl"), path.join(folder, "slack.jsonl"))

    expect(failed).toBe(1)
    expect(first.stdout()).toBe("seeded fixture-typo: 1 stream, 0 events, 0 chunks\n")
    // The stream's 28 lines tell of 26 messages: one of them was edited, and one deleted.
    expect(first.stderr()).toBe(
      "kuroko: 26 items were left out, as no events or as ones the log refused: correct their lines and seed again\n"
    )
    expect(await runCommand(["seed", folder, ...homeFlag(home)], second, platform())).toBe(0)
    expect(second.stdout()).toBe("seeded fixture-typo: 1 stream, 28 events, 18 chunks\n")
  })

  test("exits with 1 each time it is run on a folder that still holds a line that is not an event, not only the first time", async () => {
    const { home } = ownTempHome()
    const folder = path.join(ownTempHome().home, "typo")
    const sound = fs.readFileSync(path.join(SMALL_WORKSPACE, "slack.jsonl"), "utf8")
    fs.mkdirSync(folder)
    fs.writeFileSync(path.join(folder, "slack.jsonl"), `${sound}not an event\n`)
    const platform = (): TestPlatform => createTestPlatform({ clock: clockAfter(SMALL_WORKSPACE) })
    const [first, second] = [ownHost(), ownHost()]

    expect(await runCommand(["seed", folder, ...homeFlag(home)], first, platform())).toBe(1)
    expect(await runCommand(["seed", folder, ...homeFlag(home)], second, platform())).toBe(1)

    const complaint = "kuroko: 1 item was left out, as no event or as one the log refused: correct its line and seed again\n"
    expect([first.stderr(), second.stderr()]).toEqual([complaint, complaint])
    expect(second.stdout()).toBe("seeded fixture-typo: 1 stream, 28 events, 18 chunks\n")
  })

  test("leaves sources and status counting the failures the folder still holds: a line that moved once, and one that is gone not at all", async () => {
    const { home } = ownTempHome()
    const folder = path.join(ownTempHome().home, "notes")
    const [first = "", second = ""] = fs.readFileSync(path.join(SMALL_WORKSPACE, "docs.jsonl"), "utf8").split("\n")
    fs.mkdirSync(folder)
    /** Runs a command on the data folder with a core of its own, and returns its exit status with the line it prints for the account. */
    const ran = async (...argv: string[]): Promise<[number, string | undefined]> => {
      const host = ownHost()
      const status = await runCommand([...argv, ...homeFlag(home)], host, createTestPlatform({ clock: clockAfter(SMALL_WORKSPACE) }))
      const printed = host.stdout().split("\n")
      return [status, printed.find((line) => line.includes('fixture "notes"'))]
    }
    const seeded = async (...docs: string[]): Promise<number> => {
      fs.writeFileSync(path.join(folder, "docs.jsonl"), docs.map((line) => `${line}\n`).join(""))
      return (await ran("seed", folder))[0]
    }
    const account = (failures: string): string => `fixture-notes: fixture "notes", connected, 2 events, 6 chunks, ${failures}`

    const spoilt = [await seeded(first, "not an event", second), await ran("sources")]
    const moved = [await seeded(first, second, "not an event"), await ran("sources")]
    const putRight = [await seeded(first, second), await ran("sources"), await ran("status")]

    expect(spoilt).toEqual([1, [0, account("1 failure")]])
    expect(moved).toEqual([1, [0, account("1 failure")]])
    expect(putRight).toEqual([0, [0, account("0 failures")], [0, `  ${account("0 failures")}`]])
  })

  test("against a running core that does not serve the development methods, explains that in one line and exits with 1", async () => {
    const { home, client } = await ownTestCore({ clock: clockAfter(SMALL_WORKSPACE) })
    const host = ownHost()

    expect(await runCommand(["seed", SMALL_WORKSPACE, ...homeFlag(home)], host)).toBe(1)

    expect(host.stderr()).toBe(DEV_METHODS_OFF)
    expect(host.stdout()).toBe("")
    expect(await client.call("sources.list", {})).toEqual({ accounts: [] })
  })

  test("prints the core's refusal on one line and exits with 1 when the folder is not there", async () => {
    const { home } = ownTempHome()
    const host = ownHost()

    expect(await runCommand(["seed", path.join(home, "no-workspace"), ...homeFlag(home)], host)).toBe(1)

    expect(host.stderr()).toBe("kuroko: RpcError: dev.seed was given a path that is no folder\n")
    expect(host.stdout()).toBe("")
  })
})

describe("what is printed of a search by meaning", () => {
  const BY_KEY_AND_WORD = { exact: "ok", keyword: "ok" } as const
  const NOT_EVERY_CHUNK = "keyword search and search by meaning, which does not reach every chunk yet\n"

  test.each([
    ["ok", "keyword search and search by meaning\n"],
    ["partial", NOT_EVERY_CHUNK],
    ["off", KEYWORD_ONLY],
    ["timed_out", "keyword search only: search by meaning timed out\n"],
    ["failed", "keyword search only: search by meaning failed\n"]
  ] as const)("after a search's hits, of one that ended as %s", (vector, line) => {
    expect(describeSearch({ hits: [], legs: { ...BY_KEY_AND_WORD, vector } })).toBe(`no hits\n${line}`)
  })

  test("after an answer, only of one that took no part or could not reach every chunk", () => {
    const timings = { retrievalMs: 4, firstTextMs: null, firstLineMs: null, firstConfirmedMs: null, totalMs: 9 }
    const end = (vector: "ok" | "partial"): string =>
      describeAnswerEnd({ answerId: "01JE0ANSWER", outcome: "cited", timings, legs: { ...BY_KEY_AND_WORD, vector } }, [], [])

    expect(end("ok")).toBe("timings: search 4 ms, total 9 ms\n")
    expect(end("partial")).toBe(`${NOT_EVERY_CHUNK}timings: search 4 ms, total 9 ms\n`)
  })
})

describe("what is printed after an answer's lines", () => {
  type Line = EventParams<"answer.line">["line"]
  const TIMINGS_PRINTED = "timings: search 1 ms, first text 2 ms, first line 3 ms, total 4 ms"
  // A line as its check can leave it: found stated, found not stated, and taken back, which leaves it no text and no source.
  const CONFIRMED: Line = { ...LINE_TOLD, state: "confirmed", reason: "supported", confirmed: true }
  const NOT_STATED: Line = { ...LINE_TOLD, state: "not_confirmed", reason: "not_stated" }
  const CONTRADICTED: Line = { ...LINE_TOLD, text: "", citations: [], state: "withdrawn", reason: "contradicted" }
  const printed = (lines: Line[]): string[] => describeAnswerEnd({ answerId: "01JE0ANSWER", ...END_TOLD }, [], lines).split("\n")

  test("says what the check of each line came to, by the line's number and with the reason, and how to read a line that is not confirmed", () => {
    expect(printed([CONFIRMED, { ...NOT_STATED, n: 2 }])).toEqual([
      "checks:",
      "  line 1: confirmed (supported)",
      "  line 2: not confirmed (not_stated)",
      NOT_CONFIRMED,
      TIMINGS_PRINTED,
      ""
    ])
    expect(
      printed([
        { ...LINE_TOLD, citations: [], screenOnly: true, general: false, meeting: false, state: "not_confirmed", reason: "unavailable" }
      ])
    ).toEqual(["checks:", "  line 1: not confirmed (unavailable)", NOT_CONFIRMED, TIMINGS_PRINTED, ""])
  })

  test("says neither sentence when every line was confirmed, and nothing of checks when no line was shown", () => {
    expect(printed([CONFIRMED])).toEqual(["checks:", "  line 1: confirmed (supported)", TIMINGS_PRINTED, ""])
    expect(printed([])).toEqual([TIMINGS_PRINTED, ""])
  })

  test("says of a line that was withdrawn that the line printed above is to be disregarded, after what it says of a line that is not confirmed", () => {
    expect(printed([CONFIRMED, { ...CONTRADICTED, n: 2 }])).toEqual([
      "checks:",
      "  line 1: confirmed (supported)",
      "  line 2: withdrawn (contradicted)",
      WITHDRAWN,
      TIMINGS_PRINTED,
      ""
    ])
    expect(printed([NOT_STATED, { ...CONTRADICTED, n: 2 }])).toEqual([
      "checks:",
      "  line 1: not confirmed (not_stated)",
      "  line 2: withdrawn (contradicted)",
      NOT_CONFIRMED,
      WITHDRAWN,
      TIMINGS_PRINTED,
      ""
    ])
  })

  test("says of a line whose check was never told that it is still being checked, with no reason and neither sentence", () => {
    expect(printed([LINE_TOLD])).toEqual(["checks:", "  line 1: checking", TIMINGS_PRINTED, ""])
  })

  test.each([
    ["needs_deep_search", "the question needs a deeper search, which was not started this time"],
    ["deep_unavailable", "a deeper search was due, and only an OpenAI model for deep answers, with an OpenAI key, can run one so far"],
    ["limit_reached", "the deeper search reached its limit of time, input or rounds before it had an answer"],
    ["not_in_code", "the code of the repositories that are read does not answer the question"]
  ] as const)(
    "says why nothing is recorded of an answer whose deeper search was not started, could not run or was cut (%s)",
    (reason, why) => {
      const end = { answerId: "01JE0ANSWER", ...END_TOLD, outcome: "not_recorded", reason } as const

      expect(describeAnswerEnd(end, [], []).split("\n")).toEqual([`not recorded: ${why}`, TIMINGS_PRINTED, ""])
    }
  )

  test("says how long it took until a line was first confirmed, between the time to the first line and the total, and nothing of it when no line was", () => {
    const timings = { retrievalMs: 35, firstTextMs: 300, firstLineMs: 300, firstConfirmedMs: 1_300, totalMs: 1_300 }
    const took = (confirmedAfter: number | null): string =>
      describeAnswerEnd({ answerId: "01JE0ANSWER", ...END_TOLD, timings: { ...timings, firstConfirmedMs: confirmedAfter } }, [], [])

    expect(took(1_300)).toBe("timings: search 35 ms, first text 300 ms, first line 300 ms, first confirmed 1300 ms, total 1300 ms\n")
    expect(took(null)).toBe("timings: search 35 ms, first text 300 ms, first line 300 ms, total 1300 ms\n")
  })
})

describe("kuroko search", () => {
  test("prints each hit's rank, title, source and date, and under it the stretch of text that matched", async () => {
    const { home } = await loadedCore()
    const host = ownHost()

    expect(await runCommand(["search", "webhook retries", ...homeFlag(home)], host)).toBe(0)

    expect(host.stdout().split("\n")).toEqual([
      "1. Billing migration design › Webhooks (gdrive, 2026-10-15) [keyword]",
      expect.stringMatching(/^ {3}## Webhooks The payment processor sends a webhook for every payment event\. .*retries/),
      "2. #billing-migration: Webhook retries: the design doc caps them at 5. With backoff that keeps a failed (slack, 2026-10-28) [keyword]",
      expect.stringMatching(/^ {3}.*Decision: cap webhook retries at 3\./),
      KEYWORD_ONLY.trimEnd(),
      ""
    ])
    expect(host.stderr()).toBe("")
  })

  test("keeps to the limit and the sources it is given", async () => {
    const { home } = await loadedCore()
    const titles = async (...flags: string[]): Promise<string[]> => {
      const host = ownHost()
      expect(await runCommand(["search", "billing migration", ...homeFlag(home), ...flags], host)).toBe(0)
      return host
        .stdout()
        .split("\n")
        .filter((line) => /^\d+\. /.test(line))
    }

    expect(await titles()).toHaveLength(10)
    expect(await titles("--limit", "3")).toEqual((await titles()).slice(0, 3))
    expect(await titles("--source", "linear")).toEqual([
      "1. Billing migration (linear, 2026-10-01) [keyword]",
      "2. ENG-101 Migrate billing to the new ledger service (linear, 2026-11-05) [keyword]"
    ])
    expect(
      (await titles("--source", "linear", "--source", "gdrive", "--limit", "50")).map((line) => line.replace(/^.*\((\w+), .*$/, "$1"))
    ).toEqual(expect.arrayContaining(["linear", "gdrive"]))
  })

  test("lines the snippet up under the title, however many digits the rank has", async () => {
    const { home } = await loadedCore()
    const host = ownHost()

    await runCommand(["search", "billing migration", ...homeFlag(home)], host)

    const lines = host.stdout().split("\n")
    expect(lines[18]).toMatch(/^10\. \S/)
    expect(lines[19]).toMatch(/^ {4}\S/)
    expect(lines[17]).toMatch(/^ {3}\S/)
  })

  test("says so when nothing was found, and still that only keyword search ran", async () => {
    const { home } = await loadedCore()
    const host = ownHost()

    expect(await runCommand(["search", "budget", ...homeFlag(home)], host)).toBe(0)

    expect(host.stdout()).toBe(`no hits\n${KEYWORD_ONLY}`)
  })

  test("--json prints the whole result as one line of JSON that fits the method's schema", async () => {
    const { home } = await loadedCore()
    const host = ownHost()

    expect(await runCommand(["search", "what is the status of ENG-101", "--json", "--limit", "2", ...homeFlag(home)], host)).toBe(0)

    expect(host.stdout()).toMatch(/^\{.*\}\n$/)
    expect(METHODS["search.query"].result.parse(JSON.parse(host.stdout()))).toMatchObject({
      hits: [{ title: "ENG-101 Migrate billing to the new ledger service", source: "linear", legs: ["exact", "keyword"] }, {}],
      legs: KEYWORD_LEGS
    })
  })

  test("sends the query as it was typed, with the limit and the sources only when they were given", async () => {
    const standIn = await answeringCore({ "search.query": { hits: [], legs: KEYWORD_LEGS } })

    await runCommand(["search", "Who owns the rollout?", ...homeFlag(standIn.home)], ownHost())
    await runCommand(["search", "rollout", "--limit", "3", "--source", "slack", "--source", "linear", ...homeFlag(standIn.home)], ownHost())

    expect(standIn.calls()).toEqual([
      { method: "search.query", params: { query: "Who owns the rollout?", limit: 10 } },
      { method: "search.query", params: { query: "rollout", limit: 3, sources: ["slack", "linear"] } }
    ])
  })

  test("starts a core of its own when none is running, and finds what an earlier command loaded", async () => {
    const { home } = ownTempHome()
    const platform = (): TestPlatform => createTestPlatform({ clock: clockAfter(SMALL_WORKSPACE) })
    await runCommand(["seed", SMALL_WORKSPACE, ...homeFlag(home)], ownHost(), platform())
    const host = ownHost()

    expect(await runCommand(["search", "read-only window", "--limit", "1", ...homeFlag(home)], host, platform())).toBe(0)

    expect(host.stdout()).toMatch(
      /^1\. Billing sync, 2026-11-04 \(meeting, 2026-11-04\) \[keyword\]\n {3}.*read-only window of about 30 minutes/
    )
  })

  test("prints one line to stderr and exits with 1 when the query is longer than the core takes", async () => {
    const { home } = ownTempHome()
    const host = ownHost()

    expect(await runCommand(["search", "wombat ".repeat(80), ...homeFlag(home)], host)).toBe(1)

    expect(host.stderr()).toBe("kuroko: RpcError: search.query params are invalid: query: too_big\n")
    expect(host.stdout()).toBe("")
  })
})

describe("kuroko ask", () => {
  // It asks why as well, which only a model can answer: the record answers a plain question about one issue with no model.
  const STATUS_QUESTION = "What is the status of ENG-101, and why?"
  const TICKET = "ENG-101 Migrate billing to the new ledger service"
  const HEADLINE = "ENG-101 is In Review (since 2026-11-03; was In Progress)"
  const TICKET_SOURCE = `  [1] ${TICKET} (linear, 2026-11-05) https://linear.example/issue/ENG-101`
  const NO_TIME = "timings: search 0 ms, first text 0 ms, first line 0 ms, total 0 ms"
  // What is printed under an answer of one line, and of two, when the stand-in answered their checks as it answers one nobody scripted.
  const ONE_NOT_STATED = ["checks:", "  line 1: not confirmed (not_stated)", NOT_CONFIRMED]
  const TWO_NOT_STATED = ["checks:", "  line 1: not confirmed (not_stated)", "  line 2: not confirmed (not_stated)", NOT_CONFIRMED]
  const headline = (request: Parameters<typeof excerptTitled>[0]): string => `${HEADLINE} [E${excerptTitled(request, TICKET)}]\n`

  test("prints the answer's lines, then each source by its number with its title, source, date and link, and the timings", async () => {
    const { home, llm } = await coreWithModels()
    llm.reply((request) => [headline(request), "- more on it is in the team's chat [E2]\n"])
    const host = ownHost()

    expect(await runCommand(["ask", STATUS_QUESTION, ...homeFlag(home)], host)).toBe(0)

    expect(host.stdout().split("\n")).toEqual([
      `${HEADLINE} [1]`,
      "- more on it is in the team's chat [2]",
      ...TWO_NOT_STATED,
      "sources:",
      TICKET_SOURCE,
      expect.stringMatching(/^ {2}\[2\] \S.* \(\w+, \d{4}-\d{2}-\d{2}\)( https:\/\/\S+)?$/),
      NO_TIME,
      ""
    ])
    expect(host.stderr()).toBe("")
    // The question was put once, and each of the two lines to the checker.
    expect(llm.requests.map(isLineCheck)).toEqual([false, true, true])
  })

  test("prints under the lines what the check of each came to, and neither sentence when the checker found every line stated", async () => {
    const { home, llm } = await coreWithModels()
    llm.reply((request) => [headline(request)]).checkReplyAlways(confirming)
    const host = ownHost()

    expect(await runCommand(["ask", STATUS_QUESTION, ...homeFlag(home)], host)).toBe(0)

    expect(host.stdout().split("\n")).toEqual([
      `${HEADLINE} [1]`,
      "checks:",
      "  line 1: confirmed (supported)",
      "sources:",
      TICKET_SOURCE,
      "timings: search 0 ms, first text 0 ms, first line 0 ms, first confirmed 0 ms, total 0 ms",
      ""
    ])
  })

  test("prints what the record says to a plain question about one issue, with the issue as its source and no model asked", async () => {
    const { home, providers } = await coreWithModels()
    const sent = (): number[][] => Object.values(providers).map((provider) => [provider.requests.length, provider.embedRequests.length])
    const sentBefore = sent()
    const host = ownHost()

    expect(await runCommand(["ask", "Who owns ENG-101?", ...homeFlag(home)], host)).toBe(0)

    // Neither a search nor a model's text was waited for, so neither is timed.
    expect(host.stdout().split("\n")).toEqual([
      "Theo Brandt owns ENG-101 (since 2026-10-10; was Maya Okafor) [1]",
      "checks:",
      "  line 1: confirmed (record)",
      "sources:",
      TICKET_SOURCE,
      "timings: first line 0 ms, first confirmed 0 ms, total 0 ms",
      ""
    ])
    expect(host.stderr()).toBe("")
    expect(sent()).toEqual(sentBefore)
  })

  test("says of a partial answer how it fell short, after its lines", async () => {
    const { home, llm } = await coreWithModels()
    llm.reply(["A budget is a plan of what may be spent [G]\n"])
    const host = ownHost()

    expect(await runCommand(["ask", "What is a budget?", ...homeFlag(home)], host)).toBe(0)

    expect(host.stdout().split("\n")).toEqual([
      "A budget is a plan of what may be spent [general]",
      "partial: no line cites a source, only the screen, the meeting or general knowledge",
      "checks:",
      "  line 1: not confirmed (unavailable)",
      NOT_CONFIRMED,
      NO_TIME,
      ""
    ])
  })

  test("prints each line as it arrives, well before the answer has ended", async () => {
    const { home, llm, platform } = await coreWithModels()
    llm.reply((request) => [headline(request), { pauseMs: 5_000 }, "- more on it is in the team's chat [E2]\n"])
    const host = ownHost()

    const exit = runCommand(["ask", STATUS_QUESTION, ...homeFlag(home)], host)
    for (let turns = 0; turns < 500 && host.stdout() === ""; turns++) await eventLoopTurn()
    const meanwhile = host.stdout()
    platform.clock.advance(5_000)

    expect(await exit).toBe(0)
    expect(meanwhile).toBe(`${HEADLINE} [1]\n`)
    expect(host.stdout().split("\n").slice(1, 8)).toEqual([
      "- more on it is in the team's chat [2]",
      ...TWO_NOT_STATED,
      "sources:",
      TICKET_SOURCE
    ])
    expect(host.stdout()).toMatch(/\ntimings: search 0 ms, first text 0 ms, first line 0 ms, total 5000 ms\n$/)
  })

  test("prints why nothing is recorded when the model finds no answer in the sources, and exits with 0", async () => {
    const { home, llm } = await coreWithModels()
    llm.reply(["NOT_RECORDED\n"])
    const host = ownHost()

    expect(await runCommand(["ask", "What is the budget for the billing migration?", ...homeFlag(home)], host)).toBe(0)

    expect(host.stdout()).toBe(
      "not recorded: the sources that were found do not answer the question\ntimings: search 0 ms, first text 0 ms, total 0 ms\n"
    )
    expect(host.stderr()).toBe("")
  })

  test("says that nothing was found, and that the search went by keyword alone, when that is so: the model is sent no excerpt", async () => {
    const { home, llm } = await coreWithModels({ vecExtensionPath: null })
    llm.reply(["NOT_RECORDED\n"])
    const host = ownHost()

    expect(await runCommand(["ask", "What is the budget?", ...homeFlag(home)], host)).toBe(0)

    expect(host.stdout()).toBe(
      [
        "not recorded: nothing in the sources matches the question",
        KEYWORD_ONLY.trimEnd(),
        "timings: search 0 ms, first text 0 ms, total 0 ms",
        ""
      ].join("\n")
    )
    expect(llm.requests.map((request) => /^\[E\d+\]/m.test(request.messages[0]?.text ?? ""))).toEqual([false])
  })

  test("marks a line that rests on general knowledge after its citations", async () => {
    const { home, llm } = await coreWithModels({ vecExtensionPath: null })
    llm.reply(["A budget is a plan of what may be spent [G]\n"])
    const host = ownHost()

    expect(await runCommand(["ask", "What is a budget?", ...homeFlag(home)], host)).toBe(0)

    expect(host.stdout().split("\n")[0]).toBe("A budget is a plan of what may be spent [general]")
  })

  test("exits with 0 for an answer that was stopped, and says that it was", async () => {
    const { home, llm, client } = await coreWithModels()
    llm.reply((request) => [headline(request), { pauseMs: 5_000 }])
    const asked: string[] = []
    client.on("answer.state", ({ answerId }) => void asked.push(answerId))
    await client.subscribe(["answer.state"])
    const host = ownHost()

    const exit = runCommand(["ask", STATUS_QUESTION, ...homeFlag(home)], host)
    for (let turns = 0; turns < 500 && host.stdout() === ""; turns++) await eventLoopTurn()
    await client.call("answer.cancel", { answerId: asked[0] ?? "" })

    expect(await exit).toBe(0)
    expect(host.stdout().split("\n")).toEqual([`${HEADLINE} [1]`, "cancelled", ...ONE_NOT_STATED, "sources:", TICKET_SOURCE, NO_TIME, ""])
    expect(host.stderr()).toBe("")
  })

  test("keeps to its own answer while its core works out another: it prints none of the other's lines and sources, and waits for its own end", async () => {
    const { home, llm, platform, client } = await coreWithModels()
    // The command's reply waits before its last line, which cites the ticket again: its sources are told before the other answer's.
    llm.reply((request) => [headline(request), { pauseMs: 5_000 }, `- it was In Progress before [E${excerptTitled(request, TICKET)}]\n`])
    // The reply to the question another client asks meanwhile cites an excerpt that is not the ticket, and ends at once.
    llm.reply((request) => [`More on it is in the team's chat [E${excerptTitled(request, TICKET) === 1 ? 2 : 1}]\n`])
    const ended: string[] = []
    client.on("answer.done", ({ outcome }) => void ended.push(outcome))
    await client.subscribe(["answer.done"])
    const host = ownHost()

    const exit = runCommand(["ask", STATUS_QUESTION, ...homeFlag(home)], host)
    for (let turns = 0; turns < 500 && host.stdout() === ""; turns++) await eventLoopTurn()
    await client.call("answer.ask", { question: "Who owns ENG-101 now, and why?" })
    for (let turns = 0; turns < 500 && ended.length === 0; turns++) await eventLoopTurn()
    const endedMeanwhile = [...ended]
    platform.clock.advance(5_000)

    expect(await exit).toBe(0)
    expect(endedMeanwhile).toEqual(["cited"])
    expect(host.stdout().split("\n")).toEqual([
      `${HEADLINE} [1]`,
      "- it was In Progress before [1]",
      ...TWO_NOT_STATED,
      "sources:",
      TICKET_SOURCE,
      "timings: search 0 ms, first text 0 ms, first line 0 ms, total 5000 ms",
      ""
    ])
    expect(host.stderr()).toBe("")
  })

  test("keeps what it hears before its core has said which answer is its own, and prints of that its own answer's alone", async () => {
    const another = { ...SOURCE_TOLD, title: "Another plan" }
    const standIn = await coreAsked((core) => {
      core.tell("answer.citations", { answerId: "its-own", citations: [SOURCE_TOLD] })
      core.tell("answer.line", { answerId: "its-own", line: LINE_TOLD })
      core.tell("answer.check", { answerId: "its-own", ...CHECK_TOLD })
      core.tell("answer.citations", { answerId: "another", citations: [another] })
      core.tell("answer.line", { answerId: "another", line: { ...LINE_TOLD, text: "Another plan is late." } })
      core.tell("answer.done", { ...END_TOLD, answerId: "another", outcome: "failed", error: "provider_error" })
      // Only now does the command learn which of the two answers it asked for.
      core.answer("its-own")
      core.tell("answer.done", { ...END_TOLD, answerId: "its-own" })
    })
    const host = ownHost()

    expect(await runCommand(["ask", "Is the plan ready?", ...homeFlag(standIn.home)], host)).toBe(0)

    expect(host.stdout().split("\n")).toEqual(ANSWER_PRINTED)
    expect(host.stderr()).toBe("")
  })

  /** A stand-in for a core whose answer has two lines with a source each: the check confirms the first, and takes the second back. */
  function coreThatWithdraws() {
    const taken = { state: "withdrawn", reason: "contradicted" } as const
    return coreAsked((core) => {
      const answerId = "its-own"
      core.answer(answerId)
      core.tell("answer.citations", { answerId, citations: [SOURCE_TOLD] })
      core.tell("answer.line", { answerId, line: LINE_TOLD })
      core.tell("answer.citations", { answerId, citations: [SOURCE_TOLD, { ...SOURCE_TOLD, n: 2, title: "Launch notes" }] })
      core.tell("answer.line", { answerId, line: { ...LINE_TOLD, n: 2, kind: "bullet", text: "It ships on Monday.", citations: [2] } })
      core.tell("answer.check", { answerId, n: 1, state: "confirmed", reason: "supported" })
      // Of another answer's first line, which is none of the command's.
      core.tell("answer.check", { answerId: "another", n: 1, ...taken })
      core.tell("answer.check", { answerId, n: 2, ...taken })
      // Of a line the command was never told, and as neither of its lines ends: taken for one of them, it would show.
      core.tell("answer.check", { answerId, n: 3, state: "not_confirmed", reason: "not_stated" })
      core.tell("answer.done", { ...END_TOLD, answerId })
    })
  }

  test("says of a line that was withdrawn after it was printed that it is to be disregarded, and lists no source that it alone cited", async () => {
    const standIn = await coreThatWithdraws()
    const host = ownHost()

    expect(await runCommand(["ask", "Is the plan ready?", ...homeFlag(standIn.home)], host)).toBe(0)

    expect(host.stdout().split("\n")).toEqual([
      "The plan is ready. [1]",
      "- It ships on Monday. [2]",
      "checks:",
      "  line 1: confirmed (supported)",
      "  line 2: withdrawn (contradicted)",
      WITHDRAWN,
      "sources:",
      "  [1] Quarterly plan (gdrive, 2026-11-01)",
      "timings: search 1 ms, first text 2 ms, first line 3 ms, total 4 ms",
      ""
    ])
    expect(host.stderr()).toBe("")
  })

  test("--json holds each line as its check left it: a line that was withdrawn under its number, with nothing of what it said or cited, and no source that it alone cited", async () => {
    const standIn = await coreThatWithdraws()
    const host = ownHost()

    expect(await runCommand(["ask", "Is the plan ready?", "--json", ...homeFlag(standIn.home)], host)).toBe(0)

    expect(JSON.parse(host.stdout())).toEqual({
      ...END_TOLD,
      answerId: "its-own",
      lines: [
        { ...LINE_TOLD, state: "confirmed", reason: "supported", confirmed: true },
        {
          n: 2,
          kind: "bullet",
          text: "",
          citations: [],
          screenOnly: false,
          general: false,
          meeting: false,
          state: "withdrawn",
          reason: "contradicted",
          confirmed: false
        }
      ],
      citations: [SOURCE_TOLD]
    })
  })

  test("--json prints the answer as one line of JSON: how it ended, its lines, its sources, its timings and what its search rested on", async () => {
    const { home, llm } = await coreWithModels()
    llm.reply((request) => [headline(request)])
    const host = ownHost()

    expect(await runCommand(["ask", STATUS_QUESTION, "--json", ...homeFlag(home)], host)).toBe(0)

    expect(host.stdout()).toMatch(/^\{.*\}\n$/)
    expect(JSON.parse(host.stdout())).toEqual({
      answerId: expect.stringMatching(/^[0-9A-HJKMNP-TV-Z]{26}$/),
      outcome: "cited",
      timings: { retrievalMs: 0, firstTextMs: 0, firstLineMs: 0, firstConfirmedMs: null, totalMs: 0 },
      legs: { exact: "ok", keyword: "ok", vector: "ok" },
      lines: [
        {
          n: 1,
          kind: "headline",
          text: HEADLINE,
          citations: [1],
          screenOnly: false,
          general: false,
          meeting: false,
          state: "not_confirmed",
          reason: "not_stated",
          confirmed: false
        }
      ],
      citations: [
        {
          n: 1,
          chunkId: expect.stringMatching(/^[0-9a-f]{64}$/),
          source: "linear",
          title: TICKET,
          url: "https://linear.example/issue/ENG-101",
          ts: "2026-11-05T09:10:00.000Z",
          visibility: "public"
        }
      ]
    })
  })

  test("with no key set, fails cleanly through a core of its own: it says on stderr which keys are not set, and exits with 1", async () => {
    const { home } = ownTempHome()
    const platform = (): TestPlatform => createTestPlatform({ clock: clockAfter(SMALL_WORKSPACE) })
    await runCommand(["seed", SMALL_WORKSPACE, ...homeFlag(home)], ownHost(), platform())
    const host = ownHost()

    expect(await runCommand(["ask", "Who owns the billing migration now?", ...homeFlag(home)], host, platform())).toBe(1)

    expect(host.stdout()).toBe(`${KEYWORD_ONLY}timings: search 0 ms, total 0 ms\n`)
    expect(host.stderr()).toBe(
      "kuroko: the answer failed: no model is set up to answer, or its provider refused the key; " +
        "not set: openai.apiKey (OPENAI_API_KEY), anthropic.apiKey (ANTHROPIC_API_KEY)\n"
    )
  })

  test("names only the model keys that are not set, and with --json still prints the answer's end", async () => {
    const { home } = await ownTestCore({
      devMethods: true,
      clock: clockAfter(SMALL_WORKSPACE),
      secrets: memorySecrets({ "anthropic.apiKey": "made-up-anthropic-key", "deepgram.apiKey": "made-up-deepgram-key" })
    })
    const pinned =
      '{"answer.fast":{"provider":"openai","model":"made-up-wombat-2","effort":"low"},"answer.deep":null,"classify":null,"extract":null}'
    await runCommand(["seed", SMALL_WORKSPACE, ...homeFlag(home)], ownHost())
    await runCommand(["settings", "set", "models.roles", pinned, ...homeFlag(home)], ownHost())
    const host = ownHost()

    expect(await runCommand(["ask", "Who owns the billing migration now?", "--json", ...homeFlag(home)], host)).toBe(1)

    expect(JSON.parse(host.stdout())).toMatchObject({ outcome: "failed", error: "not_configured", lines: [], citations: [] })
    expect(host.stderr()).toBe(
      "kuroko: the answer failed: no model is set up to answer, or its provider refused the key; not set: openai.apiKey (OPENAI_API_KEY)\n"
    )
  })

  test("prints one line to stderr and exits with 1 when the question is longer than the core takes", async () => {
    const { home } = ownTempHome()
    const host = ownHost()

    expect(await runCommand(["ask", "wombat ".repeat(300), ...homeFlag(home)], host)).toBe(1)

    expect(host.stdout()).toBe("")
    expect(host.stderr()).toBe("kuroko: RpcError: answer.ask params are invalid: question: too_big\n")
  })

  /**
   * A core with its models in which a meeting that is not kept is in session and has heard these lines, each two seconds
   * long and a second after the one before it.
   */
  async function coreInMeeting(lines: readonly [channel: "microphone" | "system", text: string][]) {
    const core = await coreWithModels()
    const { meetingId } = await core.client.call("session.start", { title: "Billing sync", keep: false, source: "transcript" })
    for (const [index, [channel, text]] of lines.entries()) {
      const startMs = index * 3_000
      await core.client.call("session.transcriptEvent", { kind: "final", channel, text, startMs, endMs: startMs + 2_000 })
    }
    // A line of the microphone is stored once the echo filter has had its second with it.
    core.platform.clock.advance(ECHO_HOLD_MS)
    return { ...core, meetingId }
  }

  /** What the first request the stand-in was sent holds after the evidence, line by line, without the notice of the conversation. */
  function afterTheEvidence({ requests }: { requests: readonly Parameters<typeof excerptTitled>[0][] }): string[] {
    const lines = (requests[0]?.messages[0]?.text ?? "").split("\n")
    return lines.slice(lines.lastIndexOf("</evidence>") + 3)
  }

  test("--meeting alone answers what the other side said last in that meeting, and prints first which question that was", async () => {
    const { home, llm, meetingId } = await coreInMeeting([
      ["system", "Next up is the billing migration."],
      ["system", STATUS_QUESTION],
      ["microphone", "Let me look that up."]
    ])
    llm.reply((request) => [headline(request)])
    const host = ownHost()

    expect(await runCommand(["ask", "--meeting", meetingId, ...homeFlag(home)], host)).toBe(0)

    expect(host.stdout().split("\n")).toEqual([
      `question: ${STATUS_QUESTION}`,
      `${HEADLINE} [1]`,
      ...ONE_NOT_STATED,
      "sources:",
      TICKET_SOURCE,
      NO_TIME,
      ""
    ])
    expect(host.stderr()).toBe("")
    expect(afterTheEvidence(llm)).toEqual([
      "<conversation>",
      "Them: Next up is the billing migration.",
      `Them: ${STATUS_QUESTION}`,
      "You: Let me look that up.",
      "</conversation>",
      "",
      `Question: ${STATUS_QUESTION}`
    ])
  })

  test("--meeting with a question sends the meeting's last lines with it, and searches a short one with the other side's line before it", async () => {
    const { home, llm, meetingId } = await coreInMeeting([
      ["system", "Let us look at ENG-101 next."],
      ["microphone", "Sure."]
    ])
    llm.reply((request) => [headline(request)])
    const host = ownHost()

    expect(await runCommand(["ask", "And its status?", "--meeting", meetingId, ...homeFlag(home)], host)).toBe(0)

    expect(host.stdout().split("\n")).toEqual([`${HEADLINE} [1]`, ...ONE_NOT_STATED, "sources:", TICKET_SOURCE, NO_TIME, ""])
    expect(afterTheEvidence(llm)).toEqual([
      "<conversation>",
      "Them: Let us look at ENG-101 next.",
      "You: Sure.",
      "</conversation>",
      "",
      "Question: And its status?"
    ])
    expect(llm.embedRequests.filter((request) => request.purpose === "query").map((request) => request.texts)).toEqual([
      ["Let us look at ENG-101 next. And its status?"]
    ])
  })

  test("--meeting alone with --json says in the JSON which question was taken", async () => {
    const { home, llm, meetingId } = await coreInMeeting([["system", STATUS_QUESTION]])
    llm.reply((request) => [headline(request)])
    const host = ownHost()

    expect(await runCommand(["ask", "--json", "--meeting", meetingId, ...homeFlag(home)], host)).toBe(0)

    expect(JSON.parse(host.stdout())).toMatchObject({
      outcome: "cited",
      question: STATUS_QUESTION,
      lines: [
        {
          n: 1,
          kind: "headline",
          text: HEADLINE,
          citations: [1],
          screenOnly: false,
          general: false,
          meeting: false,
          state: "not_confirmed",
          reason: "not_stated",
          confirmed: false
        }
      ]
    })
  })

  test("--meeting alone prints one line to stderr and exits with 1 when only the user spoke in the meeting: no model is asked", async () => {
    const { home, llm, meetingId } = await coreInMeeting([["microphone", STATUS_QUESTION]])
    const host = ownHost()

    expect(await runCommand(["ask", "--meeting", meetingId, ...homeFlag(home)], host)).toBe(1)

    expect(host.stdout()).toBe("")
    expect(host.stderr()).toBe("kuroko: RpcError: the other side said nothing in the meeting's last two minutes to take as the question\n")
    expect(llm.requests).toEqual([])
  })

  test("--meeting prints one line to stderr and exits with 1 for an id no meeting has, without repeating the id", async () => {
    const { home, llm } = await coreWithModels()
    const host = ownHost()

    expect(await runCommand(["ask", STATUS_QUESTION, "--meeting", "wombat-value", ...homeFlag(home)], host)).toBe(1)

    expect(host.stdout()).toBe("")
    expect(host.stderr()).toBe("kuroko: RpcError: no meeting has that id\n")
    expect(llm.requests).toEqual([])
  })

  test("--meeting leaves nothing the meeting said, and nothing of the question taken from it, in the log of the core it asks", async () => {
    const { home, llm, platform, meetingId } = await coreInMeeting([
      ["system", "Quillfeather wants the numbat ledger closed."],
      ["microphone", "The okapi count is not in yet."],
      ["system", STATUS_QUESTION]
    ])
    llm.reply((request) => [headline(request)])

    expect(await runCommand(["ask", "--meeting", meetingId, ...homeFlag(home)], ownHost())).toBe(0)

    platform.logger.assertNoContent(["Quillfeather", "numbat", "okapi", "ledger closed", "the status of", "In Review"])
  })
})

describe("kuroko facts", () => {
  /** A stretch as a stand-in for a core answers with one: somebody's, since a change the source recorded, unless a test says otherwise. */
  const STRETCH = {
    status: "asserted",
    valueKind: "identity",
    valueKey: "made-up-identity",
    category: null,
    validTo: null,
    basis: "recorded"
  }
  const ISSUE = { id: "made-up-entity", type: "issue", label: "ENG-7", source: "linear" }

  test("prints, under each property of the issue a key names, its values oldest first, each with the days it held", async () => {
    const { home } = await loadedCore()
    const host = ownHost()

    expect(await runCommand(["facts", "ENG-101", ...homeFlag(home)], host)).toBe(0)

    expect(host.stdout().split("\n")).toEqual([
      "ENG-101: issue, linear",
      "owner:",
      "  Maya Okafor: 2026-10-01 to 2026-10-10, from when it was made",
      "  Theo Brandt: since 2026-10-10",
      "status:",
      "  Todo (todo): 2026-10-01 to 2026-10-12, from when it was made",
      "  In Progress (started): 2026-10-12 to 2026-11-03",
      "  In Review (started): since 2026-11-03",
      "due date:",
      "  2026-11-14: 2026-10-01 to 2026-11-05, from when it was made",
      "  2026-11-21: since 2026-11-05",
      ""
    ])
    expect(host.stderr()).toBe("")
  })

  test("starts a core of its own when none is running, and prints the facts of what an earlier command loaded", async () => {
    const { home } = ownTempHome()
    const platform = (): TestPlatform => createTestPlatform({ clock: clockAfter(SMALL_WORKSPACE) })
    await runCommand(["seed", SMALL_WORKSPACE, ...homeFlag(home)], ownHost(), platform())
    const host = ownHost()

    expect(await runCommand(["facts", "eng 102", ...homeFlag(home)], host, platform())).toBe(0)

    expect(host.stdout().split("\n")).toEqual([
      "ENG-102: issue, linear",
      "owner:",
      "  Sam Whitlock: since 2026-10-02, from when it was made",
      "status:",
      "  Todo (todo): 2026-10-02 to 2026-10-06, from when it was made",
      "  In Progress (started): 2026-10-06 to 2026-10-30",
      "  Done (done): since 2026-10-30",
      "due date:",
      "  2026-10-30: since 2026-10-02, from when it was made",
      ""
    ])
  })

  test("prints no property the record says nothing of: of the pull request its two states, and neither an owner nor a day", async () => {
    const { home } = await loadedCore()
    const host = ownHost()

    expect(await runCommand(["facts", "#214", ...homeFlag(home)], host)).toBe(0)

    expect(host.stdout().split("\n")).toEqual([
      "#214: pull request, github",
      "status:",
      "  open (started): 2026-10-27 to 2026-11-02, from when it was made",
      "  merged (done): since 2026-11-02",
      ""
    ])
  })

  test("says that nothing is recorded under a name that names no one thing, and of a thing the timeline holds no fact of, and exits with 0", async () => {
    const { home } = await loadedCore()
    const [unknown, person, project] = [ownHost(), ownHost(), ownHost()]

    expect(await runCommand(["facts", "ENG-999", ...homeFlag(home)], unknown)).toBe(0)
    expect(await runCommand(["facts", "Maya Okafor", ...homeFlag(home)], person)).toBe(0)
    expect(await runCommand(["facts", "Billing migration", ...homeFlag(home)], project)).toBe(0)

    expect(unknown.stdout()).toBe('not recorded: "ENG-999" names no one issue or pull request\n')
    expect(person.stdout()).toBe('not recorded: "Maya Okafor" names no one issue or pull request\n')
    expect(project.stdout()).toBe("Billing migration: project, linear\n  not recorded: the timeline holds no fact of it\n")
    expect(unknown.stderr() + person.stderr() + project.stderr()).toBe("")
  })

  test("says of a stretch what it is when it is no value the thing had: no owner, and an owner nobody has named", async () => {
    // Newest first, as the core answers: the owner the tracker names by an id alone, the day nobody had the issue, and the
    // first owner a version showed.
    const nobody = {
      ...STRETCH,
      valueKind: "none",
      valueKey: "",
      text: "",
      validFrom: "2026-11-02T10:00:00.000Z",
      validTo: "2026-11-03T10:00:00.000Z"
    }
    const unnamed = { ...STRETCH, text: "", validFrom: "2026-11-03T10:00:00.000Z" }
    const owners = [
      unnamed,
      nobody,
      { ...STRETCH, text: "Sam Whitlock", validFrom: "2026-10-27T11:00:00.000Z", validTo: "2026-11-02T10:00:00.000Z", basis: "observed" }
    ]
    // A state the source gave an id and a category, and no name.
    const state = {
      ...STRETCH,
      valueKind: "category",
      valueKey: "s-7",
      text: "",
      category: "started",
      validFrom: "2026-11-02T10:00:00.000Z"
    }
    const held = {
      subject: ISSUE,
      facts: [
        { predicate: "owner", single: true, current: [unnamed], replaced: nobody, history: owners },
        { predicate: "status", single: true, current: [state], replaced: null, history: [state] }
      ]
    }
    const standIn = await answeringCore({ "facts.get": held })
    const host = ownHost()

    expect(await runCommand(["facts", "ENG-7", ...homeFlag(standIn.home)], host)).toBe(0)

    expect(host.stdout().split("\n")).toEqual([
      "ENG-7: issue, linear",
      "owner:",
      "  Sam Whitlock: 2026-10-27 to 2026-11-02, first shown by a version of that day",
      "  none: 2026-11-02 to 2026-11-03",
      "  no name on record: since 2026-11-03",
      "status:",
      "  no name on record (started): since 2026-11-02",
      ""
    ])
  })

  test("sends the key as it was typed", async () => {
    const standIn = await answeringCore({ "facts.get": { subject: ISSUE, facts: [] } })
    const host = ownHost()

    expect(await runCommand(["facts", " eng  7 ", ...homeFlag(standIn.home)], host)).toBe(0)

    expect(host.stdout()).toBe("ENG-7: issue, linear\n  not recorded: the timeline holds no fact of it\n")
    // The key goes to the core as it was typed: how a name is compared is the core's to know.
    expect(standIn.calls()).toEqual([{ method: "facts.get", params: { key: " eng  7 " } }])
  })

  test("--json prints the whole result as one line of JSON that fits the method's schema", async () => {
    const { home } = await loadedCore()
    const host = ownHost()

    expect(await runCommand(["facts", "#214", "--json", ...homeFlag(home)], host)).toBe(0)

    expect(host.stdout()).toMatch(/^\{.*\}\n$/)
    expect(METHODS["facts.get"].result.parse(JSON.parse(host.stdout()))).toMatchObject({
      subject: { type: "pull_request", label: "#214", source: "github" },
      facts: [
        {
          predicate: "status",
          single: true,
          current: [{ text: "merged", category: "done" }],
          replaced: { text: "open", category: "started" }
        }
      ]
    })
  })
})

describe("kuroko usage", () => {
  const USED = [
    { day: "2026-12-04", role: "answer.fast", calls: 2, inputTokens: 2_700, cachedTokens: 900, outputTokens: 120, costUsd: 0.00492 },
    { day: "2026-12-04", role: "embed", calls: 1, inputTokens: 410, cachedTokens: 0, outputTokens: 0, costUsd: 0.0000082 },
    { day: "2026-12-05", role: "classify", calls: 3, inputTokens: 90, cachedTokens: 0, outputTokens: 6, costUsd: null }
  ]
  const STREAMED = [
    { day: "2026-12-05", provider: "assemblyai", streams: 1, openMs: 60_000, audioMs: 45_000, costUsd: null },
    { day: "2026-12-05", provider: "deepgram", streams: 2, openMs: 7_200_000, audioMs: 5_400_000, costUsd: 0.432 }
  ]

  test("prints what the model calls used, a line for each day and role: their number, their tokens and their cost", async () => {
    const standIn = await answeringCore({ "usage.summary": { usage: USED, speech: [] } })
    const host = ownHost()

    expect(await runCommand(["usage", ...homeFlag(standIn.home)], host)).toBe(0)

    expect(host.stdout()).toBe(
      [
        "2026-12-04  answer.fast: 2 calls, 2700 tokens in, 900 of them cached, 120 out, $0.0049",
        "2026-12-04  embed: 1 call, 410 tokens in, 0 of them cached, 0 out, $0.0000",
        "2026-12-05  classify: 3 calls, 90 tokens in, 0 of them cached, 6 out, cost unknown",
        ""
      ].join("\n")
    )
    expect(host.stderr()).toBe("")
    expect(standIn.calls()).toEqual([{ method: "usage.summary", params: {} }])
  })

  test("says so when no model was ever called, as in a core of its own that holds no key", async () => {
    const { home } = ownTempHome()
    const host = ownHost()

    expect(await runCommand(["usage", ...homeFlag(home)], host)).toBe(0)

    expect(host.stdout()).toBe("no model call is recorded\n")
  })

  test("prints after the model lines what the speech-to-text streams came to, a line for each day and provider: their number, the audio they were sent, how long they were open and their cost", async () => {
    const standIn = await answeringCore({ "usage.summary": { usage: USED.slice(0, 1), speech: STREAMED } })
    const host = ownHost()

    expect(await runCommand(["usage", ...homeFlag(standIn.home)], host)).toBe(0)

    expect(host.stdout()).toBe(
      [
        "2026-12-04  answer.fast: 2 calls, 2700 tokens in, 900 of them cached, 120 out, $0.0049",
        "2026-12-05  speech-to-text (assemblyai): 1 stream, 0:45 of audio sent, 1:00 open, cost unknown",
        "2026-12-05  speech-to-text (deepgram): 2 streams, 90:00 of audio sent, 120:00 open, $0.4320",
        ""
      ].join("\n")
    )
    expect(host.stderr()).toBe("")
  })

  test("prints the streams after every model line, those of an earlier day too: the two lists are not sorted into one", async () => {
    const earlier = [{ ...STREAMED[1], day: "2026-12-03" }]
    const standIn = await answeringCore({ "usage.summary": { usage: USED, speech: earlier } })
    const host = ownHost()

    expect(await runCommand(["usage", ...homeFlag(standIn.home)], host)).toBe(0)

    expect(host.stdout().split("\n").slice(2)).toEqual([
      "2026-12-05  classify: 3 calls, 90 tokens in, 0 of them cached, 6 out, cost unknown",
      "2026-12-03  speech-to-text (deepgram): 2 streams, 90:00 of audio sent, 120:00 open, $0.4320",
      ""
    ])
  })

  test("says that no model call is recorded and then prints the stream, for a core that heard a meeting and called no model", async () => {
    const standIn = await answeringCore({ "usage.summary": { usage: [], speech: STREAMED.slice(0, 1) } })
    const host = ownHost()

    expect(await runCommand(["usage", ...homeFlag(standIn.home)], host)).toBe(0)

    expect(host.stdout()).toBe(
      "no model call is recorded\n2026-12-05  speech-to-text (assemblyai): 1 stream, 0:45 of audio sent, 1:00 open, cost unknown\n"
    )
  })

  test("--json prints the summary as one line of JSON that fits the method's schema, after the calls an answer made", async () => {
    const { home, llm } = await coreWithModels()
    llm.reply(["NOT_RECORDED\n", { end: { inputTokens: 1_000, outputTokens: 50 } }])
    await runCommand(["ask", "Who owns the billing migration now?", ...homeFlag(home)], ownHost())
    const host = ownHost()

    expect(await runCommand(["usage", "--json", ...homeFlag(home)], host)).toBe(0)

    expect(host.stdout()).toMatch(/^\{.*\}\n$/)
    expect(METHODS["usage.summary"].result.parse(JSON.parse(host.stdout()))).toMatchObject({
      usage: [
        { day: "2026-11-07", role: "answer.fast", calls: 1, inputTokens: 1_000, outputTokens: 50, costUsd: 0.0025 },
        { day: "2026-11-07", role: "embed", calls: 2 }
      ]
    })
  })

  test("--json prints the streams with the calls, exactly as the core answered", async () => {
    const answered = { usage: USED, speech: STREAMED }
    const standIn = await answeringCore({ "usage.summary": answered })
    const host = ownHost()

    expect(await runCommand(["usage", "--json", ...homeFlag(standIn.home)], host)).toBe(0)

    expect(JSON.parse(host.stdout())).toEqual(answered)
  })
})

describe("kuroko sources", () => {
  test("says so when no source is connected", async () => {
    const { home } = ownTempHome()
    const host = ownHost()

    expect(await runCommand(["sources", ...homeFlag(home)], host)).toBe(0)

    expect(host.stdout()).toBe("no sources are connected\n")
  })

  test("prints each account with what it holds, and under it each stream with when it was last read", async () => {
    const { home } = await loadedCore()
    const host = ownHost()

    expect(await runCommand(["sources", ...homeFlag(home)], host)).toBe(0)

    expect(host.stdout()).toBe([SMALL_ACCOUNT, ...SMALL_STREAMS, ""].join("\n"))
    expect(host.stderr()).toBe("")
  })

  test("--json prints the accounts as one line of JSON that fits the method's schema", async () => {
    const { home } = await loadedCore()
    const host = ownHost()

    expect(await runCommand(["sources", "--json", ...homeFlag(home)], host)).toBe(0)

    expect(host.stdout()).toMatch(/^\{.*\}\n$/)
    expect(METHODS["sources.list"].result.parse(JSON.parse(host.stdout()))).toMatchObject({
      accounts: [
        { accountId: "fixture-small", source: "fixture", label: "small", status: "connected", events: 70, chunks: 34, failures: 0 }
      ]
    })
  })
})

describe("kuroko rebuild index", () => {
  test("has the core that is running on the data folder cut its chunks again, and prints what each source then holds", async () => {
    const { home, client, platform } = await loadedCore()
    const before = await client.call("search.query", { query: "webhook retries" })
    const host = ownHost()

    expect(await runCommand(["rebuild", "index", ...homeFlag(home)], host)).toBe(0)

    expect(host.stdout()).toBe("rebuilt the index of fixture-small: 29 units, 34 chunks\n")
    expect(host.stderr()).toBe("")
    expect(platform.logger.records.filter((record) => record.event === "index_rebuilt").map((record) => record.fields)).toEqual([
      { accountId: "fixture-small", units: 29, chunks: 34, failed: 0, durationMs: 0 }
    ])
    expect(await client.call("search.query", { query: "webhook retries" })).toEqual(before)
  })

  test("starts a core of its own when none is running, and rebuilds what an earlier command loaded", async () => {
    const { home, paths } = ownTempHome()
    const platform = (): TestPlatform => createTestPlatform({ clock: clockAfter(SMALL_WORKSPACE) })
    await runCommand(["seed", SMALL_WORKSPACE, ...homeFlag(home)], ownHost(), platform())
    const [rebuilding, searching] = [ownHost(), ownHost()]

    expect(await runCommand(["rebuild", "index", ...homeFlag(home)], rebuilding, platform())).toBe(0)
    expect(await runCommand(["search", "read-only window", "--limit", "1", ...homeFlag(home)], searching, platform())).toBe(0)

    expect(rebuilding.stdout()).toBe("rebuilt the index of fixture-small: 29 units, 34 chunks\n")
    expect(searching.stdout()).toMatch(/^1\. Billing sync, 2026-11-04 \(meeting, 2026-11-04\) \[keyword\]\n/)
    expect(fs.existsSync(paths.socket)).toBe(false)
  })

  test("says so when no source is connected, and exits with 0", async () => {
    const { home } = ownTempHome()
    const host = ownHost()

    expect(await runCommand(["rebuild", "index", ...homeFlag(home)], host)).toBe(0)

    expect(host.stdout()).toBe("no sources are connected: there is nothing to rebuild\n")
    expect(host.stderr()).toBe("")
  })

  test("asks for the rebuild with no parameters, and prints a line for each account the core answers with", async () => {
    const accounts = [
      { accountId: "acct-work", units: 1, chunks: 1, failed: 0 },
      { accountId: "acct-side", units: 0, chunks: 0, failed: 0 }
    ]
    const standIn = await answeringCore({ "index.rebuild": { accounts } })
    const host = ownHost()

    expect(await runCommand(["rebuild", "index", ...homeFlag(standIn.home)], host)).toBe(0)

    expect(standIn.calls()).toEqual([{ method: "index.rebuild", params: {} }])
    expect(host.stdout()).toBe("rebuilt the index of acct-work: 1 unit, 1 chunk\nrebuilt the index of acct-side: 0 units, 0 chunks\n")
  })

  test.each([
    [[1, 0], "kuroko: 1 unit could not be derived and keeps the chunks it had: the core's log names its error\n"],
    [[2, 5], "kuroko: 7 units could not be derived and keep the chunks they had: the core's log names their errors\n"]
  ])("exits with 1 when units could not be derived, %j in two accounts, having printed what was rebuilt", async (failed, complaint) => {
    const accounts = [
      { accountId: "acct-work", units: 3, chunks: 4, failed: failed[0] },
      { accountId: "acct-side", units: 1, chunks: 1, failed: failed[1] }
    ]
    const standIn = await answeringCore({ "index.rebuild": { accounts } })
    const host = ownHost()

    expect(await runCommand(["rebuild", "index", ...homeFlag(standIn.home)], host)).toBe(1)

    expect(host.stdout()).toBe("rebuilt the index of acct-work: 3 units, 4 chunks\nrebuilt the index of acct-side: 1 unit, 1 chunk\n")
    expect(host.stderr()).toBe(complaint)
  })
})

describe("kuroko rebuild facts", () => {
  /** What a stand-in for a core answers a rebuild of the timeline with, but for the counts a test gives it: nothing read or found. */
  const NOTHING_READ = {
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
  }
  /** What the command prints of the small workspace, whose two issues and pull request give seven keys: each as the log gives it. */
  const AS_THE_LOG_GIVES =
    "read the records of 3 items again: 0 held other claims than the log gives\nfolded 7 keys of the timeline again: 0 were not as believed\n"

  test("has the core that is running on the data folder read its items and fold its keys again, and prints that nothing differed", async () => {
    const { home, client, platform } = await loadedCore()
    const before = await client.call("facts.get", { key: "ENG-101" })
    const host = ownHost()

    expect(await runCommand(["rebuild", "facts", ...homeFlag(home)], host)).toBe(0)

    expect(host.stdout()).toBe(AS_THE_LOG_GIVES)
    expect(host.stderr()).toBe("")
    expect(platform.logger.records.filter((record) => record.event === "timeline_rebuilt").map((record) => record.fields)).toEqual([
      { ...NOTHING_READ, items: 3, keys: 7, durationMs: 0 }
    ])
    expect(await client.call("facts.get", { key: "ENG-101" })).toEqual(before)
  })

  test("starts a core of its own when none is running, and rebuilds the timeline of what an earlier command loaded", async () => {
    const { home, paths } = ownTempHome()
    const platform = (): TestPlatform => createTestPlatform({ clock: clockAfter(SMALL_WORKSPACE) })
    await runCommand(["seed", SMALL_WORKSPACE, ...homeFlag(home)], ownHost(), platform())
    const host = ownHost()

    expect(await runCommand(["rebuild", "facts", ...homeFlag(home)], host, platform())).toBe(0)

    expect(host.stdout()).toBe(AS_THE_LOG_GIVES)
    expect(host.stderr()).toBe("")
    expect(fs.existsSync(paths.socket)).toBe(false)
  })

  test.each([
    [
      "none of anything",
      {},
      [
        "read the records of 0 items again: 0 held other claims than the log gives",
        "folded 0 keys of the timeline again: 0 were not as believed"
      ]
    ],
    [
      "one of each count",
      {
        items: 1,
        itemsReplaced: 1,
        itemsOwed: 1,
        keysChangedByItems: 1,
        keys: 1,
        keysRewritten: 1,
        versionsRetracted: 1,
        versionsInserted: 1,
        versionsRelinked: 1
      },
      [
        "read the records of 1 item again: 1 held other claims than the log gives, and was read anew, which changed the facts of 1 key; 1 item waiting in the queue to be read was left to it",
        "folded 1 key of the timeline again: 1 was not as believed, and was written again (1 version retracted, 1 stored, 1 linked again)"
      ]
    ],
    [
      "two of each count",
      {
        items: 2,
        itemsReplaced: 2,
        itemsOwed: 2,
        keysChangedByItems: 2,
        keys: 2,
        keysRewritten: 2,
        versionsRetracted: 2,
        versionsInserted: 2,
        versionsRelinked: 2
      },
      [
        "read the records of 2 items again: 2 held other claims than the log gives, and were read anew, which changed the facts of 2 keys; 2 items waiting in the queue to be read were left to it",
        "folded 2 keys of the timeline again: 2 were not as believed, and were written again (2 versions retracted, 2 stored, 2 linked again)"
      ]
    ],
    [
      "an item read anew that changed no fact, and a key written again that only stored versions",
      { items: 2, itemsReplaced: 1, keys: 7, keysRewritten: 1, versionsInserted: 2 },
      [
        "read the records of 2 items again: 1 held other claims than the log gives, and was read anew, which changed the facts of 0 keys",
        "folded 7 keys of the timeline again: 1 was not as believed, and was written again (0 versions retracted, 2 stored, 0 linked again)"
      ]
    ],
    [
      "items left to the queue, and no difference",
      { items: 1, itemsOwed: 2, keys: 2 },
      [
        "read the records of 1 item again: 0 held other claims than the log gives; 2 items waiting in the queue to be read were left to it",
        "folded 2 keys of the timeline again: 0 were not as believed"
      ]
    ],
    [
      "one item read anew and two left to the queue, each verb agreeing with its own count",
      { items: 3, itemsReplaced: 1, itemsOwed: 2, keysChangedByItems: 1, keys: 3 },
      [
        "read the records of 3 items again: 1 held other claims than the log gives, and was read anew, which changed the facts of 1 key; 2 items waiting in the queue to be read were left to it",
        "folded 3 keys of the timeline again: 0 were not as believed"
      ]
    ]
  ])(
    "asks for the rebuild with no parameters, and prints a line for the items and one for the keys: %s",
    async (_label, counts, printed) => {
      const standIn = await answeringCore({ "facts.rebuild": { ...NOTHING_READ, ...counts } })
      const host = ownHost()

      expect(await runCommand(["rebuild", "facts", ...homeFlag(standIn.home)], host)).toBe(0)

      expect(standIn.calls()).toEqual([{ method: "facts.rebuild", params: {} }])
      expect(host.stdout()).toBe(printed.map((line) => `${line}\n`).join(""))
      expect(host.stderr()).toBe("")
    }
  )

  test.each([
    [1, "kuroko: 1 item or key could not be read again and keeps what it had: the core's log names its error\n"],
    [7, "kuroko: 7 items or keys could not be read again and keep what they had: the core's log names their errors\n"]
  ])("exits with 1 when items or keys could not be read again, %i of them, having printed what was read", async (failed, complaint) => {
    const standIn = await answeringCore({ "facts.rebuild": { ...NOTHING_READ, items: 3, keys: 7, failed } })
    const host = ownHost()

    expect(await runCommand(["rebuild", "facts", ...homeFlag(standIn.home)], host)).toBe(1)

    expect(host.stdout()).toBe(AS_THE_LOG_GIVES)
    expect(host.stderr()).toBe(complaint)
  })
})

describe("kuroko settings", () => {
  const NOTES = "I lead the okapi team.\nAsk me about the ledger."
  const NOTES_PRINTED = `answer.notes: "I lead the okapi team.\\nAsk me about the ledger."\n${OTHER_SETTINGS_PRINTED}`
  const WITH_NOTES = { ...SETTINGS_AS_NEW, "answer.notes": NOTES }

  test("prints every setting of a core that was told nothing: each at its default, a line apiece with its value as JSON", async () => {
    const { home } = ownTempHome()
    const host = ownHost()

    expect(await runCommand(["settings", ...homeFlag(home)], host)).toBe(0)

    expect(host.stdout()).toBe(`answer.notes: ""\n${OTHER_SETTINGS_PRINTED}`)
    expect(host.stderr()).toBe("")
  })

  test("set changes one setting through a core of its own and prints the settings as they then stand, and the next command finds them so", async () => {
    const { home, paths } = ownTempHome()
    const [setting, reading] = [ownHost(), ownHost()]
    const platform = createTestPlatform()

    expect(await runCommand(["settings", "set", "answer.notes", NOTES, ...homeFlag(home)], setting, platform)).toBe(0)
    expect(await runCommand(["settings", ...homeFlag(home)], reading)).toBe(0)

    expect(setting.stdout()).toBe(NOTES_PRINTED)
    expect(reading.stdout()).toBe(NOTES_PRINTED)
    expect(`${setting.stderr()}${reading.stderr()}`).toBe("")
    expect(fs.existsSync(paths.socket)).toBe(false)
    platform.logger.assertNoContent(["okapi", "ledger"])
  })

  test("set changes the setting in the core that is running on the data folder, whose other clients hear of it", async () => {
    const { home, client } = await ownTestCore()
    const heard: string[][] = []
    client.on("settings.changed", ({ keys }) => heard.push(keys))
    await client.subscribe(["settings.changed"])
    const host = ownHost()

    expect(await runCommand(["settings", "set", "answer.notes", NOTES, ...homeFlag(home)], host)).toBe(0)

    expect(host.stdout()).toBe(NOTES_PRINTED)
    expect(await client.call("settings.get", {})).toEqual({ settings: WITH_NOTES })
    expect(heard).toEqual([["answer.notes"]])
  })

  test("--json prints the settings as one line of JSON that fits the method's schema, after a change as without one", async () => {
    const { home } = ownTempHome()
    const [setting, reading] = [ownHost(), ownHost()]

    expect(await runCommand(["settings", "set", "answer.notes", NOTES, "--json", ...homeFlag(home)], setting)).toBe(0)
    expect(await runCommand(["settings", "--json", ...homeFlag(home)], reading)).toBe(0)

    expect(setting.stdout()).toMatch(/^\{.*\}\n$/)
    expect(METHODS["settings.set"].result.parse(JSON.parse(setting.stdout()))).toEqual({ settings: WITH_NOTES })
    expect(METHODS["settings.get"].result.parse(JSON.parse(reading.stdout()))).toEqual({ settings: WITH_NOTES })
  })

  test("asks for the settings with no parameters, and changes one through settings.set with the value it read", async () => {
    const settings = { ...SETTINGS_AS_NEW, "answer.notes": "as the stand-in has them" }
    const standIn = await answeringCore({ "settings.get": { settings }, "settings.set": { settings } })

    await runCommand(["settings", ...homeFlag(standIn.home)], ownHost())
    await runCommand(["settings", "set", "answer.notes", "plain words", ...homeFlag(standIn.home)], ownHost())
    await runCommand(["settings", "set", "answer.notes", '"quoted \\"words\\""', ...homeFlag(standIn.home)], ownHost())

    expect(standIn.calls()).toEqual([
      { method: "settings.get", params: {} },
      { method: "settings.set", params: { changes: { "answer.notes": "plain words" } } },
      { method: "settings.set", params: { changes: { "answer.notes": 'quoted "words"' } } }
    ])
  })

  test("set takes the speech-to-text provider by name and hands the choice back with null, and takes an address for a provider as JSON", async () => {
    const { home } = await ownTestCore()
    const [chosen, left, sent] = [ownHost(), ownHost(), ownHost()]
    const local = '{"deepgram":"ws://127.0.0.1:8765/v1/listen"}'

    expect(await runCommand(["settings", "set", "stt.provider", "deepgram", ...homeFlag(home)], chosen)).toBe(0)
    expect(await runCommand(["settings", "set", "stt.provider", "null", ...homeFlag(home)], left)).toBe(0)
    expect(await runCommand(["settings", "set", "stt.endpoints", local, ...homeFlag(home)], sent)).toBe(0)

    expect(chosen.stdout()).toBe(`answer.notes: ""\n${OTHER_SETTINGS_PRINTED.replace("stt.provider: null", 'stt.provider: "deepgram"')}`)
    expect(left.stdout()).toBe(`answer.notes: ""\n${OTHER_SETTINGS_PRINTED}`)
    expect(sent.stdout()).toBe(`answer.notes: ""\n${OTHER_SETTINGS_PRINTED.replace("stt.endpoints: {}", `stt.endpoints: ${local}`)}`)
  })

  test("set turns the setting that lets a checked line be withdrawn on with true, and off again with false", async () => {
    const { home } = await ownTestCore()
    const [on, off] = [ownHost(), ownHost()]

    expect(await runCommand(["settings", "set", "answer.withdraw", "true", ...homeFlag(home)], on)).toBe(0)
    expect(await runCommand(["settings", "set", "answer.withdraw", "false", ...homeFlag(home)], off)).toBe(0)

    expect(on.stdout()).toBe(`answer.notes: ""\n${OTHER_SETTINGS_PRINTED.replace("answer.withdraw: false", "answer.withdraw: true")}`)
    expect(off.stdout()).toBe(`answer.notes: ""\n${OTHER_SETTINGS_PRINTED}`)
  })

  test("prints what is wrong and the usage, exits with 2 and asks no core anything when the value does not fit the setting", async () => {
    const standIn = await answeringCore({})
    const host = ownHost()

    expect(await runCommand(["settings", "set", "answer.notes", "w".repeat(4_001), ...homeFlag(standIn.home)], host)).toBe(2)

    expect(host.stderr()).toBe(`kuroko: the value does not fit answer.notes: too_big\n${USAGE}`)
    expect(host.stdout()).toBe("")
    expect(standIn.calls()).toEqual([])
  })
})

describe("kuroko secrets", () => {
  test("prints of every key a core can hold whether it is set: none, in a core of its own that found none in the environment", async () => {
    const { home } = ownTempHome()
    const host = ownHost()

    expect(await runCommand(["secrets", ...homeFlag(home)], host)).toBe(0)

    expect(host.stdout()).toBe(NO_KEY_SET)
    expect(host.stderr()).toBe("")
  })

  test("a core of its own takes its keys from the command's environment, whatever secrets it was handed, and prints none of them", async () => {
    const { home, paths } = ownTempHome()
    const host = ownHost({ ANTHROPIC_API_KEY: "made-up-quoll-key", DEEPGRAM_API_KEY: "made-up-numbat-key", GEMINI_API_KEY: "not read" })
    const platform = createTestPlatform({ secrets: memorySecrets({ "openai.apiKey": "made-up-key-handed-in" }) })

    expect(await runCommand(["secrets", ...homeFlag(home)], host, platform)).toBe(0)

    expect(host.stdout()).toBe("openai.apiKey: not set\nanthropic.apiKey: set\nassemblyai.apiKey: not set\ndeepgram.apiKey: set\n")
    expect(`${host.stdout()}${host.stderr()}`).not.toMatch(/quoll|numbat|made-up/)
    platform.logger.assertNoContent(["quoll", "numbat", "made-up"])
    expect(fs.existsSync(paths.socket)).toBe(false)
  })

  // What a file of variables with another system's line ends leaves in the environment: a carriage return on every value.
  test("counts a variable as a key only when it holds what a key can be, and takes the key without the white space around it", async () => {
    const { home } = ownTempHome()
    const env = {
      OPENAI_API_KEY: " ",
      ANTHROPIC_API_KEY: "made-up-quoll-key\r",
      ASSEMBLYAI_API_KEY: "\r",
      DEEPGRAM_API_KEY: "k".repeat(1_500)
    }
    const host = ownHost(env)
    const platform = createTestPlatform()

    expect(await runCommand(["secrets", ...homeFlag(home)], host, platform)).toBe(0)

    expect(host.stdout()).toBe("openai.apiKey: not set\nanthropic.apiKey: set\nassemblyai.apiKey: not set\ndeepgram.apiKey: not set\n")
    expect(platform.logger.records.find((record) => record.event === "ready")?.fields.secrets).toBe(1)
    platform.logger.assertNoContent(["quoll", "kkkk"])
  })

  test("prints the keys of the core that is running on the data folder, not those of its own environment", async () => {
    const { home } = await ownTestCore({ secrets: memorySecrets({ "assemblyai.apiKey": "made-up-quoll-key" }) })
    const host = ownHost({ OPENAI_API_KEY: "made-up-numbat-key" })

    expect(await runCommand(["secrets", ...homeFlag(home)], host)).toBe(0)

    expect(host.stdout()).toBe("openai.apiKey: not set\nanthropic.apiKey: not set\nassemblyai.apiKey: set\ndeepgram.apiKey: not set\n")
  })

  test("--json prints which keys are set as one line of JSON that fits the method's schema", async () => {
    const { home } = ownTempHome()
    const host = ownHost({ OPENAI_API_KEY: "made-up-quoll-key" })

    expect(await runCommand(["secrets", "--json", ...homeFlag(home)], host)).toBe(0)

    expect(host.stdout()).toMatch(/^\{.*\}\n$/)
    expect(METHODS["secrets.status"].result.parse(JSON.parse(host.stdout()))).toEqual({
      secrets: SECRET_NAMES.map((name) => ({ name, set: name === "openai.apiKey" }))
    })
    expect(host.stdout()).not.toContain("quoll")
  })

  test("has no way to hand a core a key: every command that tries is not understood, and no core is asked anything", async () => {
    const standIn = await answeringCore({})
    const tries = [
      ["secrets", "set", "openai.apiKey", "made-up-quoll-key"],
      ["secrets", "openai.apiKey=made-up-quoll-key"],
      ["secrets", "--set", "openai.apiKey"],
      ["secrets", "--openai", "made-up-quoll-key"]
    ]

    for (const argv of tries) {
      const host = ownHost()
      expect(await runCommand([...argv, ...homeFlag(standIn.home)], host)).toBe(2)
      expect(`${host.stdout()}${host.stderr()}`).not.toContain("quoll")
    }

    expect(standIn.calls()).toEqual([])
  })
})

describe("kuroko meetings", () => {
  const OPENING = "Let us begin with the okapi count."
  const QUESTION = "Who is on call for the heron census?"
  const START = Date.UTC(2026, 10, 18, 15)

  /** A running core that has held one meeting of an echo and two other lines, and then left a second one, untitled, interrupted. */
  async function coreWithMeetings() {
    const testCore = await ownTestCore({ clock: new FakeClock(START) })
    const { core, client, platform } = testCore
    const say = (channel: "microphone" | "system", text: string, startMs: number, endMs: number): Promise<unknown> =>
      client.call("session.transcriptEvent", { kind: "final", channel, text, startMs, endMs })
    const { meetingId: first } = await client.call("session.start", { title: "Census review", source: "transcript" })
    await say("microphone", OPENING, 1_000, 3_500)
    await say("system", QUESTION, 65_000, 69_400)
    await say("microphone", "who is on call for the heron census", 65_100, 69_500)
    platform.clock.advance(120_000)
    await client.call("session.finish", {})
    // A second connection starts the next meeting and goes: that leaves the meeting interrupted.
    const other = await connectCore({ socketPath: core.socketPath, client: "zebra-client" })
    const { meetingId: second } = await other.call("session.start", { source: "transcript" })
    other.close()
    while ((await client.call("session.get", {})).state !== "idle") await eventLoopTurn()
    return { ...testCore, first, second }
  }

  test("says so when no meeting is kept", async () => {
    const { home } = ownTempHome()
    const host = ownHost()

    expect(await runCommand(["meetings", ...homeFlag(home)], host)).toBe(0)

    expect(host.stdout()).toBe("no meetings are kept\n")
    expect(host.stderr()).toBe("")
  })

  test("lists each meeting on a line of its own, newest first: its id, when it began, how it stands, its lines and its title", async () => {
    const { home, first, second } = await coreWithMeetings()
    const host = ownHost()

    expect(await runCommand(["meetings", ...homeFlag(home)], host)).toBe(0)

    expect(host.stdout()).toBe(
      [
        `${second}: 2026-11-18 15:02, interrupted, 0 lines, no title`,
        `${first}: 2026-11-18 15:00, finished, 3 lines, "Census review"`,
        ""
      ].join("\n")
    )
    expect(host.stderr()).toBe("")
  })

  test("--json prints the meetings as one line of JSON that fits the method's schema", async () => {
    const { home, first, second } = await coreWithMeetings()
    const host = ownHost()

    expect(await runCommand(["meetings", "--json", ...homeFlag(home)], host)).toBe(0)

    expect(host.stdout()).toMatch(/^\{.*\}\n$/)
    expect(METHODS["meetings.list"].result.parse(JSON.parse(host.stdout()))).toMatchObject({
      meetings: [
        { meetingId: second, title: null, status: "interrupted", lines: 0 },
        { meetingId: first, title: "Census review", status: "finished", lines: 3 }
      ]
    })
  })

  test("asks for every meeting, two hundred at a time, each page from where the one before it ended", async () => {
    const meeting = (minute: number) => ({
      meetingId: `meeting-${minute}`,
      title: null,
      startedAt: new Date(START - minute * 60_000).toISOString(),
      endedAt: null,
      status: "interrupted",
      keep: true,
      lines: 0
    })
    const greeting = { protocolVersion: PROTOCOL_VERSION, coreVersion: "9.8.7", capabilities: [], pid: 4242 }
    const pages = [Array.from({ length: 200 }, (_, minute) => meeting(minute)), [meeting(200)]]
    const standIn = await standInCore((request, connection) => {
      const result = request.method === "hello" ? greeting : { meetings: pages.shift() ?? [] }
      connection.send(JSON.stringify(buildSuccessResponse(request.id, result)))
    })
    const host = ownHost()

    expect(await runCommand(["meetings", ...homeFlag(path.dirname(path.dirname(standIn.socketPath)))], host)).toBe(0)

    expect(standIn.requests.slice(1).map(({ method, params }) => ({ method, params }))).toEqual([
      { method: "meetings.list", params: { limit: 200 } },
      { method: "meetings.list", params: { limit: 200, before: meeting(199).startedAt } }
    ])
    expect(host.stdout().split("\n")).toHaveLength(202)
    expect(host.stdout().split("\n").at(-2)).toBe("meeting-200: 2026-11-18 11:40, interrupted, 0 lines, no title")
  })

  test("show prints the meeting and under it its lines in the order they were spoken, each with who spoke, and an echo marked", async () => {
    const { home, first } = await coreWithMeetings()
    const host = ownHost()

    expect(await runCommand(["meetings", "show", first, ...homeFlag(home)], host)).toBe(0)

    // The line said first was stored second: it waited for the echo filter while the other side's line came in.
    expect(host.stdout().split("\n")).toEqual([
      `${first}: 2026-11-18 15:00, finished, 3 lines, "Census review"`,
      `   0:01  you: ${OPENING}`,
      `   1:05  them: ${QUESTION}`,
      "   1:05  you (echo): who is on call for the heron census",
      ""
    ])
  })

  test("show --json prints the meeting and its lines as one line of JSON that fits the method's schema, in the order of their numbers", async () => {
    const { home, first } = await coreWithMeetings()
    const host = ownHost()

    expect(await runCommand(["meetings", "show", first, "--json", ...homeFlag(home)], host)).toBe(0)

    expect(host.stdout()).toMatch(/^\{.*\}\n$/)
    // The line said first has the first number, though it was stored after the other side's: it waited for the echo filter.
    expect(METHODS["meetings.get"].result.parse(JSON.parse(host.stdout()))).toMatchObject({
      meeting: { meetingId: first, lines: 3 },
      lines: [
        { seq: 1, channel: "microphone", text: OPENING, echo: false },
        { seq: 2, channel: "system", text: QUESTION, echo: false },
        { seq: 3, channel: "microphone", echo: true }
      ]
    })
  })

  test("delete erases the meeting in the core that is running on the data folder, and says which one went", async () => {
    const { home, client, first, second } = await coreWithMeetings()
    const [deleting, listing] = [ownHost(), ownHost()]

    expect(await runCommand(["meetings", "delete", first, ...homeFlag(home)], deleting)).toBe(0)
    expect(await runCommand(["meetings", ...homeFlag(home)], listing)).toBe(0)

    expect(deleting.stdout()).toBe(`erased meeting ${first}\n`)
    expect(deleting.stderr()).toBe("")
    expect(listing.stdout()).toBe(`${second}: 2026-11-18 15:02, interrupted, 0 lines, no title\n`)
    await expect(client.call("meetings.get", { meetingId: first })).rejects.toMatchObject({ code: "not_found" })
  })

  test("delete through a core of its own, which stops as soon as it has answered, leaves nothing of a long meeting to be searched or cut again", async () => {
    const temp = ownTempHome()
    // A core holds a meeting of eighty sentences, which lie in eleven units, lets them all be cut into chunks, and stops.
    const holding = await ownTestCore({ clock: new FakeClock(START) }, { ...temp, remove: () => {} })
    const { meetingId } = await holding.client.call("session.start", { title: "Census review", source: "transcript" })
    for (let sentence = 1; sentence <= 80; sentence++) {
      const said = { text: `Sentence ${sentence} about the porcupine budget.`, startMs: sentence * 1_000, endMs: sentence * 1_000 + 900 }
      await holding.client.call("session.transcriptEvent", { kind: "final", channel: "system", ...said })
    }
    await holding.client.call("session.finish", {})
    for (;;) {
      const { pending, running } = (await holding.client.call("health", {})).jobs
      if (pending + running === 0) break
      // By the rest that follows a job taken while the meeting was live: begun then, it ends only as its time passes.
      holding.platform.clock.advance(MEETING_REST_MS)
      await eventLoopTurn()
    }
    await holding.stop()
    const db = openDatabase({ file: temp.paths.dbFile, vecExtensionPath: null, logger: new MemoryLogger() })
    onTestFinished(() => db.close())
    const indexed = (): unknown[] => db.all("SELECT rowid FROM chunk_fts WHERE chunk_fts MATCH 'porcupine'")
    const before = indexed().length
    const [deleting, searching] = [ownHost(), ownHost()]

    expect(await runCommand(["meetings", "delete", meetingId, ...homeFlag(temp.home)], deleting)).toBe(0)
    const left = { chunks: db.all("SELECT rowid FROM chunk"), indexed: indexed(), jobs: db.all("SELECT kind FROM job") }
    expect(await runCommand(["search", "porcupine budget", ...homeFlag(temp.home)], searching)).toBe(0)

    expect(before).toBe(11)
    expect(deleting.stdout()).toBe(`erased meeting ${meetingId}\n`)
    // What is left queued is the emptying of the database's log file, which a core that stops does as it closes the database.
    expect(left).toEqual({ chunks: [], indexed: [], jobs: [{ kind: TRUNCATE_LOG_JOB }] })
    expect(searching.stdout()).toBe(`no hits\n${KEYWORD_ONLY}`)
  })

  test("show and delete print the core's refusal on one line and exit with 1 for an id no meeting has", async () => {
    const { home } = ownTempHome()
    const [showing, deleting] = [ownHost(), ownHost()]

    expect(await runCommand(["meetings", "show", "meeting-9", ...homeFlag(home)], showing)).toBe(1)
    expect(await runCommand(["meetings", "delete", "meeting-9", ...homeFlag(home)], deleting)).toBe(1)

    expect([showing.stderr(), deleting.stderr()]).toEqual([
      "kuroko: RpcError: no meeting has that id\n",
      "kuroko: RpcError: no meeting has that id\n"
    ])
    expect(`${showing.stdout()}${deleting.stdout()}`).toBe("")
  })

  test("asks for one meeting by its id, and erases one through meetings.delete, printing what the core answers with --json", async () => {
    const got = {
      meeting: {
        meetingId: "meeting-1",
        title: null,
        startedAt: "2026-11-18T15:00:00.000Z",
        endedAt: null,
        status: "live",
        keep: false,
        lines: 0
      },
      lines: []
    }
    const standIn = await answeringCore({ "meetings.get": got, "meetings.delete": {} })
    const [showing, deleting] = [ownHost(), ownHost()]

    await runCommand(["meetings", "show", "meeting-1", ...homeFlag(standIn.home)], showing)
    await runCommand(["meetings", "delete", "meeting-1", "--json", ...homeFlag(standIn.home)], deleting)

    expect(standIn.calls()).toEqual([
      { method: "meetings.get", params: { meetingId: "meeting-1" } },
      { method: "meetings.delete", params: { meetingId: "meeting-1" } }
    ])
    expect(showing.stdout()).toBe("meeting-1: 2026-11-18 15:00, live, 0 lines, no title\n")
    expect(deleting.stdout()).toBe("{}\n")
  })

  test("prints nothing a meeting said, and nothing of its title, to the log of the core it asks", async () => {
    const { home, platform, first } = await coreWithMeetings()

    await runCommand(["meetings", ...homeFlag(home)], ownHost())
    await runCommand(["meetings", "show", first, ...homeFlag(home)], ownHost())
    await runCommand(["meetings", "delete", first, ...homeFlag(home)], ownHost())

    platform.logger.assertNoContent([QUESTION, OPENING, "Census review", "heron", "okapi"])
  })
})

describe("kuroko restore", () => {
  const NOON = Date.UTC(2026, 11, 8, 12)
  const BACKED_UP = "notes as the backup holds them"
  const SINCE = "notes the store took after the backup"
  const ERASED_AT = "2026-12-08T09:00:00.000Z"
  const RESTORED =
    "the database is as it was when that backup was taken; each source is swept again for what it deleted since, once Kuroko runs"

  /** Leaves in a data folder a store whose notes say `notes`, closed as a core that stopped leaves it. */
  function storeSaying(paths: HomePaths, notes: string, arrange: (db: Db) => void = () => {}): void {
    const db = openStore({ paths, clock: new FakeClock(NOON), logger: new MemoryLogger(), vecExtensionPath: null })
    writeSetting(db, "answer.notes", notes)
    arrange(db)
    db.close()
  }

  /** A backup taken at `ms` into `dir`, a folder of the test's own unless one is named, of a store whose notes say `notes`. */
  function backupSaying(notes: string, dir = tempDir(), ms = NOON): string {
    const db = openStore({ paths: ownTempHome().paths, clock: new FakeClock(ms), logger: new MemoryLogger(), vecExtensionPath: null })
    try {
      writeSetting(db, "answer.notes", notes)
      return backupDatabase(db, { dir, clock: new FakeClock(ms), logger: new MemoryLogger() })
    } finally {
      db.close()
    }
  }

  /** The notes of a data folder's store, as `settings` prints them through a core of its own. */
  async function notesIn(home: string): Promise<string> {
    const host = ownHost()
    await runCommand(["settings", "--json", ...homeFlag(home)], host)
    return METHODS["settings.get"].result.parse(JSON.parse(host.stdout())).settings["answer.notes"]
  }

  test("puts in place the backup it is given, through a core that it stops at once, and says which backup that was", async () => {
    const { home, paths } = ownTempHome()
    storeSaying(paths, SINCE)
    const backup = backupSaying(BACKED_UP)
    const host = ownHost()
    const platform = createTestPlatform()

    expect(await runCommand(["restore", "--from", backup, ...homeFlag(home)], host, platform)).toBe(0)

    expect(host.stdout()).toBe(`restored ${path.basename(backup)}: ${RESTORED}\n`)
    expect(host.stderr()).toBe("")
    expect(fs.existsSync(paths.socket)).toBe(false)
    expect(platform.logger.records.map((record) => record.event)).toContain("stopped")
    expect(platform.logger.records).toContainEqual({
      level: "info",
      scope: "core",
      event: "restored",
      fields: { schemaVersion: MIGRATIONS.length, forced: false }
    })
    expect(await notesIn(home)).toBe(BACKED_UP)
  })

  test("puts in place the newest backup of the data folder when it is given none", async () => {
    const { home, paths } = ownTempHome()
    storeSaying(paths, SINCE)
    backupSaying("notes of the older backup", paths.backupsDir, NOON)
    const newest = backupSaying(BACKED_UP, paths.backupsDir, NOON + 3_600_000)
    const host = ownHost()

    expect(await runCommand(["restore", ...homeFlag(home)], host)).toBe(0)

    expect(host.stdout()).toBe(`restored ${path.basename(newest)}: ${RESTORED}\n`)
    expect(await notesIn(home)).toBe(BACKED_UP)
  })

  test("prints one line to stderr and exits with 1 when it is given no backup and the data folder holds none", async () => {
    const { home, paths } = ownTempHome()
    storeSaying(paths, SINCE)
    const host = ownHost()

    expect(await runCommand(["restore", ...homeFlag(home)], host)).toBe(1)

    expect(host.stderr()).toBe("kuroko: KurokoError: no backup is in this data folder's backups: name one with --from <file>\n")
    expect(host.stdout()).toBe("")
    expect(await notesIn(home)).toBe(SINCE)
  })

  test("prints one line to stderr and exits with 1 while a core serves the data folder, which goes on serving its database", async () => {
    const { home, client, core } = await ownTestCore()
    await client.call("settings.set", { changes: { "answer.notes": SINCE } })
    const host = ownHost()

    expect(await runCommand(["restore", "--from", backupSaying(BACKED_UP), ...homeFlag(home)], host)).toBe(1)

    expect(host.stderr()).toBe("kuroko: KurokoError: a core serves this data folder: quit Kuroko, or stop `kuroko serve`, then restore\n")
    expect(host.stdout()).toBe("")
    expect((await client.call("settings.get", {})).settings["answer.notes"]).toBe(SINCE)
    expect(fs.readdirSync(core.paths.dbDir).sort()).toEqual([
      "code.db",
      "code.db-shm",
      "code.db-wal",
      "kuroko.db",
      "kuroko.db-shm",
      "kuroko.db-wal"
    ])
  })

  test("prints the refusal of a backup older than the newest erasure and exits with 1, and puts it in place with --force", async () => {
    const { home, paths } = ownTempHome()
    storeSaying(paths, SINCE, (db) => markErased(db, ERASED_AT))
    const backup = backupSaying(BACKED_UP)
    const [refused, forced] = [ownHost(), ownHost()]

    expect(await runCommand(["restore", "--from", backup, ...homeFlag(home)], refused)).toBe(1)
    const notesLeft = await notesIn(home)
    expect(await runCommand(["restore", "--from", backup, "--force", ...homeFlag(home)], forced)).toBe(0)

    expect(refused.stderr()).toBe(
      `kuroko: RestoreRefusedError: this backup was taken before something was erased on ${ERASED_AT}; restoring it would bring that back until its source deletes it again, and a deleted meeting would stay. Add --force to restore it anyway.\n`
    )
    expect(refused.stdout()).toBe("")
    expect(notesLeft).toBe(SINCE)
    expect(forced.stdout()).toBe(`restored ${path.basename(backup)}: ${RESTORED}\n`)
    expect(await notesIn(home)).toBe(BACKED_UP)
  })
})

describe("a command that meets a core in the middle of starting or stopping", () => {
  /** A stand-in for a core that hangs up on a call a number of times, as a core that stops then does, and answers after that. */
  async function hangingUp(method: string, times: number) {
    const greeting = { protocolVersion: PROTOCOL_VERSION, coreVersion: "9.8.7", capabilities: [], pid: 4242 }
    const results: Record<string, unknown> = { hello: greeting, health: HEALTHY, "sources.list": { accounts: [] } }
    const asked: string[] = []
    const standIn = await standInCore((request, connection) => {
      asked.push(request.method)
      if (request.method === method && asked.filter((name) => name === method).length <= times) connection.close()
      else connection.send(JSON.stringify(buildSuccessResponse(request.id, results[request.method])))
    })
    return { home: path.dirname(path.dirname(standIn.socketPath)), asked }
  }

  test("commands started together on a folder no core serves all print their answer", async () => {
    const { home } = ownTempHome()
    const clock = new FakeClock()
    const hosts = Array.from({ length: 6 }, () => ownHost())

    const exits = await settled(
      clock,
      Promise.all(hosts.map((host) => runCommand(["status", ...homeFlag(home), "--json"], host, createTestPlatform({ clock }))))
    )

    expect(hosts.map((host) => host.stderr())).toEqual(["", "", "", "", "", ""])
    expect(exits).toEqual([0, 0, 0, 0, 0, 0])
    for (const host of hosts) expect(STATUS_SCHEMA.parse(JSON.parse(host.stdout()))).toMatchObject({ health: { status: "ok" } })
  })

  test("a command that finds the folder owned by a core that serves nothing yet waits, and asks that core once it serves", async () => {
    const { home, paths } = ownTempHome()
    const clock = new FakeClock()
    const lock = lockHome(paths)
    const host = ownHost()

    const exit = runCommand(["status", ...homeFlag(home), "--json"], host, createTestPlatform({ clock }))
    for (let wait = 0; wait < 3; wait++) {
      for (let turn = 0; turn < 20; turn++) await eventLoopTurn()
      clock.advance(100)
    }
    const waiting = `${host.stdout()}${host.stderr()}`
    // The core that held the folder lets go of it without ever serving: the command then starts one of its own.
    lock.release()

    expect(waiting).toBe("")
    expect(await settled(clock, exit)).toBe(0)
    expect(JSON.parse(host.stdout())).toEqual({ health: HEALTHY, sources: [] })
  })

  test.each(["hello", "health", "sources.list"])(
    "a command whose connection is cut off before %s is answered asks its whole question again",
    async (method) => {
      const standIn = await hangingUp(method, 1)
      const clock = new FakeClock()
      const host = ownHost()

      expect(await settled(clock, runCommand(["status", ...homeFlag(standIn.home), "--json"], host, createTestPlatform({ clock })))).toBe(0)

      expect(JSON.parse(host.stdout())).toEqual({ health: HEALTHY, sources: [] })
      expect(standIn.asked.filter((name) => name === "hello")).toHaveLength(2)
      expect(standIn.asked.slice(-3)).toEqual(["hello", "health", "sources.list"])
    }
  )

  test("gives up after fifty tries, five seconds on the clock, with the failure it met last", async () => {
    const standIn = await hangingUp("hello", Number.POSITIVE_INFINITY)
    const clock = new FakeClock()
    const host = ownHost()

    expect(await settled(clock, runCommand(["status", ...homeFlag(standIn.home)], host, createTestPlatform({ clock })))).toBe(1)

    expect(host.stderr()).toBe("kuroko: RpcError: connection closed before hello call 1 got a response\n")
    expect(standIn.asked).toHaveLength(50)
    expect(clock.monotonic()).toBeGreaterThanOrEqual(49 * 100)
  })

  test("a command whose connection is cut off before the answer it asked for has ended asks its whole question again", async () => {
    const standIn = await coreAsked((core, question) => {
      const answerId = `answer-${question}`
      core.answer(answerId)
      // The core that took the question first dies with the answer under way, and never tells of its end.
      if (question === 1) return core.hangUp()
      core.tell("answer.citations", { answerId, citations: [SOURCE_TOLD] })
      core.tell("answer.line", { answerId, line: LINE_TOLD })
      core.tell("answer.check", { answerId, ...CHECK_TOLD })
      core.tell("answer.done", { ...END_TOLD, answerId })
    })
    const clock = new FakeClock()
    const host = ownHost()

    const exit = await settled(
      clock,
      runCommand(["ask", "Is the plan ready?", ...homeFlag(standIn.home)], host, createTestPlatform({ clock }))
    )

    expect(exit).toBe(0)
    expect(host.stdout().split("\n")).toEqual(ANSWER_PRINTED)
    expect(host.stderr()).toBe("")
    expect(standIn.questions()).toBe(2)
  })

  test("gives up after fifty tries when every core hangs up before the answer has ended, and says in one line what cut it off", async () => {
    const standIn = await coreAsked((core, question) => {
      core.answer(`answer-${question}`)
      core.hangUp()
    })
    const clock = new FakeClock()
    const host = ownHost()

    const exit = await settled(
      clock,
      runCommand(["ask", "Is the plan ready?", ...homeFlag(standIn.home)], host, createTestPlatform({ clock }))
    )

    expect(exit).toBe(1)
    expect(host.stdout()).toBe("")
    expect(host.stderr()).toBe("kuroko: RpcError: the connection to the core closed before the answer had ended\n")
    expect(standIn.questions()).toBe(50)
  })

  test("takes a connection that is reset as it is made for a core that is stopping, and tries again as often", async () => {
    const { home, paths } = ownTempHome()
    const door = await cutOffAtTheDoor(paths.socket)
    const clock = new FakeClock()
    const host = ownHost()

    expect(await settled(clock, runCommand(["status", ...homeFlag(home)], host, createTestPlatform({ clock })))).toBe(1)

    // Which of the two the system reports depends on how far the connection had got when it was cut.
    expect(host.stderr()).toMatch(/^kuroko: Error \((ECONNRESET|EPIPE)\)\n$/)
    expect(door.connections()).toBe(50)
  })

  test("does not try again after a refusal that waiting cannot change", async () => {
    const refusal = new RpcError("version_mismatch", `the client speaks protocol version ${PROTOCOL_VERSION}, the core 99`)
    const standIn = await standInCore((request, connection) => connection.send(JSON.stringify(buildErrorResponse(request.id, refusal))))

    expect(await runCommand(["status", ...homeFlag(path.dirname(path.dirname(standIn.socketPath)))], ownHost())).toBe(1)

    expect(standIn.requests).toHaveLength(1)
  })
})

// Only `serve` is ended by a signal as a matter of course. Any other command is, too, when the user gives up waiting for it.
describe("a command that is told to end by a signal", () => {
  /** A stand-in for a core that answers hello and nothing after it, as a core does that is busy with a long call. */
  async function silentCore() {
    const greeting = { protocolVersion: PROTOCOL_VERSION, coreVersion: "9.8.7", capabilities: [], pid: 4242 }
    const standIn = await standInCore((request, connection) => {
      if (request.method === "hello") connection.send(JSON.stringify(buildSuccessResponse(request.id, greeting)))
    })
    return { ...standIn, home: path.dirname(path.dirname(standIn.socketPath)) }
  }

  test.each([
    ["SIGINT", 130],
    ["SIGTERM", 143]
  ] as const)("ends on %s with %i while its call still waits, closes its connection, and asks nothing again", async (signal, exit) => {
    const standIn = await silentCore()
    const host = ownHost()

    const ending = runCommand(["status", ...homeFlag(standIn.home)], host)
    while (standIn.requests.length < 2) await eventLoopTurn()
    host.signal(signal)

    expect(await ending).toBe(exit)
    await standIn.connectionClosed
    expect(standIn.requests.map((request) => request.method)).toEqual(["hello", "health"])
    expect(`${host.stdout()}${host.stderr()}`).toBe("")
  })

  test("gives up waiting for a core that is still starting on the folder, without starting one of its own", async () => {
    const { home, paths } = ownTempHome()
    const clock = new FakeClock()
    const lock = lockHome(paths)
    onTestFinished(() => lock.release())
    const host = ownHost()

    const ending = runCommand(["status", ...homeFlag(home)], host, createTestPlatform({ clock }))
    for (let wait = 0; wait < 3; wait++) {
      for (let turn = 0; turn < 20; turn++) await eventLoopTurn()
      clock.advance(100)
    }
    host.signal("SIGINT")

    expect(await ending).toBe(130)
    expect(`${host.stdout()}${host.stderr()}`).toBe("")
    expect(fs.existsSync(paths.socket)).toBe(false)
  })

  test("that has its answer already prints it and exits with 0: the signal came too late to end anything", async () => {
    const { home } = await ownTestCore()
    const host = ownHost()

    const status = await runCommand(["secrets", ...homeFlag(home)], host)
    host.signal("SIGINT")

    expect(status).toBe(0)
    expect(host.stdout()).toBe(NO_KEY_SET)
  })
})

describe("what the commands print of text that came from elsewhere", () => {
  // A terminal acts on these: an escape sequence that renames the window, a bell, a delete, a control of the upper range.
  const ESCAPE = "\u001b]0;taken over\u0007"
  const FORGED = "plan\nstatus: FAKE LINE"
  const UPPER = "\u007f\u009b31m"
  const SHOWN = "\\u001b]0;taken over\\u0007"
  const controls = (text: string): string[] => text.match(/\p{Cc}/gu) ?? []

  test("search prints a hit's title, source and snippet with every control character written out as its code", async () => {
    const hit = { ...HIT, title: `Quarterly ${ESCAPE} ${FORGED}`, source: `gdrive${UPPER}`, snippet: `The plan ${ESCAPE} is ready.` }
    const standIn = await answeringCore({ "search.query": { hits: [hit], legs: KEYWORD_LEGS } })
    const host = ownHost()

    expect(await runCommand(["search", "plan", ...homeFlag(standIn.home)], host)).toBe(0)

    expect(host.stdout().split("\n")).toEqual([
      `1. Quarterly ${SHOWN} plan\\u000astatus: FAKE LINE (gdrive\\u007f\\u009b31m, 2026-11-01) [keyword]`,
      `   The plan ${SHOWN} is ready.`,
      KEYWORD_ONLY.trimEnd(),
      ""
    ])
    expect(controls(host.stdout())).toEqual(["\n", "\n", "\n"])
  })

  test("sources and status print an account's id, source, label, streams and errors the same way", async () => {
    const swept = {
      sweepHeld: { at: "2026-03-03T09:00:00.000Z", missing: 21, of: 25 },
      sweepFailed: { at: "2026-03-02T09:00:00.000Z", error: `stream_gone${UPPER}` }
    }
    const account = {
      ...ACCOUNT,
      accountId: `fixture-${ESCAPE}`,
      source: `fix${UPPER}ture`,
      label: `the "${FORGED}" ${UPPER}`,
      streams: [{ stream: `st${ESCAPE}`, lastOkAt: null, lastError: `E${UPPER}`, ...NOT_RUN, ...swept }]
    }
    const standIn = await answeringCore({ health: { ...HEALTHY, coreVersion: `1.0${ESCAPE}` }, "sources.list": { accounts: [account] } })
    const [sources, status] = [ownHost(), ownHost()]

    expect(await runCommand(["sources", ...homeFlag(standIn.home)], sources)).toBe(0)
    expect(await runCommand(["status", ...homeFlag(standIn.home)], status)).toBe(0)

    const label = '"the \\"plan\\nstatus: FAKE LINE\\" \\u007f\\u009b31m"'
    expect(sources.stdout().split("\n")).toEqual([
      `fixture-${SHOWN}: fix\\u007f\\u009b31mture ${label}, connected, 1 event, 1 chunk, 0 failures`,
      `  st${SHOWN}: never read through, last run failed with E\\u007f\\u009b31m, last sweep failed with stream_gone\\u007f\\u009b31m at 2026-03-02T09:00:00.000Z, a sweep is held: 21 of 25 items were not listed`,
      ""
    ])
    expect(controls(sources.stdout())).toEqual(["\n", "\n"])
    expect(status.stdout()).toContain(`core version: 1.0${SHOWN}\n`)
    expect(controls(status.stdout()).filter((control) => control !== "\n")).toEqual([])
  })

  test("seed prints the account's id the same way", async () => {
    const standIn = await answeringCore({ "dev.seed": { ...SEEDED_ONE, accountId: `fixture-${ESCAPE}${UPPER}` } })
    const host = ownHost()

    expect(await runCommand(["seed", SMALL_WORKSPACE, ...homeFlag(standIn.home)], host)).toBe(0)

    expect(host.stdout()).toBe(`seeded fixture-${SHOWN}\\u007f\\u009b31m: 1 stream, 1 event, 1 chunk\n`)
  })

  test("rebuild prints an account's id the same way", async () => {
    const accounts = [{ accountId: `fixture-${ESCAPE}${UPPER}`, units: 1, chunks: 1, failed: 0 }]
    const standIn = await answeringCore({ "index.rebuild": { accounts } })
    const host = ownHost()

    expect(await runCommand(["rebuild", "index", ...homeFlag(standIn.home)], host)).toBe(0)

    expect(host.stdout()).toBe(`rebuilt the index of fixture-${SHOWN}\\u007f\\u009b31m: 1 unit, 1 chunk\n`)
  })

  test("facts prints a thing's label and source, a property's name and a value's text and category the same way, and the key it found nothing under", async () => {
    const stretch = {
      status: "asserted",
      valueKind: "category",
      valueKey: "s-review",
      validFrom: "2026-11-03T10:00:00.000Z",
      validTo: null
    }
    const fact = { ...stretch, text: `In ${ESCAPE} Review`, category: `started${UPPER}`, basis: "recorded" }
    const held = {
      subject: { id: "made-up-entity", type: "issue", label: `ENG-${ESCAPE}`, source: `lin${UPPER}ear` },
      facts: [{ predicate: `sta${ESCAPE}tus`, single: true, current: [fact], replaced: null, history: [fact] }]
    }
    const standIn = await answeringCore({ "facts.get": held })
    const nothing = await answeringCore({ "facts.get": { subject: null, facts: [] } })
    const [found, unknown] = [ownHost(), ownHost()]

    expect(await runCommand(["facts", "ENG-101", ...homeFlag(standIn.home)], found)).toBe(0)
    expect(await runCommand(["facts", `ENG-${ESCAPE} ${FORGED} ${UPPER}`, ...homeFlag(nothing.home)], unknown)).toBe(0)

    expect(found.stdout().split("\n")).toEqual([
      `ENG-${SHOWN}: issue, lin\\u007f\\u009b31mear`,
      `sta${SHOWN}tus:`,
      `  In ${SHOWN} Review (started\\u007f\\u009b31m): since 2026-11-03`,
      ""
    ])
    expect(unknown.stdout()).toBe(
      `not recorded: "ENG-${SHOWN} plan\\nstatus: FAKE LINE \\u007f\\u009b31m" names no one issue or pull request\n`
    )
    expect(controls(found.stdout() + unknown.stdout())).toEqual(["\n", "\n", "\n", "\n"])
  })

  test("usage prints a role and a speech-to-text provider the same way", async () => {
    const used = { day: "2026-12-04", role: `answer${ESCAPE}`, calls: 1, inputTokens: 0, cachedTokens: 0, outputTokens: 0, costUsd: null }
    const streamed = {
      day: "2026-12-05",
      provider: `deep${ESCAPE}gram${UPPER}`,
      streams: 1,
      openMs: 60_000,
      audioMs: 45_000,
      costUsd: null
    }
    const standIn = await answeringCore({ "usage.summary": { usage: [used], speech: [streamed] } })
    const host = ownHost()

    expect(await runCommand(["usage", ...homeFlag(standIn.home)], host)).toBe(0)

    expect(host.stdout().split("\n")).toEqual([
      `2026-12-04  answer${SHOWN}: 1 call, 0 tokens in, 0 of them cached, 0 out, cost unknown`,
      `2026-12-05  speech-to-text (deep${SHOWN}gram\\u007f\\u009b31m): 1 stream, 0:45 of audio sent, 1:00 open, cost unknown`,
      ""
    ])
    expect(controls(host.stdout())).toEqual(["\n", "\n"])
  })

  test("doctor prints the text of a check's field the same way", async () => {
    const fields = { model: `text-${ESCAPE}${FORGED}${UPPER}`, embedded: 1, waiting: 0 }
    const standIn = await answeringCore({ "doctor.run": { checks: [{ id: "vectors", status: "ok", code: "vectors_ok", fields }] } })
    const host = ownHost()

    expect(await runCommand(["doctor", ...homeFlag(standIn.home)], host)).toBe(0)

    expect(host.stdout()).toBe(
      `ok  vectors  vectors_ok  model=text-${SHOWN}plan\\u000astatus: FAKE LINE\\u007f\\u009b31m embedded=1 waiting=0\n`
    )
    expect(controls(host.stdout())).toEqual(["\n"])
  })

  test("diagnostics writes out what JSON leaves as it is the same way, so its only control characters are the line breaks of its layout", async () => {
    const health = { ...HEALTHY, coreVersion: `1.0${UPPER}` }
    const called = {
      day: "2026-12-04",
      role: "answer.fast",
      provider: `open${ESCAPE}ai`,
      model: `made-up-${FORGED}${UPPER}`,
      outcome: "ok",
      errorCode: null,
      calls: 1,
      firstTokenMs: null,
      totalMs: { p50: 900, p95: 900 }
    }
    const report = { ...REPORT, modelCalls: [called] }
    const standIn = await answeringCore({ health, "diagnostics.report": report })
    const host = ownHost()

    expect(await runCommand(["diagnostics", ...homeFlag(standIn.home)], host)).toBe(0)

    expect(host.stdout()).toContain('"model": "made-up-plan\\nstatus: FAKE LINE\\u007f\\u009b31m"')
    expect(controls(host.stdout().replaceAll("\n", ""))).toEqual([])
    expect(JSON.parse(host.stdout())).toEqual({ health, report })
  })

  test("settings prints a setting's value with every control character written out as its code, whatever JSON leaves as it is", async () => {
    const settings = { ...SETTINGS_AS_NEW, "answer.notes": `Notes ${ESCAPE} ${FORGED} ${UPPER}` }
    const standIn = await answeringCore({ "settings.get": { settings } })
    const host = ownHost()

    expect(await runCommand(["settings", ...homeFlag(standIn.home)], host)).toBe(0)

    expect(host.stdout()).toBe(`answer.notes: "Notes ${SHOWN} plan\\nstatus: FAKE LINE \\u007f\\u009b31m"\n${OTHER_SETTINGS_PRINTED}`)
    // The line end of each setting, and no other control character.
    expect(controls(host.stdout())).toEqual(SETTING_KEYS.map(() => "\n"))
  })

  test("meetings prints a meeting's id, its title and what was said in it the same way", async () => {
    const meeting = {
      meetingId: `meeting-${ESCAPE}`,
      title: `Review ${ESCAPE} ${FORGED}`,
      startedAt: "2026-11-18T15:00:00.000Z",
      endedAt: null,
      status: "interrupted",
      keep: true,
      lines: 1
    }
    const lines = [{ seq: 1, channel: "system", startMs: 5_000, endMs: 9_000, text: `The plan ${ESCAPE} ${FORGED} ${UPPER}`, echo: false }]
    const standIn = await answeringCore({
      "meetings.list": { meetings: [meeting] },
      "meetings.get": { meeting, lines },
      "meetings.delete": {}
    })
    const [listing, showing, deleting] = [ownHost(), ownHost(), ownHost()]

    expect(await runCommand(["meetings", ...homeFlag(standIn.home)], listing)).toBe(0)
    expect(await runCommand(["meetings", "show", "meeting-1", ...homeFlag(standIn.home)], showing)).toBe(0)
    expect(await runCommand(["meetings", "delete", `meeting-${ESCAPE}`, ...homeFlag(standIn.home)], deleting)).toBe(0)

    const listed = `meeting-${SHOWN}: 2026-11-18 15:00, interrupted, 1 line, "Review ${SHOWN} plan\\nstatus: FAKE LINE"`
    expect(listing.stdout()).toBe(`${listed}\n`)
    expect(showing.stdout()).toBe(`${listed}\n   0:05  them: The plan ${SHOWN} plan\\u000astatus: FAKE LINE \\u007f\\u009b31m\n`)
    expect(deleting.stdout()).toBe(`erased meeting meeting-${SHOWN}\n`)
    expect(controls(`${listing.stdout()}${showing.stdout()}${deleting.stdout()}`)).toEqual(["\n", "\n", "\n", "\n"])
  })

  test("a failure is printed the same way, since its message can name a folder as it was typed", async () => {
    const refusal = new RpcError("conflict", `account fixture-${ESCAPE}${UPPER} already holds another folder of that name`)
    const standIn = await standInCore((request, connection) => {
      const greeting = { protocolVersion: PROTOCOL_VERSION, coreVersion: "9.8.7", capabilities: [], pid: 4242 }
      const answer = request.method === "hello" ? buildSuccessResponse(request.id, greeting) : buildErrorResponse(request.id, refusal)
      connection.send(JSON.stringify(answer))
    })
    const host = ownHost()

    expect(await runCommand(["seed", SMALL_WORKSPACE, ...homeFlag(path.dirname(path.dirname(standIn.socketPath)))], host)).toBe(1)

    expect(host.stderr()).toBe(`kuroko: RpcError: account fixture-${SHOWN}\\u007f\\u009b31m already holds another folder of that name\n`)
  })

  test("--json prints no control character either, and still says exactly what the core answered", async () => {
    const hit = {
      ...HIT,
      title: `Quarterly ${ESCAPE} ${FORGED} ${UPPER}`,
      snippet: `A tab\tand a quote " and a backslash \\ stay what they are.`
    }
    const found = { hits: [hit], legs: KEYWORD_LEGS }
    const standIn = await answeringCore({ "search.query": found })
    const host = ownHost()

    expect(await runCommand(["search", "plan", "--json", ...homeFlag(standIn.home)], host)).toBe(0)

    expect(controls(host.stdout())).toEqual(["\n"])
    expect(JSON.parse(host.stdout())).toEqual(found)
  })
})

describe("kuroko status on a core that holds a source", () => {
  test("prints the sources under the health, as kuroko sources prints them", async () => {
    const { home } = await loadedCore()
    const host = ownHost()

    expect(await runCommand(["status", ...homeFlag(home)], host)).toBe(0)

    // The job that waits is the emptying of the log file, of what the workspace's one deletion erased, after which a fresh backup is owed.
    expect(host.stdout().split("\n").slice(9)).toEqual([
      "background jobs: 1 waiting, 0 running, 0 failed",
      "speech-to-text: not set up",
      "session: idle",
      "backups: newest none, a fresh one owed after an erasure, second folder none",
      "sources:",
      ...[SMALL_ACCOUNT, ...SMALL_STREAMS].map((line) => `  ${line}`),
      ""
    ])
  })
})

describe("the command run as a process of its own", () => {
  // Starting a process takes a moment, and on a busy machine longer than a test usually gets.
  test(
    "starts a real core on the folder it is given, prints that core's health and leaves the folder as a core leaves it",
    { timeout: 60_000 },
    async () => {
      const { home, paths } = ownTempHome()

      const ended = await runProcess("src/bin/kuroko.ts", ["status", ...homeFlag(home), "--json"])

      expect({ status: ended.status, stderr: ended.stderr }).toEqual({ status: 0, stderr: "" })
      expect(STATUS_SCHEMA.parse(JSON.parse(ended.stdout))).toMatchObject({
        health: {
          status: "ok",
          coreVersion: packageJson.version,
          schemaVersion: MIGRATIONS.length,
          vectorSearch: true,
          jobs: { pending: 0, running: 0, failed: 0 }
        },
        sources: []
      })
      expect(fs.existsSync(paths.socket)).toBe(false)
      expect(
        logRecords(paths.coreLog).map((record) =>
          typeof record === "object" && record !== null && "event" in record ? record.event : null
        )
      ).toEqual(EVENTS_OF_ONE_STATUS)
    }
  )
})

describe("a command line that is not understood", () => {
  test.each([
    [[], "no command given"],
    [["wombat-value"], "unknown command"],
    [["status", "--wombat-value"], "unknown option"],
    [["status", "--home"], "an option is missing its value, or was given one it does not take"],
    [["status", "wombat-value"], "unexpected argument"],
    [["serve", "--json"], "unknown option"],
    [["doctor", "--dev"], "unknown option"],
    [["seed"], "seed needs a folder"],
    [["search", "wombat-value", "--limit", "0"], "--limit needs a whole number from 1 to 50"],
    [["sources", "wombat-value"], SOURCES_WHAT],
    [["facts"], FACTS_WHAT],
    [["rebuild"], REBUILD_WHAT],
    [["rebuild", "wombat-value"], REBUILD_WHAT],
    [["settings", "wombat-value"], "unexpected argument"],
    [["settings", "set", "answer.notes"], SET_WHAT],
    [["settings", "set", "wombat-key", "numbat-value"], `settings set needs the key of a setting: ${SETTING_KEYS.join(", ")}`],
    [["secrets", "set", "openai.apiKey", "wombat-value"], "unexpected argument"],
    [["replay"], "replay needs a file"],
    [["meetings", "show"], "meetings show needs the id of a meeting"],
    [["meetings", "wombat-value"], "unexpected argument"],
    [["restore", "wombat-value"], "unexpected argument"],
    [["restore", "--from="], "--from needs the file of a backup"],
    [["--help"], "unknown command"]
  ])("%j prints what is wrong and the usage to stderr, and exits with 2", async (argv, reason) => {
    const host = ownHost()

    expect(await runCommand(argv, host)).toBe(2)

    expect(host.stderr()).toBe(`kuroko: ${reason}\n${USAGE}`)
    expect(host.stdout()).toBe("")
  })

  test("starts nothing and creates nothing", async () => {
    const { home } = ownTempHome()
    const untouched = path.join(home, "untouched")

    expect(await runCommand(["status", ...homeFlag(untouched), "--wombat-value"], ownHost())).toBe(2)

    expect(fs.existsSync(untouched)).toBe(false)
  })
})
