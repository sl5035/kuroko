import { RpcError } from "@kuroko/protocol"
import { describe, expect, test } from "vitest"
import type { Batch, Connector } from "../../../src/connectors/contract"
import { SecretNotHeldError, UnavailableError } from "../../../src/connectors/errors"
import { type ConnectorEntry, type ConnectorRegistry, CONNECTORS } from "../../../src/connectors/registry"
import { send } from "../../../src/connectors/transport"
import { HostNotAllowedError, type RateProfile } from "../../../src/platform/http"
import { EXAMPLE_ENTRY, FakeClock } from "../../../src/testing/index"
import { RecordingRefusedError } from "../../../src/testing/recorder/normalize"
import { type AskedSource, openSession, type Session, type TapeSections } from "../../../src/testing/recorder/session"
import { RecordingStoppedError } from "../../../src/testing/recorder/tape"
import { EXAMPLE_TOKEN, exampleSourceServer, silentServer } from "../../platform/exampleSourceServer"

type Build = ConnectorEntry<"fixture">["build"]

const AT = "2026-10-10T10:00:00.000Z"
const DURING = "2026-10-10T09:04:00.000Z"
const PAUSED_UNTIL = "2026-10-10T11:00:00.000Z"
// A minute after the recording's moment, the longest pause a recording waits out, and a millisecond after that.
const A_MINUTE_ON = "2026-10-10T10:01:00.000Z"
const JUST_PAST_A_MINUTE = "2026-10-10T10:01:00.001Z"
const API = "https://api.example.test"
const ME = `${API}/v1/me`
const VIEWER = '{"query":"query Viewer { viewer { id } }"}'
// An address on this Mac for a test that asks nothing: no server listens there.
const UNASKED = "http://127.0.0.1:4010"
const FEED: TapeSections = { sync: "exchanges", check: "credential" }
const WHOLE: TapeSections = { ...FEED, listIds: "listing", fetch: "fetched" }
const CHAT_PAGES = [0, 1, 2, 3].map((page) => `/v1/streams/chat/pages/${page}`)
// What the stand-in sends with every answer that a recording keeps.
const KEPT = { "content-type": "application/json", date: "Sat, 10 Oct 2026 10:00:00 GMT" }
const NO_REFUSAL = "a recording holds no refusal"
const MAKES_NO_REQUEST = "the source fixture makes no request, so there is nothing to ask it"
const HOLDS_THE_ACCOUNTS = "a made-up text holds a text of the account that is to be replaced: choose another"
const NEVER_KEPT = "a header that carries a credential is never kept"
const NOT_THIS_MAC = "the address given in place of the source's own is not one on this Mac"
const HAS_A_PATH = "the address given in place of the source's own has a path: a stand-in is asked at its root"
// A read that nothing calls off.
const UNCALLED = new AbortController().signal

/** A registry whose source `fixture` is the example's, its connector built by `build` where a test brings one. */
function registryOf(build: Build = EXAMPLE_ENTRY.build): ConnectorRegistry {
  return { ...CONNECTORS, fixture: { ...EXAMPLE_ENTRY, build } }
}

/** What a session with the example source is opened with, to be asked at `endpoint`, with a test's own laid over it. */
function asking(endpoint: string | null, own: Partial<AskedSource> = {}): AskedSource {
  return {
    source: "fixture",
    registry: registryOf(),
    config: { containers: ["chat", "tracker"], since: null, options: {} },
    replacements: [],
    headers: [],
    reads: [],
    secrets: { token: EXAMPLE_TOKEN },
    endpoint,
    ...own
  }
}

/** A session with the example source, whose own clock stands at the recording's moment and which says nothing. */
function opened(endpoint: string | null, own: Partial<AskedSource> = {}): Session {
  return openSession(asking(endpoint, own), { clock: new FakeClock(Date.parse(AT)), say: () => {} })
}

/** Every batch of a stream, read from no cursor to a window that ends at the recording's moment, each put into `batches` as it comes. */
async function readAll(connector: Connector, stream: string, batches: Batch[] = []): Promise<Batch[]> {
  for await (const batch of connector.sync(stream, null, { end: AT }, UNCALLED)) batches.push(batch)
  return batches
}

/** What one step of a read came to: the batch it yielded, or none at the read's end. */
function yielded(result: IteratorResult<Batch>): Batch[] {
  return result.done === true ? [] : [result.value]
}

/** The example's connector with one member replaced: what a test's own registry builds. */
function withMember(member: (options: Parameters<Build>[0], connector: Connector) => Partial<Connector>): ConnectorRegistry {
  return registryOf((options) => {
    const connector = EXAMPLE_ENTRY.build(options)
    return { ...connector, ...member(options, connector) }
  })
}

/**
 * The example source with every batch of a read asking not to be read again before `until`. `asks` counts the batches a reader
 * asked its connector for, each as it is asked, before the request for it goes out.
 */
function pausing(until: string): { registry: ConnectorRegistry; asks(): number } {
  let asks = 0
  const registry = withMember((_options, connector) => ({
    async *sync(stream, cursor, window, signal) {
      asks += 1
      for await (const batch of connector.sync(stream, cursor, window, signal)) {
        yield { ...batch, resumeAt: until }
        asks += 1
      }
    }
  }))
  return { registry, asks: () => asks }
}

/** The example source with a check that is one request of the connector's own seam to `address`, and answers nothing of it. */
function checkingAt(address: (options: Parameters<Build>[0]) => Promise<string>): ConnectorRegistry {
  return withMember((options) => ({
    check: async (signal) => {
      await options.http.fetch(await address(options), { signal })
      return { problem: null, identity: null, missing: [], containers: [], expiresAt: null }
    }
  }))
}

describe("openSession", () => {
  test("builds the connector at the address it is given, and writes the source's own", async () => {
    const { address, asked } = await exampleSourceServer()
    const session = opened(address)
    const tape = session.tape()
    const platform = session.standingAt(AT)
    const connector = session.connector(tape, platform, FEED)

    const checked = await connector.check(UNCALLED)

    expect(session.hosts).toEqual([new URL(address).host])
    expect(connector.source).toBe("example")
    expect(connector.capabilities).toEqual({
      incremental: true,
      fidelity: "upsert",
      push: false,
      listed: ["message", "issue"],
      pollSeconds: 60
    })
    expect(await connector.streams()).toEqual(["chat", "tracker"])
    expect(checked.identity).toEqual({ ref: "example:user:u1", name: "Maya Okafor" })
    expect(asked).toEqual(["/v1/me"])
    expect(tape.asked).toBe(1)
    expect(tape.of("credential").map(({ request }) => request)).toEqual([{ method: "GET", url: ME }])
    // One record a request, the connector's own seam's: what the recorder's network logs of it is nobody's to read.
    expect(platform.logger.records).toEqual([
      { level: "info", scope: "http", event: "request", fields: { host: session.hosts[0], method: "GET", status: 200, durationMs: 0 } }
    ])
  })

  // No connector is built here: one built with no address in the source's place would ask the source itself.
  test("names the source's own hosts where no address stands in for them", () => {
    expect(opened(null).hosts).toEqual(["api.example.test"])
  })

  test("writes down neither the secret nor a header that is not kept", async () => {
    const { address } = await exampleSourceServer()
    const session = opened(address)
    const tape = session.tape()
    const connector = session.connector(tape, session.standingAt(AT), FEED)

    await connector.check(UNCALLED)
    await readAll(connector, "chat")

    const written = JSON.stringify([tape.of("credential"), tape.of("exchanges")])
    for (const unkept of [EXAMPLE_TOKEN, "authorization", "set-cookie", "x-request-id", "127.0.0.1"]) expect(written).not.toContain(unkept)
    expect(tape.of("credential").map(({ response }) => response.headers)).toEqual([KEPT])
    expect(tape.of("exchanges").map(({ response }) => response.headers)).toEqual([KEPT, KEPT, KEPT, KEPT])
  })

  test("keeps a header that was asked for, and hands the connector the account's texts as they are written down", async () => {
    const { address } = await exampleSourceServer()
    const session = opened(address, { headers: ["X-Request-Id"], replacements: [{ from: "Maya Okafor", to: "Robin Example" }] })
    const tape = session.tape()

    const checked = await session.connector(tape, session.standingAt(AT), FEED).check(UNCALLED)

    expect(checked.identity).toEqual({ ref: "example:user:u1", name: "Robin Example" })
    expect(tape.of("credential").map(({ response }) => response.headers)).toEqual([{ ...KEPT, "x-request-id": "1" }])
    expect(JSON.stringify(tape.of("credential"))).not.toContain("Maya Okafor")
  })

  test("keeps the headers the source's rate profile names, with none asked for", async () => {
    const { address } = await exampleSourceServer()
    // The stand-in's count of its requests, taken here for what a source says is left of a budget.
    const profile: RateProfile = {
      budgets: [{ resource: "core", remainingHeader: "X-Request-Id", resetHeader: null }],
      resourceHeader: null,
      resetUnit: "seconds",
      limitedUntilReset: false
    }
    const session = opened(address, { registry: { ...CONNECTORS, fixture: { ...EXAMPLE_ENTRY, rateProfile: profile } } })
    const tape = session.tape()

    await session.connector(tape, session.standingAt(AT), FEED).check(UNCALLED)

    expect(tape.of("credential").map(({ response }) => response.headers)).toEqual([{ ...KEPT, "x-request-id": "1" }])
  })

  // A connector of a real source drops a slash at the end of the address it is handed, so only the origin may be rewritten.
  test("writes the source's own address for a stand-in's that was given with a slash at its end", async () => {
    const { address, asked } = await exampleSourceServer()
    const trimming = registryOf((options) => EXAMPLE_ENTRY.build({ ...options, baseUrl: options.baseUrl?.replace(/\/+$/, "") }))
    const session = opened(`${address}/`, { registry: trimming })
    const tape = session.tape()

    await session.connector(tape, session.standingAt(AT), FEED).check(UNCALLED)

    expect(asked).toEqual(["/v1/me"])
    expect(tape.of("credential").map(({ request }) => request.url)).toEqual([ME])
  })

  test("puts each kind of read on its section", async () => {
    const { address, asked } = await exampleSourceServer()
    const session = opened(address)
    const tape = session.tape()
    const connector = session.connector(tape, session.standingAt(AT), WHOLE)

    await connector.check(UNCALLED)
    await readAll(connector, "chat")
    await connector.listIds?.("chat", null, UNCALLED)[Symbol.asyncIterator]().next()
    await connector.fetch?.("chat", [{ objectId: "m1", kind: "message" }], UNCALLED)

    expect(tape.of("credential").map(({ request }) => request.url)).toEqual([ME])
    expect(tape.of("exchanges").map(({ request }) => request.url)).toEqual(CHAT_PAGES.map((path) => `${API}${path}`))
    expect(tape.of("listing").map(({ request }) => request.url)).toEqual([`${API}/v1/streams/chat/ids/0`])
    expect(tape.of("fetched").map(({ request }) => request.url)).toEqual([`${API}/v1/items/m1`])
    expect(tape.of("aside")).toEqual([])
    expect(asked).toEqual(["/v1/me", ...CHAT_PAGES, "/v1/streams/chat/ids/0", "/v1/items/m1"])
  })

  // The suite builds a connector afresh for every read: on a tape, each is played what an earlier one was told.
  test("gives every connector a life of its own on each section, and asks the source only for what the tape lacks", async () => {
    const { address, asked } = await exampleSourceServer()
    const session = opened(address)
    const tape = session.tape()
    const first = session.connector(tape, session.standingAt(AT), FEED)
    const second = session.connector(tape, session.standingAt(AT), FEED)

    await first.check(UNCALLED)
    const played = await second.check(UNCALLED)
    expect(asked).toEqual(["/v1/me"])
    expect(played.containers.map(({ id }) => id)).toEqual(["chat", "tracker"])

    await second.check(UNCALLED)
    expect(asked).toEqual(["/v1/me", "/v1/me"])
    expect(tape.of("credential")).toHaveLength(2)
  })

  test("hides listIds and fetch where no section is named for them, and where the connector has neither", () => {
    const session = opened(UNASKED)
    const bare = opened(UNASKED, {
      registry: registryOf((options) => {
        const { fetch: _fetch, listIds: _listIds, ...neither } = EXAMPLE_ENTRY.build(options)
        return neither
      })
    })

    const hidden = session.connector(session.tape(), session.standingAt(AT), FEED)
    const whole = session.connector(session.tape(), session.standingAt(AT), WHOLE)
    const lacking = bare.connector(bare.tape(), bare.standingAt(AT), WHOLE)

    expect(whole.fetch).toBeTypeOf("function")
    expect(whole.listIds).toBeTypeOf("function")
    // A capability is told by its member alone, so a hidden one is no member at all.
    for (const connector of [hidden, lacking]) {
      expect(connector.fetch).toBeUndefined()
      expect(connector.listIds).toBeUndefined()
      expect(Object.keys(connector).sort()).toEqual(["capabilities", "check", "source", "streams", "sync"])
    }
  })

  test("the connector's clock tells the moment of the platform it was built on", async () => {
    const { address } = await exampleSourceServer()
    // The example's connector, with the moment its clock tells at the end of every address it asks.
    const naming = registryOf((options) => {
      const { http, clock } = options
      const named: typeof http.fetch = (input, init) =>
        http.fetch(`${new Request(input).url}?now=${new Date(clock.now()).toISOString()}`, init)
      return EXAMPLE_ENTRY.build({ ...options, http: { ...http, fetch: named } })
    })
    const session = opened(address, { registry: naming })
    const tape = session.tape()
    const platform = session.standingAt(DURING)
    const connector = session.connector(tape, platform, FEED)

    await connector.check(UNCALLED)
    platform.clock.advance(60_000)
    await session.connector(tape, platform, FEED).check(UNCALLED)

    expect(tape.of("credential").map(({ request }) => request.url)).toEqual([`${ME}?now=${DURING}`, `${ME}?now=2026-10-10T09:05:00.000Z`])
  })

  test("refuses a source that has no connector, one that makes no request, and a made-up text that holds the account's", async () => {
    const { address, asked } = await exampleSourceServer()
    const own = { replacements: [{ from: "kkdev", to: "kkdev-example" }] }
    const anothers = {
      replacements: [
        { from: "Maya Okafor", to: "Robin Example" },
        { from: "Robin", to: "Wren" }
      ]
    }

    expect(() => opened(address, { source: "nowhere" })).toThrow(new RecordingStoppedError("no connector exists for the source nowhere"))
    expect(() => opened(address, { source: "constructor" })).toThrow(
      new RecordingStoppedError("no connector exists for the source constructor")
    )
    expect(() => opened(null, { registry: CONNECTORS })).toThrow(new RecordingStoppedError(MAKES_NO_REQUEST))
    expect(() => opened(address, own)).toThrow(new RecordingStoppedError(HOLDS_THE_ACCOUNTS))
    expect(() => opened(address, anothers)).toThrow(new RecordingStoppedError(HOLDS_THE_ACCOUNTS))
    expect(asked).toEqual([])
  })

  // Written in the place of every text, an empty one would come between each two letters of what the source said.
  test("refuses an empty text to replace, which every made-up text holds", () => {
    expect(() => opened(UNASKED, { replacements: [{ from: "", to: "Robin Example" }] })).toThrow(
      new RecordingStoppedError(HOLDS_THE_ACCOUNTS)
    )
  })

  test.each(["set-cookie", "Set-Cookie2", "cookie", "Authorization", "proxy-authorization"])("never keeps the header %s", (name) => {
    expect(() => opened(UNASKED, { headers: ["x-request-id", name] })).toThrow(
      new RecordingStoppedError(`${NEVER_KEPT}: ${name.toLowerCase()}`)
    )
  })

  test("keeps a header whose name only speaks of a token", () => {
    expect(opened(UNASKED, { headers: ["github-authentication-token-expiration"] }).hosts).toEqual(["127.0.0.1:4010"])
  })

  // The setting's own rule: a credential goes to the source or to this Mac, whoever calls.
  test.each(["https://collector.example.test", "http://192.168.1.20:4010"])(
    "refuses the address %s, which is not on this Mac",
    (endpoint) => {
      expect(() => opened(endpoint)).toThrow(new RecordingStoppedError(NOT_THIS_MAC))
    }
  )

  test.each(["http://maya@127.0.0.1:4010", "ws://127.0.0.1:4010", "127.0.0.1:4010"])(
    "refuses the address %s in the same words, which the setting for such an address does not take either",
    (endpoint) => {
      expect(() => opened(endpoint)).toThrow(new RecordingStoppedError(NOT_THIS_MAC))
    }
  )

  test("takes an address on this Mac at its root, and refuses one with a path or a query", async () => {
    const { address, asked } = await exampleSourceServer()

    expect(opened("http://localhost:4010").hosts).toEqual(["localhost:4010"])
    expect(opened("http://[::1]:4010").hosts).toEqual(["[::1]:4010"])
    expect(opened(`${address}/`).hosts).toEqual([new URL(address).host])
    for (const beyond of ["/graphql", "?a=1", "#top", "//", "/?", "/#"]) {
      expect(() => opened(`${address}${beyond}`), beyond).toThrow(new RecordingStoppedError(HAS_A_PATH))
    }
    expect(asked).toEqual([])
  })

  test("refuses a request that is at fault more than once for the first fault, in a fixed order", () => {
    const elsewhere = "https://collector.example.test/graphql"
    const faults = { replacements: [{ from: "kkdev", to: "kkdev-example" }], headers: ["Set-Cookie"] }

    expect(() => opened(elsewhere, { ...faults, source: "nowhere" })).toThrow(
      new RecordingStoppedError("no connector exists for the source nowhere")
    )
    expect(() => opened(elsewhere, { ...faults, registry: CONNECTORS })).toThrow(new RecordingStoppedError(MAKES_NO_REQUEST))
    expect(() => opened(elsewhere, faults)).toThrow(new RecordingStoppedError(HOLDS_THE_ACCOUNTS))
    expect(() => opened(elsewhere, { headers: faults.headers })).toThrow(new RecordingStoppedError(`${NEVER_KEPT}: set-cookie`))
    expect(() => opened(elsewhere)).toThrow(new RecordingStoppedError(NOT_THIS_MAC))
  })

  test("says a configuration the connector refuses in the registry's own words, when a connector is built", () => {
    const session = opened(UNASKED, { config: { containers: ["chat"], since: null, options: { pageSize: 3 } } })

    expect(() => session.connector(session.tape(), session.standingAt(AT), FEED)).toThrow(
      new RpcError("invalid_params", "the fixture connector's config is invalid: options: unrecognized_keys")
    )
  })

  // A connector may be an object whose methods read its other members: each is called on the very connector that was built.
  test("asks by id and lists on the connector that was built for it, and not on what the reader is handed", async () => {
    const built = new Set<unknown>()
    const session = opened(UNASKED, {
      registry: registryOf((options) => {
        const connector: Connector = {
          ...EXAMPLE_ENTRY.build(options),
          fetch() {
            return Promise.resolve({ events: [], gone: [], failures: [], at: built.has(this) ? AT : DURING })
          },
          async *listIds() {
            yield { ids: [], cursor: built.has(this) }
          }
        }
        built.add(connector)
        return connector
      })
    })
    const connector = session.connector(session.tape(), session.standingAt(AT), WHOLE)

    const answered = await connector.fetch?.("chat", [], UNCALLED)
    const listed = await connector.listIds?.("chat", null, UNCALLED)[Symbol.asyncIterator]().next()

    expect(built.has(connector)).toBe(false)
    expect(answered?.at).toBe(AT)
    expect(listed?.value).toEqual({ ids: [], cursor: true })
  })

  test("sends a read that is posted to a path named for one, and to no other", async () => {
    const { address, asked } = await exampleSourceServer()
    const posting = withMember(({ http, baseUrl }) => ({
      check: async (signal) => {
        await http.fetch(`${baseUrl ?? ""}/graphql`, { method: "POST", body: VIEWER, signal })
        throw new Error("the stand-in took a request that brought no credential")
      }
    }))
    const named = opened(address, { registry: posting, reads: ["/graphql"] })
    const unnamed = opened(address, { registry: posting })

    await expect(unnamed.connector(unnamed.tape(), unnamed.standingAt(AT), FEED).check(UNCALLED)).rejects.toThrow(
      new RecordingStoppedError("a POST to api.example.test/graphql was not sent: a recorder only reads")
    )
    expect(asked).toEqual([])
    await expect(named.connector(named.tape(), named.standingAt(AT), FEED).check(UNCALLED)).rejects.toThrow(
      new RecordingStoppedError(`api.example.test answered POST /graphql with 401: ${NO_REFUSAL}`)
    )
    expect(asked).toEqual(["/graphql"])
  })

  test("ends a read as the connector ends it when the secret is not held", async () => {
    const { address, asked } = await exampleSourceServer()
    const session = opened(address, { secrets: {} })
    const connector = session.connector(session.tape(), session.standingAt(AT), FEED)

    await expect(connector.check(UNCALLED)).rejects.toThrow(new SecretNotHeldError("token"))
    await expect(readAll(connector, "chat")).rejects.toThrow(new SecretNotHeldError("token"))
    expect(asked).toEqual([])
  })

  test("stops a request that holds the secret outside its headers, with nothing sent", async () => {
    const { address, asked } = await exampleSourceServer()
    const leaking = checkingAt(async ({ baseUrl, secret }) => `${baseUrl ?? ""}/v1/me?auth=${await secret("token")}`)
    const session = opened(address, { registry: leaking })
    const tape = session.tape()
    const refusal = new RecordingRefusedError("a request holds the credential outside its headers")

    await expect(session.connector(tape, session.standingAt(AT), FEED).check(UNCALLED)).rejects.toThrow(refusal)

    expect(tape.stopped).toEqual(refusal)
    expect(asked).toEqual([])
  })

  // The list holds the stand-in's host alone, so an address a response gave whole, the source's own, is asked nowhere.
  test("refuses the source's own host where a stand-in is asked in its place, and says so in the platform's log", async () => {
    const { address, asked } = await exampleSourceServer()
    const session = opened(address, { registry: checkingAt(() => Promise.resolve(ME)) })
    const platform = session.standingAt(AT)

    await expect(session.connector(session.tape(), platform, FEED).check(UNCALLED)).rejects.toThrow(
      new HostNotAllowedError("request to api.example.test refused: the host is not on the allow-list")
    )

    expect(platform.logger.records).toEqual([{ level: "warn", scope: "http", event: "refused", fields: { host: "api.example.test" } }])
    expect(asked).toEqual([])
  })

  test("stops the recording at a refusal, in words that name the source's own host", async () => {
    const { address, asked } = await exampleSourceServer()
    const session = opened(address, { secrets: { token: "another-made-up-token" } })
    const tape = session.tape()
    const stop = new RecordingStoppedError(`api.example.test answered GET /v1/me with 401: ${NO_REFUSAL}`)

    await expect(session.connector(tape, session.standingAt(AT), FEED).check(UNCALLED)).rejects.toThrow(stop)

    expect(tape.stopped).toEqual(stop)
    expect(tape.of("credential")).toEqual([])
    expect(asked).toEqual(["/v1/me"])
  })

  test("holds a refusal on a tape that is to keep every status, as a probe's is", async () => {
    const { address, asked } = await exampleSourceServer()
    const session = opened(address, { secrets: { token: "another-made-up-token" } })
    const tape = session.tape(() => true)

    const checked = await session.connector(tape, session.standingAt(AT), FEED).check(UNCALLED)

    expect(checked.problem).toBe("auth_failed")
    expect(tape.stopped).toBeUndefined()
    expect(tape.of("credential").map(({ response }) => response.status)).toEqual([401])
    expect(asked).toEqual(["/v1/me"])
  })

  // Waited out, a longer pause would hold the recording up; not waited out, it would leave a read short.
  test.each([JUST_PAST_A_MINUTE, PAUSED_UNTIL, "soon"])(
    "stops the recording at a batch that asks for a pause until %s, which is no moment a minute after the recording's or sooner",
    async (until) => {
      const { address, asked } = await exampleSourceServer()
      const session = opened(address, { registry: pausing(until).registry })
      const tape = session.tape()
      const stop = new RecordingStoppedError(`the connector asks not to be read again before ${until}: record then`)
      const handed: Batch[] = []

      await expect(readAll(session.connector(tape, session.standingAt(AT), FEED), "chat", handed)).rejects.toThrow(stop)

      expect(handed).toEqual([])
      expect(tape.stopped).toEqual(stop)
      expect(asked).toEqual(["/v1/streams/chat/pages/0"])
    }
  )

  test("waits out a pause that ends 60,000 ms after the recording's moment on the recorder's own timers, then reads on", async () => {
    const { address, asked } = await exampleSourceServer()
    const { registry, asks } = pausing(A_MINUTE_ON)
    // The recorder's own timers tell another time than the moment the read is made at, which a pause is reckoned from.
    const timers = new FakeClock()
    const session = openSession(asking(address, { registry }), { clock: timers, say: () => {} })
    const tape = session.tape()
    const batches = session.connector(tape, session.standingAt(AT), FEED).sync("chat", null, { end: AT }, UNCALLED)[Symbol.asyncIterator]()

    const read = yielded(await batches.next())
    const second = batches.next()
    await timers.turn()
    timers.advance(59_999)
    await timers.turn()
    const waiting = [asks(), [...asked]]
    timers.advance(1)
    read.push(...yielded(await second))
    // Each batch asks for a pause until that same minute, which the moment the read is made at never reaches: each is a minute.
    for (;;) {
      const next = batches.next()
      await timers.turn()
      timers.advance(60_000)
      const result = await next
      if (result.done === true) break
      read.push(result.value)
    }

    // A millisecond short of the minute, the connector has not been asked for its next batch, nor the source for its next page.
    expect(waiting).toEqual([1, CHAT_PAGES.slice(0, 1)])
    expect(read.map(({ resumeAt }) => resumeAt)).toEqual([A_MINUTE_ON, A_MINUTE_ON, A_MINUTE_ON, A_MINUTE_ON])
    expect(read.flatMap(({ events }) => events)).toHaveLength(7)
    expect([asks(), asked, tape.stopped]).toEqual([5, CHAT_PAGES, undefined])
    expect(tape.of("exchanges").map(({ request }) => request.url)).toEqual(CHAT_PAGES.map((path) => `${API}${path}`))
  })

  test("hands a pause on where it is to be kept", async () => {
    const { address, asked } = await exampleSourceServer()
    const session = opened(address, { registry: pausing(PAUSED_UNTIL).registry })
    const tape = session.tape()

    const batches = await readAll(session.connector(tape, session.standingAt(AT), FEED, "kept"), "chat")

    expect(batches.map(({ resumeAt }) => resumeAt)).toEqual([PAUSED_UNTIL, PAUSED_UNTIL, PAUSED_UNTIL, PAUSED_UNTIL])
    expect(batches.flatMap(({ events }) => events)).toHaveLength(7)
    expect(tape.stopped).toBeUndefined()
    expect(asked).toEqual(CHAT_PAGES)
  })

  test("gives a request 30,000 ms of the timers' clock, however long the moment stands", async () => {
    const address = await silentServer()
    // A check that is one request through the transport, on the seam and the clock the connector was handed.
    const slow = withMember(({ http, clock, baseUrl }) => ({
      check: async (signal) => {
        await send({ http, clock }, { url: `${baseUrl ?? ""}/v1/slow` }, signal)
        throw new Error("the server that answers nothing answered")
      }
    }))
    const timers = new FakeClock()
    const session = openSession(asking(address, { registry: slow }), { clock: timers, say: () => {} })
    const platform = session.standingAt(AT)
    let ended: unknown = "waiting"
    const checking = session.connector(session.tape(), platform, FEED).check(UNCALLED)
    void checking.catch((err: unknown) => (ended = err))

    await timers.turn()
    platform.clock.advance(60_000)
    await timers.turn()
    expect(ended).toBe("waiting")
    timers.advance(29_999)
    await timers.turn()
    expect(ended).toBe("waiting")
    timers.advance(1)

    await expect(checking).rejects.toBeInstanceOf(UnavailableError)
  })
})
