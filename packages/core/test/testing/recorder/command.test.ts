import fs from "node:fs"
import path from "node:path"
import { describe, expect, test } from "vitest"
import { z } from "zod"
import type { Connector } from "../../../src/connectors/contract"
import { type ConnectorEntry, type ConnectorRegistry, CONNECTORS } from "../../../src/connectors/registry"
import {
  EXAMPLE_ENTRY,
  EXAMPLE_HOSTS,
  FakeClock,
  loadRecordedSource,
  type LogRecord,
  recordedSourcePath,
  type TempHome,
  type TestCore
} from "../../../src/testing/index"
import {
  RECORDER_COMMANDS,
  RECORDER_USAGE,
  type RecorderCommandSeams,
  type RecorderHost,
  runRecorder,
  secretVariable
} from "../../../src/testing/recorder/command"
import { recordingFiles } from "../../../src/testing/recorder/scan"
import { EXAMPLE_TOKEN, exampleSourceServer } from "../../platform/exampleSourceServer"
import { filesHolding, leaveStaleSocket, ownTempHome } from "../../platform/support"
import { ownTestCore } from "../../server/support"
import { ABSENCE, allPassed, ALWAYS, DELETION, EDIT, outcomes } from "../support"

type Build = ConnectorEntry<"fixture">["build"]

const AT = "2026-10-10T10:00:00.000Z"
const DURING = "2026-10-10T09:04:00.000Z"
const VARIABLE = "KUROKO_RECORD_FIXTURE_TOKEN"
// An environment that holds the account's secret where the command looks for it, and one that holds a secret the stand-in refuses.
const SECRET = { [VARIABLE]: EXAMPLE_TOKEN }
const ANOTHER_SECRET = { [VARIABLE]: "another-made-up-token" }
const BOTH_CONTAINERS = ["--container", "chat", "--container", "tracker"]
/** A first pass of the example source's two containers, well formed: what a test adds to. */
const RECORD = ["record", "fixture", ...BOTH_CONTAINERS, "--during", DURING, "--planted", "okapi-harbor"]
const NAMED = ["--replace", "Maya Okafor=Robin Example"]
const VIEWER = '{"query":"query Viewer { viewer { id } }"}'

const NO_COMMAND = "name record or probe"
const UNREADABLE = "the options cannot be read"
const NO_SOURCE = "name one source"
const REPLACE_WHAT = "--replace takes <text>=<made-up>, in plain characters with no quote, the made-up text of four or more"
const NEEDS_CONTAINER = "record needs --container, the id of a container the probe lists"
const NEEDS_DURING = "record needs --during, the moment between the scenario's two groups of changes"
const NEEDS_PLANTED = "record needs --planted, a made-up text of four characters or more that the scenario put into the account"
const SET_THE_SECRET = `set ${VARIABLE} to the throwaway account's secret`
const MAKES_NO_REQUEST = "the source fixture makes no request, so there is nothing to ask it"
const HOLDS_THE_ACCOUNTS = "a made-up text holds a text of the account that is to be replaced: choose another"
const NEVER_KEPT = "a header that carries a credential is never kept"
const HAS_A_PATH = "the address given in place of the source's own has a path: a stand-in is asked at its root"
const LEAVE_HOME_OUT = "or leave --home out to ask the source itself"

/** What a first pass says of the example source's feed: its objects, each with the lists it is proposed for. */
const FEED = [
  "first pass at 2026-10-10T10:00:00.000Z: the feed holds 10 versions of 7 objects",
  '  message m1, 2 versions, edited: "The rollout starts on Tuesday, says okapi-harbor."',
  '  message m2, 2 versions, deleted: "Who owns the checklist?"',
  '  message m3, 2 versions, out of sight: "The checklist is in the tracker."',
  '  message m4, 1 version: "Okapi-harbor went out with the rollout."',
  '  issue issue-1, 1 version: "Rotate the signing keys"',
  '  issue issue-2, 1 version: "Draft the rollback note"',
  '  issue issue-3, 1 version: "Archive the okapi-harbor dashboards"'
]
const NEXT = "make the scenario's removals now, then run the same command with --after-removals"
/** What a second pass says of the example source before the suite judges it. */
const ASKED_BY_ID = [
  "second pass: asked by id, 3 are still there, 1 deleted, 1 out of sight",
  '  issue issue-2, 1 version, deleted: "Draft the rollback note"',
  '  issue issue-3, 1 version, out of sight: "Archive the okapi-harbor dashboards"',
  '  "Robin Example" stands for a text of the account in 3 responses'
]
const PROBED = "probe of fixture at 2026-10-10T10:00:00.000Z"
const CHECKED = "check: passed; identity named; 0 permissions missing; 2 containers offered"
const UNREAD = "no stream is read: the check did not pass"
const NOTHING_TO_HOLD_AGAINST = "shape: no recorded source to hold it against"
/** The checks of the suite that read the feed of the example source, in the order the suite registers them. */
const READING = [
  ...ALWAYS.slice(0, 10),
  EDIT,
  DELETION,
  ABSENCE,
  "keeps what the source said out of every log record, error message and stored reason"
]

/** What a command line came to: its exit status, and what it wrote to each of its streams. */
interface Ended {
  status: number
  stdout: string
  stderr: string
}

/** What an entry was handed when it was to build its connector. */
type Handed = Pick<Parameters<Build>[0], "config" | "baseUrl">

/** What a test holds of an account of the example source that the command reaches through a core's setting. */
interface Staged {
  /** Runs a command line with `--home` and `--out` behind it, the secret in its variable unless the test brings an environment. */
  typed(argv: string[], env?: RecorderHost["env"], registry?: ConnectorRegistry): Promise<Ended>
  /** The path of every request the stand-in was sent, in order. */
  asked: string[]
  /** The core whose data folder `--home` names. */
  core: TestCore
  /** The folder the commands write under and look in. */
  out: string
  /** Where a recording writes its file. */
  file: string
}

/** Lines as a command prints them: each with a line break behind it. */
function printed(lines: string[]): string {
  return lines.map((line) => `${line}\n`).join("")
}

/** What a command line that is not understood comes to: nothing said, and the reason on stderr. */
function misread(reason: string): Ended {
  return { status: 2, stdout: "", stderr: `kuroko recorder: ${reason}\n` }
}

/** What a command that stops before it has said anything comes to. */
function stopped(reason: string): Ended {
  return { status: 1, stdout: "", stderr: `kuroko recorder: ${reason}\n` }
}

/** The example's connector, built only at an address that stands in for the source's own: no test's command asks the source itself. */
function atAStandIn(options: Parameters<Build>[0]): Connector {
  if (options.baseUrl === undefined) throw new Error("a test's connector is built at a stand-in's address alone")
  return EXAMPLE_ENTRY.build(options)
}

/** A registry whose source `fixture` is the example's, its connector built by `build` where a test brings one. */
function registryOf(build: Build = atAStandIn): ConnectorRegistry {
  return { ...CONNECTORS, fixture: { ...EXAMPLE_ENTRY, build } }
}

/** The example's connector with members replaced: what a test's own registry builds. */
function withMember(member: (options: Parameters<Build>[0], connector: Connector) => Partial<Connector>): ConnectorRegistry {
  return registryOf((options) => {
    const connector = atAStandIn(options)
    return { ...connector, ...member(options, connector) }
  })
}

/**
 * A registry whose source `fixture` has the example's hosts and never builds a connector: each time it is to, what it was handed
 * is kept and `thrown` is thrown. A command that comes to ask such a source ends there, with nothing sent anywhere.
 */
function unbuilt(
  thrown: Error = new Error("this registry builds no connector"),
  optionsSchema: z.ZodType = EXAMPLE_ENTRY.optionsSchema
): { registry: ConnectorRegistry; handed: Handed[] } {
  const handed: Handed[] = []
  const build: Build = ({ config, baseUrl }) => {
    handed.push({ config, baseUrl })
    throw thrown
  }
  return { registry: { ...CONNECTORS, fixture: { ...EXAMPLE_ENTRY, optionsSchema, build } }, handed }
}

/**
 * Runs a command line at the first pass's moment and keeps what it wrote. Unless a test brings a registry, the source `fixture`
 * builds no connector, so no command line reaches a source by mistake; `registry: undefined` is the command's own registry.
 */
async function typed(argv: string[], env: RecorderHost["env"] = {}, seams: Partial<RecorderCommandSeams> = {}): Promise<Ended> {
  const stdout: string[] = []
  const stderr: string[] = []
  const host = { env, stdout: { write: (text: string) => stdout.push(text) }, stderr: { write: (text: string) => stderr.push(text) } }
  const status = await runRecorder(argv, host, { clock: new FakeClock(Date.parse(AT)), registry: unbuilt().registry, ...seams })
  return { status, stdout: stdout.join(""), stderr: stderr.join("") }
}

/**
 * An account of the example source as the command reaches it: a stand-in on this Mac, a core whose setting holds for the source
 * what `setting` makes of the stand-in's address, nothing where that is undefined, and a folder to write into.
 */
async function staged(setting: (address: string) => string | undefined = (address) => address): Promise<Staged> {
  const server = await exampleSourceServer()
  const core = await ownTestCore()
  const address = setting(server.address)
  if (address !== undefined) await core.client.call("settings.set", { changes: { "sources.endpoints": { fixture: address } } })
  const out = ownTempHome().home
  return {
    typed: (argv, env = SECRET, registry = registryOf()) => typed([...argv, "--home", core.home, "--out", out], env, { registry }),
    asked: server.asked,
    core,
    out,
    file: recordedSourcePath("example", "recorded", out)
  }
}

/** The records of a core's log that tell of a connection that ended. */
function connectionsClosed(core: TestCore): LogRecord[] {
  return core.platform.logger.records.filter(({ scope, event }) => scope === "rpc" && event === "connection_closed")
}

describe("secretVariable", () => {
  test.each([
    ["github", "token", "KUROKO_RECORD_GITHUB_TOKEN"],
    ["linear", "apiKey", "KUROKO_RECORD_LINEAR_API_KEY"],
    ["fixture", "token", "KUROKO_RECORD_FIXTURE_TOKEN"],
    ["google-calendar", "refreshToken", "KUROKO_RECORD_GOOGLE_CALENDAR_REFRESH_TOKEN"]
  ])("names the variable of a source's slot: of %s and %s it is %s", (source, slot, variable) => {
    expect(secretVariable(source, slot)).toBe(variable)
  })
})

describe("RECORDER_USAGE", () => {
  test("says how each of the two commands is used, in eleven lines of which the longest has 121 characters", () => {
    const usage = RECORDER_USAGE.split("\n")

    expect(RECORDER_COMMANDS).toEqual(["record", "probe"])
    // A command's own line is the one that is set in by two blanks.
    expect(usage.filter((line) => /^ {2}\S/.test(line)).map((line) => line.trim().split(" ")[0])).toEqual([...RECORDER_COMMANDS])
    expect(usage).toHaveLength(11)
    expect(Math.max(...usage.map((line) => line.length))).toBe(121)
  })

  test.each([
    "--container",
    "--since",
    "--options",
    "--during",
    "--planted",
    "--replace",
    "--header",
    "--reads",
    "--out",
    "--home",
    "--after-removals"
  ])("names the flag %s", (flag) => {
    expect(RECORDER_USAGE).toContain(flag)
  })
})

describe("runRecorder", () => {
  test("pointed by the setting at a stand-in server, records the example source in two passes and the suite replays the file", async () => {
    const account = await staged()
    const { file, out } = account

    const first = await account.typed([...RECORD, ...NAMED])
    const second = await account.typed([...RECORD, ...NAMED, "--after-removals"])

    expect(first).toEqual({
      status: 0,
      stdout: printed([
        ...FEED,
        '  "Robin Example" stands for a text of the account in 4 responses',
        "the shared suite: 16 of 16 checks pass on the source as it answers",
        `asked the source 7 times, and wrote ${file}`,
        NEXT
      ]),
      stderr: ""
    })
    expect(second).toEqual({
      status: 0,
      stdout: printed([
        ...ASKED_BY_ID,
        "the shared suite: 18 of 18 checks pass on the source as it answers",
        `asked the source 14 times, and wrote ${file}`
      ]),
      stderr: ""
    })
    expect(account.asked).toHaveLength(21)
    expect(recordingFiles(out)).toEqual(["example/recorded.json", "example/recorded.shape.json"])
    expect(filesHolding(out, EXAMPLE_TOKEN)).toEqual([])
    const recorded = loadRecordedSource("example", "recorded", out)
    const secret = (): Promise<string> => Promise.resolve(EXAMPLE_TOKEN)
    const replayed = await outcomes({
      build: ({ files, http, sockets, workers, clock, logger }) =>
        EXAMPLE_ENTRY.build({ config: recorded.config, files, http, sockets, workers, clock, logger, secret }),
      hosts: [...EXAMPLE_HOSTS],
      recorded
    })
    expect(Object.keys(replayed)).toHaveLength(18)
    expect(replayed).toEqual(allPassed(...Object.keys(replayed)))
  })

  test("probes through the same setting, and looks for the source's recordings in the folder it is given", async () => {
    const account = await staged()

    const { status, stdout, stderr } = await account.typed(["probe", "fixture", ...BOTH_CONTAINERS, "--during", DURING])

    const said = stdout.split("\n")
    expect({ status, stderr }).toEqual({ status: 0, stderr: "" })
    expect(said.slice(0, 2)).toEqual([PROBED, CHECKED])
    expect(said).toContain("read 1 of chat, from no cursor: 4 batches, 7 events, 0 failures")
    expect(said).toContain("  issue upsert: 3, 2 after 2026-10-10T09:04:00.000Z")
    // The repository's own folder holds the file written for the example source by hand: the folder given holds nothing.
    expect(said.slice(-2)).toEqual([NOTHING_TO_HOLD_AGAINST, ""])
    expect(said).toHaveLength(33)
    expect(account.asked).toHaveLength(11)
  })

  test("with --home and no address set for the source, nothing is built and nothing asked", async () => {
    const account = await staged(() => undefined)
    const { registry, handed } = unbuilt()
    const noAddress = (source: string): string =>
      `the core serving ${account.core.home} holds no address for the source ${source}: set sources.endpoints there, ${LEAVE_HOME_OUT}`

    expect(await account.typed(["probe", "fixture"], SECRET, registry)).toEqual(stopped(noAddress("fixture")))
    expect(await account.typed([...RECORD, "--after-removals"], SECRET, registry)).toEqual(stopped(noAddress("fixture")))
    // A name that is no source's has no address in any setting, whatever every object holds under that name.
    expect(await account.typed(["probe", "larkspur"], SECRET, registry)).toEqual(stopped(noAddress("larkspur")))
    expect(await account.typed(["probe", "constructor"], SECRET, registry)).toEqual(stopped(noAddress("constructor")))

    expect(handed).toEqual([])
    expect(account.asked).toEqual([])
  })

  test.each([
    ["holds no address for the source", (): undefined => undefined],
    ["holds one, with which the command goes on", (address: string): string => `${address}/graphql`]
  ])("closes its connection to a core that %s", async (_what, setting) => {
    const account = await staged(setting)

    expect((await account.typed(["probe", "fixture"])).status).toBe(1)
    // A core hears that a connection ended once the command has let go of it: each of its answers gives it the time to.
    while (connectionsClosed(account.core).length === 0) await account.core.client.call("health", {})

    // The test's own connection is the one that is left.
    expect(connectionsClosed(account.core).map(({ fields }) => fields.connections)).toEqual([1])
  })

  test("reads the secret from its own variable alone", async () => {
    const account = await staged()
    // What `kuroko sources connect` reads a credential from, a variable that names no source, and another source's.
    const others = {
      KUROKO_SOURCE_TOKEN: EXAMPLE_TOKEN,
      KUROKO_SOURCE_FIXTURE_TOKEN: EXAMPLE_TOKEN,
      KUROKO_RECORD_TOKEN: EXAMPLE_TOKEN,
      KUROKO_RECORD_GITHUB_TOKEN: EXAMPLE_TOKEN
    }

    expect(await account.typed(["probe", "fixture"], others)).toEqual(misread(SET_THE_SECRET))
    for (const held of ["", "  \n", "made-up\ntoken", "made-up-tökén", "x".repeat(1_025)]) {
      const ended = await account.typed(["probe", "fixture"], { ...others, [VARIABLE]: held })
      expect(ended, JSON.stringify(held)).toEqual(misread(SET_THE_SECRET))
    }

    expect(account.asked).toEqual([])
  })

  test("drops the white space around the secret, as a core does around a key of its environment", async () => {
    const account = await staged()

    const { status, stdout } = await account.typed(["probe", "fixture"], { [VARIABLE]: `  ${EXAMPLE_TOKEN}\r\n` })

    expect(status).toBe(0)
    expect(stdout.split("\n")[1]).toBe(CHECKED)
    expect(account.asked).toEqual(["/v1/me"])
  })

  test("finds what the command line gets wrong before it reads the secret", async () => {
    const planted = ["--planted", "okapi-harbor"]

    expect(await typed(["record", "fixture", "--nope"])).toEqual(misread(UNREADABLE))
    expect(await typed(["record", "fixture", "--during", "tuesday"])).toEqual(misread("--during cannot be read"))
    expect(await typed(["record", "fixture", "--container", "chat", "--during", DURING])).toEqual(misread(NEEDS_PLANTED))
    expect(await typed(["record", "fixture", "--container", "chat", "--during", DURING, ...planted])).toEqual(misread(SET_THE_SECRET))
  })

  test.each([
    [["wombat", "--nope", "--since", "soon", "--options", "{", "--replace", "maya", "--during", "tuesday"], NO_COMMAND],
    [["record", "--nope", "--since", "soon", "--options", "{", "--replace", "maya", "--during", "tuesday"], UNREADABLE],
    [["record", "--since", "soon", "--options", "{", "--replace", "maya", "--during", "tuesday"], NO_SOURCE],
    [["record", "fixture", "--since", "soon", "--options", "{", "--replace", "maya", "--during", "tuesday"], "--since cannot be read"],
    [["record", "fixture", "--options", "{", "--replace", "maya", "--during", "tuesday"], "--options cannot be read"],
    [["record", "fixture", "--replace", "maya", "--during", "tuesday"], REPLACE_WHAT],
    [["record", "fixture", "--during", "tuesday"], "--during cannot be read"],
    [["record", "fixture"], NEEDS_CONTAINER],
    [["record", "fixture", "--container", "chat"], NEEDS_DURING],
    [["record", "fixture", "--container", "chat", "--during", DURING], NEEDS_PLANTED],
    [["record", "fixture", "--container", "chat", "--during", DURING, "--planted", "okapi-harbor"], SET_THE_SECRET]
  ])("of what %j gets wrong, says the first in a fixed order: %s", async (argv, reason) => {
    expect(await typed(argv)).toEqual(misread(reason))
  })

  test("reads the secret before it asks a core", async () => {
    const { home } = ownTempHome()

    expect(await typed(["probe", "fixture", "--home", home])).toEqual(misread(SET_THE_SECRET))
  })

  test.each([
    [["--planted", "quince-lantern"], SECRET, "", "1 of the planted texts are in nothing the source said"],
    [
      ["--planted", "okapi-harbor", "--replace", "Mia Okafor=Robin Example"],
      SECRET,
      '  "Robin Example" stands for a text of the account in 0 responses\n',
      "1 of the texts to replace are in nothing the source said: correct the text, or leave that --replace out"
    ],
    [["--planted", "okapi-harbor"], ANOTHER_SECRET, "", "api.example.test answered GET /v1/me with 401: a recording holds no refusal"]
  ])("says a stop of a pass in its own words, and writes nothing: %j", async (flags, env, stdout, reason) => {
    const account = await staged()

    const ended = await account.typed(["record", "fixture", ...BOTH_CONTAINERS, "--during", DURING, ...flags], env)

    expect(ended).toEqual({ status: 1, stdout, stderr: `kuroko recorder: ${reason}\n` })
    expect(recordingFiles(account.out)).toEqual([])
  })

  test("exits with 1 where checks of the suite failed, with each said in its two lines and the file written all the same", async () => {
    // The pass's own read of its two streams is whole, and every read the suite makes ends in a parser's error.
    let reads = 0
    const failing = withMember((_options, connector) => ({
      async *sync(stream, cursor, window, signal) {
        reads += 1
        if (reads > 2) throw new SyntaxError("quince-lantern is not valid JSON")
        yield* connector.sync(stream, cursor, window, signal)
      }
    }))
    const account = await staged()

    const ended = await account.typed(RECORD, SECRET, failing)

    expect(ended).toEqual({
      status: 1,
      stdout: printed([
        ...FEED,
        ...READING.flatMap((name) => [`failed: ${name}`, "  ended as SyntaxError"]),
        "the shared suite: 2 of 16 checks pass on the source as it answers",
        `asked the source 7 times, and wrote ${account.file}`,
        NEXT
      ]),
      stderr: ""
    })
    expect(fs.existsSync(account.file)).toBe(true)
  })

  test("exits with 1 where a probe's check did not pass, with what it came to on stdout", async () => {
    const account = await staged()

    expect(await account.typed(["probe", "fixture"], ANOTHER_SECRET)).toEqual({
      status: 1,
      stdout: printed([
        PROBED,
        "check: auth_failed; no identity named; 0 permissions missing; 0 containers offered",
        "  GET api.example.test/v1/me 401",
        UNREAD,
        NOTHING_TO_HOLD_AGAINST
      ]),
      stderr: ""
    })
    expect(account.asked).toEqual(["/v1/me"])
  })

  test("keeps a header given with --header, and sends a read that is posted to a path given with --reads and to no other", async () => {
    const posting = withMember(({ http, baseUrl, secret }, connector) => ({
      async check(signal) {
        const headers = { authorization: `Bearer ${await secret("token")}` }
        await http.fetch(`${baseUrl ?? ""}/graphql`, { method: "POST", headers, body: VIEWER, signal })
        return connector.check(signal)
      }
    }))
    const account = await staged()

    const unnamed = await account.typed(["probe", "fixture", "--header", "x-request-id"], SECRET, posting)
    expect(account.asked).toEqual([])
    const named = await account.typed(["probe", "fixture", "--header", "x-request-id", "--reads", "/graphql"], SECRET, posting)

    expect(unnamed).toEqual({
      status: 1,
      stdout: printed([PROBED, "check, ended as RecordingStoppedError", UNREAD, NOTHING_TO_HOLD_AGAINST]),
      stderr: ""
    })
    expect(named).toEqual({
      status: 0,
      stdout: printed([
        PROBED,
        CHECKED,
        "  container chat public",
        "  container tracker private",
        "  POST api.example.test/graphql Viewer 500 x-request-id=1",
        "  GET api.example.test/v1/me 200 x-request-id=2",
        NOTHING_TO_HOLD_AGAINST
      ]),
      stderr: ""
    })
    expect(account.asked).toEqual(["/graphql", "/v1/me"])
  })

  test("builds the connector from the containers in the order given, the moment nothing older is read from, and the options", async () => {
    const { registry, handed } = unbuilt(undefined, z.strictObject({ pageSize: z.int() }))
    const account = ["--container", "tracker", "--container", "chat", "--since", "2026-10-01T00:00:00.000Z", "--options", '{"pageSize":3}']

    await typed(["probe", "fixture", ...account], SECRET, { registry })
    await typed(["record", "fixture", ...account, "--during", DURING, "--planted", "okapi-harbor"], SECRET, { registry })

    const config = { containers: ["tracker", "chat"], since: "2026-10-01T00:00:00.000Z", options: { pageSize: 3 } }
    expect(handed).toEqual([
      { config, baseUrl: undefined },
      { config, baseUrl: undefined }
    ])
  })

  test("asks no core without --home, whatever the environment names: the source is asked at its own address", async () => {
    const account = await staged()
    const { registry, handed } = unbuilt()
    const env = { ...SECRET, KUROKO_HOME: account.core.home }

    // The command's own registry, in which the source of made-up events has no host.
    expect(await typed(["probe", "fixture"], env, { registry: undefined })).toEqual(stopped(MAKES_NO_REQUEST))
    await typed(["probe", "fixture"], env, { registry })

    expect(handed).toEqual([{ config: { containers: [], since: null, options: {} }, baseUrl: undefined }])
    expect(account.asked).toEqual([])
  })

  test.each([[[]], [["wombat"]], [["wombat", "fixture"]], [["Record", "fixture"]], [["--container", "chat", "record", "fixture"]]])(
    "of %j says that the first word is to be record or probe",
    async (argv) => {
      expect(await typed(argv, SECRET)).toEqual(misread(NO_COMMAND))
    }
  )

  test.each([
    [["probe", "fixture", "--nope"]],
    [["probe", "fixture", "-c", "chat"]],
    [["probe", "fixture", "--during"]],
    [["record", "fixture", "--after-removals=now"]],
    [["probe", "fixture", "--container", "--during", DURING]]
  ])("of %j says that the options cannot be read, and repeats none of them", async (argv) => {
    expect(await typed(argv, SECRET)).toEqual(misread(UNREADABLE))
  })

  test.each([[["--planted", "okapi-harbor"]], [["--after-removals"]]])(
    "takes %j for no option of a probe: it is a recording's alone",
    async (flags) => {
      expect(await typed(["probe", "fixture", ...flags], SECRET)).toEqual(misread(UNREADABLE))
    }
  )

  test.each([[["probe"]], [["record"]], [["probe", "fixture", "linear"]], [["record", "--container", "chat"]]])(
    "of %j says to name one source",
    async (argv) => {
      expect(await typed(argv, SECRET)).toEqual(misread(NO_SOURCE))
    }
  )

  test.each([
    ["--during", "tuesday"],
    ["--during", "2026-10-10"],
    ["--during", "2026-10-10T09:04:00Z"],
    ["--during", "2026-10-10T09:04:00.000+00:00"],
    ["--during", ""],
    ["--since", "2026-10-10 09:04:00.000Z"],
    ["--since", "soon"],
    // Each has the form of a time and is none: a day its month lacks, an hour its day lacks, a month the year lacks.
    ["--during", "2026-02-31T00:00:00.000Z"],
    ["--since", "2026-10-10T24:00:00.000Z"],
    ["--since", "2026-13-01T00:00:00.000Z"],
    // A time there is, of a year that no time is stored with.
    ["--since", "+010000-01-01T00:00:00.000Z"],
    ["--options", "pageSize=3"],
    ["--options", "{"],
    ["--options", "[3]"],
    ["--options", "null"],
    ["--options", '"pageSize"'],
    ["--options", "3"],
    ["--options", ""]
  ])("of %s %j says that it cannot be read", async (flag, value) => {
    expect(await typed(["probe", "fixture", flag, value], SECRET)).toEqual(misread(`${flag} cannot be read`))
  })

  test.each([
    ["--during", "2026-10-10T09:04:00.000Z"],
    ["--since", "2026-02-28T23:59:59.999Z"],
    ["--options", "{}"],
    ["--options", '{"pageSize":3,"labels":["bug",null],"nested":{"deep":true}}']
  ])("takes %s %j, and goes on to the secret", async (flag, value) => {
    expect(await typed(["probe", "fixture", flag, value])).toEqual(misread(SET_THE_SECRET))
  })

  test.each([
    ["maya"],
    ["=Robin Example"],
    ["maya="],
    ['maya="Robin"'],
    ['ma"ya=Robin Example'],
    ["maya=Robin\\Example"],
    ["ma\\ya=Robin Example"],
    ["maya=Röbin Example"],
    ["mäya=Robin Example"],
    ["maya=Robin\tExample"],
    ["maya=Robin\nExample"],
    ["maya=bob"]
  ])("of the pair %j, given behind one that is well formed, says what --replace takes", async (pair) => {
    expect(await typed(["probe", "fixture", "--replace", "kkdev=tallybrook-dev", "--replace", pair], SECRET)).toEqual(misread(REPLACE_WHAT))
  })

  test("takes a planted or made-up text of four characters and refuses one of three", async () => {
    const account = ["record", "fixture", "--container", "chat", "--during", DURING]

    expect(await typed([...account, "--planted", "abc"])).toEqual(misread(NEEDS_PLANTED))
    expect(await typed([...account, "--planted", "okapi-harbor", "--planted", "abc"])).toEqual(misread(NEEDS_PLANTED))
    expect(await typed([...account, "--planted", "abcd"])).toEqual(misread(SET_THE_SECRET))
    expect(await typed(["probe", "fixture", "--replace", "maya=bob"])).toEqual(misread(REPLACE_WHAT))
    expect(await typed(["probe", "fixture", "--replace", "maya=bobs"])).toEqual(misread(SET_THE_SECRET))
  })

  test("takes a text of the account of 1 to 200 characters and a made-up one of up to 200, and refuses one of 201", async () => {
    const long = "x".repeat(200)

    expect(await typed(["probe", "fixture", "--replace", `m=${long}`])).toEqual(misread(SET_THE_SECRET))
    expect(await typed(["probe", "fixture", "--replace", `${long}=bobs`])).toEqual(misread(SET_THE_SECRET))
    expect(await typed(["probe", "fixture", "--replace", `m=${long}x`])).toEqual(misread(REPLACE_WHAT))
    expect(await typed(["probe", "fixture", "--replace", `${long}x=bobs`])).toEqual(misread(REPLACE_WHAT))
  })

  test("takes a pair whose texts hold a space, an apostrophe and whatever else a JSON body writes as it was typed", async () => {
    const pair = "Maya O'Brien <maya@mail>=Robin Example (dev) #1 ~ {ok}"

    expect(await typed(["probe", "fixture", "--replace", pair])).toEqual(misread(SET_THE_SECRET))
  })

  test("splits a pair at its first equals sign, so a made-up text may hold one and a text of the account none", async () => {
    const tooLong = `m=${"x".repeat(150)}=${"y".repeat(150)}`

    // Split there, the made-up text holds the account's, which the session refuses; split at the last, the command would go on.
    expect(await typed(["probe", "fixture", "--replace", "abcd=xy=abcd"], SECRET)).toEqual(stopped(HOLDS_THE_ACCOUNTS))
    // Behind its first sign this pair has 301 characters: that its second sign would split it into two texts that fit changes nothing.
    expect(await typed(["probe", "fixture", "--replace", tooLong], SECRET)).toEqual(misread(REPLACE_WHAT))
  })

  test("asks of a probe neither a container, nor a moment, nor a planted text", async () => {
    const { registry, handed } = unbuilt()

    const { stdout } = await typed(["probe", "fixture"], SECRET, { registry })

    expect(stdout).toBe(printed([PROBED]))
    expect(handed).toHaveLength(1)
  })

  test.each([
    ["in which no socket lies", "ENOENT", ({ home }: TempHome): Promise<string> => Promise.resolve(home)],
    [
      "whose socket nothing serves",
      "ECONNREFUSED",
      ({ home, paths }: TempHome): Promise<string> => leaveStaleSocket(paths.socket).then(() => home)
    ],
    [
      "whose path is longer than a socket's may be",
      "error",
      ({ home }: TempHome): Promise<string> => Promise.resolve(path.join(home, "x".repeat(100)))
    ]
  ])("with --home and a folder %s, says that no core serves it (%s)", async (_what, code, folderIn) => {
    const { registry, handed } = unbuilt()
    const folder = await folderIn(ownTempHome())

    expect(await typed(["probe", "fixture", "--home", folder], SECRET, { registry })).toEqual(
      stopped(`no core serves ${folder} (${code}): start one there, ${LEAVE_HOME_OUT}`)
    )
    expect(handed).toEqual([])
  })

  test("says that a source has no connector, and asks for no secret of it", async () => {
    const recording = ["record", "larkspur", "--container", "team-1", "--during", DURING, "--planted", "okapi-harbor"]

    expect(await typed(["probe", "larkspur"])).toEqual(stopped("no connector exists for the source larkspur"))
    expect(await typed(recording)).toEqual(stopped("no connector exists for the source larkspur"))
    expect(await typed(["probe", "constructor"])).toEqual(stopped("no connector exists for the source constructor"))
  })

  test("says what the session refuses of a made-up text and of a header, before a connector is built", async () => {
    const { registry, handed } = unbuilt()
    const refused = (flags: string[]): Promise<Ended> => typed(["probe", "fixture", ...flags], SECRET, { registry })

    expect(await refused(["--replace", "mylogin=mylogin-example"])).toEqual(stopped(HOLDS_THE_ACCOUNTS))
    expect(await refused(["--header", "set-cookie"])).toEqual(stopped(`${NEVER_KEPT}: set-cookie`))
    expect(await refused(["--header", "x-request-id", "--header", "Authorization"])).toEqual(stopped(`${NEVER_KEPT}: authorization`))
    expect(handed).toEqual([])
  })

  test("with --home and an address there that has a path, says that a stand-in is asked at its root", async () => {
    const account = await staged((address) => `${address}/graphql`)
    const { registry, handed } = unbuilt()

    expect(await account.typed(["probe", "fixture"], SECRET, registry)).toEqual(stopped(HAS_A_PATH))

    expect(handed).toEqual([])
    expect(account.asked).toEqual([])
  })

  test("says a configuration the connector refuses in the registry's own words", async () => {
    const { registry, handed } = unbuilt()

    expect(await typed([...RECORD, "--options", '{"pageSize":3}'], SECRET, { registry })).toEqual(
      stopped("the fixture connector's config is invalid: options: unrecognized_keys")
    )
    expect(handed).toEqual([])
  })

  test.each([
    ["has no code", new TypeError("okapi-harbor"), "error"],
    ["has one", Object.assign(new Error("okapi-harbor"), { code: "EACCES" }), "EACCES"]
  ])("says an error of another make by its code alone, also where it %s", async (_what, thrown, code) => {
    const { registry } = unbuilt(thrown)

    expect(await typed(RECORD, SECRET, { registry })).toEqual(stopped(`it failed (${code})`))
  })
})
