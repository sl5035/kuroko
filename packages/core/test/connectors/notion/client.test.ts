import { inspect } from "node:util"
import { describe, expect, test } from "vitest"
import { AuthFailedError, RateLimitedError, SecretNotHeldError } from "../../../src/connectors/errors"
import {
  NOTION_HOSTS,
  NOTION_RATE_PROFILE,
  NOTION_READS,
  NOTION_VERSION,
  readOf,
  RefusedRequestError,
  type Ask
} from "../../../src/connectors/notion/client"
import { REQUEST_LIMIT_MS } from "../../../src/connectors/transport"
import type { RecordedResponse } from "../../../src/testing/index"
import {
  blockReply,
  clientOf,
  dashed,
  dataSourceReply,
  errorReply,
  failureOf,
  get,
  HANDBOOK,
  json,
  listReply,
  markdownReply,
  MAYA,
  meReply,
  NEVER,
  NOW,
  pageReply,
  personReply,
  platformOn,
  post,
  RELEASE,
  ROADMAP,
  ROADMAP_ROWS,
  TOGGLE,
  TOKEN,
  turns,
  underPage,
  wordOf
} from "./support"

/** The handbook's page, which most requests of these tests ask for. */
const HANDBOOK_PAGE = `/v1/pages/${HANDBOOK}`
/** What Notion answers for a page the token cannot see, or that is gone. */
const NOT_FOUND = `Could not find page with ID: ${dashed(HANDBOOK)}. Make sure the relevant pages are shared with your connection.`
/** What a request that is none of the eight reads is refused with, whatever it was: nothing of it is in the words. */
const REFUSAL = "a request that is none of the eight reads of Notion was refused before it was sent"
// The bodies of the two POSTs as the connector writes them. Their members are in no alphabetical order: they leave as written.
const SEARCH = {
  filter: { property: "object", value: "page" },
  sort: { timestamp: "last_edited_time", direction: "descending" },
  page_size: 100
}
const ROWS = { sorts: [{ timestamp: "created_time", direction: "ascending" }], archive_status: "all", result_type: "page", page_size: 100 }

/** Each of the eight reads as the connector makes it: its method, its path, and what goes with it. */
const EIGHT: ReadonlyArray<{ method: string; path: string; ask?: Ask }> = [
  { method: "GET", path: "/v1/users/me" },
  { method: "GET", path: `/v1/users/${MAYA}` },
  { method: "POST", path: "/v1/search", ask: { body: SEARCH } },
  { method: "GET", path: `/v1/data_sources/${ROADMAP_ROWS}` },
  { method: "POST", path: `/v1/data_sources/${ROADMAP_ROWS}/query`, ask: { body: ROWS } },
  { method: "GET", path: HANDBOOK_PAGE },
  { method: "GET", path: `${HANDBOOK_PAGE}/markdown`, ask: { query: "markdown_version=v2" } },
  { method: "GET", path: `/v1/blocks/${TOGGLE}` }
]

/** Notion's writes, its reads the connector never makes, and requests that are nearly one of the eight. */
const OTHERS: ReadonlyArray<readonly [method: string, path: string]> = [
  ["PATCH", HANDBOOK_PAGE],
  ["POST", "/v1/pages"],
  ["PATCH", `${HANDBOOK_PAGE}/markdown`],
  ["DELETE", `/v1/blocks/${TOGGLE}`],
  ["PATCH", `/v1/blocks/${TOGGLE}`],
  ["PATCH", `/v1/blocks/${TOGGLE}/children`],
  ["GET", `/v1/blocks/${TOGGLE}/children`],
  ["POST", "/v1/comments"],
  ["GET", "/v1/comments"],
  ["GET", "/v1/users"],
  ["GET", `/v1/databases/${ROADMAP}`],
  ["POST", "/v1/databases"],
  ["POST", `/v1/databases/${ROADMAP}/query`],
  ["POST", "/v1/data_sources"],
  ["PATCH", `/v1/data_sources/${ROADMAP_ROWS}`],
  ["POST", "/v1/file_uploads"],
  ["GET", "/v1/search"],
  ["POST", "/v1/users/me"],
  ["get", "/v1/users/me"],
  ["GET", `/v1/pages/${HANDBOOK.slice(1)}`],
  ["GET", `/v1/pages/${dashed(HANDBOOK)}`],
  ["GET", `${HANDBOOK_PAGE}/markdown/x`],
  ["GET", `${HANDBOOK_PAGE}/../${RELEASE}`],
  ["GET", "/v1/search/"],
  ["GET", "//v1/users/me"],
  ["GET", "/v1/users/me/"]
]

/** A token function that hands out the made-up token and counts how often it was asked. */
function countingToken(): { token(): Promise<string>; calls(): number } {
  let calls = 0
  return {
    token: () => {
      calls += 1
      return Promise.resolve(TOKEN)
    },
    calls: () => calls
  }
}

/**
 * What a request for the handbook's page comes to under each of `responses`, each answering a client of its own: the status of
 * the reply that is handed back, or the failure in a word.
 */
async function outcomes(responses: RecordedResponse[], ask?: Ask): Promise<unknown[]> {
  const ends: unknown[] = []
  for (const response of responses) {
    const client = clientOf(platformOn([get(HANDBOOK_PAGE, response)]))
    ends.push(await client.ask("GET", HANDBOOK_PAGE, NEVER, ask).then((reply) => reply.status, wordOf))
  }
  return ends
}

describe("a request to Notion", () => {
  test("sends each of the eight reads, naming version 2026-12-01 and the token as a bearer", async () => {
    const platform = platformOn([
      get("/v1/users/me", json(200, meReply("person"))),
      get(`/v1/users/${MAYA}`, json(200, personReply(MAYA, "Maya Okafor", "maya.okafor@example.test"))),
      post("/v1/search", json(200, listReply([]))),
      get(`/v1/data_sources/${ROADMAP_ROWS}`, json(200, dataSourceReply(ROADMAP_ROWS, ROADMAP, underPage(HANDBOOK)))),
      post(`/v1/data_sources/${ROADMAP_ROWS}/query`, json(200, listReply([]))),
      get(HANDBOOK_PAGE, json(200, pageReply(HANDBOOK, "Engineering handbook", { type: "workspace", workspace: true }))),
      get(`${HANDBOOK_PAGE}/markdown?markdown_version=v2`, json(200, markdownReply(HANDBOOK, "Welcome to the handbook."))),
      get(`/v1/blocks/${TOGGLE}`, json(200, blockReply(TOGGLE, underPage(HANDBOOK))))
    ])
    const counted = countingToken()
    const client = clientOf(platform, { token: counted.token })

    const statuses: number[] = []
    for (const { method, path, ask } of EIGHT) statuses.push((await client.ask(method, path, NEVER, ask)).status)

    const read = { authorization: "Bearer made-up-token", "notion-version": "2026-12-01" }
    // A POST says that its body is JSON: without the type, a text would leave as plain text.
    const posted = { ...read, "content-type": "application/json" }
    const signal = expect.any(AbortSignal)
    expect(platform.http.requests).toEqual([
      { method: "GET", url: "https://api.notion.com/v1/users/me", headers: read, body: "", signal },
      { method: "GET", url: `https://api.notion.com/v1/users/${MAYA}`, headers: read, body: "", signal },
      { method: "POST", url: "https://api.notion.com/v1/search", headers: posted, body: JSON.stringify(SEARCH), signal },
      { method: "GET", url: `https://api.notion.com/v1/data_sources/${ROADMAP_ROWS}`, headers: read, body: "", signal },
      {
        method: "POST",
        url: `https://api.notion.com/v1/data_sources/${ROADMAP_ROWS}/query`,
        headers: posted,
        body: JSON.stringify(ROWS),
        signal
      },
      { method: "GET", url: `https://api.notion.com${HANDBOOK_PAGE}`, headers: read, body: "", signal },
      { method: "GET", url: `https://api.notion.com${HANDBOOK_PAGE}/markdown?markdown_version=v2`, headers: read, body: "", signal },
      { method: "GET", url: `https://api.notion.com/v1/blocks/${TOGGLE}`, headers: read, body: "", signal }
    ])
    expect(statuses).toEqual(EIGHT.map(() => 200))
    expect([counted.calls(), client.sent(), NOTION_VERSION]).toEqual([8, 8, "2026-12-01"])
  })

  test("refuses every other request before the token is asked or anything is sent", async () => {
    const platform = platformOn([])
    const counted = countingToken()
    const client = clientOf(platform, { token: counted.token })

    const failures: unknown[] = []
    for (const [method, path] of OTHERS) failures.push(await failureOf(client.ask(method, path, NEVER)))

    expect(failures.map((failure) => failure instanceof RefusedRequestError)).toEqual(OTHERS.map(() => true))
    expect(failures.map((failure) => (failure instanceof Error ? failure.message : failure))).toEqual(OTHERS.map(() => REFUSAL))
    expect([counted.calls(), client.sent()]).toEqual([0, 0])
    expect(platform.http.requests).toEqual([])
    expect(platform.logger.records).toEqual([])
  })

  test("names each of the eight reads by its method and its path, and no other request", () => {
    const names = ["me", "user", "search", "dataSource", "query", "page", "markdown", "block"]
    // Each read that names an id, with the id in another form than the one kept: dashed, in capitals, a digit short or one over.
    const misnamed = EIGHT.flatMap(({ method, path }) =>
      [MAYA, ROADMAP_ROWS, HANDBOOK, TOGGLE]
        .filter((id) => path.includes(id))
        .flatMap((id) => [dashed(id), id.toUpperCase(), id.slice(1), `${id}0`].map((form) => [method, path.replace(id, form)] as const))
    )

    expect(EIGHT.map(({ method, path }) => readOf(method, path))).toEqual(names)
    expect(Object.keys(NOTION_READS)).toEqual(names)
    expect(OTHERS.map(([method, path]) => readOf(method, path))).toEqual(OTHERS.map(() => null))
    expect(misnamed).toHaveLength(24)
    expect(misnamed.map(([method, path]) => readOf(method, path))).toEqual(misnamed.map(() => null))
    // What follows a path's `?` is handed apart: a path that carries it is none of the reads.
    expect(readOf("GET", `${HANDBOOK_PAGE}/markdown?markdown_version=v2`)).toBeNull()
  })

  test("says auth_failed for a 401, forbidden for a 403, and schema_drift at status for a status nobody reads", async () => {
    const refusals = [
      json(401, errorReply(401, "unauthorized", "API token is invalid.")),
      json(403, errorReply(403, "restricted_resource", "API token does not have access to this resource.")),
      json(404, errorReply(404, "object_not_found", NOT_FOUND)),
      json(400, errorReply(400, "validation_error", "body failed validation: body.start_cursor should be a string."))
    ]

    expect(await outcomes(refusals)).toEqual(["auth_failed", "forbidden", "schema_drift at status", "schema_drift at status"])
    // Where the caller says that a 400 means a cursor Notion no longer takes, a 400 is one: every other status reads as before.
    expect(await outcomes(refusals, { meanings: { 400: "cursor_expired" } })).toEqual([
      "auth_failed",
      "forbidden",
      "schema_drift at status",
      "cursor_expired"
    ])
  })

  test("hands back a reply of a status the caller reads as it came, and a 2xx whether or not the caller named it", async () => {
    const missing = json(404, errorReply(404, "object_not_found", NOT_FOUND))
    const platform = platformOn([get(HANDBOOK_PAGE, missing)])

    const reply = await clientOf(platform).ask("GET", HANDBOOK_PAGE, NEVER, { reads: [404] })

    expect([reply.status, reply.body, reply.headers.get("date"), reply.limited]).toEqual([
      404,
      missing.body,
      "Sat, 10 Oct 2026 10:00:00 GMT",
      null
    ])
    expect(await outcomes([json(200, listReply([])), { status: 204 }], { reads: [404] })).toEqual([200, 204])
  })

  test("says unavailable for a 500, a 502, a 503, a 504 and Notion's overload, whatever the caller reads", async () => {
    const failing = [
      json(500, errorReply(500, "internal_server_error", "Unexpected error occurred.")),
      { status: 502, body: "<html><body><h1>502 Bad Gateway</h1></body></html>" },
      json(503, errorReply(503, "service_unavailable", "Notion is unavailable, please try again later.")),
      json(504, errorReply(504, "gateway_timeout", "Gateway Timeout")),
      // Notion's overload names a time, but no limit of this token's: Notion as a whole is not answering.
      json(529, errorReply(529, "service_overload", "Notion is temporarily overloaded. Please try again later."), { "retry-after": "30" })
    ]

    expect(await outcomes(failing)).toEqual(failing.map(() => "unavailable"))
    expect(await outcomes(failing, { reads: [404] })).toEqual(failing.map(() => "unavailable"))
  })

  test("throws a 429 as the seam's limit, until its retry-after from the reply's arrival, or with no time", async () => {
    const limited = errorReply(429, "rate_limited", "You have been rate limited. Please try again later.", {
      rate_limit_reason: "public_api_request_rate_limit"
    })
    // The reply comes 1,250 ms after the request left: its seven seconds are counted from then.
    const late = { ...json(429, limited, { "retry-after": "7" }), afterMs: 1_250 }
    const platform = platformOn([get(HANDBOOK_PAGE, late), get(HANDBOOK_PAGE, json(429, limited))])
    const client = clientOf(platform)

    const asking = failureOf(client.ask("GET", HANDBOOK_PAGE, NEVER))
    await turns(platform)
    platform.clock.advance(1_250)
    // The seam's word on a limit stands before every reading of a status.
    const failures = [await asking, await failureOf(client.ask("GET", HANDBOOK_PAGE, NEVER, { reads: [429] }))]

    expect(failures.map((failure) => failure instanceof RateLimitedError)).toEqual([true, true])
    expect(failures).toMatchObject([
      { retryAt: NOW + 8_250, resource: null },
      { retryAt: null, resource: null }
    ])
  })

  test("throws a 429 that Notion says not to retry as forbidden, and takes any other 429 as a limit", async () => {
    const blocked = errorReply(429, "rate_limited", "This connection's API access has been restricted.", {
      rate_limit_reason: "public_api_request_blocked"
    })
    const reasons = [
      "public_api_request_rate_limit",
      "public_api_space_request_rate_limit",
      "public_api_endpoint_rate_limit",
      "collection_router_too_many_requests",
      // One Notion may add later, and the blocking one in capitals.
      "public_api_request_paused",
      "PUBLIC_API_REQUEST_BLOCKED"
    ]
    const otherwise = reasons.map((reason) =>
      json(429, errorReply(429, "rate_limited", "You have been rate limited.", { rate_limit_reason: reason }), { "retry-after": "7" })
    )
    // Bodies that name no reason: Notion's failure with none, or with one that is no text; a body with no code, one that is no
    // JSON, and none at all.
    const untold = [
      json(429, errorReply(429, "rate_limited", "You have been rate limited.")),
      json(429, errorReply(429, "rate_limited", "You have been rate limited.", { rate_limit_reason: 7 })),
      json(429, { additional_data: { rate_limit_reason: "public_api_request_blocked" } }),
      { status: 429, body: "<html>slow down</html>" },
      { status: 429 }
    ]

    expect(await outcomes([json(429, blocked), json(429, blocked, { "retry-after": "60" })])).toEqual(["forbidden", "forbidden"])
    expect(await outcomes([...otherwise, ...untold])).toEqual([...otherwise, ...untold].map(() => "rate_limited"))
    // Only a 429 is read for it: any other status says what it says by itself.
    expect(await outcomes([json(503, blocked), json(200, blocked)])).toEqual(["unavailable", 200])
  })

  test("takes a 403 for a limit only where it says when to ask again", async () => {
    const restricted = errorReply(403, "restricted_resource", "API token does not have access to this resource.")
    const platform = platformOn([
      get(HANDBOOK_PAGE, json(403, restricted)),
      get(HANDBOOK_PAGE, json(403, restricted)),
      get(HANDBOOK_PAGE, json(403, restricted, { "retry-after": "30" }))
    ])
    const client = clientOf(platform)

    const read = await client.ask("GET", HANDBOOK_PAGE, NEVER, { reads: [403] })
    const refused = await failureOf(client.ask("GET", HANDBOOK_PAGE, NEVER))
    const held = platform.http.rateLimit("api.notion.com")
    const timed = await failureOf(client.ask("GET", HANDBOOK_PAGE, NEVER, { reads: [403] }))

    expect([read.status, read.limited, wordOf(refused)]).toEqual([403, null, "forbidden"])
    // Nothing is held against Notion's host for a 403 that names no time.
    expect(held).toEqual({ remaining: null, resetAt: null, retryAt: null })
    expect(timed).toBeInstanceOf(RateLimitedError)
    expect(timed).toMatchObject({ retryAt: NOW + 30_000, resource: null })
  })

  test("follows no redirect", async () => {
    const elsewhere = { status: 301, headers: { location: `https://elsewhere.example${HANDBOOK_PAGE}` } }
    const nearby = { status: 308, headers: { location: `https://api.notion.com/v1/pages/${RELEASE}` } }
    // The address a redirect on Notion's own host names is answered, so that a request for it would be seen.
    const platform = platformOn([
      get(HANDBOOK_PAGE, elsewhere),
      get(HANDBOOK_PAGE, nearby),
      get(`/v1/pages/${RELEASE}`, json(200, pageReply(RELEASE, "Release process", underPage(HANDBOOK))))
    ])
    const client = clientOf(platform)

    const ends = [await failureOf(client.ask("GET", HANDBOOK_PAGE, NEVER)), await failureOf(client.ask("GET", HANDBOOK_PAGE, NEVER))]

    expect(ends.map(wordOf)).toEqual(["schema_drift at status", "schema_drift at status"])
    expect(platform.http.requests.map((request) => request.url)).toEqual([
      `https://api.notion.com${HANDBOOK_PAGE}`,
      `https://api.notion.com${HANDBOOK_PAGE}`
    ])
    // Nothing was refused on the way: no request went to the other host either.
    expect(platform.logger.records.map((record) => `${record.scope}/${record.event}`)).toEqual(["notion/request", "notion/request"])
  })

  test("keeps its token out of every log record and every error", async () => {
    // Each reply says the token back, as no reply of Notion's should: nothing a reply says is repeated either.
    const said = `API token ${TOKEN} is invalid.`
    const platform = platformOn([
      get(HANDBOOK_PAGE, json(200, pageReply(HANDBOOK, said, { type: "workspace", workspace: true }))),
      get(HANDBOOK_PAGE, json(401, errorReply(401, "unauthorized", said))),
      get(HANDBOOK_PAGE, json(403, errorReply(403, "restricted_resource", said))),
      get(HANDBOOK_PAGE, json(429, errorReply(429, "rate_limited", said), { "retry-after": "7" })),
      get(HANDBOOK_PAGE, json(500, errorReply(500, "internal_server_error", said))),
      get(HANDBOOK_PAGE, { status: 429, body: `<html>${said}</html>` })
    ])
    const client = clientOf(platform)

    const ends: unknown[] = []
    for (let asked = 0; asked < 6; asked++)
      ends.push(
        await client.ask("GET", HANDBOOK_PAGE, NEVER).then(
          (reply) => reply.status,
          (err: unknown) => err
        )
      )

    expect(ends.map(wordOf)).toEqual([200, "auth_failed", "forbidden", "rate_limited", "unavailable", "rate_limited"])
    platform.logger.assertNoContent([TOKEN, said])
    expect(platform.logger.records).toHaveLength(6)
    expect(inspect(ends.filter((end) => end instanceof Error))).not.toContain(TOKEN)
  })

  test("sends to the address it was handed in place of Notion's, whatever slashes end it", async () => {
    const at = "http://127.0.0.1:4010/notion"
    const markdown = `${HANDBOOK_PAGE}/markdown`

    const asked: string[] = []
    for (const baseUrl of [`${at}/`, at, `${at}///`]) {
      // Only the stand-in's host is allowed here: Notion's own would be refused.
      const platform = platformOn(
        [
          { request: { method: "GET", url: `${at}/v1/users/me` }, response: json(200, meReply("person")) },
          { request: { method: "GET", url: `${at}${markdown}?markdown_version=v2` }, response: json(200, markdownReply(HANDBOOK, "")) }
        ],
        baseUrl
      )
      const client = clientOf(platform, { baseUrl })
      await client.ask("GET", "/v1/users/me", NEVER)
      await client.ask("GET", markdown, NEVER, { query: "markdown_version=v2" })
      asked.push(...platform.http.requests.map((request) => request.url))
    }

    const sentTo = ["http://127.0.0.1:4010/notion/v1/users/me", `http://127.0.0.1:4010/notion${markdown}?markdown_version=v2`]
    expect(asked).toEqual([...sentTo, ...sentTo, ...sentTo])
  })

  test("names Notion's one host, and a profile by which its replies count no budget", () => {
    expect(NOTION_HOSTS).toEqual(["api.notion.com"])
    expect(NOTION_RATE_PROFILE).toStrictEqual({ budgets: [], resourceHeader: null, resetUnit: "seconds", limitedUntilReset: false })
  })

  test("refuses a token with a space, a line break, a letter outside ASCII or nothing in it, and sends nothing", async () => {
    const none = [
      "made up token",
      " made-up-token",
      "made-up-token\n",
      "made-up\r\ntoken",
      "\tmade-up-token",
      "made-up-tökën",
      "made-up-token\u00a0",
      "made-up\u0000token",
      "made-up-token\u007f",
      ""
    ]
    const platform = platformOn([])

    const failures: unknown[] = []
    const sent: number[] = []
    for (const token of none) {
      const client = clientOf(platform, { token: () => Promise.resolve(token) })
      failures.push(await failureOf(client.ask("GET", "/v1/users/me", NEVER)))
      sent.push(client.sent())
    }

    expect(failures.map((failure) => failure instanceof AuthFailedError)).toEqual(none.map(() => true))
    expect(sent).toEqual(none.map(() => 0))
    expect(platform.http.requests).toEqual([])
    // Such a token is refused in Kuroko's own words: nothing of it is in what is thrown or logged.
    expect(inspect(failures)).not.toContain("made-up")
    expect(platform.logger.records).toEqual([])
  })

  test("takes a token of visible ASCII, from the first of its signs to the last", async () => {
    const taken = ["!", "~", "made_up.token-1/+=~!"]
    const platform = platformOn(taken.map(() => get("/v1/users/me", json(200, meReply("person")))))

    for (const token of taken) await clientOf(platform, { token: () => Promise.resolve(token) }).ask("GET", "/v1/users/me", NEVER)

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
    const platform = platformOn([get("/v1/users/me", json(200, meReply("person"))), get("/v1/users/me", json(200, meReply("person")))])
    const client = clientOf(platform, { token: () => Promise.resolve(tokens[handed++] ?? "") })

    await client.ask("GET", "/v1/users/me", NEVER)
    await client.ask("GET", "/v1/users/me", NEVER)

    // A token the user has replaced is the one the next request carries: none is kept from the request before.
    expect(platform.http.requests.map((request) => request.headers.authorization)).toEqual([
      "Bearer first-made-up-token",
      "Bearer second-made-up-token"
    ])
    // That the core holds no token is no word of Notion's on one: it is passed on as it is, and nothing is sent.
    const notHeld = new SecretNotHeldError("token")
    const unheld = platformOn([])
    const unheldClient = clientOf(unheld, { token: () => Promise.reject(notHeld) })
    expect(await failureOf(unheldClient.ask("GET", "/v1/users/me", NEVER))).toBe(notHeld)
    expect([unheld.http.requests, unheldClient.sent()]).toEqual([[], 0])
  })

  test("logs one line a reply, the read's name and the status, and counts each request as it leaves", async () => {
    const platform = platformOn([
      get("/v1/users/me", json(200, meReply("person"))),
      get(HANDBOOK_PAGE, json(404, errorReply(404, "object_not_found", NOT_FOUND))),
      post("/v1/search", json(429, errorReply(429, "rate_limited", "You have been rate limited."), { "retry-after": "7" })),
      get(`${HANDBOOK_PAGE}/markdown?markdown_version=v2`, { ...json(200, markdownReply(HANDBOOK, "Welcome.")), afterMs: 1_000 }),
      get(`/v1/blocks/${TOGGLE}`, { ...json(200, blockReply(TOGGLE, underPage(HANDBOOK))), afterMs: 60_000 })
    ])
    const client = clientOf(platform)
    const before = client.sent()

    await client.ask("GET", "/v1/users/me", NEVER)
    await client.ask("GET", HANDBOOK_PAGE, NEVER, { reads: [404] })
    await failureOf(client.ask("POST", "/v1/search", NEVER, { body: SEARCH }))
    // A request counts once it has left, before its reply has come.
    const reading = client.ask("GET", `${HANDBOOK_PAGE}/markdown`, NEVER, { query: "markdown_version=v2" })
    await turns(platform)
    const underWay = client.sent()
    platform.clock.advance(1_000)
    await reading
    // One that no reply ends in time was made all the same, and has no status to log; one refused before it left was not.
    const unanswered = failureOf(client.ask("GET", `/v1/blocks/${TOGGLE}`, NEVER))
    await turns(platform)
    platform.clock.advance(REQUEST_LIMIT_MS)
    const ended = await unanswered
    await failureOf(client.ask("PATCH", HANDBOOK_PAGE, NEVER))

    const line = { level: "debug", scope: "notion", event: "request" }
    expect(platform.logger.records).toEqual([
      { ...line, fields: { read: "me", status: 200 } },
      { ...line, fields: { read: "page", status: 404 } },
      { ...line, fields: { read: "search", status: 429 } },
      { ...line, fields: { read: "markdown", status: 200 } }
    ])
    expect([before, underWay, client.sent(), wordOf(ended)]).toEqual([0, 4, 5, "unavailable"])
  })

  test("ends with the reason its signal was aborted with, once the read is called off while Notion has not answered", async () => {
    const platform = platformOn([get("/v1/users/me", { ...json(200, meReply("person")), afterMs: 1_000 })])
    const client = clientOf(platform)
    const read = new AbortController()
    const reason = new Error("the account was paused")

    const asking = failureOf(client.ask("GET", "/v1/users/me", read.signal))
    await turns(platform)
    const underWay = platform.http.requests.length
    read.abort(reason)

    expect(await asking).toBe(reason)
    expect(underWay).toBe(1)
    // A read that was called off before it asked sends nothing.
    expect(await failureOf(client.ask("GET", "/v1/users/me", read.signal))).toBe(reason)
    expect(platform.http.requests).toHaveLength(1)
  })
})
