import { describeIssues, type SourceSecretSlot } from "@kuroko/protocol"
import { describe, expect, test } from "vitest"
import type { Batch, Connector } from "../../../src/connectors/contract"
import { ConnectorError, SecretNotHeldError } from "../../../src/connectors/errors"
import {
  createGoogleConnector,
  GOOGLE_SOURCE,
  googleCredential,
  googleOptionsSchema,
  type GoogleConnectorOptions
} from "../../../src/connectors/google/index"
import { CALENDAR_SCOPE, GOOGLE_HOSTS, GOOGLE_RATE_PROFILE, type GoogleCredential } from "../../../src/connectors/google/token"
import { allowSource } from "../../../src/connectors/registry"
import { createAllowList } from "../../../src/platform/http"
import { createTestPlatform, FakeClock, type RecordedExchange, type RecordedResponse, type TestPlatform } from "../../../src/testing/index"

// Google's replies here are written from its pages on OAuth for installed apps, as of 2026-12-06, not recorded: a refresh answers
// `access_token`, `expires_in`, `scope`, `token_type` "Bearer" and the `id_token` beside them, which the pages do not promise of a
// refresh; a refused grant is a 400 `invalid_grant`, an unknown client a 401 `invalid_client`. Made up: the client, the grant and
// Maya Okafor.

/** Where the clock of every test stands. */
const NOW = Date.parse("2026-12-07T15:00:00.000Z")
/** A signal nothing aborts. */
const NEVER = new AbortController().signal
const TOKEN_URL = "https://oauth2.googleapis.com/token"
/** An address on this Mac in place of Google's own. */
const STAND_IN = "http://localhost:4010"
/** None has the form of Google's own, so that no secret scan takes one for a credential. */
const CREDENTIAL: GoogleCredential = {
  clientId: "made-up-client.apps.googleusercontent.com",
  clientSecret: "made-up-client-secret",
  refreshToken: "made-up/refresh+token"
}
/** What an ID token Google issued to the client says of Maya. */
const MAYA = {
  iss: "https://accounts.google.com",
  aud: CREDENTIAL.clientId,
  sub: "104912385077395625517",
  email: "maya.okafor@example.com",
  email_verified: true
}
const IDENTITY = { ref: "google:user:104912385077395625517", name: "maya.okafor@example.com" }
/** A made-up text, put where Google writes words of its own: nothing of it may be repeated. */
const PLANTED = "cobalt-orchard rings at noon"

/** A platform whose clock stands at NOW and whose HTTP double plays `recordings` back, Google's hosts allowed as a core allows them. */
function platformOn(recordings: RecordedExchange[], endpoint?: string): TestPlatform {
  const allowList = createAllowList()
  allowSource(allowList, { hosts: GOOGLE_HOSTS, rateProfile: GOOGLE_RATE_PROFILE }, endpoint)
  return createTestPlatform({ clock: new FakeClock(NOW), allowList, recordings })
}

/** The connector of an account that holds the made-up credential, on a platform that plays `recordings` back. */
function connectorOn(
  recordings: RecordedExchange[],
  rest: Partial<GoogleConnectorOptions> = {},
  endpoint?: string
): { platform: TestPlatform; connector: Connector } {
  const platform = platformOn(recordings, endpoint)
  const { http, clock } = platform
  return { platform, connector: createGoogleConnector({ http, clock, credential: () => Promise.resolve(CREDENTIAL), ...rest }) }
}

/** A refresh posted to `url`, and the reply played back for it. Its body is asserted on `requests`. */
function refresh(response: RecordedResponse, url = TOKEN_URL): RecordedExchange {
  return { request: { method: "POST", url }, response }
}

/** A reply whose body is JSON. */
function json(body: unknown, status = 200): RecordedResponse {
  return { status, headers: {}, body: JSON.stringify(body) }
}

/** What Google answers a refresh it grants, unless `more` says otherwise: a token of about an hour, the scopes granted and Maya's ID token. */
function granted(more: Record<string, unknown> = {}): Record<string, unknown> {
  const scope = `${CALENDAR_SCOPE} openid https://www.googleapis.com/auth/userinfo.email`
  return { access_token: "made-up-access-token", expires_in: 3_599, scope, token_type: "Bearer", id_token: idToken(MAYA), ...more }
}

/** An ID token of the form Google's are, whose payload is `claims`; its header and its signature are made up, and never read. */
function idToken(claims: unknown): string {
  const part = (value: unknown): string => Buffer.from(JSON.stringify(value)).toString("base64url")
  return `${part({ alg: "RS256", kid: "made-up-key", typ: "JWT" })}.${part(claims)}.made-up-signature`
}

/** What a promise rejects with, or undefined when it resolves. */
function failureOf(promise: Promise<unknown>): Promise<unknown> {
  return promise.then(
    () => undefined,
    (err: unknown) => err
  )
}

/** A failure in a word: a typed error's code. Anything else stays as it is, for a comparison to show. */
function wordOf(failure: unknown): unknown {
  return failure instanceof ConnectorError ? failure.code : failure
}

/** Gives the code under test its turns with no time passing: it runs on until it waits for a reply or for the clock. */
async function turns(platform: TestPlatform): Promise<void> {
  for (let turn = 0; turn < 20; turn++) await platform.clock.turn()
}

describe("the Google connector", () => {
  test("is Google's, read no more often than every 300 seconds, and lists nothing, reads nothing by id and is pushed nothing", () => {
    const { connector } = connectorOn([])

    expect([GOOGLE_SOURCE, connector.source]).toEqual(["google", "google"])
    expect(connector.capabilities).toStrictEqual({ incremental: false, fidelity: "mirror", push: false, listed: [], pollSeconds: 300 })
    expect([typeof connector.fetch, typeof connector.listIds, typeof connector.subscribe]).toEqual(["undefined", "undefined", "undefined"])
  })

  test("has no stream, and its read of any stream yields nothing, asks for no credential and sends nothing", async () => {
    let asked = 0
    const credential = (): Promise<GoogleCredential> => {
      asked += 1
      return Promise.resolve(CREDENTIAL)
    }
    const { platform, connector } = connectorOn([], { credential })

    const streams = await connector.streams()
    const batches: Batch[] = []
    for (const stream of ["calendar", "primary", "events", ""]) {
      for await (const batch of connector.sync(stream, null, { end: new Date(NOW).toISOString() }, NEVER)) batches.push(batch)
    }

    expect([streams, batches, asked, platform.http.requests]).toEqual([[], [], 0, []])
  })

  test("checks the grant by one refresh at Google's token endpoint, and answers who it acts as and that nothing is wrong", async () => {
    const { platform, connector } = connectorOn([refresh(json(granted()))])

    const check = await connector.check(NEVER)

    expect(check).toStrictEqual({ problem: null, identity: IDENTITY, missing: [], containers: [], expiresAt: null })
    // No request but the refresh: nothing of the calendar is read to check the grant.
    expect(platform.http.requests.map(({ method, url }) => `${method} ${url}`)).toEqual([`POST ${TOKEN_URL}`])
    expect([...new URLSearchParams(platform.http.requests[0]?.body)]).toEqual([
      ["grant_type", "refresh_token"],
      ["refresh_token", CREDENTIAL.refreshToken],
      ["client_id", CREDENTIAL.clientId],
      ["client_secret", CREDENTIAL.clientSecret]
    ])
  })

  test("answers a grant or a client Google refuses as a refused credential that names nobody, and logs nothing of it", async () => {
    const refusals = [json({ error: "invalid_grant", error_description: PLANTED }, 400), json({ error: "invalid_client" }, 401)]

    const checks: unknown[] = []
    for (const response of refusals) {
      const { platform, connector } = connectorOn([refresh(response)])
      checks.push(await connector.check(NEVER))
      platform.logger.assertNoContent([CREDENTIAL.refreshToken, CREDENTIAL.clientSecret, PLANTED])
    }

    expect(checks).toStrictEqual(
      refusals.map(() => ({ problem: "auth_failed", identity: null, missing: [], containers: [], expiresAt: null }))
    )
  })

  test("answers a grant whose scopes leave the calendar's out as lacking it, and one whose reply names no scope as good", async () => {
    const replies = [json(granted({ scope: "openid email" })), json(granted({ scope: "" })), json(granted({ scope: undefined }))]

    const checks: unknown[] = []
    for (const response of replies) checks.push(await connectorOn([refresh(response)]).connector.check(NEVER))

    // Who the grant acts as stands where Google said it: only what it may read is lacking.
    expect(checks).toStrictEqual([
      { problem: "forbidden", identity: IDENTITY, missing: [CALENDAR_SCOPE], containers: [], expiresAt: null },
      { problem: "forbidden", identity: IDENTITY, missing: [CALENDAR_SCOPE], containers: [], expiresAt: null },
      { problem: null, identity: IDENTITY, missing: [], containers: [], expiresAt: null }
    ])
  })

  test("rejects a check that Google did not answer, or answered with a limit, by what kept it from answering", async () => {
    const replies: RecordedResponse[] = [{ status: 503 }, { status: 429 }]

    const failures: unknown[] = []
    for (const response of replies) failures.push(wordOf(await failureOf(connectorOn([refresh(response)]).connector.check(NEVER))))

    expect(failures).toEqual(["unavailable", "rate_limited"])
  })

  test("sends its refresh to the address of a stand-in for Google in place of Google's own", async () => {
    // Only the stand-in's host is allowed here, and only its address is answered: a request to Google's own would be refused.
    const { platform, connector } = connectorOn([refresh(json(granted()), `${STAND_IN}/token`)], { baseUrl: STAND_IN }, STAND_IN)

    const check = await connector.check(NEVER)

    expect(check.problem).toBeNull()
    expect(platform.http.requests.map(({ method, url }) => `${method} ${url}`)).toEqual([`POST ${STAND_IN}/token`])
  })

  test("asks for the account's credential before each check and never when it is built, and passes on that none is held", async () => {
    let asked = 0
    const credential = (): Promise<GoogleCredential> => {
      asked += 1
      return Promise.resolve(CREDENTIAL)
    }
    const { platform, connector } = connectorOn([refresh(json(granted())), refresh(json(granted()))], { credential })
    const notHeld = new SecretNotHeldError("refreshToken")
    const credentialless = connectorOn([], { credential: () => Promise.reject(notHeld) })

    const built = asked
    await connector.check(NEVER)
    await connector.check(NEVER)

    // An account is connected before the core is handed its secrets.
    expect([built, asked, platform.http.requests.length]).toEqual([0, 2, 2])
    expect(await failureOf(credentialless.connector.check(NEVER))).toBe(notHeld)
    expect(credentialless.platform.http.requests).toEqual([])
  })

  test("hands its refresh the signal the check was called with, which calls the check off while Google has not answered", async () => {
    const reason = new Error("the account was removed")
    const { platform, connector } = connectorOn([refresh({ ...json(granted()), afterMs: 1_000 })])
    const called = new AbortController()

    const checking = failureOf(connector.check(called.signal))
    await turns(platform)
    called.abort(reason)

    expect(await checking).toBe(reason)
  })

  test("takes no option of an account: what is read is the calendar's window, and nothing is chosen", () => {
    const refused: Array<[options: unknown, fault: string]> = [
      [{ pageSize: 1 }, "(root): unrecognized_keys"],
      [{ calendarId: "primary" }, "(root): unrecognized_keys"],
      [null, "(root): invalid_type"],
      [[], "(root): invalid_type"]
    ]

    expect(googleOptionsSchema.parse({})).toStrictEqual({})
    expect(
      refused.map(([options]) => {
        const { error } = googleOptionsSchema.safeParse(options)
        return error === undefined ? "taken" : describeIssues(error)
      })
    ).toEqual(refused.map(([, fault]) => fault))
  })
})

describe("an account's credential", () => {
  test("is its three secrets, asked for by their slots in the protocol's order", async () => {
    const asked: string[] = []
    const secret = (slot: SourceSecretSlot<"google">): Promise<string> => {
      asked.push(slot)
      return Promise.resolve(`made-up-${slot}`)
    }

    const credential = await googleCredential(secret)

    expect(credential).toStrictEqual({
      clientId: "made-up-clientId",
      clientSecret: "made-up-clientSecret",
      refreshToken: "made-up-refreshToken"
    })
    expect(asked).toEqual(["clientId", "clientSecret", "refreshToken"])
  })

  test.each(["clientId", "clientSecret", "refreshToken"] as const)(
    "is not taken while %s is not held: that is passed on, and nothing after it is asked for",
    async (missing) => {
      const asked: string[] = []
      const secret = (slot: SourceSecretSlot<"google">): Promise<string> => {
        asked.push(slot)
        return slot === missing ? Promise.reject(new SecretNotHeldError(slot)) : Promise.resolve(`made-up-${slot}`)
      }

      const failure = await failureOf(googleCredential(secret))

      expect(failure).toBeInstanceOf(SecretNotHeldError)
      expect(failure).toMatchObject({ code: "secret_not_held", slot: missing })
      expect(asked.at(-1)).toBe(missing)
    }
  )
})
