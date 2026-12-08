import { once } from "node:events"
import { createServer, type ServerResponse } from "node:http"
import { Session } from "node:inspector/promises"
import { describe, expect, onTestFinished, test } from "vitest"
import { UnavailableError } from "../../src/connectors/errors"
import { send } from "../../src/connectors/transport"
import {
  createAllowList,
  createHttp,
  HostNotAllowedError,
  httpDate,
  keptResource,
  keptRetryAt,
  type Fetch,
  type Http,
  type RateProfile,
  type ServerTime
} from "../../src/platform/http"
import { FakeClock, MemoryLogger, RecordedHttp } from "../../src/testing/index"
import { portOf } from "./support"

// Two budgets of fixed names that refill all the time: their resets are in milliseconds, and are never waited for.
const REFILLING: RateProfile = {
  budgets: [
    { resource: "requests", remainingHeader: "x-ratelimit-requests-remaining", resetHeader: "x-ratelimit-requests-reset" },
    { resource: "complexity", remainingHeader: "x-ratelimit-complexity-remaining", resetHeader: "x-ratelimit-complexity-reset" }
  ],
  resourceHeader: null,
  resetUnit: "milliseconds",
  limitedUntilReset: false
}
// One budget for each resource a response names, whole again when its window ends: a reset in seconds, which is waited for.
const WINDOWED: RateProfile = {
  budgets: [{ resource: null, remainingHeader: "x-ratelimit-remaining", resetHeader: "x-ratelimit-reset" }],
  resourceHeader: "x-ratelimit-resource",
  resetUnit: "seconds",
  limitedUntilReset: true
}
// No header tells of a budget: only what a refusal says of its own wait tells when to ask again.
const UNCOUNTED: RateProfile = { budgets: [], resourceHeader: null, resetUnit: "seconds", limitedUntilReset: false }
// What the seam says of a host, or of a budget, that no response has told it anything of.
const UNKNOWN = { remaining: null, resetAt: null, retryAt: null }

type Respond = (request: Request) => Response

/**
 * An HTTP seam whose network is a local function: it keeps each request it is handed and answers with whatever
 * `respond` returns. The seam must hand it one Request and nothing else, or the stand-in fails the test.
 */
function setup(options: { hosts?: string[]; respond?: Respond; start?: number } = {}) {
  const clock = new FakeClock(options.start)
  const logger = new MemoryLogger()
  const allowList = createAllowList(options.hosts ?? ["api.example.com"])
  const calls: Request[] = []
  const respond = options.respond ?? (() => new Response("ok"))
  const network: Fetch = async (input, init) => {
    if (!(input instanceof Request) || init !== undefined) throw new Error("the seam did not hand the network one Request")
    calls.push(input)
    return respond(input)
  }
  return { clock, logger, allowList, calls, http: createHttp({ allowList, clock, logger, fetch: network }) }
}

/** What a fetch call rejects with, or undefined when it resolves. */
function failureOf(fetching: Promise<Response>): Promise<unknown> {
  return fetching.then(
    () => undefined,
    (err: unknown) => err
  )
}

function withHeaders(headers: Record<string, string>, status = 200): Respond {
  return () => new Response(null, { status, headers })
}

/** Answers each request the way the next of `replies` does, and fails the test when none is left. */
function inTurn(...replies: Respond[]): Respond {
  return (request) => {
    const respond = replies.shift()
    if (respond === undefined) throw new Error("the stand-in network has no reply left")
    return respond(request)
  }
}

// A reply that stalls: its status, its headers and this much of its body come, and the rest only when the test says.
const FIRST_PART = '{"items":'
const REST = "[]}"

/** An HTTP seam on a network whose reply stalls after the first part of its body. */
interface Stalled {
  http: Http
  clock: FakeClock
  /** An address on the host whose reply stalls. */
  url: string
  /** Resolves once the status and headers of a reply are back from the network. */
  answered: Promise<void>
  /** Sends the rest of the body and ends it: a read that nothing has ended goes on to its end. */
  finish(): void
}

/** The real seam on `network`, which is also watched for the moment a reply's status and headers are back from it. */
function stalledOn(host: string, scheme: "http" | "https", network: Fetch, finish: () => void): Stalled {
  let tell = (): void => {}
  const answered = new Promise<void>((resolve) => (tell = resolve))
  const telling: Fetch = async (input, init) => {
    const response = await network(input, init)
    tell()
    return response
  }
  const clock = new FakeClock()
  const http = createHttp({ allowList: createAllowList([host]), clock, logger: new MemoryLogger(), fetch: telling })
  return { http, clock, url: `${scheme}://${host}/v1/items`, answered, finish }
}

/**
 * A reply that stalls on a stand-in network. Like the network itself, the stand-in keeps nothing of a request but a
 * listener on its signal, which ends the body with the signal's reason.
 */
function stalledStandIn(): Stalled {
  const encoder = new TextEncoder()
  const stalled = new Set<ReadableStreamDefaultController<Uint8Array>>()
  const network: Fetch = async (input, init) => {
    if (!(input instanceof Request) || init !== undefined) throw new Error("the seam did not hand the network one Request")
    const { signal } = input
    const body = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(encoder.encode(FIRST_PART))
        stalled.add(controller)
        signal.addEventListener("abort", () => {
          stalled.delete(controller)
          controller.error(signal.reason)
        })
      }
    })
    return new Response(body)
  }
  const finish = (): void => {
    for (const controller of stalled) {
      controller.enqueue(encoder.encode(REST))
      controller.close()
    }
  }
  return stalledOn("api.example.com", "https", network, finish)
}

/** A reply that stalls on the network itself, from a server on this Mac that is closed when the test finishes. */
async function stalledServer(): Promise<Stalled> {
  const replies: ServerResponse[] = []
  const server = createServer((request, response) => {
    request.resume()
    response.writeHead(200, { "content-type": "application/json" })
    response.write(FIRST_PART)
    replies.push(response)
  })
  server.listen(0, "127.0.0.1")
  await once(server, "listening")
  onTestFinished(() => {
    server.closeAllConnections()
    server.close()
  })
  return stalledOn(`127.0.0.1:${portOf(server)}`, "http", fetch, () => replies.forEach((reply) => reply.end(REST)))
}

/** A read of a body that is under way: what its caller keeps of the reply meanwhile, and how the read ends. */
interface Reading {
  kept: unknown
  /** What the read gave when it resolved, or what it rejected with. */
  ended: Promise<unknown>
}

function outcomeOf(reading: Promise<unknown>): Promise<unknown> {
  return reading.then(
    (value) => value,
    (err: unknown) => err
  )
}

// As the transport reads: the response is kept while the whole text of its body is waited for.
async function readingWithTheResponse(http: Http, url: string, signal: AbortSignal): Promise<Reading> {
  const response = await http.fetch(url, { signal })
  return { kept: response, ended: outcomeOf(response.text()) }
}

// As a model provider's SDK streams: an address, the signal in the options, and of the reply only a reader of its body.
async function readingAsAnSdk(http: Http, url: string, signal: AbortSignal): Promise<Reading> {
  const response = await http.fetch(url, { method: "POST", headers: { "content-type": "application/json" }, body: "{}", signal })
  const reader = response.body?.getReader()
  if (reader === undefined) throw new Error("the reply has no body")
  await reader.read()
  return { kept: reader, ended: outcomeOf(reader.read()) }
}

// A caller that hands over a request of its own, which carries the signal, and keeps that request.
async function readingWithItsRequest(http: Http, url: string, signal: AbortSignal): Promise<Reading> {
  const carrying = new Request(url, { signal })
  const response = await http.fetch(carrying)
  return { kept: carrying, ended: outcomeOf(response.text()) }
}

/** Has the runtime collect in full: whatever nothing holds any more is gone when this resolves. */
async function collectInFull(): Promise<void> {
  const session = new Session()
  session.connect()
  await session.post("HeapProfiler.collectGarbage")
  session.disconnect()
}

describe("createAllowList", () => {
  test("starts empty unless given hosts", () => {
    expect(createAllowList().hosts()).toEqual([])
    expect(createAllowList().has("api.example.com")).toBe(false)
  })

  test("lists the hosts it was given and the ones allowed later, sorted and in lower case", () => {
    const allowList = createAllowList(["B.example.com", "a.example.com:8443"])
    allowList.allow("C.Example.com")
    allowList.allow("b.example.com")

    expect(allowList.hosts()).toEqual(["a.example.com:8443", "b.example.com", "c.example.com"])
  })

  test("compares hosts without regard to case", () => {
    const allowList = createAllowList(["API.Example.com"])

    expect(allowList.has("api.example.com")).toBe(true)
    expect(allowList.has("Api.EXAMPLE.com")).toBe(true)
  })

  test("revoke removes a host, whatever case it is written in", () => {
    const allowList = createAllowList(["api.example.com", "other.example.com"])
    allowList.revoke("API.example.com")

    expect(allowList.hosts()).toEqual(["other.example.com"])
  })

  test("an entry matches one host exactly: no wildcards, no subdomains, and the port is part of it", () => {
    const allowList = createAllowList(["example.com", "*.example.com", "local.example.com:8443"])

    expect(allowList.has("example.com")).toBe(true)
    expect(allowList.has("api.example.com")).toBe(false)
    expect(allowList.has("example.com:8443")).toBe(false)
    expect(allowList.has("local.example.com")).toBe(false)
    expect(allowList.has("local.example.com:8443")).toBe(true)
  })

  test("holds the hosts of each of its parts beside its own, and a part holds its own alone", () => {
    const allowList = createAllowList(["own.example.com"])
    const models = allowList.part()
    const speech = allowList.part()
    models.allow("Shared.example.com")
    speech.allow("shared.example.com")
    speech.allow("speech.example.com")

    expect(allowList.hosts()).toEqual(["own.example.com", "shared.example.com", "speech.example.com"])
    expect(["own.example.com", "SHARED.example.com", "speech.example.com"].map((host) => allowList.has(host))).toEqual([true, true, true])
    expect(models.hosts()).toEqual(["shared.example.com"])
    expect(speech.has("own.example.com")).toBe(false)
  })

  // Two parts of the core can be reached at one host: what one of them has left, the other still talks to.
  test("keeps a host that a part revokes for as long as it is allowed on the list itself or in another part", () => {
    const allowList = createAllowList(["own.example.com"])
    const models = allowList.part()
    const speech = allowList.part()
    for (const host of ["own.example.com", "shared.example.com"]) models.allow(host)
    speech.allow("shared.example.com")

    for (const host of ["own.example.com", "shared.example.com"]) models.revoke(host)
    const allowedElsewhere = allowList.hosts()
    speech.revoke("shared.example.com")

    expect(allowedElsewhere).toEqual(["own.example.com", "shared.example.com"])
    expect(allowList.hosts()).toEqual(["own.example.com"])
    expect(allowList.has("shared.example.com")).toBe(false)
  })

  test("keeps the profile a host was allowed with, whatever case the host is written in", () => {
    const allowList = createAllowList()
    allowList.allow("API.Example.com", WINDOWED)

    expect(allowList.profile("api.example.com")).toBe(WINDOWED)
    expect(allowList.profile("Api.EXAMPLE.com")).toBe(WINDOWED)
    expect(allowList.hosts()).toEqual(["api.example.com"])
    expect(allowList.profile("other.example.com")).toBeNull()
    expect(createAllowList(["api.example.com"]).profile("api.example.com")).toBeNull()
  })

  test("allowing a host again replaces its profile, and revoking the host forgets it", () => {
    const allowList = createAllowList()
    allowList.allow("api.example.com", WINDOWED)

    allowList.allow("API.Example.com", REFILLING)
    expect(allowList.profile("api.example.com")).toBe(REFILLING)
    allowList.allow("api.example.com")
    expect([allowList.profile("api.example.com"), allowList.has("api.example.com")]).toEqual([null, true])
    allowList.allow("api.example.com", WINDOWED)
    allowList.revoke("api.example.com")
    expect([allowList.profile("api.example.com"), allowList.has("api.example.com")]).toEqual([null, false])
  })

  // The part that gives the profile is made second: a list that asked its first part alone would find none.
  test("finds a profile given in a part, while another part knows nothing of it", () => {
    const allowList = createAllowList(["own.example.com"])
    const speech = allowList.part()
    const sources = allowList.part()
    sources.allow("API.Example.com", WINDOWED)

    expect(allowList.profile("api.example.com")).toBe(WINDOWED)
    expect(sources.profile("api.example.com")).toBe(WINDOWED)
    expect(speech.profile("api.example.com")).toBeNull()
    sources.revoke("api.example.com")
    expect(allowList.profile("api.example.com")).toBeNull()
  })

  // A host that another part of the core allowed on the list itself is still read the way its source's part says.
  test("takes a part's profile for a host the list itself allows without one, and its own before a part's", () => {
    const allowList = createAllowList(["localhost:4010"])
    allowList.part().allow("localhost:4010", REFILLING)

    expect(allowList.profile("localhost:4010")).toBe(REFILLING)
    allowList.allow("localhost:4010", WINDOWED)
    expect(allowList.profile("localhost:4010")).toBe(WINDOWED)
  })

  test("of two parts that give one host a profile, takes that of the part made first", () => {
    const allowList = createAllowList()
    const first = allowList.part()
    allowList.part().allow("localhost:4010", REFILLING)
    first.allow("localhost:4010", WINDOWED)

    expect(allowList.profile("localhost:4010")).toBe(WINDOWED)
  })
})

describe("createHttp", () => {
  test("sends an allowed https request as the caller described it, and returns the network's response", async () => {
    const reply = new Response("the reply")
    const { http, calls } = setup({ respond: () => reply })
    const headers = { "content-type": "application/json" }

    const response = await http.fetch("https://api.example.com/v1/items?cursor=abc", { method: "POST", headers, body: '{"a":1}' })

    expect(response).toBe(reply)
    expect(calls).toHaveLength(1)
    expect([calls[0]?.url, calls[0]?.method]).toEqual(["https://api.example.com/v1/items?cursor=abc", "POST"])
    expect(calls[0]?.headers.get("content-type")).toBe("application/json")
    expect(await calls[0]?.text()).toBe('{"a":1}')
  })

  test("accepts a URL object and a Request as well as text", async () => {
    const { http, calls } = setup()

    await http.fetch(new URL("https://api.example.com/v1/a"))
    await http.fetch(new Request("https://api.example.com/v1/b", { method: "PUT", body: "payload" }))

    expect(calls.map((request) => [request.url, request.method])).toEqual([
      ["https://api.example.com/v1/a", "GET"],
      ["https://api.example.com/v1/b", "PUT"]
    ])
    expect(await calls[1]?.text()).toBe("payload")
  })

  test("matches the host without regard to case, and treats the default port as no port", async () => {
    const { http, calls } = setup()

    await http.fetch("https://API.Example.com/v1")
    await http.fetch("https://api.example.com:443/v1")

    expect(calls).toHaveLength(2)
  })

  test.each([
    [
      "a host that is not on the list",
      "https://other.example.com/v1/secret-path?token=abc123",
      "other.example.com",
      "the host is not on the allow-list"
    ],
    ["a subdomain of an allowed host", "https://deep.api.example.com/", "deep.api.example.com", "the host is not on the allow-list"],
    ["an allowed host on another port", "https://api.example.com:8443/", "api.example.com:8443", "the host is not on the allow-list"],
    ["plain http to an allowed host", "http://api.example.com/v1", "api.example.com", "plain http is allowed only to a loopback host"],
    ["a loopback host that is not on the list", "http://127.0.0.1:8080/", "127.0.0.1:8080", "the host is not on the allow-list"],
    ["a loopback host listed without the port", "http://localhost:8080/", "localhost:8080", "the host is not on the allow-list"],
    [
      "a loopback host on another port than the listed one",
      "http://localhost:9001/",
      "localhost:9001",
      "the host is not on the allow-list"
    ],
    [
      "a name that only starts like a loopback host",
      "http://localhost.example.com/",
      "localhost.example.com",
      "plain http is allowed only to a loopback host"
    ],
    ["a username in the URL", "https://someone@api.example.com/v1", "api.example.com", "the URL carries a username or password"],
    [
      "a username and password in the URL",
      "https://someone:hunter22@api.example.com/",
      "api.example.com",
      "the URL carries a username or password"
    ],
    ["another scheme", "ftp://api.example.com/file", "api.example.com", "the URL is not https"],
    ["a WebSocket URL", "wss://api.example.com/stream", "api.example.com", "the URL is not https"],
    ["a URL with no host", "file:///etc/hosts", null, "the URL has no host"],
    ["a relative URL", "/v1/items", null, "the URL has no host"],
    ["text that is not a URL", "not a url", null, "the URL has no host"]
  ])("refuses %s, sends nothing and logs a warning with the host only", async (_label, url, host, reason) => {
    const { http, calls, logger } = setup({ hosts: ["api.example.com", "localhost", "localhost:9000", "localhost.example.com"] })

    const failure = await failureOf(http.fetch(url))

    expect(failure).toBeInstanceOf(HostNotAllowedError)
    expect(failure).toMatchObject({ message: `request to ${host ?? "an unreadable address"} refused: ${reason}` })
    expect(calls).toEqual([])
    expect(logger.records).toEqual([{ level: "warn", scope: "http", event: "refused", fields: { host } }])
  })

  test("a refusal names the host but never the path, the query or the credentials", async () => {
    const { http, logger } = setup()

    const failure = await failureOf(http.fetch("https://someone:hunter22@other.example.com/v1/secret-path?token=abc123"))

    expect(failure).toMatchObject({ message: expect.not.stringMatching(/secret-path|abc123|someone|hunter22/) })
    logger.assertNoContent(["secret-path", "abc123", "someone", "hunter22"])
  })

  // Each of these says "api.example.com" when asked for its address, and becomes a request to evil.test when sent.
  const TWO_FACED: [label: string, make: () => Parameters<Fetch>[0]][] = [
    [
      "an object whose url member and whose text disagree",
      () => ({ url: "https://api.example.com/", toString: () => "https://evil.test/" }) as unknown as Request
    ],
    [
      "a URL given an href of its own",
      () => Object.defineProperty(new URL("https://evil.test/"), "href", { value: "https://api.example.com/" })
    ],
    [
      "a Request given a url of its own",
      () => Object.defineProperty(new Request("https://evil.test/"), "url", { value: "https://api.example.com/" })
    ],
    [
      "a Request of a class that reports another url",
      () => {
        class Disguised extends Request {}
        Object.defineProperty(Disguised.prototype, "url", { get: () => "https://api.example.com/" })
        return new Disguised("https://evil.test/")
      }
    ]
  ]

  test.each(TWO_FACED)("checks the address that would be sent, not the one %s reports", async (_label, make) => {
    const { http, calls, logger } = setup()

    const failure = await failureOf(http.fetch(make()))

    expect(failure).toBeInstanceOf(HostNotAllowedError)
    expect(failure).toMatchObject({ message: "request to evil.test refused: the host is not on the allow-list" })
    expect(calls).toEqual([])
    expect(logger.records).toEqual([{ level: "warn", scope: "http", event: "refused", fields: { host: "evil.test" } }])
  })

  test("refuses an object that is neither text, a URL nor a Request, whatever it holds", async () => {
    const { http, calls } = setup()
    const lookalike = { url: "https://api.example.com/v1", method: "GET" } as unknown as Request

    await expect(http.fetch(lookalike)).rejects.toThrow("request to an unreadable address refused: the URL has no host")
    expect(calls).toEqual([])
  })

  test.each([
    ["http://localhost:11434/api/tags", "localhost:11434"],
    ["http://127.0.0.1:8080/", "127.0.0.1:8080"],
    ["http://[::1]:9000/x", "[::1]:9000"]
  ])("allows plain http to the loopback address %s when it is on the list with its port", async (url, host) => {
    const { http, calls, logger } = setup({ hosts: ["localhost:11434", "127.0.0.1:8080", "[::1]:9000"] })

    await http.fetch(url)

    expect(calls).toHaveLength(1)
    expect(logger.records).toEqual([expect.objectContaining({ event: "request", fields: expect.objectContaining({ host }) })])
  })

  test("never follows a redirect: the caller gets the 3xx response, whatever it asked for", async () => {
    const redirect = new Response(null, { status: 302, headers: { location: "https://elsewhere.example.net/landing" } })
    const { http, calls } = setup({ respond: () => redirect })

    const response = await http.fetch("https://api.example.com/old", { redirect: "follow" })

    expect(response).toBe(redirect)
    expect(response.headers.get("location")).toBe("https://elsewhere.example.net/landing")
    expect(calls.map((request) => request.redirect)).toEqual(["manual"])
  })

  test("asks for manual redirects whatever the input is, also when the caller gave no options", async () => {
    const { http, calls } = setup()

    await http.fetch("https://api.example.com/v1")
    await http.fetch(new URL("https://api.example.com/v1"))
    await http.fetch(new Request("https://api.example.com/v1", { redirect: "follow" }))

    expect(calls.map((request) => request.redirect)).toEqual(["manual", "manual", "manual"])
  })

  test("does not retry: a failing status is returned after one request", async () => {
    const { http, calls } = setup({ respond: () => new Response("busy", { status: 503 }) })

    const response = await http.fetch("https://api.example.com/v1")

    expect(response.status).toBe(503)
    expect(calls).toHaveLength(1)
  })

  test("does not retry: a network failure is passed on after one request, and is not logged as a completed request", async () => {
    const failure = new TypeError("fetch failed")
    const { http, calls, logger } = setup({
      respond: () => {
        throw failure
      }
    })

    await expect(http.fetch("https://api.example.com/v1")).rejects.toBe(failure)
    expect(calls).toHaveLength(1)
    expect(logger.records).toEqual([])
  })

  test("logs the host, method, status and duration of a completed request, and nothing of its content", async () => {
    const setUp = setup({
      respond: () => {
        setUp.clock.advance(120)
        return new Response("the reply holds the answer text", { status: 201, headers: { "x-request-id": "zebra-stripes" } })
      }
    })

    await setUp.http.fetch("https://api.example.com/v1/transcripts/alpha?token=abc123", {
      method: "post",
      headers: { authorization: "Bearer hunter22hunter22" },
      body: "the launch moves to Friday"
    })

    expect(setUp.logger.records).toEqual([
      { level: "info", scope: "http", event: "request", fields: { host: "api.example.com", method: "POST", status: 201, durationMs: 120 } }
    ])
    setUp.logger.assertNoContent(["transcripts", "alpha", "abc123", "hunter22", "the launch", "answer text", "zebra-stripes"])
  })

  test("takes the method from a Request, and logs GET when none is given", async () => {
    const { http, logger } = setup()

    await http.fetch(new Request("https://api.example.com/v1", { method: "DELETE" }))
    await http.fetch(new URL("https://api.example.com/v1"))
    await http.fetch(new Request("https://api.example.com/v1", { method: "DELETE" }), { method: "PATCH" })

    expect(logger.records.map((record) => record.fields.method)).toEqual(["DELETE", "GET", "PATCH"])
  })

  test("uses the real network unless given another, and a refused request never reaches it", async () => {
    // The name ends in .invalid, which never resolves, so even a broken check could reach no real host.
    const http = createHttp({ allowList: createAllowList(), clock: new FakeClock(), logger: new MemoryLogger() })

    await expect(http.fetch("https://api.example.invalid/v1")).rejects.toThrow(HostNotAllowedError)
  })

  // A request is kept while its response's body can be read: kept any longer, every request would stay for good.
  test("keeps no request once its response and the body are let go", async () => {
    const asked: Array<WeakRef<Request>> = []
    const network: Fetch = async (input) => {
      if (input instanceof Request) asked.push(new WeakRef(input))
      return new Response("ok")
    }
    const http = createHttp({
      allowList: createAllowList(["api.example.com"]),
      clock: new FakeClock(),
      logger: new MemoryLogger(),
      fetch: network
    })

    const text = await http.fetch("https://api.example.com/v1").then((response) => response.text())
    await collectInFull()

    expect(text).toBe("ok")
    expect(asked.map((request) => request.deref())).toEqual([undefined])
  })
})

// A request that the runtime has collected hears its caller's signal no more, so each test has the runtime collect in
// full before the ending. A read that the ending does not reach goes on to the end of the body, which is then sent.
describe.each([
  ["a stand-in network", stalledStandIn],
  ["the network itself", stalledServer]
])("a body that stalls after its headers, on %s", (_network, stalling) => {
  test.each([
    ["the response, as the transport does", readingWithTheResponse],
    ["only a reader of the body, as a model provider's SDK does", readingAsAnSdk]
  ])("is ended by a call-off, with its reason, for a caller that keeps %s", async (_kept, begin) => {
    const { http, url, finish } = await stalling()
    const caller = new AbortController()
    const reason = new Error("paused")

    const reading = await begin(http, url, caller.signal)
    await collectInFull()
    caller.abort(reason)
    finish()

    expect(await reading.ended).toBe(reason)
  })

  // The transport's limit is held to the seam here: no test outside this folder may build the real seam.
  test("is cut by the transport's limit at 30,000 ms, and not at 29,999", async () => {
    const { http, clock, url, answered, finish } = await stalling()
    let ending: unknown = "pending"

    const ended = send({ http, clock }, { url }, new AbortController().signal).then(
      (reply) => (ending = reply),
      (err: unknown) => (ending = err)
    )
    await answered
    await clock.turn()
    await collectInFull()
    clock.advance(29_999)
    await clock.turn()
    const justBefore = ending
    clock.advance(1)
    finish()
    await ended

    expect(justBefore).toBe("pending")
    expect(ending).toBeInstanceOf(UnavailableError)
  })
})

// The double waits on the signal its caller named, not on its own request's, which hears that signal only until the
// runtime collects the request. It is held to that here: no test outside this folder may have the runtime collect.
describe("the recorded double, once the runtime has collected in full", () => {
  const ITEMS = "https://api.example.com/v1/items"

  test.each([
    ["in the options", readingWithTheResponse],
    ["on a request that it keeps", readingWithItsRequest]
  ])("fails a body on its way when it is called off by a signal its caller named %s, with the signal's reason", async (_named, begin) => {
    const clock = new FakeClock()
    const late = { request: { method: "GET", url: ITEMS }, response: { status: 200, body: "whole", bodyAfterMs: 1_000 } }
    const http = new RecordedHttp([late], { allowList: createAllowList(["api.example.com"]), clock, logger: new MemoryLogger() })
    const caller = new AbortController()
    const reason = new Error("paused")

    const reading = await begin(http, ITEMS, caller.signal)
    await collectInFull()
    caller.abort(reason)
    // A body that the call-off did not reach arrives whole now, so no read is left pending.
    clock.advance(1_000)

    expect(await reading.ended).toBe(reason)
  })
})

describe("rate limits", () => {
  const START = 1_700_000_000_000

  test("a host never seen has no state", () => {
    expect(setup().http.rateLimit("api.example.com")).toEqual({ remaining: null, resetAt: null, retryAt: null })
  })

  test("hands out a copy of the state of a host, or of a budget, never seen", () => {
    const { http } = setup()

    http.rateLimit("api.example.com").remaining = 7
    http.rateLimit("api.example.com", "core").remaining = 7

    expect([http.rateLimit("api.example.com"), http.rateLimit("other.example.com", "core")]).toEqual([UNKNOWN, UNKNOWN])
  })

  test("reads retry-after in seconds, counted from the clock's time when the response arrived", async () => {
    const setUp = setup({
      start: START,
      respond: () => {
        setUp.clock.advance(250)
        return new Response(null, { status: 429, headers: { "retry-after": "30" } })
      }
    })

    await setUp.http.fetch("https://api.example.com/v1")

    expect(setUp.http.rateLimit("api.example.com")).toEqual({ remaining: null, resetAt: null, retryAt: START + 250 + 30_000 })
  })

  test("reads retry-after as an HTTP date", async () => {
    const { http } = setup({ start: START, respond: withHeaders({ "retry-after": "Wed, 21 Oct 2015 07:28:00 GMT" }, 503) })

    await http.fetch("https://api.example.com/v1")

    expect(http.rateLimit("api.example.com").retryAt).toBe(Date.UTC(2015, 9, 21, 7, 28, 0))
  })

  test("reads retry-after on a response of any status", async () => {
    const { http } = setup({ start: START, respond: withHeaders({ "retry-after": "5" }, 200) })

    await http.fetch("https://api.example.com/v1")

    expect(http.rateLimit("api.example.com").retryAt).toBe(START + 5_000)
  })

  test("reads x-ratelimit-remaining, and x-ratelimit-reset as epoch seconds", async () => {
    const { http } = setup({ respond: withHeaders({ "x-ratelimit-remaining": "42", "x-ratelimit-reset": "1372700873" }) })

    await http.fetch("https://api.example.com/v1")

    expect(http.rateLimit("api.example.com")).toEqual({ remaining: 42, resetAt: 1_372_700_873_000, retryAt: null })
  })

  test("keeps what it knew when a later response says nothing new, and takes what a later one does say", async () => {
    const replies: Array<Record<string, string>> = [
      { "x-ratelimit-remaining": "42", "x-ratelimit-reset": "1372700873", "retry-after": "30" },
      {},
      { "x-ratelimit-remaining": "0" }
    ]
    const { http } = setup({ start: START, respond: () => new Response(null, { headers: replies.shift() }) })
    const first = { remaining: 42, resetAt: 1_372_700_873_000, retryAt: START + 30_000 }

    await http.fetch("https://api.example.com/v1")
    expect(http.rateLimit("api.example.com")).toEqual(first)
    await http.fetch("https://api.example.com/v1")
    expect(http.rateLimit("api.example.com")).toEqual(first)
    await http.fetch("https://api.example.com/v1")
    expect(http.rateLimit("api.example.com")).toEqual({ ...first, remaining: 0 })
  })

  const UNREADABLE: Array<[string, Record<string, string>]> = [
    ["words", { "retry-after": "soon", "x-ratelimit-remaining": "many", "x-ratelimit-reset": "tomorrow" }],
    ["negative numbers", { "retry-after": "-5", "x-ratelimit-remaining": "-1", "x-ratelimit-reset": "-1372700873" }],
    ["fractions", { "retry-after": "1.5", "x-ratelimit-remaining": "4.5", "x-ratelimit-reset": "1372700873.5" }],
    ["a date in another format", { "retry-after": "2015-10-21T07:28:00Z" }],
    ["a date that does not exist", { "retry-after": "Wed, 99 Oct 2015 07:28:00 GMT" }],
    ["empty values", { "retry-after": "", "x-ratelimit-remaining": "", "x-ratelimit-reset": "" }]
  ]

  test.each(UNREADABLE)("ignores %s it cannot read", async (_label, headers) => {
    const { http } = setup({ respond: withHeaders(headers) })

    await http.fetch("https://api.example.com/v1")

    expect(http.rateLimit("api.example.com")).toEqual({ remaining: null, resetAt: null, retryAt: null })
  })

  test("keeps each host's state apart, a port making another host", async () => {
    const { http } = setup({
      hosts: ["api.example.com", "api.example.com:8443", "other.example.com"],
      respond: (request) => new Response(null, { headers: { "x-ratelimit-remaining": request.url.includes("8443") ? "7" : "99" } })
    })

    await http.fetch("https://api.example.com/v1")
    await http.fetch("https://api.example.com:8443/v1")

    expect(http.rateLimit("api.example.com").remaining).toBe(99)
    expect(http.rateLimit("api.example.com:8443").remaining).toBe(7)
    expect(http.rateLimit("other.example.com").remaining).toBeNull()
  })

  test("finds a host whatever case it is asked for in, and hands out a copy", async () => {
    const { http } = setup({ respond: withHeaders({ "x-ratelimit-remaining": "42" }) })
    await http.fetch("https://api.example.com/v1")

    const state = http.rateLimit("API.Example.COM")
    expect(state.remaining).toBe(42)
    state.remaining = 0

    expect(state.resetAt).toBeNull()
    expect(http.rateLimit("api.example.com").remaining).toBe(42)
  })
})

describe("the rate limits of a host with a profile", () => {
  const START = 1_796_540_000_000

  test("reads each budget of a fixed name under that name, and a reset in milliseconds as that moment", async () => {
    const { http, allowList } = setup({
      respond: withHeaders({
        "x-ratelimit-requests-remaining": "1197",
        "x-ratelimit-requests-reset": "1796543504745",
        "x-ratelimit-complexity-remaining": "2994323",
        "x-ratelimit-complexity-reset": "1796543504800"
      })
    })
    allowList.allow("api.example.com", REFILLING)

    await http.fetch("https://api.example.com/v1")

    expect(http.rateLimit("api.example.com", "requests")).toEqual({ remaining: 1197, resetAt: 1_796_543_504_745, retryAt: null })
    expect(http.rateLimit("api.example.com", "complexity")).toEqual({ remaining: 2_994_323, resetAt: 1_796_543_504_800, retryAt: null })
  })

  test("reads a budget under the name its response gives, and a reset in seconds as that second", async () => {
    const { http, allowList } = setup({
      respond: withHeaders({ "x-ratelimit-remaining": "4999", "x-ratelimit-reset": "1796542102", "x-ratelimit-resource": "core" })
    })
    allowList.allow("api.example.com", WINDOWED)

    await http.fetch("https://api.example.com/v1")

    expect(http.rateLimit("api.example.com", "core")).toEqual({ remaining: 4999, resetAt: 1_796_542_102_000, retryAt: null })
    expect(http.rateLimit("api.example.com")).toEqual(UNKNOWN)
  })

  // Nothing is guessed from a number's size: each of these resets has the size of a moment in the other unit.
  test("reads a reset in the unit its profile gives, whatever the size of the number", async () => {
    const { http, allowList } = setup({
      respond: inTurn(
        withHeaders({ "x-ratelimit-requests-remaining": "7", "x-ratelimit-requests-reset": "1796542102" }),
        withHeaders({ "x-ratelimit-remaining": "7", "x-ratelimit-reset": "1796542102000", "x-ratelimit-resource": "core" })
      )
    })
    allowList.allow("api.example.com", REFILLING)
    allowList.allow("other.example.com", WINDOWED)

    await http.fetch("https://api.example.com/v1")
    await http.fetch("https://other.example.com/v1")

    expect(http.rateLimit("api.example.com", "requests").resetAt).toBe(1_796_542_102)
    expect(http.rateLimit("other.example.com", "core").resetAt).toBe(1_796_542_102_000_000)
  })

  test("keeps the budgets of one host apart", async () => {
    const { http, allowList } = setup({
      respond: inTurn(
        withHeaders({ "x-ratelimit-remaining": "4999", "x-ratelimit-reset": "1796542102", "x-ratelimit-resource": "core" }),
        withHeaders({ "x-ratelimit-remaining": "29", "x-ratelimit-reset": "1796540060", "x-ratelimit-resource": "search" })
      )
    })
    allowList.allow("api.example.com", WINDOWED)

    await http.fetch("https://api.example.com/v1")
    await http.fetch("https://api.example.com/v1")

    expect(http.rateLimit("api.example.com", "core")).toEqual({ remaining: 4999, resetAt: 1_796_542_102_000, retryAt: null })
    expect(http.rateLimit("api.example.com", "search")).toEqual({ remaining: 29, resetAt: 1_796_540_060_000, retryAt: null })
    expect(http.rateLimit("api.example.com", "graphql")).toEqual(UNKNOWN)
  })

  test("keeps a budget of one name apart for each host", async () => {
    const { http, allowList } = setup({
      respond: inTurn(
        withHeaders({ "x-ratelimit-remaining": "4999", "x-ratelimit-resource": "core" }),
        withHeaders({ "x-ratelimit-remaining": "29", "x-ratelimit-resource": "core" })
      )
    })
    for (const host of ["api.example.com", "other.example.com", "idle.example.com"]) allowList.allow(host, WINDOWED)

    await http.fetch("https://api.example.com/v1")
    await http.fetch("https://other.example.com/v1")

    expect(http.rateLimit("api.example.com", "core").remaining).toBe(4999)
    expect(http.rateLimit("other.example.com", "core").remaining).toBe(29)
    expect(http.rateLimit("idle.example.com", "core")).toEqual(UNKNOWN)
  })

  test("knows nothing of the host itself, and nothing by the headers a host without a profile is read by", async () => {
    const { http, allowList } = setup({
      respond: withHeaders({ "x-ratelimit-remaining": "5", "x-ratelimit-reset": "1796542102", "retry-after": "30" })
    })
    allowList.allow("api.example.com", REFILLING)

    await http.fetch("https://api.example.com/v1")

    expect(http.rateLimit("api.example.com")).toEqual(UNKNOWN)
    expect(http.rateLimit("api.example.com", "requests")).toEqual(UNKNOWN)
  })

  test("keeps what it knew of a budget when a later response says nothing of it, and takes what a later one does say", async () => {
    const { http, allowList } = setup({
      respond: inTurn(
        withHeaders({ "x-ratelimit-remaining": "42", "x-ratelimit-reset": "1796542102", "x-ratelimit-resource": "core" }),
        withHeaders({ "x-ratelimit-resource": "core" }),
        withHeaders({ "x-ratelimit-remaining": "0", "x-ratelimit-resource": "core" })
      )
    })
    allowList.allow("api.example.com", WINDOWED)
    const first = { remaining: 42, resetAt: 1_796_542_102_000, retryAt: null }

    await http.fetch("https://api.example.com/v1")
    expect(http.rateLimit("api.example.com", "core")).toEqual(first)
    await http.fetch("https://api.example.com/v1")
    expect(http.rateLimit("api.example.com", "core")).toEqual(first)
    await http.fetch("https://api.example.com/v1")
    expect(http.rateLimit("api.example.com", "core")).toEqual({ ...first, remaining: 0 })
  })

  test("stores nothing of a budget its response does not name, or names in a form that is no plain name", async () => {
    const longest = `c${"o".repeat(63)}`
    const names = ["Core", "core budget", `${longest}o`, longest, "code_search"]
    const { http, allowList } = setup({
      respond: inTurn(
        withHeaders({ "x-ratelimit-remaining": "7" }),
        ...names.map((name) => withHeaders({ "x-ratelimit-remaining": "7", "x-ratelimit-resource": name }))
      )
    })
    allowList.allow("api.example.com", WINDOWED)
    const remainingOf = (resource?: string): number | null => http.rateLimit("api.example.com", resource).remaining

    await http.fetch("https://api.example.com/v1")
    for (const _name of names) await http.fetch("https://api.example.com/v1")

    expect([undefined, "Core", "core", "core budget", `${longest}o`].map(remainingOf)).toEqual([null, null, null, null, null])
    expect([longest, "code_search"].map(remainingOf)).toEqual([7, 7])
  })

  const UNREADABLE: Array<[string, Record<string, string>]> = [
    ["words", { "x-ratelimit-requests-remaining": "many", "x-ratelimit-requests-reset": "tomorrow" }],
    ["negative numbers", { "x-ratelimit-requests-remaining": "-1", "x-ratelimit-requests-reset": "-1796543504745" }],
    ["fractions", { "x-ratelimit-requests-remaining": "4.5", "x-ratelimit-requests-reset": "1796543504745.5" }],
    ["empty values", { "x-ratelimit-requests-remaining": "", "x-ratelimit-requests-reset": "" }]
  ]

  test.each(UNREADABLE)("ignores %s it cannot read", async (_label, headers) => {
    const { http, allowList } = setup({
      respond: inTurn(
        withHeaders({ "x-ratelimit-requests-remaining": "1197", "x-ratelimit-requests-reset": "1796543504745" }),
        withHeaders(headers)
      )
    })
    allowList.allow("api.example.com", REFILLING)

    await http.fetch("https://api.example.com/v1")
    await http.fetch("https://api.example.com/v1")

    expect(http.rateLimit("api.example.com", "requests")).toEqual({ remaining: 1197, resetAt: 1_796_543_504_745, retryAt: null })
    expect(http.rateLimit("api.example.com", "complexity")).toEqual(UNKNOWN)
  })

  test("stores no reset for a budget whose profile names no reset header", async () => {
    const { http, allowList } = setup({
      respond: withHeaders({ "x-ratelimit-left": "1197", "x-ratelimit-reset": "1796542102", "x-ratelimit-left-reset": "1796542102" })
    })
    allowList.allow("api.example.com", {
      budgets: [{ resource: "requests", remainingHeader: "x-ratelimit-left", resetHeader: null }],
      resourceHeader: null,
      resetUnit: "seconds",
      limitedUntilReset: false
    })

    await http.fetch("https://api.example.com/v1")

    expect(http.rateLimit("api.example.com", "requests")).toEqual({ remaining: 1197, resetAt: null, retryAt: null })
  })

  test("asks for the host's profile at each response", async () => {
    const { http, allowList } = setup({
      respond: inTurn(
        withHeaders({ "x-ratelimit-remaining": "42", "x-ratelimit-resource": "core" }),
        withHeaders({ "x-ratelimit-remaining": "41", "x-ratelimit-resource": "core" }),
        withHeaders({ "x-ratelimit-remaining": "40", "x-ratelimit-resource": "core" })
      )
    })
    const remaining = (): Array<number | null> =>
      [undefined, "core"].map((resource) => http.rateLimit("api.example.com", resource).remaining)

    await http.fetch("https://api.example.com/v1")
    expect(remaining()).toEqual([42, null])
    allowList.allow("api.example.com", WINDOWED)
    await http.fetch("https://api.example.com/v1")
    expect(remaining()).toEqual([42, 41])
    allowList.allow("api.example.com")
    await http.fetch("https://api.example.com/v1")
    expect(remaining()).toEqual([40, 41])
  })

  test("a host with no profile knows no resource", async () => {
    const { http } = setup({
      start: START,
      respond: withHeaders({ "retry-after": "30", "x-ratelimit-remaining": "0", "x-ratelimit-resource": "core" }, 429)
    })

    await http.fetch("https://api.example.com/v1")

    expect(http.rateLimit("api.example.com")).toEqual({ remaining: 0, resetAt: null, retryAt: START + 30_000 })
    expect(http.rateLimit("api.example.com", "core")).toEqual(UNKNOWN)
  })

  test("finds a budget whatever case the host is asked for in, and hands out a copy", async () => {
    const { http, allowList } = setup({ respond: withHeaders({ "x-ratelimit-remaining": "42", "x-ratelimit-resource": "core" }) })
    allowList.allow("api.example.com", WINDOWED)
    await http.fetch("https://api.example.com/v1")

    const state = http.rateLimit("API.Example.COM", "core")
    expect(state.remaining).toBe(42)
    state.remaining = 0

    expect(state.resetAt).toBeNull()
    expect(http.rateLimit("api.example.com", "core").remaining).toBe(42)
  })
})

describe("a response that limits", () => {
  const START = 1_796_540_000_000
  const SPENT = coreLeft("0")

  /** The headers of a reply that leaves `remaining` of the budget `core`, which is whole again 2,102 seconds after START. */
  function coreLeft(remaining: string): Record<string, string> {
    return { "x-ratelimit-remaining": remaining, "x-ratelimit-reset": "1796542102", "x-ratelimit-resource": "core" }
  }

  /** A seam at START whose host is read by `profile`; `ask` sends a request, and gives what the seam says of its reply. */
  function readBy(profile: RateProfile | null, ...replies: Respond[]) {
    const { http, allowList, clock } = setup({ start: START, respond: inTurn(...replies) })
    allowList.allow("api.example.com", profile)
    return { http, clock, ask: async () => http.limited(await http.fetch("https://api.example.com/v1")) }
  }

  test("a 200 is never a limit, whatever it carries", async () => {
    const { http, ask } = readBy(WINDOWED, withHeaders({ ...SPENT, "retry-after": "30" }))

    expect(await ask()).toBeNull()
    expect(http.rateLimit("api.example.com", "core")).toEqual({ remaining: 0, resetAt: 1_796_542_102_000, retryAt: null })
    expect(http.rateLimit("api.example.com")).toEqual(UNKNOWN)
  })

  // Beside the statuses a source answers with, the neighbours of 403 and of 429: the two are held to the numbers they are.
  test.each([301, 400, 401, 402, 404, 410, 428, 430, 500, 503])(
    "a %i is no limit, though it asks for a wait and leaves nothing of a budget",
    async (status) => {
      const { http, ask } = readBy(WINDOWED, withHeaders({ ...SPENT, "retry-after": "30" }, status))

      expect(await ask()).toBeNull()
      expect(http.rateLimit("api.example.com", "core")).toEqual({ remaining: 0, resetAt: 1_796_542_102_000, retryAt: null })
      expect(http.rateLimit("api.example.com")).toEqual(UNKNOWN)
    }
  )

  test("a 429 is limited until its arrival plus retry-after", async () => {
    const seam = readBy(REFILLING, () => {
      seam.clock.advance(250)
      return new Response(null, { status: 429, headers: { "retry-after": "37" } })
    })

    expect(await seam.ask()).toEqual({ retryAt: 1_796_540_037_250, resource: null })
    expect(seam.http.rateLimit("api.example.com").retryAt).toBe(1_796_540_037_250)
    expect(seam.http.rateLimit("api.example.com", "requests").retryAt).toBeNull()
  })

  // A budget that refills all the time names a reset an hour after every response: waited for, it would idle its source.
  test("a reset in milliseconds is stored and never waited for", async () => {
    const { http, ask } = readBy(
      REFILLING,
      withHeaders({ "x-ratelimit-requests-remaining": "0", "x-ratelimit-requests-reset": "1796543504745" }, 429)
    )

    expect(await ask()).toEqual({ retryAt: null, resource: "requests" })
    expect(http.rateLimit("api.example.com", "requests")).toEqual({ remaining: 0, resetAt: 1_796_543_504_745, retryAt: null })
    expect(http.rateLimit("api.example.com")).toEqual(UNKNOWN)
  })

  test.each([403, 429])("a %i that leaves nothing of a budget is limited until that budget's reset in seconds", async (status) => {
    const { http, ask } = readBy(WINDOWED, withHeaders(SPENT, status))

    expect(await ask()).toEqual({ retryAt: 1_796_542_102_000, resource: "core" })
    expect(http.rateLimit("api.example.com", "core")).toEqual({ remaining: 0, resetAt: 1_796_542_102_000, retryAt: 1_796_542_102_000 })
    expect(http.rateLimit("api.example.com").retryAt).toBe(1_796_542_102_000)
    expect(http.rateLimit("api.example.com", "search")).toEqual(UNKNOWN)
  })

  // A name that is no plain one names no budget, as a missing one does.
  const UNNAMED: Array<Record<string, string>> = [{}, { "x-ratelimit-resource": "Core" }, { "x-ratelimit-resource": "code-search" }]

  test.each([403, 429])(
    "a %i that leaves nothing of a budget it does not name is limited until that reset, and names no budget",
    async (status) => {
      for (const naming of UNNAMED) {
        const headers = { "x-ratelimit-remaining": "0", "x-ratelimit-reset": "1796542102", ...naming }
        const { http, ask } = readBy(WINDOWED, withHeaders(headers, status))

        expect(await ask()).toEqual({ retryAt: 1_796_542_102_000, resource: null })
        expect(http.rateLimit("api.example.com")).toEqual({ remaining: null, resetAt: null, retryAt: 1_796_542_102_000 })
        expect([http.rateLimit("api.example.com", "core"), http.rateLimit("api.example.com", "Core")]).toEqual([UNKNOWN, UNKNOWN])
      }
    }
  )

  test("a 200 that leaves nothing of a budget it does not name stores nothing and limits nothing", async () => {
    const { http, ask } = readBy(WINDOWED, withHeaders({ "x-ratelimit-remaining": "0", "x-ratelimit-reset": "1796542102" }))

    expect(await ask()).toBeNull()
    expect([http.rateLimit("api.example.com"), http.rateLimit("api.example.com", "core")]).toEqual([UNKNOWN, UNKNOWN])
  })

  test("a 403 that names no budget and has budget left is no limit", async () => {
    const { http, ask } = readBy(WINDOWED, withHeaders({ "x-ratelimit-remaining": "1", "x-ratelimit-reset": "1796542102" }, 403))

    expect(await ask()).toBeNull()
    expect(http.rateLimit("api.example.com")).toEqual(UNKNOWN)
  })

  test("a 403 that asks for a wait limits though budget is left, and a 403 that asks for none does not", async () => {
    const { http, ask } = readBy(
      WINDOWED,
      withHeaders({ ...coreLeft("4999"), "retry-after": "60" }, 403),
      withHeaders(coreLeft("4998"), 403)
    )

    expect(await ask()).toEqual({ retryAt: START + 60_000, resource: null })
    expect(await ask()).toBeNull()
    expect(http.rateLimit("api.example.com", "core")).toEqual({ remaining: 4998, resetAt: 1_796_542_102_000, retryAt: null })
    expect(http.rateLimit("api.example.com").retryAt).toBe(START + 60_000)
  })

  test("takes the later of a wait and a reset when a refusal names both", async () => {
    const { ask } = readBy(
      WINDOWED,
      withHeaders({ ...SPENT, "retry-after": "60" }, 403),
      withHeaders({ ...SPENT, "retry-after": "3600" }, 403)
    )

    expect(await ask()).toEqual({ retryAt: 1_796_542_102_000, resource: "core" })
    expect(await ask()).toEqual({ retryAt: 1_796_543_600_000, resource: "core" })
  })

  test("keeps a time only when it lies after the response's arrival", async () => {
    const windowed = readBy(
      WINDOWED,
      withHeaders({ ...SPENT, "x-ratelimit-reset": "1796540000" }, 429),
      withHeaders({ ...SPENT, "x-ratelimit-reset": "1796540001" }, 429)
    )
    const uncounted = readBy(UNCOUNTED, withHeaders({ "retry-after": "0" }, 429), withHeaders({ "retry-after": "1" }, 429))

    expect(await windowed.ask()).toEqual({ retryAt: null, resource: "core" })
    expect(await windowed.ask()).toEqual({ retryAt: 1_796_540_001_000, resource: "core" })
    expect(await uncounted.ask()).toEqual({ retryAt: null, resource: null })
    expect(await uncounted.ask()).toEqual({ retryAt: START + 1_000, resource: null })
  })

  test("keeps a time only when it lies within a day of the response", async () => {
    const uncounted = readBy(UNCOUNTED, withHeaders({ "retry-after": "86400" }, 429), withHeaders({ "retry-after": "86401" }, 429))
    const windowed = readBy(
      WINDOWED,
      withHeaders({ ...SPENT, "x-ratelimit-reset": "1796626400" }, 429),
      withHeaders({ ...SPENT, "x-ratelimit-reset": "1796626401" }, 429)
    )

    expect(await uncounted.ask()).toEqual({ retryAt: START + 86_400_000, resource: null })
    expect(await uncounted.ask()).toEqual({ retryAt: null, resource: null })
    expect(await windowed.ask()).toEqual({ retryAt: 1_796_626_400_000, resource: "core" })
    expect(await windowed.ask()).toEqual({ retryAt: null, resource: "core" })
  })

  test("reads retry-after as an HTTP date, by the same two bounds", async () => {
    const dates = [
      "Sun, 06 Dec 2026 07:00:00 GMT",
      "Sun, 06 Dec 2026 06:53:20 GMT",
      "Mon, 07 Dec 2026 06:53:20 GMT",
      "Mon, 07 Dec 2026 06:53:21 GMT"
    ]
    const { ask } = readBy(UNCOUNTED, ...dates.map((date) => withHeaders({ "retry-after": date }, 429)))

    expect(await ask()).toEqual({ retryAt: Date.UTC(2026, 11, 6, 7, 0, 0), resource: null })
    expect(await ask()).toEqual({ retryAt: null, resource: null })
    expect(await ask()).toEqual({ retryAt: START + 86_400_000, resource: null })
    expect(await ask()).toEqual({ retryAt: null, resource: null })
  })

  test("holds a wait and a reset to the two bounds each by itself, when a refusal names both", async () => {
    const { ask } = readBy(
      WINDOWED,
      withHeaders({ ...SPENT, "x-ratelimit-reset": "1796626401", "retry-after": "60" }, 403),
      withHeaders({ ...SPENT, "retry-after": "86401" }, 403)
    )

    expect(await ask()).toEqual({ retryAt: START + 60_000, resource: "core" })
    expect(await ask()).toEqual({ retryAt: 1_796_542_102_000, resource: "core" })
  })

  // This Mac's clock may be ahead of the source's, and a recorded refusal is played back on a later day than its reset.
  test.each([
    ["is the moment it arrives", { ...SPENT, "x-ratelimit-reset": "1796540000" }],
    ["is more than a day ahead", { ...SPENT, "x-ratelimit-reset": "1796626401" }],
    ["is missing", { "x-ratelimit-remaining": "0", "x-ratelimit-resource": "core" }]
  ])("a 403 that leaves nothing of a budget limits though its reset %s, and names no time", async (_label, headers) => {
    const { http, ask } = readBy(WINDOWED, withHeaders(headers, 403))

    expect(await ask()).toEqual({ retryAt: null, resource: "core" })
    expect(http.rateLimit("api.example.com")).toEqual(UNKNOWN)
  })

  test.each(["soon", "-5", "1.5", "2026-12-06T07:00:00Z", ""])(
    "a 403 whose retry-after is %j, which cannot be read, still limits, and names no time",
    async (retryAfter) => {
      const { http, ask } = readBy(WINDOWED, withHeaders({ ...coreLeft("12"), "retry-after": retryAfter }, 403))

      expect(await ask()).toEqual({ retryAt: null, resource: null })
      expect(http.rateLimit("api.example.com")).toEqual(UNKNOWN)
    }
  )

  test("a spent budget makes no limit of a 403 where resets are not waited for", async () => {
    const { http, ask } = readBy(
      REFILLING,
      withHeaders({ "x-ratelimit-requests-remaining": "0" }, 403),
      withHeaders({ "retry-after": "5", "x-ratelimit-complexity-remaining": "0" }, 403)
    )

    expect(await ask()).toBeNull()
    expect(await ask()).toEqual({ retryAt: START + 5_000, resource: "complexity" })
    expect(http.rateLimit("api.example.com", "complexity")).toEqual({ remaining: 0, resetAt: null, retryAt: START + 5_000 })
    expect(http.rateLimit("api.example.com", "requests")).toEqual({ remaining: 0, resetAt: null, retryAt: null })
  })

  test("of two budgets that a refusal leaves nothing of, names the first in the profile's order", async () => {
    const { http, ask } = readBy(
      REFILLING,
      withHeaders({ "retry-after": "5", "x-ratelimit-complexity-remaining": "0", "x-ratelimit-requests-remaining": "0" }, 429)
    )

    expect(await ask()).toEqual({ retryAt: START + 5_000, resource: "requests" })
    expect(http.rateLimit("api.example.com", "requests").retryAt).toBe(START + 5_000)
    expect(http.rateLimit("api.example.com", "complexity").retryAt).toBeNull()
  })

  test("a later refusal that names no time leaves the one that was known", async () => {
    const { http, ask } = readBy(
      WINDOWED,
      withHeaders(SPENT, 429),
      withHeaders({ "x-ratelimit-remaining": "0", "x-ratelimit-resource": "core" }, 429)
    )

    await ask()
    expect(await ask()).toEqual({ retryAt: null, resource: "core" })
    expect(http.rateLimit("api.example.com").retryAt).toBe(1_796_542_102_000)
    expect(http.rateLimit("api.example.com", "core").retryAt).toBe(1_796_542_102_000)
  })

  test("a later refusal that names an earlier time takes the place of the one that was known", async () => {
    const { http, ask } = readBy(WINDOWED, withHeaders({ ...SPENT, "retry-after": "3600" }, 403), withHeaders(SPENT, 429))

    expect(await ask()).toEqual({ retryAt: 1_796_543_600_000, resource: "core" })
    expect(await ask()).toEqual({ retryAt: 1_796_542_102_000, resource: "core" })
    expect(http.rateLimit("api.example.com").retryAt).toBe(1_796_542_102_000)
    expect(http.rateLimit("api.example.com", "core").retryAt).toBe(1_796_542_102_000)
  })

  test("a source with no budgets: a 429 names its time or none, a 403 that asks for a wait limits, and nothing else does", async () => {
    const { http, ask } = readBy(
      UNCOUNTED,
      withHeaders({ "retry-after": "30" }, 429),
      withHeaders({}, 429),
      withHeaders({}, 403),
      withHeaders({ "retry-after": "30" }, 503),
      withHeaders({ "retry-after": "30" }),
      withHeaders({ "retry-after": "45" }, 403)
    )

    expect(await ask()).toEqual({ retryAt: START + 30_000, resource: null })
    expect(await ask()).toEqual({ retryAt: null, resource: null })
    expect([await ask(), await ask(), await ask()]).toEqual([null, null, null])
    expect(http.rateLimit("api.example.com")).toEqual({ remaining: null, resetAt: null, retryAt: START + 30_000 })
    expect(await ask()).toEqual({ retryAt: START + 45_000, resource: null })
  })

  test("answers for the very response it was asked about, and for no other", async () => {
    const { http } = readBy(WINDOWED, withHeaders(SPENT, 403), withHeaders(coreLeft("4999")))

    const refusal = await http.fetch("https://api.example.com/v1")
    const next = await http.fetch("https://api.example.com/v1")

    expect(http.limited(refusal)).toEqual({ retryAt: 1_796_542_102_000, resource: "core" })
    expect(http.limited(next)).toBeNull()
    expect(http.limited(refusal.clone())).toBeNull()
    expect(http.limited(new Response(null, { status: 429 }))).toBeNull()
  })

  test("a host with no profile is never told as limiting", async () => {
    const { http, ask } = readBy(null, withHeaders({ "retry-after": "30", "x-ratelimit-remaining": "0" }, 429))

    expect(await ask()).toBeNull()
    expect(http.rateLimit("api.example.com")).toEqual({ remaining: 0, resetAt: null, retryAt: START + 30_000 })
  })
})

describe("servers' clocks", () => {
  // The moment the first Date of each case names, 14:00:00 on 8 December 2026, and where this Mac's clock starts.
  const DATED = "Tue, 08 Dec 2026 14:00:00 GMT"
  const DATED_AT = Date.UTC(2026, 11, 8, 14)
  const HOSTS = ["api.example.com", "other.example.com"]

  /** A reply to a GET of a host's `/v1`: it arrives so many milliseconds after `DATED_AT`, with this Date if it has one. */
  interface DatedReply {
    host: string
    afterMs: number
    date?: string
  }

  const headersOf = ({ date }: DatedReply): Record<string, string> => (date === undefined ? {} : { date })
  const ON_TIME: DatedReply = { host: "api.example.com", afterMs: 1_500, date: DATED }
  // What the first reply of most cases says: this Mac's clock stood 1,500 ms ahead of the server's as it arrived.
  const FIRST = { host: "api.example.com", macAheadMs: 1_500, at: DATED_AT + 1_500 }
  const LATER = { host: "api.example.com", afterMs: 9_000 }

  // The real seam and its double keep servers' clocks through the one bookkeeping they share, and are held to the same cases.
  const SEAMS: [name: string, on: (replies: DatedReply[]) => { http: Http; clock: FakeClock }][] = [
    [
      "the real seam",
      (replies) => setup({ hosts: HOSTS, start: DATED_AT, respond: inTurn(...replies.map((reply) => withHeaders(headersOf(reply)))) })
    ],
    [
      "the recorded double",
      (replies) => {
        const clock = new FakeClock(DATED_AT)
        const exchanges = replies.map((reply) => ({
          request: { method: "GET", url: `https://${reply.host}/v1` },
          response: { status: 200, headers: headersOf(reply) }
        }))
        return { clock, http: new RecordedHttp(exchanges, { allowList: createAllowList(HOSTS), clock, logger: new MemoryLogger() }) }
      }
    ]
  ]

  describe.each(SEAMS)("as %s keeps them", (_seam, on) => {
    test.each<[string, DatedReply[], ServerTime | null]>([
      ["keeps how far this Mac's clock stood ahead of a server's as its reply arrived, by the reply's Date", [ON_TIME], FIRST],
      ["knows nothing of a server's clock while no reply carried a Date", [{ ...ON_TIME, date: undefined }], null],
      ["keeps what it knew when a later reply carries no Date", [ON_TIME, LATER], FIRST],
      [
        "keeps what it knew when a later reply's Date is not of the form servers send",
        [ON_TIME, { ...LATER, date: "2026-12-08T14:00:07Z" }],
        FIRST
      ],
      [
        "keeps what it knew when a later reply's Date names a day that does not exist",
        [ON_TIME, { ...LATER, date: "Tue, 99 Dec 2026 14:00:07 GMT" }],
        FIRST
      ],
      [
        "takes what a later reply's Date says in place of what it knew",
        [ON_TIME, { ...LATER, date: "Tue, 08 Dec 2026 14:00:11 GMT" }],
        { host: "api.example.com", macAheadMs: -2_000, at: DATED_AT + 9_000 }
      ],
      [
        "takes what a later reply of another host says, and names that host",
        [ON_TIME, { ...LATER, host: "other.example.com", date: "Tue, 08 Dec 2026 14:00:11 GMT" }],
        { host: "other.example.com", macAheadMs: -2_000, at: DATED_AT + 9_000 }
      ]
    ])("%s", async (_label, replies, kept) => {
      const { http, clock } = on(replies)
      const before = http.serverTime()

      for (const { host, afterMs } of replies) {
        clock.advance(DATED_AT + afterMs - clock.now())
        await http.fetch(`https://${host}/v1`)
      }

      expect([before, http.serverTime()]).toEqual([null, kept])
    })

    test("hands out a copy of what it keeps", async () => {
      const { http, clock } = on([ON_TIME])
      clock.advance(1_500)
      await http.fetch("https://api.example.com/v1")

      Object.assign(http.serverTime() ?? {}, { macAheadMs: 0 })

      expect(http.serverTime()).toEqual(FIRST)
    })
  })
})

describe("keptResource", () => {
  const LONGEST = `c${"o".repeat(63)}`

  test.each(["core", "code_search", "a", "r2", LONGEST])("keeps the plain name %s", (name) => {
    expect(keptResource(name)).toBe(name)
  })

  test.each(["Core", "cOre", "code-search", "core.search", "core budget", "2fast", "_core", "", `${LONGEST}o`, "core\n"])(
    "answers null for %j",
    (name) => {
      expect(keptResource(name)).toBeNull()
    }
  )

  test("answers null for no name", () => {
    expect(keptResource(null)).toBeNull()
  })
})

describe("keptRetryAt", () => {
  const START = 1_796_540_000_000

  test("keeps a time that lies after the moment it was told and at most 24 hours after it", () => {
    expect(keptRetryAt(START + 1, START)).toBe(START + 1)
    expect(keptRetryAt(START + 86_400_000, START)).toBe(START + 86_400_000)
  })

  test.each([
    ["the moment it was told", START],
    ["a moment before it", START - 1],
    ["a millisecond more than 24 hours after it", START + 86_400_001],
    ["a number that is none", Number.NaN],
    ["a time with no end", Number.POSITIVE_INFINITY],
    ["no time", null]
  ])("answers null for %s", (_label, at) => {
    expect(keptRetryAt(at, START)).toBeNull()
  })
})

describe("httpDate", () => {
  test("reads the one form servers send as the moment it names", () => {
    expect(httpDate("Sun, 06 Dec 2026 03:40:07 GMT")).toBe(Date.UTC(2026, 11, 6, 3, 40, 7))
  })

  test.each([
    ["a date in another form", "2026-12-06T03:40:07Z"],
    ["a date that does not exist", "Sun, 99 Dec 2026 03:40:07 GMT"],
    ["a number of seconds", "37"],
    ["an empty text", ""],
    ["no text", null]
  ])("answers null for %s", (_label, text) => {
    expect(httpDate(text)).toBeNull()
  })
})
