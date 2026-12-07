import { inspect } from "node:util"
import { describe, expect, test } from "vitest"
import { z } from "zod"
import { ConnectorError, RateLimitedError, SchemaDriftError, SecretNotHeldError, UnavailableError } from "../../../src/connectors/errors"
import { PUBLISHED_POINTS_AN_HOUR, PUBLISHED_REQUESTS_AN_HOUR, type LinearClient } from "../../../src/connectors/linear/client"
import { QUERIES } from "../../../src/connectors/linear/queries"
import { viewerSchema } from "../../../src/connectors/linear/schemas"
import { REQUEST_LIMIT_MS } from "../../../src/connectors/transport"
import type { TestPlatform } from "../../../src/testing/index"
import { budgets, clientOf, failureOf, HOUR_MS, json, NEVER, NOW, platformOn, STAND_IN } from "./scripted"

/** A made-up text, put where Linear writes sentences of its own: nothing of it may be repeated. */
const PLANTED = "larkspur-ferry sails at nine"
/** A reply that left nothing of either budget. */
const SPENT = { requests: 0, complexity: 0 }
/** What a page of issues costs, in points. */
const PAGE_POINTS = 2_982

/** What `Viewer` answers for a key of a made-up workspace that shows one team. */
const VIEWER = {
  viewer: { id: "5b0e4d1c-0000-4000-8000-000000000101", name: "Ada Lindqvist" },
  teams: {
    nodes: [{ id: "5b0e4d1c-0000-4000-8000-0000000000e1", key: "ENG", name: "Engineering", visibility: "public" }],
    pageInfo: { hasNextPage: false, endCursor: "a-cursor-of-linear" }
  }
}

/** Asks who the key acts as: the query of these tests, unless one says another. */
function viewer(client: LinearClient, signal: AbortSignal = NEVER): Promise<z.output<typeof viewerSchema>> {
  return client.ask(QUERIES.Viewer, { after: null }, viewerSchema, signal)
}

/** What each of `count` requests for the viewer rejects with, sent one after another; undefined for one that is answered. */
async function failuresOf(client: LinearClient, count: number): Promise<unknown[]> {
  const failures: unknown[] = []
  for (let asked = 0; asked < count; asked++) failures.push(await failureOf(viewer(client)))
  return failures
}

/** The code of each typed error; what is none of them stays as it is, so that a comparison shows it. */
function codesOf(failures: unknown[]): unknown[] {
  return failures.map((failure) => (failure instanceof ConnectorError ? failure.code : failure))
}

/**
 * A body that tells one failure the way Linear writes an entry of `errors`: `extensions` holds the words it is told by, and
 * the planted text stands in both places where Linear puts a sentence. `data` is what the reply holds beside it.
 */
function failing(extensions: Record<string, unknown>, data?: unknown): unknown {
  const entry = { message: PLANTED, extensions: { ...extensions, userError: true, userPresentableMessage: PLANTED } }
  return { errors: [entry], ...(data === undefined ? {} : { data }) }
}

/** A client that has had one reply, which told of Linear's budgets by `headers`. */
async function toldBy(headers: Record<string, string>): Promise<LinearClient> {
  const client = clientOf(platformOn([json(200, { data: VIEWER }, headers)]))
  await viewer(client)
  return client
}

/** A client that has had no reply, as a call's is before its first request, on seams an earlier client's one reply told by `headers`. */
async function unansweredAfter(headers: Record<string, string>): Promise<{ platform: TestPlatform; client: LinearClient }> {
  const platform = platformOn([json(200, { data: VIEWER }, headers)])
  await viewer(clientOf(platform))
  return { platform, client: clientOf(platform) }
}

describe("asking Linear", () => {
  test("posts the query and its variables to Linear's one address, with the key as it is", async () => {
    const platform = platformOn([json(200, { data: VIEWER })])

    await viewer(clientOf(platform))

    expect(platform.http.requests).toEqual([
      {
        method: "POST",
        url: "https://api.linear.app/graphql",
        headers: { authorization: "made-up-key", "content-type": "application/json" },
        body: JSON.stringify({ query: QUERIES.Viewer.text, variables: { after: null } }),
        signal: expect.any(AbortSignal)
      }
    ])
  })

  test("asks a stand-in address in Linear's place, whether or not it ends in a slash", async () => {
    const asked: unknown[] = []
    for (const baseUrl of [STAND_IN, `${STAND_IN}/`]) {
      const platform = platformOn([json(200, { data: VIEWER })], baseUrl)
      const failure = await failureOf(viewer(clientOf(platform, { baseUrl })))
      asked.push(...platform.http.requests.map((request) => request.url), failure)
    }

    expect(asked).toEqual(["http://localhost:4010/graphql", undefined, "http://localhost:4010/graphql", undefined])
  })

  test("keeps the path of a stand-in address, less the slashes it ends in", async () => {
    const baseUrl = `${STAND_IN}/linear//`
    const platform = platformOn([json(200, { data: VIEWER })], baseUrl, `${STAND_IN}/linear/graphql`)

    const failure = await failureOf(viewer(clientOf(platform, { baseUrl })))

    expect(platform.http.requests.map((request) => request.url)).toEqual(["http://localhost:4010/linear/graphql"])
    expect(failure).toBeUndefined()
  })

  test("returns what the reply holds under data, and takes a member it did not ask for", async () => {
    const grown = {
      data: { ...VIEWER, viewer: { ...VIEWER.viewer, somethingNew: 1 }, somethingNew: 1 },
      extensions: { somethingNew: 1 }
    }
    const client = clientOf(platformOn([json(200, grown)]))

    expect(await viewer(client)).toEqual(VIEWER)
  })

  // Linear's reset is always an hour after the reply, while its budgets refill all the time: a limit lasts as long as it says itself.
  test("ends a 429 as rate_limited with the reply's arrival plus its retry-after, and the budget it left empty", async () => {
    const body = JSON.stringify(failing({ type: "ratelimited", code: "RATELIMITED" }))
    const client = clientOf(
      platformOn([
        { status: 429, headers: { "retry-after": "60", ...budgets({ requests: 0 }) }, body },
        { status: 429, headers: { "retry-after": "60", ...budgets({ complexity: 0 }) }, body },
        { status: 429, headers: { "retry-after": "60" }, body },
        { status: 429, headers: { "retry-after": "60" }, body: "<html>slow down</html>" }
      ])
    )

    const failures = await failuresOf(client, 4)

    expect(failures.map((failure) => failure instanceof RateLimitedError)).toEqual([true, true, true, true])
    expect(failures).toMatchObject([
      { retryAt: NOW + 60_000, resource: "requests" },
      { retryAt: NOW + 60_000, resource: "complexity" },
      { retryAt: NOW + 60_000, resource: null },
      { retryAt: NOW + 60_000, resource: null }
    ])
  })

  test("tells the seam where Linear says what is left of its two budgets, and that each reset is in milliseconds", async () => {
    const platform = platformOn([json(200, { data: VIEWER }, budgets({ requests: 2_480, complexity: 2_996_958 }))])

    await viewer(clientOf(platform))

    expect(platform.http.rateLimit("api.linear.app", "requests")).toEqual({ remaining: 2_480, resetAt: NOW + HOUR_MS, retryAt: null })
    expect(platform.http.rateLimit("api.linear.app", "complexity")).toEqual({
      remaining: 2_996_958,
      resetAt: NOW + HOUR_MS + 1,
      retryAt: null
    })
  })

  test("ends a limit told only in a body as rate_limited with no time", async () => {
    const client = clientOf(
      platformOn([
        json(200, failing({ type: "ratelimited", code: "RATELIMITED" })),
        json(400, failing({ type: "ratelimited", code: "RATELIMITED" })),
        json(200, failing({ type: "ratelimited" }))
      ])
    )

    const failures = await failuresOf(client, 3)

    expect(failures.map((failure) => failure instanceof RateLimitedError)).toEqual([true, true, true])
    expect(failures).toMatchObject([
      { retryAt: null, resource: null },
      { retryAt: null, resource: null },
      { retryAt: null, resource: null }
    ])
  })

  // `forbidden` is a value of `extensions.type` in the error map of Linear's SDK. No documented reply shows it, and none was
  // seen: the two replies that tell a key that may not read are made up from that word, and from a code written like the others.
  test("reads Linear's own words for a refused key, a key that may not read and a failure of its own", async () => {
    const client = clientOf(
      platformOn([
        json(401, failing({ type: "authentication error", code: "AUTHENTICATION_ERROR" })),
        { status: 401, body: "<html>sign in</html>" },
        json(200, failing({ code: "AUTHENTICATION_ERROR" })),
        json(200, failing({ type: "authentication error" })),
        json(200, failing({ type: "forbidden" })),
        json(200, failing({ code: "FORBIDDEN" })),
        { status: 403, body: "<html>not for this key</html>" },
        json(200, failing({ type: "internal error" })),
        json(200, failing({ type: "lock timeout" })),
        json(200, failing({ type: "network error" })),
        json(400, failing({ type: "bootstrap error" }))
      ])
    )

    expect(codesOf(await failuresOf(client, 11))).toEqual([
      "auth_failed",
      "auth_failed",
      "auth_failed",
      "auth_failed",
      "forbidden",
      "forbidden",
      "forbidden",
      "unavailable",
      "unavailable",
      "unavailable",
      "unavailable"
    ])
  })

  test("ends a query Linear's schema refuses as schema_drift, and never as an empty page", async () => {
    const emptyPage = { ...VIEWER, teams: { nodes: [], pageInfo: { hasNextPage: false, endCursor: null } } }
    const client = clientOf(
      platformOn([
        json(400, failing({ code: "GRAPHQL_VALIDATION_FAILED" })),
        json(200, failing({ type: "other", code: "SOMETHING_NEW" }, emptyPage))
      ])
    )

    expect(await failuresOf(client, 2)).toMatchObject([
      { code: "schema_drift", path: "errors.0.extensions.code" },
      { code: "schema_drift", path: "errors.0.extensions.code" }
    ])
  })

  test("reads the first entry of a reply's errors, and no other", async () => {
    const limit = { extensions: { code: "RATELIMITED" } }
    const unknown = { extensions: { code: "SOMETHING_NEW" } }
    const client = clientOf(platformOn([json(200, { errors: [limit, unknown, 7] }), json(200, { errors: [unknown, limit] })]))

    expect(await failuresOf(client, 2)).toMatchObject([
      { code: "rate_limited" },
      { code: "schema_drift", path: "errors.0.extensions.code" }
    ])
  })

  test.each<[string, unknown]>([
    ["has no extensions", { message: PLANTED }],
    ["has extensions that are no object", { extensions: "RATELIMITED" }],
    ["has extensions that tell no word", { extensions: {} }],
    ["tells its words as something other than text", { extensions: { code: 429, type: ["ratelimited"] } }],
    ["is no object", "RATELIMITED"],
    ["is null", null]
  ])("ends an entry of errors that %s as schema_drift at its code", async (_label, entry) => {
    const client = clientOf(platformOn([json(200, { errors: [entry], data: VIEWER })]))

    expect(await failureOf(viewer(client))).toMatchObject({ code: "schema_drift", path: "errors.0.extensions.code" })
  })

  // Linear tells a failure by a code and a type that agree. Where the two would not, the first of its rules that fits decides.
  test("takes a limit before a refusal, a refusal before a lacking permission, and that before a failure of Linear's own", async () => {
    const client = clientOf(
      platformOn([
        json(200, failing({ type: "ratelimited", code: "AUTHENTICATION_ERROR" })),
        json(200, failing({ type: "authentication error", code: "FORBIDDEN" })),
        json(200, failing({ type: "internal error", code: "FORBIDDEN" }))
      ])
    )

    expect(codesOf(await failuresOf(client, 3))).toEqual(["rate_limited", "auth_failed", "forbidden"])
  })

  test("reads what the body of any 2xx says of a failure, and of no 3xx", async () => {
    const refused = failing({ type: "authentication error", code: "AUTHENTICATION_ERROR" })
    const client = clientOf(platformOn([json(201, refused), json(299, refused), json(300, refused)]))

    expect(await failuresOf(client, 3)).toMatchObject([
      { code: "auth_failed" },
      { code: "auth_failed" },
      { code: "schema_drift", path: "status" }
    ])
  })

  test("takes an empty list of errors for none, in a reply that was answered", async () => {
    const client = clientOf(platformOn([json(200, { errors: [], data: VIEWER })]))

    expect(await viewer(client)).toEqual(VIEWER)
  })

  test("ends a 400 that tells no error as schema_drift at its status", async () => {
    const client = clientOf(platformOn([json(400, { errors: [] }), json(400, { data: VIEWER })]))

    expect(await failuresOf(client, 2)).toMatchObject([
      { code: "schema_drift", path: "status" },
      { code: "schema_drift", path: "status" }
    ])
  })

  test("ends a reply whose errors are no list as schema_drift there, whatever it holds beside them", async () => {
    const client = clientOf(platformOn([json(200, { errors: null, data: VIEWER }), json(400, { errors: PLANTED })]))

    expect(await failuresOf(client, 2)).toMatchObject([
      { code: "schema_drift", path: "errors" },
      { code: "schema_drift", path: "errors" }
    ])
  })

  // Read before its status, a gateway's page would be drift, which stops a stream for a day in place of a minute.
  test("takes a gateway's page for the source not answering", async () => {
    const client = clientOf(
      platformOn([
        { status: 502, headers: { "content-type": "text/html" }, body: "<html>bad gateway</html>" },
        json(503, failing({ type: "authentication error", code: "AUTHENTICATION_ERROR" }))
      ])
    )

    expect(codesOf(await failuresOf(client, 2))).toEqual(["unavailable", "unavailable"])
  })

  test("follows no redirect", async () => {
    const platform = platformOn([{ status: 302, headers: { location: "https://elsewhere.example/graphql" } }])

    const failure = await failureOf(viewer(clientOf(platform)))

    expect(failure).toMatchObject({ code: "schema_drift", path: "status" })
    expect(platform.http.requests).toHaveLength(1)
  })

  test("says where a reply did not fit, and never what it held", async () => {
    const platform = platformOn([
      { status: 200, body: `<html>${PLANTED}</html>` },
      { status: 400, body: PLANTED },
      json(200, { data: { ...VIEWER, viewer: { id: 7, name: PLANTED } } }),
      json(200, { data: PLANTED })
    ])

    const failures = await failuresOf(clientOf(platform), 4)

    expect(failures.map((failure) => (failure instanceof SchemaDriftError ? failure.path : failure))).toEqual([
      "(root)",
      "(root)",
      "data.viewer.id",
      "data"
    ])
    expect(inspect(failures)).not.toContain("larkspur")
    platform.logger.assertNoContent([PLANTED, "larkspur"])
    expect(platform.logger.records).toHaveLength(4)
  })

  test("repeats nothing a refusal said", async () => {
    const platform = platformOn([
      json(401, failing({ type: "authentication error", code: "AUTHENTICATION_ERROR" })),
      json(400, failing({ type: "ratelimited", code: "RATELIMITED" })),
      json(400, failing({ code: "GRAPHQL_VALIDATION_FAILED" })),
      json(200, failing({ type: "other", code: "SOMETHING_NEW" }))
    ])

    const failures = await failuresOf(clientOf(platform), 4)

    expect(codesOf(failures)).toEqual(["auth_failed", "rate_limited", "schema_drift", "schema_drift"])
    expect(inspect(failures)).not.toContain("larkspur")
    platform.logger.assertNoContent([PLANTED, "larkspur"])
    expect(platform.logger.records).toHaveLength(4)
  })

  test("passes on that no key is held", async () => {
    const platform = platformOn([json(200, { data: VIEWER })])
    const notHeld = new SecretNotHeldError("apiKey")
    const client = clientOf(platform, { apiKey: () => Promise.reject(notHeld) })

    expect(await failureOf(viewer(client))).toBe(notHeld)
    expect(platform.http.requests).toEqual([])
    expect(client.sent()).toBe(0)
  })

  test("is called off by its signal, with the signal's reason", async () => {
    const platform = platformOn([{ ...json(200, { data: VIEWER }), afterMs: 5_000 }])
    const client = clientOf(platform)
    const read = new AbortController()
    const reason = new Error("paused")

    const onTheWay = failureOf(viewer(client, read.signal))
    await platform.clock.turn()
    read.abort(reason)
    const neverSent = failureOf(viewer(client, read.signal))

    expect(await onTheWay).toBe(reason)
    expect(await neverSent).toBe(reason)
    expect(platform.http.requests).toHaveLength(1)
  })

  test("logs one line a request: the query's name, the status, its points and what Linear counted", async () => {
    const page = { data: {} }
    const platform = platformOn([
      json(200, page, { "x-complexity": "2998" }),
      json(200, page),
      json(200, page, { "x-complexity": "many" }),
      json(200, page, { "x-complexity": "2998.5" }),
      json(200, page, { "x-complexity": "999999999999999" }),
      json(200, page, { "x-complexity": "1000000000000000" }),
      json(401, failing({ type: "authentication error", code: "AUTHENTICATION_ERROR" }), { "x-complexity": "1" })
    ])
    const client = clientOf(platform)

    for (let asked = 0; asked < 6; asked++) await client.ask(QUERIES.Issues, {}, z.object({}), NEVER)
    await failureOf(viewer(client))

    const line = { level: "debug", scope: "linear", event: "request" }
    expect(platform.logger.records).toEqual([
      { ...line, fields: { query: "Issues", status: 200, points: 2982, complexity: 2998 } },
      { ...line, fields: { query: "Issues", status: 200, points: 2982, complexity: null } },
      { ...line, fields: { query: "Issues", status: 200, points: 2982, complexity: null } },
      { ...line, fields: { query: "Issues", status: 200, points: 2982, complexity: null } },
      { ...line, fields: { query: "Issues", status: 200, points: 2982, complexity: 999_999_999_999_999 } },
      { ...line, fields: { query: "Issues", status: 200, points: 2982, complexity: null } },
      { ...line, fields: { query: "Viewer", status: 401, points: 578, complexity: 1 } }
    ])
  })

  test("counts what it sent, and keeps the last reply", async () => {
    const date = "Sun, 06 Dec 2026 12:00:00 GMT"
    const refusal = JSON.stringify(failing({ type: "ratelimited", code: "RATELIMITED" }))
    const platform = platformOn([
      json(200, { data: VIEWER }),
      { status: 429, headers: { date, "retry-after": "60", ...budgets({ requests: 0 }) }, body: refusal },
      { ...json(200, { data: VIEWER }), afterMs: 60_000 }
    ])
    const client = clientOf(platform)
    const before = [client.sent(), client.lastReply()]

    const failures = await failuresOf(client, 2)
    const second = client.lastReply()
    const unanswered = failureOf(viewer(client))
    await platform.clock.turn()
    platform.clock.advance(REQUEST_LIMIT_MS)

    expect(before).toEqual([0, null])
    expect(codesOf(failures)).toEqual([undefined, "rate_limited"])
    expect([second?.status, second?.body, second?.headers.get("date")]).toEqual([429, refusal, date])
    expect(second?.limited).toEqual({ retryAt: NOW + 60_000, resource: "requests" })
    expect(await unanswered).toBeInstanceOf(UnavailableError)
    expect(client.sent()).toBe(3)
    expect(client.lastReply()).toBe(second)
  })
})

describe("the half of each budget that stays", () => {
  test("sends while half of the requests stay", async () => {
    const enough = await toldBy(budgets({ requests: 1_251 }))
    const short = await toldBy(budgets({ requests: 1_250 }))

    expect(enough.resumeAt(PAGE_POINTS)).toBeNull()
    expect(short.resumeAt(PAGE_POINTS)).toBe("2026-12-06T12:00:01.440Z")
  })

  test("sends while half of the points stay after the query's own", async () => {
    const enough = await toldBy(budgets({ complexity: 1_502_982 }))
    const short = await toldBy(budgets({ complexity: 1_502_981 }))

    expect(enough.resumeAt(PAGE_POINTS)).toBeNull()
    expect(short.resumeAt(PAGE_POINTS)).toBe("2026-12-06T12:00:00.002Z")
    expect(short.resumeAt(PAGE_POINTS - 1)).toBeNull()
  })

  // Of a page of issues the points need 1,803,579 ms and the requests 1,801,440. Of a query of 7 points, the points need 1,800,009.
  test("waits for the budget that needs longer", async () => {
    const client = await toldBy(budgets(SPENT))

    expect(client.resumeAt(PAGE_POINTS)).toBe("2026-12-06T12:30:03.579Z")
    expect(client.resumeAt(7)).toBe("2026-12-06T12:30:01.440Z")
  })

  // One point short of half of 6,000,000 is back in 0.6 ms, which is a wait of one millisecond.
  test("takes the limit Linear says, not one it assumes", async () => {
    const enough = await toldBy(budgets({ requests: 2_501 }, { requests: "5000" }))
    const short = await toldBy(budgets({ requests: 2_500 }, { requests: "5000" }))
    const enoughPoints = await toldBy(budgets({ complexity: 3_002_982 }, { complexity: "6000000" }))
    const shortOfPoints = await toldBy(budgets({ complexity: 3_002_981 }, { complexity: "6000000" }))

    expect(enough.resumeAt(PAGE_POINTS)).toBeNull()
    expect(short.resumeAt(PAGE_POINTS)).toBe("2026-12-06T12:00:00.720Z")
    expect(enoughPoints.resumeAt(PAGE_POINTS)).toBeNull()
    expect(shortOfPoints.resumeAt(PAGE_POINTS)).toBe("2026-12-06T12:00:00.001Z")
  })

  // A call's first request keeps the half too. Of 2,500 requests and 3,000,000 points with nothing left, the requests need
  // 1,801,440 ms, a page's points 1,803,579 and the points of a query of 7 need 1,800,009.
  test("holds a budget whose size no reply told it to Linear's published size, before its first reply and after one", async () => {
    // The sizes an earlier client was told are not this one's to know: of 5,000 and 6,000,000 the waits would be shorter.
    const { client: notYetAnswered } = await unansweredAfter(budgets(SPENT, { requests: "5000", complexity: "6000000" }))
    const toldNoSize = await toldBy(budgets(SPENT, null))
    const toldAWord = await toldBy(budgets(SPENT, { requests: "many", complexity: "many" }))

    expect([notYetAnswered, toldNoSize, toldAWord].map((client) => [client.resumeAt(PAGE_POINTS), client.resumeAt(7)])).toEqual(
      Array(3).fill(["2026-12-06T12:30:03.579Z", "2026-12-06T12:30:01.440Z"])
    )
  })

  test("holds the published sizes at 2,500 requests and 3,000,000 points, and keeps exactly half of each", async () => {
    const after = async (left: Partial<typeof SPENT>): Promise<string | null> =>
      (await unansweredAfter(budgets(left))).client.resumeAt(PAGE_POINTS)

    expect({ PUBLISHED_REQUESTS_AN_HOUR, PUBLISHED_POINTS_AN_HOUR }).toEqual({
      PUBLISHED_REQUESTS_AN_HOUR: 2_500,
      PUBLISHED_POINTS_AN_HOUR: 3_000_000
    })
    // The request that leaves exactly 1,250 goes, and the one that would leave 1,249 waits; so with 1,500,000 points.
    expect([await after({ requests: 1_251 }), await after({ requests: 1_250 })]).toEqual([null, "2026-12-06T12:00:01.440Z"])
    expect([await after({ complexity: 1_502_982 }), await after({ complexity: 1_502_981 })]).toEqual([null, "2026-12-06T12:00:00.002Z"])
  })

  // Of 5,000 requests with nothing left the requests need 1,800,720 ms, and of 6,000,000 points a page's points need 1,801,790.
  test("takes for each budget the size a reply told it over the published one", async () => {
    const toldOfRequests = await toldBy(budgets(SPENT, { requests: "5000", complexity: "many" }))
    const toldOfPoints = await toldBy(budgets(SPENT, { requests: "many", complexity: "6000000" }))

    // A query of 7 points waits for the requests, by the size that was told and by the published one.
    expect([toldOfRequests.resumeAt(7), toldOfPoints.resumeAt(7)]).toEqual(["2026-12-06T12:30:00.720Z", "2026-12-06T12:30:01.440Z"])
    // A page of issues waits for its points, by the published size and by the one that was told.
    expect([toldOfRequests.resumeAt(PAGE_POINTS), toldOfPoints.resumeAt(PAGE_POINTS)]).toEqual([
      "2026-12-06T12:30:03.579Z",
      "2026-12-06T12:30:01.790Z"
    ])
  })

  // Linear dates a reset an hour after the request it answers, so what the seam holds was said an hour before its reset. A
  // wait that began anew at every asking would never end for a call that is held: it sends nothing that could tell it better.
  test("counts the wait of a budget it was told no size of from when Linear said what is left, to the millisecond", async () => {
    const { platform, client } = await unansweredAfter(budgets({ requests: 1_250 }))

    // One request short of half is back 1,440 ms after the reply that said so.
    const times = [0, 1_439, 1].map((ms) => {
      platform.clock.advance(ms)
      return client.resumeAt(PAGE_POINTS)
    })

    expect(times).toEqual(["2026-12-06T12:00:01.440Z", "2026-12-06T12:00:01.440Z", null])
  })

  test("takes nothing off the wait while its clock stands before the hour that the reset names", async () => {
    // A reset an hour and a minute away: by it, what is left was said a minute after where this Mac's clock stands.
    const ahead = { ...budgets({ requests: 1_250 }), "x-ratelimit-requests-reset": String(NOW + HOUR_MS + 60_000) }
    const { platform, client } = await unansweredAfter(ahead)

    const times = [0, 59_999, 1, 1_439, 1].map((ms) => {
      platform.clock.advance(ms)
      return client.resumeAt(PAGE_POINTS)
    })

    // The whole 1,440 ms from each asking until the clock reaches that minute, and from that minute once it has.
    expect(times).toEqual([
      "2026-12-06T12:00:01.440Z",
      "2026-12-06T12:01:01.439Z",
      "2026-12-06T12:01:01.440Z",
      "2026-12-06T12:01:01.440Z",
      null
    ])
  })

  // Without a reset nothing says how old a remainder is: held to it, a call that asks nothing could never learn better.
  test("asks for no wait of what is left where the seam holds no reset for it, or knows nothing of the budget", async () => {
    const undated = { "x-ratelimit-requests-remaining": "0", "x-ratelimit-complexity-remaining": "0" }
    const sized = { "x-ratelimit-requests-limit": "2500", "x-ratelimit-complexity-limit": "3000000" }
    const { platform, client: afterUndated } = await unansweredAfter(undated)
    const { client: afterNothing } = await unansweredAfter({})
    const toldNoRemainder = await toldBy(sized)
    const toldASizeUndated = await toldBy({ ...undated, ...sized })

    expect(platform.http.rateLimit("api.linear.app", "requests")).toEqual({ remaining: 0, resetAt: null, retryAt: null })
    expect([afterUndated, afterNothing, toldNoRemainder].map((client) => client.resumeAt(PAGE_POINTS))).toEqual([null, null, null])
    // A client that a reply told a size is held by what is left, as ever: it asks the rule after replies of its own.
    expect(toldASizeUndated.resumeAt(PAGE_POINTS)).toBe("2026-12-06T12:30:03.579Z")
  })

  // A size of nought has no half to keep, and one of 400 digits is no number: a budget told either is held to its published
  // size. Of a budget of one request an hour, spending the one that is left leaves half a request too little for half an hour.
  test("takes a size of one, and none of nought or of more digits than a number holds", async () => {
    const one = await toldBy(budgets({ requests: 1 }, { requests: "1" }))
    const nought = await toldBy(budgets(SPENT, { requests: "0", complexity: "0" }))
    const endless = await toldBy(budgets(SPENT, { requests: "9".repeat(400), complexity: "9".repeat(400) }))

    expect(one.resumeAt(PAGE_POINTS)).toBe("2026-12-06T12:30:00.000Z")
    expect([nought.resumeAt(PAGE_POINTS), endless.resumeAt(PAGE_POINTS)]).toEqual(Array(2).fill("2026-12-06T12:30:03.579Z"))
  })

  // The four replies that tell no size each leave one request fewer than the one before, so that each wait says which size it
  // was worked out from: 5,000. Of the 2,500 that the last reply says, 1,251 left are enough; of 5,000 they would be 1,250 short.
  test("keeps the size it was told until a reply tells another", async () => {
    const told: Array<[left: number, size: string | null]> = [
      [5_000, "5000"],
      [2_500, null],
      [2_499, "many"],
      [2_498, "0"],
      [2_497, "9".repeat(400)],
      [1_251, "2500"]
    ]
    const replies = told.map(([requests, size]) => budgets({ requests }, size === null ? null : { requests: size }))
    const client = clientOf(platformOn(replies.map((headers) => json(200, { data: VIEWER }, headers))))

    const waits: Array<string | null> = []
    for (let asked = 0; asked < told.length; asked++) {
      await viewer(client)
      waits.push(client.resumeAt(PAGE_POINTS))
    }

    expect(waits).toEqual([
      null,
      "2026-12-06T12:00:00.720Z",
      "2026-12-06T12:00:01.440Z",
      "2026-12-06T12:00:02.160Z",
      "2026-12-06T12:00:02.880Z",
      null
    ])
  })

  // 724 requests short of half of 2,500. Divided before it is multiplied, 724 / 2,500 of an hour comes out a hair above 1,042,560 ms.
  test("adds no millisecond to a wait that is a whole number of them", async () => {
    const client = await toldBy(budgets({ requests: 527 }))

    expect(client.resumeAt(PAGE_POINTS)).toBe("2026-12-06T12:17:22.560Z")
  })

  test("counts the wait from the moment it is asked", async () => {
    const platform = platformOn([json(200, { data: VIEWER }, budgets({ requests: 1_250 }))])
    const client = clientOf(platform)
    await viewer(client)

    platform.clock.advance(10_000)

    expect(client.resumeAt(PAGE_POINTS)).toBe("2026-12-06T12:00:11.440Z")
  })

  test("asks about the host it sent to", async () => {
    const platform = platformOn([json(200, { data: VIEWER }, budgets({ requests: 1_250 }))], STAND_IN)
    const client = clientOf(platform, { baseUrl: STAND_IN })

    await viewer(client)

    expect(client.resumeAt(PAGE_POINTS)).toBe("2026-12-06T12:00:01.440Z")
    expect(platform.http.rateLimit("localhost:4010", "requests").remaining).toBe(1_250)
    expect(platform.http.rateLimit("api.linear.app", "requests").remaining).toBeNull()
  })
})
