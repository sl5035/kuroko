import { describe, expect, test } from "vitest"
import { KurokoError } from "../../src/platform/errors"
import { createAllowList, HostNotAllowedError, type RateProfile } from "../../src/platform/http"
import { FakeClock, MemoryLogger, RecordedHttp, UnrecordedRequestError, type RecordedExchange } from "../../src/testing/index"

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
        body: '{"a":1}'
      },
      { method: "GET", url: `${ITEMS}?page=2`, headers: {}, body: "" }
    ])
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
})
