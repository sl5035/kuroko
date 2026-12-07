import fs from "node:fs"
import path from "node:path"
import { RpcError } from "@kuroko/protocol"
import { describe, expect, test } from "vitest"
import type { Connector, SourceEvent } from "../../../src/connectors/contract"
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
import { RecordingStoppedError } from "../../../src/testing/recorder/tape"
import { at, issue, message, removal } from "../../ingest/support"
import { EXAMPLE_TOKEN, exampleSourceServer } from "../../platform/exampleSourceServer"
import { filesHolding, ownTempHome } from "../../platform/support"
import { ABSENCE, allPassed, ALWAYS, DELETION, EDIT, outcomes } from "../support"

type Build = ConnectorEntry<"fixture">["build"]

const AT = "2026-10-10T10:00:00.000Z"
const DURING = "2026-10-10T09:04:00.000Z"
const CHAT_PAGES = [0, 1, 2, 3].map((page) => `/v1/streams/chat/pages/${page}`)
const TRACKER_PAGES = [0, 1].map((page) => `/v1/streams/tracker/pages/${page}`)
// What a first pass asks the stand-in for itself: who the account is, then every page of the feed, once.
const ONE_WHOLE_READ = ["/v1/me", ...CHAT_PAGES, ...TRACKER_PAGES]
// What the stand-in sends with every answer that a recording keeps.
const KEPT = { "content-type": "application/json", date: "Sat, 10 Oct 2026 10:00:00 GMT" }
const BOTH_FILES = ["example/recorded.json", "example/recorded.shape.json"]
// The example's file as it lies on disk: the stand-in answers from it.
const WRITTEN = JSON.parse(fs.readFileSync(recordedSourcePath("example", "written"), "utf8")) as RecordedSourceFile

const SHOWN = ALWAYS[10]
const CREDENTIAL = "says of a credential the source takes who it acts as and what it offers to read"
const PLANTED = "keeps what the source said out of every log record, error message and stored reason"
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
const NEVER_PLANTED = "1 of the planted texts are in nothing the source said"
const NEVER_MET = "1 of the texts to replace are in nothing the source said: correct the text, or leave that --replace out"
const REFUSED_SECRET = "api.example.test answered GET /v1/me with 401: a recording holds no refusal"
const REFUSED_UNKNOWN = "api.example.test answered GET /v1/unknown with 401: a recording holds no refusal"

// Made-up events of a chat and of a tracker, for the lines that are said of a feed's objects.
const FIRST = message("m1")
const EDITED = message("m1", { text: "The rollout starts on Tuesday." }, { occurredAt: at(5) })
const DOOMED = message("m2", { text: "Who owns the checklist?" }, { occurredAt: at(1) })
const REMOVED = removal("tombstone", DOOMED, at(6))
const TICKET = issue("issue-1", {}, { occurredAt: at(3) })
const M1 = { source: "slack", objectId: "m1" }
const M2 = { source: "slack", objectId: "m2" }

/** What a test holds of one pass of the example source, asked at a stand-in of the test's own. */
interface Staged {
  /** Makes the pass, on a clock that stands at the moment it is made at. */
  pass(): Promise<boolean>
  /** What the pass said, in order. */
  said: string[]
  /** The path of every request the stand-in was sent, in order. */
  asked: string[]
  /** The folder the pass writes under. */
  root: string
  /** Where the pass writes its file. */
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

/** A first pass of the example source in a folder of its own, made at `now`, with a test's own laid over what it is made with. */
async function staged(own: Partial<RecordingRequest> = {}, now = AT): Promise<Staged> {
  const { address, asked } = await exampleSourceServer()
  const root = ownTempHome().home
  const said: string[] = []
  const request: RecordingRequest = {
    source: "fixture",
    registry: registryOf(),
    config: { containers: ["chat", "tracker"], since: null, options: {} },
    replacements: [{ from: "Maya Okafor", to: "Robin Example" }],
    headers: [],
    reads: [],
    secrets: { token: EXAMPLE_TOKEN },
    endpoint: address,
    during: DURING,
    planted: ["okapi-harbor"],
    root,
    ...own
  }
  const seams = { clock: new FakeClock(Date.parse(now)), say: (line: string) => void said.push(line) }
  return { pass: () => record(request, seams), said, asked, root, file: recordedSourcePath("example", "recorded", root) }
}

/** Events as a read of one stream yielded them, in their order. */
function seenIn(stream: string, ...events: SourceEvent[]): Seen[] {
  return events.map((event) => ({ stream, event }))
}

/**
 * How each check of the suite ends on the file a pass wrote under `root`, played back on plain doubles to the connector `build`
 * makes from the file's own configuration, with neither `fetch` nor `listIds` shown.
 */
function replayed(root: string, build: Build = EXAMPLE_ENTRY.build): Promise<Record<string, string>> {
  const recorded = loadRecordedSource("example", "recorded", root)
  return outcomes({
    build({ files, http, sockets, clock, logger }) {
      const secret = (): Promise<string> => Promise.resolve(EXAMPLE_TOKEN)
      const { fetch: _fetch, listIds: _listIds, ...read } = build({ config: recorded.config, files, http, sockets, clock, logger, secret })
      return read
    },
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
      `asked the source 7 times, and wrote ${path.join(root, "example", "recorded.json")}`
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
    expect(Object.keys(written)).toEqual([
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
    ])
    expect(Object.keys(written.credential ?? {})).toEqual(["exchanges", "identity", "containers"])
    expect(recordingFiles(root)).toEqual(BOTH_FILES)
    expect(scanRecordings(root)).toEqual([])
    expect(shapeProblems(root)).toEqual([])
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

  test("its file replays on plain doubles, for a connector that shows neither fetch nor listIds", async () => {
    const { pass, root } = await staged()
    await pass()

    expect(await replayed(root)).toEqual(allPassed(...CHECKS))
    expect(CHECKS).toHaveLength(16)
  })

  test("asks a connector that names its clock's moment at exactly four moments", async () => {
    const { pass, root, file } = await staged({ registry: registryOf(namingItsMoment) })

    expect(await pass()).toBe(true)

    const moments = fileAt(file).exchanges?.map(({ request }) => new URL(request.url).searchParams.get("now"))
    expect(moments).toHaveLength(23)
    // The moment inside the scenario, the pass's own, and one and two minutes after it.
    expect([...new Set(moments)].sort()).toEqual([DURING, AT, "2026-10-10T10:01:00.000Z", "2026-10-10T10:02:00.000Z"])
    // Such a connector is answered only by a response to the very address it asks: the file holds one for every read of the suite.
    expect(await replayed(root, namingItsMoment)).toEqual(allPassed(...CHECKS))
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
    expect(said).toHaveLength(12)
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
      `asked the source 3 times, and wrote ${file}`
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
      `asked the source 7 times, and wrote ${file}`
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

    expect(said.slice(PROPOSED.length, -2)).toEqual(READING.map((name) => `failed: ${name}\n  a made-up core is not there`))
    expect(said.at(-2)).toBe("the shared suite: 2 of 16 checks pass on the source as it answers")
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
      `asked the source 7 times, and wrote ${file}`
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
