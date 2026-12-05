import { describe, expect, expectTypeOf, it } from "vitest"
import { isMethodName, METHOD_NAMES, type MethodName, type MethodParams, type MethodResult, METHODS, WINDOW_METHODS } from "../src/methods"

const TIME = "2026-03-02T09:00:00.000Z"
const LATER = "2026-03-09T09:00:00.000Z"

// One valid call of every method; its type makes the compiler ask for a sample whenever a method is added.
const SAMPLES: { [M in MethodName]: { params: MethodParams<M>; result: MethodResult<M> } } = {
  hello: {
    params: { client: "cli", protocolVersion: 1 },
    result: { protocolVersion: 1, coreVersion: "0.1.0", capabilities: ["events"] }
  },
  health: {
    params: {},
    result: {
      status: "ok",
      coreVersion: "0.1.0",
      uptimeMs: 1234.5,
      schemaVersion: 3,
      vectorSearch: true,
      eventLoopDelayMs: { p50: 0.4, p99: 7.9 },
      jobs: { pending: 12, running: 1, failed: 0 }
    }
  },
  shutdown: { params: {}, result: {} },
  "events.subscribe": { params: { topics: ["core.status"] }, result: { topics: ["core.status"] } },
  "events.unsubscribe": { params: { topics: ["core.status"] }, result: { topics: [] } },
  "search.query": {
    params: { query: "when does the rollout start", limit: 5, sources: ["slack", "linear"], since: TIME, until: LATER },
    result: {
      hits: [
        {
          chunkId: "c0ffee",
          source: "slack",
          unitKind: "thread",
          title: "#launch: The rollout starts on Monday.",
          snippet: "Maya Okafor (2026-03-02 09:00): The rollout starts on Monday.",
          url: "https://chat.example.test/launch/m1",
          ts: TIME,
          visibility: "private",
          score: 3.25,
          legs: ["keyword"]
        }
      ],
      vectorSearch: "off"
    }
  },
  "search.open": {
    params: { chunkId: "c0ffee" },
    result: {
      text: "Maya Okafor (2026-03-02 09:00): The rollout starts on Monday.",
      title: "#launch: The rollout starts on Monday.",
      url: null,
      source: "slack",
      ts: TIME,
      visibility: "dm",
      spans: [{ objectId: "m1", start: 0, end: 61, current: true }]
    }
  },
  "sources.list": {
    params: {},
    result: {
      accounts: [
        {
          accountId: "acct-work",
          source: "slack",
          label: "A made-up workspace",
          status: "connected",
          streams: [
            { stream: "channel:launch", lastOkAt: TIME, lastError: null },
            { stream: "channel:random", lastOkAt: null, lastError: "ECONNRESET" }
          ],
          events: 54,
          chunks: 33,
          failures: 1
        }
      ]
    }
  },
  "index.rebuild": {
    params: {},
    result: {
      accounts: [
        { accountId: "acct-work", units: 28, chunks: 33, failed: 0 },
        { accountId: "acct-side", units: 0, chunks: 0, failed: 2 }
      ]
    }
  },
  "dev.seed": {
    params: { path: "/made-up/workspaces/small" },
    result: { accountId: "fixture-small", streams: 5, events: 54, chunks: 33, rejected: 0, heldBack: 2 }
  }
}

const HIT = SAMPLES["search.query"].result.hits[0]
const OPENED = SAMPLES["search.open"].result
const ACCOUNT = SAMPLES["sources.list"].result.accounts[0]

const NOT_OBJECTS = [
  ["nothing", undefined],
  ["null", null],
  ["a list", []],
  ["a string", "{}"],
  ["a number", 7]
] as const

describe("the method table", () => {
  it("lists every method the core serves", () => {
    expect(METHOD_NAMES).toEqual([
      "hello",
      "health",
      "shutdown",
      "events.subscribe",
      "events.unsubscribe",
      "search.query",
      "search.open",
      "sources.list",
      "index.rebuild",
      "dev.seed"
    ])
  })

  it("lets a window ask for the health, search, open a hit and list the sources, and nothing else", () => {
    expect(WINDOW_METHODS).toEqual(["health", "search.query", "search.open", "sources.list"])
    expect(METHOD_NAMES.filter((name) => METHODS[name].window)).toEqual(["health", "search.query", "search.open", "sources.list"])
  })

  it("marks dev.seed as the one development method, which no window may call", () => {
    expect(METHOD_NAMES.filter((name) => METHODS[name].dev)).toEqual(["dev.seed"])
    expect(METHOD_NAMES.filter((name) => METHODS[name].dev && METHODS[name].window)).toEqual([])
  })

  describe.each(METHOD_NAMES)("%s", (method) => {
    const { params, result } = SAMPLES[method]

    it("accepts valid params and a valid result", () => {
      expect(METHODS[method].params.parse(params)).toStrictEqual(params)
      expect(METHODS[method].result.parse(result)).toStrictEqual(result)
    })

    it("rejects params with an unknown key", () => {
      expect(METHODS[method].params.safeParse({ ...params, extra: true }).success).toBe(false)
    })

    it("rejects a result with an unknown key", () => {
      expect(METHODS[method].result.safeParse({ ...result, extra: true }).success).toBe(false)
    })

    it.each(NOT_OBJECTS)("rejects %s as params", (_label, value) => {
      expect(METHODS[method].params.safeParse(value).success).toBe(false)
    })

    it.each(NOT_OBJECTS)("rejects %s as a result", (_label, value) => {
      expect(METHODS[method].result.safeParse(value).success).toBe(false)
    })
  })

  it.each([
    ["an empty client name", { client: "", protocolVersion: 1 }],
    ["a client name that is not a string", { client: 7, protocolVersion: 1 }],
    ["no client name", { protocolVersion: 1 }],
    ["a fractional protocol version", { client: "cli", protocolVersion: 1.5 }],
    ["a protocol version written as a string", { client: "cli", protocolVersion: "1" }],
    ["no protocol version", { client: "cli" }]
  ])("hello rejects %s", (_label, params) => {
    expect(METHODS.hello.params.safeParse(params).success).toBe(false)
  })

  it.each([
    ["a fractional protocol version", { ...SAMPLES.hello.result, protocolVersion: 1.5 }],
    ["a core version that is not a string", { ...SAMPLES.hello.result, coreVersion: 1 }],
    ["capabilities that are not a list", { ...SAMPLES.hello.result, capabilities: "events" }],
    ["a capability that is not a string", { ...SAMPLES.hello.result, capabilities: ["events", 7] }]
  ])("hello's result rejects %s", (_label, result) => {
    expect(METHODS.hello.result.safeParse(result).success).toBe(false)
  })

  it.each([
    ["a status other than ok or degraded", { ...SAMPLES.health.result, status: "starting" }],
    ["an uptime that is not a number", { ...SAMPLES.health.result, uptimeMs: "1234" }],
    ["a fractional schema version", { ...SAMPLES.health.result, schemaVersion: 3.5 }],
    ["a vector search flag that is not a boolean", { ...SAMPLES.health.result, vectorSearch: "yes" }],
    ["no event loop delay", { ...SAMPLES.health.result, eventLoopDelayMs: undefined }],
    ["an event loop delay without its 99th percentile", { ...SAMPLES.health.result, eventLoopDelayMs: { p50: 0.4 } }],
    ["an unknown key inside the event loop delay", { ...SAMPLES.health.result, eventLoopDelayMs: { p50: 0.4, p99: 7.9, p999: 30 } }],
    ["a delay that is not a finite number", { ...SAMPLES.health.result, eventLoopDelayMs: { p50: Number.NaN, p99: 7.9 } }],
    ["no job counts", { ...SAMPLES.health.result, jobs: undefined }],
    ["job counts without the failed ones", { ...SAMPLES.health.result, jobs: { pending: 12, running: 1 } }],
    ["an unknown key among the job counts", { ...SAMPLES.health.result, jobs: { pending: 12, running: 1, failed: 0, done: 40 } }],
    ["a negative job count", { ...SAMPLES.health.result, jobs: { pending: -1, running: 1, failed: 0 } }],
    ["a fractional job count", { ...SAMPLES.health.result, jobs: { pending: 12, running: 0.5, failed: 0 } }]
  ])("health's result rejects %s", (_label, result) => {
    expect(METHODS.health.result.safeParse(result).success).toBe(false)
  })

  describe.each(["events.subscribe", "events.unsubscribe"] as const)("%s", (method) => {
    it("accepts an empty list of topics", () => {
      expect(METHODS[method].params.parse({ topics: [] })).toStrictEqual({ topics: [] })
    })

    it.each([
      ["a topic that is not an event", { topics: ["core.status", "core.unheard"] }],
      ["topics that are not a list", { topics: "core.status" }],
      ["no topics", {}]
    ])("rejects %s", (_label, value) => {
      expect(METHODS[method].params.safeParse(value).success).toBe(false)
      expect(METHODS[method].result.safeParse(value).success).toBe(false)
    })
  })

  describe("search.query", () => {
    const { params, result } = METHODS["search.query"]

    it("takes a query alone, and then asks for ten hits from every source and any time", () => {
      expect(params.parse({ query: "rollout" })).toStrictEqual({ query: "rollout", limit: 10 })
    })

    it("takes a query of 1 to 500 characters and a limit of 1 to 50", () => {
      expect(params.parse({ query: "r", limit: 1 })).toStrictEqual({ query: "r", limit: 1 })
      expect(params.parse({ query: "r".repeat(500), limit: 50 })).toStrictEqual({ query: "r".repeat(500), limit: 50 })
    })

    it("takes an empty list of sources, which is no source at all", () => {
      expect(params.parse({ query: "rollout", sources: [] })).toStrictEqual({ query: "rollout", limit: 10, sources: [] })
    })

    it.each([
      ["no query", {}],
      ["an empty query", { query: "" }],
      ["a query of 501 characters", { query: "r".repeat(501) }],
      ["a query that is not a string", { query: ["rollout"] }],
      ["a limit of 0", { query: "rollout", limit: 0 }],
      ["a limit of 51", { query: "rollout", limit: 51 }],
      ["a fractional limit", { query: "rollout", limit: 2.5 }],
      ["a limit written as a string", { query: "rollout", limit: "5" }],
      ["sources that are not a list", { query: "rollout", sources: "slack" }],
      ["a source with no name", { query: "rollout", sources: ["slack", ""] }],
      ["a time without its milliseconds", { query: "rollout", since: "2026-03-02T09:00:00Z" }],
      ["a time in another zone", { query: "rollout", until: "2026-03-02T09:00:00.000+01:00" }],
      ["a date alone", { query: "rollout", since: "2026-03-02" }],
      ["a time that is a number", { query: "rollout", until: 1_772_442_000_000 }]
    ])("rejects %s", (_label, value) => {
      expect(params.safeParse(value).success).toBe(false)
    })

    it("accepts a result with no hits", () => {
      expect(result.parse({ hits: [], vectorSearch: "off" })).toStrictEqual({ hits: [], vectorSearch: "off" })
    })

    it.each([
      ["a result that claims vector search ran", { hits: [], vectorSearch: "on" }],
      ["a result that does not say whether vector search ran", { hits: [] }],
      ["a hit with an unknown key", { hits: [{ ...HIT, text: "The rollout starts on Monday." }], vectorSearch: "off" }],
      ["a hit without its snippet", { hits: [{ ...HIT, snippet: undefined }], vectorSearch: "off" }],
      ["a hit without its link, which is null when there is none", { hits: [{ ...HIT, url: undefined }], vectorSearch: "off" }],
      ["a hit whose visibility is none of the three", { hits: [{ ...HIT, visibility: "secret" }], vectorSearch: "off" }],
      ["a hit whose time is not in the fixed form", { hits: [{ ...HIT, ts: "2026-03-02 09:00" }], vectorSearch: "off" }],
      ["a hit whose score is not a number", { hits: [{ ...HIT, score: "3.25" }], vectorSearch: "off" }],
      ["a hit found by a kind of search that does not exist yet", { hits: [{ ...HIT, legs: ["keyword", "vector"] }], vectorSearch: "off" }]
    ])("rejects %s", (_label, value) => {
      expect(result.safeParse(value).success).toBe(false)
    })
  })

  describe("search.open", () => {
    const { params, result } = METHODS["search.open"]

    it.each([
      ["no chunk id", {}],
      ["an empty chunk id", { chunkId: "" }],
      ["a chunk id that is not a string", { chunkId: 7 }]
    ])("rejects %s", (_label, value) => {
      expect(params.safeParse(value).success).toBe(false)
    })

    it("accepts a chunk with a link and one with no spans", () => {
      const linked = { ...OPENED, url: "https://chat.example.test/launch/m1", spans: [] }

      expect(result.parse(linked)).toStrictEqual(linked)
    })

    it.each([
      ["a chunk without its text", { ...OPENED, text: undefined }],
      ["a chunk whose visibility is none of the three", { ...OPENED, visibility: "secret" }],
      ["a span with an unknown key", { ...OPENED, spans: [{ objectId: "m1", start: 0, end: 61, current: true, eventSeq: 4 }] }],
      ["a span that does not say whether it is current", { ...OPENED, spans: [{ objectId: "m1", start: 0, end: 61 }] }],
      ["a span that starts before the text does", { ...OPENED, spans: [{ objectId: "m1", start: -1, end: 61, current: true }] }],
      ["a span that ends between two characters", { ...OPENED, spans: [{ objectId: "m1", start: 0, end: 60.5, current: true }] }]
    ])("its result rejects %s", (_label, value) => {
      expect(result.safeParse(value).success).toBe(false)
    })
  })

  describe("sources.list", () => {
    const { result } = METHODS["sources.list"]

    it("accepts no accounts, and an account that is paused or in error with no stream read yet", () => {
      const idle = [
        { ...ACCOUNT, status: "paused", streams: [] },
        { ...ACCOUNT, status: "error", streams: [] }
      ]

      expect(result.parse({ accounts: [] })).toStrictEqual({ accounts: [] })
      expect(result.parse({ accounts: idle })).toStrictEqual({ accounts: idle })
    })

    it.each([
      ["a list in place of the object that holds the accounts", [ACCOUNT]],
      ["an account that is being removed", { accounts: [{ ...ACCOUNT, status: "disconnected" }] }],
      ["an account with an unknown key", { accounts: [{ ...ACCOUNT, config: { path: "/made-up" } }] }],
      ["an account without its count of failures", { accounts: [{ ...ACCOUNT, failures: undefined }] }],
      ["an account with a negative count", { accounts: [{ ...ACCOUNT, events: -1 }] }],
      [
        "a stream with an unknown key",
        { accounts: [{ ...ACCOUNT, streams: [{ stream: "main", lastOkAt: null, lastError: null, cursor: 7 }] }] }
      ],
      [
        "a stream whose last good run is not a time",
        { accounts: [{ ...ACCOUNT, streams: [{ stream: "main", lastOkAt: "now", lastError: null }] }] }
      ]
    ])("its result rejects %s", (_label, value) => {
      expect(result.safeParse(value).success).toBe(false)
    })
  })

  describe("index.rebuild", () => {
    const { result } = METHODS["index.rebuild"]
    const REBUILT = SAMPLES["index.rebuild"].result.accounts[0]

    it("accepts a result for a core that has no account", () => {
      expect(result.parse({ accounts: [] })).toStrictEqual({ accounts: [] })
    })

    it.each([
      ["a list in place of the object that holds the accounts", [REBUILT]],
      ["counts for the whole core in place of each account's", { units: 28, chunks: 33, failed: 0 }],
      ["an account without its id", { accounts: [{ ...REBUILT, accountId: undefined }] }],
      ["an account that does not say how many units failed", { accounts: [{ ...REBUILT, failed: undefined }] }],
      ["an account with an unknown key", { accounts: [{ ...REBUILT, label: "A made-up workspace" }] }],
      ["a negative count", { accounts: [{ ...REBUILT, chunks: -33 }] }],
      ["a fractional count", { accounts: [{ ...REBUILT, units: 27.5 }] }]
    ])("its result rejects %s", (_label, value) => {
      expect(result.safeParse(value).success).toBe(false)
    })
  })

  describe("dev.seed", () => {
    const { params, result } = METHODS["dev.seed"]

    it.each([
      ["no path", {}],
      ["an empty path", { path: "" }],
      ["a path that is not absolute", { path: "fixtures/workspaces/small" }],
      ["a path that is not a string", { path: ["/made-up/workspaces/small"] }]
    ])("rejects %s", (_label, value) => {
      expect(params.safeParse(value).success).toBe(false)
    })

    const loaded = { accountId: "fixture-small", streams: 5, events: 54, chunks: 33, rejected: 0, heldBack: 0 }

    it.each([
      ["a result without its account", { ...loaded, accountId: undefined }],
      ["a negative count", { ...loaded, events: -54 }],
      ["the names of the streams in place of their number", { ...loaded, streams: ["slack"] }],
      ["a result that does not say how many lines were left out", { ...loaded, rejected: undefined }],
      ["a result that does not say how many events were held back", { ...loaded, heldBack: undefined }],
      ["a flag in place of the number of lines left out", { ...loaded, rejected: true }]
    ])("its result rejects %s", (_label, value) => {
      expect(result.safeParse(value).success).toBe(false)
    })
  })

  it.each(METHOD_NAMES)("isMethodName knows %s", (name) => {
    expect(isMethodName(name)).toBe(true)
  })

  it.each(["", "nope", "Health", "core.status", "toString", "constructor", "__proto__", "hasOwnProperty"])(
    "isMethodName does not know %j",
    (name) => {
      expect(isMethodName(name)).toBe(false)
    }
  )

  it("gives every method its own parameter and result types", () => {
    expectTypeOf<MethodName>().toEqualTypeOf<
      | "hello"
      | "health"
      | "shutdown"
      | "events.subscribe"
      | "events.unsubscribe"
      | "search.query"
      | "search.open"
      | "sources.list"
      | "index.rebuild"
      | "dev.seed"
    >()
    expectTypeOf<MethodParams<"hello">>().toEqualTypeOf<{ client: string; protocolVersion: number }>()
    expectTypeOf<MethodResult<"hello">>().toEqualTypeOf<{ protocolVersion: number; coreVersion: string; capabilities: string[] }>()
    expectTypeOf<MethodParams<"health">>().toEqualTypeOf<Record<string, never>>()
    expectTypeOf<MethodResult<"health">>().toEqualTypeOf<{
      status: "ok" | "degraded"
      coreVersion: string
      uptimeMs: number
      schemaVersion: number
      vectorSearch: boolean
      eventLoopDelayMs: { p50: number; p99: number }
      jobs: { pending: number; running: number; failed: number }
    }>()
    expectTypeOf<MethodParams<"shutdown">>().toEqualTypeOf<Record<string, never>>()
    expectTypeOf<MethodResult<"shutdown">>().toEqualTypeOf<Record<string, never>>()
    expectTypeOf<MethodParams<"events.subscribe">>().toEqualTypeOf<{ topics: "core.status"[] }>()
    expectTypeOf<MethodResult<"events.unsubscribe">>().toEqualTypeOf<{ topics: "core.status"[] }>()
  })

  it("gives the search and source methods their own parameter and result types", () => {
    expectTypeOf<MethodParams<"search.query">>().toEqualTypeOf<{
      query: string
      limit?: number | undefined
      sources?: string[] | undefined
      since?: string | undefined
      until?: string | undefined
    }>()
    expectTypeOf<MethodResult<"search.query">>().toEqualTypeOf<{
      hits: {
        chunkId: string
        source: string
        unitKind: string
        title: string
        snippet: string
        url: string | null
        ts: string
        visibility: "public" | "private" | "dm"
        score: number
        legs: "keyword"[]
      }[]
      vectorSearch: "off"
    }>()
    expectTypeOf<MethodParams<"search.open">>().toEqualTypeOf<{ chunkId: string }>()
    expectTypeOf<MethodResult<"search.open">["spans"]>().toEqualTypeOf<
      { objectId: string; start: number; end: number; current: boolean }[]
    >()
    expectTypeOf<MethodParams<"sources.list">>().toEqualTypeOf<Record<string, never>>()
    expectTypeOf<MethodResult<"sources.list">["accounts"][number]["status"]>().toEqualTypeOf<"connected" | "paused" | "error">()
    expectTypeOf<MethodParams<"index.rebuild">>().toEqualTypeOf<Record<string, never>>()
    expectTypeOf<MethodResult<"index.rebuild">>().toEqualTypeOf<{
      accounts: { accountId: string; units: number; chunks: number; failed: number }[]
    }>()
    expectTypeOf<MethodParams<"dev.seed">>().toEqualTypeOf<{ path: string }>()
    expectTypeOf<MethodResult<"dev.seed">>().toEqualTypeOf<{
      accountId: string
      streams: number
      events: number
      chunks: number
      rejected: number
      heldBack: number
    }>()
  })
})
