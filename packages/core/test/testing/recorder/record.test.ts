import fs from "node:fs"
import path from "node:path"
import { RpcError } from "@kuroko/protocol"
import { describe, expect, test } from "vitest"
import type { Connector, Reading, SourceEvent } from "../../../src/connectors/contract"
import { type ConnectorEntry, type ConnectorRegistry, CONNECTORS } from "../../../src/connectors/registry"
import {
  EXAMPLE_ENTRY,
  EXAMPLE_HOSTS,
  FakeClock,
  loadRecordedSource,
  type RecordedSourceFile,
  recordedSourcePath,
  scanRecordings,
  shapeProblems
} from "../../../src/testing/index"
import type { Seen } from "../../../src/testing/recorder/lists"
import { objectLines, record, type RecordingRequest } from "../../../src/testing/recorder/record"
import { recordingFiles } from "../../../src/testing/recorder/scan"
import { shapePath } from "../../../src/testing/recorder/shape"
import { RecordingStoppedError } from "../../../src/testing/recorder/tape"
import { at, issue, message, removal } from "../../ingest/support"
import { EXAMPLE_TOKEN, exampleSourceServer } from "../../platform/exampleSourceServer"
import { filesHolding, ownTempHome } from "../../platform/support"
import { ABSENCE, allPassed, ALWAYS, DELETION, EDIT, outcomes } from "../support"

type Build = ConnectorEntry<"fixture">["build"]

const AT = "2026-10-10T10:00:00.000Z"
const DURING = "2026-10-10T09:04:00.000Z"
const A_MINUTE_ON = "2026-10-10T10:01:00.000Z"
const CHAT_PAGES = [0, 1, 2, 3].map((page) => `/v1/streams/chat/pages/${page}`)
const TRACKER_PAGES = [0, 1].map((page) => `/v1/streams/tracker/pages/${page}`)
// What a first pass asks the stand-in for itself: who the account is, then every page of the feed, once.
const ONE_WHOLE_READ = ["/v1/me", ...CHAT_PAGES, ...TRACKER_PAGES]
const BY_ID = ["m1", "m4", "issue-1", "issue-2", "issue-3"].map((id) => `/v1/items/${id}`)
const ID_PAGES = ["/v1/streams/chat/ids/0", "/v1/streams/chat/ids/1", "/v1/streams/tracker/ids/0"]
// What a second pass asks it for: off the record, who the account is and each object the feed left live; then, as the suite
// asks, each of those again and every page of the listing. No page of the feed is among them.
const AFTER_REMOVALS = ["/v1/me", ...BY_ID, ...BY_ID, ...ID_PAGES]
// What the stand-in sends with every answer that a recording keeps.
const KEPT = { "content-type": "application/json", date: "Sat, 10 Oct 2026 10:00:00 GMT" }
const BOTH_FILES = ["example/recorded.json", "example/recorded.shape.json"]
// The example's file as it lies on disk: the stand-in answers from it.
const WRITTEN = JSON.parse(fs.readFileSync(recordedSourcePath("example", "written"), "utf8")) as RecordedSourceFile

const SHOWN = ALWAYS[10]
const CREDENTIAL = "says of a credential the source takes who it acts as and what it offers to read"
const PLANTED = "keeps what the source said out of every log record, error message and stored reason"
const LISTING = "lists exactly the live objects of the kinds it says it lists, also when the listing stops after any page and resumes"
const ANSWERS_BY_ID = "asked by id, answers with the version the log holds, a deletion or a disappearance, and adds nothing"
/** The checks the suite registers for a first pass of the example source, in the order it registers them. */
const CHECKS = [...ALWAYS, EDIT, DELETION, ABSENCE, CREDENTIAL, PLANTED]
/** Those of them that read the feed: the two others ask who the account is, and which streams there are. */
const READING = CHECKS.filter((name) => name !== SHOWN && name !== CREDENTIAL)

/** What the first pass says of the example source before the suite judges it: the feed's objects, and the made-up name. */
const PROPOSED = [
  "first pass at 2026-10-10T10:00:00.000Z: the feed holds 10 versions of 7 objects",
  '  message m1, 2 versions, edited: "The rollout starts on Tuesday, says okapi-harbor."',
  '  message m2, 2 versions, deleted: "Who owns the checklist?"',
  '  message m3, 2 versions, out of sight: "The checklist is in the tracker."',
  '  message m4, 1 version: "Okapi-harbor went out with the rollout."',
  '  issue issue-1, 1 version: "Rotate the signing keys"',
  '  issue issue-2, 1 version: "Draft the rollback note"',
  '  issue issue-3, 1 version: "Archive the okapi-harbor dashboards"',
  '  "Robin Example" stands for a text of the account in 4 responses'
]
/** What a first pass says last of a source that lists what it holds or answers by id. */
const NEXT = "make the scenario's removals now, then run the same command with --after-removals"
/** What the second pass says of the example source before the suite judges it: what asking by id showed, and the made-up name. */
const ASKED_BY_ID = [
  "second pass: asked by id, 3 are still there, 1 deleted, 1 out of sight",
  '  issue issue-2, 1 version, deleted: "Draft the rollback note"',
  '  issue issue-3, 1 version, out of sight: "Archive the okapi-harbor dashboards"',
  '  "Robin Example" stands for a text of the account in 3 responses'
]
/** The members of the file a first pass of the example source writes, in their order: a second pass adds two behind them. */
const FIRST_PASS_MEMBERS = [
  "source",
  "origin",
  "config",
  "at",
  "during",
  "exchanges",
  "holds",
  "edited",
  "deleted",
  "missing",
  "credential",
  "planted"
]
const NEVER_PLANTED = "1 of the planted texts are in nothing the source said"
const NEVER_MET = "1 of the texts to replace are in nothing the source said: correct the text, or leave that --replace out"
const REFUSED_SECRET = "api.example.test answered GET /v1/me with 401: a recording holds no refusal"
const REFUSED_UNKNOWN = "api.example.test answered GET /v1/unknown with 401: a recording holds no refusal"
const NO_FIRST_PASS = "no first pass of example is recorded there: run the command without --after-removals first"
const OTHER_OPTIONS = "the first pass was made with other options: run the same command, with --after-removals added"
const NOT_THE_FIRST = "the account, or a text to replace, is not the first pass's: run the same command, with --after-removals added"
const ONLY_READ = "the connector of example neither lists what it holds nor answers by id: its first pass is its recording"

// Made-up events of a chat and of a tracker, for the lines that are said of a feed's objects.
const FIRST = message("m1")
const EDITED = message("m1", { text: "The rollout starts on Tuesday." }, { occurredAt: at(5) })
const DOOMED = message("m2", { text: "Who owns the checklist?" }, { occurredAt: at(1) })
const REMOVED = removal("tombstone", DOOMED, at(6))
const TICKET = issue("issue-1", {}, { occurredAt: at(3) })
const M1 = { source: "slack", objectId: "m1" }
const M2 = { source: "slack", objectId: "m2" }

/** What a test holds of an account of the example source, asked at a stand-in of the test's own. */
interface Staged {
  /**
   * Makes a pass with `over` laid over what the account was staged with, at `now`: the first pass's moment when omitted. Its
   * own clock is `timers`, standing at `now`; one that nothing moves when omitted.
   */
  pass(over?: Partial<RecordingRequest>, now?: string, timers?: FakeClock): Promise<boolean>
  /** What the last pass said, in order. */
  said: string[]
  /** The path of every request the last pass sent the stand-in, in order. */
  asked: string[]
  /** The folder the passes write under. */
  root: string
  /** Where the passes write their file. */
  file: string
}

/** A registry whose source `fixture` is the example's, its connector built by `build` where a test brings one. */
function registryOf(build: Build = EXAMPLE_ENTRY.build): ConnectorRegistry {
  return { ...CONNECTORS, fixture: { ...EXAMPLE_ENTRY, build } }
}

/** The example's connector with members replaced: what a test's own registry builds. */
function withMember(member: (options: Parameters<Build>[0], connector: Connector) => Partial<Connector>): ConnectorRegistry {
  return registryOf((options) => {
    const connector = EXAMPLE_ENTRY.build(options)
    return { ...connector, ...member(options, connector) }
  })
}

/** The example's connector with the moment its clock tells at the end of every address it asks: one that names its window asks so. */
function namingItsMoment(options: Parameters<Build>[0]): Connector {
  const { http, clock } = options
  const named: typeof http.fetch = (input, init) => http.fetch(`${new Request(input).url}?now=${new Date(clock.now()).toISOString()}`, init)
  return EXAMPLE_ENTRY.build({ ...options, http: { ...http, fetch: named } })
}

/**
 * The example source whose reads, counted over every connector built from it, each begin with `first` from the fifth on: the
 * pass's own read of its two streams and the suite's first are whole, and every read after them ends as `first` ends.
 */
function fromTheFifthRead(first: () => void): ConnectorRegistry {
  let reads = 0
  return withMember((_options, connector) => ({
    async *sync(stream, cursor, window, signal) {
      reads += 1
      if (reads >= 5) first()
      yield* connector.sync(stream, cursor, window, signal)
    }
  }))
}

/**
 * The example source whose every read two minutes after the pass's moment first asks for something with no credential, which the
 * stand-in refuses. Such a read is the third the suite's first check makes of each stream. `reads` counts every read there was.
 */
function refusedTwoMinutesOn(swallowed: boolean): { registry: ConnectorRegistry; reads(): number } {
  let reads = 0
  const registry = withMember(({ http, clock, baseUrl }, connector) => ({
    async *sync(stream, cursor, window, signal) {
      reads += 1
      if (clock.now() === Date.parse(AT) + 120_000) {
        const asking = http.fetch(`${baseUrl ?? ""}/v1/unknown`, { signal })
        // Swallowed, the refusal lets the read go on: what stopped the recording is then known to the tape alone.
        await (swallowed ? asking.catch(() => {}) : asking)
      }
      yield* connector.sync(stream, cursor, window, signal)
    }
  }))
  return { registry, reads: () => reads }
}

/**
 * An account of the example source with a stand-in and a folder of its own, and a test's own laid over what its passes are made
 * with. A pass is the first one, made at `now`, unless it is told otherwise.
 */
async function staged(own: Partial<RecordingRequest> = {}, now = AT): Promise<Staged> {
  const server = await exampleSourceServer()
  const root = ownTempHome().home
  const said: string[] = []
  const asked: string[] = []
  const request: RecordingRequest = {
    source: "fixture",
    registry: registryOf(),
    config: { containers: ["chat", "tracker"], since: null, options: {} },
    replacements: [{ from: "Maya Okafor", to: "Robin Example" }],
    headers: [],
    reads: [],
    secrets: { token: EXAMPLE_TOKEN },
    endpoint: server.address,
    during: DURING,
    planted: ["okapi-harbor"],
    root,
    afterRemovals: false,
    ...own
  }
  const pass = async (over: Partial<RecordingRequest> = {}, madeAt = now, timers = new FakeClock(Date.parse(madeAt))): Promise<boolean> => {
    const before = server.asked.length
    said.length = 0
    try {
      return await record({ ...request, ...over }, { clock: timers, say: (line) => void said.push(line) })
    } finally {
      asked.splice(0, asked.length, ...server.asked.slice(before))
    }
  }
  return { pass, said, asked, root, file: recordedSourcePath("example", "recorded", root) }
}

/**
 * The example source with every batch of a read asking not to be read again before a minute after the pass's moment: what a
 * connector that keeps a pace asks while it reads. A read made at an earlier moment is asked to wait for longer.
 */
function pacedToAMinuteOn(): ConnectorRegistry {
  return withMember((_options, connector) => ({
    async *sync(stream, cursor, window, signal) {
      for await (const batch of connector.sync(stream, cursor, window, signal)) yield { ...batch, resumeAt: A_MINUTE_ON }
    }
  }))
}

/** The connector `build` makes with neither `fetch` nor `listIds`: one that can only be read, whose first pass is its recording. */
function readOnly(build: Build = EXAMPLE_ENTRY.build): Build {
  return (options) => {
    const { fetch: _fetch, listIds: _listIds, ...read } = build(options)
    return read
  }
}

/** The example source whose every answer by id is what `changed` makes of it, with the members in `others` replaced too. */
function answeringById(changed: (reading: Reading) => Reading, others: Partial<Connector> = {}): ConnectorRegistry {
  return withMember((_options, connector) => ({
    ...others,
    async fetch(stream, items, signal) {
      if (connector.fetch === undefined) throw new Error("the example connector cannot be asked by id")
      return changed(await connector.fetch(stream, items, signal))
    }
  }))
}

/** A reading with nothing of the object left in it: no event, no entry of gone, and no failure. */
function holdingNothingOf(objectId: string): (reading: Reading) => Reading {
  return (reading) => ({
    ...reading,
    events: reading.events.filter((event) => event.objectId !== objectId),
    gone: reading.gone.filter((item) => item.objectId !== objectId),
    failures: reading.failures.filter((failure) => failure.objectId !== objectId)
  })
}

/** Events as a read of one stream yielded them, in their order. */
function seenIn(stream: string, ...events: SourceEvent[]): Seen[] {
  return events.map((event) => ({ stream, event }))
}

/**
 * How each check of the suite ends on the file the passes wrote under `root`, played back on plain doubles to the connector
 * `build` makes from the file's own configuration.
 */
function replayed(root: string, build: Build = EXAMPLE_ENTRY.build): Promise<Record<string, string>> {
  const recorded = loadRecordedSource("example", "recorded", root)
  const secret = (): Promise<string> => Promise.resolve(EXAMPLE_TOKEN)
  return outcomes({
    build: ({ files, http, sockets, workers, clock, logger }) =>
      build({ config: recorded.config, files, http, sockets, workers, clock, logger, secret }),
    hosts: [...EXAMPLE_HOSTS],
    recorded
  })
}

/** A recorded source's file as it lies on disk. */
function fileAt(file: string): RecordedSourceFile {
  return JSON.parse(fs.readFileSync(file, "utf8")) as RecordedSourceFile
}

/** Exchanges of the example's file as a recording of the stand-in holds them: with the headers it keeps, and the account's name made up. */
function recordedOf(exchanges: RecordedSourceFile["exchanges"] = []): unknown {
  const kept = exchanges.map(({ request, response }) => ({ request, response: { ...response, headers: KEPT } }))
  return JSON.parse(JSON.stringify(kept).replaceAll("Maya Okafor", "Robin Example"))
}

describe("record", () => {
  test("asks the source 7 times, proposes the lists, and writes a file on which 16 of 16 checks passed", async () => {
    const { pass, said, asked, root, file } = await staged()

    expect(await pass()).toBe(true)

    expect(asked).toEqual(ONE_WHOLE_READ)
    expect(said).toEqual([
      ...PROPOSED,
      "the shared suite: 16 of 16 checks pass on the source as it answers",
      `asked the source 7 times, and wrote ${path.join(root, "example", "recorded.json")}`,
      NEXT
    ])
    const written = fileAt(file)
    expect(written).toEqual({
      source: "example",
      origin: { how: "recorded", on: "2026-10-10" },
      config: { containers: ["chat", "tracker"], since: null, options: {} },
      at: AT,
      during: DURING,
      exchanges: recordedOf(WRITTEN.exchanges),
      holds: WRITTEN.holds,
      edited: [{ source: "example", objectId: "m1", sourceVersion: "2026-10-10T09:05:00.000Z" }],
      deleted: [{ source: "example", objectId: "m2" }],
      missing: [{ source: "example", objectId: "m3" }],
      credential: {
        exchanges: recordedOf(WRITTEN.credential?.exchanges),
        identity: { ref: "example:user:u1", name: "Robin Example" },
        containers: ["chat", "tracker"]
      },
      planted: ["okapi-harbor", "Robin Example"]
    })
    expect(written.exchanges).toHaveLength(6)
    expect(written.holds).toHaveLength(10)
    // In the order a file written by hand has its members, and with neither of the two that a second pass adds.
    expect(Object.keys(written)).toEqual(FIRST_PASS_MEMBERS)
    expect(Object.keys(written.credential ?? {})).toEqual(["exchanges", "identity", "containers"])
    expect(recordingFiles(root)).toEqual(BOTH_FILES)
    expect(scanRecordings(root)).toEqual([])
    expect(shapeProblems(root)).toEqual([])
  })

  test("says what comes next, and not for a connector that neither lists nor answers by id", async () => {
    const whole = await staged()
    const read = await staged({ registry: registryOf(readOnly()) })

    expect(await whole.pass()).toBe(true)
    expect(await read.pass()).toBe(true)

    expect(whole.said.at(-1)).toBe(NEXT)
    expect(read.said).toEqual([
      ...PROPOSED,
      "the shared suite: 16 of 16 checks pass on the source as it answers",
      `asked the source 7 times, and wrote ${read.file}`
    ])
  })

  test("writes nothing of the stand-in's address, the account's own name, a dropped header or the secret", async () => {
    const { pass, root } = await staged()

    await pass()

    for (const unwritten of ["127.0.0.1", "Maya Okafor", "set-cookie", "x-request-id", "authorization", EXAMPLE_TOKEN]) {
      expect(filesHolding(root, unwritten), unwritten).toEqual([])
    }
    expect(filesHolding(root, "Robin Example")).toEqual(["example/recorded.json"])
    expect(recordingFiles(root)).toEqual(BOTH_FILES)
  })

  // A pause asked for while the suite reads the tape is handed on: the suite's reads at the moment inside the scenario would else
  // be asked to wait for nearly an hour, and stop the recording.
  test("waits out the feed's pauses of a minute, and passes the suite, which reads the tape with every pause kept", async () => {
    const { pass, said, asked, file } = await staged({ registry: pacedToAMinuteOn() })
    const timers = new FakeClock(Date.parse(AT))
    const ended = { over: false }

    const passing = pass({}, AT, timers)
    void passing.then(
      () => (ended.over = true),
      () => (ended.over = true)
    )
    // The recorder's own clock moves only here, a minute at each turn, which each wait of the pass's own read takes whole.
    while (!ended.over) {
      await timers.turn()
      timers.advance(60_000)
    }

    expect(await passing).toBe(true)
    expect(asked).toEqual(ONE_WHOLE_READ)
    expect(said).toEqual([
      ...PROPOSED,
      "the shared suite: 16 of 16 checks pass on the source as it answers",
      `asked the source 7 times, and wrote ${file}`,
      NEXT
    ])
  })

  test("its file replays on plain doubles, for a connector that shows neither fetch nor listIds", async () => {
    const { pass, root } = await staged()
    await pass()

    expect(await replayed(root, readOnly())).toEqual(allPassed(...CHECKS))
    expect(CHECKS).toHaveLength(16)
  })

  test("asks a connector that names its clock's moment at exactly four moments", async () => {
    const { pass, root, file } = await staged({ registry: registryOf(namingItsMoment) })

    expect(await pass()).toBe(true)

    const moments = fileAt(file).exchanges?.map(({ request }) => new URL(request.url).searchParams.get("now"))
    // No stream's first page is asked a minute after the pass's moment: the suite reads the others whole before it stops one.
    expect(moments).toHaveLength(21)
    // The moment inside the scenario, the pass's own, and one and two minutes after it.
    expect([...new Set(moments)].sort()).toEqual([DURING, AT, "2026-10-10T10:01:00.000Z", "2026-10-10T10:02:00.000Z"])
    // Such a connector is answered only by a response to the very address it asks: the file holds one for every read of the suite.
    expect(await replayed(root, readOnly(namingItsMoment))).toEqual(allPassed(...CHECKS))
  })

  test("stops, with nothing written, at a planted text the source never said", async () => {
    const never = await staged({ planted: ["quince-lantern"] })
    const oneOfTwo = await staged({ planted: ["okapi-harbor", "quince-lantern"] })

    await expect(never.pass()).rejects.toThrow(new RecordingStoppedError(NEVER_PLANTED))
    await expect(oneOfTwo.pass()).rejects.toThrow(new RecordingStoppedError(NEVER_PLANTED))

    for (const { said, asked, root } of [never, oneOfTwo]) {
      expect(said).toEqual([])
      expect(asked).toEqual(ONE_WHOLE_READ)
      expect(recordingFiles(root)).toEqual([])
    }
  })

  // The texts to replace are judged only behind the planted ones, so a pass that ends at them found every planted text.
  test("finds a planted text that the check's response alone holds, and one that only a page of the feed holds", async () => {
    const unmet = [{ from: "never said", to: "Made Up Text" }]
    const inTheCheck = await staged({ planted: ["harbor platform"], replacements: unmet })
    const inTheFeed = await staged({ planted: ["signing keys"], replacements: unmet })

    await expect(inTheCheck.pass()).rejects.toThrow(new RecordingStoppedError(NEVER_MET))
    await expect(inTheFeed.pass()).rejects.toThrow(new RecordingStoppedError(NEVER_MET))
  })

  test("stops, with nothing written, at a text to replace that the source never said", async () => {
    const { pass, said, asked, root } = await staged({ replacements: [{ from: "Maya Okafr", to: "Robin Example" }] })

    await expect(pass()).rejects.toThrow(new RecordingStoppedError(NEVER_MET))

    expect(said).toEqual(['  "Robin Example" stands for a text of the account in 0 responses'])
    expect(asked).toEqual(ONE_WHOLE_READ)
    expect(recordingFiles(root)).toEqual([])
  })

  test("names each text that was never met, and no other", async () => {
    const { pass, said, root } = await staged({
      replacements: [
        { from: "Maya Okafor", to: "Robin Example" },
        { from: "never said", to: "Made Up Text" }
      ]
    })

    await expect(pass()).rejects.toThrow(new RecordingStoppedError(NEVER_MET))

    expect(said).toEqual(['  "Made Up Text" stands for a text of the account in 0 responses'])
    expect(recordingFiles(root)).toEqual([])
  })

  test("plants each made-up text behind the planted ones, in the order given, and says each with its own count", async () => {
    const { pass, said, file } = await staged({
      replacements: [
        { from: "Theo Brandt", to: "Wren Example" },
        { from: "Maya Okafor", to: "Robin Example" }
      ]
    })

    expect(await pass()).toBe(true)

    expect(said.slice(8, 10)).toEqual([
      '  "Wren Example" stands for a text of the account in 2 responses',
      '  "Robin Example" stands for a text of the account in 4 responses'
    ])
    expect(said).toHaveLength(13)
    expect(fileAt(file).planted).toEqual(["okapi-harbor", "Wren Example", "Robin Example"])
  })

  test("leaves a list that would be empty out of the file and of what the suite is shown, which then has no check for it", async () => {
    const { pass, said, asked, file } = await staged({ config: { containers: ["tracker"], since: null, options: {} } })

    expect(await pass()).toBe(true)

    expect(asked).toEqual(["/v1/me", ...TRACKER_PAGES])
    // The eleven checks of every connector, that of the credential and that of the planted texts.
    expect(said).toEqual([
      "first pass at 2026-10-10T10:00:00.000Z: the feed holds 3 versions of 3 objects",
      '  issue issue-1, 1 version: "Rotate the signing keys"',
      '  issue issue-2, 1 version: "Draft the rollback note"',
      '  issue issue-3, 1 version: "Archive the okapi-harbor dashboards"',
      '  "Robin Example" stands for a text of the account in 1 responses',
      "the shared suite: 13 of 13 checks pass on the source as it answers",
      `asked the source 3 times, and wrote ${file}`,
      NEXT
    ])
    expect(Object.keys(fileAt(file))).toEqual(["source", "origin", "config", "at", "during", "exchanges", "holds", "credential", "planted"])
  })

  test("is made at the moment its clock tells, and dates the recording by that day and not by the scenario's", async () => {
    const nextDay = "2026-10-11T00:00:00.000Z"
    const { pass, said, file } = await staged({ config: { containers: ["tracker"], since: null, options: {} } }, nextDay)

    expect(await pass()).toBe(true)

    expect(said[0]).toBe("first pass at 2026-10-11T00:00:00.000Z: the feed holds 3 versions of 3 objects")
    const { origin, at: madeAt, during } = fileAt(file)
    expect({ origin, at: madeAt, during }).toEqual({ origin: { how: "recorded", on: "2026-10-11" }, at: nextDay, during: DURING })
  })

  test("says a check that ends in an error of another make by its code alone", async () => {
    const { pass, said, root, file } = await staged({ registry: fromTheFifthRead(() => void JSON.parse("okapi-harbor was said")) })

    expect(await pass()).toBe(false)

    expect(said).toEqual([
      ...PROPOSED,
      ...READING.map((name) => `failed: ${name}\n  ended as SyntaxError`),
      "the shared suite: 2 of 16 checks pass on the source as it answers",
      `asked the source 7 times, and wrote ${file}`,
      NEXT
    ])
    expect(READING).toHaveLength(14)
    // The parser's own words quote the text it could not read.
    expect(said.join("\n")).not.toContain("not valid JSON")
    expect(said.join("\n")).not.toContain("was said")
    expect(recordingFiles(root)).toEqual(BOTH_FILES)
  })

  test("says a check that ends in an error of the protocol's in that error's own words, as the log tells one", async () => {
    const refusal = new RpcError("unavailable", "a made-up core is not there")
    const { pass, said } = await staged({
      registry: fromTheFifthRead(() => {
        throw refusal
      })
    })

    expect(await pass()).toBe(false)

    expect(said.slice(PROPOSED.length, -3)).toEqual(READING.map((name) => `failed: ${name}\n  a made-up core is not there`))
    expect(said.at(-3)).toBe("the shared suite: 2 of 16 checks pass on the source as it answers")
  })

  test("stops before asking anything at a moment that has not come", async () => {
    const now = await staged({ during: AT })
    const later = await staged({ during: "2026-10-10T10:00:00.001Z" })
    // One millisecond earlier the pass goes on to ask who the account is, and here ends at a secret the stand-in refuses.
    const justBefore = await staged({ during: "2026-10-10T09:59:59.999Z", secrets: { token: "another-made-up-token" } })

    await expect(now.pass()).rejects.toThrow(
      new RecordingStoppedError("the moment inside the scenario, 2026-10-10T10:00:00.000Z, has not come yet")
    )
    await expect(later.pass()).rejects.toThrow(
      new RecordingStoppedError("the moment inside the scenario, 2026-10-10T10:00:00.001Z, has not come yet")
    )
    await expect(justBefore.pass()).rejects.toThrow(new RecordingStoppedError(REFUSED_SECRET))

    for (const { asked, said, root } of [now, later]) {
      expect(asked).toEqual([])
      expect(said).toEqual([])
      expect(recordingFiles(root)).toEqual([])
    }
    expect(justBefore.asked).toEqual(["/v1/me"])
  })

  test("stops at a secret the source refuses, after one request", async () => {
    const { pass, said, asked, root } = await staged({ secrets: { token: "another-made-up-token" } })

    await expect(pass()).rejects.toThrow(new RecordingStoppedError(REFUSED_SECRET))

    expect(asked).toEqual(["/v1/me"])
    expect(said).toEqual([])
    expect(recordingFiles(root)).toEqual([])
  })

  test("stops at a credential the connector's check finds a problem with, and says which", async () => {
    const forbidden = withMember((_options, connector) => ({
      check: async (signal) => ({ ...(await connector.check(signal)), problem: "forbidden" })
    }))
    const { pass, said, asked, root } = await staged({ registry: forbidden })

    await expect(pass()).rejects.toThrow(new RecordingStoppedError("the source says of the credential: forbidden"))

    expect(asked).toEqual(["/v1/me"])
    expect(said).toEqual([])
    expect(recordingFiles(root)).toEqual([])
  })

  test("stops at a container the credential does not offer", async () => {
    const { pass, said, asked, root } = await staged({ config: { containers: ["chat", "nope"], since: null, options: {} } })

    await expect(pass()).rejects.toThrow(new RecordingStoppedError("the credential does not offer 1 of the containers named"))

    expect(asked).toEqual(["/v1/me"])
    expect(said).toEqual([])
    expect(recordingFiles(root)).toEqual([])
  })

  test("a moment that lies before everything fails one check, and the file is still written", async () => {
    const { pass, said, root, file } = await staged({ during: "2026-10-10T08:00:00.000Z" })
    const stored = "a sync at 2026-10-10T08:00:00.000Z stored 0 of the 10 events the recorded source holds"

    expect(await pass()).toBe(false)

    expect(said).toEqual([
      ...PROPOSED,
      `failed: ${ALWAYS[3]}\n  ${stored}: that moment has to lie inside the recording, after some of them and before others`,
      "the shared suite: 15 of 16 checks pass on the source as it answers",
      `asked the source 7 times, and wrote ${file}`,
      NEXT
    ])
    expect(fileAt(file).during).toBe("2026-10-10T08:00:00.000Z")
    expect(recordingFiles(root)).toEqual(BOTH_FILES)
  })

  test("a refusal the connector swallowed still voids the recording", async () => {
    const { registry, reads } = refusedTwoMinutesOn(true)
    const { pass, said, asked, root } = await staged({ registry })

    await expect(pass()).rejects.toThrow(new RecordingStoppedError(REFUSED_UNKNOWN))

    expect(asked).toContain("/v1/unknown")
    // The check held, so nothing is said of it; and no check follows it: two reads were the pass's own, and six that check's.
    expect(said).toEqual(PROPOSED)
    expect(reads()).toBe(8)
    expect(recordingFiles(root)).toEqual([])
  })

  test("ends at a refusal that ended a check of the suite, and says nothing of that check", async () => {
    const { registry, reads } = refusedTwoMinutesOn(false)
    const { pass, said, root } = await staged({ registry })

    await expect(pass()).rejects.toThrow(new RecordingStoppedError(REFUSED_UNKNOWN))

    expect(said).toEqual(PROPOSED)
    // The read that met the refusal was the check's fifth, and the last there was.
    expect(reads()).toBe(7)
    expect(recordingFiles(root)).toEqual([])
  })

  test("writes nothing where the file would hold what no recording may, and says so as the writer does", async () => {
    const { pass, said, root } = await staged({ replacements: [{ from: "Maya Okafor", to: "maya@mail.example.org" }] })

    await expect(pass()).rejects.toThrow(
      new RecordingStoppedError("the recording was not written: it holds 8 email addresses that are not made up (of mail.example.org)")
    )

    expect(said.at(-1)).toBe("the shared suite: 16 of 16 checks pass on the source as it answers")
    expect(recordingFiles(root)).toEqual([])
  })

  test("leaves the file of an earlier recording as it was when it stops", async () => {
    const { pass, root, file } = await staged({ planted: ["quince-lantern"] })
    fs.mkdirSync(path.dirname(file))
    fs.writeFileSync(file, "an earlier recording")

    await expect(pass()).rejects.toThrow(RecordingStoppedError)

    expect(fs.readFileSync(file, "utf8")).toBe("an earlier recording")
    expect(recordingFiles(root)).toEqual(["example/recorded.json"])
  })
})

describe("record, once the scenario's removals are made", () => {
  test("asks 14 times, none of them for the feed, and writes the listing and the answers by id", async () => {
    const { pass, said, asked, root, file } = await staged()
    await pass()
    const first = fileAt(file)

    expect(await pass({ afterRemovals: true })).toBe(true)

    expect(asked).toEqual(AFTER_REMOVALS)
    expect(asked).toHaveLength(14)
    expect(said).toEqual([
      ...ASKED_BY_ID,
      "the shared suite: 18 of 18 checks pass on the source as it answers",
      `asked the source 14 times, and wrote ${file}`
    ])
    const { listing, fetched, ...rest } = fileAt(file)
    expect(listing).toEqual({ exchanges: recordedOf(WRITTEN.listing?.exchanges) })
    // The stand-in answers for m4 too, which the file written by hand never asks for: with the item as the feed showed it last.
    const [m1, m4, ...issues] = fetched?.exchanges ?? []
    expect([m1, ...issues]).toEqual(recordedOf(WRITTEN.fetched?.exchanges))
    expect(m4).toEqual({
      request: { method: "GET", url: "https://api.example.test/v1/items/m4" },
      response: { status: 200, headers: KEPT, json: expect.objectContaining({ id: "m4", version: "2026-10-10T09:10:00.000Z" }) }
    })
    expect(fetched?.live).toEqual([
      { source: "example", objectId: "m1", sourceVersion: "2026-10-10T09:05:00.000Z" },
      { source: "example", objectId: "m4", sourceVersion: "2026-10-10T09:10:00.000Z" },
      { source: "example", objectId: "issue-1", sourceVersion: "2026-10-10T09:03:00.000Z" }
    ])
    expect(fetched?.deleted).toEqual([{ source: "example", objectId: "issue-2" }])
    expect(fetched?.hidden).toEqual([{ source: "example", objectId: "issue-3" }])
    expect(listing?.exchanges).toHaveLength(3)
    expect(fetched?.exchanges).toHaveLength(5)
    // What the first pass wrote is written back as it was, member for member, and the two sections follow it.
    expect(JSON.stringify(rest)).toBe(JSON.stringify(first))
    expect(Object.keys(fileAt(file))).toEqual([...FIRST_PASS_MEMBERS, "listing", "fetched"])
    expect(Object.keys(fetched ?? {})).toEqual(["exchanges", "live", "deleted", "hidden"])
    expect(recordingFiles(root)).toEqual(BOTH_FILES)
    expect(scanRecordings(root)).toEqual([])
    expect(shapeProblems(root)).toEqual([])
  })

  test("its file replays through the shared suite on plain doubles", async () => {
    const { pass, root } = await staged()
    await pass()
    await pass({ afterRemovals: true })

    expect(await replayed(root)).toEqual(allPassed(...CHECKS, LISTING, ANSWERS_BY_ID))
    expect([...CHECKS, LISTING, ANSWERS_BY_ID]).toHaveLength(18)
  })

  test("run again, it asks 14 times again and writes the same bytes", async () => {
    const { pass, said, asked, file } = await staged()
    await pass()
    await pass({ afterRemovals: true })
    const once = { said: [...said], file: fs.readFileSync(file, "utf8"), shape: fs.readFileSync(shapePath(file), "utf8") }

    expect(await pass({ afterRemovals: true })).toBe(true)

    expect(asked).toEqual(AFTER_REMOVALS)
    expect({ said, file: fs.readFileSync(file, "utf8"), shape: fs.readFileSync(shapePath(file), "utf8") }).toEqual(once)
  })

  test("is refused where no first pass lies", async () => {
    const { pass, said, asked, root } = await staged()

    await expect(pass({ afterRemovals: true })).rejects.toThrow(new RecordingStoppedError(NO_FIRST_PASS))

    expect(asked).toEqual([])
    expect(said).toEqual([])
    expect(recordingFiles(root)).toEqual([])
  })

  test("is refused where what lies there is not what a first pass writes, and leaves it as it is", async () => {
    const { pass, said, asked, file } = await staged()
    await pass()
    const first = fileAt(file)
    const { exchanges: _exchanges, ...unread } = first
    const { credential: _credential, ...unchecked } = first
    const { planted: _planted, ...unplanted } = first
    const others = ["an earlier recording", "{}", ...[unread, unchecked, unplanted].map((other) => JSON.stringify(other))]

    for (const other of others) {
      fs.writeFileSync(file, other)
      await expect(pass({ afterRemovals: true })).rejects.toThrow(new RecordingStoppedError(NO_FIRST_PASS))
      expect(asked).toEqual([])
      expect(said).toEqual([])
      expect(fs.readFileSync(file, "utf8")).toBe(other)
    }
  })

  test.each<[string, Partial<RecordingRequest>]>([
    ["another moment inside the scenario", { during: "2026-10-10T09:03:00.000Z" }],
    ["one text to replace fewer", { replacements: [] }],
    [
      "one text to replace more",
      {
        replacements: [
          { from: "Maya Okafor", to: "Robin Example" },
          { from: "Theo Brandt", to: "Wren Example" }
        ]
      }
    ],
    ["another planted text", { planted: ["signing keys"] }],
    ["one planted text more", { planted: ["okapi-harbor", "signing keys"] }],
    ["one container fewer", { config: { containers: ["chat"], since: null, options: {} } }],
    ["its containers in another order", { config: { containers: ["tracker", "chat"], since: null, options: {} } }],
    ["another moment to read from", { config: { containers: ["chat", "tracker"], since: "2026-10-01T00:00:00.000Z", options: {} } }]
  ])("is refused with %s than the first pass's", async (_what, other) => {
    const { pass, said, asked, file } = await staged()
    await pass()
    const first = fs.readFileSync(file, "utf8")

    await expect(pass({ afterRemovals: true, ...other })).rejects.toThrow(new RecordingStoppedError(OTHER_OPTIONS))

    expect(asked).toEqual([])
    expect(said).toEqual([])
    expect(fs.readFileSync(file, "utf8")).toBe(first)
  })

  test("is refused for a connector that neither lists nor answers by id, before its first pass is looked for", async () => {
    const recorded = await staged({ registry: registryOf(readOnly()) })
    const unrecorded = await staged({ registry: registryOf(readOnly()) })
    await recorded.pass()
    const first = fs.readFileSync(recorded.file, "utf8")

    await expect(recorded.pass({ afterRemovals: true })).rejects.toThrow(new RecordingStoppedError(ONLY_READ))
    await expect(unrecorded.pass({ afterRemovals: true })).rejects.toThrow(new RecordingStoppedError(ONLY_READ))

    for (const { asked, said } of [recorded, unrecorded]) {
      expect(asked).toEqual([])
      expect(said).toEqual([])
    }
    expect(fs.readFileSync(recorded.file, "utf8")).toBe(first)
    expect(recordingFiles(unrecorded.root)).toEqual([])
  })

  test("stops after the one check when a text to replace is typed otherwise than in the first pass", async () => {
    const { pass, said, asked, root, file } = await staged()
    await pass()
    const first = fs.readFileSync(file, "utf8")

    const mistyped = pass({ afterRemovals: true, replacements: [{ from: "Maya Okafr", to: "Robin Example" }] })
    await expect(mistyped).rejects.toThrow(new RecordingStoppedError(NOT_THE_FIRST))

    expect(asked).toEqual(["/v1/me"])
    expect(said).toEqual([])
    expect(fs.readFileSync(file, "utf8")).toBe(first)
    expect(filesHolding(root, "Maya Okafor")).toEqual([])
  })

  // The source's own response is the first pass's in both: what differs is what the check makes of who the account is.
  test.each([
    ["another account", { ref: "example:user:u2", name: "Robin Example" }],
    ["the account under another name", { ref: "example:user:u1", name: "Somebody Else" }]
  ])("stops after the one check when %s answers", async (_who, identity) => {
    const another = withMember((_options, connector) => ({ check: async (signal) => ({ ...(await connector.check(signal)), identity }) }))
    const { pass, said, asked, file } = await staged()
    await pass()
    const first = fs.readFileSync(file, "utf8")

    await expect(pass({ afterRemovals: true, registry: another })).rejects.toThrow(new RecordingStoppedError(NOT_THE_FIRST))

    expect(asked).toEqual(["/v1/me"])
    expect(said).toEqual([])
    expect(fs.readFileSync(file, "utf8")).toBe(first)
  })

  test("takes an account whose source names nobody in both passes, and no other for it", async () => {
    const nobody = withMember((_options, connector) => ({
      check: async (signal) => ({ ...(await connector.check(signal)), identity: null })
    }))
    const { pass, asked, file } = await staged({ registry: nobody })
    await pass()
    expect(fileAt(file).credential?.identity).toBeNull()

    await expect(pass({ afterRemovals: true, registry: registryOf() })).rejects.toThrow(new RecordingStoppedError(NOT_THE_FIRST))
    expect(asked).toEqual(["/v1/me"])

    expect(await pass({ afterRemovals: true })).toBe(true)
    expect(asked).toEqual(AFTER_REMOVALS)
  })

  test("stops after the one check when the account names nobody where the first pass's named somebody", async () => {
    const nobody = withMember((_options, connector) => ({
      check: async (signal) => ({ ...(await connector.check(signal)), identity: null })
    }))
    const { pass, asked } = await staged()
    await pass()

    await expect(pass({ afterRemovals: true, registry: nobody })).rejects.toThrow(new RecordingStoppedError(NOT_THE_FIRST))

    expect(asked).toEqual(["/v1/me"])
  })

  // A text that only the feed holds cannot be looked for in the check: its line, with the number of responses, is what shows it.
  test("looks in the check for each made-up text the first pass's check showed, and for no other", async () => {
    const platform = { from: "The okapi-harbor platform", to: "The quince platform" }
    const theo = { from: "Theo Brandt", to: "Wren Example" }
    const maya = { from: "Maya Okafor", to: "Robin Example" }
    const { pass, said, asked, file } = await staged({ replacements: [platform, theo, maya] })
    await pass()
    const first = fs.readFileSync(file, "utf8")

    const mistyped = pass({ afterRemovals: true, replacements: [{ ...platform, from: "The okapi-harbour platform" }, theo, maya] })
    await expect(mistyped).rejects.toThrow(new RecordingStoppedError(NOT_THE_FIRST))
    expect(asked).toEqual(["/v1/me"])
    expect(fs.readFileSync(file, "utf8")).toBe(first)

    expect(await pass({ afterRemovals: true })).toBe(true)
    // The check's response alone; one answer by id; the check's and two answers by id.
    expect(said.slice(3, 6)).toEqual([
      '  "The quince platform" stands for a text of the account in 1 responses',
      '  "Wren Example" stands for a text of the account in 1 responses',
      '  "Robin Example" stands for a text of the account in 3 responses'
    ])
  })

  test("stops at a secret the source refuses, after one request, and leaves the first pass's file as it was", async () => {
    const { pass, said, asked, file } = await staged()
    await pass()
    const first = fs.readFileSync(file, "utf8")

    const refused = pass({ afterRemovals: true, secrets: { token: "another-made-up-token" } })
    await expect(refused).rejects.toThrow(new RecordingStoppedError(REFUSED_SECRET))

    expect(asked).toEqual(["/v1/me"])
    expect(said).toEqual([])
    expect(fs.readFileSync(file, "utf8")).toBe(first)
  })

  test("stops at a read that asks for what the first pass did not record, and never asks the source for it", async () => {
    const { pass, said, asked, file } = await staged()
    await pass()
    const first = fs.readFileSync(file, "utf8")

    // The connector changed between the passes: it now names its moment in every address, which no recorded response answers.
    const changed = pass({ afterRemovals: true, registry: registryOf(namingItsMoment) })
    await expect(changed).rejects.toThrow(
      new RecordingStoppedError("a read asked api.example.test for what the first pass did not record: GET /v1/streams/chat/pages/0")
    )

    expect(asked).toEqual(["/v1/me"])
    expect(said).toEqual([])
    expect(fs.readFileSync(file, "utf8")).toBe(first)
  })

  test("stops, with nothing said, at an object the source leaves unread when it is asked by id", async () => {
    const unread = answeringById((reading) => ({
      ...reading,
      failures: [{ source: "example", kind: "message", objectId: "m4", reason: "invalid_item" }]
    }))
    const { pass, said, asked, file } = await staged({ registry: unread })
    await pass()
    const first = fs.readFileSync(file, "utf8")

    await expect(pass({ afterRemovals: true })).rejects.toThrow(new RecordingStoppedError("asked by id, the source left 1 objects unread"))

    // The first stream's objects were asked for, and nothing after them.
    expect(asked).toEqual(["/v1/me", "/v1/items/m1", "/v1/items/m4"])
    expect(said).toEqual([])
    expect(fs.readFileSync(file, "utf8")).toBe(first)
  })

  // An object the answer holds nothing of would be in none of the lists, and the suite asks by id only for what they name.
  test.each<[string, (reading: Reading) => Reading, Partial<Connector>, string[]]>([
    ["nothing at all of an object still there", holdingNothingOf("m4"), {}, BY_ID.slice(0, 2)],
    ["nothing at all of a deleted object", holdingNothingOf("issue-2"), {}, BY_ID],
    ["nothing at all of a deleted object, from a connector that does not list", holdingNothingOf("issue-2"), { listIds: undefined }, BY_ID],
    [
      "a failure alone, which counts as one object",
      (reading) => ({
        ...holdingNothingOf("m4")(reading),
        failures: [{ source: "example", kind: "message", objectId: "m4", reason: "invalid_item" }]
      }),
      {},
      BY_ID.slice(0, 2)
    ]
  ])("stops, with nothing said, where the answer by id is %s", async (_what, changed, others, byId) => {
    const { pass, said, asked, file } = await staged({ registry: answeringById(changed, others) })
    await pass()
    const first = fs.readFileSync(file, "utf8")

    await expect(pass({ afterRemovals: true })).rejects.toThrow(new RecordingStoppedError("asked by id, the source left 1 objects unread"))

    // The objects of each stream up to the object's own were asked for, and nothing after them.
    expect(asked).toEqual(["/v1/me", ...byId])
    expect(said).toEqual([])
    expect(fs.readFileSync(file, "utf8")).toBe(first)
  })

  test("names an object that came back in another version, and the check of the answers by id then fails", async () => {
    const later = "2026-10-10T09:59:00.000Z"
    const moved = answeringById((reading) => ({
      ...reading,
      events: reading.events.map((event) => (event.objectId === "m4" ? { ...event, sourceVersion: later, occurredAt: later } : event))
    }))
    const { pass, said, root, file } = await staged({ registry: moved })
    await pass()

    expect(await pass({ afterRemovals: true })).toBe(false)

    const [counted, deleted, hidden, madeUp] = ASKED_BY_ID
    const newest = "asked for by id, the newest version of example object m4 is 2026-10-10T09:59:00.000Z, not 2026-10-10T09:10:00.000Z"
    expect(said).toEqual([
      counted,
      deleted,
      hidden,
      '  message m4, 1 version, another version than the feed showed: "Okapi-harbor went out with the rollout."',
      madeUp,
      `failed: ${ANSWERS_BY_ID}\n  ${newest}`,
      "the shared suite: 17 of 18 checks pass on the source as it answers",
      `asked the source 14 times, and wrote ${file}`
    ])
    // Declared by the version the feed showed last, all the same: the file says what the scenario was to show.
    expect(fileAt(file).fetched?.live).toContainEqual({ source: "example", objectId: "m4", sourceVersion: "2026-10-10T09:10:00.000Z" })
    expect(recordingFiles(root)).toEqual(BOTH_FILES)
  })

  test("counts and names what is gone by how the source says it went", async () => {
    const deletedAlone = answeringById((reading) => ({ ...reading, gone: reading.gone.map((item) => ({ ...item, how: "deleted" })) }))
    const { pass, said, file } = await staged({ registry: deletedAlone })
    await pass()

    await pass({ afterRemovals: true })

    expect(said.slice(0, 3)).toEqual([
      "second pass: asked by id, 3 are still there, 2 deleted, 0 out of sight",
      '  issue issue-2, 1 version, deleted: "Draft the rollback note"',
      '  issue issue-3, 1 version, deleted: "Archive the okapi-harbor dashboards"'
    ])
    const { deleted, hidden } = fileAt(file).fetched ?? {}
    expect(deleted).toEqual([
      { source: "example", objectId: "issue-2" },
      { source: "example", objectId: "issue-3" }
    ])
    expect(hidden).toEqual([])
  })

  test("lists an object that is still there once, however often it came back", async () => {
    const twice = answeringById((reading) => ({ ...reading, events: [...reading.events, ...reading.events] }))
    const { pass, said, file } = await staged({ registry: twice })
    await pass()

    expect(await pass({ afterRemovals: true })).toBe(false)

    expect(said.slice(0, 4)).toEqual(ASKED_BY_ID)
    expect(fileAt(file).fetched?.live.map(({ objectId }) => objectId)).toEqual(["m1", "m4", "issue-1"])
  })

  test("asks by id for the objects of the kinds the connector says it lists, and for no other", async () => {
    const issuesOnly = withMember((_options, connector) => ({ capabilities: { ...connector.capabilities, listed: ["issue"] } }))
    const { pass, said, asked, file } = await staged({ registry: issuesOnly })
    await pass()

    await pass({ afterRemovals: true })

    const issues = BY_ID.slice(2)
    expect(asked).toEqual(["/v1/me", ...issues, ...issues, ...ID_PAGES])
    expect(said[0]).toBe("second pass: asked by id, 1 are still there, 1 deleted, 1 out of sight")
    expect(fileAt(file).fetched?.live).toEqual([{ source: "example", objectId: "issue-1", sourceVersion: "2026-10-10T09:03:00.000Z" }])
  })

  test("records the answers by id alone of a connector that does not list what it holds", async () => {
    const { pass, said, asked, file } = await staged({ registry: withMember(() => ({ listIds: undefined })) })
    await pass()
    expect(said.at(-1)).toBe(NEXT)

    expect(await pass({ afterRemovals: true })).toBe(true)

    expect(asked).toEqual(["/v1/me", ...BY_ID, ...BY_ID])
    expect(said).toEqual([
      ...ASKED_BY_ID,
      "the shared suite: 17 of 17 checks pass on the source as it answers",
      `asked the source 11 times, and wrote ${file}`
    ])
    expect(Object.keys(fileAt(file))).toEqual([...FIRST_PASS_MEMBERS, "fetched"])
  })

  test("records the listing alone of a connector that does not answer by id, and says that nothing was asked by id", async () => {
    // The chat alone: its listing is what its feed left live, where the tracker's lacks what only asking by id shows as gone.
    const chat = { containers: ["chat"], since: null, options: {} }
    const { pass, said, asked, file } = await staged({ registry: withMember(() => ({ fetch: undefined })), config: chat })
    await pass()
    expect(said.at(-1)).toBe(NEXT)

    expect(await pass({ afterRemovals: true })).toBe(true)

    expect(asked).toEqual(["/v1/me", ...ID_PAGES.slice(0, 2)])
    expect(said).toEqual([
      "second pass: the connector of example does not answer by id, so nothing was asked by id",
      '  "Robin Example" stands for a text of the account in 1 responses',
      "the shared suite: 17 of 17 checks pass on the source as it answers",
      `asked the source 3 times, and wrote ${file}`
    ])
    expect(Object.keys(fileAt(file))).toEqual([...FIRST_PASS_MEMBERS, "listing"])
  })

  test("asks for the listing at the first pass's moment and by id at the moment inside the scenario, whenever it is made", async () => {
    const checkedAt: number[] = []
    const askedByIdAt: number[] = []
    // The connector that names its moment, which also notes the moment of each check and of each asking by id.
    const noting = registryOf((options) => {
      const connector = namingItsMoment(options)
      return {
        ...connector,
        check(signal) {
          checkedAt.push(options.clock.now())
          return connector.check(signal)
        },
        fetch(stream, items, signal) {
          askedByIdAt.push(options.clock.now())
          if (connector.fetch === undefined) throw new Error("the example connector cannot be asked by id")
          return connector.fetch(stream, items, signal)
        }
      }
    })
    const { pass, asked, root, file } = await staged({ registry: noting })
    await pass()
    const first = asked.length

    expect(await pass({ afterRemovals: true }, "2026-10-12T08:00:00.000Z")).toBe(true)

    const { at: madeAt, listing, fetched } = fileAt(file)
    const moments = (exchanges: RecordedSourceFile["exchanges"] = []): (string | null)[] => [
      ...new Set(exchanges.map(({ request }) => new URL(request.url).searchParams.get("now")))
    ]
    expect(madeAt).toBe(AT)
    expect(moments(listing?.exchanges)).toEqual([AT])
    expect(moments(fetched?.exchanges)).toEqual([DURING])
    // Off the record too: who the account is at the first pass's moment, and each object at the moment the suite asks for it.
    expect([...new Set(checkedAt)]).toEqual([Date.parse(AT)])
    expect([...new Set(askedByIdAt)]).toEqual([Date.parse(DURING)])
    // The first pass asks no stream's first page a minute after its moment: the suite reads the others whole before it stops one.
    expect(first + asked.length).toBe(36)
    expect(await replayed(root, namingItsMoment)).toEqual(allPassed(...CHECKS, LISTING, ANSWERS_BY_ID))
  })
})

describe("objectLines", () => {
  test("gives each object a line, in the order the feed first showed them, with its kind, its id and how many versions it has", () => {
    const seen = [...seenIn("chat", FIRST, DOOMED, EDITED), ...seenIn("tracker", TICKET)]

    expect(objectLines(seen, {})).toEqual([
      '  message m1, 2 versions: "The rollout starts on Tuesday."',
      '  message m2, 1 version: "Who owns the checklist?"',
      '  issue issue-1, 1 version: "Rotate the signing keys"'
    ])
    expect(objectLines([], {})).toEqual([])
  })

  test("counts a version once, however often the feed showed it", () => {
    expect(objectLines(seenIn("chat", FIRST, FIRST, EDITED, FIRST), {})).toEqual([
      '  message m1, 2 versions: "The rollout starts on Tuesday."'
    ])
  })

  test("says an object in the words of the newest version it is live in, whatever order its versions came in", () => {
    const tuesday = ['  message m1, 2 versions: "The rollout starts on Tuesday."']
    const removed = ['  message m2, 2 versions: "Who owns the checklist?"']

    expect(objectLines(seenIn("chat", FIRST, EDITED), {})).toEqual(tuesday)
    expect(objectLines(seenIn("chat", EDITED, FIRST), {})).toEqual(tuesday)
    expect(objectLines(seenIn("chat", DOOMED, REMOVED), {})).toEqual(removed)
    expect(objectLines(seenIn("chat", REMOVED, DOOMED), {})).toEqual(removed)
  })

  test("has no words for an object whose removal is all the feed shows of it", () => {
    expect(objectLines(seenIn("chat", REMOVED), {})).toEqual(['  message m2, 1 version: ""'])
  })

  test("names every list an object is in, in the order the lists are given", () => {
    const seen = [...seenIn("chat", FIRST, DOOMED, EDITED, REMOVED), ...seenIn("tracker", TICKET)]

    expect(objectLines(seen, { edited: [M1], deleted: [M2], "out of sight": [M1] })).toEqual([
      '  message m1, 2 versions, edited, out of sight: "The rollout starts on Tuesday."',
      '  message m2, 2 versions, deleted: "Who owns the checklist?"',
      '  issue issue-1, 1 version: "Rotate the signing keys"'
    ])
  })

  test("tells two objects of one id apart by their sources", () => {
    const namesake = issue("m1", { title: "Draft the rollback note" }, { occurredAt: at(3) })
    const seen = [...seenIn("chat", FIRST, EDITED), ...seenIn("tracker", namesake)]

    expect(objectLines(seen, { edited: [M1], deleted: [{ source: "linear", objectId: "m1" }] })).toEqual([
      '  message m1, 2 versions, edited: "The rollout starts on Tuesday."',
      '  issue m1, 1 version, deleted: "Draft the rollback note"'
    ])
  })

  test("keeps a line a line, whatever an object's words hold", () => {
    const quoting = message("m9", { text: 'She said "go",\nand it went out.' })

    expect(objectLines(seenIn("chat", quoting), {})).toEqual([String.raw`  message m9, 1 version: "She said \"go\",\nand it went out."`])
  })
})
