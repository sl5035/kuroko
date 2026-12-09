import fs from "node:fs"
import path from "node:path"
import { describe, expect, test } from "vitest"
import type { Batch, Connector, Cursor } from "../../../src/connectors/contract"
import { type ConnectorEntry, type ConnectorRegistry, CONNECTORS } from "../../../src/connectors/registry"
import { EXAMPLE_ENTRY, FakeClock, recordedSourcePath } from "../../../src/testing/index"
import { probe, type ProbeRequest, requestLine } from "../../../src/testing/recorder/probe"
import { record } from "../../../src/testing/recorder/record"
import { shapePath } from "../../../src/testing/recorder/shape"
import { EXAMPLE_TOKEN, exampleSourceServer } from "../../platform/exampleSourceServer"
import { ownTempHome } from "../../platform/support"

type Build = ConnectorEntry<"fixture">["build"]

const AT = "2026-10-10T10:00:00.000Z"
const DURING = "2026-10-10T09:04:00.000Z"
const CHAT_PAGES = [0, 1, 2, 3].map((page) => `/v1/streams/chat/pages/${page}`)
const TRACKER_PAGES = [0, 1].map((page) => `/v1/streams/tracker/pages/${page}`)
// What a poll of the example source asks for once its first read is made: the last page of each stream, from its cursor.
const POLL = ["/v1/streams/chat/pages/3", "/v1/streams/tracker/pages/1"]

const CHECKED = [
  "check: passed; identity named; 0 permissions missing; 2 containers offered",
  "  container chat public",
  "  container tracker private",
  "  GET api.example.test/v1/me 200"
]
const CHAT_WHOLE = [
  "  message absent: 1, 1 after 2026-10-10T09:04:00.000Z",
  "  message tombstone: 1, 1 after 2026-10-10T09:04:00.000Z",
  "  message upsert: 5, 2 after 2026-10-10T09:04:00.000Z",
  "  GET api.example.test/v1/streams/chat/pages/0 200",
  "  GET api.example.test/v1/streams/chat/pages/1 200",
  "  GET api.example.test/v1/streams/chat/pages/2 200",
  "  GET api.example.test/v1/streams/chat/pages/3 200"
]
const TRACKER_WHOLE = [
  "read 1 of tracker, from no cursor: 2 batches, 3 events, 0 failures",
  "  issue upsert: 3, 2 after 2026-10-10T09:04:00.000Z",
  "  GET api.example.test/v1/streams/tracker/pages/0 200",
  "  GET api.example.test/v1/streams/tracker/pages/1 200"
]
const CHAT_POLLED = [
  "  message absent: 1, 1 after 2026-10-10T09:04:00.000Z",
  "  message upsert: 1, 1 after 2026-10-10T09:04:00.000Z",
  "  GET api.example.test/v1/streams/chat/pages/3 200"
]
const TRACKER_POLLED = ["  issue upsert: 2, 2 after 2026-10-10T09:04:00.000Z", "  GET api.example.test/v1/streams/tracker/pages/1 200"]
/** What a probe of the example source says before the line of its shape, with the scenario's moment given. */
const PROBED = [
  "probe of fixture at 2026-10-10T10:00:00.000Z",
  ...CHECKED,
  "read 1 of chat, from no cursor: 4 batches, 7 events, 0 failures",
  ...CHAT_WHOLE,
  ...TRACKER_WHOLE,
  "read 2 of chat, from the cursor of read 1: 1 batches, 2 events, 0 failures",
  ...CHAT_POLLED,
  "read 2 of tracker, from the cursor of read 1: 1 batches, 2 events, 0 failures",
  ...TRACKER_POLLED,
  "read 3 of chat, from the cursor of read 2: 1 batches, 2 events, 0 failures",
  ...CHAT_POLLED,
  "read 3 of tracker, from the cursor of read 2: 1 batches, 2 events, 0 failures",
  ...TRACKER_POLLED
]
const NOTHING_TO_HOLD_AGAINST = "shape: no recorded source to hold it against"
const UNREAD = "no stream is read: the check did not pass"

/** What a test holds of one probe of the example source, asked at a stand-in of the test's own. */
interface Staged {
  /** Makes the probe, on a clock that stands at the moment it is made at. */
  run(): Promise<boolean>
  /** Makes the first pass of a recording of the same account, into the folder the probe looks in. */
  recorded(): Promise<void>
  /** What the probe said, in order. */
  said: string[]
  /** The path of every request the probe sent the stand-in, in order. */
  asked: string[]
  /** The folder the probe looks for the source's recordings in. */
  root: string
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

/** The example source with each batch changed on its way out: `changed` is handed the stream too, and the batch's place in its read. */
function yielding(changed: (batch: Batch, stream: string, place: number) => Batch): ConnectorRegistry {
  return withMember((_options, connector) => ({
    async *sync(stream, cursor, window, signal) {
      let place = 0
      for await (const batch of connector.sync(stream, cursor, window, signal)) yield changed(batch, stream, place++)
    }
  }))
}

/** A probe of the example source with a stand-in and a folder of its own, and a test's own laid over what it is made with. */
async function staged(own: Partial<ProbeRequest> = {}): Promise<Staged> {
  const server = await exampleSourceServer()
  const root = ownTempHome().home
  const said: string[] = []
  const asked: string[] = []
  const request: ProbeRequest = {
    source: "fixture",
    registry: registryOf(),
    config: { containers: ["chat", "tracker"], since: null, options: {} },
    replacements: [],
    headers: [],
    reads: [],
    secrets: { token: EXAMPLE_TOKEN },
    endpoint: server.address,
    during: DURING,
    root,
    ...own
  }
  const clock = new FakeClock(Date.parse(AT))
  const run = async (): Promise<boolean> => {
    const before = server.asked.length
    try {
      return await probe(request, { clock, say: (line) => void said.push(line) })
    } finally {
      asked.push(...server.asked.slice(before))
    }
  }
  const recorded = async (): Promise<void> => {
    const pass = { ...request, registry: registryOf(), during: DURING, planted: ["okapi-harbor"], afterRemovals: false }
    await record(pass, { clock, say: () => {} })
  }
  return { run, recorded, said, asked, root }
}

/** Every file under a folder with what it holds, by its path from there. */
function filesUnder(folder: string): Record<string, string> {
  const files = fs.readdirSync(folder, { recursive: true, withFileTypes: true }).filter((entry) => entry.isFile())
  return Object.fromEntries(
    files.map((entry) => {
      const file = path.join(entry.parentPath, entry.name)
      return [path.relative(folder, file), fs.readFileSync(file, "utf8")]
    })
  )
}

describe("probe", () => {
  test("prints counts, statuses and headers", async () => {
    const { run, said, asked } = await staged()

    expect(await run()).toBe(true)

    expect(said).toEqual([...PROBED, NOTHING_TO_HOLD_AGAINST])
    expect(said).toHaveLength(32)
    // Who the account is, one whole read of each stream, and two polls: each asked of the source itself.
    expect(asked).toEqual(["/v1/me", ...CHAT_PAGES, ...TRACKER_PAGES, ...POLL, ...POLL])
    expect(asked).toHaveLength(11)
  })

  test("prints nothing a source's objects or containers hold", async () => {
    const { run, said } = await staged()

    await run()

    const printed = said.join("\n").toLowerCase()
    for (const held of ["okapi-harbor", "Rotate the signing keys", "Maya Okafor", "Theo Brandt", "launch", "platform", "checklist"]) {
      expect(printed, held).not.toContain(held.toLowerCase())
    }
  })

  test("writes nothing", async () => {
    const empty = await staged()
    const holding = await staged()
    await holding.recorded()
    const before = filesUnder(holding.root)

    await empty.run()
    await holding.run()

    expect(filesUnder(empty.root)).toEqual({})
    expect(filesUnder(holding.root)).toEqual(before)
    expect(Object.keys(before).sort()).toEqual(["example/recorded.json", "example/recorded.shape.json"])
  })

  test("holds the shape against the recording, or the written file, or says there is neither", async () => {
    const recorded = await staged()
    const written = await staged()
    const neither = await staged()
    await recorded.recorded()
    const copy = recordedSourcePath("example", "written", written.root)
    fs.mkdirSync(path.dirname(copy))
    fs.copyFileSync(recordedSourcePath("example", "written"), copy)

    for (const { run } of [recorded, written, neither]) expect(await run()).toBe(true)

    expect(recorded.said.at(-1)).toBe("shape, against example/recorded: 0 paths gone, 0 of another type, 0 new")
    expect(written.said.at(-1)).toBe("shape, against example/written: 0 paths gone, 0 of another type, 0 new")
    expect(neither.said.at(-1)).toBe(NOTHING_TO_HOLD_AGAINST)
    for (const { said } of [recorded, written, neither]) expect(said.slice(0, -1)).toEqual(PROBED)
  })

  test("holds the shape against the recording where the folder holds the written file too", async () => {
    const { run, recorded, said, root } = await staged()
    await recorded()
    fs.copyFileSync(recordedSourcePath("example", "written"), recordedSourcePath("example", "written", root))

    await run()

    expect(said.at(-1)).toBe("shape, against example/recorded: 0 paths gone, 0 of another type, 0 new")
  })

  test.each([
    ["no JSON", "a file written by hand"],
    ["of another format", "{}"]
  ])("takes a written file that is %s for none", async (_what, text) => {
    const { run, said, root } = await staged()
    const file = recordedSourcePath("example", "written", root)
    fs.mkdirSync(path.dirname(file))
    fs.writeFileSync(file, text)

    expect(await run()).toBe(true)

    expect(said.at(-1)).toBe(NOTHING_TO_HOLD_AGAINST)
  })

  test("names each path that is gone, of another type or new", async () => {
    const { run, recorded, said, root } = await staged()
    await recorded()
    const kept = shapePath(recordedSourcePath("example", "recorded", root))
    const shape = JSON.parse(fs.readFileSync(kept, "utf8")) as Record<string, Record<string, string[]>>
    const { "$.name": _name, ...me } = shape["GET /v1/me 200"] ?? {}
    fs.writeFileSync(kept, JSON.stringify({ ...shape, "GET /v1/me 200": { ...me, "$.zzz": ["string"], "$.id": ["number"] } }))

    expect(await run()).toBe(true)

    expect(said.slice(PROBED.length)).toEqual([
      "shape, against example/recorded: 1 paths gone, 1 of another type, 1 new",
      "  gone: GET /v1/me 200 $.zzz",
      "  another type: GET /v1/me 200 $.id number -> string",
      "  new: GET /v1/me 200 $.name"
    ])
  })

  test("counts the paths that are gone, of another type and new each by themselves, and names them in that order", async () => {
    const { run, recorded, said, root } = await staged()
    await recorded()
    const kept = shapePath(recordedSourcePath("example", "recorded", root))
    const shape = JSON.parse(fs.readFileSync(kept, "utf8")) as Record<string, Record<string, string[]>>
    const { "$.name": _name, "$.containers[].name": _container, "$.containers[].private": _private, ...me } = shape["GET /v1/me 200"] ?? {}
    fs.writeFileSync(
      kept,
      JSON.stringify({ ...shape, "GET /v1/me 200": { ...me, "$.zzz": ["string"], "$.yyy": ["null"], "$.id": ["number"] } })
    )

    await run()

    expect(said.slice(PROBED.length)).toEqual([
      "shape, against example/recorded: 2 paths gone, 1 of another type, 3 new",
      "  gone: GET /v1/me 200 $.zzz",
      "  gone: GET /v1/me 200 $.yyy",
      "  another type: GET /v1/me 200 $.id number -> string",
      "  new: GET /v1/me 200 $.containers[].name",
      "  new: GET /v1/me 200 $.containers[].private",
      "  new: GET /v1/me 200 $.name"
    ])
  })

  test("stops asking at a check that does not pass", async () => {
    const { run, said, asked } = await staged({ secrets: { token: "another-made-up-token" } })

    expect(await run()).toBe(false)

    expect(said).toEqual([
      "probe of fixture at 2026-10-10T10:00:00.000Z",
      "check: auth_failed; no identity named; 0 permissions missing; 0 containers offered",
      "  GET api.example.test/v1/me 401",
      UNREAD,
      NOTHING_TO_HOLD_AGAINST
    ])
    expect(asked).toEqual(["/v1/me"])
  })

  test("says a check that throws by its code alone, and reads no stream", async () => {
    const throwing = withMember(() => ({ check: () => Promise.reject(new TypeError("okapi-harbor was said")) }))
    const { run, said, asked } = await staged({ registry: throwing })

    expect(await run()).toBe(false)

    expect(said).toEqual(["probe of fixture at 2026-10-10T10:00:00.000Z", "check, ended as TypeError", UNREAD, NOTHING_TO_HOLD_AGAINST])
    expect(asked).toEqual([])
  })

  test("stops asking at the first read that ends in an error", async () => {
    const { run, said, asked } = await staged({ config: { containers: ["nope", "chat"], since: null, options: {} } })

    expect(await run()).toBe(false)

    expect(said).toEqual([
      "probe of fixture at 2026-10-10T10:00:00.000Z",
      ...CHECKED,
      "read 1 of nope, from no cursor: 0 batches, 0 events, 0 failures, ended as unavailable",
      "  GET api.example.test/v1/streams/nope/pages/0 500",
      NOTHING_TO_HOLD_AGAINST
    ])
    expect(asked).toEqual(["/v1/me", "/v1/streams/nope/pages/0"])
  })

  test("says a read that ends in an error of another make by its code alone, with what it had read until then", async () => {
    // The second batch of the chat is where the read ends: the parser's own words quote the text it could not read.
    const breaking = yielding((batch, _stream, place) => (place === 1 ? (JSON.parse("okapi-harbor was said") as Batch) : batch))
    const { run, said, asked } = await staged({ registry: breaking })

    expect(await run()).toBe(false)

    expect(said).toEqual([
      "probe of fixture at 2026-10-10T10:00:00.000Z",
      ...CHECKED,
      "read 1 of chat, from no cursor: 1 batches, 2 events, 0 failures, ended as SyntaxError",
      "  message upsert: 2, 0 after 2026-10-10T09:04:00.000Z",
      "  GET api.example.test/v1/streams/chat/pages/0 200",
      "  GET api.example.test/v1/streams/chat/pages/1 200",
      NOTHING_TO_HOLD_AGAINST
    ])
    expect(asked).toEqual(["/v1/me", ...CHAT_PAGES.slice(0, 2)])
  })

  test("sends no write: a read that tries one ends as the recorder's own stop, with nothing sent", async () => {
    const writing = withMember(({ http, baseUrl }, connector) => ({
      async *sync(stream, cursor, window, signal) {
        await http.fetch(`${baseUrl ?? ""}/v1/items/m1`, { method: "DELETE" })
        yield* connector.sync(stream, cursor, window, signal)
      }
    }))
    const { run, said, asked } = await staged({ registry: writing })

    expect(await run()).toBe(false)

    expect(said).toEqual([
      "probe of fixture at 2026-10-10T10:00:00.000Z",
      ...CHECKED,
      "read 1 of chat, from no cursor: 0 batches, 0 events, 0 failures, ended as RecordingStoppedError",
      NOTHING_TO_HOLD_AGAINST
    ])
    expect(asked).toEqual(["/v1/me"])
  })

  test("a request the recorder refused ends the read it was made in, whatever the connector made of the refusal", async () => {
    // Tried behind the tracker's last page and swallowed: the read ends well for the connector, with all it asked for answered.
    const swallowing = withMember(({ http, baseUrl }, connector) => ({
      async *sync(stream, cursor, window, signal) {
        yield* connector.sync(stream, cursor, window, signal)
        if (stream === "tracker") await http.fetch(`${baseUrl ?? ""}/v1/items/m1`, { method: "DELETE" }).catch(() => {})
      }
    }))
    const { run, said, asked } = await staged({ registry: swallowing })

    expect(await run()).toBe(false)

    const [counted, ...tracker] = TRACKER_WHOLE
    expect(said).toEqual([
      "probe of fixture at 2026-10-10T10:00:00.000Z",
      ...CHECKED,
      "read 1 of chat, from no cursor: 4 batches, 7 events, 0 failures",
      ...CHAT_WHOLE,
      `${counted}, ended as RecordingStoppedError`,
      ...tracker,
      NOTHING_TO_HOLD_AGAINST
    ])
    expect(asked).toEqual(["/v1/me", ...CHAT_PAGES, ...TRACKER_PAGES])
  })

  test("a request the recorder refused ends the check it was made in, whatever the connector made of the refusal", async () => {
    const swallowing = withMember(({ http, baseUrl }, connector) => ({
      async check(signal) {
        const checked = await connector.check(signal)
        await http.fetch(`${baseUrl ?? ""}/v1/items/m1`, { method: "DELETE" }).catch(() => {})
        return checked
      }
    }))
    const { run, said, asked } = await staged({ registry: swallowing })

    expect(await run()).toBe(false)

    expect(said).toEqual([
      "probe of fixture at 2026-10-10T10:00:00.000Z",
      "check, ended as RecordingStoppedError",
      "  GET api.example.test/v1/me 200",
      UNREAD,
      NOTHING_TO_HOLD_AGAINST
    ])
    expect(asked).toEqual(["/v1/me"])
  })

  test("counts a read whose connector asks for a pause, says until when, and reads that stream no more", async () => {
    const pausing = yielding((batch, stream) => (stream === "chat" ? { ...batch, resumeAt: "2026-10-10T11:00:00.000Z" } : batch))
    const { run, said, asked } = await staged({ registry: pausing })

    expect(await run()).toBe(true)

    expect(said).toEqual([
      "probe of fixture at 2026-10-10T10:00:00.000Z",
      ...CHECKED,
      "read 1 of chat, from no cursor: 4 batches, 7 events, 0 failures, paused until 2026-10-10T11:00:00.000Z",
      ...CHAT_WHOLE,
      ...TRACKER_WHOLE,
      "read 2 of tracker, from the cursor of read 1: 1 batches, 2 events, 0 failures",
      ...TRACKER_POLLED,
      "read 3 of tracker, from the cursor of read 2: 1 batches, 2 events, 0 failures",
      ...TRACKER_POLLED,
      NOTHING_TO_HOLD_AGAINST
    ])
    expect(asked).toEqual(["/v1/me", ...CHAT_PAGES, ...TRACKER_PAGES, "/v1/streams/tracker/pages/1", "/v1/streams/tracker/pages/1"])
    expect(asked).toHaveLength(9)
    expect(said.join("\n")).not.toContain("RecordingStoppedError")
  })

  test("names the latest moment a batch of a paused read asked to wait until, wherever in the read it came", async () => {
    const until = ["2026-10-10T11:00:00.000Z", "2026-10-10T12:00:00.000Z", "2026-10-10T11:30:00.000Z", undefined]
    const pausing = yielding((batch, stream, place) => (stream === "chat" ? { ...batch, resumeAt: until[place] } : batch))
    const { run, said } = await staged({ registry: pausing })

    expect(await run()).toBe(true)

    expect(said[5]).toBe("read 1 of chat, from no cursor: 4 batches, 7 events, 0 failures, paused until 2026-10-10T12:00:00.000Z")
    expect(said.filter((line) => line.startsWith("read ")).map((line) => line.slice(0, line.indexOf(",")))).toEqual([
      "read 1 of chat",
      "read 1 of tracker",
      "read 2 of tracker",
      "read 3 of tracker"
    ])
  })

  test("says of a read that was asked to wait and then ended in an error both, the pause first", async () => {
    const pausedThenBroken = yielding((batch, _stream, place) =>
      place === 0 ? { ...batch, resumeAt: "2026-10-10T11:00:00.000Z" } : (JSON.parse("okapi-harbor was said") as Batch)
    )
    const { run, said } = await staged({ registry: pausedThenBroken })

    expect(await run()).toBe(false)

    expect(said[5]).toBe(
      "read 1 of chat, from no cursor: 1 batches, 2 events, 0 failures, paused until 2026-10-10T11:00:00.000Z, ended as SyntaxError"
    )
    expect(said.filter((line) => line.startsWith("read "))).toHaveLength(1)
  })

  test("counts the items a read could not turn into events", async () => {
    const failure = { source: "example", kind: "message", objectId: "m9", reason: "invalid_item" }
    const failing = yielding((batch, stream) => (stream === "chat" ? { ...batch, failures: [failure, failure] } : batch))
    const { run, said } = await staged({ registry: failing })

    expect(await run()).toBe(true)

    expect(said[5]).toBe("read 1 of chat, from no cursor: 4 batches, 7 events, 8 failures")
    expect(said[13]).toBe("read 1 of tracker, from no cursor: 2 batches, 3 events, 0 failures")
  })

  test("prints a kept header's value, and never a header that tells nothing of a limit", async () => {
    const { run, said } = await staged({ headers: ["x-request-id"] })

    await run()

    expect(said[4]).toBe("  GET api.example.test/v1/me 200 x-request-id=1")
    expect(said[9]).toBe("  GET api.example.test/v1/streams/chat/pages/0 200 x-request-id=2")
    expect(said.join("\n")).not.toContain("date=")
    expect(said.join("\n")).not.toContain("content-type=")
  })

  test("counts without a second number where no moment is given", async () => {
    const { run, said } = await staged({ during: undefined })

    expect(await run()).toBe(true)

    expect(said[14]).toBe("  issue upsert: 3")
    expect(said.slice(6, 9)).toEqual(["  message absent: 1", "  message tombstone: 1", "  message upsert: 5"])
    expect(said.join("\n")).not.toContain("after")
  })

  test("counts an event that happened at the very moment given as not after it", async () => {
    // The first message was edited at 09:05:00.000 to the millisecond: one upsert alone is later.
    const { run, said } = await staged({ during: "2026-10-10T09:05:00.000Z" })

    await run()

    expect(said[8]).toBe("  message upsert: 5, 1 after 2026-10-10T09:05:00.000Z")
  })

  test("ends every read's window at the moment it is made, and hands each read the cursor the read before left", async () => {
    const reads: { stream: string; cursor: Cursor | null; end: string }[] = []
    const yieldedCursors: Cursor[] = []
    const askedAt: number[] = []
    const noting = withMember(({ clock }, connector) => ({
      check(signal) {
        askedAt.push(clock.now())
        return connector.check(signal)
      },
      async *sync(stream, cursor, window, signal) {
        askedAt.push(clock.now())
        reads.push({ stream, cursor, end: window.end })
        for await (const batch of connector.sync(stream, cursor, window, signal)) {
          yieldedCursors.push(batch.cursor)
          yield batch
        }
      }
    }))
    const { run } = await staged({ registry: noting })

    await run()

    // The check and each of the six reads are made on a clock that tells the probe's moment.
    expect(askedAt).toEqual(Array.from({ length: 7 }, () => Date.parse(AT)))
    const caughtUp = (page: number): Cursor => ({ v: 1, page, caughtUp: true })
    expect(reads).toEqual([
      { stream: "chat", cursor: null, end: AT },
      { stream: "tracker", cursor: null, end: AT },
      { stream: "chat", cursor: caughtUp(3), end: AT },
      { stream: "tracker", cursor: caughtUp(1), end: AT },
      { stream: "chat", cursor: caughtUp(3), end: AT },
      { stream: "tracker", cursor: caughtUp(1), end: AT }
    ])
    // As the store hands a cursor back: what was written of it and read again, and never the connector's own object.
    for (const { cursor } of reads) expect(yieldedCursors).not.toContain(cursor)
  })

  test("reads the streams each time with a connector of its own, as a poll does after a restart", async () => {
    // A connector that reads a stream once in its life, and ends a second read of it.
    const once = registryOf((options) => {
      const connector = EXAMPLE_ENTRY.build(options)
      const read = new Set<string>()
      return {
        ...connector,
        async *sync(stream, cursor, window, signal) {
          if (read.has(stream)) throw new Error("this connector has read the stream before")
          read.add(stream)
          yield* connector.sync(stream, cursor, window, signal)
        }
      }
    })
    const { run, said } = await staged({ registry: once })

    expect(await run()).toBe(true)

    expect(said.slice(0, -1)).toEqual(PROBED)
  })

  test("a read that yields no batch leaves its stream's cursor as the read before left it", async () => {
    const handed: (Cursor | null)[] = []
    // The second read yields nothing, as a read does that finds nothing new before its window's end.
    const idle = withMember((_options, connector) => ({
      async *sync(stream, cursor, window, signal) {
        handed.push(cursor)
        if (handed.length !== 2) yield* connector.sync(stream, cursor, window, signal)
      }
    }))
    const { run, said } = await staged({ registry: idle, config: { containers: ["chat"], since: null, options: {} } })

    expect(await run()).toBe(true)

    expect(handed).toEqual([null, { v: 1, page: 3, caughtUp: true }, { v: 1, page: 3, caughtUp: true }])
    expect(said.filter((line) => line.startsWith("read "))).toEqual([
      "read 1 of chat, from no cursor: 4 batches, 7 events, 0 failures",
      "read 2 of chat, from the cursor of read 1: 0 batches, 0 events, 0 failures",
      "read 3 of chat, from the cursor of read 2: 1 batches, 2 events, 0 failures"
    ])
  })

  test("reads a stream from no cursor again where the read before yielded no batch either", async () => {
    let reads = 0
    const idleAtFirst = withMember((_options, connector) => ({
      async *sync(stream, cursor, window, signal) {
        reads += 1
        if (reads > 1) yield* connector.sync(stream, cursor, window, signal)
      }
    }))
    const { run, said } = await staged({ registry: idleAtFirst, config: { containers: ["chat"], since: null, options: {} } })

    expect(await run()).toBe(true)

    expect(said.filter((line) => line.startsWith("read "))).toEqual([
      "read 1 of chat, from no cursor: 0 batches, 0 events, 0 failures",
      "read 2 of chat, from no cursor: 4 batches, 7 events, 0 failures",
      "read 3 of chat, from the cursor of read 2: 1 batches, 2 events, 0 failures"
    ])
  })
})

describe("requestLine", () => {
  test("says a request by its method, its host, its path and its status, and nothing an address holds behind its path", () => {
    const asked = { method: "GET", url: "https://api.example.test/v1/items/m1?page=2&per_page=100#top" }

    expect(requestLine({ request: asked, response: { status: 410 } })).toBe("GET api.example.test/v1/items/m1 410")
  })

  test("names the query a posted read's body names, and nothing else of the body", () => {
    const body = JSON.stringify({ query: "query Issues($team: String!) { issues { nodes { id } } }", variables: { team: "okapi-harbor" } })
    const unnamed = JSON.stringify({ query: "{ viewer { id } }" })
    const posted = (asked: string): string =>
      requestLine({ request: { method: "POST", url: "https://api.example.test/graphql", body: asked }, response: { status: 200 } })

    expect(posted(body)).toBe("POST api.example.test/graphql Issues 200")
    expect(posted(unnamed)).toBe("POST api.example.test/graphql 200")
    expect(posted("okapi-harbor was said")).toBe("POST api.example.test/graphql 200")
  })

  test("prints each kept header that tells of a limit as its name and its value, and none of the six that tell of none", () => {
    const headers = {
      "content-type": "application/json",
      date: "Sat, 10 Oct 2026 10:00:00 GMT",
      etag: '"made-up"',
      "last-modified": "Sat, 10 Oct 2026 09:10:00 GMT",
      link: '<https://api.example.test/v1/items?page=2>; rel="next"',
      location: "https://api.example.test/v1/items/m1",
      "retry-after": "60",
      "x-ratelimit-remaining": "4999"
    }
    const asked = { method: "GET", url: "https://api.example.test/v1/items" }

    expect(requestLine({ request: asked, response: { status: 429, headers } })).toBe(
      "GET api.example.test/v1/items 429 retry-after=60 x-ratelimit-remaining=4999"
    )
    expect(requestLine({ request: asked, response: { status: 200, headers: {} } })).toBe("GET api.example.test/v1/items 200")
  })
})
