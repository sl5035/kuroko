import { type Client, type MethodResult, METHODS, RpcError, SOURCE_NAMES } from "@kuroko/protocol"
import { describe, expect, test } from "vitest"
import { UsageError } from "../../src/cli/flags"
import { parseCommand } from "../../src/cli/main"
import { describeConnected } from "../../src/cli/print"
import { CONNECTORS } from "../../src/connectors/registry"
import { FakeClock, ScriptedSource } from "../../src/testing/index"
import { ownTempHome } from "../platform/support"
import { checkEnded, ownTestCore, SMALL_WORKSPACE } from "../server/support"
import { answeringCore, homeFlag, ownHost, runCommand, SOURCES_WHAT } from "./support"

type Listed = MethodResult<"sources.list">["accounts"][number]

const NOW = "2026-12-01T09:00:00.000Z"
const TOKEN = "tok-a"
// The variable `sources connect` reads the one secret of the fixture source from.
const VARIABLE = "KUROKO_SOURCE_FIXTURE_TOKEN"
const HELD = "the core holds its credential until it stops: check it with `kuroko sources check`\n"
const NOT_SET = `no credential was handed over: ${VARIABLE} is not set\n`
const NO_LASTING_CORE =
  "kuroko: KurokoError: no core serves this data folder, and one started for this command forgets the credential as it stops: " +
  "run `kuroko serve --dev` first\n"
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

/** Runs a command to its end in a process of its own, and answers its exit status with what it wrote. */
async function ran(argv: string[], env?: Record<string, string>) {
  const host = ownHost(env)
  const exit = await runCommand(argv, host)
  return { exit, stdout: host.stdout(), stderr: host.stderr() }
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

/** The same with an account whose token the core holds and whose check has passed, so that what it reads can be chosen. */
async function checkedAccount() {
  const serving = await scriptedCore()
  const { client } = serving
  await client.subscribe(["sources.changed"])
  const { accountId } = await client.call("sources.connect", { source: "fixture" })
  await client.call("sources.setSecret", { accountId, slot: "token", value: TOKEN })
  const ended = checkEnded(client, accountId)
  await client.call("sources.check", { accountId })
  await ended
  return { ...serving, accountId }
}

/** The accounts as a core lists them now. */
async function accounts(client: Client): Promise<Listed[]> {
  return (await client.call("sources.list", {})).accounts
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
    [["pause", "A1"], { verb: "pause", accountId: "A1" }],
    [["resume", "A1"], { verb: "resume", accountId: "A1" }],
    [["sync", "A1"], { verb: "sync", accountId: "A1" }],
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
    [["remove", "A1", "--container", "a"], "unknown option"],
    [["configure", "A1", "--label", "x"], "unknown option"],
    [["configure", "A1", "--options", "{}"], "unknown option"],
    [["--label", "x"], "unknown option"],
    [["--since", "2026-01-31"], "unknown option"],
    [["pause"], "sources pause needs the id of an account"],
    [["pause", ""], "sources pause needs the id of an account"],
    [["resume", "--json"], "sources resume needs the id of an account"],
    [["sync"], "sources sync needs the id of an account"],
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
    [["check", "A1"], SOURCES_WHAT],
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
    expect(connected.stdout + connected.stderr).not.toContain(TOKEN)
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
    ["holds 501 characters", { [VARIABLE]: "k".repeat(501) }],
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

  test("names each variable that is not set, in one sentence", () => {
    expect(describeConnected("A1", [])).toBe(`connected account A1\n${HELD}`)
    expect(describeConnected("A1", [VARIABLE])).toBe(`connected account A1\n${NOT_SET}`)
    expect(describeConnected("A1", ["KUROKO_SOURCE_QUOLLBASE_ID", "KUROKO_SOURCE_QUOLLBASE_API_KEY"])).toBe(
      "connected account A1\nno credential was handed over: KUROKO_SOURCE_QUOLLBASE_ID, KUROKO_SOURCE_QUOLLBASE_API_KEY are not set\n"
    )
  })
})

describe("kuroko sources configure, pause, resume, sync and remove", () => {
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

  test.each([
    [
      ["configure", "A1", "--container", "a", "--since", "2026-01-31"],
      "sources.configure",
      { containers: ["a"], since: "2026-01-31T00:00:00.000Z" }
    ],
    [["pause", "A1"], "sources.pause", {}],
    [["resume", "A1"], "sources.resume", {}],
    [["sync", "A1"], "sources.syncNow", {}],
    [["remove", "A1"], "sources.remove", {}]
  ])("%j asks the core for %s once, and --json prints its answer", async (argv, method, asked) => {
    const standIn = await answeringCore({ [method]: {} })

    const answered = await ran(["sources", ...argv, "--json", ...homeFlag(standIn.home)])

    expect(answered).toEqual({ exit: 0, stdout: "{}\n", stderr: "" })
    expect(standIn.calls()).toEqual([{ method, params: { accountId: "A1", ...asked } }])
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
    const written = [connected, chosen, paused, lost].map(({ stdout, stderr }) => stdout + stderr).join("")
    expect(written.match(/\p{Cc}/gu)).toEqual(["\n", "\n", "\n", "\n", "\n"])
  })
})
