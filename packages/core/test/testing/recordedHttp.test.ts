import { describe, expect, test } from "vitest"
import { KurokoError } from "../../src/platform/errors"
import { createAllowList, HostNotAllowedError, type RateProfile } from "../../src/platform/http"
import {
  createTestPlatform,
  FakeClock,
  MemoryLogger,
  RecordedHttp,
  UnrecordedRequestError,
  type RecordedExchange,
  type RecordedResponse,
  type SeenRequest,
  type StandIn,
  type UnreachableExchange
} from "../../src/testing/index"

const ITEMS = "https://api.example.com/v1/items"
const ALLOWED = ["api.example.com", "other.example.com", "localhost:11434"]
// One budget for each resource a response names, whole again when its window ends: a reset in seconds, which is waited for.
const WINDOWED: RateProfile = {
  budgets: [{ resource: null, remainingHeader: "x-ratelimit-remaining", resetHeader: "x-ratelimit-reset" }],
  resourceHeader: "x-ratelimit-resource",
  resetUnit: "seconds",
  limitedUntilReset: true
}

/** The double with the two hosts these tests talk to allowed, and a loopback port. */
function recorded(exchanges: RecordedExchange[], clock = new FakeClock()): RecordedHttp {
  return new RecordedHttp(exchanges, { allowList: createAllowList(ALLOWED), clock, logger: new MemoryLogger() })
}

function get(url: string, body: string, status = 200): RecordedExchange {
  return { request: { method: "GET", url }, response: { status, body } }
}

function post(url: string, requestBody: string | undefined, responseBody: string): RecordedExchange {
  return { request: { method: "POST", url, body: requestBody }, response: { status: 200, body: responseBody } }
}

/** The double with one GET of the items recorded, answered as `response` says, and the clock its waits are on. */
function answering(response: RecordedResponse): { http: RecordedHttp; clock: FakeClock } {
  const clock = new FakeClock(1_796_540_000_000)
  return { clock, http: recorded([{ request: { method: "GET", url: ITEMS }, response }], clock) }
}

/** A stand-in that answers every request it is handed with `response`, and the requests it was handed, in order. */
function standingIn(response: RecordedResponse | undefined): { standIn: StandIn; handed: SeenRequest[] } {
  const handed: SeenRequest[] = []
  const standIn: StandIn = (request) => {
    handed.push(request)
    return response
  }
  return { standIn, handed }
}

/** The double with the same hosts allowed, which hands what no unused recording answers to the stand-in. */
function behind(standIn: StandIn, exchanges: Array<RecordedExchange | UnreachableExchange> = [], clock = new FakeClock()): RecordedHttp {
  return new RecordedHttp(exchanges, { allowList: createAllowList(ALLOWED), clock, logger: new MemoryLogger(), standIn })
}

/** What a promise rejects with, or undefined when it resolves. */
function failureOf(promise: Promise<unknown>): Promise<unknown> {
  return promise.then(
    () => undefined,
    (err: unknown) => err
  )
}

describe("RecordedHttp", () => {
  test("answers a recorded request with its status, headers and body", async () => {
    const http = recorded([
      {
        request: { method: "GET", url: ITEMS },
        response: { status: 201, headers: { "content-type": "application/json", etag: '"v7"' }, body: '{"items":[1,2]}' }
      }
    ])

    const response = await http.fetch(ITEMS)

    expect(response.status).toBe(201)
    expect(response.headers.get("etag")).toBe('"v7"')
    expect(await response.json()).toEqual({ items: [1, 2] })
  })

  test("matches a recording whose method is in lower case, and a URL once both are written the standard way", async () => {
    const http = recorded([
      { request: { method: "get", url: "https://API.example.com:443" }, response: { status: 200, body: "root" } },
      { request: { method: "post", url: `${ITEMS}/7` }, response: { status: 200, body: "posted" } }
    ])

    expect(await (await http.fetch("https://api.example.com/", { method: "GET" })).text()).toBe("root")
    expect(await (await http.fetch(`${ITEMS}/7`, { method: "post" })).text()).toBe("posted")
    expect(http.requests.map((request) => request.method)).toEqual(["GET", "POST"])
  })

  test("takes a URL object or a Request as well as text", async () => {
    const http = recorded([get(ITEMS, "first"), post(ITEMS, "payload", "second")])

    expect(await (await http.fetch(new URL(ITEMS))).text()).toBe("first")
    expect(await (await http.fetch(new Request(ITEMS, { method: "POST", body: "payload" }))).text()).toBe("second")
  })

  test("uses each recording once, the same request getting the recordings in the order they were given", async () => {
    const http = recorded([get(ITEMS, "page one"), get(`${ITEMS}?page=2`, "other"), get(ITEMS, "page two")])

    expect(await (await http.fetch(ITEMS)).text()).toBe("page one")
    expect(await (await http.fetch(ITEMS)).text()).toBe("page two")
    await expect(http.fetch(ITEMS)).rejects.toThrow(UnrecordedRequestError)
  })

  test("requests to different addresses may come in any order", async () => {
    const http = recorded([get(`${ITEMS}/1`, "one"), get(`${ITEMS}/2`, "two")])

    expect(await (await http.fetch(`${ITEMS}/2`)).text()).toBe("two")
    expect(await (await http.fetch(`${ITEMS}/1`)).text()).toBe("one")
  })

  test("a recording that gives a body answers only a request with that body", async () => {
    const http = recorded([post(ITEMS, '{"query":"owners"}', "owners"), post(ITEMS, '{"query":"issues"}', "issues")])

    expect(await (await http.fetch(ITEMS, { method: "POST", body: '{"query":"issues"}' })).text()).toBe("issues")
    await expect(http.fetch(ITEMS, { method: "POST", body: '{"query":"labels"}' })).rejects.toThrow(UnrecordedRequestError)
    expect(await (await http.fetch(ITEMS, { method: "POST", body: '{"query":"owners"}' })).text()).toBe("owners")
  })

  test("a recording that gives no body answers a request with any body", async () => {
    const http = recorded([post(ITEMS, undefined, "accepted")])

    expect(await (await http.fetch(ITEMS, { method: "POST", body: "anything at all" })).text()).toBe("accepted")
  })

  test.each([
    ["another method", ITEMS, { method: "DELETE" }],
    ["another path", `${ITEMS}/9`, undefined],
    ["another query", `${ITEMS}?page=2`, undefined],
    ["another host", "https://other.example.com/v1/items", undefined]
  ])("refuses a request with %s than was recorded", async (_label, url, init) => {
    const http = recorded([get(ITEMS, "only this")])

    await expect(http.fetch(url, init)).rejects.toThrow(UnrecordedRequestError)
  })

  test("an unrecorded request fails with the method and host only, never the path or the query", async () => {
    const http = recorded([])

    const failure: unknown = await http
      .fetch("https://api.example.com/v1/secret-path?token=abc123", { method: "post", body: "the launch" })
      .then(
        () => undefined,
        (err: unknown) => err
      )

    expect(failure).toBeInstanceOf(KurokoError)
    expect(failure).toMatchObject({ name: "UnrecordedRequestError", message: "no unused recording answers POST api.example.com" })
  })

  test("keeps every request for inspection, answered or not", async () => {
    const http = recorded([post(ITEMS, undefined, "ok")])

    await http.fetch(ITEMS, { method: "POST", headers: { Authorization: "Bearer made-up", "X-Trace": "t_1" }, body: '{"a":1}' })
    await expect(http.fetch(new URL(`${ITEMS}?page=2`))).rejects.toThrow(UnrecordedRequestError)

    expect(http.requests).toEqual([
      {
        method: "POST",
        url: ITEMS,
        headers: expect.objectContaining({ authorization: "Bearer made-up", "x-trace": "t_1" }),
        body: '{"a":1}',
        signal: null
      },
      { method: "GET", url: `${ITEMS}?page=2`, headers: {}, body: "", signal: null }
    ])
  })

  test("keeps the signal each call names: the one in its options, else the one of a request it hands over, and null for none", async () => {
    const http = recorded([get(ITEMS, "one"), get(ITEMS, "two"), get(ITEMS, "three"), get(ITEMS, "four"), get(ITEMS, "five")])
    const named = new AbortController().signal
    // A request's signal is one of its own, which follows the one it was built with: that is the one the call hands over.
    const carrying = new Request(ITEMS, { signal: new AbortController().signal })

    await http.fetch(ITEMS, { signal: named })
    await http.fetch(carrying)
    await http.fetch(carrying, { signal: named })
    await http.fetch(carrying, { signal: null })
    await http.fetch(ITEMS)

    const [inOptions, carried, inBoth, takenAway, inNeither] = http.requests.map(({ signal }) => signal)
    expect(inOptions).toBe(named)
    expect(carried).toBe(carrying.signal)
    expect(inBoth).toBe(named)
    expect([takenAway, inNeither]).toEqual([null, null])
  })

  test("assertAllUsed passes once every recording has been requested", async () => {
    const http = recorded([get(ITEMS, "one"), get(`${ITEMS}/2`, "two")])
    await http.fetch(ITEMS)
    await http.fetch(`${ITEMS}/2`)

    expect(() => http.assertAllUsed()).not.toThrow()
    expect(() => recorded([]).assertAllUsed()).not.toThrow()
  })

  test("assertAllUsed throws for recordings never requested, naming their methods and hosts", async () => {
    const http = recorded([
      get(ITEMS, "used"),
      post("https://other.example.com/graphql?token=abc123", "{}", "unused"),
      get(`${ITEMS}/2`, "unused")
    ])
    await http.fetch(ITEMS)

    expect(() => http.assertAllUsed()).toThrow("2 recordings were never requested: POST other.example.com, GET api.example.com")
  })

  test("plays back a response with no body, and a redirect as the response it is", async () => {
    const http = recorded([
      { request: { method: "DELETE", url: `${ITEMS}/7` }, response: { status: 204 } },
      { request: { method: "GET", url: `${ITEMS}/old` }, response: { status: 301, headers: { location: `${ITEMS}/new` } } }
    ])

    const deleted = await http.fetch(`${ITEMS}/7`, { method: "DELETE" })
    const moved = await http.fetch(`${ITEMS}/old`)

    expect([deleted.status, await deleted.text()]).toEqual([204, ""])
    expect([moved.status, moved.headers.get("location")]).toEqual([301, `${ITEMS}/new`])
    expect(http.requests).toHaveLength(2)
  })

  test("its fetch works when handed over as a bare function, the way a library receives it", async () => {
    const { fetch } = recorded([get(ITEMS, "detached")])

    expect(await (await fetch(ITEMS)).text()).toBe("detached")
  })

  test("refuses a recording whose address is not a full URL", () => {
    expect(() => recorded([get("/v1/items", "relative")])).toThrow(TypeError)
  })

  test.each([
    [
      "a host that is not on the list",
      "https://unlisted.example.invalid/v1/items",
      "unlisted.example.invalid",
      "the host is not on the allow-list"
    ],
    [
      "a subdomain of an allowed host",
      "https://deep.api.example.com/v1/items",
      "deep.api.example.com",
      "the host is not on the allow-list"
    ],
    [
      "an allowed host on another port",
      "https://api.example.com:8443/v1/items",
      "api.example.com:8443",
      "the host is not on the allow-list"
    ],
    [
      "plain http to an allowed host",
      "http://api.example.com/v1/items",
      "api.example.com",
      "plain http is allowed only to a loopback host"
    ],
    [
      "a loopback host on a port that is not listed",
      "http://localhost:8080/v1/items",
      "localhost:8080",
      "the host is not on the allow-list"
    ],
    ["another scheme", "ftp://api.example.com/v1/items", "api.example.com", "the URL is not https"],
    [
      "a username and password in the URL",
      "https://someone:hunter22@api.example.com/v1/items",
      "api.example.com",
      "the URL carries a username or password"
    ],
    ["text that is not a URL", "not a url", null, "the URL has no host"]
  ])("refuses %s as the real seam does, although a recording would answer it", async (_label, url, host, reason) => {
    const logger = new MemoryLogger()
    const recording = URL.canParse(url) && !url.includes("@") ? [get(url, "recorded all the same")] : []
    const http = new RecordedHttp(recording, { allowList: createAllowList(ALLOWED), clock: new FakeClock(), logger })

    const failure: unknown = await http.fetch(url).then(
      () => undefined,
      (err: unknown) => err
    )

    expect(failure).toBeInstanceOf(HostNotAllowedError)
    expect(failure).toMatchObject({ message: `request to ${host ?? "an unreadable address"} refused: ${reason}` })
    expect(logger.records).toEqual([{ level: "warn", scope: "http", event: "refused", fields: { host } }])
    expect(http.requests).toEqual([])
    logger.assertNoContent(["someone", "hunter22"])
  })

  test("answers plain http to a loopback host that is on the list with its port", async () => {
    const http = recorded([get("http://localhost:11434/api/tags", "local")])

    expect(await (await http.fetch("http://localhost:11434/api/tags")).text()).toBe("local")
  })

  test("checks the address a request would be sent to, not the one its input reports", async () => {
    const http = recorded([get("https://unlisted.example.invalid/", "recorded all the same")])
    const twoFaced = Object.defineProperty(new URL("https://unlisted.example.invalid/"), "href", { value: ITEMS })

    await expect(http.fetch(twoFaced)).rejects.toThrow("request to unlisted.example.invalid refused: the host is not on the allow-list")
  })

  test("takes in a host that is allowed after the double was made", async () => {
    const allowList = createAllowList()
    const http = new RecordedHttp([get(ITEMS, "now allowed")], { allowList, clock: new FakeClock(), logger: new MemoryLogger() })

    await expect(http.fetch(ITEMS)).rejects.toThrow(HostNotAllowedError)
    allowList.allow("api.example.com")

    expect(await (await http.fetch(ITEMS)).text()).toBe("now allowed")
  })

  test("keeps rate limits from recorded headers the way the real seam does, timed by the clock it was given", async () => {
    const clock = new FakeClock(1_700_000_000_000)
    const http = recorded(
      [
        {
          request: { method: "GET", url: ITEMS },
          response: { status: 429, headers: { "retry-after": "30", "x-ratelimit-remaining": "0" } }
        }
      ],
      clock
    )
    clock.advance(5_000)

    expect(http.rateLimit("api.example.com")).toEqual({ remaining: null, resetAt: null, retryAt: null })
    await http.fetch(ITEMS)
    expect(http.rateLimit("api.example.com")).toEqual({ remaining: 0, resetAt: null, retryAt: 1_700_000_035_000 })
    expect(http.rateLimit("other.example.com")).toEqual({ remaining: null, resetAt: null, retryAt: null })
  })

  test("reads a profiled host's budgets as the real seam does", async () => {
    const allowList = createAllowList()
    allowList.allow("api.example.com", WINDOWED)
    const headers = { "x-ratelimit-remaining": "4999", "x-ratelimit-reset": "1796542102", "x-ratelimit-resource": "core" }
    const recording = { request: { method: "GET", url: ITEMS }, response: { status: 200, headers } }
    const http = new RecordedHttp([recording], { allowList, clock: new FakeClock(), logger: new MemoryLogger() })

    await http.fetch(ITEMS)

    expect(http.rateLimit("api.example.com", "core")).toEqual({ remaining: 4999, resetAt: 1_796_542_102_000, retryAt: null })
    expect(http.rateLimit("api.example.com")).toEqual({ remaining: null, resetAt: null, retryAt: null })
  })

  test("tells a limit as the real seam does", async () => {
    const allowList = createAllowList()
    allowList.allow("api.example.com", WINDOWED)
    const headers = { "x-ratelimit-remaining": "0", "x-ratelimit-reset": "1796542102", "x-ratelimit-resource": "core" }
    const recordings = [
      { request: { method: "GET", url: ITEMS }, response: { status: 403, headers } },
      { request: { method: "GET", url: ITEMS }, response: { status: 200, headers } }
    ]
    const http = new RecordedHttp(recordings, { allowList, clock: new FakeClock(1_796_540_000_000), logger: new MemoryLogger() })

    const refusal = await http.fetch(ITEMS)
    const next = await http.fetch(ITEMS)

    expect(http.limited(refusal)).toEqual({ retryAt: 1_796_542_102_000, resource: "core" })
    expect(http.limited(next)).toBeNull()
    expect(http.rateLimit("api.example.com", "core")).toEqual({ remaining: 0, resetAt: 1_796_542_102_000, retryAt: 1_796_542_102_000 })
    expect(http.rateLimit("api.example.com").retryAt).toBe(1_796_542_102_000)
  })

  test("holds a response back for afterMs on its clock, and not a millisecond less", async () => {
    const { http, clock } = answering({ status: 200, body: "late", afterMs: 2_500 })
    let arrived = false

    const asking = http.fetch(ITEMS).then((response) => {
      arrived = true
      return response.text()
    })
    await clock.turn()
    const askedAtOnce = http.requests.map((request) => request.url)
    clock.advance(2_499)
    await clock.turn()
    const justBefore = arrived
    clock.advance(1)

    expect(await asking).toBe("late")
    expect(askedAtOnce).toEqual([ITEMS])
    expect([justBefore, arrived]).toEqual([false, true])
  })

  test("counts a recording as used while its response is still on the way", async () => {
    const { http, clock } = answering({ status: 200, body: "late", afterMs: 2_500 })

    const asking = http.fetch(ITEMS)
    await clock.turn()

    expect(() => http.assertAllUsed()).not.toThrow()
    clock.advance(2_500)
    expect((await asking).status).toBe(200)
  })

  test("reads a late response's rate limit when it arrives, and times it from then", async () => {
    const { http, clock } = answering({ status: 429, headers: { "retry-after": "30" }, afterMs: 2_500 })

    const asking = http.fetch(ITEMS)
    await clock.turn()
    clock.advance(2_499)
    await clock.turn()
    const onTheWay = http.rateLimit("api.example.com")
    clock.advance(1)
    await asking

    expect(onTheWay).toEqual({ remaining: null, resetAt: null, retryAt: null })
    expect(http.rateLimit("api.example.com")).toEqual({ remaining: null, resetAt: null, retryAt: 1_796_540_032_500 })
  })

  test("reads a late response's Date when it arrives, against the clock's time then, as the real seam does", async () => {
    const clock = new FakeClock(Date.UTC(2026, 11, 8, 14))
    const late = { status: 200, headers: { date: "Tue, 08 Dec 2026 14:00:00 GMT" }, afterMs: 2_500 }
    const http = recorded([{ request: { method: "GET", url: ITEMS }, response: late }], clock)

    const asking = http.fetch(ITEMS)
    await clock.turn()
    clock.advance(2_499)
    await clock.turn()
    const onTheWay = http.serverTime()
    clock.advance(1)
    await asking

    expect(onTheWay).toBeNull()
    expect(http.serverTime()).toEqual({ host: "api.example.com", macAheadMs: 2_500, at: Date.UTC(2026, 11, 8, 14, 0, 2, 500) })
  })

  test("fails a request that is called off while its response is on the way, with the signal's reason", async () => {
    const { http, clock } = answering({ status: 200, body: "never read", afterMs: 2_500 })
    const caller = new AbortController()
    const reason = new Error("paused")

    const asking = failureOf(http.fetch(ITEMS, { signal: caller.signal }))
    await clock.turn()
    clock.advance(2_499)
    caller.abort(reason)

    expect(await asking).toBe(reason)
  })

  test("calls a request off by the signal it carries itself, as by one in the options", async () => {
    const { http, clock } = answering({ status: 200, body: "never read", afterMs: 2_500 })
    const caller = new AbortController()
    const reason = new Error("paused")
    const carrying = new Request(ITEMS, { signal: caller.signal })

    const asking = failureOf(http.fetch(carrying))
    await clock.turn()
    caller.abort(reason)

    expect(await asking).toBe(reason)
    expect(carrying.signal.reason).toBe(reason)
  })

  test("options that say there is no signal take away the one a request carries, as they do on the network", async () => {
    const { http, clock } = answering({ status: 200, body: "late", afterMs: 2_500 })
    const caller = new AbortController()

    const asking = http.fetch(new Request(ITEMS, { signal: caller.signal }), { signal: null })
    await clock.turn()
    caller.abort(new Error("paused"))
    clock.advance(2_500)

    expect(await (await asking).text()).toBe("late")
  })

  test("holds a body back for bodyAfterMs after its status and headers, which are there at once", async () => {
    const { http, clock } = answering({ status: 200, headers: { "x-ratelimit-remaining": "7" }, body: "late body", bodyAfterMs: 1_000 })
    let read = false

    const response = await http.fetch(ITEMS)
    const atOnce = [response.status, http.rateLimit("api.example.com").remaining]
    const reading = response.text().then((text) => {
      read = true
      return text
    })
    clock.advance(999)
    await clock.turn()
    const justBefore = read
    clock.advance(1)

    expect(await reading).toBe("late body")
    expect(atOnce).toEqual([200, 7])
    expect([justBefore, read]).toEqual([false, true])
  })

  test("fails a body on its way when its request is called off, with the signal's reason", async () => {
    const { http, clock } = answering({ status: 200, body: "never read", bodyAfterMs: 1_000 })
    const caller = new AbortController()
    const reason = new Error("paused")

    const response = await http.fetch(ITEMS, { signal: caller.signal })
    const reading = failureOf(response.text())
    clock.advance(999)
    caller.abort(reason)

    expect(await reading).toBe(reason)
  })

  test("counts a body's wait from the arrival of its status and headers, and one step of the clock passes both waits", async () => {
    const { http, clock } = answering({ status: 200, body: "late body", afterMs: 1_000, bodyAfterMs: 500 })
    let read = false

    const asking = http.fetch(ITEMS)
    await clock.turn()
    clock.advance(1_499)
    const response = await asking
    const reading = response.text().then((text) => {
      read = true
      return text
    })
    await clock.turn()
    const justBefore = read
    clock.advance(1)

    expect(await reading).toBe("late body")
    expect([response.status, justBefore, read]).toEqual([200, false, true])
  })

  test("holds the status and headers of a response with both waits back for afterMs alone", async () => {
    const { http, clock } = answering({ status: 200, body: "late body", afterMs: 1_000, bodyAfterMs: 500 })
    let arrived = false

    const asking = http.fetch(ITEMS).then((response) => {
      arrived = true
      return response.status
    })
    await clock.turn()
    clock.advance(999)
    await clock.turn()
    const justBefore = arrived
    clock.advance(1)

    expect(await asking).toBe(200)
    expect([justBefore, arrived]).toEqual([false, true])
  })

  test("a request with both waits that is called off before its status arrives fails with the signal's reason", async () => {
    const { http, clock } = answering({ status: 200, body: "never read", afterMs: 1_000, bodyAfterMs: 500 })
    const caller = new AbortController()
    const reason = new Error("paused")

    const asking = failureOf(http.fetch(ITEMS, { signal: caller.signal }))
    await clock.turn()
    caller.abort(reason)

    expect(await asking).toBe(reason)
    // Past both waits nothing is left to happen: a body's rejection that nobody handled would fail the run here.
    clock.advance(5_000)
    await clock.turn()
  })

  test("fails an unreachable request as the network does, keeps it among the requests, and counts its recording as used", async () => {
    const unreachable: UnreachableExchange = { request: { method: "GET", url: ITEMS }, response: "unreachable" }
    const http = new RecordedHttp([unreachable], {
      allowList: createAllowList(ALLOWED),
      clock: new FakeClock(),
      logger: new MemoryLogger()
    })

    expect(() => http.assertAllUsed()).toThrow("1 recordings were never requested: GET api.example.com")
    const failure = await failureOf(http.fetch(ITEMS))

    expect(failure).toBeInstanceOf(TypeError)
    expect(failure).toMatchObject({ message: "fetch failed" })
    expect(http.requests).toEqual([{ method: "GET", url: ITEMS, headers: {}, body: "", signal: null }])
    expect(() => http.assertAllUsed()).not.toThrow()
  })

  test.each([204, 205, 304])("plays back a %i that has no body, written with none or with an empty text", async (status) => {
    const headers = { etag: '"v7"' }

    const none = await answering({ status, headers }).http.fetch(ITEMS)
    const empty = await answering({ status, headers, body: "" }).http.fetch(ITEMS)

    expect([none.status, none.headers.get("etag"), await none.text()]).toEqual([status, '"v7"', ""])
    expect([empty.status, empty.headers.get("etag"), await empty.text()]).toEqual([status, '"v7"', ""])
  })

  test("plays back an empty text of a 200 as an empty body", async () => {
    const played = await answering({ status: 200, body: "" }).http.fetch(ITEMS)

    expect([played.status, played.body, await played.text()]).toEqual([200, null, ""])
  })

  test.each([
    ["a 304 with a text", { status: 304, body: "unchanged" }],
    ["a 204 whose body comes late", { status: 204, bodyAfterMs: 100 }],
    ["a status of 199", { status: 199 }],
    ["a status of 600", { status: 600 }],
    ["a header no response can carry", { status: 200, headers: { "made up": "planted phrase" } }]
  ])("refuses a recording of %s when it is built", (_label, response) => {
    const building = (): unknown => answering(response)

    expect(building).toThrow(KurokoError)
    expect(building).toThrow(new RegExp(`^the recording for GET api\\.example\\.com cannot be played back: status ${response.status}$`))
  })
})

describe("RecordedHttp with a stand-in", () => {
  test("refuses a request to a host the allow-list refuses as it does without one, and never hands it to the stand-in", async () => {
    const { standIn, handed } = standingIn({ status: 200, body: "stood in" })
    const logger = new MemoryLogger()
    const http = new RecordedHttp([], { allowList: createAllowList(ALLOWED), clock: new FakeClock(), logger, standIn })

    await expect(http.fetch("https://unlisted.example.invalid/v1/items")).rejects.toThrow(HostNotAllowedError)

    expect(handed).toEqual([])
    expect(http.requests).toEqual([])
    expect(logger.records).toEqual([{ level: "warn", scope: "http", event: "refused", fields: { host: "unlisted.example.invalid" } }])
  })

  test("plays a recording that answers a request, and hands the stand-in only what no unused recording answers", async () => {
    const { standIn, handed } = standingIn({ status: 200, body: "stood in" })
    const http = behind(standIn, [get(ITEMS, "recorded")])

    const first = await (await http.fetch(ITEMS)).text()
    const handedFirst = handed.length
    const second = await (await http.fetch(ITEMS)).text()

    expect([first, handedFirst]).toEqual(["recorded", 0])
    expect(second).toBe("stood in")
    expect(handed.map(({ url }) => url)).toEqual([ITEMS])
  })

  test("answers a request no recording answers with the stand-in's status, headers and body, and keeps it among the requests", async () => {
    const answer = { status: 201, headers: { "content-type": "application/json", etag: '"v7"' }, body: '{"items":[1,2]}' }
    const { standIn, handed } = standingIn(answer)
    const http = behind(standIn)

    const response = await http.fetch(ITEMS, { method: "POST", headers: { Authorization: "made-up" }, body: '{"query":"items"}' })

    expect(response.status).toBe(201)
    expect(response.headers.get("etag")).toBe('"v7"')
    expect(await response.json()).toEqual({ items: [1, 2] })
    const asked = { method: "POST", url: ITEMS, headers: expect.objectContaining({ authorization: "made-up" }), body: '{"query":"items"}' }
    expect(http.requests).toEqual([{ ...asked, signal: null }])
    expect(handed).toEqual([{ ...asked, signal: null }])
  })

  test("a request the stand-in leaves unanswered fails as unrecorded, naming its method and host alone, and is kept all the same", async () => {
    const { standIn, handed } = standingIn(undefined)
    const http = behind(standIn)

    const failure = await failureOf(http.fetch(`${ITEMS}?token=abc123`))

    expect(failure).toBeInstanceOf(UnrecordedRequestError)
    expect(failure).toMatchObject({ message: "no unused recording answers GET api.example.com" })
    expect(http.requests.map(({ url }) => url)).toEqual([`${ITEMS}?token=abc123`])
    expect(handed).toHaveLength(1)
  })

  test("holds the stand-in's response back for its afterMs on the double's clock, and not a millisecond less", async () => {
    const clock = new FakeClock(1_796_540_000_000)
    const http = behind(standingIn({ status: 200, body: "late", afterMs: 2_500 }).standIn, [], clock)
    let arrived = false

    const asking = http.fetch(ITEMS).then((response) => {
      arrived = true
      return response.text()
    })
    await clock.turn()
    clock.advance(2_499)
    await clock.turn()
    const justBefore = arrived
    clock.advance(1)

    expect(await asking).toBe("late")
    expect([justBefore, arrived]).toEqual([false, true])
  })

  test("reads a profiled host's budgets from the stand-in's headers as from a recording's", async () => {
    const allowList = createAllowList()
    allowList.allow("api.example.com", WINDOWED)
    const headers = { "x-ratelimit-remaining": "4999", "x-ratelimit-reset": "1796542102", "x-ratelimit-resource": "core" }
    const { standIn } = standingIn({ status: 200, headers })
    const http = new RecordedHttp([], { allowList, clock: new FakeClock(), logger: new MemoryLogger(), standIn })

    const before = http.rateLimit("api.example.com", "core")
    await http.fetch(ITEMS)

    expect(before).toEqual({ remaining: null, resetAt: null, retryAt: null })
    expect(http.rateLimit("api.example.com", "core")).toEqual({ remaining: 4999, resetAt: 1_796_542_102_000, retryAt: null })
  })

  test("asks the stand-in only for a request that no unused recording answers, whatever was asked before", async () => {
    const { standIn, handed } = standingIn({ status: 200, body: "answered" })
    const unreachable: UnreachableExchange = { request: { method: "GET", url: `${ITEMS}/9` }, response: "unreachable" }
    const http = behind(standIn, [get(ITEMS, "recorded"), get(`${ITEMS}/2`, "recorded too"), unreachable])

    expect(await (await http.fetch(`${ITEMS}?page=2`)).text()).toBe("answered")
    expect(await (await http.fetch(ITEMS)).text()).toBe("recorded")
    expect(await (await http.fetch(ITEMS)).text()).toBe("answered")
    expect(await (await http.fetch(`${ITEMS}/2`)).text()).toBe("recorded too")
    expect(await failureOf(http.fetch(`${ITEMS}/9`))).toMatchObject({ name: "TypeError", message: "fetch failed" })
    expect(handed.map(({ url }) => url)).toEqual([`${ITEMS}?page=2`, ITEMS])
    expect(() => http.assertAllUsed()).not.toThrow()
  })

  test("hands the stand-in the method, the address and the body of a request as it is sent", async () => {
    const { standIn, handed } = standingIn({ status: 200, body: "answered" })
    const http = behind(standIn)

    await http.fetch("https://API.example.com:443/v1/items?b=2&a=1", {
      method: "post",
      headers: { authorization: "Bearer made-up" },
      body: '{"query":"owners"}'
    })
    await http.fetch(new Request(`${ITEMS}/7`, { method: "PUT", body: "payload" }))
    await http.fetch(ITEMS)

    expect(handed.map(({ method, url, body }) => ({ method, url, body }))).toStrictEqual([
      { method: "POST", url: `${ITEMS}?b=2&a=1`, body: '{"query":"owners"}' },
      { method: "PUT", url: `${ITEMS}/7`, body: "payload" },
      { method: "GET", url: ITEMS, body: "" }
    ])
  })

  test("fails as unrecorded where the stand-in answers nothing, naming the method and the host alone, and keeps the request", async () => {
    const http = behind(() => undefined, [get(ITEMS, "recorded")])

    const failure = await failureOf(http.fetch(`${ITEMS}/secret-path?token=abc123`, { method: "post", body: "the launch" }))

    expect(failure).toBeInstanceOf(UnrecordedRequestError)
    expect(failure).toMatchObject({ message: "no unused recording answers POST api.example.com" })
    expect(http.requests.map(({ method, url }) => [method, url])).toEqual([["POST", `${ITEMS}/secret-path?token=abc123`]])
    expect(() => http.assertAllUsed()).toThrow("1 recordings were never requested: GET api.example.com")
  })

  test("never hands the stand-in a request that the allow-list refuses", async () => {
    const { standIn, handed } = standingIn({ status: 200, body: "answered" })
    const http = behind(standIn)

    await expect(http.fetch("https://unlisted.example.invalid/v1/items")).rejects.toThrow(HostNotAllowedError)
    await expect(http.fetch("http://api.example.com/v1/items")).rejects.toThrow(HostNotAllowedError)

    expect(handed).toEqual([])
    expect(http.requests).toEqual([])
  })

  test("plays the stand-in's answer back as it plays a recording: late on its clock, and with the limit it tells", async () => {
    const clock = new FakeClock(1_796_540_000_000)
    const http = behind(() => ({ status: 429, headers: { "retry-after": "30" }, body: "slow down", afterMs: 2_500 }), [], clock)
    let arrived = false

    const asking = http.fetch(ITEMS).then((response) => {
      arrived = true
      return response.text()
    })
    await clock.turn()
    clock.advance(2_499)
    await clock.turn()
    const justBefore = arrived
    clock.advance(1)

    expect(await asking).toBe("slow down")
    expect([justBefore, arrived]).toEqual([false, true])
    expect(http.rateLimit("api.example.com")).toEqual({ remaining: null, resetAt: null, retryAt: 1_796_540_032_500 })
  })

  test.each([
    ["a 304 with a text", { status: 304, body: "unchanged" }],
    ["a header no response can carry", { status: 200, headers: { "made up": "planted phrase" } }]
  ])("refuses an answer of %s as it refuses such a recording, by the request and the status alone", async (_label, response) => {
    const http = behind(() => response)

    const failure = await failureOf(http.fetch(ITEMS))

    expect(failure).toBeInstanceOf(KurokoError)
    expect(failure).toMatchObject({ message: `the answer for GET api.example.com cannot be played back: status ${response.status}` })
  })

  test("is what a test platform's HTTP double asks, after the platform's recordings", async () => {
    const platform = createTestPlatform({
      allowList: createAllowList(["api.example.com"]),
      recordings: [get(ITEMS, "recorded")],
      standIn: () => ({ status: 200, body: "answered" })
    })

    expect(await (await platform.http.fetch(ITEMS)).text()).toBe("recorded")
    expect(await (await platform.http.fetch(ITEMS)).text()).toBe("answered")
  })
})
