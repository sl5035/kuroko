import { describe, expect, test } from "vitest"
import type { Connector, Cursor, ItemRef, SourceEvent, SyncWindow } from "../../src/connectors/contract"
import { ConnectorError, RateLimitedError, SchemaDriftError, SecretNotHeldError } from "../../src/connectors/errors"
import { CONNECTORS, createConnector } from "../../src/connectors/registry"
import { createAllowList, type Http } from "../../src/platform/http"
import {
  connectorSuite,
  createExampleConnector,
  createTestPlatform,
  EXAMPLE_ENTRY,
  EXAMPLE_HOSTS,
  type ExampleConnectorOptions,
  FakeClock,
  loadRecordedSource,
  type RecordedExchange,
  type RecordedHttp,
  UnrecordedRequestError
} from "../../src/testing/index"
import { afterMs, at, HOUR, issue, message, NEVER, removal, START } from "../ingest/support"

const BASE = "https://api.example.test"
// Made up, and of no vendor's form: a scanner for secrets must not take it for one.
const TOKEN = "made-up-token"
/** A window that holds nothing back. */
const OPEN: SyncWindow = { end: "9999-12-31T23:59:59.999Z" }
/** The header of a reply the source sent at ten, an hour after the start. */
const SENT_AT_TEN = { date: "Sat, 10 Oct 2026 10:00:00 GMT" }

const FIRST = message("m1")
const SECOND = message("m2", { createdAt: at(1) })
const THIRD = message("m3", { createdAt: at(2) })
const TICKET = issue("issue-1", { createdAt: at(3) })
// Its version is not named after its time, as the others' are: a connector that took one for the other would be found out.
const EDITED = message("m1", { text: "The rollout starts on Tuesday." }, { occurredAt: at(5), sourceVersion: "revision-2" })

const STATES = { upsert: "live", tombstone: "deleted", absent: "hidden" } as const

/** A connector that can be asked by id and for a listing, as the example connector can. */
type WholeConnector = Connector & Required<Pick<Connector, "fetch" | "listIds">>

/** Each read a connector makes, by what the tests call it, with the path its first request asks for. */
const READS: [name: string, path: string, read: (connector: WholeConnector, signal: AbortSignal) => Promise<unknown>][] = [
  ["check", "/v1/me", (connector, signal) => connector.check(signal)],
  ["sync", "/v1/streams/chat/pages/0", (connector, signal) => collect(connector.sync("chat", null, OPEN, signal))],
  ["read by id", "/v1/items/m1", (connector, signal) => connector.fetch("chat", refs("m1"), signal)],
  ["listing", "/v1/streams/chat/ids/0", (connector, signal) => collect(connector.listIds("chat", null, signal))]
]

/** Cursors of a sync that the connector did not write: of another shape or version, of a page that is none, or a listing's. */
const UNREADABLE_BY_A_SYNC: Cursor[] = [
  "a text",
  3,
  { v: 2, page: 1, caughtUp: false },
  { v: 1, page: -1, caughtUp: false },
  { v: 1, page: 1.5, caughtUp: false },
  { v: 1, page: 1 },
  { v: 1, page: 1, more: true },
  { v: 1, page: 1, caughtUp: false, extra: 1 }
]

/** Cursors of a listing that the connector did not write, a sync's among them, and two that would say that no page follows. */
const UNREADABLE_BY_A_LISTING: Cursor[] = [
  "a text",
  3,
  { v: 2, page: 1, more: false },
  { v: 1, page: -1, more: true },
  { v: 1, page: 1.5, more: true },
  { v: 1, page: 1 },
  { v: 1, page: 1, more: false, extra: 1 },
  { v: 1, page: 1, caughtUp: true }
]

/** One of the tests' made-up events as the example source sends it: an item, in the state that says what became of its object. */
function itemOf({ objectId, kind, sourceVersion, occurredAt, op, payload }: SourceEvent) {
  return { id: objectId, kind, version: sourceVersion, changedAt: occurredAt, state: STATES[op], payload }
}

/** The tests' made-up events as the connector yields them: of the example source, and marked by how they were come by. */
function yielded(via: "backfill" | "poll", ...events: SourceEvent[]): SourceEvent[] {
  return events.map((event) => ({ ...event, source: "example", via }))
}

/** A GET of a path of the example source and its reply: a status, a body of JSON where the test gives one, and headers. */
function get(path: string, status: number, json?: unknown, headers?: Record<string, string>): RecordedExchange {
  return {
    request: { method: "GET", url: `${BASE}${path}` },
    response: { status, headers, body: json === undefined ? undefined : JSON.stringify(json) }
  }
}

/** A GET of a path of the example source that is answered 200 with a body given as text, which need not be JSON. */
function answering(path: string, body: string | undefined, headers?: Record<string, string>): RecordedExchange {
  return { request: { method: "GET", url: `${BASE}${path}` }, response: { status: 200, headers, body } }
}

/** One page of a stream as the source sends it: the items of those events, and whether more pages follow. */
function page(stream: string, number: number, events: SourceEvent[], more: boolean): RecordedExchange {
  return get(`/v1/streams/${stream}/pages/${number}`, 200, { items: events.map(itemOf), more })
}

/** Names messages by their ids, as a read by id is asked for them. */
function refs(...objectIds: string[]): ItemRef[] {
  return objectIds.map((objectId) => ({ objectId, kind: "message" }))
}

function isWhole(connector: Connector): connector is WholeConnector {
  return connector.fetch !== undefined && connector.listIds !== undefined
}

/**
 * The example connector on doubles: the network plays these exchanges back, the clock stands at the start, and only the
 * example source's own host may be asked unless the test names others. It reads the stream `chat` unless told otherwise.
 */
function setup(recordings: RecordedExchange[] = [], options: Partial<ExampleConnectorOptions> = {}, hosts = EXAMPLE_HOSTS) {
  const { http } = createTestPlatform({ clock: new FakeClock(START), allowList: createAllowList([...hosts]), recordings })
  const signals: unknown[] = []
  // The double keeps no signal, so the one each request is handed is noted on its way to the double.
  const noting: Http = {
    fetch(input, init) {
      signals.push(init?.signal)
      return http.fetch(input, init)
    },
    rateLimit: (host) => http.rateLimit(host),
    limited: (response) => http.limited(response)
  }
  const connector = createExampleConnector({ http: noting, token: () => Promise.resolve(TOKEN), streams: ["chat"], ...options })
  if (!isWhole(connector)) throw new Error("the example connector lacks fetch or listIds")
  return { connector, http, signals }
}

async function collect<Page>(pages: AsyncIterable<Page>): Promise<Page[]> {
  const collected: Page[] = []
  for await (const one of pages) collected.push(one)
  return collected
}

/** What the promise rejects with, or undefined when it resolves. */
function failureOf(promise: Promise<unknown>): Promise<unknown> {
  return promise.then(
    () => undefined,
    (err: unknown) => err
  )
}

/** The path of every request the network double kept, in order. */
function asked(http: RecordedHttp): string[] {
  return http.requests.map(({ url }) => new URL(url).pathname)
}

/** Checks that a failure is a drift at that place and holds nothing more: its words are Kuroko's own, and it keeps no cause. */
function expectDrift(failure: unknown, path: string): void {
  expect(failure).toBeInstanceOf(SchemaDriftError)
  if (!(failure instanceof SchemaDriftError)) return
  expect([failure.path, failure.message, failure.cause]).toEqual([path, `a reply did not fit its schema at ${path}`, undefined])
}

describe("the example connector, on the responses written for it", () => {
  const recorded = loadRecordedSource("example", "written")
  connectorSuite(test, {
    build: ({ http }) => createExampleConnector({ http, token: () => Promise.resolve(TOKEN), streams: recorded.config.containers }),
    hosts: [...EXAMPLE_HOSTS],
    recorded
  })

  test("its file holds what review asks of a written file: a reply with a member the connector's schema does not name", () => {
    const [first] = recorded.exchanges ?? []
    const reply: unknown = JSON.parse(first?.response.body ?? "null")

    expect(first?.request.url).toBe(`${BASE}/v1/streams/chat/pages/0`)
    expect(reply).toMatchObject({ more: true, total: 7 })
  })
})

describe("createExampleConnector", () => {
  test("is the example source: it resumes from a cursor, lists messages and issues, answers by id, and is pushed nothing", () => {
    const { connector } = setup()

    expect(connector.source).toBe("example")
    expect(connector.capabilities).toEqual({
      incremental: true,
      fidelity: "upsert",
      push: false,
      listed: ["message", "issue"],
      pollSeconds: 60
    })
    expect([typeof connector.fetch, typeof connector.listIds, typeof connector.subscribe]).toEqual(["function", "function", "undefined"])
  })

  test("its streams are the ones it was told to read, in the order given, and it asks the source for none of them", async () => {
    const { connector, http } = setup([], { streams: ["tracker", "chat"] })

    expect(await connector.streams()).toEqual(["tracker", "chat"])
    expect(http.requests).toEqual([])
  })

  test("sends its token with every request, and nothing else of its own", async () => {
    const paths = [
      "/v1/me",
      "/v1/streams/chat/pages/0",
      "/v1/streams/chat/pages/1",
      "/v1/items/m1",
      "/v1/items/m2",
      "/v1/streams/chat/ids/0",
      "/v1/streams/chat/ids/1"
    ]
    const { connector, http } = setup([
      get("/v1/me", 401),
      page("chat", 0, [FIRST], true),
      page("chat", 1, [SECOND], false),
      get("/v1/items/m1", 404, undefined, SENT_AT_TEN),
      get("/v1/items/m2", 410, undefined, SENT_AT_TEN),
      get("/v1/streams/chat/ids/0", 200, { ids: [], more: true }),
      get("/v1/streams/chat/ids/1", 200, { ids: [], more: false })
    ])

    await connector.check(NEVER)
    await collect(connector.sync("chat", null, OPEN, NEVER))
    await connector.fetch("chat", refs("m1", "m2"), NEVER)
    await collect(connector.listIds("chat", null, NEVER))

    expect(http.requests).toEqual(
      paths.map((path) => ({ method: "GET", url: `${BASE}${path}`, headers: { authorization: "Bearer made-up-token" }, body: "" }))
    )
  })

  test.each(READS)(
    "asks for its token before the first request of a %s, and passes on what that rejects with",
    async (_name, _path, read) => {
      const notHeld = new SecretNotHeldError("token")
      const { connector, http } = setup([], { token: () => Promise.reject(notHeld) })

      await expect(read(connector, NEVER)).rejects.toBe(notHeld)
      expect(http.requests).toEqual([])
    }
  )

  test("asks for its token anew at each read: once it is no longer held, the read that follows ends before any request", async () => {
    const notHeld = new SecretNotHeldError("token")
    let held = true
    const token = (): Promise<string> => (held ? Promise.resolve(TOKEN) : Promise.reject(notHeld))
    const { connector, http } = setup([get("/v1/me", 401)], { token })

    await connector.check(NEVER)
    held = false

    await expect(collect(connector.sync("chat", null, OPEN, NEVER))).rejects.toBe(notHeld)
    expect(asked(http)).toEqual(["/v1/me"])
  })

  test.each(READS)(
    "hands the signal of a %s on to its request, so that calling the read off calls the request off",
    async (_name, path, read) => {
      const { connector, signals } = setup([get(path, 500)])
      const caller = new AbortController()

      await failureOf(read(connector, caller.signal))

      expect(signals).toHaveLength(1)
      expect(signals[0]).toBe(caller.signal)
    }
  )

  test.each(READS)(
    "passes on what the HTTP seam rejects a request of a %s with, as when no recording answers it",
    async (_name, _path, read) => {
      const { connector } = setup()

      await expect(read(connector, NEVER)).rejects.toBeInstanceOf(UnrecordedRequestError)
    }
  )

  test("asks the address it was given in place of its own", async () => {
    const { connector, http } = setup(
      [{ request: { method: "GET", url: "http://localhost:4010/v1/me" }, response: { status: 401 } }],
      { baseUrl: "http://localhost:4010" },
      ["localhost:4010"]
    )

    await connector.check(NEVER)

    expect(http.requests.map(({ url }) => url)).toEqual(["http://localhost:4010/v1/me"])
  })

  test("puts a stream's name and an item's id into the path encoded", async () => {
    const { connector, http } = setup([
      get("/v1/streams/a%2Fb/pages/0", 200, { items: [], more: false }),
      get("/v1/streams/a%2Fb/ids/0", 200, { ids: [], more: false }),
      get("/v1/items/c%2Fd%3Fe", 410, undefined, SENT_AT_TEN)
    ])

    await collect(connector.sync("a/b", null, OPEN, NEVER))
    await collect(connector.listIds("a/b", null, NEVER))
    await connector.fetch("a/b", refs("c/d?e"), NEVER)

    expect(asked(http)).toEqual(["/v1/streams/a%2Fb/pages/0", "/v1/streams/a%2Fb/ids/0", "/v1/items/c%2Fd%3Fe"])
  })

  test.each(READS)("ends a %s that the source limits with the time the source named, placed by the clock", async (_name, path, read) => {
    const { connector } = setup([get(path, 429, undefined, { "retry-after": "30" })])

    const limited = await failureOf(read(connector, NEVER))

    expect(limited).toBeInstanceOf(RateLimitedError)
    expect(limited).toMatchObject({ retryAt: START + 30_000 })
  })

  test("ends a limited read with no time where the source named none", async () => {
    const { connector } = setup([get("/v1/streams/chat/pages/0", 429)])

    const limited = await failureOf(collect(connector.sync("chat", null, OPEN, NEVER)))

    expect(limited).toBeInstanceOf(RateLimitedError)
    expect(limited).toMatchObject({ retryAt: null })
  })

  test("reads the time of a limit for the host of the address it was given", async () => {
    const { connector } = setup(
      [
        {
          request: { method: "GET", url: "http://localhost:4010/v1/streams/chat/pages/0" },
          response: { status: 429, headers: { "retry-after": "30" } }
        }
      ],
      { baseUrl: "http://localhost:4010" },
      ["localhost:4010"]
    )

    expect(await failureOf(collect(connector.sync("chat", null, OPEN, NEVER)))).toMatchObject({ retryAt: START + 30_000 })
  })

  // Every status the example has no reading of is an outage to it, a redirect too: a shortcut of its own, and no pattern.
  test.each([
    [401, "auth_failed"],
    [403, "forbidden"],
    [404, "stream_gone"],
    [500, "unavailable"],
    [503, "unavailable"],
    [302, "unavailable"]
  ])("ends a sync and a listing that are answered %i as %s", async (status, code) => {
    const sync = setup([get("/v1/streams/chat/pages/0", status)])
    const listing = setup([get("/v1/streams/chat/ids/0", status)])

    const failures = [
      await failureOf(collect(sync.connector.sync("chat", null, OPEN, NEVER))),
      await failureOf(collect(listing.connector.listIds("chat", null, NEVER)))
    ]

    for (const failure of failures) {
      expect(failure).toBeInstanceOf(ConnectorError)
      expect(failure).toMatchObject({ code })
    }
  })

  test("takes a member the source adds for no drift: a reply that holds more than the connector reads is read as before", async () => {
    const { connector } = setup([
      get("/v1/me", 200, {
        id: "u1",
        name: "Maya Okafor",
        tier: "team",
        containers: [{ id: "chat", name: "launch", private: false, pinned: 1 }]
      }),
      get("/v1/streams/chat/pages/0", 200, { items: [{ ...itemOf(FIRST), pinned: true }], more: false, total: 3 }),
      get("/v1/streams/chat/ids/0", 200, { ids: [{ id: "m1", kind: "message", pinned: true }], more: false, total: 3 })
    ])

    expect(await connector.check(NEVER)).toMatchObject({
      problem: null,
      containers: [{ id: "chat", name: "launch", visibility: "public" }]
    })
    expect(await collect(connector.sync("chat", null, OPEN, NEVER))).toEqual([
      { events: yielded("backfill", FIRST), cursor: { v: 1, page: 0, caughtUp: true }, failures: [] }
    ])
    expect(await collect(connector.listIds("chat", null, NEVER))).toEqual([{ ids: refs("m1"), cursor: { v: 1, page: 1, more: false } }])
  })
})

describe("createExampleConnector, a check", () => {
  test("says of a credential the source takes who it acts as and what it offers to read, a private container as private", async () => {
    const { connector, http } = setup([
      get("/v1/me", 200, {
        id: "u1",
        name: "Maya Okafor",
        containers: [
          { id: "chat", name: "launch", private: false },
          { id: "tracker", name: "Platform", private: true }
        ]
      })
    ])

    expect(await connector.check(NEVER)).toEqual({
      problem: null,
      identity: { ref: "example:user:u1", name: "Maya Okafor" },
      missing: [],
      containers: [
        { id: "chat", name: "launch", visibility: "public" },
        { id: "tracker", name: "Platform", visibility: "private" }
      ],
      expiresAt: null
    })
    expect(asked(http)).toEqual(["/v1/me"])
  })

  test("answers that a credential the source refuses has failed, and does not throw", async () => {
    const { connector } = setup([get("/v1/me", 401, { message: "The token was revoked." })])

    expect(await connector.check(NEVER)).toEqual({ problem: "auth_failed", identity: null, missing: [], containers: [], expiresAt: null })
  })

  test("names the permissions a credential lacks as the source names them, and says nothing else of it", async () => {
    const { connector } = setup([get("/v1/me", 403, { message: "The token lacks two scopes.", missing: ["items:read", "people:read"] })])

    expect(await connector.check(NEVER)).toEqual({
      problem: "forbidden",
      identity: null,
      missing: ["items:read", "people:read"],
      containers: [],
      expiresAt: null
    })
  })

  test.each([
    [404, "stream_gone"],
    [500, "unavailable"],
    [302, "unavailable"]
  ])("rejects when it is answered %i, which says nothing of the credential: %s", async (status, code) => {
    const { connector } = setup([get("/v1/me", status)])

    const failure = await failureOf(connector.check(NEVER))

    expect(failure).toBeInstanceOf(ConnectorError)
    expect(failure).toMatchObject({ code })
  })

  test.each([
    ["an account that is no JSON", 200, "<html>quince-lantern</html>", "(root)"],
    ["an account with an empty id", 200, JSON.stringify({ id: "", name: "Maya Okafor", containers: [] }), "id"],
    ["an account with an empty name", 200, JSON.stringify({ id: "u1", name: "", containers: [] }), "name"],
    [
      "a container with an empty id",
      200,
      JSON.stringify({ id: "u1", name: "Maya Okafor", containers: [{ id: "", name: "launch", private: false }] }),
      "containers.0.id"
    ],
    [
      "a container that does not say whether it is private",
      200,
      JSON.stringify({ id: "u1", name: "Maya Okafor", containers: [{ id: "chat", name: "launch" }] }),
      "containers.0.private"
    ],
    ["a refusal that does not name what is missing", 403, JSON.stringify({ message: "quince-lantern" }), "missing"],
    ["a refusal that names what is missing by no text", 403, JSON.stringify({ missing: ["items:read", 7] }), "missing.1"]
  ])("rejects as drift for %s, naming the place and nothing of the reply", async (_what, status, body, path) => {
    const { connector } = setup([{ request: { method: "GET", url: `${BASE}/v1/me` }, response: { status, body } }])

    expectDrift(await failureOf(connector.check(NEVER)), path)
  })
})

describe("createExampleConnector, a sync", () => {
  test("reads a stream page by page, a batch for each, up to the page the source calls its last, where its cursor then stays", async () => {
    const { connector, http } = setup([
      page("chat", 0, [FIRST, SECOND], true),
      page("chat", 1, [THIRD], true),
      page("chat", 2, [EDITED], false)
    ])

    expect(await collect(connector.sync("chat", null, OPEN, NEVER))).toEqual([
      { events: yielded("backfill", FIRST, SECOND), cursor: { v: 1, page: 1, caughtUp: false }, failures: [] },
      { events: yielded("backfill", THIRD), cursor: { v: 1, page: 2, caughtUp: false }, failures: [] },
      { events: yielded("backfill", EDITED), cursor: { v: 1, page: 2, caughtUp: true }, failures: [] }
    ])
    expect(asked(http)).toEqual(["/v1/streams/chat/pages/0", "/v1/streams/chat/pages/1", "/v1/streams/chat/pages/2"])
  })

  test("goes on from the page its cursor names, and marks what it reads as polled once a cursor says it caught up", async () => {
    const pages = (): RecordedExchange[] => [page("chat", 1, [THIRD], true), page("chat", 2, [EDITED], false)]
    const stopped = setup(pages())
    const caughtUp = setup(pages())

    // A read that goes on after a stop behind the first batch, and the read that follows one which reached the last page.
    const afterStop = await collect(stopped.connector.sync("chat", { v: 1, page: 1, caughtUp: false }, OPEN, NEVER))
    const afterEnd = await collect(caughtUp.connector.sync("chat", { v: 1, page: 2, caughtUp: true }, OPEN, NEVER))

    expect(afterStop).toEqual([
      { events: yielded("backfill", THIRD), cursor: { v: 1, page: 2, caughtUp: false }, failures: [] },
      { events: yielded("backfill", EDITED), cursor: { v: 1, page: 2, caughtUp: true }, failures: [] }
    ])
    expect(asked(stopped.http)).toEqual(["/v1/streams/chat/pages/1", "/v1/streams/chat/pages/2"])
    // The last page is read again: the source may have added to it since, and the log takes each event once.
    expect(afterEnd).toEqual([{ events: yielded("poll", EDITED), cursor: { v: 1, page: 2, caughtUp: true }, failures: [] }])
    expect(asked(caughtUp.http)).toEqual(["/v1/streams/chat/pages/2"])
  })

  test("stays caught up when the source has grown by a page since: the pages that follow are polled too", async () => {
    const { connector } = setup([page("chat", 1, [THIRD], true), page("chat", 2, [EDITED], false)])

    expect(await collect(connector.sync("chat", { v: 1, page: 1, caughtUp: true }, OPEN, NEVER))).toEqual([
      { events: yielded("poll", THIRD), cursor: { v: 1, page: 2, caughtUp: true }, failures: [] },
      { events: yielded("poll", EDITED), cursor: { v: 1, page: 2, caughtUp: true }, failures: [] }
    ])
  })

  test("turns an item's state into what became of its object: live an upsert, deleted a tombstone, hidden an absence", async () => {
    const deletion = removal("tombstone", SECOND, at(6))
    const loss = removal("absent", THIRD, at(7))
    const { connector } = setup([page("chat", 0, [FIRST, TICKET, deletion, loss], false)])

    const [batch] = await collect(connector.sync("chat", null, OPEN, NEVER))

    expect(batch?.events).toEqual(yielded("backfill", FIRST, TICKET, deletion, loss))
  })

  test("yields a removal with nothing of what the source still sends with it", async () => {
    const deletion = removal("tombstone", SECOND, at(6))
    const { connector } = setup([
      get("/v1/streams/chat/pages/0", 200, { items: [{ ...itemOf(deletion), payload: SECOND.payload }], more: false })
    ])

    const [batch] = await collect(connector.sync("chat", null, OPEN, NEVER))

    expect(batch?.events).toEqual(yielded("backfill", deletion))
  })

  test("holds back what happened after the window's end, under a cursor that stays at the page, and asks for no later page", async () => {
    const { connector, http } = setup([page("chat", 0, [FIRST, SECOND], true), page("chat", 1, [THIRD, EDITED], true)])

    // The window ends four minutes in: after the third message, and before the edit of the first.
    expect(await collect(connector.sync("chat", null, { end: at(4) }, NEVER))).toEqual([
      { events: yielded("backfill", FIRST, SECOND), cursor: { v: 1, page: 1, caughtUp: false }, failures: [] },
      { events: yielded("backfill", THIRD), cursor: { v: 1, page: 1, caughtUp: false }, failures: [] }
    ])
    expect(asked(http)).toEqual(["/v1/streams/chat/pages/0", "/v1/streams/chat/pages/1"])
  })

  test("still says it caught up when the window cuts a page it polls", async () => {
    const { connector } = setup([page("chat", 1, [THIRD, EDITED], false)])

    expect(await collect(connector.sync("chat", { v: 1, page: 1, caughtUp: true }, { end: at(4) }, NEVER))).toEqual([
      { events: yielded("poll", THIRD), cursor: { v: 1, page: 1, caughtUp: true }, failures: [] }
    ])
  })

  test("reads what happened at the window's end, and holds back what happened a millisecond after it", async () => {
    const pages = (): RecordedExchange[] => [page("chat", 0, [FIRST, EDITED], false)]
    const reaching = setup(pages())
    const short = setup(pages())

    // The edit happened five minutes in, to the millisecond.
    const reached = await collect(reaching.connector.sync("chat", null, { end: afterMs(300_000) }, NEVER))
    const cut = await collect(short.connector.sync("chat", null, { end: afterMs(299_999) }, NEVER))

    expect(reached).toEqual([{ events: yielded("backfill", FIRST, EDITED), cursor: { v: 1, page: 0, caughtUp: true }, failures: [] }])
    expect(cut).toEqual([{ events: yielded("backfill", FIRST), cursor: { v: 1, page: 0, caughtUp: false }, failures: [] }])
  })

  test("yields nothing of a page that lies past the window as a whole, as when its cursor is ahead of its window", async () => {
    const { connector, http } = setup([page("chat", 1, [EDITED], true)])

    expect(await collect(connector.sync("chat", { v: 1, page: 1, caughtUp: true }, { end: at(4) }, NEVER))).toEqual([])
    expect(asked(http)).toEqual(["/v1/streams/chat/pages/1"])
  })

  test.each(UNREADABLE_BY_A_SYNC)("takes the cursor %j, which it did not write, as none", async (cursor) => {
    const { connector, http } = setup([page("chat", 0, [FIRST], false)])

    expect(await collect(connector.sync("chat", cursor, OPEN, NEVER))).toEqual([
      { events: yielded("backfill", FIRST), cursor: { v: 1, page: 0, caughtUp: true }, failures: [] }
    ])
    expect(asked(http)).toEqual(["/v1/streams/chat/pages/0"])
  })

  test("turns an item that does not map into one failure, named by what it says of itself, and yields the rest of its page", async () => {
    const { connector } = setup([
      get("/v1/streams/chat/pages/0", 200, {
        items: [itemOf(FIRST), { ...itemOf(SECOND), changedAt: "quince-lantern o'clock" }, itemOf(THIRD)],
        more: false
      })
    ])

    expect(await collect(connector.sync("chat", null, OPEN, NEVER))).toEqual([
      {
        events: yielded("backfill", FIRST, THIRD),
        cursor: { v: 1, page: 0, caughtUp: true },
        failures: [{ source: "example", kind: "message", objectId: "m2", reason: "invalid_item" }]
      }
    ])
  })

  test.each([
    ["a kind that is no kind of event", { ...itemOf(SECOND), kind: "task" }, "task", "m2"],
    ["a state the source does not have", { ...itemOf(SECOND), state: "archived" }, "message", "m2"],
    ["the payload of another kind", { ...itemOf(SECOND), payload: TICKET.payload }, "message", "m2"],
    ["no payload though it is live", { ...itemOf(SECOND), payload: null }, "message", "m2"],
    ["a version that is empty", { ...itemOf(SECOND), version: "" }, "message", "m2"],
    ["an id that is no text", { ...itemOf(SECOND), id: 7 }, "message", "unknown"],
    ["a kind that is no text", { ...itemOf(SECOND), kind: 7 }, "unknown", "m2"]
  ])("reports an item with %s as failed, named by as much as it says of itself", async (_fault, item, kind, objectId) => {
    const { connector } = setup([get("/v1/streams/chat/pages/0", 200, { items: [item], more: false })])

    const [batch] = await collect(connector.sync("chat", null, OPEN, NEVER))

    expect(batch).toMatchObject({ events: [], failures: [{ source: "example", kind, objectId, reason: "invalid_item" }] })
  })

  test.each([
    ["a text", "quince-lantern"],
    ["a number", 7],
    ["nothing", null],
    ["a list", [itemOf(SECOND)]],
    ["an object that names neither its id nor its kind", { state: "live", payload: SECOND.payload }],
    ["an object whose id and kind are no texts", { ...itemOf(SECOND), id: 7, kind: ["message"] }],
    ["an object whose id and kind are empty", { ...itemOf(SECOND), id: "", kind: "" }]
  ])("reports an item that is %s as failed, under names that say it is unknown", async (_what, item) => {
    const { connector } = setup([get("/v1/streams/chat/pages/0", 200, { items: [item, itemOf(THIRD)], more: false })])

    expect(await collect(connector.sync("chat", null, OPEN, NEVER))).toEqual([
      {
        events: yielded("backfill", THIRD),
        cursor: { v: 1, page: 0, caughtUp: true },
        failures: [{ source: "example", kind: "unknown", objectId: "unknown", reason: "invalid_item" }]
      }
    ])
  })

  test.each([
    ["no JSON", "<html>quince-lantern</html>", "(root)"],
    ["empty", "", "(root)"],
    ["without a body", undefined, "(root)"],
    ["a text and no page", JSON.stringify("quince-lantern"), "(root)"],
    ["a page whose items are a text", JSON.stringify({ items: "quince-lantern", more: true }), "items"],
    ["a page that does not say whether more follow", JSON.stringify({ items: [] }), "more"],
    ["a page that fits in neither place, of which the first is named", JSON.stringify({ items: "quince-lantern" }), "items"]
  ])("ends at a reply that is %s as drift, naming the place and nothing of the reply", async (_what, body, path) => {
    const { connector } = setup([answering("/v1/streams/chat/pages/0", body)])

    expectDrift(await failureOf(collect(connector.sync("chat", null, OPEN, NEVER))), path)
  })

  test("ends at a limit in the middle of a stream once the batches before it are yielded, each with its cursor", async () => {
    const { connector } = setup([page("chat", 0, [FIRST], true), get("/v1/streams/chat/pages/1", 429, undefined, { "retry-after": "60" })])
    const batches = connector.sync("chat", null, OPEN, NEVER)[Symbol.asyncIterator]()

    expect(await batches.next()).toEqual({
      done: false,
      value: { events: yielded("backfill", FIRST), cursor: { v: 1, page: 1, caughtUp: false }, failures: [] }
    })
    await expect(batches.next()).rejects.toMatchObject({ code: "rate_limited", retryAt: START + 60_000 })
  })
})

describe("createExampleConnector, a read by id", () => {
  test("asks for each item once, in the order given: a 200 is its event, marked as polled, a 410 a deletion and a 404 a loss", async () => {
    const { connector, http } = setup([
      get("/v1/items/m1", 200, itemOf(EDITED), SENT_AT_TEN),
      get("/v1/items/m2", 410, undefined, SENT_AT_TEN),
      get("/v1/items/m3", 404, undefined, SENT_AT_TEN)
    ])

    expect(await connector.fetch("chat", refs("m3", "m1", "m2"), NEVER)).toEqual({
      events: yielded("poll", EDITED),
      gone: [
        { objectId: "m3", kind: "message", how: "hidden" },
        { objectId: "m2", kind: "message", how: "deleted" }
      ],
      failures: [],
      at: "2026-10-10T10:00:00.000Z"
    })
    expect(asked(http)).toEqual(["/v1/items/m3", "/v1/items/m1", "/v1/items/m2"])
  })

  test("names what is gone by the kind it was asked for", async () => {
    const { connector } = setup([get("/v1/items/issue-2", 410, undefined, SENT_AT_TEN)])

    expect((await connector.fetch("tracker", [{ objectId: "issue-2", kind: "issue" }], NEVER)).gone).toEqual([
      { objectId: "issue-2", kind: "issue", how: "deleted" }
    ])
  })

  test("is timed by the newest of its replies' own times, whichever of them came first", async () => {
    const { connector } = setup([
      get("/v1/items/m2", 410, undefined, { date: "Sat, 10 Oct 2026 10:00:07 GMT" }),
      get("/v1/items/m3", 404, undefined, SENT_AT_TEN)
    ])

    expect((await connector.fetch("chat", refs("m2", "m3"), NEVER)).at).toBe("2026-10-10T10:00:07.000Z")
  })

  // The source's clock has whole seconds: a removal timed before the version it removes would remove nothing.
  test("is timed by its newest event where that happened after the replies were sent, and by the replies otherwise", async () => {
    const after = setup([
      get("/v1/items/m1", 200, itemOf(message("m1", {}, { occurredAt: afterMs(HOUR + 400) })), SENT_AT_TEN),
      get("/v1/items/m2", 410, undefined, SENT_AT_TEN)
    ])
    const before = setup([get("/v1/items/m1", 200, itemOf(message("m1", {}, { occurredAt: afterMs(HOUR - 1_000) })), SENT_AT_TEN)])

    expect((await after.connector.fetch("chat", refs("m1", "m2"), NEVER)).at).toBe("2026-10-10T10:00:00.400Z")
    expect((await before.connector.fetch("chat", refs("m1"), NEVER)).at).toBe("2026-10-10T10:00:00.000Z")
  })

  test.each([
    ["no date", undefined],
    ["a date of another form", { date: "2026-10-10T10:00:00.000Z" }],
    ["a date of HTTP's form that names no day", { date: "Sat, 32 Oct 2026 10:00:00 GMT" }],
    ["a date of HTTP's form behind other text", { date: "at Sat, 10 Oct 2026 10:00:00 GMT" }],
    // Read leniently, this one would be taken for nine o'clock.
    ["a date of HTTP's form with an offset after it", { date: "Sat, 10 Oct 2026 10:00:00 GMT+1" }]
  ])("ends as drift at the reply's date for a reply with %s, whether the reply shows the item or not", async (_what, headers) => {
    const shown = setup([get("/v1/items/m1", 200, itemOf(FIRST), headers)])
    const gone = setup([get("/v1/items/m1", 410, undefined, headers)])

    expectDrift(await failureOf(shown.connector.fetch("chat", refs("m1"), NEVER)), "headers.date")
    expectDrift(await failureOf(gone.connector.fetch("chat", refs("m1"), NEVER)), "headers.date")
  })

  test("reports an item it cannot read as failed, under the id and the kind it was asked for, and reads the others", async () => {
    const { connector } = setup([
      answering("/v1/items/m1", "<html>quince-lantern</html>", SENT_AT_TEN),
      get("/v1/items/m2", 200, { ...itemOf(TICKET), changedAt: "quince-lantern o'clock" }, SENT_AT_TEN),
      get("/v1/items/m3", 200, itemOf(THIRD), SENT_AT_TEN)
    ])

    expect(await connector.fetch("chat", refs("m1", "m2", "m3"), NEVER)).toEqual({
      events: yielded("poll", THIRD),
      gone: [],
      failures: [
        { source: "example", kind: "message", objectId: "m1", reason: "invalid_item" },
        { source: "example", kind: "message", objectId: "m2", reason: "invalid_item" }
      ],
      at: "2026-10-10T10:00:00.000Z"
    })
  })

  // A refusal or an outage says nothing of the item: taken for an answer, it would remove what is still there.
  test.each([
    [401, "auth_failed"],
    [403, "forbidden"],
    [500, "unavailable"],
    [302, "unavailable"]
  ])("takes nothing for gone when it is answered %i: it ends as %s", async (status, code) => {
    const { connector } = setup([get("/v1/items/m1", status, undefined, SENT_AT_TEN)])

    const failure = await failureOf(connector.fetch("chat", refs("m1"), NEVER))

    expect(failure).toBeInstanceOf(ConnectorError)
    expect(failure).toMatchObject({ code })
  })
})

describe("createExampleConnector, a listing", () => {
  test("names what a stream holds page by page, each page with the cursor that resumes after it", async () => {
    const { connector, http } = setup([
      get("/v1/streams/chat/ids/0", 200, { ids: [{ id: "m1", kind: "message" }], more: true }),
      get("/v1/streams/chat/ids/1", 200, {
        ids: [
          { id: "m4", kind: "message" },
          { id: "issue-1", kind: "issue" }
        ],
        more: false
      })
    ])

    expect(await collect(connector.listIds("chat", null, NEVER))).toEqual([
      { ids: [{ objectId: "m1", kind: "message" }], cursor: { v: 1, page: 1, more: true } },
      {
        ids: [
          { objectId: "m4", kind: "message" },
          { objectId: "issue-1", kind: "issue" }
        ],
        cursor: { v: 1, page: 2, more: false }
      }
    ])
    expect(asked(http)).toEqual(["/v1/streams/chat/ids/0", "/v1/streams/chat/ids/1"])
  })

  test("resumes after the page its cursor names", async () => {
    const { connector, http } = setup([get("/v1/streams/chat/ids/1", 200, { ids: [{ id: "m4", kind: "message" }], more: false })])

    expect(await collect(connector.listIds("chat", { v: 1, page: 1, more: true }, NEVER))).toEqual([
      { ids: refs("m4"), cursor: { v: 1, page: 2, more: false } }
    ])
    expect(asked(http)).toEqual(["/v1/streams/chat/ids/1"])
  })

  test("yields no page when it is handed the cursor of its last page, which says none follows: it asks its source nothing", async () => {
    // The page after the last is there to be asked for, as a source would answer it: a page of no ids.
    const pages = [
      get("/v1/streams/chat/ids/0", 200, { ids: [{ id: "m1", kind: "message" }], more: true }),
      get("/v1/streams/chat/ids/1", 200, { ids: [{ id: "m4", kind: "message" }], more: false }),
      get("/v1/streams/chat/ids/2", 200, { ids: [], more: false })
    ]
    const listed = setup(pages)
    const resumed = setup(pages)

    const cursors = (await collect(listed.connector.listIds("chat", null, NEVER))).map(({ cursor }) => cursor)

    expect(cursors).toEqual([
      { v: 1, page: 1, more: true },
      { v: 1, page: 2, more: false }
    ])
    expect(await collect(resumed.connector.listIds("chat", cursors.at(-1) ?? null, NEVER))).toEqual([])
    expect(resumed.http.requests).toEqual([])
  })

  test.each(UNREADABLE_BY_A_LISTING)("lists from the start for the cursor %j, which it did not write", async (cursor) => {
    const { connector, http } = setup([get("/v1/streams/chat/ids/0", 200, { ids: [{ id: "m1", kind: "message" }], more: false })])

    expect(await collect(connector.listIds("chat", cursor, NEVER))).toEqual([{ ids: refs("m1"), cursor: { v: 1, page: 1, more: false } }])
    expect(asked(http)).toEqual(["/v1/streams/chat/ids/0"])
  })

  test.each([
    ["no JSON", "<html>quince-lantern</html>", "(root)"],
    [
      "a page that names an object of no kind of event",
      JSON.stringify({ ids: [{ id: "m1", kind: "quince-lantern" }], more: false }),
      "ids.0.kind"
    ],
    [
      "a page that names an object by an empty id",
      JSON.stringify({
        ids: [
          { id: "m1", kind: "message" },
          { id: "", kind: "message" }
        ],
        more: false
      }),
      "ids.1.id"
    ]
  ])("ends at a reply that is %s as drift, naming the place and nothing of the reply", async (_what, body, path) => {
    const { connector } = setup([answering("/v1/streams/chat/ids/0", body)])

    expectDrift(await failureOf(collect(connector.listIds("chat", null, NEVER))), path)
  })
})

describe("EXAMPLE_ENTRY", () => {
  /** Builds a connector as the runtime does, through a registry that holds the example's entry in the fixture source's place. */
  function build(
    recordings: RecordedExchange[],
    account: { containers?: string[]; options?: unknown; baseUrl?: string; hosts?: readonly string[] } = {}
  ) {
    const { containers = ["chat"], options = {}, baseUrl, hosts = EXAMPLE_HOSTS } = account
    const { files, http, sockets, clock, logger } = createTestPlatform({ allowList: createAllowList([...hosts]), recordings })
    const connector = createConnector({ ...CONNECTORS, fixture: EXAMPLE_ENTRY }, "fixture", {
      config: { containers, since: null, options },
      files,
      http,
      sockets,
      clock,
      logger,
      // The secret says which slot it was asked for by, so that the token a request carries tells the slot.
      secret: (slot) => Promise.resolve(`made-up-${slot}`),
      baseUrl
    })
    return { connector, http }
  }

  test("declares the example source's one host, and no rate profile", () => {
    expect(EXAMPLE_HOSTS).toEqual(["api.example.test"])
    expect(EXAMPLE_ENTRY.hosts).toBe(EXAMPLE_HOSTS)
    expect(EXAMPLE_ENTRY.rateProfile).toBeNull()
  })

  test("builds the connector from an account's configuration: its streams are the containers, its token the slot's secret", async () => {
    const { connector, http } = build([get("/v1/me", 401)], { containers: ["chat"] })

    await connector.check(NEVER)

    expect(connector.source).toBe("example")
    expect(await connector.streams()).toEqual(["chat"])
    expect(http.requests.map(({ headers }) => headers)).toEqual([{ authorization: "Bearer made-up-token" }])
  })

  test("hands the connector the address it is given in place of the source's own", async () => {
    const { connector, http } = build([{ request: { method: "GET", url: "http://localhost:4010/v1/me" }, response: { status: 401 } }], {
      baseUrl: "http://localhost:4010",
      hosts: ["localhost:4010"]
    })

    await connector.check(NEVER)

    expect(http.requests.map(({ url }) => url)).toEqual(["http://localhost:4010/v1/me"])
  })

  test("takes no option of its own: an account's configuration that names one is refused", () => {
    expect(() => build([], { options: { depth: 2 } })).toThrow("the fixture connector's config is invalid: options: unrecognized_keys")
    expect(() => build([], { options: {} })).not.toThrow()
  })
})
