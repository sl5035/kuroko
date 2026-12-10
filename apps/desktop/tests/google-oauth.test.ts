import { describe, expect, it } from "vitest"
import {
  authorizationUrl,
  codeChallenge,
  exchangeCode,
  pinnedFetch,
  randomToken,
  readCallback,
  SignInError,
  TOKEN_ENDPOINT
} from "../src/main/google/oauth"

const CLIENT_ID = "made-up-client-id.apps.googleusercontent.com"
const CLIENT_SECRET = "GOCSPX-made-up-client-secret"
const REDIRECT_URI = "http://127.0.0.1:49152/oauth2/callback"
const CODE = "4/0AMadeUpAuthorizationCodeOfGoogle"
const REFRESH_TOKEN = "1//made-up-refresh-token-of-a-grant"
const CALENDAR = "https://www.googleapis.com/auth/calendar.events.readonly"
/** A sign-in's state and verifier, each made of 32 bytes. */
const STATE = randomToken(new Uint8Array(32).fill(7))
const OTHER_STATE = randomToken(new Uint8Array(32).fill(8))
const VERIFIER = randomToken(new Uint8Array(32).fill(9))
/** What Google says of a request that no message may repeat. */
const GOOGLES_WORDS = "made-up words of Google's about the request"

// Written from Google's reference of a desktop app's sign-in, the token endpoint's answer to an exchange, with made-up values.
const GRANT = {
  access_token: "ya29.made-up-access-token",
  expires_in: 3599,
  refresh_token: REFRESH_TOKEN,
  scope: `openid ${CALENDAR} https://www.googleapis.com/auth/userinfo.email`,
  token_type: "Bearer",
  id_token: "made.up.id-token"
}

/** Google's token endpoint as a test scripts it, behind the shell's pinned fetch: each request is kept as it was handed on. */
function tokenEndpoint(answer: (init: RequestInit) => Response | Promise<Response>) {
  const sent: Array<{ url: string; init: RequestInit }> = []
  const fetch = async (input: string | URL | Request, init: RequestInit = {}): Promise<Response> => {
    sent.push({ url: String(input), init })
    return answer(init)
  }
  return { sent, fetch: pinnedFetch(fetch) }
}

/** The exchange of this file's code, through a token endpoint that answers with `answer`. */
function exchanging(answer: (init: RequestInit) => Response | Promise<Response>, signal = new AbortController().signal) {
  const endpoint = tokenEndpoint(answer)
  const request = { clientId: CLIENT_ID, clientSecret: CLIENT_SECRET, code: CODE, verifier: VERIFIER, redirectUri: REDIRECT_URI }
  return { ...endpoint, exchanged: exchangeCode(endpoint.fetch, request, signal) }
}

/** What reading an answer threw, or null where it threw nothing. */
function refusalOf(query: string): unknown {
  try {
    readCallback(query, STATE)
  } catch (err) {
    return err
  }
  return null
}

/** What an exchange was refused with. */
async function exchangeRefusal(exchanged: Promise<unknown>): Promise<unknown> {
  try {
    await exchanged
  } catch (err) {
    return err
  }
  return null
}

describe("the verifier and the state of a sign-in", () => {
  it("are 43 characters of base64url, made of 32 random bytes", () => {
    expect(randomToken(new Uint8Array(32))).toBe("A".repeat(43))
    // The two characters base64url has of its own stand where base64 would write "/" and "+", and no "=" pads it.
    expect(randomToken(new Uint8Array(32).fill(0xff))).toBe(`${"_".repeat(42)}8`)
    expect(randomToken(new Uint8Array(32).fill(0xfb))).toMatch(/^[A-Za-z0-9_-]{43}$/)
  })

  it("is challenged as RFC 7636 has it, by the example of its appendix B", () => {
    expect(codeChallenge("dBjftJeZ4CVP-mB92K27uhbUJU1p1r_wW1gFWFOEjXk")).toBe("E9Melhoa2OwvFrEMTJguCHaoeK1t8URWbuGJSstw-cM")
  })
})

describe("the address the system browser is sent to", () => {
  const address = new URL(authorizationUrl({ clientId: CLIENT_ID, redirectUri: REDIRECT_URI, state: STATE, verifier: VERIFIER }))

  it("is Google's consent page, with every parameter the sign-in needs and no other", () => {
    expect(`${address.origin}${address.pathname}`).toBe("https://accounts.google.com/o/oauth2/v2/auth")
    expect([...address.searchParams]).toEqual([
      ["client_id", CLIENT_ID],
      ["redirect_uri", REDIRECT_URI],
      ["response_type", "code"],
      ["scope", `openid email ${CALENDAR}`],
      ["state", STATE],
      ["code_challenge", codeChallenge(VERIFIER)],
      ["code_challenge_method", "S256"],
      ["access_type", "offline"],
      ["prompt", "consent"]
    ])
    expect(address.hash).toBe("")
  })

  it("names the listener's address byte for byte, as the exchange names it", () => {
    expect(address.search).toContain(`redirect_uri=${encodeURIComponent(REDIRECT_URI)}&`)
  })

  it("asks only to know who the account is and to view its calendar's events", () => {
    const scopes = address.searchParams.get("scope")?.split(" ") ?? []

    expect(scopes).toEqual(["openid", "email", CALENDAR])
    expect(scopes.filter((scope) => scope.startsWith("https://")).every((scope) => scope.endsWith(".readonly"))).toBe(true)
  })

  it("holds a client's id as it is, whatever an address would read apart in it", () => {
    const planted = "made-up-id&scope=https://www.googleapis.com/auth/calendar#more"
    const asked = new URL(authorizationUrl({ clientId: planted, redirectUri: REDIRECT_URI, state: STATE, verifier: VERIFIER }))

    expect(asked.searchParams.getAll("client_id")).toEqual([planted])
    expect(asked.searchParams.getAll("scope")).toEqual([`openid email ${CALENDAR}`])
    expect(asked.hash).toBe("")
  })
})

describe("Google's answer as the browser brings it back", () => {
  // Written from Google's reference of a desktop app's sign-in, with the issuer RFC 9207 adds, and made-up values.
  const ALLOWED = new URLSearchParams({ state: STATE, iss: "https://accounts.google.com", code: CODE, scope: `openid ${CALENDAR}` })

  it("gives its code where the state is this sign-in's and Google is named as the issuer", () => {
    expect(readCallback(ALLOWED.toString(), STATE)).toEqual({ code: CODE })
  })

  // RFC 9207 asks a client to refuse such an answer from a server that sends `iss`, but no mix-up reaches a client of one server.
  it("gives its code where no issuer is named", () => {
    expect(readCallback(new URLSearchParams({ state: STATE, code: CODE }).toString(), STATE)).toEqual({ code: CODE })
  })

  it.each([
    ["another sign-in's state", `state=${OTHER_STATE}&code=c`, "state_mismatch"],
    ["this sign-in's state and one character more", `state=${STATE}x&code=c`, "state_mismatch"],
    ["no state", "code=c", "state_mismatch"],
    ["this sign-in's state twice", `state=${STATE}&state=${STATE}&code=c`, "state_mismatch"],
    ["another issuer", `state=${STATE}&code=c&iss=https%3A%2F%2Fissuer.example`, "issuer_mismatch"],
    [
      "Google as the issuer twice",
      `state=${STATE}&code=c&iss=https%3A%2F%2Faccounts.google.com&iss=https%3A%2F%2Faccounts.google.com`,
      "issuer_mismatch"
    ],
    ["the user's Cancel", `state=${STATE}&error=access_denied`, "cancelled"],
    ["an administrator's policy", `state=${STATE}&error=admin_policy_enforced`, "refused"],
    ["no code", `state=${STATE}`, "bad_response"],
    ["an empty code", `state=${STATE}&code=`, "bad_response"],
    ["two codes", `state=${STATE}&code=a&code=b`, "bad_response"]
  ])("is refused where it carries %s", (_carries, query, code) => {
    const refusal = refusalOf(query)

    expect(refusal).toBeInstanceOf(SignInError)
    expect(refusal).toMatchObject({ code })
  })

  // A string's length counts UTF-16 units, and the comparison takes two runs of bytes of one length: it would throw a RangeError.
  it.each([
    ["43 characters, one of them outside ASCII", `${STATE.slice(0, 42)}é`],
    ["42 characters", STATE.slice(0, 42)],
    ["44 characters", `${STATE}A`]
  ])("is refused as another sign-in's where its state is %s, before anything compares it", (_state, state) => {
    const refusal = refusalOf(new URLSearchParams({ state, code: CODE }).toString())

    expect(refusal).toBeInstanceOf(SignInError)
    expect(refusal).toMatchObject({ code: "state_mismatch" })
  })

  it("is read for its state before anything else it says, and for its issuer before its error", () => {
    expect(refusalOf(`state=${OTHER_STATE}&error=access_denied`)).toMatchObject({ code: "state_mismatch" })
    expect(refusalOf(`state=${OTHER_STATE}&iss=https%3A%2F%2Fissuer.example&code=c`)).toMatchObject({ code: "state_mismatch" })
    expect(refusalOf(`state=${STATE}&iss=https%3A%2F%2Fissuer.example&error=access_denied`)).toMatchObject({ code: "issuer_mismatch" })
  })

  it("is refused in words that repeat nothing it carried", () => {
    const queries = [
      `state=${OTHER_STATE}&code=${CODE}`,
      `state=${STATE}&code=${CODE}&iss=https%3A%2F%2Fissuer.example`,
      `state=${STATE}&error=${encodeURIComponent(GOOGLES_WORDS)}`,
      `state=${STATE}&code=${CODE}&code=${CODE}`
    ]

    for (const refusal of queries.map(refusalOf)) {
      expect(refusal).toBeInstanceOf(SignInError)
      const { message } = refusal as SignInError
      for (const carried of [CODE, STATE, OTHER_STATE, GOOGLES_WORDS, "issuer.example"]) expect(message).not.toContain(carried)
    }
  })
})

describe("the exchange of a code for a grant", () => {
  it("sends the code, the verifier, the listener's address and the client's id and secret to Google's token endpoint", async () => {
    const { sent, exchanged } = exchanging(() => Response.json(GRANT))
    await exchanged

    expect(sent).toHaveLength(1)
    const [{ url, init }] = sent
    expect(url).toBe("https://oauth2.googleapis.com/token")
    expect(init).toMatchObject({
      method: "POST",
      redirect: "error",
      headers: { "content-type": "application/x-www-form-urlencoded", accept: "application/json" }
    })
    expect([...new URLSearchParams(String(init.body))]).toEqual([
      ["grant_type", "authorization_code"],
      ["code", CODE],
      ["code_verifier", VERIFIER],
      ["redirect_uri", REDIRECT_URI],
      ["client_id", CLIENT_ID],
      ["client_secret", CLIENT_SECRET]
    ])
  })

  it("answers with the grant's refresh token and the scopes Google says it granted", async () => {
    const { exchanged } = exchanging(() => Response.json(GRANT))

    expect(await exchanged).toEqual({
      refreshToken: REFRESH_TOKEN,
      scopes: ["openid", CALENDAR, "https://www.googleapis.com/auth/userinfo.email"]
    })
  })

  it("takes the token's type in any case", async () => {
    for (const type of ["bearer", "BEARER"]) {
      const { exchanged } = exchanging(() => Response.json({ ...GRANT, token_type: type }))

      expect(await exchanged).toMatchObject({ refreshToken: REFRESH_TOKEN })
    }
  })

  // The vault keeps a refresh token and the core is handed it: either refuses a secret the protocol does not take.
  it("takes a refresh token of 1,024 characters, and refuses one of 1,025", async () => {
    const longest = "1".repeat(1_024)

    expect(await exchanging(() => Response.json({ ...GRANT, refresh_token: longest })).exchanged).toMatchObject({ refreshToken: longest })
    const tooLong = await exchangeRefusal(exchanging(() => Response.json({ ...GRANT, refresh_token: `${longest}1` })).exchanged)
    expect(tooLong).toMatchObject({ code: "bad_response" })
  })

  it.each([
    ["a grant spent, expired or revoked", 400, { error: "invalid_grant", error_description: GOOGLES_WORDS }, "refused"],
    ["a client's secret it does not take", 401, { error: "invalid_client", error_description: GOOGLES_WORDS }, "refused"],
    ["a client deleted after six months unused", 401, { error: "deleted_client" }, "refused"],
    ["a client this grant is not for", 400, { error: "unauthorized_client" }, "refused"],
    ["a request it calls malformed", 400, { error: "invalid_request", error_description: "client_secret is missing." }, "bad_response"],
    ["a 400 that is not JSON", 400, "<html>made-up page</html>", "bad_response"],
    ["too many requests", 429, { error: "rate_limit_exceeded" }, "unavailable"],
    ["a failure of its own", 500, { error: "internal_failure" }, "unavailable"],
    ["a page of a proxy", 502, "<html>made-up page of a proxy</html>", "unavailable"],
    ["that it is away", 503, { error: "backend_error" }, "unavailable"],
    ["a redirect", 302, "", "bad_response"],
    ["a 200 of another type of token", 200, { ...GRANT, token_type: "MAC" }, "bad_response"],
    ["a 200 with no refresh token", 200, { ...GRANT, refresh_token: undefined }, "bad_response"],
    ["a 200 with an empty access token", 200, { ...GRANT, access_token: "" }, "bad_response"],
    ["a 200 whose token has expired", 200, { ...GRANT, expires_in: 0 }, "bad_response"],
    ["a 200 that names no scope", 200, { ...GRANT, scope: undefined }, "bad_response"],
    ["a 200 whose refresh token runs over two lines", 200, { ...GRANT, refresh_token: "1//made-up\nsecond-line" }, "bad_response"],
    ["a 200 that is not JSON", 200, "made-up text", "bad_response"]
  ])("is refused where the endpoint answers %s", async (_answers, status, body, code) => {
    const answer = (): Response =>
      typeof body === "string" ? new Response(body === "" ? null : body, { status }) : Response.json(body, { status })
    const refusal = await exchangeRefusal(exchanging(answer).exchanged)

    expect(refusal).toBeInstanceOf(SignInError)
    expect(refusal).toMatchObject({ code })
    const { message } = refusal as SignInError
    for (const handed of [CODE, VERIFIER, CLIENT_SECRET, REFRESH_TOKEN, GOOGLES_WORDS]) expect(message).not.toContain(handed)
  })

  it("is unavailable where the endpoint cannot be reached", async () => {
    const refusal = await exchangeRefusal(exchanging(() => Promise.reject(new TypeError("fetch failed"))).exchanged)

    expect(refusal).toMatchObject({ code: "unavailable" })
  })

  it("is unavailable where the wait for the endpoint is given up, as its signal aborts", async () => {
    const giveUp = new AbortController()
    const answer = ({ signal }: RequestInit): Promise<Response> =>
      new Promise((_, reject) => signal?.addEventListener("abort", () => reject(signal.reason)))
    const { sent, exchanged } = exchanging(answer, giveUp.signal)

    giveUp.abort()

    expect(await exchangeRefusal(exchanged)).toMatchObject({ code: "unavailable" })
    expect(sent).toHaveLength(1)
  })
})

describe("the fetch the sign-in sends with", () => {
  it.each([
    ["Google's revocation", "https://oauth2.googleapis.com/revoke"],
    ["another host", "https://example.test/token"],
    ["Google's token endpoint with a query", `${TOKEN_ENDPOINT}?client_id=made-up`]
  ])("refuses %s, sending nothing", async (_address, url) => {
    const { sent, fetch } = tokenEndpoint(() => Response.json(GRANT))

    await expect(fetch(url as typeof TOKEN_ENDPOINT, { method: "POST" })).rejects.toThrow(Error)

    expect(sent).toEqual([])
  })

  it("sends to Google's token endpoint following no redirect, whatever it is handed", async () => {
    const { sent, fetch } = tokenEndpoint(() => Response.json(GRANT))

    await fetch(TOKEN_ENDPOINT, { method: "POST", redirect: "follow" })

    expect(sent).toEqual([{ url: TOKEN_ENDPOINT, init: { method: "POST", redirect: "error" } }])
  })
})
