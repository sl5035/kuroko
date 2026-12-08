import { inspect } from "node:util"
import { describe, expect, test } from "vitest"
import { ConnectorError, RateLimitedError, SchemaDriftError, SecretNotHeldError } from "../../../src/connectors/errors"
import { allowSource } from "../../../src/connectors/registry"
import {
  conversationPace,
  createSlackClient,
  PACE_MS,
  paced,
  paceWait,
  PEOPLE_PACE,
  REQUESTS_AHEAD,
  SLACK_HOSTS,
  SLACK_RATE_PROFILE,
  SLOW_PACE_MS,
  type ErrorMeanings,
  type Pace,
  type SlackClient,
  type SlackClientOptions,
  type SlackMethod,
  type SlackQuery
} from "../../../src/connectors/slack/client"
import { createAllowList } from "../../../src/platform/http"
import { createTestPlatform, FakeClock, type RecordedExchange, type RecordedResponse, type TestPlatform } from "../../../src/testing/index"

// Slack's replies here are written from its reference as it stood on 2026-12-06, not recorded: the pages of the seven methods
// (their addresses, verbs, examples and error lists), the Web API's page (every answer is a 200 with `ok`, and `error` when it
// failed) and the page on rate limits (a 429 with `retry-after` in seconds). Made up: Maya Okafor of the workspace at
// tallybrook.slack.com, and its private channel `ledger`.

const API = "https://slack.com/api"
/** The address of a stand-in for Slack on this Mac, as the setting that puts one in Slack's place holds it. */
const STAND_IN = "http://localhost:4010"
/** Where the clock of every test stands. */
const NOW = Date.parse("2024-12-06T12:00:00.000Z")
/** A user token of Slack's form and of no real one's length, so that no secret scan takes it for one. */
const TOKEN = "xoxp-made-up-token"
/** A signal nothing aborts. */
const NEVER = new AbortController().signal
/** A made-up text, put where Slack writes words of its own: nothing of it may be repeated. */
const PLANTED = "heron-lantern glows at dusk"
/** Every error of Slack's that means the same whatever the request, by the word its failure is told in. */
const TABLE = {
  auth_failed: ["not_authed", "invalid_auth", "account_inactive", "token_revoked", "token_expired", "two_factor_setup_required"],
  forbidden: [
    "missing_scope",
    "no_permission",
    "access_denied",
    "ekm_access_denied",
    "enterprise_is_restricted",
    "team_access_not_granted",
    "not_allowed_token_type",
    "method_not_supported_for_channel_type",
    "channel_is_limited_access"
  ],
  rate_limited: ["ratelimited"],
  unavailable: [
    "internal_error",
    "fatal_error",
    "service_unavailable",
    "request_timeout",
    "team_added_to_org",
    "org_login_required",
    "accesslimited"
  ]
}

/** A request as its caller writes it, and the address it is sent to after Slack's own `https://slack.com/api/`. */
interface Asked {
  method: SlackMethod
  query: SlackQuery
  sent: string
}

/** A page of the workspace's people: the request of these tests where one says no other. */
const PEOPLE: Asked = { method: "users.list", query: { limit: 200 }, sent: "users.list?limit=200" }
/** A page of the ledger channel's history, between two fixed times. */
const HISTORY: Asked = {
  method: "conversations.history",
  query: { channel: "C0123ABCD", limit: 200, oldest: "1733227200.000000", latest: "1733486395.000000", inclusive: false },
  sent: "conversations.history?channel=C0123ABCD&limit=200&oldest=1733227200.000000&latest=1733486395.000000&inclusive=false"
}
/** A thread of the ledger channel. */
const THREAD: Asked = {
  method: "conversations.replies",
  query: { channel: "C0123ABCD", ts: "1733400000.123456", limit: 200, latest: "1733486395.000000", inclusive: true },
  sent: "conversations.replies?channel=C0123ABCD&ts=1733400000.123456&limit=200&latest=1733486395.000000&inclusive=true"
}
/** Maya's name. */
const MAYA: Asked = { method: "users.info", query: { user: "U0123ABCD" }, sent: "users.info?user=U0123ABCD" }

/** What auth.test answers for Maya's token. */
const ME = {
  ok: true,
  url: "https://tallybrook.slack.com/",
  team: "Tallybrook",
  user: "mokafor",
  team_id: "T0123ABCD",
  user_id: "U0123ABCD"
}

/** A reply whose body is JSON. */
function json(body: unknown, status = 200, headers: Record<string, string> = {}): RecordedResponse {
  return { status, headers, body: JSON.stringify(body) }
}

/** A GET of an address after `/api/`, and the reply played back for it, at Slack's own address unless `api` names another. */
function get(sent: string, response: RecordedResponse, api = API): RecordedExchange {
  return { request: { method: "GET", url: `${api}/${sent}` }, response }
}

/** auth.test, and the reply played back for it. */
function authTest(response: RecordedResponse, api = API): RecordedExchange {
  return { request: { method: "POST", url: `${api}/auth.test` }, response }
}

/**
 * A platform whose clock stands at NOW and whose HTTP double plays `recordings` back. Slack's host is allowed with its profile,
 * as a core allows it; with `endpoint`, the host of that address is, in its place.
 */
function platformOn(recordings: RecordedExchange[], endpoint?: string): TestPlatform {
  const allowList = createAllowList()
  allowSource(allowList, { hosts: SLACK_HOSTS, rateProfile: SLACK_RATE_PROFILE }, endpoint)
  return createTestPlatform({ clock: new FakeClock(NOW), allowList, recordings })
}

/** A client on a platform's seams that holds the made-up token, unless `rest` says otherwise. */
function clientOf(platform: TestPlatform, rest: Partial<SlackClientOptions> = {}): SlackClient {
  const { http, clock, logger } = platform
  return createSlackClient({ http, clock, logger, userToken: () => Promise.resolve(TOKEN), ...rest })
}

/** Sends a request as its caller writes it. */
function ask(client: SlackClient, { method, query }: Asked, meanings: ErrorMeanings = {}, signal = NEVER): ReturnType<SlackClient["get"]> {
  return client.get(method, query, meanings, signal)
}

/** What a promise rejects with, or undefined when it resolves. */
function failureOf(promise: Promise<unknown>): Promise<unknown> {
  return promise.then(
    () => undefined,
    (err: unknown) => err
  )
}

/** A failure in a word: a typed error's code, with where a reply did not fit. Anything else stays as it is, for a comparison to show. */
function wordOf(failure: unknown): unknown {
  if (failure instanceof SchemaDriftError) return `${failure.code} at ${failure.path}`
  return failure instanceof ConnectorError ? failure.code : failure
}

/**
 * What `asked` comes to under each of `responses`, each answering a client of its own: `ok`, the error Slack answered with
 * where the request names it as its own answer, or the failure in a word.
 */
async function outcomes(responses: RecordedResponse[], meanings: ErrorMeanings = {}, asked = PEOPLE): Promise<unknown[]> {
  const ends: unknown[] = []
  for (const response of responses) {
    const client = clientOf(platformOn([get(asked.sent, response)]))
    ends.push(await ask(client, asked, meanings).then(({ body }) => (body.ok ? "ok" : `answered ${String(body.error)}`), wordOf))
  }
  return ends
}

/** What each of Slack's error codes comes to for `asked`, each answered as Slack answers a failure. */
function errorsOf(codes: readonly string[], meanings: ErrorMeanings = {}, asked = PEOPLE): Promise<unknown[]> {
  const failures = codes.map((error) => json({ ok: false, error }))
  return outcomes(failures, meanings, asked)
}

/** Gives the code under test its turns with no time passing: it runs on until it waits for a reply or for the clock. */
async function turns(platform: TestPlatform): Promise<void> {
  for (let turn = 0; turn < 20; turn++) await platform.clock.turn()
}

/** What goes at `now`, with `paceUntil` owed, before a request must wait: how many, the wait of the next, and what is owed then. */
function burst(pace: Pace, now: number, paceUntil: number | null = null): { sent: number; wait: number; paceUntil: number | null } {
  let owed = paceUntil
  let sent = 0
  // Bounded, so that a pace that never makes a request wait fails here and does not hang.
  while (sent < 1_000 && paceWait(owed, now, pace) === 0) {
    owed = paced(owed, now, pace)
    sent += 1
  }
  return { sent, wait: paceWait(owed, now, pace), paceUntil: owed }
}

/** When each of the first `count` requests goes, in milliseconds from NOW, for `conversations` read at once, each as soon as its pace lets it. */
function sentTogether(conversations: number, count: number): number[] {
  const pace = conversationPace(conversations)
  const owed: Array<number | null> = Array.from({ length: conversations }, () => null)
  const times: number[] = []
  let now = NOW
  // Each round sends one or lets time pass: bounded, so that a pace under which nothing ever goes fails and does not hang.
  for (let round = 0; round < 10 * count && times.length < count; round++) {
    owed.forEach((paceUntil, index) => {
      if (times.length === count || paceWait(paceUntil, now, pace) > 0) return
      owed[index] = paced(paceUntil, now, pace)
      times.push(now - NOW)
    })
    now += Math.min(...owed.map((paceUntil) => paceWait(paceUntil, now, pace)))
  }
  return times
}

describe("a request to Slack", () => {
  test("goes to the address of each method, its arguments in the order its caller wrote them and a comma written %2C", async () => {
    const asked: Asked[] = [
      {
        method: "users.conversations",
        query: { types: "public_channel,private_channel", exclude_archived: true, limit: 200 },
        sent: "users.conversations?types=public_channel%2Cprivate_channel&exclude_archived=true&limit=200"
      },
      {
        method: "users.conversations",
        query: { types: "public_channel,private_channel,mpim,im", exclude_archived: true, limit: 200, cursor: "dGVhbTpDMDYxRkE1UEI=" },
        sent: "users.conversations?types=public_channel%2Cprivate_channel%2Cmpim%2Cim&exclude_archived=true&limit=200&cursor=dGVhbTpDMDYxRkE1UEI%3D"
      },
      { method: "conversations.info", query: { channel: "C0123ABCD" }, sent: "conversations.info?channel=C0123ABCD" },
      HISTORY,
      {
        method: "conversations.history",
        query: { ...HISTORY.query, cursor: "bmV4dF90czoxNTEyMDg1ODYxMDAwNTQz" },
        sent: `${HISTORY.sent}&cursor=bmV4dF90czoxNTEyMDg1ODYxMDAwNTQz`
      },
      THREAD,
      {
        method: "conversations.replies",
        query: { ...THREAD.query, cursor: "bmV4dF90czoxNDg0Njc4MjkwNTE3MDkx" },
        sent: `${THREAD.sent}&cursor=bmV4dF90czoxNDg0Njc4MjkwNTE3MDkx`
      },
      MAYA,
      PEOPLE,
      {
        method: "users.list",
        query: { limit: 200, cursor: "dXNlcjpVMEc5V0ZYTlo=" },
        sent: "users.list?limit=200&cursor=dXNlcjpVMEc5V0ZYTlo%3D"
      }
    ]
    const platform = platformOn(asked.map(({ sent }) => get(sent, json({ ok: true }))))
    const client = clientOf(platform)

    for (const request of asked) await ask(client, request)

    // Each address is answered only as it is written here: a comma or an equals sign sent as it is would find no recording.
    expect(platform.http.requests.map(({ method, url }) => `${method} ${url}`)).toEqual(asked.map(({ sent }) => `GET ${API}/${sent}`))
    platform.http.assertAllUsed()
  })

  test("sends auth.test as a POST and every other method as a GET, each with no body and the token as a bearer in its one header", async () => {
    const platform = platformOn([authTest(json(ME)), get(PEOPLE.sent, json({ ok: true, members: [] }))])
    const client = clientOf(platform)

    await client.authTest(NEVER)
    await ask(client, PEOPLE)

    const sent = { headers: { authorization: "Bearer xoxp-made-up-token" }, body: "", signal: expect.any(AbortSignal) }
    expect(platform.http.requests).toEqual([
      { method: "POST", url: "https://slack.com/api/auth.test", ...sent },
      { method: "GET", url: "https://slack.com/api/users.list?limit=200", ...sent }
    ])
  })

  test("leaves out an argument its caller left undefined, and writes no query where none is left", async () => {
    const platform = platformOn([get("users.list?limit=2", json({ ok: true })), get("users.list", json({ ok: true }))])
    const client = clientOf(platform)

    await client.get("users.list", { limit: 2, cursor: undefined }, {}, NEVER)
    await client.get("users.list", { cursor: undefined }, {}, NEVER)

    expect(platform.http.requests.map(({ url }) => url)).toEqual([`${API}/users.list?limit=2`, `${API}/users.list`])
  })

  test("builds on the address it is given in place of Slack's own, whatever slashes end it, and under its path when it has one", async () => {
    const built = [
      [STAND_IN, "http://localhost:4010/api"],
      [`${STAND_IN}/`, "http://localhost:4010/api"],
      [`${STAND_IN}///`, "http://localhost:4010/api"],
      [`${STAND_IN}/slack`, "http://localhost:4010/slack/api"],
      [`${STAND_IN}/slack//`, "http://localhost:4010/slack/api"]
    ] as const

    const asked: string[] = []
    for (const [baseUrl, api] of built) {
      // Only the stand-in's host is allowed here, and only these addresses are answered: Slack's own would be refused.
      const platform = platformOn([authTest(json(ME), api), get(PEOPLE.sent, json({ ok: true }), api)], baseUrl)
      const client = clientOf(platform, { baseUrl })
      await client.authTest(NEVER)
      await ask(client, PEOPLE)
      asked.push(...platform.http.requests.map(({ url }) => url))
    }

    expect(asked).toEqual(built.flatMap(([, api]) => [`${api}/auth.test`, `${api}/users.list?limit=200`]))
  })

  test("refuses every token but a user token, and sends nothing: a bot's, a rotating one, a browser session's, one with a space, none", async () => {
    const refused = [
      "xoxb-made-up-token",
      "xoxe.xoxp-made-up-token",
      "xoxe-made-up-token",
      "xoxc-made-up-token",
      "xoxd-made-up-token",
      "xoxs-made-up-token",
      "xoxa-made-up-token",
      "xapp-made-up-token",
      "xoxp-made up-token",
      " xoxp-made-up-token",
      "xoxp-made-up-token ",
      "xoxp-made-up-token\n",
      "xoxp-made-up\ntoken",
      "xoxp-made_up_token",
      "xoxp-made-up-tökën",
      "XOXP-made-up-token",
      "xoxp-",
      "xoxp",
      "made-up-token",
      ""
    ]
    const platform = platformOn([])

    const failures: unknown[] = []
    for (const token of refused) {
      const client = clientOf(platform, { userToken: () => Promise.resolve(token) })
      failures.push(await failureOf(ask(client, PEOPLE)), await failureOf(client.authTest(NEVER)))
    }

    expect(failures.map(wordOf)).toEqual(failures.map(() => "auth_failed"))
    expect(platform.http.requests).toEqual([])
    // Such a token is refused in Kuroko's own words: nothing of it is in what is thrown.
    expect(inspect(failures)).not.toContain("made-up")
  })

  test("takes a user token of letters, digits and hyphens", async () => {
    const taken = ["xoxp-0", "xoxp-A-z", "xoxp-1234-5678-abcdefABCDEF", "xoxp--"]
    const platform = platformOn(taken.map(() => get(PEOPLE.sent, json({ ok: true }))))

    for (const token of taken) await ask(clientOf(platform, { userToken: () => Promise.resolve(token) }), PEOPLE)

    expect(platform.http.requests.map(({ headers }) => headers.authorization)).toEqual(taken.map((token) => `Bearer ${token}`))
  })

  test("asks for the token before each request and passes on what that rejects with", async () => {
    const tokens = ["xoxp-first-made-up", "xoxp-second-made-up"]
    let handed = 0
    const platform = platformOn([get(PEOPLE.sent, json({ ok: true })), authTest(json(ME))])
    const client = clientOf(platform, { userToken: () => Promise.resolve(tokens[handed++] ?? "") })

    await ask(client, PEOPLE)
    await client.authTest(NEVER)

    // A token the user has replaced is the one the next request carries: none is kept from the request before.
    expect(platform.http.requests.map(({ headers }) => headers.authorization)).toEqual([
      "Bearer xoxp-first-made-up",
      "Bearer xoxp-second-made-up"
    ])

    // Nothing is sent while the token is still asked for.
    let hand: (token: string) => void = () => undefined
    const waiting = platformOn([get(PEOPLE.sent, json({ ok: true }))])
    const asking = ask(clientOf(waiting, { userToken: () => new Promise((resolve) => (hand = resolve)) }), PEOPLE)
    await turns(waiting)
    expect(waiting.http.requests).toEqual([])
    hand(TOKEN)
    await asking
    expect(waiting.http.requests).toHaveLength(1)

    // That the core holds no token is no word of Slack's on one: it is passed on as it is, and nothing is sent.
    const notHeld = new SecretNotHeldError("userToken")
    const unheld = platformOn([])
    const refusing = clientOf(unheld, { userToken: () => Promise.reject(notHeld) })
    expect([await failureOf(ask(refusing, PEOPLE)), await failureOf(refusing.authTest(NEVER))]).toEqual([notHeld, notHeld])
    expect(unheld.http.requests).toEqual([])
  })

  test("is called off by its signal, with the signal's reason, while Slack has not answered and before it is asked", async () => {
    const platform = platformOn([get(PEOPLE.sent, { ...json({ ok: true }), afterMs: 1_000 })])
    const client = clientOf(platform)
    const read = new AbortController()
    const reason = new Error("the account was paused")

    const asking = failureOf(ask(client, PEOPLE, {}, read.signal))
    await turns(platform)
    const underWay = platform.http.requests.length
    read.abort(reason)

    expect(await asking).toBe(reason)
    expect(underWay).toBe(1)
    expect([await failureOf(ask(client, PEOPLE, {}, read.signal)), await failureOf(client.authTest(read.signal))]).toEqual([reason, reason])
    expect(platform.http.requests).toHaveLength(1)
  })
})

describe("what Slack answers", () => {
  test("hands back the reply whole, and its envelope: whether it is an answer, and the cursor of the next page", async () => {
    const page = { ok: true, members: [{ id: "U0123ABCD" }], response_metadata: { next_cursor: "dXNlcjpVMEc5V0ZYTlo=" } }
    const last = {
      ok: true,
      warning: "superfluous_charset",
      members: [],
      response_metadata: { next_cursor: "", warnings: ["superfluous_charset"] }
    }
    const platform = platformOn([
      get(PEOPLE.sent, json(page, 200, { date: "Fri, 06 Dec 2024 12:00:00 GMT" })),
      get(PEOPLE.sent, json(last)),
      get(MAYA.sent, json({ ok: true, user: { id: "U0123ABCD" } }))
    ])
    const client = clientOf(platform)

    const first = await ask(client, PEOPLE)
    const second = await ask(client, PEOPLE)
    const person = await ask(client, MAYA)

    // The page's own members are read from the reply by the caller's schema; the envelope holds only what every reply has.
    expect(first.body).toStrictEqual({ ok: true, response_metadata: { next_cursor: "dXNlcjpVMEc5V0ZYTlo=" } })
    expect([first.reply.status, first.reply.body, first.reply.headers.get("date"), first.reply.limited]).toEqual([
      200,
      JSON.stringify(page),
      "Fri, 06 Dec 2024 12:00:00 GMT",
      null
    ])
    expect(second.body).toStrictEqual({ ok: true, response_metadata: { next_cursor: "" } })
    expect(person.body).toStrictEqual({ ok: true })
    // Any 2xx is read for its envelope.
    expect(await outcomes([json({ ok: true }, 201), json({ ok: true }, 299)])).toEqual(["ok", "ok"])
  })

  test("hands back an error the request names as its own answer, and an answer of one error is no answer of another", async () => {
    const replies = { thread_not_found: "answer", invalid_cursor: "answer" } as const
    const names = { user_not_found: "answer", user_not_visible: "answer" } as const

    expect(await errorsOf(["thread_not_found", "invalid_cursor", "user_not_found", "channel_not_found"], replies, THREAD)).toEqual([
      "answered thread_not_found",
      "answered invalid_cursor",
      "schema_drift at error",
      "schema_drift at error"
    ])
    expect(await errorsOf(["user_not_found", "user_not_visible", "thread_not_found", "invalid_cursor"], names, MAYA)).toEqual([
      "answered user_not_found",
      "answered user_not_visible",
      "schema_drift at error",
      "unavailable"
    ])
    // The answer comes back as its envelope: `ok` false and the error, and nothing else Slack wrote beside it.
    const platform = platformOn([get(THREAD.sent, json({ ok: false, error: "thread_not_found", warning: PLANTED }))])
    expect((await ask(clientOf(platform), THREAD, replies)).body).toStrictEqual({ ok: false, error: "thread_not_found" })
  })

  test("says stream_gone for a channel not found or not joined only where the request says it is about that conversation", async () => {
    const gone = { channel_not_found: "stream_gone", not_in_channel: "stream_gone" } as const

    expect(await errorsOf(["channel_not_found", "not_in_channel"], gone, HISTORY)).toEqual(["stream_gone", "stream_gone"])
    expect(await errorsOf(["channel_not_found", "not_in_channel"], gone, THREAD)).toEqual(["stream_gone", "stream_gone"])
    // Asked with no such word, the same two are errors nobody reads.
    expect(await errorsOf(["channel_not_found", "not_in_channel"], {}, HISTORY)).toEqual(["schema_drift at error", "schema_drift at error"])
    expect(await errorsOf(["channel_not_found"], { not_in_channel: "stream_gone" }, HISTORY)).toEqual(["schema_drift at error"])
  })

  test("reads invalid_cursor by the request: its own answer, an expired cursor where it says so, and else Slack not answering", async () => {
    // Only the people's cursor may expire: a conversation's memory would be cleared, and ninety days read again.
    expect(await errorsOf(["invalid_cursor"], { invalid_cursor: "cursor_expired" }, PEOPLE)).toEqual(["cursor_expired"])
    expect(await errorsOf(["invalid_cursor"], { invalid_cursor: "answer" }, HISTORY)).toEqual(["answered invalid_cursor"])
    expect(await errorsOf(["invalid_cursor"], { invalid_cursor: "answer" }, THREAD)).toEqual(["answered invalid_cursor"])
    // A request that has no reading of it, as the check's list of conversations: Slack refused a cursor it gave a moment ago.
    const named = { thread_not_found: "answer", channel_not_found: "stream_gone", user_not_found: "answer" } as const
    expect(await errorsOf(["invalid_cursor", "invalid_cursor"], {}, PEOPLE)).toEqual(["unavailable", "unavailable"])
    expect(await errorsOf(["invalid_cursor"], named, HISTORY)).toEqual(["unavailable"])
  })

  test("tells every other error by the table, whatever the request names, and for auth.test as for any other method", async () => {
    // Every error whose meaning is the request's, named at once: none of them changes what the table says.
    const every = {
      channel_not_found: "stream_gone",
      not_in_channel: "stream_gone",
      thread_not_found: "answer",
      invalid_cursor: "cursor_expired",
      user_not_found: "answer",
      user_not_visible: "answer"
    } as const
    const lines = Object.entries(TABLE).flatMap(([word, codes]) => codes.map((code) => [code, word] as const))
    const codes = lines.map(([code]) => code)
    const words = lines.map(([, word]) => word)

    expect(lines).toHaveLength(23)
    expect(await errorsOf(codes)).toEqual(words)
    expect(await errorsOf(codes, every, HISTORY)).toEqual(words)
    expect(await errorsOf(codes, every, MAYA)).toEqual(words)
    const checked: unknown[] = []
    for (const error of codes) {
      const client = clientOf(platformOn([authTest(json({ ok: false, error }))]))
      checked.push(await failureOf(client.authTest(NEVER)).then(wordOf))
    }
    expect(checked).toEqual(words)
  })

  test("takes ratelimited in an answer for a limit that names no time", async () => {
    const failure = await failureOf(ask(clientOf(platformOn([get(PEOPLE.sent, json({ ok: false, error: "ratelimited" }))])), PEOPLE))

    expect(failure).toBeInstanceOf(RateLimitedError)
    expect(failure).toMatchObject({ retryAt: null, resource: null })
  })

  test("takes any other error, or none, as schema_drift at error, and never as an answer", async () => {
    const unknown = ["foo_bar", "invalid_arguments", "Invalid_Auth", "invalid_auth ", "", PLANTED]
    // Names that every object has: an error is looked up among the request's own words, never in what an object inherits.
    const inherited = ["constructor", "toString", "__proto__", "hasOwnProperty", "valueOf"]
    const every = { thread_not_found: "answer", user_not_found: "answer", invalid_cursor: "answer" } as const
    // An answer that says it failed and names no error, or names one that is no text.
    const nameless = [
      json({ ok: false }),
      json({ ok: false, error: null }),
      json({ ok: false, error: 404 }),
      json({ ok: false, error: ["invalid_auth"] })
    ]

    expect(await errorsOf([...unknown, ...inherited], every)).toEqual([...unknown, ...inherited].map(() => "schema_drift at error"))
    expect(await outcomes(nameless, every)).toEqual(nameless.map(() => "schema_drift at error"))
  })

  test("says where a body is no envelope: no JSON at the root, and a missing or wrong ok at ok", async () => {
    const bodies = [
      { status: 200, body: "<html><body>Slack is down</body></html>" },
      { status: 200, body: "" },
      { status: 204 },
      json(null),
      json([{ ok: true }]),
      json("ok"),
      json({}),
      json({ ok: "true" }),
      json({ ok: 1 }),
      json({ ok: null, error: "invalid_auth" }),
      json({ ok: true, response_metadata: { next_cursor: 7 } })
    ]

    expect(await outcomes(bodies)).toEqual([
      "schema_drift at (root)",
      "schema_drift at (root)",
      "schema_drift at (root)",
      "schema_drift at (root)",
      "schema_drift at (root)",
      "schema_drift at (root)",
      "schema_drift at ok",
      "schema_drift at ok",
      "schema_drift at ok",
      "schema_drift at ok",
      "schema_drift at response_metadata.next_cursor"
    ])
  })

  test("reads what auth.test says by its schema, beside the reply and its headers", async () => {
    const scopes = "channels:history,groups:history,channels:read,groups:read,users:read"
    const platform = platformOn([authTest(json(ME, 200, { "x-oauth-scopes": scopes }))])

    const { reply, body } = await clientOf(platform).authTest(NEVER)

    expect(body).toStrictEqual({ url: "https://tallybrook.slack.com/", team_id: "T0123ABCD", user_id: "U0123ABCD", user: "mokafor" })
    expect([reply.status, reply.headers.get("x-oauth-scopes"), reply.body]).toEqual([200, scopes, JSON.stringify(ME)])
    // An answer that is not what auth.test says is told by where it did not fit.
    const nobody = { ok: true, url: ME.url, team: ME.team, user: ME.user, team_id: ME.team_id }
    const misfits = [json(nobody), json({ ...ME, url: 7 }), json({ ok: true })]
    const ends: unknown[] = []
    for (const response of misfits) ends.push(await failureOf(clientOf(platformOn([authTest(response)])).authTest(NEVER)).then(wordOf))
    expect(ends).toEqual(["schema_drift at user_id", "schema_drift at url", "schema_drift at url"])
  })
})

describe("a reply that is no answer", () => {
  test("throws a 429 as a limit until the reply's arrival plus its retry-after, and one with none as a limit with no time", async () => {
    const limited = { status: 429, headers: { "retry-after": "30" }, body: JSON.stringify({ ok: false, error: "ratelimited" }) }
    const platform = platformOn([
      get(PEOPLE.sent, { ...limited, afterMs: 1_250 }),
      get(PEOPLE.sent, { status: 429 }),
      authTest({ status: 429, headers: { "retry-after": "1" } })
    ])
    const client = clientOf(platform)

    const asking = failureOf(ask(client, PEOPLE))
    await turns(platform)
    platform.clock.advance(1_250)
    const failures = [await asking, await failureOf(ask(client, PEOPLE)), await failureOf(client.authTest(NEVER))]

    expect(failures.map((failure) => failure instanceof RateLimitedError)).toEqual([true, true, true])
    // The wait counts from the moment the reply came, on the platform's clock, and names no budget: Slack's replies tell of none.
    expect(failures).toMatchObject([
      { retryAt: NOW + 1_250 + 30_000, resource: null },
      { retryAt: null, resource: null },
      { retryAt: NOW + 1_250 + 1_000, resource: null }
    ])
  })

  test("takes the seam's word on a limit before anything its body says, and before what the request names", async () => {
    const bodies = [
      { ok: false, error: "invalid_auth" },
      { ok: false, error: "thread_not_found" },
      { ok: false, error: "invalid_cursor" },
      { ok: true }
    ]
    const named = { thread_not_found: "answer", invalid_cursor: "cursor_expired" } as const
    const limits = bodies.map((body) => json(body, 429, { "retry-after": "30" }))

    expect(await outcomes(limits, named)).toEqual(bodies.map(() => "rate_limited"))
  })

  test("takes a status but a 2xx by itself, its body unread: 401 refused, 403 forbidden, 5xx not answering, any other drift at status", async () => {
    const statuses = [401, 403, 500, 502, 503, 504, 599, 400, 404, 405, 410, 418, 422]
    const words = [
      "auth_failed",
      "forbidden",
      "unavailable",
      "unavailable",
      "unavailable",
      "unavailable",
      "unavailable",
      "schema_drift at status",
      "schema_drift at status",
      "schema_drift at status",
      "schema_drift at status",
      "schema_drift at status",
      "schema_drift at status"
    ]
    // Slack's envelope in a reply of such a status says nothing: what an error there means for the request is no answer either.
    const named = { thread_not_found: "answer", channel_not_found: "stream_gone", invalid_cursor: "cursor_expired" } as const
    const envelopes = [{ ok: true }, ...["thread_not_found", "channel_not_found", "invalid_cursor"].map((error) => ({ ok: false, error }))]
    const gateways = [
      { status: 502, body: "<html><h1>502 Bad Gateway</h1></html>" },
      { status: 500, body: PLANTED }
    ]

    const read: unknown[] = []
    for (const envelope of envelopes) {
      const replies = statuses.map((status) => json(envelope, status))
      read.push(await outcomes(replies, named))
    }

    expect(await outcomes(statuses.map((status) => ({ status })))).toEqual(words)
    expect(read).toEqual(envelopes.map(() => words))
    expect(await outcomes(gateways)).toEqual(["unavailable", "unavailable"])
  })

  test("follows no redirect: a 3xx is drift at its status, and where it points is not asked", async () => {
    const moved = (status: number): RecordedResponse => ({ status, headers: { location: `${API}/${MAYA.sent}` } })
    // The address a redirect names is answered here, so that a request for it would be seen and not refused.
    const platform = platformOn([
      ...[302, 301, 307, 308, 303].map((status) => get(PEOPLE.sent, moved(status))),
      get(MAYA.sent, json({ ok: true }))
    ])
    const client = clientOf(platform)

    const ends: unknown[] = []
    for (let asked = 0; asked < 5; asked++) ends.push(await failureOf(ask(client, PEOPLE)).then(wordOf))

    expect(ends).toEqual(ends.map(() => "schema_drift at status"))
    expect(platform.http.requests.map(({ url }) => url)).toEqual(ends.map(() => `${API}/${PEOPLE.sent}`))
  })
})

describe("what the client logs", () => {
  test("one line a request at debug: the method and the status, and nothing of the query or the token", async () => {
    const platform = platformOn([
      get(HISTORY.sent, json({ ok: true, messages: [], has_more: false })),
      get(MAYA.sent, json({ ok: false, error: "user_not_found" })),
      get(THREAD.sent, json({ ok: false, error: "channel_not_found" })),
      get(PEOPLE.sent, { status: 429, headers: { "retry-after": "30" } }),
      get(PEOPLE.sent, { status: 503, body: "<html>" }),
      authTest(json({ ok: false, error: "invalid_auth" }))
    ])
    const client = clientOf(platform)

    await ask(client, HISTORY)
    await ask(client, MAYA, { user_not_found: "answer" })
    await failureOf(ask(client, THREAD, { channel_not_found: "stream_gone" }))
    await failureOf(ask(client, PEOPLE))
    await failureOf(ask(client, PEOPLE))
    await failureOf(client.authTest(NEVER))
    // A token refused before it is sent makes no request.
    await failureOf(ask(clientOf(platform, { userToken: () => Promise.resolve("xoxb-made-up-token") }), PEOPLE))

    const line = { level: "debug", scope: "slack", event: "request" }
    expect(platform.logger.records).toEqual([
      { ...line, fields: { method: "conversations.history", status: 200 } },
      { ...line, fields: { method: "users.info", status: 200 } },
      { ...line, fields: { method: "conversations.replies", status: 200 } },
      { ...line, fields: { method: "users.list", status: 429 } },
      { ...line, fields: { method: "users.list", status: 503 } },
      { ...line, fields: { method: "auth.test", status: 200 } }
    ])
    platform.logger.assertNoContent(["C0123ABCD", "1733227200", "1733486395", "1733400000", "U0123ABCD", TOKEN, "made-up-token"])
  })

  test("repeats nothing a failing reply says, in a log record or in what it throws", async () => {
    const metadata = { messages: [`[ERROR] ${PLANTED}`], warnings: [PLANTED] }
    const failing = [
      json({ ok: false, error: "invalid_auth", warning: PLANTED, response_metadata: metadata }),
      json({ ok: false, error: PLANTED, response_metadata: metadata }),
      json({ ok: false, error: "heron_lantern_glows" }),
      json({ ok: false, error: "missing_scope", needed: PLANTED, provided: PLANTED }),
      json({ ok: false, error: "ratelimited", response_metadata: metadata }),
      { status: 429, headers: { "retry-after": "30" }, body: PLANTED },
      json({ ok: false, error: PLANTED }, 500),
      { status: 200, body: `<html>${PLANTED}</html>` },
      json({ ok: PLANTED }),
      json({ ok: true, response_metadata: { next_cursor: { PLANTED } } })
    ]
    const platform = platformOn(failing.map((response) => get(PEOPLE.sent, response)))
    const client = clientOf(platform)

    const failures: unknown[] = []
    for (const _ of failing) failures.push(await failureOf(ask(client, PEOPLE)))

    expect(failures.map(wordOf)).toEqual([
      "auth_failed",
      "schema_drift at error",
      "schema_drift at error",
      "forbidden",
      "rate_limited",
      "rate_limited",
      "unavailable",
      "schema_drift at (root)",
      "schema_drift at ok",
      "schema_drift at response_metadata.next_cursor"
    ])
    expect(inspect(failures)).not.toMatch(/heron|lantern/i)
    platform.logger.assertNoContent([PLANTED, "heron", "lantern"])
    expect(platform.logger.records).toHaveLength(failing.length)
  })
})

describe("Slack's host and its limits", () => {
  test("is slack.com alone, whose replies tell of no budget: a 429 limits, with retry-after in seconds", () => {
    expect(SLACK_HOSTS).toEqual(["slack.com"])
    expect(SLACK_RATE_PROFILE).toStrictEqual({ budgets: [], resourceHeader: null, resetUnit: "seconds", limitedUntilReset: false })
    expect([PACE_MS, SLOW_PACE_MS, REQUESTS_AHEAD]).toEqual([1_500, 3_000, 20])
  })
})

describe("the pace of an account's reads", () => {
  test("lets one conversation send 20 requests at once, and the 21st 1,500 ms later, not 1 ms sooner", () => {
    const one = conversationPace(1)

    const first = burst(one, NOW)
    expect([first.sent, first.wait]).toEqual([20, 1_500])
    expect(paceWait(first.paceUntil, NOW + 1_499, one)).toBe(1)
    // Then one request every 1,500 ms.
    const second = burst(one, NOW + 1_500, first.paceUntil)
    expect([second.sent, second.wait]).toEqual([1, 1_500])
    expect(paceWait(second.paceUntil, NOW + 2_999, one)).toBe(1)
    expect(burst(one, NOW + 3_000, second.paceUntil).sent).toBe(1)
    expect(one).toStrictEqual({ stepMs: 1_500, aheadMs: 28_500 })
  })

  test("lets each of three conversations send 6 at once and the 7th 4,500 ms later, and each of twenty 1, then 1 every 30,000 ms", () => {
    const three = conversationPace(3)
    const twenty = conversationPace(20)

    const fromThree = burst(three, NOW)
    const fromTwenty = burst(twenty, NOW)

    expect([fromThree.sent, fromThree.wait, paceWait(fromThree.paceUntil, NOW + 4_499, three)]).toEqual([6, 4_500, 1])
    expect(burst(three, NOW + 4_500, fromThree.paceUntil).sent).toBe(1)
    expect([fromTwenty.sent, fromTwenty.wait, paceWait(fromTwenty.paceUntil, NOW + 29_999, twenty)]).toEqual([1, 30_000, 1])
    expect(burst(twenty, NOW + 30_000, fromTwenty.paceUntil).sent).toBe(1)
    expect([three, twenty]).toStrictEqual([
      { stepMs: 4_500, aheadMs: 22_500 },
      { stepMs: 30_000, aheadMs: 0 }
    ])
  })

  test("keeps K conversations from 1 to 20 read at once to 20 requests ahead and 40 a minute, all of them together", () => {
    const counts = Array.from({ length: 20 }, (_, index) => index + 1)
    const paces = counts.map((conversations) => conversationPace(conversations))

    // How many all of them send at once, together; and how many a minute once those have gone.
    const ahead = paces.map(({ stepMs, aheadMs }, index) => (index + 1) * (aheadMs / stepMs + 1))
    const aMinute = paces.map(({ stepMs }, index) => ((index + 1) * 60_000) / stepMs)
    expect(ahead).toEqual([20, 20, 18, 20, 20, 18, 14, 16, 18, 20, 11, 12, 13, 14, 15, 16, 17, 18, 19, 20])
    expect(ahead.every((requests) => requests <= REQUESTS_AHEAD)).toBe(true)
    expect(aMinute).toEqual(counts.map(() => 40))

    // Each sending as soon as its pace lets it, all of them together send their n-th request no sooner than 1,500 ms times n
    // less 20 after they start, as 20 ahead and then 40 a minute allow, and no later than 1,500 ms times n, as 40 a minute ask.
    for (const conversations of counts) {
      const times = sentTogether(conversations, 440)
      const early = times.filter((at, index) => at < PACE_MS * (index + 1 - REQUESTS_AHEAD))
      const late = times.filter((at, index) => at > PACE_MS * (index + 1))
      expect({ conversations, sent: times.length, early, late }).toEqual({ conversations, sent: 440, early: [], late: [] })
    }
  })

  test("lets the people's read send 10 requests of users.list at once, and the 11th 1,500 ms later", () => {
    let nine: number | null = null
    for (let sent = 0; sent < 9; sent++) nine = paced(nine, NOW, PEOPLE_PACE)
    const all = burst(PEOPLE_PACE, NOW)

    // Before the tenth, 27,000 ms are owed, within the 28,500 allowed; before the eleventh, 30,000.
    expect([nine, paceWait(nine, NOW, PEOPLE_PACE)]).toEqual([NOW + 27_000, 0])
    expect([all.sent, all.wait, all.paceUntil]).toEqual([10, 1_500, NOW + 30_000])
    expect(burst(PEOPLE_PACE, NOW + 1_500, all.paceUntil).sent).toBe(1)
    expect(PEOPLE_PACE).toStrictEqual({ stepMs: 3_000, aheadMs: 28_500 })
  })

  test("starts each read with its whole allowance, and gives no more for time a read spent idle", () => {
    const one = conversationPace(1)

    // Nothing owed is the same as what is owed already past.
    expect([paceWait(null, NOW, one), paced(null, NOW, one)]).toEqual([0, NOW + 1_500])
    expect([paceWait(NOW - 60_000, NOW, one), paced(NOW - 60_000, NOW, one)]).toEqual([0, NOW + 1_500])
    expect(burst(one, NOW, NOW - 3_600_000).sent).toBe(20)
    // What is owed ahead of now is added to, and waited for only beyond the allowance.
    expect([paceWait(NOW + 28_500, NOW, one), paced(NOW + 28_500, NOW, one)]).toEqual([0, NOW + 30_000])
    expect(paceWait(NOW + 28_501, NOW, one)).toBe(1)
    expect(paceWait(NOW + 1_000_000, NOW + 500, one)).toBe(1_000_000 - 500 - 28_500)
    // With twenty conversations, the first request of each read still goes at once.
    expect(paceWait(null, NOW, conversationPace(20))).toBe(0)
  })

  test("counts no conversation as one, and lets each of more than twenty send one request at a time", () => {
    expect(conversationPace(0)).toStrictEqual(conversationPace(1))
    expect([conversationPace(21), conversationPace(40)]).toStrictEqual([
      { stepMs: 31_500, aheadMs: 0 },
      { stepMs: 60_000, aheadMs: 0 }
    ])
  })
})
