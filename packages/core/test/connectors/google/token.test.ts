import { inspect } from "node:util"
import { describe, expect, test } from "vitest"
import { ConnectorError, RateLimitedError, SchemaDriftError } from "../../../src/connectors/errors"
import {
  CALENDAR_SCOPE,
  createAccessTokens,
  GOOGLE_HOSTS,
  GOOGLE_RATE_PROFILE,
  googleAddresses,
  refreshAccessToken,
  revokeGrant,
  TOKEN_MARGIN_MS,
  type GoogleCredential
} from "../../../src/connectors/google/token"
import { allowSource } from "../../../src/connectors/registry"
import { createAllowList, HostNotAllowedError, type AllowList } from "../../../src/platform/http"
import {
  FakeClock,
  MemoryLogger,
  RecordedHttp,
  type RecordedExchange,
  type RecordedResponse,
  type UnreachableExchange
} from "../../../src/testing/index"

// Google's replies here are written from its pages on OAuth for installed apps and its answers to made-up requests, as of 2026-12-06,
// not recorded: those pages do not promise the `id_token` a refresh answers here, and revoking a token Google does not hold answers 400.

/** Where the clock of every test stands. */
const NOW = Date.parse("2026-12-07T15:00:00.000Z")
/** A signal nothing aborts. */
const NEVER = new AbortController().signal
const TOKEN_URL = "https://oauth2.googleapis.com/token"
const REVOKE_URL = "https://oauth2.googleapis.com/revoke"
/** None has the form of Google's own, so that no secret scan takes one for a credential. The refresh token holds a `/` as Google's do. */
const CREDENTIAL: GoogleCredential = {
  clientId: "made-up-client.apps.googleusercontent.com",
  clientSecret: "made-up-client-secret",
  refreshToken: "made-up/refresh+token"
}
/** The refresh token as a form writes it. */
const WRITTEN_REFRESH_TOKEN = "made-up%2Frefresh%2Btoken"
const ACCOUNT = "account-1"
const GRANTED_SCOPES = `${CALENDAR_SCOPE} openid https://www.googleapis.com/auth/userinfo.email`
/** A made-up text, put where Google writes words of its own: nothing of it may be repeated. */
const PLANTED = "cobalt-orchard rings at noon"
/** What an ID token Google issued to the client says of Maya. */
const MAYA = {
  iss: "https://accounts.google.com",
  azp: CREDENTIAL.clientId,
  aud: CREDENTIAL.clientId,
  sub: "104912385077395625517",
  email: "maya.okafor@example.com",
  email_verified: true,
  iat: 1_796_655_600,
  exp: 1_796_659_200
}

interface Seams {
  http: RecordedHttp
  clock: FakeClock
  logger: MemoryLogger
  allowList: AllowList
}

/** A double that plays `exchanges` back on a clock at NOW, with Google's hosts allowed as a core allows them, or a stand-in's in their place. */
function seamsOn(exchanges: Array<RecordedExchange | UnreachableExchange>, endpoint?: string): Seams {
  const allowList = createAllowList()
  allowSource(allowList, { hosts: GOOGLE_HOSTS, rateProfile: GOOGLE_RATE_PROFILE }, endpoint)
  const clock = new FakeClock(NOW)
  const logger = new MemoryLogger()
  return { http: new RecordedHttp(exchanges, { allowList, clock, logger }), clock, logger, allowList }
}

/** A POST to `url`, and the reply played back for it. Its body is asserted on `requests`. */
function post(url: string, response: RecordedResponse): RecordedExchange {
  return { request: { method: "POST", url }, response }
}

/** A reply whose body is JSON. */
function json(body: unknown, status = 200, headers: Record<string, string> = {}): RecordedResponse {
  return { status, headers, body: JSON.stringify(body) }
}

/** An ID token of the form Google's are, whose payload is `claims`; its header and its signature are made up, and never read. */
function idToken(claims: unknown): string {
  const header = { alg: "RS256", kid: "made-up-key", typ: "JWT" }
  return `${base64url(header)}.${base64url(claims)}.made-up-signature`
}

function base64url(value: unknown): string {
  return Buffer.from(JSON.stringify(value)).toString("base64url")
}

/** What Google answers a refresh it grants: a token of about an hour, the scopes granted and an ID token, unless `more` says otherwise. */
function granted(value = "made-up-access-token", more: Record<string, unknown> = {}): Record<string, unknown> {
  return { access_token: value, expires_in: 3_599, scope: GRANTED_SCOPES, token_type: "Bearer", id_token: idToken(MAYA), ...more }
}

/** What a promise rejects with, or undefined when it resolves. */
function failureOf(promise: Promise<unknown>): Promise<unknown> {
  return promise.then(
    () => undefined,
    (err: unknown) => err
  )
}

/** A failure in a word: a typed error's code, with where a reply did not fit; any other error by its name. */
function wordOf(failure: unknown): unknown {
  if (failure instanceof SchemaDriftError) return `${failure.code} at ${failure.path}`
  if (failure instanceof ConnectorError) return failure.code
  return failure instanceof Error ? failure.name : failure
}

/** What each of `responses` to a refresh comes to, each played to a refresh of its own: `ok`, or the failure in a word. */
async function refreshesOf(responses: Array<RecordedResponse | "unreachable">): Promise<unknown[]> {
  const ends: unknown[] = []
  for (const response of responses) {
    const seams = seamsOn([{ request: { method: "POST", url: TOKEN_URL }, response }])
    ends.push(await refreshAccessToken(seams, TOKEN_URL, CREDENTIAL, NEVER).then(() => "ok", wordOf))
  }
  return ends
}

/** Who the grant acts as, by a refresh whose reply carries `token` as its ID token. */
async function identityBy(token: string): Promise<unknown> {
  const seams = seamsOn([post(TOKEN_URL, json(granted("made-up-access-token", { id_token: token })))])
  return (await refreshAccessToken(seams, TOKEN_URL, CREDENTIAL, NEVER)).identity
}

/** Gives the code under test its turns with no time passing: it runs on until it waits for a reply or for the clock. */
async function turns(clock: FakeClock): Promise<void> {
  for (let turn = 0; turn < 20; turn++) await clock.turn()
}

describe("Google's hosts and addresses", () => {
  test("are its token endpoint and its calendar server, whose replies tell of no budget", () => {
    expect(GOOGLE_HOSTS).toEqual(["calendarmcp.googleapis.com", "oauth2.googleapis.com"])
    expect(GOOGLE_RATE_PROFILE).toStrictEqual({ budgets: [], resourceHeader: null, resetUnit: "seconds", limitedUntilReset: false })
    expect(CALENDAR_SCOPE).toBe("https://www.googleapis.com/auth/calendar.events.readonly")
    expect(TOKEN_MARGIN_MS).toBe(60_000)
  })

  test("are Google's own, each on one of its hosts, or three paths under a stand-in's address", () => {
    const own = googleAddresses()

    expect(own).toStrictEqual({
      token: TOKEN_URL,
      revoke: REVOKE_URL,
      calendar: "https://calendarmcp.googleapis.com/mcp/v1"
    })
    expect(Object.values(own).every((address) => GOOGLE_HOSTS.includes(new URL(address).host))).toBe(true)
    expect(googleAddresses("http://localhost:4010/")).toStrictEqual({
      token: "http://localhost:4010/token",
      revoke: "http://localhost:4010/revoke",
      calendar: "http://localhost:4010/mcp/v1"
    })
  })
})

describe("a refresh", () => {
  test("posts the grant as a form, field by field, and asks for JSON", async () => {
    const seams = seamsOn([post(TOKEN_URL, json(granted()))])

    await refreshAccessToken(seams, TOKEN_URL, CREDENTIAL, NEVER)

    expect(seams.http.requests).toHaveLength(1)
    const [asked] = seams.http.requests
    expect(asked?.method).toBe("POST")
    expect(asked?.url).toBe(TOKEN_URL)
    expect(asked?.headers).toStrictEqual({ "content-type": "application/x-www-form-urlencoded", accept: "application/json" })
    expect([...new URLSearchParams(asked?.body)]).toEqual([
      ["grant_type", "refresh_token"],
      ["refresh_token", CREDENTIAL.refreshToken],
      ["client_id", CREDENTIAL.clientId],
      ["client_secret", CREDENTIAL.clientSecret]
    ])
    // Written as a form is: the refresh token's `/` and `+` are escaped.
    expect(asked?.body).toContain(`refresh_token=${WRITTEN_REFRESH_TOKEN}&`)
  })

  test("takes the token, when it stops working counted from the reply's arrival, the scopes granted and who it acts as", async () => {
    const seams = seamsOn([post(TOKEN_URL, { ...json(granted()), afterMs: 2_000 })])

    const refreshing = refreshAccessToken(seams, TOKEN_URL, CREDENTIAL, NEVER)
    await turns(seams.clock)
    seams.clock.advance(2_000)

    expect(await refreshing).toStrictEqual({
      value: "made-up-access-token",
      expiresAt: NOW + 2_000 + 3_599_000,
      scopes: [CALENDAR_SCOPE, "openid", "https://www.googleapis.com/auth/userinfo.email"],
      identity: { ref: "google:user:104912385077395625517", name: "maya.okafor@example.com" }
    })
  })

  test("names no scopes and nobody when the reply names neither", async () => {
    const seams = seamsOn([post(TOKEN_URL, json({ access_token: "made-up-access-token", expires_in: 3_599, token_type: "Bearer" }))])

    const token = await refreshAccessToken(seams, TOKEN_URL, CREDENTIAL, NEVER)

    expect([token.scopes, token.identity]).toEqual([null, null])
  })

  test("takes a token type of bearer in any case", async () => {
    const types = ["Bearer", "bearer", "BEARER"]

    expect(await refreshesOf(types.map((type) => json(granted("made-up-access-token", { token_type: type }))))).toEqual(["ok", "ok", "ok"])
  })

  test("reads a token of another type, one with no time left, and a reply without a token as drift", async () => {
    const misfits = [
      json(granted("made-up-access-token", { token_type: "MAC" })),
      json(granted("made-up-access-token", { expires_in: 0 })),
      json(granted("made-up-access-token", { expires_in: -1 })),
      json(granted("made-up-access-token", { expires_in: "3599" })),
      json({ expires_in: 3_599, scope: GRANTED_SCOPES, token_type: "Bearer" }),
      json(granted("")),
      { status: 200, body: "<html>" }
    ]

    expect(await refreshesOf(misfits)).toEqual([
      "schema_drift at token_type",
      "schema_drift at expires_in",
      "schema_drift at expires_in",
      "schema_drift at expires_in",
      "schema_drift at access_token",
      "schema_drift at access_token",
      "schema_drift at (root)"
    ])
  })

  test("throws a grant or a client Google refuses, at 400 or 401, as a refused credential", async () => {
    const refusals = ["invalid_grant", "invalid_client", "deleted_client", "unauthorized_client"]
    const replies = refusals.flatMap((error) => [json({ error, error_description: PLANTED }, 400), json({ error }, 401)])

    expect(await refreshesOf(replies)).toEqual(replies.map(() => "auth_failed"))
  })

  test("reads any other reply by its status: a limit, Google not answering, and drift", async () => {
    const replies: Array<RecordedResponse | "unreachable"> = [
      json({ error: "invalid_request", error_description: PLANTED }, 400),
      json({ error: "Invalid_Grant" }, 400),
      { status: 400, body: "<html>" },
      json({ error: "invalid_token" }, 401),
      json({ error: "invalid_grant" }, 403),
      json({ error: "rate_limit_exceeded" }, 429),
      { status: 503 },
      "unreachable",
      { status: 302, headers: { location: "https://accounts.google.com/" } }
    ]

    expect(await refreshesOf(replies)).toEqual([
      "schema_drift at status",
      "schema_drift at status",
      "schema_drift at status",
      "auth_failed",
      "forbidden",
      "rate_limited",
      "unavailable",
      "unavailable",
      "schema_drift at status"
    ])
  })

  test("is limited until the reply's arrival plus its retry-after, or with no time where it names none", async () => {
    const seams = seamsOn([
      post(TOKEN_URL, { status: 429, headers: { "retry-after": "30" }, afterMs: 1_250 }),
      post(TOKEN_URL, { status: 429 })
    ])

    const refreshing = failureOf(refreshAccessToken(seams, TOKEN_URL, CREDENTIAL, NEVER))
    await turns(seams.clock)
    seams.clock.advance(1_250)
    const failures = [await refreshing, await failureOf(refreshAccessToken(seams, TOKEN_URL, CREDENTIAL, NEVER))]

    expect(failures.map((failure) => failure instanceof RateLimitedError)).toEqual([true, true])
    expect(failures).toMatchObject([
      { retryAt: NOW + 1_250 + 30_000, resource: null },
      { retryAt: null, resource: null }
    ])
  })

  test("reaches the token address of a stand-in for Google", async () => {
    const seams = seamsOn([post("http://localhost:4010/token", json(granted()))], "http://localhost:4010")

    const token = await refreshAccessToken(seams, googleAddresses("http://localhost:4010").token, CREDENTIAL, NEVER)

    expect(token.value).toBe("made-up-access-token")
    expect(seams.http.requests.map(({ url }) => url)).toEqual(["http://localhost:4010/token"])
  })

  test("repeats nothing of the credential or of what Google says, in a log record or in what it throws", async () => {
    const failing = [
      json({ error: "invalid_grant", error_description: PLANTED }, 400),
      json({ error: "invalid_client", error_description: PLANTED }, 401),
      json({ error: "invalid_request", error_description: PLANTED, error_uri: PLANTED }, 400),
      json({ error: PLANTED }, 400),
      { status: 429, headers: { "retry-after": "30" }, body: PLANTED },
      { status: 503, body: PLANTED },
      { status: 200, body: `<html>${PLANTED}</html>` },
      json(granted(PLANTED, { token_type: PLANTED })),
      json(granted(PLANTED, { expires_in: PLANTED }))
    ]
    const seams = seamsOn([...failing.map((response) => post(TOKEN_URL, response)), post(REVOKE_URL, { status: 503, body: PLANTED })])

    const failures: unknown[] = []
    for (const _ of failing) failures.push(await failureOf(refreshAccessToken(seams, TOKEN_URL, CREDENTIAL, NEVER)))
    failures.push(await failureOf(revokeGrant(seams, REVOKE_URL, CREDENTIAL.refreshToken, NEVER)))
    // A refusal of the seam's own is logged, and its words are the host's alone.
    failures.push(await failureOf(refreshAccessToken(seams, "https://oauth2.example.com/token", CREDENTIAL, NEVER)))

    expect(failures.map(wordOf)).toEqual([
      "auth_failed",
      "auth_failed",
      "schema_drift at status",
      "schema_drift at status",
      "rate_limited",
      "unavailable",
      "schema_drift at (root)",
      "schema_drift at token_type",
      "schema_drift at expires_in",
      "unavailable",
      "HostNotAllowedError"
    ])
    const written = inspect(failures)
    for (const secret of [PLANTED, "cobalt", "orchard", CREDENTIAL.refreshToken, WRITTEN_REFRESH_TOKEN, CREDENTIAL.clientSecret]) {
      expect(written).not.toContain(secret)
    }
    expect(seams.logger.records).toEqual([{ level: "warn", scope: "http", event: "refused", fields: { host: "oauth2.example.com" } }])
    seams.logger.assertNoContent([PLANTED, "cobalt", "orchard", CREDENTIAL.refreshToken, WRITTEN_REFRESH_TOKEN, CREDENTIAL.clientSecret])
  })
})

describe("who a grant acts as", () => {
  test("is read from an ID token Google issued to this client, by either form of Google's name", async () => {
    const maya = { ref: "google:user:104912385077395625517", name: "maya.okafor@example.com" }

    expect(await identityBy(idToken(MAYA))).toStrictEqual(maya)
    expect(await identityBy(idToken({ ...MAYA, iss: "accounts.google.com" }))).toStrictEqual(maya)
  })

  test("is nobody for an ID token of another client or another issuer, or of no three parts of base64url JSON", async () => {
    const others = [
      idToken({ ...MAYA, aud: "another-client.apps.googleusercontent.com" }),
      idToken({ ...MAYA, iss: "https://accounts.example.com" }),
      idToken({ ...MAYA, sub: "" }),
      idToken({ ...MAYA, sub: undefined }),
      idToken(["not", "claims"]),
      `${base64url({ alg: "RS256" })}.${Buffer.from("not json").toString("base64url")}.made-up-signature`,
      // Node's decoder would skip the `!` and read Maya's claims whole.
      `${base64url({ alg: "RS256" })}.${base64url(MAYA).slice(0, 10)}!${base64url(MAYA).slice(10)}.made-up-signature`,
      "made-up.id.token",
      `${base64url({ alg: "RS256" })}.${base64url(MAYA)}`,
      `${idToken(MAYA)}.made-up-fourth-part`,
      ""
    ]

    const identities: unknown[] = []
    for (const token of others) identities.push(await identityBy(token))

    expect(identities).toEqual(others.map(() => null))
  })

  test("is named by the person's id where Google does not vouch for the email, or gives none", async () => {
    const unvouched = await identityBy(idToken({ ...MAYA, email_verified: false }))
    const unnamed = await identityBy(idToken({ ...MAYA, email: undefined, email_verified: undefined }))
    const unsaid = await identityBy(idToken({ ...MAYA, email_verified: undefined }))

    expect([unvouched, unnamed, unsaid]).toStrictEqual([
      { ref: "google:user:104912385077395625517", name: "104912385077395625517" },
      { ref: "google:user:104912385077395625517", name: "104912385077395625517" },
      { ref: "google:user:104912385077395625517", name: "maya.okafor@example.com" }
    ])
  })
})

describe("the access tokens the core holds", () => {
  test("reuse an account's token while 60,000 ms of it are left, and refresh it 1 ms later", async () => {
    const hour = { expires_in: 3_600 }
    const seams = seamsOn([post(TOKEN_URL, json(granted("made-up-first", hour))), post(TOKEN_URL, json(granted("made-up-second", hour)))])
    const tokens = createAccessTokens(seams)

    const first = await tokens.get(ACCOUNT, CREDENTIAL, TOKEN_URL, NEVER)
    seams.clock.advance(3_540_000)
    const reused = await tokens.get(ACCOUNT, CREDENTIAL, TOKEN_URL, NEVER)
    const requestsWhileLeft = seams.http.requests.length
    seams.clock.advance(1)
    const refreshed = await tokens.get(ACCOUNT, CREDENTIAL, TOKEN_URL, NEVER)

    expect([first.value, reused.value, refreshed.value]).toEqual(["made-up-first", "made-up-first", "made-up-second"])
    expect(first.expiresAt).toBe(NOW + 3_600_000)
    expect([requestsWhileLeft, seams.http.requests.length]).toEqual([1, 2])
  })

  test("share one refresh between two calls made while it runs", async () => {
    const seams = seamsOn([post(TOKEN_URL, { ...json(granted("made-up-shared")), afterMs: 500 })])
    const tokens = createAccessTokens(seams)

    const one = tokens.get(ACCOUNT, CREDENTIAL, TOKEN_URL, NEVER)
    await turns(seams.clock)
    const other = tokens.get(ACCOUNT, CREDENTIAL, TOKEN_URL, NEVER)
    seams.clock.advance(500)

    expect([(await one).value, (await other).value]).toEqual(["made-up-shared", "made-up-shared"])
    expect(seams.http.requests).toHaveLength(1)
  })

  test("refresh for another refresh token, and keep each account's token apart", async () => {
    const renewed = { ...CREDENTIAL, refreshToken: "made-up/renewed+token" }
    const seams = seamsOn([
      post(TOKEN_URL, json(granted("made-up-first"))),
      post(TOKEN_URL, json(granted("made-up-renewed"))),
      post(TOKEN_URL, json(granted("made-up-other-account")))
    ])
    const tokens = createAccessTokens(seams)

    const values = [
      (await tokens.get(ACCOUNT, CREDENTIAL, TOKEN_URL, NEVER)).value,
      (await tokens.get(ACCOUNT, renewed, TOKEN_URL, NEVER)).value,
      (await tokens.get(ACCOUNT, renewed, TOKEN_URL, NEVER)).value,
      (await tokens.get("account-2", CREDENTIAL, TOKEN_URL, NEVER)).value,
      (await tokens.get(ACCOUNT, renewed, TOKEN_URL, NEVER)).value
    ]

    expect(values).toEqual(["made-up-first", "made-up-renewed", "made-up-renewed", "made-up-other-account", "made-up-renewed"])
    expect(seams.http.requests.map(({ body }) => new URLSearchParams(body).get("refresh_token"))).toEqual([
      CREDENTIAL.refreshToken,
      renewed.refreshToken,
      CREDENTIAL.refreshToken
    ])
  })

  test("refresh after a drop, and keep nothing of a refresh that was under way when it came", async () => {
    const seams = seamsOn([
      post(TOKEN_URL, json(granted("made-up-first"))),
      post(TOKEN_URL, { ...json(granted("made-up-under-way")), afterMs: 1_000 }),
      post(TOKEN_URL, json(granted("made-up-after-drop")))
    ])
    const tokens = createAccessTokens(seams)

    const first = await tokens.get(ACCOUNT, CREDENTIAL, TOKEN_URL, NEVER)
    tokens.drop(ACCOUNT)
    const underWay = tokens.get(ACCOUNT, CREDENTIAL, TOKEN_URL, NEVER)
    await turns(seams.clock)
    tokens.drop(ACCOUNT)
    seams.clock.advance(1_000)
    const values = [first.value, (await underWay).value, (await tokens.get(ACCOUNT, CREDENTIAL, TOKEN_URL, NEVER)).value]

    expect(values).toEqual(["made-up-first", "made-up-under-way", "made-up-after-drop"])
    expect(seams.http.requests).toHaveLength(3)
  })

  test("keep no refresh that failed: the next call asks again", async () => {
    const seams = seamsOn([post(TOKEN_URL, { status: 503 }), post(TOKEN_URL, json(granted("made-up-taken")))])
    const tokens = createAccessTokens(seams)

    const failure = await failureOf(tokens.get(ACCOUNT, CREDENTIAL, TOKEN_URL, NEVER))
    const taken = await tokens.get(ACCOUNT, CREDENTIAL, TOKEN_URL, NEVER)

    expect([wordOf(failure), taken.value]).toEqual(["unavailable", "made-up-taken"])
    expect(seams.http.requests).toHaveLength(2)
  })

  test("forget only the refresh that failed: one a drop began while it ran is still shared, and its token reused", async () => {
    const seams = seamsOn([
      post(TOKEN_URL, { status: 503, afterMs: 1_000 }),
      post(TOKEN_URL, { ...json(granted("made-up-after-drop")), afterMs: 2_000 })
    ])
    const tokens = createAccessTokens(seams)

    const failing = failureOf(tokens.get(ACCOUNT, CREDENTIAL, TOKEN_URL, NEVER))
    await turns(seams.clock)
    tokens.drop(ACCOUNT)
    const afterDrop = tokens.get(ACCOUNT, CREDENTIAL, TOKEN_URL, NEVER)
    await turns(seams.clock)
    seams.clock.advance(1_000)
    const failure = await failing
    const sharing = tokens.get(ACCOUNT, CREDENTIAL, TOKEN_URL, NEVER)
    seams.clock.advance(1_000)
    const values = [(await afterDrop).value, (await sharing).value, (await tokens.get(ACCOUNT, CREDENTIAL, TOKEN_URL, NEVER)).value]

    expect([wordOf(failure), ...values]).toEqual(["unavailable", "made-up-after-drop", "made-up-after-drop", "made-up-after-drop"])
    expect(seams.http.requests).toHaveLength(2)
  })
})

describe("revoking a grant", () => {
  test("posts the refresh token as a form, and ends when Google revokes the grant or holds no such grant", async () => {
    const seams = seamsOn([
      post(REVOKE_URL, { status: 200 }),
      post(REVOKE_URL, json({ error: "invalid_token", error_description: PLANTED }, 400))
    ])

    const ends = [
      await failureOf(revokeGrant(seams, REVOKE_URL, CREDENTIAL.refreshToken, NEVER)),
      await failureOf(revokeGrant(seams, REVOKE_URL, CREDENTIAL.refreshToken, NEVER))
    ]

    expect(ends).toEqual([undefined, undefined])
    const asked = {
      method: "POST",
      url: REVOKE_URL,
      headers: { "content-type": "application/x-www-form-urlencoded", accept: "application/json" },
      body: `token=${WRITTEN_REFRESH_TOKEN}`
    }
    expect(seams.http.requests).toMatchObject([asked, asked])
    expect([...new URLSearchParams(seams.http.requests[0]?.body)]).toEqual([["token", CREDENTIAL.refreshToken]])
  })

  test("rejects as Google not answering on a 503, and reads any other status as every request does", async () => {
    const seams = seamsOn([
      post(REVOKE_URL, { status: 503 }),
      { request: { method: "POST", url: REVOKE_URL }, response: "unreachable" },
      post(REVOKE_URL, { status: 429 }),
      post(REVOKE_URL, { status: 401 })
    ])

    const failures: unknown[] = []
    for (let asked = 0; asked < 4; asked++) failures.push(await failureOf(revokeGrant(seams, REVOKE_URL, CREDENTIAL.refreshToken, NEVER)))

    expect(failures.map(wordOf)).toEqual(["unavailable", "unavailable", "rate_limited", "auth_failed"])
  })

  test("hands its request to the HTTP seam before it returns, so a host taken off the allow-list straight after still sends it", async () => {
    const seams = seamsOn([post(REVOKE_URL, { status: 200 }), post(REVOKE_URL, { status: 200 })])

    const revoking = revokeGrant(seams, REVOKE_URL, CREDENTIAL.refreshToken, NEVER)
    // As the removal of an account does, once it has handed the revocation on.
    seams.allowList.revoke("oauth2.googleapis.com")
    const end = await failureOf(revoking)
    const later = await failureOf(revokeGrant(seams, REVOKE_URL, CREDENTIAL.refreshToken, NEVER))

    expect(end).toBeUndefined()
    expect(seams.http.requests.map(({ url, body }) => `${url} ${body}`)).toEqual([`${REVOKE_URL} token=${WRITTEN_REFRESH_TOKEN}`])
    expect(later).toBeInstanceOf(HostNotAllowedError)
  })
})
