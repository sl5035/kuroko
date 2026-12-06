import { describe, expect, test } from "vitest"
import { UnavailableError } from "../../src/connectors/errors"
import { REQUEST_LIMIT_MS, send } from "../../src/connectors/transport"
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

/** What a promise rejects with, or undefined when it resolves. */
function failureOf(promise: Promise<unknown>): Promise<unknown> {
  return promise.then(
    () => undefined,
    (err: unknown) => err
  )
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
    expect(seams.http.requests).toEqual([
      { method: "GET", url: ITEMS, headers: { accept: "application/json" }, body: "" },
      { method: "POST", url: GRAPHQL, headers: { "content-type": "application/json", authorization: "made-up-token" }, body: query }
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
    expect(seams.http.requests).toEqual([{ method: "GET", url: ITEMS, headers: { "if-none-match": 'W/"a"' }, body: "" }])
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

    await expect(send(seams, { url: ITEMS, headers: { authorization: "made-up\ntoken" } }, NEVER)).rejects.toThrow(TypeError)
    await expect(send(seams, { url: "no address" }, NEVER)).rejects.toThrow(TypeError)
    expect(seams.http.requests).toEqual([])
    expect(clock.pendingTimers).toBe(0)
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
