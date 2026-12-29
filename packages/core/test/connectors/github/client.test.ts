import { inspect } from "node:util"
import { describe, expect, test } from "vitest"
import { z } from "zod"
import { AuthFailedError, RateLimitedError, SecretNotHeldError } from "../../../src/connectors/errors"
import {
  budgetHold,
  GITHUB_API_VERSION,
  GITHUB_HOSTS,
  GITHUB_RATE_PROFILE,
  LONGEST_HOLD_MS,
  SHORTEST_HOLD_MS,
  type Ask
} from "../../../src/connectors/github/client"
import { STREAM_GONE } from "../../../src/connectors/github/streams"
import type { Reply } from "../../../src/connectors/transport"
import type { RecordedExchange, RecordedResponse } from "../../../src/testing/index"
import {
  API,
  askedOf,
  clientOf,
  failureOf,
  get,
  json,
  left,
  NEVER,
  NOW,
  platformOn,
  RESET,
  STAND_IN,
  TOKEN,
  turns,
  wordOf
} from "./scripted"

const ISSUES = "/repositories/7001/issues?state=all&sort=updated&direction=asc&per_page=100"
const COMMENTS = "/repositories/7001/issues/comments?sort=updated&direction=asc&per_page=100"
/** A stand-in's address that has a path of its own. */
const UNDER_PATH = `${STAND_IN}/github`
/** Who the made-up token acts as. */
const ME = { id: 4101, login: "mokafor" }
/** A made-up text, put where GitHub writes a sentence of its own: nothing of it may be repeated. */
const PLANTED = "juniper-kettle whistles at dawn"
/** What GitHub writes under a 403 that limits for a reason no header tells. */
const SECONDARY = "You have exceeded a secondary rate limit. Please wait a few minutes before you try again."

/** A reply written out, as `get` hands one back: these headers, and nothing else to tell. */
function replyWith(headers: Record<string, string>): Reply {
  return { status: 200, headers: new Headers(headers), body: "[]", limited: null }
}

/**
 * What a request for the issues comes to under each of `responses`, each answering a client of its own: the status of the
 * reply that is handed back, or the failure in a word.
 */
async function outcomes(responses: RecordedResponse[], ask?: Ask): Promise<unknown[]> {
  const ends: unknown[] = []
  for (const response of responses) {
    const client = clientOf(platformOn([get(ISSUES, response)]))
    ends.push(await client.get(ISSUES, NEVER, ask).then((reply) => reply.status, wordOf))
  }
  return ends
}

/** What `next` throws for a reply with this link header, in a word; undefined when it answers. */
function unreadLink(next: (reply: Reply) => string | null, link: string): unknown {
  try {
    next(replyWith({ link }))
    return undefined
  } catch (err) {
    return wordOf(err)
  }
}

describe("a request to GitHub", () => {
  test("sends a GET with GitHub's four headers and the token as a bearer", async () => {
    const platform = platformOn([get("/user", json(200, ME, { etag: 'W/"5f2a"' }))])

    const reply = await clientOf(platform).get("/user", NEVER)

    expect(platform.http.requests).toEqual([
      {
        method: "GET",
        url: "https://api.github.com/user",
        headers: {
          accept: "application/vnd.github+json",
          authorization: "Bearer made-up-token",
          "x-github-api-version": "2026-03-10",
          "user-agent": "kuroko"
        },
        body: "",
        signal: expect.any(AbortSignal)
      }
    ])
    // The reply comes back as GitHub sent it: its status, its headers, and its body as the text it is.
    expect([reply.status, reply.headers.get("etag"), reply.body, reply.limited]).toEqual([200, 'W/"5f2a"', JSON.stringify(ME), null])
    expect([GITHUB_HOSTS, GITHUB_API_VERSION]).toEqual([["api.github.com"], "2026-03-10"])
  })

  test("sends an ETag back as it was received, and no such header without one", async () => {
    const platform = platformOn([
      get(ISSUES, { status: 304, headers: { etag: 'W/"5f2a"' } }),
      get(ISSUES, { status: 304, headers: { etag: '"9c41"' } }),
      get(ISSUES, json(200, [])),
      get(ISSUES, json(200, []))
    ])
    const client = clientOf(platform)

    await client.get(ISSUES, NEVER, { reads: [200, 304], etag: 'W/"5f2a"' })
    await client.get(ISSUES, NEVER, { reads: [200, 304], etag: '"9c41"' })
    await client.get(ISSUES, NEVER, { etag: null })
    await client.get(ISSUES, NEVER)

    // A weak tag keeps its mark and each tag its quotes: GitHub compares what comes back with what it sent.
    expect(platform.http.requests.map((request) => request.headers["if-none-match"])).toEqual(['W/"5f2a"', '"9c41"', undefined, undefined])
    // It is one header more, beside the four every request has.
    expect(platform.http.requests.map((request) => Object.keys(request.headers).length)).toEqual([5, 5, 4, 4])
  })

  test("builds on the address it is given in place of GitHub's own, whatever slashes end it, and under its path when it has one", async () => {
    const built = [
      [STAND_IN, "http://localhost:4010/user"],
      [`${STAND_IN}/`, "http://localhost:4010/user"],
      [`${STAND_IN}///`, "http://localhost:4010/user"],
      [UNDER_PATH, "http://localhost:4010/github/user"],
      [`${UNDER_PATH}/`, "http://localhost:4010/github/user"],
      [`${UNDER_PATH}//`, "http://localhost:4010/github/user"]
    ] as const

    const asked: string[] = []
    for (const [baseUrl, url] of built) {
      // Only the stand-in's host is allowed here, and only this one address is answered: GitHub's own would be refused.
      const platform = platformOn([{ request: { method: "GET", url }, response: json(200, ME) }], baseUrl)
      await clientOf(platform, { baseUrl }).get("/user", NEVER)
      asked.push(...platform.http.requests.map((request) => request.url))
    }

    expect(asked).toEqual(built.map(([, url]) => url))
  })

  test("refuses a token with a space, a line break, a letter outside ASCII or nothing in it, and sends nothing", async () => {
    const none = [
      "made up token",
      " made-up-token",
      "made-up-token ",
      "made-up-token\n",
      "made-up\ntoken",
      "made-up-token\r\n",
      "\tmade-up-token",
      "made-up-tökën",
      "made-up-token\u00a0",
      "made-up-トークン",
      "made-up\u0000token",
      "made-up-token\u007f",
      " ",
      "\n",
      ""
    ]
    const platform = platformOn([])

    const failures: unknown[] = []
    for (const token of none)
      failures.push(await failureOf(clientOf(platform, { token: () => Promise.resolve(token) }).get("/user", NEVER)))

    expect(failures.map((failure) => failure instanceof AuthFailedError)).toEqual(none.map(() => true))
    expect(platform.http.requests).toEqual([])
    // Such a token is refused in Kuroko's own words: nothing of it is in what is thrown.
    expect(inspect(failures)).not.toContain("made-up")
  })

  test("takes a token of visible ASCII, from the first of its signs to the last", async () => {
    const taken = ["!", "~", "made_up.token-1/+=~!"]
    const platform = platformOn(taken.map(() => get("/user", json(200, ME))))

    for (const token of taken) await clientOf(platform, { token: () => Promise.resolve(token) }).get("/user", NEVER)

    // A space stands just before the first of them and a control character just after the last: both are refused above.
    expect(platform.http.requests.map((request) => request.headers.authorization)).toEqual([
      "Bearer !",
      "Bearer ~",
      "Bearer made_up.token-1/+=~!"
    ])
  })

  test("asks for the token before each request and passes on what that rejects with", async () => {
    const tokens = ["first-made-up-token", "second-made-up-token"]
    let handed = 0
    const platform = platformOn([get("/user", json(200, ME)), get("/user", json(200, ME))])
    const client = clientOf(platform, { token: () => Promise.resolve(tokens[handed++] ?? "") })

    await client.get("/user", NEVER)
    await client.get("/user", NEVER)

    // A token the user has replaced is the one the next request carries: none is kept from the request before.
    expect(platform.http.requests.map((request) => request.headers.authorization)).toEqual([
      "Bearer first-made-up-token",
      "Bearer second-made-up-token"
    ])
    expect(handed).toBe(2)

    // Nothing is sent while the token is still asked for.
    let hand: (token: string) => void = () => undefined
    const waiting = platformOn([get("/user", json(200, ME))])
    const asking = clientOf(waiting, { token: () => new Promise((resolve) => (hand = resolve)) }).get("/user", NEVER)
    await turns(waiting)
    expect(waiting.http.requests).toEqual([])
    hand(TOKEN)
    await asking
    expect(waiting.http.requests).toHaveLength(1)

    // That the core holds no token is no word of GitHub's on one: it is passed on as it is, and nothing is sent.
    const notHeld = new SecretNotHeldError("token")
    const unheld = platformOn([])
    expect(await failureOf(clientOf(unheld, { token: () => Promise.reject(notHeld) }).get("/user", NEVER))).toBe(notHeld)
    expect(unheld.http.requests).toEqual([])
  })

  test("throws the seam's limit with its time and its budget: a 403 with nothing left until its reset, one with retry-after until then", async () => {
    // Neither body says anything of a limit: the headers alone tell of it, by the profile GitHub's host is allowed with.
    const spent = { status: 403, headers: left(0), body: JSON.stringify({ message: PLANTED }) }
    const slowed = { status: 403, headers: { "retry-after": "30" }, body: "<html>slow down</html>" }
    const platform = platformOn([spent, slowed, spent, slowed, spent, slowed].map((response) => get(ISSUES, response)))
    const client = clientOf(platform)

    const failures = [
      await failureOf(client.get(ISSUES, NEVER)),
      await failureOf(client.get(ISSUES, NEVER)),
      // The seam's word stands before every reading of a status: where the caller reads a 403, and where the request is about one item.
      await failureOf(client.get(ISSUES, NEVER, { reads: [200, 403] })),
      await failureOf(client.get(ISSUES, NEVER, { reads: [200, 403] })),
      await failureOf(client.get(ISSUES, NEVER, { item: true })),
      await failureOf(client.get(ISSUES, NEVER, { item: true }))
    ]

    expect(failures.map((failure) => failure instanceof RateLimitedError)).toEqual([true, true, true, true, true, true])
    // A reset is in seconds, and names the budget it is of; a retry-after counts from the reply's arrival, and names none.
    const untilReset = { retryAt: 1_791_630_000_000, resource: "core" }
    const untilThen = { retryAt: NOW + 30_000, resource: null }
    expect(failures).toMatchObject([untilReset, untilThen, untilReset, untilThen, untilReset, untilThen])
    expect(GITHUB_RATE_PROFILE).toStrictEqual({
      budgets: [{ resource: null, remainingHeader: "x-ratelimit-remaining", resetHeader: "x-ratelimit-reset" }],
      resourceHeader: "x-ratelimit-resource",
      resetUnit: "seconds",
      limitedUntilReset: true
    })
    expect(inspect(failures)).not.toContain("juniper")
  })

  test("takes a 403 whose message says rate limit as a limit that names no time, also where a 403 has a reading", async () => {
    const messages = [SECONDARY, "API rate limit exceeded for user ID 4101.", "Rate Limit Exceeded", "SECONDARY RATE LIMIT"]
    // Most of the hour's budget is left, so no header tells of a limit: the message alone does.
    const limiting = messages.map((message) => json(403, { message, documentation_url: "https://docs.github.example/limits" }, left(4_000)))
    const asks: Array<Ask | undefined> = [undefined, { reads: [200, 403] }, { reads: [200, 301, 403, 404, 410] }, { item: true }]

    const ends: unknown[] = []
    for (const ask of asks) {
      const platform = platformOn(limiting.map((response) => get(ISSUES, response)))
      const client = clientOf(platform)
      for (const _ of limiting) ends.push(await failureOf(client.get(ISSUES, NEVER, ask)))
    }

    expect(ends.map((end) => end instanceof RateLimitedError)).toEqual(ends.map(() => true))
    expect(ends).toHaveLength(16)
    expect(ends).toMatchObject(ends.map(() => ({ retryAt: null, resource: null })))
    expect(inspect(ends)).not.toContain("exceeded")
  })

  test("takes any other 403 as a missing permission, and one whose body is no JSON too", async () => {
    const bodies = [
      JSON.stringify({ message: "Resource not accessible by personal access token" }),
      // Both words, and apart: only the two together are GitHub's for a limit.
      JSON.stringify({ message: "At any rate, this token is limited to public repositories" }),
      JSON.stringify({ message: "" }),
      // What says "rate limit" anywhere but in the message of such a body says nothing.
      "<html><body>403: the rate limit of this page</body></html>",
      "rate limit",
      JSON.stringify("rate limit"),
      JSON.stringify(["rate limit"]),
      JSON.stringify({ error: "rate limit" }),
      JSON.stringify({ message: ["rate limit"] }),
      JSON.stringify({ message: null }),
      JSON.stringify({ message: 429 }),
      "{}",
      "null",
      '{"message":"rate limit'
    ]

    expect(await outcomes(bodies.map((body) => ({ status: 403, body })))).toEqual(bodies.map(() => "forbidden"))
    // One with no body at all.
    expect(await outcomes([{ status: 403 }, { status: 403, headers: { "x-accepted-github-permissions": "issues=read" } }])).toEqual([
      "forbidden",
      "forbidden"
    ])
  })

  test("hands back a reply of a status the caller reads, a 304 with no body among them", async () => {
    const refusal = { status: 403, headers: { "x-accepted-github-permissions": "issues=read" }, body: JSON.stringify({ message: PLANTED }) }
    const platform = platformOn([
      get(ISSUES, { status: 304, headers: { etag: 'W/"5f2a"' } }),
      get(ISSUES, refusal),
      get(ISSUES, { status: 404, body: JSON.stringify({ message: "Not Found" }) })
    ])
    const client = clientOf(platform)

    const unchanged = await client.get(ISSUES, NEVER, { reads: [200, 304], etag: 'W/"5f2a"' })
    const refused = await client.get(ISSUES, NEVER, { reads: [200, 403] })
    const missing = await client.get(ISSUES, NEVER, { reads: [200, 301, 403, 404, 410] })

    expect([unchanged.status, unchanged.body, unchanged.headers.get("etag"), unchanged.limited]).toEqual([304, "", 'W/"5f2a"', null])
    // A refusal that is read comes back whole: the header that names the missing permission, and the body.
    expect([refused.status, refused.headers.get("x-accepted-github-permissions"), refused.body]).toEqual([403, "issues=read", refusal.body])
    expect([missing.status, missing.body]).toEqual([404, JSON.stringify({ message: "Not Found" })])
    // Each status of a set is read, and a 2xx comes back whether or not the caller named it.
    expect(
      await outcomes(
        [301, 403, 404, 410].map((status) => ({ status })),
        { reads: [200, 301, 403, 404, 410] }
      )
    ).toEqual([301, 403, 404, 410])
    expect(await outcomes([{ status: 200, body: "[]" }, { status: 201, body: "{}" }, { status: 204 }])).toEqual([200, 201, 204])
    expect(await outcomes([{ status: 200, body: "[]" }, { status: 204 }], { reads: [304] })).toEqual([200, 204])
  })

  test("says stream_gone for a status the caller says means that, and schema_drift at status for one nobody reads", async () => {
    const gone = [{ status: 301, headers: { location: `${API}/repositories/7002/issues` } }, { status: 404, body: "{}" }, { status: 410 }]
    const unread = [300, 302, 303, 304, 307, 308, 400, 402, 405, 406, 409, 415, 422, 451].map((status) => ({ status }))

    expect(await outcomes(gone, { meanings: STREAM_GONE })).toEqual(["stream_gone", "stream_gone", "stream_gone"])
    // Asked with no such word, the same three are replies nobody reads.
    expect(await outcomes(gone)).toEqual(["schema_drift at status", "schema_drift at status", "schema_drift at status"])
    expect(await outcomes(unread)).toEqual(unread.map(() => "schema_drift at status"))
    expect(await outcomes(unread, { meanings: STREAM_GONE })).toEqual(unread.map(() => "schema_drift at status"))
    // A 304 is read only by a caller that says so, and a status one caller reads is none another reads.
    expect(await outcomes([{ status: 304 }, { status: 404 }, { status: 422 }], { reads: [200] })).toEqual([
      "schema_drift at status",
      "schema_drift at status",
      "schema_drift at status"
    ])
    expect(await outcomes([{ status: 404 }, { status: 422 }], { reads: [200, 304] })).toEqual([
      "schema_drift at status",
      "schema_drift at status"
    ])
    // What a status says by itself stands whatever the caller says is gone.
    expect(
      await outcomes(
        [401, 403, 429, 500, 503].map((status) => ({ status })),
        { meanings: STREAM_GONE }
      )
    ).toEqual(["auth_failed", "forbidden", "rate_limited", "unavailable", "unavailable"])
  })

  test("hands back a status nobody reads when the request is about one item, and still throws a limit, a 401, a 403 and a 500 for it", async () => {
    const back = [400, 404, 451, 302, 301, 410, 422, 304, 409, 204, 200]
    const limits = [
      { status: 403, headers: left(0) },
      { status: 403, headers: { "retry-after": "30" } },
      json(403, { message: SECONDARY }),
      { status: 429 }
    ]

    // The caller tells a timeline that is gone from one that is unread, and an item that is deleted from one that is hidden.
    expect(
      await outcomes(
        back.map((status) => ({ status })),
        { item: true }
      )
    ).toEqual(back)
    expect(await outcomes(limits, { item: true })).toEqual(["rate_limited", "rate_limited", "rate_limited", "rate_limited"])
    expect(
      await outcomes(
        [401, 403, 500, 502, 503].map((status) => ({ status })),
        { item: true }
      )
    ).toEqual(["auth_failed", "forbidden", "unavailable", "unavailable", "unavailable"])
    // Only a request that says it is about one item is answered so.
    expect(
      await outcomes(
        [400, 404, 451, 302].map((status) => ({ status })),
        { item: false }
      )
    ).toEqual(["schema_drift at status", "schema_drift at status", "schema_drift at status", "schema_drift at status"])
  })

  test("takes a 502 that carries HTML as the source not answering", async () => {
    const html = "<html><body><h1>502 Bad Gateway</h1></body></html>"
    // Read first, a gateway's page would be a reply that does not fit, which stops a stream for a day in place of a minute.
    const failing = [
      { status: 502, body: html },
      { status: 500, body: html },
      { status: 503 },
      { status: 504, body: html },
      // The body of such a reply is not read at all: what it says of a limit is not GitHub's word on one.
      json(500, { message: SECONDARY }),
      json(599, { message: PLANTED })
    ]

    expect(await outcomes(failing)).toEqual(failing.map(() => "unavailable"))
    expect(await outcomes(failing, { reads: [200, 304], meanings: STREAM_GONE })).toEqual(failing.map(() => "unavailable"))
  })

  test("follows no redirect", async () => {
    const elsewhere = "/repositories/7002/issues/1"
    const moved = (status: number): RecordedResponse => ({ status, headers: { location: `${API}${elsewhere}` } })
    // The address a redirect names is answered here, so that a request for it would be seen and not refused.
    const platform = platformOn([
      ...[301, 302, 307, 308, 301].map((status) => get("/repositories/7001/issues/1", moved(status))),
      get(elsewhere, json(200, { number: 1 }))
    ])
    const client = clientOf(platform)

    const ends = [
      await client.get("/repositories/7001/issues/1", NEVER, { item: true }).then((reply) => reply.status, wordOf),
      await client.get("/repositories/7001/issues/1", NEVER, { item: true }).then((reply) => reply.status, wordOf),
      await client.get("/repositories/7001/issues/1", NEVER).then((reply) => reply.status, wordOf),
      await client.get("/repositories/7001/issues/1", NEVER, { reads: [200, 308] }).then((reply) => reply.status, wordOf),
      await client.get("/repositories/7001/issues/1", NEVER, { meanings: STREAM_GONE }).then((reply) => reply.status, wordOf)
    ]

    expect(ends).toEqual([301, 302, "schema_drift at status", 308, "stream_gone"])
    // One request each, whatever `location` says: an issue that moved is not read from where it went.
    expect(askedOf(platform)).toEqual(ends.map(() => "/repositories/7001/issues/1"))
  })

  test("ends with the reason its signal was aborted with, once the read is called off while GitHub has not answered", async () => {
    const platform = platformOn([get("/user", { ...json(200, ME), afterMs: 1_000 })])
    const read = new AbortController()
    const reason = new Error("the account was paused")

    const asking = failureOf(clientOf(platform).get("/user", read.signal))
    await turns(platform)
    const underWay = platform.http.requests.length
    read.abort(reason)

    expect(await asking).toBe(reason)
    expect(underWay).toBe(1)
    // A read that was called off before it asked sends nothing.
    expect(await failureOf(clientOf(platform).get("/user", read.signal))).toBe(reason)
    expect(platform.http.requests).toHaveLength(1)
  })

  test("finds the next page's path and query in a link header, whatever host it names, and none at a list's end", () => {
    const { next } = clientOf(platformOn([]))
    const after = `${ISSUES}&after=Y3Vyc29yOnYyOpK5MjAyNi0xMC0xMFQwOTowMjozMFo%3D`
    const paged = `${COMMENTS}&since=2026-10-10T09:02:30Z&page=3`
    const page = (number: number): string => `<${API}${COMMENTS}&page=${number}>`

    expect(next(replyWith({ link: `<${API}${after}>; rel="next"` }))).toBe(after)
    // The time in an address stays as GitHub wrote it, its colons too: a recorded request is found by its address as a text.
    expect(next(replyWith({ link: `<${API}${paged}>; rel="next", <${API}${COMMENTS}&page=9>; rel="last"` }))).toBe(paged)
    expect(
      next(replyWith({ link: `${page(1)}; rel="prev", ${page(3)}; rel="next", ${page(9)}; rel="last", ${page(1)}; rel="first"` }))
    ).toBe(`${COMMENTS}&page=3`)
    expect(next(replyWith({ link: `${page(9)}; rel="last", ${page(2)}; rel="next"` }))).toBe(`${COMMENTS}&page=2`)
    // Only the path and the query are taken: the host, the port and the scheme of a link lead nowhere.
    expect(
      next(replyWith({ link: `<https://elsewhere.example/repositories/7001/issues?page=2>; rel="next", <${API}/x>; rel="last"` }))
    ).toBe("/repositories/7001/issues?page=2")
    expect(next(replyWith({ link: `<http://127.0.0.1:9/repositories/7001/issues?page=2#top>; rel="next"` }))).toBe(
      "/repositories/7001/issues?page=2"
    )
    expect(next(replyWith({ link: `<${API}/repositories/7001/issues>; rel="next"` }))).toBe("/repositories/7001/issues")
    // The mark is read with or without its quotes, and whatever space stands around the semicolon before it.
    expect(next(replyWith({ link: `${page(2)};rel=next` }))).toBe(`${COMMENTS}&page=2`)
    expect(next(replyWith({ link: `${page(2)} ;  rel="next"` }))).toBe(`${COMMENTS}&page=2`)
    // No next page is named: the list ends here. The word in an address, or at the start of another mark, names none.
    const ended = [
      `${page(9)}; rel="last"`,
      `${page(1)}; rel="prev", ${page(1)}; rel="first"`,
      `<${API}${COMMENTS}&after=next>; rel="last"`,
      `${page(2)}; rel="nextmost"`,
      "no link at all",
      ""
    ]
    expect(ended.map((link) => next(replyWith({ link })))).toEqual([null, null, null, null, null, null])
    expect(next(replyWith({}))).toBeNull()
  })

  test("takes off the path of the address it was given from a link that carries it", async () => {
    const second = `${COMMENTS}&page=2`
    const platform = platformOn(
      [
        get(COMMENTS, json(200, [], { link: `<${UNDER_PATH}${second}>; rel="next", <${UNDER_PATH}${second}>; rel="last"` }), UNDER_PATH),
        get(second, json(200, []), UNDER_PATH)
      ],
      UNDER_PATH
    )
    const client = clientOf(platform, { baseUrl: UNDER_PATH })

    const first = await client.get(COMMENTS, NEVER)
    const next = client.next(first)
    const last = await client.get(next ?? "", NEVER)

    expect(next).toBe(second)
    // The second page is asked once, under the stand-in's own path and not under that path twice.
    expect(platform.http.requests.map((request) => request.url)).toEqual([
      "http://localhost:4010/github/repositories/7001/issues/comments?sort=updated&direction=asc&per_page=100",
      "http://localhost:4010/github/repositories/7001/issues/comments?sort=updated&direction=asc&per_page=100&page=2"
    ])
    expect(client.next(last)).toBeNull()
    // The path is the stand-in's however many slashes end its address, and a link on another host carries it as well.
    const slashed = clientOf(platformOn([], `${UNDER_PATH}//`), { baseUrl: `${UNDER_PATH}//` })
    expect(slashed.next(replyWith({ link: `<${UNDER_PATH}${second}>; rel="next"` }))).toBe(second)
    expect(slashed.next(replyWith({ link: `<https://elsewhere.example/github${second}>; rel="next"` }))).toBe(second)
  })

  test("takes a next link it cannot read, or one outside its address's path, as schema_drift at headers.link and not as the list's end", () => {
    const own = clientOf(platformOn([]))
    const under = clientOf(platformOn([], UNDER_PATH), { baseUrl: UNDER_PATH })
    const second = `${COMMENTS}&page=2`
    // No whole address: a path alone, nothing between the brackets, no brackets at all, and what no address can be.
    const unreadable = [
      `<${second}>; rel="next"`,
      '<>; rel="next"',
      'rel="next"',
      '<not an address>; rel="next"',
      '<mailto:mokafor@github.example>; rel="next"'
    ]
    // Whole addresses outside the stand-in's path: GitHub's own, the stand-in's root, and a path that only begins as its own does.
    const outside = [
      `<${API}${second}>; rel="next"`,
      `<${STAND_IN}${second}>; rel="next"`,
      `<${UNDER_PATH}>; rel="next"`,
      `<${UNDER_PATH}by${second}>; rel="next"`,
      `</github${second}>; rel="next"`
    ]

    // A list cut short would look whole, so a page that is said to follow and cannot be asked for ends the read.
    expect(unreadable.map((link) => unreadLink(own.next, link))).toEqual(unreadable.map(() => "schema_drift at headers.link"))
    expect(unreadable.map((link) => unreadLink(under.next, link))).toEqual(unreadable.map(() => "schema_drift at headers.link"))
    expect(outside.map((link) => unreadLink(under.next, link))).toEqual(outside.map(() => "schema_drift at headers.link"))
    // The same holds where a link that can be read stands beside the one that cannot.
    expect(unreadLink(own.next, `<${API}${second}>; rel="last", <>; rel="next"`)).toBe("schema_drift at headers.link")
  })

  test("holds once a reply leaves less than half its limit", () => {
    const held = (limit: string | null, remaining: string | null): string | null =>
      budgetHold(
        replyWith({
          ...(limit === null ? {} : { "x-ratelimit-limit": limit }),
          ...(remaining === null ? {} : { "x-ratelimit-remaining": remaining }),
          "x-ratelimit-reset": RESET
        }),
        NOW
      )
    const until = "2026-10-10T11:00:00.000Z"

    expect([held("5000", "2500"), held("5000", "2499")]).toEqual([null, until])
    // Half of an odd limit is no whole number: the last that goes on is the first above the half.
    expect([held("5001", "2501"), held("5001", "2500")]).toEqual([null, until])
    expect([held("5000", "5000"), held("5000", "0"), held("1", "1"), held("1", "0"), held("15000", "7499")]).toEqual([
      null,
      until,
      null,
      until,
      until
    ])
    // A reply that names no limit, or none that is a whole number, names no half of one; nothing is left of a limit of nought.
    expect([held(null, "1"), held("5000", null), held(null, null), held("0", "0")]).toEqual([null, null, null, null])
    expect(["many", "5e3", "5000.0", "-5000", "0x1388", "5000, 5000", ""].map((limit) => held(limit, "1"))).toEqual([
      null,
      null,
      null,
      null,
      null,
      null,
      null
    ])
    expect(["few", "1e0", "1.0", "-1", ""].map((remaining) => held("5000", remaining))).toEqual([null, null, null, null, null])
    // A number of fifteen digits is read, and one of sixteen is not: a number holds every one of the first exactly.
    expect([held("999999999999999", "499999999999999"), held("999999999999999", "500000000000000")]).toEqual([until, null])
    expect([held("1000000000000000", "1"), held("5000", "0000000000000001")]).toEqual([null, null])
  })

  test("holds until the reply's reset, no less than 60,000 ms and no more than 3,600,000 ms after the reply", () => {
    const held = (reset: string | null, now = NOW): string | null =>
      budgetHold(
        replyWith({
          "x-ratelimit-limit": "5000",
          "x-ratelimit-remaining": "2499",
          ...(reset === null ? {} : { "x-ratelimit-reset": reset })
        }),
        now
      )

    expect([SHORTEST_HOLD_MS, LONGEST_HOLD_MS]).toEqual([60_000, 3_600_000])
    // A reset a second short of the minute, at the minute, and a second past it.
    expect([held("1791626459"), held("1791626460"), held("1791626461")]).toEqual([
      "2026-10-10T10:01:00.000Z",
      "2026-10-10T10:01:00.000Z",
      "2026-10-10T10:01:01.000Z"
    ])
    // A reset a second short of the hour, at the hour, and a second past it.
    expect([held("1791629999"), held("1791630000"), held("1791630001")]).toEqual([
      "2026-10-10T10:59:59.000Z",
      "2026-10-10T11:00:00.000Z",
      "2026-10-10T11:00:00.000Z"
    ])
    // A reset that is past, absent or no whole number of fifteen digits at most waits the minute; one far off waits the hour.
    expect([held("0"), held("1791626400"), held(null), held("soon"), held("99999999999999999"), held("1791630000.5"), held("-1")]).toEqual(
      Array.from({ length: 7 }, () => "2026-10-10T10:01:00.000Z")
    )
    expect([held("999999999999999"), held("4102444800")]).toEqual(["2026-10-10T11:00:00.000Z", "2026-10-10T11:00:00.000Z"])
    // Both bounds are counted from the moment the reply came, to the millisecond.
    expect([held("0", NOW + 250), held("999999999999999", NOW + 250)]).toEqual(["2026-10-10T10:01:00.250Z", "2026-10-10T11:00:00.250Z"])
  })

  test("remembers the last reply's hold, and forgets it at a reply that leaves half or more", async () => {
    const platform = platformOn([
      get(ISSUES, json(200, [], left(2_499))),
      get(ISSUES, json(200, [], left(2_500))),
      get(ISSUES, { status: 304, headers: left(2_499) }),
      // A reply that names no budget asks for nothing.
      get(ISSUES, json(200, [])),
      get(ISSUES, { status: 403, headers: left(0) }),
      get(ISSUES, { status: 500, body: "<html>" }),
      get(ISSUES, { status: 404, headers: left(17) }),
      get(ISSUES, json(200, [], left(4_987)))
    ])
    const client = clientOf(platform)

    const holds: Array<string | null> = [client.holdUntil()]
    for (const ask of [{}, {}, { reads: [200, 304], etag: 'W/"5f2a"' }, {}, {}, {}, { item: true }, {}]) {
      await failureOf(client.get(ISSUES, NEVER, ask))
      holds.push(client.holdUntil())
    }

    const until = "2026-10-10T11:00:00.000Z"
    // Before any reply nothing holds; then each reply says, whether it was handed back or thrown.
    expect(holds).toEqual([null, until, null, until, null, until, null, until, null])
  })

  test("counts the hold from the moment the reply came, on its own clock", async () => {
    // The reset is long past, as on a Mac whose clock runs ahead of GitHub's: the hold is then the minute, from the reply.
    const late = {
      ...json(200, [], { "x-ratelimit-limit": "5000", "x-ratelimit-remaining": "2499", "x-ratelimit-reset": "0" }),
      afterMs: 1_250
    }
    const platform = platformOn([get(ISSUES, late)])
    const client = clientOf(platform)

    const asking = client.get(ISSUES, NEVER)
    await turns(platform)
    platform.clock.advance(1_250)
    await asking

    expect(client.holdUntil()).toBe("2026-10-10T10:01:01.250Z")
  })
})

describe("a query to GitHub", () => {
  const TEXT = "query($id: ID!) { node(id: $id) { id } }"
  const schema = z.object({ node: z.object({ id: z.string() }) })
  const DATA = { node: { id: "R_7001" } }

  /** The one address queries are posted to, with the reply played back for it. */
  function post(response: RecordedResponse, base = API): RecordedExchange {
    return { request: { method: "POST", url: `${base}/graphql` }, response }
  }

  /** What a query comes to under a reply: its data, or its failure in a word. */
  function answered(response: RecordedResponse): Promise<unknown> {
    return clientOf(platformOn([post(response)]))
      .query(TEXT, { id: "R_7001" }, schema, NEVER)
      .catch(wordOf)
  }

  test("posts its text and its variables as JSON with the headers of every request, and hands back its data alone", async () => {
    const platform = platformOn([post(json(200, { data: DATA, extensions: { cost: 1 } }))])

    expect(await clientOf(platform).query(TEXT, { id: "R_7001" }, schema, NEVER)).toEqual(DATA)

    expect(platform.http.requests).toMatchObject([
      {
        method: "POST",
        url: "https://api.github.com/graphql",
        headers: {
          accept: "application/vnd.github+json",
          authorization: "Bearer made-up-token",
          "content-type": "application/json",
          "user-agent": "kuroko"
        }
      }
    ])
    expect(JSON.parse(platform.http.requests[0]?.body ?? "")).toEqual({ query: TEXT, variables: { id: "R_7001" } })
  })

  test("is posted under the address given in place of GitHub's own", async () => {
    const platform = platformOn([post(json(200, { data: DATA }), UNDER_PATH)], UNDER_PATH)

    expect(await clientOf(platform, { baseUrl: UNDER_PATH }).query(TEXT, {}, schema, NEVER)).toEqual(DATA)
  })

  // GitHub answers 200 to a query that failed, and gives one word for why.
  test.each([
    ["RATE_LIMITED", "rate_limited"],
    ["RATE_LIMIT", "rate_limited"],
    ["FORBIDDEN", "forbidden"],
    ["INSUFFICIENT_SCOPES", "forbidden"],
    ["NOT_FOUND", "stream_gone"],
    ["SOMETHING_NEW", "unavailable"]
  ])("that failed with %s throws %s, also beside data", async (type, code) => {
    const errors = [{ type, message: PLANTED }]

    expect(await answered(json(200, { errors }))).toBe(code)
    expect(await answered(json(200, { data: DATA, errors }))).toBe(code)
  })

  test("that GitHub gave up on, with a message and no word, is one to ask again", async () => {
    expect(await answered(json(200, { errors: [{ message: PLANTED }] }))).toBe("unavailable")
  })

  test("throws what a GET of the same status does, and schema_drift for data that does not fit", async () => {
    const limited = { ...left(0), "x-ratelimit-resource": "graphql" }

    expect(await answered(json(401, { message: "Bad credentials" }))).toBe("auth_failed")
    expect(await answered(json(403, { message: "Resource not accessible by personal access token" }))).toBe("forbidden")
    expect(await answered(json(403, { message: SECONDARY }))).toBe("rate_limited")
    expect(await answered(json(403, { message: "" }, limited))).toBe("rate_limited")
    expect(await answered(json(502, {}))).toBe("unavailable")
    expect(await answered(json(200, { data: { node: null } }))).toBe("schema_drift at data.node")
  })

  test("sends nothing with a token that is none", async () => {
    const platform = platformOn([])
    const client = clientOf(platform, { token: () => Promise.resolve("two words") })

    expect(await client.query(TEXT, {}, schema, NEVER).catch(wordOf)).toBe("auth_failed")
    expect(platform.http.requests).toEqual([])
  })
})
