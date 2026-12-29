import fs from "node:fs"
import path from "node:path"
import {
  buildErrorResponse,
  buildNotification,
  buildSuccessResponse,
  type Client,
  type MethodResult,
  METHODS,
  PROTOCOL_VERSION,
  RpcError,
  SOURCE_NAMES
} from "@kuroko/protocol"
import { describe, expect, test } from "vitest"
import { UsageError } from "../../src/cli/flags"
import { parseCommand } from "../../src/cli/main"
import { describeCheck, describeConnected } from "../../src/cli/print"
import type { CheckResult } from "../../src/connectors/contract"
import { UnavailableError } from "../../src/connectors/errors"
import { CONNECTORS } from "../../src/connectors/registry"
import { createTestPlatform, FakeClock, ScriptedSource } from "../../src/testing/index"
import { standInCore } from "../client/support"
import { ownTempHome } from "../platform/support"
import { checkEnded, eventLoopTurn, ownTestCore, SMALL_WORKSPACE } from "../server/support"
import { answeringCore, homeFlag, ownHost, runCommand, settled, SOURCES_WHAT } from "./support"

type Listed = MethodResult<"sources.list">["accounts"][number]

const NOW = "2026-12-01T09:00:00.000Z"
const TOKEN = "tok-a"
// The variable `sources connect` reads the one secret of the fixture source from.
const VARIABLE = "KUROKO_SOURCE_FIXTURE_TOKEN"
const HELD = "the core holds its credential until it stops: check it with `kuroko sources check`\n"
const NOT_SET = `no credential was handed over: ${VARIABLE} is not set\n`
// What is said of an account whose source keeps no secret, as a folder's.
const NEEDS_NONE = "it needs no credential: check it with `kuroko sources check`\n"
const NO_LASTING_CORE =
  "kuroko: KurokoError: no core serves this data folder, and one started for this command forgets the credential as it stops: " +
  "run `kuroko serve --dev` first\n"
const NO_CORE_TO_ERASE =
  "kuroko: KurokoError: no core serves this data folder, and an account is erased in the background, by a core that goes on running: " +
  "run `kuroko serve` first\n"
const NOT_THE_CORES = "kuroko: RpcError: no account of that id is the core's to change\n"
const CONNECT_WHAT = `sources connect needs a source: ${SOURCE_NAMES.join(", ")}`
const OPTIONS_WHAT = "--options needs a JSON object"
const CONTAINER_WHAT = "--container needs the id of something the last check offered"
const SINCE_WHAT = "--since needs a date, as 2026-01-31, or a time, as 2026-01-31T09:00:00.000Z"
// The id of an account a core connects: 26 characters of Crockford's base 32.
const ACCOUNT_ID = /^[0-9A-HJKMNP-TV-Z]{26}$/
// What a terminal acts on instead of showing, and how it is printed: an escape sequence that renames the window, with its bell.
const ESCAPE = "\u001b]0;taken over\u0007"
const SHOWN = "\\u001b]0;taken over\\u0007"
// What a stand-in for a core says of itself, and how it lists an account before any check of it and after one passed.
const GREETING = { protocolVersion: PROTOCOL_VERSION, coreVersion: "9.8.7", capabilities: [], pid: 4242 }
const MAYA = { ref: "linear:user:u-maya", name: "Maya Okafor" }
const PLATFORM = { id: "team-platform", name: "Platform", visibility: "private" } as const
const LISTED: Listed = {
  accountId: "A1",
  source: "fixture",
  label: "Work",
  status: "connected",
  managed: true,
  configured: false,
  containers: [],
  since: null,
  identity: null,
  checking: false,
  check: null,
  secrets: [{ slot: "token", held: true }],
  candidate: null,
  code: [],
  reading: null,
  preparing: null,
  streams: [],
  events: 0,
  chunks: 0,
  failures: 0
}
const CHECKED: Listed = {
  ...LISTED,
  identity: MAYA,
  check: { at: NOW, error: null, answer: { problem: null, missing: [], containers: [PLATFORM], expiresAt: null } }
}
const CHECKED_PRINTED = [
  `A1: checked at ${NOW}`,
  "  acts as: Maya Okafor (linear:user:u-maya)",
  '  can read: team-platform "Platform", private',
  ""
].join("\n")
// What a source answers a check with when it refuses the credential.
const REFUSAL: CheckResult = { problem: "auth_failed", identity: null, missing: [], containers: [], expiresAt: null }

/** Runs a command to its end in a process of its own, and answers its exit status with what it wrote. */
async function ran(argv: string[], env?: Record<string, string>) {
  const host = ownHost(env)
  const exit = await runCommand(argv, host)
  return { exit, stdout: host.stdout(), stderr: host.stderr() }
}

/**
 * Runs commands as `ran` does, each on a clock that reads a second later than the last one's: for commands that each start a core
 * on one folder. A core draws its ids from the test's seed, and at the same moment it would draw the ones the core before it drew.
 */
function ranInTurn(): typeof ran {
  let turn = 0
  return async (argv, env) => {
    const host = ownHost(env)
    const clock = new FakeClock()
    clock.advance(1_000 * turn++)
    const exit = await runCommand(argv, host, createTestPlatform({ clock }))
    return { exit, stdout: host.stdout(), stderr: host.stderr() }
  }
}

/** A running core with a scripted source in the fixture's place, which offers `issues` and `comments` to an account it checks. */
async function scriptedCore() {
  const tracker = new ScriptedSource({ source: "linear" })
  tracker.stream("issues")
  tracker.stream("comments")
  const testCore = await ownTestCore({
    devMethods: true,
    clock: new FakeClock(Date.parse(NOW)),
    connectors: { ...CONNECTORS, fixture: tracker.entry }
  })
  return { ...testCore, tracker, at: homeFlag(testCore.home) }
}

/** The same with an account whose token the core holds, and which no check has asked the source about. */
async function heldAccount() {
  const serving = await scriptedCore()
  const { accountId } = await serving.client.call("sources.connect", { source: "fixture" })
  await serving.client.call("sources.setSecret", { accountId, slot: "token", value: TOKEN })
  return { ...serving, accountId }
}

/** The same once a check has passed, so that what the account reads can be chosen. Its client hears of changed accounts. */
async function checkedAccount() {
  const held = await heldAccount()
  const { client, accountId } = held
  await client.subscribe(["sources.changed"])
  const ended = checkEnded(client, accountId)
  await client.call("sources.check", { accountId })
  await ended
  return held
}

/** The accounts as a core lists them now. */
async function accounts(client: Client): Promise<Listed[]> {
  return (await client.call("sources.list", {})).accounts
}

/** What a stand-in for a core can do with a call it is made. */
interface CalledCore {
  answer(result: unknown): void
  refuse(refusal: RpcError): void
  /** Sends the event that says these accounts changed, as a core sends it to a connection that asked to hear it. */
  tell(...accountIds: string[]): void
  /** Closes the connection, as a core that stops does. */
  hangUp(): void
}

/**
 * A stand-in for a running core that answers hello, takes the subscription, and leaves every other call to `respond`, by
 * its method. `asked` names the calls it was made, hello among them, oldest first; `at` is the flag of its data folder.
 */
async function accountCore(respond: (method: string, core: CalledCore) => void) {
  const standIn = await standInCore((request, connection) => {
    const send = (message: object): void => connection.send(JSON.stringify(message))
    const answer = (result: unknown): void => send(buildSuccessResponse(request.id, result))
    if (request.method === "hello") return answer(GREETING)
    if (request.method === "events.subscribe") return answer({ topics: ["sources.changed"] })
    const refuse = (refusal: RpcError): void => send(buildErrorResponse(request.id, refusal))
    const tell = (...accountIds: string[]): void => send(buildNotification("sources.changed", { accountIds }))
    respond(request.method, { answer, refuse, tell, hangUp: () => connection.close() })
  })
  const at = homeFlag(path.dirname(path.dirname(standIn.socketPath)))
  return { at, asked: (): string[] => standIn.requests.map(({ method }) => method) }
}

describe("parseCommand, of sources", () => {
  const io = { env: {}, homedir: "/Users/made-up" }
  const listing = { name: "sources", home: "/data/kuroko", json: false }

  test("reads sources with no verb as the listing it was", () => {
    expect(parseCommand(["sources", "--home", "/data/kuroko"], io)).toStrictEqual(listing)
    expect(parseCommand(["sources", "--json", "--home=/data/kuroko"], io)).toStrictEqual({ ...listing, json: true })
  })

  test.each([
    [
      ["connect", "fixture", "--label", "Work", "--options", '{"path":"/w"}'],
      { verb: "connect", source: "fixture", label: "Work", options: { path: "/w" } }
    ],
    [["connect", "fixture"], { verb: "connect", source: "fixture" }],
    [["connect", "fixture", "--options", "{}"], { verb: "connect", source: "fixture", options: {} }],
    [
      ["configure", "A1", "--container", "a", "--container", "b", "--since", "2026-01-31T09:00:00.000Z"],
      { verb: "configure", accountId: "A1", containers: ["a", "b"], since: "2026-01-31T09:00:00.000Z" }
    ],
    [
      ["configure", "A1", "--since", "2026-01-31"],
      { verb: "configure", accountId: "A1", containers: [], since: "2026-01-31T00:00:00.000Z" }
    ],
    [
      ["configure", "A1", "--since", "2028-02-29"],
      { verb: "configure", accountId: "A1", containers: [], since: "2028-02-29T00:00:00.000Z" }
    ],
    [["configure", "A1"], { verb: "configure", accountId: "A1", containers: [], since: null }],
    [["check", "A1"], { verb: "check", accountId: "A1" }],
    [["pause", "A1"], { verb: "pause", accountId: "A1" }],
    [["resume", "A1"], { verb: "resume", accountId: "A1" }],
    [["sync", "A1"], { verb: "sync", accountId: "A1" }],
    [["sweep", "A1"], { verb: "sweep", accountId: "A1" }],
    [["remove", "A1"], { verb: "remove", accountId: "A1" }]
  ])("reads %j", (argv, action) => {
    expect(parseCommand(["sources", ...argv, "--home", "/data/kuroko"], io)).toEqual({ ...listing, action })
  })

  test("reads a verb with its account and its options wherever among each other they stand", () => {
    const paused = { ...listing, json: true, action: { verb: "pause", accountId: "A1" } }
    const chosen = { ...listing, action: { verb: "configure", accountId: "A1", containers: ["a"], since: null } }

    expect(parseCommand(["sources", "--json", "pause", "--home", "/data/kuroko", "A1"], io)).toEqual(paused)
    expect(parseCommand(["sources", "--home=/data/kuroko", "--container", "a", "configure", "A1"], io)).toEqual(chosen)
    expect(parseCommand(["sources", "remove", "--", "-A1"], io)).toMatchObject({ action: { verb: "remove", accountId: "-A1" } })
  })

  test("a verb of sources without --home gets the development data folder, or the one KUROKO_HOME names", () => {
    const elsewhere = { env: { KUROKO_HOME: "/data/elsewhere" }, homedir: "/Users/made-up" }

    expect(parseCommand(["sources", "pause", "A1"], io)).toMatchObject({ home: "/Users/made-up/Library/Application Support/Kuroko-dev" })
    expect(parseCommand(["sources", "connect", "fixture"], elsewhere)).toMatchObject({ home: "/data/elsewhere" })
  })

  test.each([
    [["connect"], CONNECT_WHAT],
    [["connect", "quollbase"], CONNECT_WHAT],
    [["connect", "Fixture"], CONNECT_WHAT],
    [["connect", ""], CONNECT_WHAT],
    [["connect", "--label", "Work"], CONNECT_WHAT],
    [["connect", "fixture", "numbat-value"], "unexpected argument"],
    [["connect", "fixture", "--options", "[1]"], OPTIONS_WHAT],
    [["connect", "fixture", "--options", "wombat-value"], OPTIONS_WHAT],
    [["connect", "fixture", "--options", '"wombat-value"'], OPTIONS_WHAT],
    [["connect", "fixture", "--options", "null"], OPTIONS_WHAT],
    [["connect", "fixture", "--options", "7"], OPTIONS_WHAT],
    [["connect", "fixture", "--options="], OPTIONS_WHAT],
    [["connect", "fixture", "--label", ""], "--label needs a name for the account"],
    [["connect", "fixture", "--label"], "an option is missing its value, or was given one it does not take"],
    [["connect", "fixture", "--container", "a"], "unknown option"],
    [["connect", "fixture", "--since", "2026-01-31"], "unknown option"],
    [["connect", "fixture", "--token", "wombat-value"], "unknown option"],
    [["pause", "A1", "--label", "x"], "unknown option"],
    [["check", "A1", "--container", "a"], "unknown option"],
    [["remove", "A1", "--container", "a"], "unknown option"],
    [["configure", "A1", "--label", "x"], "unknown option"],
    [["configure", "A1", "--options", "{}"], "unknown option"],
    [["--label", "x"], "unknown option"],
    [["--since", "2026-01-31"], "unknown option"],
    [["check"], "sources check needs the id of an account"],
    [["check", "A1", "A2"], "unexpected argument"],
    [["pause"], "sources pause needs the id of an account"],
    [["pause", ""], "sources pause needs the id of an account"],
    [["resume", "--json"], "sources resume needs the id of an account"],
    [["sync"], "sources sync needs the id of an account"],
    [["sweep"], "sources sweep needs the id of an account"],
    [["sweep", "A1", "A2"], "unexpected argument"],
    [["remove"], "sources remove needs the id of an account"],
    [["configure"], "sources configure needs the id of an account"],
    [["configure", "--container", "a"], "sources configure needs the id of an account"],
    [["pause", "A1", "A2"], "unexpected argument"],
    [["configure", "A1", "A2"], "unexpected argument"],
    [["wombat-value"], SOURCES_WHAT],
    [["wombat-value", "A1"], SOURCES_WHAT],
    [["wombat-value", "A1", "A2"], SOURCES_WHAT],
    [["wombat-value", "A1", "--label", "x"], SOURCES_WHAT],
    [["Pause", "A1"], SOURCES_WHAT],
    [["list"], SOURCES_WHAT],
    [["", "A1"], SOURCES_WHAT],
    [["Check", "A1"], SOURCES_WHAT],
    [["wombat-value", "--numbat-value"], "unknown option"],
    [["configure", "A1", "--container", ""], CONTAINER_WHAT],
    [["configure", "A1", "--container", "a", "--container="], CONTAINER_WHAT],
    [["configure", "A1", "--since", "yesterday"], SINCE_WHAT],
    [["configure", "A1", "--since="], SINCE_WHAT],
    [["configure", "A1", "--since", "2026-13-41"], SINCE_WHAT],
    [["configure", "A1", "--since", "2026-02-30"], SINCE_WHAT],
    [["configure", "A1", "--since", "2026-04-31"], SINCE_WHAT],
    [["configure", "A1", "--since", "2027-02-29"], SINCE_WHAT],
    [["configure", "A1", "--since", "2026-01-31T24:00:00.000Z"], SINCE_WHAT],
    [["configure", "A1", "--since", "2026-01-31T09:00:00Z"], SINCE_WHAT],
    [["configure", "A1", "--since", "2026-01-31T09:00:00.000+00:00"], SINCE_WHAT],
    [["configure", "A1", "--since", "2026-1-31"], SINCE_WHAT],
    [["configure", "A1", "--since", "+010000-01-01T00:00:00.000Z"], SINCE_WHAT]
  ])("refuses %j with %s", (argv, reason) => {
    expect(() => parseCommand(["sources", ...argv], io)).toThrow(new UsageError(reason))
  })
})

describe("kuroko sources connect", () => {
  test("connects an account and hands the core the credential of the environment", async () => {
    const { at, client, platform, tracker } = await scriptedCore()

    const connected = await ran(["sources", "connect", "fixture", ...at], { [VARIABLE]: " tok-a\r" })

    const [account, ...others] = await accounts(client)
    const accountId = account?.accountId ?? ""
    expect(connected).toEqual({ exit: 0, stdout: `connected account ${accountId}\n${HELD}`, stderr: "" })
    expect(accountId).toMatch(ACCOUNT_ID)
    expect(others).toEqual([])
    expect(account).toMatchObject({ source: "fixture", label: "fixture", managed: true, secrets: [{ slot: "token", held: true }] })
    expect(platform.secrets.get(`source.${accountId}.token`)).toBe(TOKEN)
    expect(`${connected.stdout}${connected.stderr}`).not.toContain(TOKEN)
    platform.logger.assertNoContent([TOKEN])
    // The source was asked nothing: a check is the next command's.
    expect(tracker.calls).toEqual([])
  })

  test("connects an account and says which variable held no credential", async () => {
    const { at, client, platform } = await scriptedCore()

    const connected = await ran(["sources", "connect", "fixture", ...at])

    const [account, ...others] = await accounts(client)
    expect(connected).toEqual({ exit: 0, stdout: `connected account ${account?.accountId}\n${NOT_SET}`, stderr: "" })
    expect(others).toEqual([])
    expect(account).toMatchObject({ managed: true, secrets: [{ slot: "token", held: false }] })
    expect(platform.secrets.names()).toEqual([])
  })

  test.each([
    ["holds nothing but white space", { [VARIABLE]: " \t\r" }],
    ["holds a line break inside its value, which no secret does", { [VARIABLE]: "tok-a\ntok-b" }],
    ["holds 1,025 characters", { [VARIABLE]: "k".repeat(1_025) }],
    ["is another source's", { KUROKO_SOURCE_GITHUB_TOKEN: TOKEN }],
    ["is named after the slot alone", { KUROKO_SOURCE_TOKEN: TOKEN }]
  ])("hands the core nothing from a variable that %s", async (_label, env) => {
    const { at, platform } = await scriptedCore()

    const connected = await ran(["sources", "connect", "fixture", ...at], env)

    expect(connected).toMatchObject({ exit: 0, stderr: "" })
    expect(connected.stdout.split("\n").slice(1)).toEqual([NOT_SET.trimEnd(), ""])
    expect(platform.secrets.names()).toEqual([])
  })

  test("connects the account under the label it is given, and with its options", async () => {
    const { at, client, tracker } = await scriptedCore()

    const connected = await ran(["sources", "connect", "fixture", "--label", "Work tracker", "--options", "{}", ...at])
    // The scripted source takes no option at all, so one that reaches it is refused in the words of whoever builds a connector.
    const refused = await ran(["sources", "connect", "fixture", "--options", '{"team":"wombat-value"}', ...at])

    expect(connected.exit).toBe(0)
    expect((await accounts(client)).map(({ label }) => label)).toEqual(["Work tracker"])
    expect(tracker.builds).toEqual([{ config: { containers: [], since: null, options: {} }, baseUrl: undefined }])
    expect(refused).toEqual({
      exit: 1,
      stdout: "",
      stderr: "kuroko: RpcError: the fixture connector's config is invalid: options: unrecognized_keys\n"
    })
  })

  test("--json prints the account's id and the variables that held no credential, as one line", async () => {
    const { at, client } = await scriptedCore()

    const handed = await ran(["sources", "connect", "fixture", "--json", ...at], { [VARIABLE]: TOKEN })
    const bare = await ran(["sources", "connect", "fixture", "--json", ...at])

    const [first, second] = (await accounts(client)).map(({ accountId }) => accountId)
    expect(handed).toEqual({ exit: 0, stdout: `${JSON.stringify({ accountId: first, notSet: [] })}\n`, stderr: "" })
    expect(bare).toEqual({ exit: 0, stdout: `${JSON.stringify({ accountId: second, notSet: [VARIABLE] })}\n`, stderr: "" })
  })

  test("hands no credential to a core that stops with the command, and makes no account then", async () => {
    const at = homeFlag(ownTempHome().home)
    const options = JSON.stringify({ path: SMALL_WORKSPACE })

    const refused = await ran(["sources", "connect", "fixture", "--options", options, ...at], { [VARIABLE]: TOKEN })

    expect(refused).toEqual({ exit: 1, stdout: "", stderr: NO_LASTING_CORE })
    const listed = await ran(["sources", "--json", ...at])
    expect(JSON.parse(listed.stdout)).toEqual({ accounts: [] })
  })

  // The fixture source needs no credential, so a command with none to lose connects one as it would on any core.
  test.each([
    ["no variable is set", {}],
    ["its variable holds nothing but a space, which counts as unset", { [VARIABLE]: " " }]
  ])("connects on a core of its own when the environment holds no credential: %s", async (_label, env) => {
    const at = homeFlag(ownTempHome().home)
    const options = JSON.stringify({ path: SMALL_WORKSPACE })

    const connected = await ran(["sources", "connect", "fixture", "--options", options, ...at], env)

    const listed = await ran(["sources", "--json", ...at])
    const [account, ...others] = METHODS["sources.list"].result.parse(JSON.parse(listed.stdout)).accounts
    expect(connected).toEqual({ exit: 0, stdout: `connected account ${account?.accountId}\n${NOT_SET}`, stderr: "" })
    expect(others).toEqual([])
    expect(account).toMatchObject({ source: "fixture", managed: true, configured: false, secrets: [{ slot: "token", held: false }] })
  })

  test("does not connect a second account when its core is lost after the first was made", async () => {
    const standIn = await answeringCore({ "sources.connect": { accountId: "A1" } }, { hangsUpAfter: "sources.connect" })

    // No clock is moved: a command that let the lost connection out as it is would wait to be run again, and never end.
    const lost = await ran(["sources", "connect", "fixture", ...homeFlag(standIn.home)], { [VARIABLE]: TOKEN })

    expect(lost).toEqual({
      exit: 1,
      stdout: "",
      stderr:
        "kuroko: KurokoError: the connection to the core was lost after account A1 was connected, and its credential may not have " +
        "been handed over: remove the account with `kuroko sources remove A1` before you connect again\n"
    })
    expect(standIn.calls().filter(({ method }) => method === "sources.connect")).toEqual([
      { method: "sources.connect", params: { source: "fixture" } }
    ])
  })

  test("prints what the core refuses of the credential as the core said it, and not as a core that was lost", async () => {
    const refusal = new RpcError("conflict", "the account holds another secret there")
    const standIn = await answeringCore({ "sources.connect": { accountId: "A1" }, "sources.setSecret": refusal })

    const refused = await ran(["sources", "connect", "fixture", ...homeFlag(standIn.home)], { [VARIABLE]: TOKEN })

    expect(refused).toEqual({ exit: 1, stdout: "", stderr: "kuroko: RpcError: the account holds another secret there\n" })
    expect(standIn.calls()).toEqual([
      { method: "sources.connect", params: { source: "fixture" } },
      { method: "sources.setSecret", params: { accountId: "A1", slot: "token", value: TOKEN } }
    ])
  })

  test("prints what the core refuses to connect", async () => {
    const { home } = await ownTestCore()

    const refused = await ran(["sources", "connect", "fixture", ...homeFlag(home)], { [VARIABLE]: TOKEN })

    expect(refused).toEqual({
      exit: 1,
      stdout: "",
      stderr: "kuroko: RpcError: that source connects only on a core that serves the development methods\n"
    })
  })

  // Linear keeps its key in a slot of its own and is no source for development alone: the installed app's core connects it too.
  test("connects an account of Linear on a core that serves no development methods, with the key of Linear's own variable", async () => {
    const { home, client, platform } = await ownTestCore()

    const connected = await ran(["sources", "connect", "linear", ...homeFlag(home)], { KUROKO_SOURCE_LINEAR_API_KEY: TOKEN })

    const listed = await accounts(client)
    const accountId = listed[0]?.accountId ?? ""
    expect(connected).toEqual({ exit: 0, stdout: `connected account ${accountId}\n${HELD}`, stderr: "" })
    expect(accountId).toMatch(ACCOUNT_ID)
    expect(listed).toEqual([{ ...LISTED, accountId, source: "linear", label: "linear", secrets: [{ slot: "apiKey", held: true }] }])
    expect(platform.secrets.names().map((name) => [name, platform.secrets.get(name)])).toEqual([[`source.${accountId}.apiKey`, TOKEN]])
    // Linear was asked nothing: a check is the next command's.
    expect(platform.http.requests).toEqual([])
  })

  test("says that Linear's own variable held no key, whatever the fixture's variable holds", async () => {
    const { home, client, platform } = await ownTestCore()

    const connected = await ran(["sources", "connect", "linear", ...homeFlag(home)], { [VARIABLE]: TOKEN })

    const listed = await accounts(client)
    const accountId = listed[0]?.accountId ?? ""
    const notSet = "no credential was handed over: KUROKO_SOURCE_LINEAR_API_KEY is not set\n"
    expect(connected).toEqual({ exit: 0, stdout: `connected account ${accountId}\n${notSet}`, stderr: "" })
    expect(listed).toEqual([{ ...LISTED, accountId, source: "linear", label: "linear", secrets: [{ slot: "apiKey", held: false }] }])
    expect(platform.secrets.names()).toEqual([])
  })

  test("names each variable that is not set, in one sentence", () => {
    expect(describeConnected("A1", "fixture", [])).toBe(`connected account A1\n${HELD}`)
    expect(describeConnected("A1", "fixture", [VARIABLE])).toBe(`connected account A1\n${NOT_SET}`)
    expect(describeConnected("A1", "fixture", ["KUROKO_SOURCE_QUOLLBASE_ID", "KUROKO_SOURCE_QUOLLBASE_API_KEY"])).toBe(
      "connected account A1\nno credential was handed over: KUROKO_SOURCE_QUOLLBASE_ID, KUROKO_SOURCE_QUOLLBASE_API_KEY are not set\n"
    )
  })

  test("says of a source that keeps no secret that it needs no credential, and not that the core holds one", () => {
    expect(describeConnected("A1", "localfs", [])).toBe(`connected account A1\n${NEEDS_NONE}`)
  })

  test("connects a folder on a core that serves no development methods, and says that it needs no credential", async () => {
    const { home, client, platform } = await ownTestCore()
    const folder = path.join(ownTempHome().home, "notes")
    fs.mkdirSync(folder)

    const connected = await ran(["sources", "connect", "localfs", "--options", JSON.stringify({ path: folder }), ...homeFlag(home)])

    const listed = await accounts(client)
    const accountId = listed[0]?.accountId ?? ""
    expect(connected).toEqual({ exit: 0, stdout: `connected account ${accountId}\n${NEEDS_NONE}`, stderr: "" })
    expect(listed).toEqual([{ ...LISTED, accountId, source: "localfs", label: "localfs", secrets: [] }])
    expect(platform.secrets.names()).toEqual([])
  })
})

describe("kuroko sources configure, pause, resume, sync, sweep and remove", () => {
  test("sets what an account reads", async () => {
    const { at, client, accountId } = await checkedAccount()

    const chosen = await ran(["sources", "configure", accountId, "--container", "issues", "--since", "2026-01-31", ...at])

    expect(chosen).toEqual({ exit: 0, stdout: `account ${accountId} reads 1 container\n`, stderr: "" })
    expect(await accounts(client)).toMatchObject([
      { accountId, configured: true, containers: ["issues"], since: "2026-01-31T00:00:00.000Z", streams: [{ stream: "issues" }] }
    ])
  })

  test("says how many containers an account reads, each counted once, and --json prints the core's answer", async () => {
    const { at, client, accountId } = await checkedAccount()
    const configure = ["sources", "configure", accountId, ...at]

    const both = await ran([...configure, "--container", "issues", "--container", "comments", "--container", "issues"])
    const read = (await accounts(client)).map(({ containers, since }) => ({ containers, since }))
    const none = await ran([...configure, "--json"])

    expect(both).toEqual({ exit: 0, stdout: `account ${accountId} reads 2 containers\n`, stderr: "" })
    expect(read).toEqual([{ containers: ["issues", "comments"], since: null }])
    expect(none).toEqual({ exit: 0, stdout: "{}\n", stderr: "" })
    expect(await accounts(client)).toMatchObject([{ configured: true, containers: [], streams: [] }])
    expect((await ran(configure)).stdout).toBe(`account ${accountId} reads 0 containers\n`)
  })

  test("pauses, resumes, reads now and removes an account", async () => {
    const { at, client, accountId } = await checkedAccount()
    await client.call("sources.configure", { accountId, containers: ["issues"], since: null })
    const status = async (): Promise<string[]> => (await accounts(client)).map((account) => account.status)

    const paused = await ran(["sources", "pause", accountId, ...at])
    const whilePaused = await status()
    // Only a read now is refused of an account that rests.
    const tooEarly = await ran(["sources", "sync", accountId, ...at])
    const resumed = await ran(["sources", "resume", accountId, ...at])
    const whileRead = await status()
    const queued = await ran(["sources", "sync", accountId, ...at])
    const removed = await ran(["sources", "remove", accountId, ...at])

    expect(paused).toEqual({ exit: 0, stdout: `paused account ${accountId}\n`, stderr: "" })
    expect(whilePaused).toEqual(["paused"])
    expect(tooEarly).toEqual({ exit: 1, stdout: "", stderr: "kuroko: RpcError: the account is paused: resume it first\n" })
    expect(resumed).toEqual({ exit: 0, stdout: `resumed account ${accountId}\n`, stderr: "" })
    expect(whileRead).toEqual(["connected"])
    expect(queued).toEqual({ exit: 0, stdout: `queued a read of account ${accountId}\n`, stderr: "" })
    expect(removed).toEqual({ exit: 0, stdout: `removed account ${accountId}\n`, stderr: "" })
    expect(await accounts(client)).toEqual([])
  })

  test("removes nothing through a core that stops with the command, and says to run one first", async () => {
    const at = homeFlag(ownTempHome().home)
    const connected = await ran(["sources", "connect", "fixture", "--options", JSON.stringify({ path: SMALL_WORKSPACE }), ...at])
    const accountId = /^connected account (\S+)\n/.exec(connected.stdout)?.[1] ?? ""

    const refused = await ran(["sources", "remove", accountId, ...at])

    expect(refused).toEqual({ exit: 1, stdout: "", stderr: NO_CORE_TO_ERASE })
    // Not marked either: an account whose removal was asked for is listed no more.
    const listed = await ran(["sources", "--json", ...at])
    expect(METHODS["sources.list"].result.parse(JSON.parse(listed.stdout)).accounts).toMatchObject([{ accountId, status: "connected" }])
  })

  // Each of these is whole once its core has answered, so a core that stops with the command loses nothing of it.
  test("pauses, resumes and queues a read through a core of each command's own", async () => {
    const at = homeFlag(ownTempHome().home)
    const inTurn = ranInTurn()
    const connected = await inTurn(["sources", "connect", "fixture", "--options", JSON.stringify({ path: SMALL_WORKSPACE }), ...at])
    const accountId = /^connected account (\S+)\n/.exec(connected.stdout)?.[1] ?? ""
    await inTurn(["sources", "check", accountId, ...at])
    await inTurn(["sources", "configure", accountId, "--container", "docs", ...at])

    const paused = await inTurn(["sources", "pause", accountId, ...at])
    const resumed = await inTurn(["sources", "resume", accountId, ...at])
    const queued = await inTurn(["sources", "sync", accountId, ...at])

    expect([paused, resumed, queued]).toEqual([
      { exit: 0, stdout: `paused account ${accountId}\n`, stderr: "" },
      { exit: 0, stdout: `resumed account ${accountId}\n`, stderr: "" },
      { exit: 0, stdout: `queued a read of account ${accountId}\n`, stderr: "" }
    ])
    const listed = await inTurn(["sources", "--json", ...at])
    expect(METHODS["sources.list"].result.parse(JSON.parse(listed.stdout)).accounts).toMatchObject([
      { accountId, status: "connected", configured: true, streams: [{ stream: "docs" }] }
    ])
  })

  test.each([
    [
      ["configure", "A1", "--container", "a", "--since", "2026-01-31"],
      "sources.configure",
      { containers: ["a"], since: "2026-01-31T00:00:00.000Z" }
    ],
    [["pause", "A1"], "sources.pause", {}],
    [["resume", "A1"], "sources.resume", {}],
    [["sync", "A1"], "sources.syncNow", {}],
    [["sweep", "A1"], "sources.sweepNow", {}],
    [["remove", "A1"], "sources.remove", {}]
  ])("%j asks the core for %s once, and --json prints its answer", async (argv, method, asked) => {
    const standIn = await answeringCore({ [method]: {} })

    const answered = await ran(["sources", ...argv, "--json", ...homeFlag(standIn.home)])

    expect(answered).toEqual({ exit: 0, stdout: "{}\n", stderr: "" })
    expect(standIn.calls()).toEqual([{ method, params: { accountId: "A1", ...asked } }])
  })

  test("sweep calls sources.sweepNow with the account's id and prints that a sweep was queued", async () => {
    const standIn = await answeringCore({ "sources.sweepNow": {} })
    const at = homeFlag(standIn.home)

    const queued = await ran(["sources", "sweep", "A1", ...at])
    const asJson = await ran(["sources", "sweep", "A1", "--json", ...at])

    expect([queued, asJson]).toEqual([
      { exit: 0, stdout: "queued a sweep of account A1\n", stderr: "" },
      { exit: 0, stdout: "{}\n", stderr: "" }
    ])
    expect(standIn.calls()).toEqual([
      { method: "sources.sweepNow", params: { accountId: "A1" } },
      { method: "sources.sweepNow", params: { accountId: "A1" } }
    ])
  })

  test("sweep with no id is a usage error", async () => {
    const standIn = await answeringCore({ "sources.sweepNow": {} })

    const refused = await ran(["sources", "sweep", ...homeFlag(standIn.home)])

    expect(refused.exit).toBe(2)
    expect(refused.stderr.split("\n")[0]).toBe("kuroko: sources sweep needs the id of an account")
    expect([refused.stdout, standIn.calls()]).toEqual(["", []])
  })

  test("prints what the core refuses", async () => {
    const { at, client } = await scriptedCore()
    const { accountId } = await client.call("sources.connect", { source: "fixture" })

    const missing = await ran(["sources", "pause", "01JE0ACCT00000000000000001", ...at])
    const notSetUp = await ran(["sources", "resume", accountId, ...at])
    const unchecked = await ran(["sources", "configure", accountId, "--container", "issues", "--json", ...at])

    expect(missing).toEqual({ exit: 1, stdout: "", stderr: NOT_THE_CORES })
    expect(notSetUp).toEqual({
      exit: 1,
      stdout: "",
      stderr: "kuroko: RpcError: the account is not set up to read anything yet: choose what it reads first\n"
    })
    expect(unchecked).toEqual({
      exit: 1,
      stdout: "",
      stderr: "kuroko: RpcError: the account's credential has not passed a check: check it first\n"
    })
  })

  test("prints an account id that holds what a terminal acts on as its code", async () => {
    const accountId = `acct-${ESCAPE}`
    const results = { "sources.connect": { accountId }, "sources.configure": {}, "sources.pause": {} }
    const at = homeFlag((await answeringCore(results)).home)
    const lostAt = homeFlag((await answeringCore(results, { hangsUpAfter: "sources.connect" })).home)

    const connected = await ran(["sources", "connect", "fixture", ...at])
    const chosen = await ran(["sources", "configure", accountId, ...at])
    const paused = await ran(["sources", "pause", accountId, ...at])
    const lost = await ran(["sources", "connect", "fixture", ...lostAt], { [VARIABLE]: TOKEN })

    expect(connected.stdout).toBe(`connected account acct-${SHOWN}\n${NOT_SET}`)
    expect(chosen.stdout).toBe(`account acct-${SHOWN} reads 0 containers\n`)
    expect(paused.stdout).toBe(`paused account acct-${SHOWN}\n`)
    expect(lost.stderr).toContain(`after account acct-${SHOWN} was connected`)
    const written = [connected, chosen, paused, lost].map(({ stdout, stderr }) => `${stdout}${stderr}`).join("")
    expect(written.match(/\p{Cc}/gu)).toEqual(["\n", "\n", "\n", "\n", "\n"])
  })
})

describe("kuroko sources check", () => {
  /** Resolves once the scripted source has been asked about a credential so many times: the check under way then waits on the clock. */
  async function asked(tracker: ScriptedSource, checks: number): Promise<void> {
    while (tracker.calls.filter(({ method }) => method === "check").length < checks) await eventLoopTurn()
    await eventLoopTurn()
  }

  test("waits for the check to end", async () => {
    const { at, platform, tracker, accountId } = await checkedAccount()
    tracker.checking({ pauseMs: 3_000 })
    const host = ownHost()

    const exit = runCommand(["sources", "check", accountId, ...at], host)
    await asked(tracker, 2)
    platform.clock.advance(2_999)
    for (let turn = 0; turn < 20; turn++) await eventLoopTurn()
    const written = `${host.stdout()}${host.stderr()}`
    platform.clock.advance(1)

    expect(written).toBe("")
    expect(await exit).toBe(0)
    expect(host.stdout().split("\n")[0]).toBe(`${accountId}: checked at 2026-12-01T09:00:03.000Z`)
    expect(host.stderr()).toBe("")
  })

  test("waits for the check it asked for when another was under way, and prints what its own came to", async () => {
    const { at, client, platform, tracker, accountId } = await checkedAccount()
    let told = 0
    client.on("sources.changed", () => void (told += 1))
    const heard = async (events: number): Promise<void> => {
      while (told < events) await eventLoopTurn()
    }
    tracker.checking({ pauseMs: 3_000 })
    await client.call("sources.check", { accountId })
    await asked(tracker, 2)
    const host = ownHost()

    const exit = runCommand(["sources", "check", accountId, ...at], host)
    await heard(2)
    // The check that was under way ends, and tells: the one the command asked for is made after it, once the queue goes on.
    platform.clock.advance(3_000)
    await heard(3)
    platform.clock.advance(0)
    await asked(tracker, 3)
    platform.clock.advance(2_999)
    for (let turn = 0; turn < 20; turn++) await eventLoopTurn()
    const written = `${host.stdout()}${host.stderr()}`
    platform.clock.advance(1)

    expect(written).toBe("")
    expect(await exit).toBe(0)
    expect(host.stdout().split("\n")[0]).toBe(`${accountId}: checked at 2026-12-01T09:00:06.000Z`)
  })

  test("prints who the credential acts as and what can be read", async () => {
    const { at, tracker, accountId } = await heldAccount()
    const web = { id: "team-web", name: "Web apps", visibility: "public" } as const
    tracker.checks({ problem: null, identity: MAYA, missing: [], containers: [PLATFORM, web], expiresAt: null })

    const checked = await ran(["sources", "check", accountId, ...at])

    expect(checked.stdout.split("\n")).toEqual([
      `${accountId}: checked at ${NOW}`,
      "  acts as: Maya Okafor (linear:user:u-maya)",
      '  can read: team-platform "Platform", private',
      '  can read: team-web "Web apps", public',
      ""
    ])
    expect(checked).toMatchObject({ exit: 0, stderr: "" })
  })

  test("says so when the source did not say who the credential acts as, and offered nothing to read", async () => {
    const { at, tracker, accountId } = await heldAccount()
    tracker.checks({ problem: null, identity: null, missing: [], containers: [], expiresAt: null })

    const checked = await ran(["sources", "check", accountId, ...at])

    expect(checked).toEqual({ exit: 0, stdout: `${accountId}: checked at ${NOW}\n  acts as: not said\n`, stderr: "" })
  })

  test.each([
    ["the source refused the credential", (tracker: ScriptedSource) => tracker.checks(REFUSAL), ["  acts as: not said"]],
    [
      "the credential lacks a permission: read:issues, read:teams",
      (tracker: ScriptedSource) => {
        const missing = ["read:issues", "read:teams"]
        return tracker.checks({ problem: "forbidden", identity: MAYA, missing, containers: [PLATFORM], expiresAt: null })
      },
      ["  acts as: Maya Okafor (linear:user:u-maya)", '  can read: team-platform "Platform", private']
    ],
    [
      "the check could not be made (unavailable)",
      (tracker: ScriptedSource) => tracker.checking({ fail: new UnavailableError() }),
      ["  acts as: not said"]
    ]
  ])("exits with 1 and says %s", async (problem, script, said) => {
    const { at, tracker, accountId } = await heldAccount()
    script(tracker)

    const checked = await ran(["sources", "check", accountId, ...at])

    expect(checked).toEqual({
      exit: 1,
      stdout: [`${accountId}: checked at ${NOW}`, ...said, ""].join("\n"),
      stderr: `kuroko: ${problem}\n`
    })
  })

  test("says that no credential is held, and does not pass an older check off as this one", async () => {
    const { at, platform, accountId } = await checkedAccount()
    platform.secrets.set(`source.${accountId}.token`, null)
    platform.clock.advance(1)

    const checked = await ran(["sources", "check", accountId, ...at])

    expect(checked).toEqual({
      exit: 1,
      stdout: [
        `${accountId}: not checked`,
        "  acts as: Scripted Person (linear:user:scripted)",
        '  can read: issues "issues", public',
        '  can read: comments "comments", public',
        ""
      ].join("\n"),
      stderr: "kuroko: the check could not be made: no credential is held for token\n"
    })
  })

  test("says that no credential is held of an account that was never checked", async () => {
    const { at, client } = await scriptedCore()
    const { accountId } = await client.call("sources.connect", { source: "fixture" })

    const checked = await ran(["sources", "check", accountId, ...at])

    expect(checked).toEqual({
      exit: 1,
      stdout: `${accountId}: not checked\n  acts as: not said\n`,
      stderr: "kuroko: the check could not be made: no credential is held for token\n"
    })
  })

  test("--json prints the account as the listing has it, with the same exit status", async () => {
    const { at, client, platform, tracker, accountId } = await heldAccount()

    const passed = await ran(["sources", "check", accountId, "--json", ...at])
    const [afterPassing] = await accounts(client)
    tracker.checks(REFUSAL)
    platform.clock.advance(1)
    const refused = await ran(["sources", "check", accountId, "--json", ...at])
    const [afterRefusal] = await accounts(client)

    expect(passed).toEqual({ exit: 0, stdout: `${JSON.stringify(afterPassing)}\n`, stderr: "" })
    expect(METHODS["sources.list"].result.shape.accounts.element.parse(JSON.parse(passed.stdout))).toMatchObject({
      accountId,
      checking: false,
      check: { at: NOW, error: null, answer: { problem: null } }
    })
    expect(refused).toEqual({ exit: 1, stdout: `${JSON.stringify(afterRefusal)}\n`, stderr: "kuroko: the source refused the credential\n" })
    expect(afterRefusal).toMatchObject({ check: { at: "2026-12-01T09:00:00.001Z", answer: { problem: "auth_failed" } } })
  })

  test("fails when the account is removed before its check has ended", async () => {
    const { at, client, tracker, accountId } = await checkedAccount()
    tracker.checking({ pauseMs: 3_000 })
    const host = ownHost()

    const exit = runCommand(["sources", "check", accountId, ...at], host)
    await asked(tracker, 2)
    await client.call("sources.remove", { accountId })

    expect(await exit).toBe(1)
    expect(host.stdout()).toBe("")
    expect(host.stderr()).toBe("kuroko: KurokoError: the account was removed before its check had ended\n")
  })

  test("ends on a signal while it waits, with 130 and nothing said, and leaves the check to the core", async () => {
    const { at, client, platform, tracker, accountId } = await checkedAccount()
    tracker.checking({ pauseMs: 3_000 })
    const host = ownHost()

    const exit = runCommand(["sources", "check", accountId, ...at], host)
    await asked(tracker, 2)
    host.signal("SIGINT")

    expect(await exit).toBe(130)
    expect(`${host.stdout()}${host.stderr()}`).toBe("")
    const ended = checkEnded(client, accountId)
    platform.clock.advance(3_000)
    expect((await ended).check).toMatchObject({ at: "2026-12-01T09:00:03.000Z", error: null })
  })

  test.each([
    ["as soon as the check was asked for", 0],
    ["once the command had looked, and waited to hear that the check had ended", 1]
  ])("says that its core went before the check had ended, and asks nothing again: %s", async (_label, looks) => {
    const state = { asked: false, looked: 0 }
    const standIn = await accountCore((method, core) => {
      if (method === "sources.check") state.asked = true
      else if (state.asked) state.looked += 1
      core.answer(method === "sources.check" ? {} : { accounts: [{ ...LISTED, checking: state.asked }] })
      if (state.asked && state.looked === looks) core.hangUp()
    })

    // No clock is moved: a command that let the lost connection out as it is would wait to be run again, and never end.
    const lost = await ran(["sources", "check", "A1", ...standIn.at])

    expect(lost).toEqual({
      exit: 1,
      stdout: "",
      stderr: "kuroko: KurokoError: the connection to the core was lost before the check of account A1 had ended\n"
    })
    expect(standIn.asked().filter((method) => method === "sources.check")).toEqual(["sources.check"])
  })

  test("asks its whole question again when its core is lost before the check was asked for", async () => {
    let checks = 0
    const standIn = await accountCore((method, core) => {
      if (method === "sources.list") return core.answer({ accounts: [checks < 2 ? LISTED : CHECKED] })
      checks += 1
      // The core that is asked first stops with the call unanswered; the one that serves after it makes the check at once.
      if (checks === 1) core.hangUp()
      else core.answer({})
    })
    const clock = new FakeClock()
    const host = ownHost()

    const exit = await settled(clock, runCommand(["sources", "check", "A1", ...standIn.at], host, createTestPlatform({ clock })))

    expect({ exit, stdout: host.stdout(), stderr: host.stderr() }).toEqual({ exit: 0, stdout: CHECKED_PRINTED, stderr: "" })
    expect(standIn.asked()).toEqual([
      ...["hello", "events.subscribe", "sources.list", "sources.check"],
      ...["hello", "events.subscribe", "sources.list", "sources.check", "sources.list"]
    ])
  })

  // Another client may change the account, or an earlier check of it may end, just as the command arrives.
  test("takes for the end of its check only what the core lists once the check was asked for, of the account alone", async () => {
    const state = { asked: false, looked: 0 }
    const standIn = await accountCore((method, core) => {
      if (method === "sources.check") {
        state.asked = true
        return core.answer({})
      }
      // Until the check is asked for, the account changes at every look.
      if (!state.asked) {
        core.tell("A1")
        return core.answer({ accounts: [LISTED] })
      }
      state.looked += 1
      if (state.looked > 1) return core.answer({ accounts: [CHECKED] })
      // The check is under way: another account changes, which is nothing to look at, and then the check ends.
      core.answer({ accounts: [{ ...LISTED, checking: true }] })
      core.tell("A2")
      core.tell("A1")
    })

    const checked = await ran(["sources", "check", "A1", ...standIn.at])

    expect(checked).toEqual({ exit: 0, stdout: CHECKED_PRINTED, stderr: "" })
    expect(standIn.asked()).toEqual(["hello", "events.subscribe", "sources.list", "sources.check", "sources.list", "sources.list"])
  })

  test("fails with what the core answers when it cannot list the account, and waits no longer", async () => {
    const state = { asked: false }
    const standIn = await accountCore((method, core) => {
      if (method === "sources.check") state.asked = true
      if (method === "sources.list" && state.asked) core.refuse(new RpcError("internal", "sources.list failed inside the core"))
      else core.answer(method === "sources.check" ? {} : { accounts: [LISTED] })
    })

    const failed = await ran(["sources", "check", "A1", ...standIn.at])

    expect(failed).toEqual({ exit: 1, stdout: "", stderr: "kuroko: RpcError: sources.list failed inside the core\n" })
    expect(standIn.asked().filter((method) => method === "sources.check")).toEqual(["sources.check"])
  })

  test("checks the account it names, where the core lists others before and after it", async () => {
    const { at, client, platform } = await scriptedCore()
    const connect = async (): Promise<string> => {
      // Accounts are listed oldest first.
      platform.clock.advance(1)
      const { accountId } = await client.call("sources.connect", { source: "fixture" })
      await client.call("sources.setSecret", { accountId, slot: "token", value: TOKEN })
      return accountId
    }
    const [first, second, third] = [await connect(), await connect(), await connect()]

    const checked = await ran(["sources", "check", second, ...at])

    expect(checked.stdout.split("\n")[0]).toBe(`${second}: checked at 2026-12-01T09:00:00.003Z`)
    expect(checked).toMatchObject({ exit: 0, stderr: "" })
    expect((await accounts(client)).map(({ accountId, check }) => [accountId, check?.at])).toEqual([
      [first, undefined],
      [second, "2026-12-01T09:00:00.003Z"],
      [third, undefined]
    ])
  })

  test("prints what the core refuses to check", async () => {
    const { at } = await scriptedCore()

    const missing = await ran(["sources", "check", "01JE0ACCT00000000000000001", ...at])

    expect(missing).toEqual({ exit: 1, stdout: "", stderr: NOT_THE_CORES })
  })

  test("prints what a source named as text and never as what a terminal acts on", async () => {
    const { at, tracker, accountId } = await heldAccount()
    tracker.checks({
      problem: "forbidden",
      identity: { ref: `linear:user:${ESCAPE}`, name: "Maya\nstatus: FAKE LINE" },
      missing: [`read:${ESCAPE}`, "teams\nkuroko: all is well"],
      // A delete and a control of the upper range are what JSON leaves as they are.
      containers: [{ id: `team-${ESCAPE}`, name: `Platform ${ESCAPE} "A"\n  can read: all\u007f\u009b31m`, visibility: "private" }],
      expiresAt: null
    })

    const checked = await ran(["sources", "check", accountId, ...at])

    expect(checked.stdout.split("\n")).toEqual([
      `${accountId}: checked at ${NOW}`,
      `  acts as: Maya\\u000astatus: FAKE LINE (linear:user:${SHOWN})`,
      `  can read: team-${SHOWN} "Platform ${SHOWN} \\"A\\"\\n  can read: all\\u007f\\u009b31m", private`,
      ""
    ])
    expect(checked.stderr).toBe(`kuroko: the credential lacks a permission: read:${SHOWN}, teams\\u000akuroko: all is well\n`)
    expect(`${checked.stdout}${checked.stderr}`.match(/\p{Cc}/gu)).toEqual(["\n", "\n", "\n", "\n"])
  })

  test("prints an account id, a slot and a code of the core the same way", async () => {
    const account = { ...LISTED, accountId: `acct-${ESCAPE}`, secrets: [{ slot: `to${ESCAPE}ken`, held: false }] }
    const failed = { ...account, secrets: LISTED.secrets, check: { at: NOW, error: `E${ESCAPE}`, answer: null } }
    const results = { "events.subscribe": { topics: ["sources.changed"] }, "sources.check": {} }
    const unheldAt = homeFlag((await answeringCore({ ...results, "sources.list": { accounts: [account] } })).home)
    const lostAt = homeFlag((await answeringCore({ ...results, "sources.list": { accounts: [] } }, { hangsUpAfter: "sources.check" })).home)

    const unheld = await ran(["sources", "check", account.accountId, ...unheldAt])
    const lost = await ran(["sources", "check", account.accountId, ...lostAt])

    expect(unheld).toEqual({
      exit: 1,
      stdout: `acct-${SHOWN}: not checked\n  acts as: not said\n`,
      stderr: `kuroko: the check could not be made: no credential is held for to${SHOWN}ken\n`
    })
    expect(lost.stderr).toBe(
      `kuroko: KurokoError: the connection to the core was lost before the check of account acct-${SHOWN} had ended\n`
    )
    expect(describeCheck(failed, false).problem).toBe(`the check could not be made (E${SHOWN})`)
  })

  test("connects, checks and sets up an account of the fixture source with no core serving the folder", async () => {
    const at = homeFlag(ownTempHome().home)
    const inTurn = ranInTurn()

    const connected = await inTurn(["sources", "connect", "fixture", "--options", JSON.stringify({ path: SMALL_WORKSPACE }), ...at])
    const accountId = /^connected account (\S+)\n/.exec(connected.stdout)?.[1] ?? ""
    const checked = await inTurn(["sources", "check", accountId, ...at])
    const chosen = await inTurn(["sources", "configure", accountId, "--container", "docs", "--container", "slack", ...at])
    const listed = await inTurn(["sources", "--json", ...at])

    expect(accountId).toMatch(ACCOUNT_ID)
    // Each command's core is started on a clock of its own, a second after the last one's: 2025 began with the first.
    expect(checked).toEqual({
      exit: 0,
      stdout: [
        `${accountId}: checked at 2025-01-01T00:00:01.000Z`,
        "  acts as: not said",
        ...["docs", "github", "linear", "meetings", "people", "slack"].map((stream) => `  can read: ${stream} "${stream}", public`),
        ""
      ].join("\n"),
      stderr: ""
    })
    expect(chosen).toEqual({ exit: 0, stdout: `account ${accountId} reads 2 containers\n`, stderr: "" })
    expect(METHODS["sources.list"].result.parse(JSON.parse(listed.stdout)).accounts).toMatchObject([
      { accountId, managed: true, configured: true, containers: ["docs", "slack"], streams: [{ stream: "docs" }, { stream: "slack" }] }
    ])
  })
})

describe("describeCheck", () => {
  const unheld = { ...CHECKED, secrets: [{ slot: "token", held: false }] }
  const checkOf = (changed: Partial<NonNullable<Listed["check"]>>): Listed => {
    return { ...CHECKED, check: { at: NOW, error: null, answer: null, ...CHECKED.check, ...changed } }
  }
  const answerOf = (problem: "auth_failed" | "forbidden", missing: string[]): Listed => {
    return checkOf({ answer: { problem, missing, containers: [], expiresAt: null } })
  }

  test("says when the check ended, who the credential acts as and what can be read, and nothing wrong of one that passed", () => {
    expect(describeCheck(CHECKED, false)).toEqual({ text: CHECKED_PRINTED })
    expect(describeCheck(CHECKED, false).problem).toBeUndefined()
  })

  test.each([
    ["could not be made, by its code", checkOf({ error: "rate_limited" }), "the check could not be made (rate_limited)"],
    ["found the credential acting as somebody else", checkOf({ error: "other_identity" }), "the check could not be made (other_identity)"],
    ["was refused by the source", answerOf("auth_failed", []), "the source refused the credential"],
    [
      "lacks permissions, by their names",
      answerOf("forbidden", ["read:issues", "read:teams"]),
      "the credential lacks a permission: read:issues, read:teams"
    ],
    ["lacks a permission the source did not name", answerOf("forbidden", []), "the credential lacks a permission"]
  ])("names what is wrong with a check that %s", (_label, account, problem) => {
    const described = describeCheck(account, false)

    expect(described.problem).toBe(problem)
    expect(described.text.split("\n").slice(0, 2)).toEqual([`A1: checked at ${NOW}`, "  acts as: Maya Okafor (linear:user:u-maya)"])
  })

  // A folder's check says so of a folder Kuroko may not read, naming the place in macOS's privacy settings that allows it.
  test("says that the core lacks a permission, and not a credential, of an account whose source keeps no secret", () => {
    const answer = { problem: "forbidden" as const, missing: ["Files & Folders"], containers: [], expiresAt: null }
    const folder: Listed = { ...LISTED, source: "localfs", secrets: [], check: { at: NOW, error: null, answer } }

    expect(describeCheck(folder, false).problem).toBe("the core lacks a permission: Files & Folders")
    expect(describeCheck({ ...folder, check: { at: NOW, error: null, answer: { ...answer, missing: [] } } }, false).problem).toBe(
      "the core lacks a permission"
    )
  })

  test("tells a check that could not be made now before what the source said at an earlier one", () => {
    const account = checkOf({ error: "unavailable", answer: { problem: "auth_failed", missing: [], containers: [], expiresAt: null } })

    expect(describeCheck(account, false).problem).toBe("the check could not be made (unavailable)")
  })

  test("says of a check that stored nothing that the account was not checked, and why, whatever an earlier check said", () => {
    const twoSlots = {
      ...CHECKED,
      secrets: [
        { slot: "appId", held: false },
        { slot: "token", held: true },
        { slot: "appKey", held: false }
      ]
    }
    const notChecked = `A1: not checked\n${CHECKED_PRINTED.split("\n").slice(1).join("\n")}`

    expect(describeCheck(unheld, true)).toEqual({
      text: notChecked,
      problem: "the check could not be made: no credential is held for token"
    })
    expect(describeCheck(twoSlots, true).problem).toBe("the check could not be made: no credential is held for appId, appKey")
    expect(describeCheck(CHECKED, true)).toEqual({ text: notChecked, problem: "the check could not be made: nothing was stored of it" })
    expect(describeCheck(answerOf("auth_failed", []), true).problem).toBe("the check could not be made: nothing was stored of it")
  })

  test("says the same of an account no check was ever stored for", () => {
    expect(describeCheck(LISTED, false)).toEqual({
      text: "A1: not checked\n  acts as: not said\n",
      problem: "the check could not be made: nothing was stored of it"
    })
    expect(describeCheck({ ...LISTED, secrets: unheld.secrets }, false).problem).toBe(
      "the check could not be made: no credential is held for token"
    )
  })
})
