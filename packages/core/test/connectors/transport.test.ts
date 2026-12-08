import { inspect } from "node:util"
import { describe, expect, test } from "vitest"
import { z } from "zod"
import {
  AuthFailedError,
  CONNECTOR_ERROR_CODES,
  CursorExpiredError,
  ForbiddenError,
  RateLimitedError,
  SchemaDriftError,
  StreamGoneError,
  UnavailableError,
  type ConnectorError
} from "../../src/connectors/errors"
import {
  jsonOrNothing,
  keptPath,
  readBody,
  readItems,
  replyError,
  REQUEST_LIMIT_MS,
  send,
  serverDate,
  type Reply,
  type SourceRequest,
  type StatusMeanings
} from "../../src/connectors/transport"
import { KurokoError } from "../../src/platform/errors"
import { createAllowList, HostNotAllowedError, type RateProfile } from "../../src/platform/http"
import {
  FakeClock,
  MemoryLogger,
  RecordedHttp,
  UnrecordedRequestError,
  type RecordedExchange,
  type RecordedResponse,
  type UnreachableExchange
} from "../../src/testing/index"
import { TimerCountingClock } from "../models/support"

const ITEMS = "https://api.example.com/v1/items"
const GRAPHQL = "http://localhost:4010/graphql"
/** 2026-12-06T06:53:20.000Z: where the clock of every test starts. */
const START = 1_796_540_000_000
/** A signal nothing aborts. */
const NEVER = new AbortController().signal
// One budget for each resource a response names, whole again when its window ends: a reset in seconds, which is waited for.
const WINDOWED: RateProfile = {
  budgets: [{ resource: null, remainingHeader: "x-ratelimit-remaining", resetHeader: "x-ratelimit-reset" }],
  resourceHeader: "x-ratelimit-resource",
  resetUnit: "seconds",
  limitedUntilReset: true
}
// No header tells of a budget: only what a refusal says of its own wait tells when to ask again.
const UNCOUNTED: RateProfile = { budgets: [], resourceHeader: null, resetUnit: "seconds", limitedUntilReset: false }

/**
 * What `send` is handed: a double that plays `exchanges` back, and the clock that its waits and a request's limit are on.
 * `profile` is what the replies of the two hosts these tests ask are read by; they have none when it is omitted.
 */
function playing(
  exchanges: Array<RecordedExchange | UnreachableExchange>,
  profile: RateProfile | null = null,
  clock = new FakeClock(START)
): { http: RecordedHttp; clock: FakeClock } {
  const allowList = createAllowList()
  for (const host of ["api.example.com", "localhost:4010"]) allowList.allow(host, profile)
  return { clock, http: new RecordedHttp(exchanges, { allowList, clock, logger: new MemoryLogger() }) }
}

/** The same, where every request is a GET of the items: each of `responses` answers one, in their order. */
function answering(responses: Array<RecordedResponse | "unreachable">, profile: RateProfile | null = null, clock = new FakeClock(START)) {
  const exchanges = responses.map((response) => ({ request: { method: "GET", url: ITEMS }, response }))
  return playing(exchanges, profile, clock)
}

/** The headers of a reply that leaves `remaining` of the budget `core`, which is whole again 2,102 seconds after START. */
function coreLeft(remaining: string): Record<string, string> {
  return { "x-ratelimit-remaining": remaining, "x-ratelimit-reset": "1796542102", "x-ratelimit-resource": "core" }
}

/** A reply written out, as `send` returns one that the seam did not tell as a limit. */
function reply(status: number, headers: Record<string, string> = {}, body = ""): Reply {
  return { status, headers: new Headers(headers), body, limited: null }
}

/** The typed error a scripted response stands for once `send` has brought it back from a host read by `profile`. */
async function errorOf(response: RecordedResponse, profile: RateProfile | null, meanings?: StatusMeanings): Promise<ConnectorError | null> {
  return replyError(await send(answering([response], profile), { url: ITEMS }, NEVER), meanings)
}

/** What a promise rejects with, or undefined when it resolves. */
function failureOf(promise: Promise<unknown>): Promise<unknown> {
  return promise.then(
    () => undefined,
    (err: unknown) => err
  )
}

/** What a call throws, or undefined when it returns. */
function thrownBy(call: () => unknown): unknown {
  try {
    call()
    return undefined
  } catch (err) {
    return err
  }
}

/** Whether a promise has resolved or rejected once the event loop has had its turn. */
async function settled(promise: Promise<unknown>, clock: FakeClock): Promise<boolean> {
  let done = false
  const mark = (): void => {
    done = true
  }
  void promise.then(mark, mark)
  await clock.turn()
  return done
}

/** A way for a request to end: what answers it, how many timers are pending a turn after it was sent, and what ends it. */
type Ending = [
  label: string,
  response: RecordedResponse | "unreachable",
  timers: number,
  end: (clock: FakeClock, read: AbortController) => void
]

describe("send", () => {
  test("gives one request 30,000 ms", () => {
    expect(REQUEST_LIMIT_MS).toBe(30_000)
  })

  test("sends the request as it was described, GET unless told otherwise, and returns the reply with its body read", async () => {
    const query = '{"query":"{ viewer { id } }"}'
    const seams = playing([
      { request: { method: "GET", url: ITEMS }, response: { status: 200, headers: { etag: '"v7"' }, body: '{"items":[1,2]}' } },
      { request: { method: "POST", url: GRAPHQL }, response: { status: 200, body: '{"data":{"viewer":{"id":"u1"}}}' } }
    ])

    const got = await send(seams, { url: ITEMS, headers: { accept: "application/json" } }, NEVER)
    const posted = await send(
      seams,
      { url: GRAPHQL, method: "POST", headers: { "content-type": "application/json", authorization: "made-up-token" }, body: query },
      NEVER
    )

    expect([got.status, got.headers.get("etag"), got.body, got.limited]).toEqual([200, '"v7"', '{"items":[1,2]}', null])
    expect([posted.status, posted.body, posted.limited]).toEqual([200, '{"data":{"viewer":{"id":"u1"}}}', null])
    const signal = expect.any(AbortSignal)
    expect(seams.http.requests).toEqual([
      { method: "GET", url: ITEMS, headers: { accept: "application/json" }, body: "", signal },
      { method: "POST", url: GRAPHQL, headers: { "content-type": "application/json", authorization: "made-up-token" }, body: query, signal }
    ])
  })

  // The transport adds no header of its own: this one is the runtime's, and a source would refuse a query sent so.
  test("a body sent with no content-type goes out as plain text", async () => {
    const seams = playing([
      { request: { method: "POST", url: GRAPHQL }, response: { status: 200, body: "{}" } },
      { request: { method: "GET", url: ITEMS }, response: { status: 200, body: "[]" } }
    ])

    await send(seams, { url: GRAPHQL, method: "POST", body: "{}" }, NEVER)
    await send(seams, { url: ITEMS }, NEVER)

    expect(seams.http.requests.map((request) => request.headers)).toEqual([{ "content-type": "text/plain;charset=UTF-8" }, {}])
  })

  test("returns a reply of any status: a redirect comes back as the 3xx it is", async () => {
    const seams = answering([{ status: 301, headers: { location: "https://elsewhere.example.com/v1/items" }, body: "moved" }])

    const reply = await send(seams, { url: ITEMS }, NEVER)

    expect([reply.status, reply.headers.get("location"), reply.body]).toEqual([301, "https://elsewhere.example.com/v1/items", "moved"])
    expect(seams.http.requests).toHaveLength(1)
  })

  test("returns an unchanged feed's 304 with an empty body and its headers", async () => {
    const seams = answering([{ status: 304, headers: { etag: 'W/"a"' }, body: "" }])

    const reply = await send(seams, { url: ITEMS, headers: { "if-none-match": 'W/"a"' } }, NEVER)

    expect([reply.status, reply.body, reply.headers.get("etag"), reply.limited]).toEqual([304, "", 'W/"a"', null])
    const signal = expect.any(AbortSignal)
    expect(seams.http.requests).toEqual([{ method: "GET", url: ITEMS, headers: { "if-none-match": 'W/"a"' }, body: "", signal }])
  })

  test("returns a reply that is whole 29,999 ms after the request began", async () => {
    const seams = answering([{ status: 200, body: "[]", afterMs: 10_000, bodyAfterMs: 19_999 }])

    const sending = send(seams, { url: ITEMS }, NEVER)
    await seams.clock.turn()
    seams.clock.advance(29_999)

    expect((await sending).body).toBe("[]")
  })

  test("cuts a request whose reply has not begun at 30,000 ms, and not at 29,999", async () => {
    const seams = answering([{ status: 200, body: "[]", afterMs: 60_000 }])

    const sending = failureOf(send(seams, { url: ITEMS }, NEVER))
    await seams.clock.turn()
    seams.clock.advance(29_999)
    const justBefore = await settled(sending, seams.clock)
    seams.clock.advance(1)
    const atTheLimit = await settled(sending, seams.clock)

    expect([justBefore, atTheLimit]).toEqual([false, true])
    expect(await sending).toBeInstanceOf(UnavailableError)
    expect(seams.http.requests).toHaveLength(1)
  })

  // The body would be whole 35,000 ms after the request began: the limit is counted from there, not from the status.
  test("cuts a request whose body is still on its way 30,000 ms after the request began", async () => {
    const seams = answering([{ status: 200, body: "[]", afterMs: 10_000, bodyAfterMs: 25_000 }])

    const sending = failureOf(send(seams, { url: ITEMS }, NEVER))
    await seams.clock.turn()
    seams.clock.advance(29_999)
    const justBefore = await settled(sending, seams.clock)
    seams.clock.advance(1)
    const atTheLimit = await settled(sending, seams.clock)

    expect([justBefore, atTheLimit]).toEqual([false, true])
    expect(await sending).toBeInstanceOf(UnavailableError)
  })

  test.each<[string, RecordedResponse]>([
    ["status", { status: 200, body: "[]", afterMs: 30_000 }],
    ["body", { status: 200, body: "[]", afterMs: 10_000, bodyAfterMs: 20_000 }]
  ])("cuts a reply whose %s is due at exactly 30,000 ms", async (_label, response) => {
    const seams = answering([response])

    const sending = failureOf(send(seams, { url: ITEMS }, NEVER))
    await seams.clock.turn()
    seams.clock.advance(29_999)
    const justBefore = await settled(sending, seams.clock)
    seams.clock.advance(1)
    const atTheLimit = await settled(sending, seams.clock)

    expect([justBefore, atTheLimit]).toEqual([false, true])
    expect(await sending).toBeInstanceOf(UnavailableError)
  })

  test("rejects with the signal's reason when the read is called off, on the way and before anything is sent", async () => {
    const seams = answering([{ status: 200, body: "never read", afterMs: 5_000 }])
    const read = new AbortController()
    const reason = new Error("paused")

    const sending = failureOf(send(seams, { url: ITEMS }, read.signal))
    await seams.clock.turn()
    seams.clock.advance(1_000)
    read.abort(reason)
    const onTheWay = await sending
    const neverSent = await failureOf(send(seams, { url: ITEMS }, read.signal))

    expect(onTheWay).toBe(reason)
    expect(neverSent).toBe(reason)
    expect(seams.http.requests).toHaveLength(1)
  })

  test("rejects with the signal's reason when the read is called off while the reply's body is on its way", async () => {
    const seams = answering([{ status: 200, body: "never read", bodyAfterMs: 5_000 }])
    const read = new AbortController()
    const reason = new Error("paused")

    const sending = failureOf(send(seams, { url: ITEMS }, read.signal))
    await seams.clock.turn()
    seams.clock.advance(1_000)
    read.abort(reason)

    expect(await sending).toBe(reason)
  })

  // The double plays a reply that has no wait whatever became of its request: the transport itself hands none of it back.
  test("rejects with the signal's reason when the read is called off and its reply comes all the same", async () => {
    const seams = answering([{ status: 200, body: "never handed back" }])
    const read = new AbortController()
    const reason = new Error("removed")

    const sending = failureOf(send(seams, { url: ITEMS }, read.signal))
    read.abort(reason)

    expect(await sending).toBe(reason)
    expect(seams.http.requests).toHaveLength(1)
  })

  // The body's wait is over when the call-off comes, so nothing but the transport is left to hear it.
  test("rejects with the signal's reason when the read is called off once the body is whole, before the reply is handed back", async () => {
    const seams = answering([{ status: 200, body: "never handed back", bodyAfterMs: 5_000 }])
    const read = new AbortController()
    const reason = new Error("removed")

    const sending = failureOf(send(seams, { url: ITEMS }, read.signal))
    await seams.clock.turn()
    seams.clock.advance(5_000)
    read.abort(reason)

    expect(await sending).toBe(reason)
  })

  test("tells a source that cannot be reached as unavailable", async () => {
    const seams = answering(["unreachable"])

    await expect(send(seams, { url: ITEMS }, NEVER)).rejects.toThrow(UnavailableError)
    expect(seams.http.requests).toHaveLength(1)
  })

  test("passes on the seam's refusal and a missing recording as they are", async () => {
    const seams = answering([])

    await expect(send(seams, { url: "https://other.example.com/v1/items" }, NEVER)).rejects.toThrow(HostNotAllowedError)
    await expect(send(seams, { url: ITEMS }, NEVER)).rejects.toThrow(UnrecordedRequestError)
  })

  test("fails before anything is sent for a request that cannot be written", async () => {
    const clock = new TimerCountingClock(START)
    const seams = answering([{ status: 200, body: "[]" }], null, clock)

    await expect(send(seams, { url: ITEMS, headers: { authorization: "made-up\ntoken" } }, NEVER)).rejects.toThrow(KurokoError)
    await expect(send(seams, { url: "no address" }, NEVER)).rejects.toThrow(KurokoError)
    expect(seams.http.requests).toEqual([])
    expect(clock.pendingTimers).toBe(0)
  })

  // What the runtime says of such a request quotes the header's value, which may be the credential, or the whole address.
  test.each<[string, SourceRequest, string]>([
    [
      "a header's value holds a line break",
      { url: ITEMS, headers: { authorization: "Bearer made-up-token\n0123456789" } },
      "made-up-token"
    ],
    ["its address is none", { url: "made-up words in place of an address" }, "made-up words"],
    [
      "its address holds a user name and a password",
      { url: "https://someone:made-up-password@api.example.com/v1/items" },
      "made-up-password"
    ]
  ])("quotes nothing of a request that cannot be written because %s", async (_label, request, planted) => {
    const failure = await failureOf(send(answering([]), request, NEVER))

    expect(failure).toBeInstanceOf(KurokoError)
    expect(failure instanceof Error ? [failure.message, failure.cause] : failure).toEqual([
      "the request cannot be written: its address, its method, a header or its body is not what a request can hold",
      undefined
    ])
    // Everything the error would show a log or a terminal: its message, where it was thrown, its cause and what else it carries.
    expect(inspect(failure)).not.toContain(planted)
  })

  test("times a limit from the arrival of the reply's status and headers, not from the end of its body", async () => {
    const seams = answering([{ status: 429, headers: { "retry-after": "37" }, afterMs: 250, bodyAfterMs: 5_000 }], UNCOUNTED)

    const sending = send(seams, { url: ITEMS }, NEVER)
    await seams.clock.turn()
    // The double reads its clock once the test next awaits, so the clock stops where the status and headers arrive.
    seams.clock.advance(250)
    await seams.clock.turn()
    seams.clock.advance(5_000)

    expect((await sending).limited).toEqual({ retryAt: 1_796_540_037_250, resource: null })
  })

  // While a reply is on its way two timers are pending: the request's limit, and the double's wait.
  test.each<Ending>([
    ["a reply that comes at once", { status: 200, body: "[]" }, 0, () => undefined],
    ["a cut before the reply began", { status: 200, afterMs: 60_000 }, 2, (clock) => clock.advance(30_000)],
    ["a call-off", { status: 200, afterMs: 60_000 }, 2, (_clock, read) => read.abort(new Error("paused"))],
    ["a source that cannot be reached", "unreachable", 0, () => undefined],
    ["a cut with the body on its way", { status: 200, body: "[]", bodyAfterMs: 60_000 }, 2, (clock) => clock.advance(30_000)]
  ])("leaves no timer behind after %s", async (_label, response, timers, end) => {
    const clock = new TimerCountingClock(START)
    const seams = answering([response], null, clock)
    const read = new AbortController()

    const sending = failureOf(send(seams, { url: ITEMS }, read.signal))
    await clock.turn()
    const onTheWay = clock.pendingTimers
    end(clock, read)
    await sending

    expect([onTheWay, clock.pendingTimers]).toEqual([timers, 0])
  })
})

describe("replyError", () => {
  test("tells each of the seven from a scripted reply", async () => {
    const refused = await errorOf({ status: 401 }, UNCOUNTED)
    const forbidden = await errorOf({ status: 403, headers: coreLeft("41") }, WINDOWED)
    const limited = await errorOf({ status: 429 }, UNCOUNTED)
    const down = await errorOf({ status: 500 }, UNCOUNTED)
    const expired = await errorOf({ status: 410 }, UNCOUNTED, { 410: "cursor_expired" })
    const drifted = await errorOf({ status: 404 }, UNCOUNTED)
    const gone = await errorOf({ status: 404 }, UNCOUNTED, { 404: "stream_gone" })

    expect([refused, forbidden, limited, down, expired, drifted, gone].map((error) => error?.code)).toEqual(CONNECTOR_ERROR_CODES)
    expect(refused).toBeInstanceOf(AuthFailedError)
    expect(forbidden).toBeInstanceOf(ForbiddenError)
    expect(limited).toBeInstanceOf(RateLimitedError)
    expect(limited).toMatchObject({ retryAt: null, resource: null })
    expect(down).toBeInstanceOf(UnavailableError)
    expect(expired).toBeInstanceOf(CursorExpiredError)
    expect(drifted).toBeInstanceOf(SchemaDriftError)
    expect(drifted).toMatchObject({ path: "status" })
    expect(gone).toBeInstanceOf(StreamGoneError)
  })

  test("tells a 403 that asks for a wait as rate_limited and not as forbidden", async () => {
    const error = await errorOf({ status: 403, headers: { ...coreLeft("41"), "retry-after": "60" } }, WINDOWED)

    expect(error).toMatchObject({ code: "rate_limited", retryAt: START + 60_000, resource: null })
  })

  test.each([403, 429])("carries the budget and the time of a %i that left nothing", async (status) => {
    const error = await errorOf({ status, headers: coreLeft("0") }, WINDOWED)

    expect(error).toMatchObject({ code: "rate_limited", retryAt: 1_796_542_102_000, resource: "core" })
  })

  // The seam gives no word on a reply of a host without a profile, and the transport reads no header for itself.
  test("tells a 429 of a host with no profile as rate_limited that names no time", async () => {
    const error = await errorOf({ status: 429, headers: { "retry-after": "30" } }, null)

    expect(error).toMatchObject({ code: "rate_limited", retryAt: null, resource: null })
  })

  test("holds a limit above what the connector says a status means", async () => {
    const meanings: StatusMeanings = { 403: "stream_gone" }

    const limiting = await errorOf({ status: 403, headers: coreLeft("0") }, WINDOWED, meanings)
    const leftSome = await errorOf({ status: 403, headers: coreLeft("41") }, WINDOWED, meanings)

    expect([limiting?.code, leftSome?.code]).toEqual(["rate_limited", "stream_gone"])
  })

  test.each([401, 403, 404, 500])("takes what the connector says a %i means before what the status says by itself", (status) => {
    expect(replyError(reply(status), { [status]: "cursor_expired" })).toBeInstanceOf(CursorExpiredError)
    expect(replyError(reply(status), { [status]: "stream_gone" })).toBeInstanceOf(StreamGoneError)
  })

  test("tells a 429 as rate_limited whatever the connector says it means", () => {
    expect(replyError(reply(429), { 429: "stream_gone" })).toMatchObject({ code: "rate_limited", retryAt: null, resource: null })
  })

  test.each([200, 204, 299])("answers null for a %i, as for every 2xx", (status) => {
    expect(replyError(reply(status))).toBeNull()
  })

  test.each([200, 204, 299])("answers null for a %i whatever the connector says it means", (status) => {
    expect(replyError(reply(status), { [status]: "cursor_expired" })).toBeNull()
    expect(replyError(reply(status), { [status]: "stream_gone" })).toBeNull()
  })

  test.each([199, 300, 302, 304, 400, 404, 410, 422, 499])(
    "tells a %i that nobody has a reading of as schema_drift at status",
    (status) => {
      expect(replyError(reply(status))).toMatchObject({ code: "schema_drift", path: "status" })
    }
  )

  test.each([500, 503, 599])("tells a %i as unavailable", (status) => {
    expect(replyError(reply(status))).toMatchObject({ code: "unavailable" })
  })

  test("says nothing of what the source sent", async () => {
    const phrase = "Tallybrook slips to March"
    const headers = { "x-ratelimit-remaining": "0", "x-ratelimit-resource": phrase, "retry-after": phrase, "x-note": phrase }
    const meanings: StatusMeanings = { 404: "stream_gone", 410: "cursor_expired" }

    const errors = await Promise.all(
      [301, 400, 401, 403, 404, 410, 429, 500].map((status) => errorOf({ status, headers, body: phrase }, WINDOWED, meanings))
    )

    expect(errors).not.toContain(null)
    expect(JSON.stringify(errors.map((error) => ({ ...error, message: error?.message })))).not.toContain("Tallybrook")
  })
})

describe("readBody and readItems", () => {
  const PAGE = z.object({ data: z.object({ nodes: z.array(z.unknown()), pageInfo: z.object({ hasNextPage: z.boolean() }) }) })
  const ITEM = z.object({ id: z.string(), title: z.string(), labels: z.record(z.string(), z.number()).optional() })
  // What a source that tells its failures in the body sends beside the data, or in its place.
  const ERRORS = z.object({ errors: z.array(z.object({ extensions: z.object({ code: z.string() }) })).optional() })

  test("reads a page by its schema and leaves its items to be read apart", () => {
    const untitled = { id: "b" }
    const labelled = { id: "c", title: "three", labels: { "Q3 budget (made up)": "plenty" } }
    const nodes = [{ id: "a", title: "one", extra: true }, untitled, labelled, 7, { id: "e", title: "five", labels: { bug: 2 } }]
    const body = JSON.stringify({ data: { nodes, pageInfo: { hasNextPage: false }, more: 1 } })

    const page = readBody(reply(200, {}, body), PAGE)
    const { items, misfits } = readItems(page.data.nodes, ITEM)

    expect(page).toEqual({ data: { nodes, pageInfo: { hasNextPage: false } } })
    expect(items).toEqual([
      { id: "a", title: "one" },
      { id: "e", title: "five", labels: { bug: 2 } }
    ])
    expect(misfits).toEqual([
      { index: 1, item: untitled, path: "title" },
      { index: 2, item: labelled, path: "labels.?" },
      { index: 3, item: 7, path: "(root)" }
    ])
  })

  test("one wrong page is schema_drift at the path that did not fit", () => {
    const wrongFlag = reply(200, {}, '{"data":{"nodes":[],"pageInfo":{"hasNextPage":"no"}}}')
    const wrongList = reply(200, {}, '{"data":{"nodes":"none","pageInfo":{"hasNextPage":false}}}')
    const wrongSecond = reply(200, {}, '{"errors":[{"extensions":{"code":"FORBIDDEN"}},{"extensions":{}}]}')

    expect(thrownBy(() => readBody(wrongFlag, PAGE))).toMatchObject({ code: "schema_drift", path: "data.pageInfo.hasNextPage" })
    expect(thrownBy(() => readBody(wrongList, PAGE))).toMatchObject({ code: "schema_drift", path: "data.nodes" })
    expect(thrownBy(() => readBody(wrongSecond, ERRORS))).toMatchObject({ code: "schema_drift", path: "errors.1.extensions.code" })
  })

  test("a page that is wrong in two places is told at the first of them, in the schema's order", () => {
    const wrongTwice = reply(200, {}, '{"data":{"pageInfo":{"hasNextPage":"no"},"nodes":"none"}}')

    expect(thrownBy(() => readBody(wrongTwice, PAGE))).toMatchObject({ code: "schema_drift", path: "data.nodes" })
  })

  test("a body that is no JSON is schema_drift at the root, whatever the schema would take", () => {
    const page = reply(200, {}, "<html>made-up words</html>")

    expect(thrownBy(() => readBody(page, z.unknown()))).toMatchObject({ code: "schema_drift", path: "(root)" })
    expect(thrownBy(() => readBody(reply(200), z.unknown()))).toMatchObject({ code: "schema_drift", path: "(root)" })
    expect(readBody(reply(200, {}, "null"), z.unknown())).toBeNull()
  })

  test("reads a reply's errors before its data", () => {
    const failed = reply(200, {}, '{"errors":[{"message":"made-up words","extensions":{"code":"RATELIMITED"}}],"data":null}')

    expect(readBody(failed, ERRORS)).toEqual({ errors: [{ extensions: { code: "RATELIMITED" } }] })
    expect(thrownBy(() => readBody(failed, PAGE))).toMatchObject({ code: "schema_drift", path: "data" })
  })

  // A gateway's failure carries a page of its own: read first, it would stop a stream for a day in place of a minute.
  test("a failure whose body is no JSON is told by its status, when the body is not read first", async () => {
    const seams = answering(
      [
        { status: 502, headers: { "content-type": "text/html" }, body: "<html>bad gateway</html>" },
        { status: 429, headers: { "retry-after": "37" }, body: "slow down" }
      ],
      UNCOUNTED
    )

    const gateway = await send(seams, { url: ITEMS }, NEVER)
    const refusal = await send(seams, { url: ITEMS }, NEVER)

    expect(replyError(gateway)).toMatchObject({ code: "unavailable" })
    expect(thrownBy(() => readBody(gateway, ERRORS))).toMatchObject({ code: "schema_drift", path: "(root)" })
    expect(replyError(refusal)).toMatchObject({ code: "rate_limited", retryAt: START + 37_000, resource: null })
  })

  test("puts nothing of the body into the error", () => {
    const phrase = "Tallybrook slips to March"
    const bodies = [
      `<html>${phrase}</html>`,
      JSON.stringify({ data: { nodes: phrase, pageInfo: { hasNextPage: false } } }),
      JSON.stringify({ data: { nodes: [], pageInfo: { hasNextPage: phrase } } })
    ]

    const drifts = bodies.map((body) => thrownBy(() => readBody(reply(200, {}, body), PAGE)))
    const { misfits } = readItems(
      [
        { id: "a", title: "one", labels: { [phrase]: phrase } },
        { id: "b", title: "two", labels: { Tallybrook: phrase } }
      ],
      ITEM
    )

    expect(drifts.map((drift) => (drift instanceof SchemaDriftError ? drift.path : drift))).toEqual([
      "(root)",
      "data.nodes",
      "data.pageInfo.hasNextPage"
    ])
    expect(drifts.map((drift) => (drift instanceof Error ? drift.message : drift)).join(" ")).not.toContain("Tallybrook")
    expect(misfits.map((misfit) => misfit.path)).toEqual(["labels.?", "labels.?"])
  })

  // The key of a map is a source's own text, and a path is logged: no key of a map is told, whatever word it is.
  test("tells every key of a map by a mark", () => {
    const longest = `k${"e".repeat(63)}`
    const keys = ["owner", "__typename", "r2", longest, "Q3 budget", "code-search", "2fast", "7", "", "a.b", `${longest}e`, "owner\n"]
    const counts = z.record(z.string(), z.number())

    expect(keys.map((key) => readItems([{ [key]: "many" }], counts).misfits[0]?.path)).toEqual(keys.map(() => "?"))
  })

  test.each<[string, z.ZodType, unknown, string]>([
    ["a map of numbers", z.object({ labels: z.record(z.string(), z.number()) }), { labels: { Tallybrook: "many" } }, "labels.?"],
    [
      "a map of objects",
      z.object({ fields: z.record(z.string(), z.object({ type: z.string() })) }),
      { fields: { Tallybrook: { type: 7 } } },
      "fields.?.type"
    ],
    [
      "a map of maps",
      z.record(z.string(), z.record(z.string(), z.object({ count: z.number() }))),
      { Tallybrook: { slips: { count: "many" } } },
      "?.?.count"
    ],
    [
      "a map whose keys are held to a form",
      z.object({ byId: z.record(z.string().regex(/^\d+$/), z.number()) }),
      { byId: { Tallybrook: 1 } },
      "byId.?"
    ],
    ["a map whose keys are of a list", z.record(z.enum(["open", "closed"]), z.number()), { open: "many", closed: 1 }, "?"],
    [
      "an object that takes other keys than its own",
      z.object({ id: z.string() }).catchall(z.object({ count: z.number() })),
      { id: "a", Tallybrook: { count: "many" } },
      "?.count"
    ],
    [
      "an object that takes other keys, among them a name every object answers to",
      z.object({ id: z.string() }).catchall(z.number()),
      { id: "a", toLocaleString: "many" },
      "?"
    ],
    [
      "a check of an object that names a key the object has not, and a place below it",
      z.object({ list: z.object({ nodes: z.array(z.string()) }).refine(() => false, { path: ["Tallybrook", 0] }) }),
      { list: { nodes: [] } },
      "list.?.?"
    ],
    [
      "a check of a list that names a key",
      z.object({ nodes: z.array(z.string()).refine(() => false, { path: ["Tallybrook"] }) }),
      { nodes: [] },
      "nodes.?"
    ],
    [
      "a check of a list with one schema for every place after the first, that names a key",
      z.object({ pair: z.tuple([z.string()], z.string()).refine(() => false, { path: ["Tallybrook"] }) }),
      { pair: ["made-up", "words"] },
      "pair.?"
    ]
  ])("tells no key but the schema's own: %s", (_label, schema, value, path) => {
    const drift = thrownBy(() => readBody(reply(200, {}, JSON.stringify(value)), schema))

    expect(drift).toMatchObject({ code: "schema_drift", path, message: `a reply did not fit its schema at ${path}` })
    expect(readItems([value], schema).misfits).toEqual([{ index: 0, item: value, path }])
  })

  // Whatever a schema wraps, joins or chooses among reads the same value, so the keys it names there are the schema's own.
  test.each<[string, z.ZodType, unknown, string]>([
    ["may be absent or null", z.object({ a: z.object({ b: z.string() }).nullish() }), { a: { b: 7 } }, "a.b"],
    ["has a default", z.object({ a: z.object({ b: z.string() }).default({ b: "none" }) }), { a: { b: 7 } }, "a.b"],
    [
      "is made into another value once it is read",
      z.object({ data: z.object({ comments: z.object({ nodes: z.array(z.unknown()) }) }).transform((data) => data.comments) }),
      { data: { comments: { nodes: "none" } } },
      "data.comments.nodes"
    ],
    [
      "is made ready before it is read",
      z.object({ a: z.preprocess((value) => value, z.object({ b: z.string() })) }),
      { a: { b: 7 } },
      "a.b"
    ],
    [
      "is one of several kinds, told apart by a key",
      z.object({
        who: z.discriminatedUnion("kind", [
          z.object({ kind: z.literal("user"), name: z.string() }),
          z.object({ kind: z.literal("team"), size: z.number() })
        ])
      }),
      { who: { kind: "user", name: 7 } },
      "who.name"
    ],
    [
      "is one of several kinds, told apart by a key, and not the first of them",
      z.object({
        who: z.discriminatedUnion("kind", [
          z.object({ kind: z.literal("user"), name: z.string() }),
          z.object({ kind: z.literal("team"), size: z.number() })
        ])
      }),
      { who: { kind: "team", size: "big" } },
      "who.size"
    ],
    [
      "is one of several kinds, in a member that each kind reads by a schema of its own",
      z.object({
        event: z.discriminatedUnion("kind", [
          z.object({ kind: z.literal("issue"), data: z.object({ title: z.string() }) }),
          z.object({ kind: z.literal("comment"), data: z.object({ body: z.string() }) }),
          z.object({ kind: z.literal("label"), data: z.object({ name: z.string() }) })
        ])
      }),
      { event: { kind: "comment", data: { body: 7 } } },
      "event.data.body"
    ],
    [
      "is one of several kinds, of which the others take any key",
      z.object({
        who: z.discriminatedUnion("kind", [
          z.looseObject({ kind: z.literal("bot") }),
          z.object({ kind: z.literal("user"), name: z.string() }),
          z.looseObject({ kind: z.literal("team") })
        ])
      }),
      { who: { kind: "user", name: 7 } },
      "who.name"
    ],
    [
      "is read by two schemas at once, in what the first names",
      z.object({ who: z.intersection(z.object({ name: z.string() }), z.object({ size: z.number() })) }),
      { who: { name: 7, size: 3 } },
      "who.name"
    ],
    [
      "is read by two schemas at once, in what the second names",
      z.object({ who: z.intersection(z.object({ name: z.string() }), z.object({ size: z.number() })) }),
      { who: { name: "made-up", size: "big" } },
      "who.size"
    ],
    [
      "is a list with a schema for each place",
      z.object({ pair: z.tuple([z.string(), z.object({ size: z.number() })]) }),
      { pair: ["made-up", { size: "big" }] },
      "pair.1.size"
    ],
    [
      "is a list with one schema for every place after the first",
      z.object({ sizes: z.tuple([z.string()], z.object({ size: z.number() })) }),
      { sizes: ["made-up", { size: 3 }, { size: "big" }] },
      "sizes.2.size"
    ],
    [
      "is in the first place of a list with one schema for every place after it",
      z.object({ sizes: z.tuple([z.object({ name: z.string() })], z.object({ size: z.number() })) }),
      { sizes: [{ name: 7 }, { size: 3 }] },
      "sizes.0.name"
    ],
    [
      "is read by a schema that is made when first needed",
      z.object({ tree: z.lazy(() => z.object({ leaf: z.string() })) }),
      { tree: { leaf: 7 } },
      "tree.leaf"
    ]
  ])("tells a key the schema names where its value %s", (_label, schema, value, path) => {
    expect(thrownBy(() => readBody(reply(200, {}, JSON.stringify(value)), schema))).toMatchObject({ code: "schema_drift", path })
    expect(readItems([value], schema).misfits.map((misfit) => misfit.path)).toEqual([path])
  })

  // A path's parts are joined by dots and it is logged: of the schema's own keys, only a plain name of 64 characters at most is told.
  test("tells a key the schema names by its name only where that is a plain name, and else by a mark", () => {
    const longest = `k${"e".repeat(63)}`
    const pathFor = (key: string): string | undefined => readItems([{}], z.object({ [key]: z.number() })).misfits[0]?.path

    expect(["owner", "__typename", "r2", longest].map(pathFor)).toEqual(["owner", "__typename", "r2", longest])
    expect(["Q3 budget", "code-search", "2fast", "7", "", "a.b", `${longest}e`, "owner\n"].map(pathFor)).toEqual(Array(8).fill("?"))
  })
})

describe("serverDate", () => {
  test("reads the source's own time from its date header", () => {
    expect(serverDate(reply(200, { date: "Sun, 06 Dec 2026 03:40:07 GMT" }))).toBe("2026-12-06T03:40:07.000Z")
  })

  test.each<[string, Record<string, string>]>([
    ["no date", {}],
    ["a date in another form", { date: "2026-12-06T03:40:07Z" }],
    ["a date that does not exist", { date: "Sun, 99 Dec 2026 03:40:07 GMT" }],
    ["an empty date", { date: "" }]
  ])("a reply with %s is schema_drift at headers.date", (_label, headers) => {
    expect(thrownBy(() => serverDate(reply(200, headers)))).toMatchObject({ code: "schema_drift", path: "headers.date" })
  })
})

describe("jsonOrNothing", () => {
  test("reads a text that is JSON, and gives undefined, which no JSON text gives, for one that is not", () => {
    expect(["null", "0", `"words"`, `{"events":[],"nextPageToken":"made-up"}`].map((text) => jsonOrNothing(text))).toEqual([
      null,
      0,
      "words",
      { events: [], nextPageToken: "made-up" }
    ])
    expect(["", "undefined", "{", "made-up words that are no JSON"].map((text) => jsonOrNothing(text))).toEqual(Array(4).fill(undefined))
  })
})

describe("keptPath", () => {
  const longest = `k${"e".repeat(63)}`

  test.each(["(root)", "status", "headers.date", "data.issues.nodes.3.title", "?", "data.?.0.__typename", "0", `${longest}.4294967294`])(
    "keeps %s, which has the form a misfit's path is written in",
    (path) => {
      expect(keptPath(path)).toBe(path)
    }
  )

  // A path is logged, and an error carries one by its thrower's word alone: anything a source could have written is no path.
  test.each([
    ["a value behind the path", "data.issues.nodes.0.title: Zebrafinch quorum meets in the vault"],
    ["words", "the launch codes"],
    ["a key that is no plain name", "data.code-search"],
    ["a key of 65 characters", `data.${longest}e`],
    ["a position of 11 digits", "data.nodes.42949672940"],
    ["a part that is empty", "data..title"],
    ["a dot at its end", "data."],
    ["nothing", ""],
    ["the root's name inside a path", "data.(root)"],
    ["a line break at its end", "data.title\n"]
  ])("keeps nothing of %s", (_what, path) => {
    expect(keptPath(path)).toBeNull()
  })

  test("keeps each path readBody tells: the root, a key under a position, and the mark that stands for a key of a map", () => {
    const page = z.object({ nodes: z.array(z.object({ id: z.string() })), labels: z.record(z.string(), z.number()) })
    const told = [
      thrownBy(() => readBody(reply(200, {}, "no JSON"), page)),
      thrownBy(() => readBody(reply(200, {}, JSON.stringify({ nodes: [{ id: "a" }, {}], labels: {} })), page)),
      thrownBy(() => readBody(reply(200, {}, JSON.stringify({ nodes: [], labels: { "Q3 budget": "high" } })), page))
    ].map((failure) => (failure instanceof SchemaDriftError ? failure.path : ""))

    expect(told).toEqual(["(root)", "nodes.1.id", "labels.?"])
    expect(told.map(keptPath)).toEqual(told)
  })
})
