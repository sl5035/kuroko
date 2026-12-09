import { describe, expect, test } from "vitest"
import type { Connector, Cursor, SourceEvent, SyncWindow } from "../../../src/connectors/contract"
import { createAllowList } from "../../../src/platform/http"
import { createTestPlatform, EXAMPLE_HOSTS, FakeClock } from "../../../src/testing/index"
import { feedLists, liveByStream, newestOf, readWhole, refOf, type Seen, titleOf, versionOf } from "../../../src/testing/recorder/lists"
import { at, comment, document, issue, message, NEVER, NOTHING_TO_CHECK, pagedConnector, person, removal } from "../../ingest/support"
import { correct, EXAMPLE } from "../support"

const FIRST = message("m1")
const EDITED = message("m1", { text: "The rollout starts on Tuesday." }, { occurredAt: at(5) })
const DOOMED = message("m2", { createdAt: at(1) })
const LOST = message("m3", { createdAt: at(2) })
const TICKET = issue("issue-1", { createdAt: at(3) })
const DELETION = removal("tombstone", DOOMED, at(6))
const LOSS = removal("absent", LOST, at(7))
const M1 = { source: "slack", objectId: "m1" }
const M2 = { source: "slack", objectId: "m2" }
const M3 = { source: "slack", objectId: "m3" }
const SIXTY = "0123456789".repeat(6)

/** What one whole read of the example source yields, in its order: each version by its stream, its object and its name. */
const EXAMPLE_FEED = [
  ["chat", "m1", at(0)],
  ["chat", "m2", at(1)],
  ["chat", "m3", at(2)],
  ["chat", "m1", at(5)],
  ["chat", "m2", at(6)],
  ["chat", "m3", at(7)],
  ["chat", "m4", at(10)],
  ["tracker", "issue-1", at(3)],
  ["tracker", "issue-2", at(8)],
  ["tracker", "issue-3", at(9)]
]

/** The example connector on a plain double that plays the file written for the example source, every response unused. */
function exampleConnector(): Connector {
  const clock = new FakeClock(Date.parse(EXAMPLE.at))
  return correct(createTestPlatform({ clock, allowList: createAllowList([...EXAMPLE_HOSTS]), recordings: EXAMPLE.exchanges }))
}

/** One whole read of the example source, to the moment its file says everything in it had happened by. */
function exampleFeed(): Promise<Seen[]> {
  return readWhole(exampleConnector(), EXAMPLE.at, NEVER)
}

/** Events as a read of one stream yielded them, in their order. */
function seenIn(stream: string, ...events: SourceEvent[]): Seen[] {
  return events.map((event) => ({ stream, event }))
}

/** Each of what was seen by its stream, its object and its version's name. */
function named(seen: readonly Seen[]): string[][] {
  return seen.map(({ stream, event }) => [stream, event.objectId, event.sourceVersion])
}

/** A made-up connector over pages held in memory, a batch a page, which keeps what each read of a stream was handed. */
function watched(pages: Record<string, SourceEvent[][]>) {
  const calls: { stream: string; cursor: Cursor | null; window: SyncWindow; signal: AbortSignal }[] = []
  const connector: Connector = {
    source: "made-up",
    capabilities: { incremental: true, fidelity: "upsert", push: false, listed: [], pollSeconds: 60 },
    check: () => Promise.resolve(NOTHING_TO_CHECK),
    streams: () => Promise.resolve(Object.keys(pages)),
    async *sync(stream, cursor, window, signal) {
      calls.push({ stream, cursor, window, signal })
      for (const [page, events] of (pages[stream] ?? []).entries()) yield { events, cursor: page + 1, failures: [] }
    }
  }
  return { connector, calls }
}

describe("readWhole", () => {
  test("reads every stream from no cursor to the window's end", async () => {
    const seen = await exampleFeed()

    expect(named(seen)).toEqual(EXAMPLE_FEED)
    expect(seen.filter(({ stream }) => stream === "chat")).toHaveLength(7)
    expect(seen.filter(({ stream }) => stream === "tracker")).toHaveLength(3)
  })

  test("yields nothing that happened after the end it is given", async () => {
    const seen = await readWhole(exampleConnector(), EXAMPLE.during, NEVER)

    expect(named(seen)).toEqual([
      ["chat", "m1", at(0)],
      ["chat", "m2", at(1)],
      ["chat", "m3", at(2)],
      ["tracker", "issue-1", at(3)]
    ])
  })

  test("hands each stream's one read no cursor, the end and the signal it was given", async () => {
    const { connector, calls } = watched({ chat: [[FIRST], [EDITED]], tracker: [[TICKET]] })
    const { signal } = new AbortController()

    await readWhole(connector, at(30), signal)

    expect(calls).toEqual(["chat", "tracker"].map((stream) => ({ stream, cursor: null, window: { end: at(30) }, signal })))
    expect(calls.every((call) => call.signal === signal)).toBe(true)
  })

  test("keeps the events of every batch as they came, and nothing of a stream or a batch that holds none", async () => {
    const { connector } = watched({ chat: [[FIRST, DOOMED], [EDITED]], quiet: [], tracker: [[], [TICKET]] })

    expect(await readWhole(connector, at(30), NEVER)).toStrictEqual([
      { stream: "chat", event: FIRST },
      { stream: "chat", event: DOOMED },
      { stream: "chat", event: EDITED },
      { stream: "tracker", event: TICKET }
    ])
  })

  test("reads nothing of a connector that has no stream", async () => {
    expect(await readWhole(watched({}).connector, at(30), NEVER)).toEqual([])
  })

  test("rejects with what a read threw", async () => {
    const thrown = new Error("the read was cut short")
    const { connector } = pagedConnector([[FIRST], [EDITED]], { after: 1, error: thrown })

    await expect(readWhole(connector, at(30), NEVER)).rejects.toBe(thrown)
  })
})

describe("newestOf", () => {
  test("keeps the newest version of each object, by time and then by name", () => {
    const [a, b] = [message("m1", {}, { sourceVersion: "a" }), message("m1", {}, { sourceVersion: "b" })]

    expect(newestOf(seenIn("chat", FIRST, EDITED))).toStrictEqual(seenIn("chat", EDITED))
    expect(newestOf(seenIn("chat", EDITED, FIRST))).toStrictEqual(seenIn("chat", EDITED))
    expect(newestOf(seenIn("chat", a, b))).toStrictEqual(seenIn("chat", b))
    expect(newestOf(seenIn("chat", b, a))).toStrictEqual(seenIn("chat", b))
  })

  test("takes the later time before the name that sorts last", () => {
    const early = message("m1", {}, { occurredAt: at(0), sourceVersion: "b" })
    const late = message("m1", {}, { occurredAt: at(5), sourceVersion: "a" })

    expect(newestOf(seenIn("chat", early, late))).toStrictEqual(seenIn("chat", late))
    expect(newestOf(seenIn("chat", late, early))).toStrictEqual(seenIn("chat", late))
  })

  // The log sorts names code point by code point: a comparison of UTF-16 units would put the name beyond the basic plane first.
  test("sorts two names of one time as the log does, a character beyond the basic plane after one inside it", () => {
    const inside = message("m1", {}, { sourceVersion: "v\uff5e" })
    const beyond = message("m1", {}, { sourceVersion: "v\u{1f600}" })

    expect(newestOf(seenIn("chat", inside, beyond))).toStrictEqual(seenIn("chat", beyond))
    expect(newestOf(seenIn("chat", beyond, inside))).toStrictEqual(seenIn("chat", beyond))
  })

  test("gives each object once, in the order the events first showed them, with the stream its newest version was read in", () => {
    const seen = [...seenIn("chat", FIRST, DOOMED), ...seenIn("tracker", TICKET), ...seenIn("archive", EDITED, DELETION)]

    expect(newestOf(seen)).toStrictEqual([
      { stream: "archive", event: EDITED },
      { stream: "archive", event: DELETION },
      { stream: "tracker", event: TICKET }
    ])
  })

  test("tells two objects of one id apart by their sources", () => {
    const ticket = issue("m1", { createdAt: at(3) })

    expect(newestOf(seenIn("chat", FIRST, ticket, EDITED))).toStrictEqual(seenIn("chat", EDITED, ticket))
  })

  test("keeps the first of a version that was yielded twice", () => {
    expect(newestOf([...seenIn("chat", EDITED), ...seenIn("archive", EDITED)])).toStrictEqual(seenIn("chat", EDITED))
  })

  test("of nothing is nothing", () => {
    expect(newestOf([])).toEqual([])
  })
})

describe("feedLists", () => {
  test("holds every version once, and sorts each object by what its newest version is", async () => {
    const seen = await exampleFeed()

    const lists = feedLists(seen)

    expect(lists.holds).toHaveLength(10)
    expect(new Set(lists.holds.map(({ objectId }) => objectId)).size).toBe(7)
    expect(lists).toStrictEqual({
      holds: EXAMPLE_FEED.map(([, objectId, sourceVersion]) => ({ source: "example", objectId, sourceVersion })),
      edited: [{ source: "example", objectId: "m1", sourceVersion: "2026-10-10T09:05:00.000Z" }],
      deleted: [{ source: "example", objectId: "m2" }],
      missing: [{ source: "example", objectId: "m3" }]
    })
    expect(feedLists([...seen, ...seen])).toStrictEqual(lists)
  })

  // The file was written by hand, from the scenario and not from a read: the shared suite passes the example connector on these lists.
  test("comes to the lists the example's written file declares", async () => {
    const { holds, edited, deleted, missing } = EXAMPLE

    expect(feedLists(await exampleFeed())).toEqual({ holds, edited, deleted, missing })
  })

  test("an object that was changed and then removed is not edited", () => {
    const deleted = feedLists(seenIn("chat", FIRST, EDITED, removal("tombstone", FIRST, at(6))))
    const lost = feedLists(seenIn("chat", FIRST, EDITED, removal("absent", FIRST, at(6))))

    expect(deleted).toStrictEqual({
      holds: [at(0), at(5), at(6)].map((sourceVersion) => ({ ...M1, sourceVersion })),
      edited: [],
      deleted: [M1],
      missing: []
    })
    expect(lost).toStrictEqual({ ...deleted, deleted: [], missing: [M1] })
  })

  test("an object that was shown in one version, however often, is not edited", () => {
    expect(feedLists(seenIn("chat", FIRST, FIRST))).toStrictEqual({
      holds: [{ ...M1, sourceVersion: at(0) }],
      edited: [],
      deleted: [],
      missing: []
    })
    expect(feedLists(seenIn("chat", TICKET)).edited).toEqual([])
  })

  test("names an edited object by its newest version, whatever order its versions came in", () => {
    const again = message("m1", { text: "The rollout starts on Wednesday." }, { occurredAt: at(8) })

    for (const versions of [
      [FIRST, EDITED, again],
      [again, FIRST, EDITED],
      [EDITED, again, FIRST]
    ]) {
      expect(feedLists(seenIn("chat", ...versions)).edited).toStrictEqual([{ ...M1, sourceVersion: at(8) }])
    }
  })

  test("an object that came back after it was removed is edited, and neither deleted nor missing", () => {
    const restored = message("m2", { createdAt: at(1) }, { occurredAt: at(9) })

    expect(feedLists(seenIn("chat", DOOMED, DELETION, restored))).toStrictEqual({
      holds: [at(1), at(6), at(9)].map((sourceVersion) => ({ ...M2, sourceVersion })),
      edited: [{ ...M2, sourceVersion: at(9) }],
      deleted: [],
      missing: []
    })
  })

  // The shared suite fails an object that is said to be edited and that the log holds live in one version.
  test("an object that was removed and came back in one version is not edited", () => {
    const lists = feedLists(seenIn("chat", removal("tombstone", DOOMED, at(0)), DOOMED))

    expect(lists).toStrictEqual({
      holds: [at(0), at(1)].map((sourceVersion) => ({ ...M2, sourceVersion })),
      edited: [],
      deleted: [],
      missing: []
    })
  })

  test("an object whose removal is all the feed shows of it is deleted, or missing, and held in that one version", () => {
    expect(feedLists(seenIn("chat", DELETION, LOSS))).toStrictEqual({
      holds: [
        { ...M2, sourceVersion: at(6) },
        { ...M3, sourceVersion: at(7) }
      ],
      edited: [],
      deleted: [M2],
      missing: [M3]
    })
  })

  test("sorts each object by its newest version where a removal came before the version it removes", () => {
    const lists = feedLists(seenIn("chat", LOSS, DELETION, EDITED, DOOMED, LOST, FIRST))

    expect(lists.edited).toStrictEqual([{ ...M1, sourceVersion: at(5) }])
    expect(lists.deleted).toStrictEqual([M2])
    expect(lists.missing).toStrictEqual([M3])
  })

  test("holds two versions of one time apart by their names, and takes the object they are of for edited", () => {
    const [a, b] = [message("m1", {}, { sourceVersion: "a" }), message("m1", {}, { sourceVersion: "b" })]

    expect(feedLists(seenIn("chat", b, a))).toStrictEqual({
      holds: [
        { ...M1, sourceVersion: "b" },
        { ...M1, sourceVersion: "a" }
      ],
      edited: [{ ...M1, sourceVersion: "b" }],
      deleted: [],
      missing: []
    })
  })

  test("holds two versions of one name apart where they are of two objects, or of two sources", () => {
    const ticket = issue("m1", { createdAt: at(0) })

    expect(feedLists(seenIn("chat", FIRST, message("m5"), ticket)).holds).toStrictEqual([
      { ...M1, sourceVersion: at(0) },
      { source: "slack", objectId: "m5", sourceVersion: at(0) },
      { source: "linear", objectId: "m1", sourceVersion: at(0) }
    ])
  })

  test("of nothing, every list is empty", () => {
    expect(feedLists([])).toStrictEqual({ holds: [], edited: [], deleted: [], missing: [] })
  })
})

describe("liveByStream", () => {
  test("names the objects a feed left live, of the kinds that are listed, by stream", async () => {
    const seen = await exampleFeed()
    const live = (listed: string[]): [string, string[][]][] =>
      [...liveByStream(seen, listed)].map(([stream, objects]) => [stream, named(objects)])

    expect(live(["message", "issue"])).toEqual([
      [
        "chat",
        [
          ["chat", "m1", at(5)],
          ["chat", "m4", at(10)]
        ]
      ],
      [
        "tracker",
        [
          ["tracker", "issue-1", at(3)],
          ["tracker", "issue-2", at(8)],
          ["tracker", "issue-3", at(9)]
        ]
      ]
    ])
    expect(live(["issue"])).toEqual([
      [
        "tracker",
        [
          ["tracker", "issue-1", at(3)],
          ["tracker", "issue-2", at(8)],
          ["tracker", "issue-3", at(9)]
        ]
      ]
    ])
    expect(live([])).toEqual([])
  })

  test("files a live object under the stream its newest version was read in, and keeps that version whole", () => {
    const seen = [...seenIn("chat", FIRST, DOOMED), ...seenIn("archive", EDITED)]

    expect(liveByStream(seen, ["message"])).toStrictEqual(
      new Map([
        ["archive", seenIn("archive", EDITED)],
        ["chat", seenIn("chat", DOOMED)]
      ])
    )
  })

  test("leaves out an object whose newest version is a removal, wherever in the feed its removal came", () => {
    const seen = seenIn("chat", LOSS, FIRST, DOOMED, DELETION, LOST)

    expect(liveByStream(seen, ["message"])).toStrictEqual(new Map([["chat", seenIn("chat", FIRST)]]))
  })
})

describe("refOf and versionOf", () => {
  test("name an event's object as it is asked for by id, and its version as a recorded source's lists name one", () => {
    // Its version is not named after its time, as the others' are: the name is what a list holds.
    const revised = message("m1", {}, { occurredAt: at(5), sourceVersion: "revision-2" })

    expect(refOf(TICKET)).toStrictEqual({ objectId: "issue-1", kind: "issue" })
    expect(refOf(DELETION)).toStrictEqual({ objectId: "m2", kind: "message" })
    expect(versionOf(TICKET)).toStrictEqual({ source: "linear", objectId: "issue-1", sourceVersion: at(3) })
    expect(versionOf(DELETION)).toStrictEqual({ source: "slack", objectId: "m2", sourceVersion: at(6) })
    expect(versionOf(revised)).toStrictEqual({ ...M1, sourceVersion: "revision-2" })
  })
})

describe("titleOf", () => {
  test("says an event in a few words", () => {
    expect(titleOf(TICKET)).toBe("Rotate the signing keys")
    expect(titleOf(document("doc-1"))).toBe("Launch plan")
    expect(titleOf(person("u1"))).toBe("Maya Okafor")
    expect(titleOf(FIRST)).toBe("The rollout starts on Monday.")
    expect(titleOf(comment("c1"))).toBe("The staging keys are done.")
    expect(titleOf(message("m1", { text: `${SIXTY}x` }))).toBe(`${SIXTY.slice(0, 59)}…`)
    expect(titleOf(message("m1", { text: SIXTY }))).toBe(SIXTY)
    expect(titleOf(DELETION)).toBe("")
    expect(titleOf(LOSS)).toBe("")
  })

  test("cuts a title and a name as it cuts a text", () => {
    expect(titleOf(issue("issue-1", { title: `${SIXTY}x` }))).toBe(`${SIXTY.slice(0, 59)}…`)
    expect(titleOf(issue("issue-1", { title: SIXTY }))).toBe(SIXTY)
    expect(titleOf(person("u1", { displayName: `${SIXTY}x` }))).toBe(`${SIXTY.slice(0, 59)}…`)
  })

  test("says an item that has a title by its title, an empty one too, and never by its text", () => {
    expect(titleOf(issue("issue-1", { title: "", text: "The keys expire at the end of the quarter." }))).toBe("")
  })

  // A character beyond the basic plane is two units of a text: cut by units, the 59th place could hold half of one.
  test("counts a character of two units as one, and never cuts it in half", () => {
    expect(titleOf(message("m1", { text: `${SIXTY.slice(0, 58)}\u{1f600}xyz` }))).toBe(`${SIXTY.slice(0, 58)}\u{1f600}…`)
    expect(titleOf(message("m1", { text: `${SIXTY.slice(0, 59)}\u{1f600}` }))).toBe(`${SIXTY.slice(0, 59)}\u{1f600}`)
  })
})
