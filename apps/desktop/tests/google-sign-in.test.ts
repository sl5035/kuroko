import { describe, expect, it, onTestFinished } from "vitest"
import { codeChallenge, pinnedFetch } from "../src/main/google/oauth"
import { googleSignIn } from "../src/main/google/signIn"
import type { SourceConnectReply } from "../src/shared/ipc"
import { httpRequest } from "./httpRequest"
import { manualTimers } from "./manualTimers"

const CLIENT_ID = "made-up-client-id.apps.googleusercontent.com"
const CLIENT_SECRET = "GOCSPX-made-up-client-secret"
const CLIENT = { clientId: CLIENT_ID, clientSecret: CLIENT_SECRET }
const REFRESH_TOKEN = "1//made-up-refresh-token-of-a-grant"
const CODE = "4/0AMadeUpAuthorizationCodeOfGoogle"
const CALENDAR = "https://www.googleapis.com/auth/calendar.events.readonly"
const ACCOUNT = "01JABCDEFGHJKMNPQRSTVWXYZ1"
/** A state of 43 characters that no sign-in here makes. */
const OTHER_STATE = "A".repeat(43)
/** What Google says of a request that no reply or log line may repeat. */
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

/** Lets every promise that can settle do so. */
function settled(): Promise<void> {
  return new Promise((resolve) => setImmediate(resolve))
}

/** Whether a promise has settled, as far as the code has run. */
function watched(promise: Promise<unknown>): { settled: boolean } {
  const seen = { settled: false }
  const note = (): void => {
    seen.settled = true
  }
  void promise.then(note, note)
  return seen
}

/** Stands in for the system browser: it keeps each address the shell has it open, in turn, and opens nothing. */
function standInBrowser({ opens = true } = {}) {
  const opened: string[] = []
  const waiting: Array<{ n: number; tell(address: string): void }> = []
  return {
    opened,
    openExternal: async (url: string): Promise<void> => {
      opened.push(url)
      for (const { n, tell } of waiting) if (n === opened.length) tell(url)
      if (!opens) throw new Error("made-up words of a browser that did not open")
    },
    /** The nth address the shell has it open, counted from 1, once the shell has. */
    nth: (n: number): Promise<string> =>
      n <= opened.length ? Promise.resolve(opened[n - 1]) : new Promise((tell) => waiting.push({ n, tell }))
  }
}

const redirectOf = (address: string): string => new URL(address).searchParams.get("redirect_uri") ?? ""
const stateOf = (address: string): string => new URL(address).searchParams.get("state") ?? ""

/** What Google sends the browser back with once the user allowed: written from Google's reference, with the issuer RFC 9207 adds. */
function allowed(address: string): Record<string, string> {
  return { state: stateOf(address), iss: "https://accounts.google.com", code: CODE, scope: `openid ${CALENDAR}` }
}

/** The browser sent back to the listener that the address opened names, with `query`, as Google sends it. */
function sentBack(address: string, query: Record<string, string>) {
  return httpRequest(`${redirectOf(address)}?${new URLSearchParams(query).toString()}`)
}

/** Google's token endpoint as the test scripts it, behind the pinned fetch the shell sends with: it keeps each request's form. */
function tokenEndpoint(answer: (signal: AbortSignal) => Promise<Response>) {
  const forms: Array<Record<string, string>> = []
  let tell = (): void => {}
  const asked = new Promise<void>((resolve) => {
    tell = resolve
  })
  const fetch = async (_url: string | URL | Request, init: RequestInit = {}): Promise<Response> => {
    forms.push(Object.fromEntries(new URLSearchParams(typeof init.body === "string" ? init.body : "")))
    tell()
    return answer(init.signal ?? new AbortController().signal)
  }
  return { forms, asked, fetch: pinnedFetch(fetch) }
}

/** A token endpoint that grants every exchange. */
const granting = (grant: object = GRANT) => tokenEndpoint(async () => Response.json(grant))
/** One that answers no exchange, until the request is given up. */
const silent = () =>
  tokenEndpoint((signal) => new Promise((_, reject) => signal.addEventListener("abort", () => reject(signal.reason), { once: true })))

/** The sign-in as the shell builds it, on stand-ins: the timers and the log are the test's, and the accounts record each request. */
function signingIn({
  endpoint = granting(),
  browser = standInBrowser(),
  reply = { ok: true, accountId: ACCOUNT },
  randomBytes
}: {
  endpoint?: ReturnType<typeof tokenEndpoint>
  browser?: ReturnType<typeof standInBrowser>
  reply?: SourceConnectReply
  randomBytes?: (size: number) => Uint8Array
} = {}) {
  const timers = manualTimers()
  const logged: unknown[][] = []
  const connected: unknown[] = []
  let draws = 0
  const signIn = googleSignIn({
    openExternal: browser.openExternal,
    fetch: endpoint.fetch,
    // Bytes of their own at each draw, so that no two tokens of a sign-in are alike.
    randomBytes: randomBytes ?? ((size) => new Uint8Array(size).fill((draws += 1))),
    setTimer: timers.setTimer,
    sources: {
      connect: async (request) => {
        connected.push(request)
        return reply
      }
    },
    logger: {
      info: (...said: unknown[]) => void logged.push(["info", ...said]),
      warn: (...said: unknown[]) => void logged.push(["warn", ...said])
    }
  })
  onTestFinished(() => signIn.close())
  return { signIn, timers, logged, connected, browser, endpoint }
}

describe("a sign-in with Google", () => {
  it("ends in the shell's connection of a Google account with the client's id and secret and the grant's refresh token", async () => {
    const { signIn, browser, connected, endpoint } = signingIn()

    const reply = signIn.connect(CLIENT)
    const address = await browser.nth(1)
    expect((await sentBack(address, allowed(address))).status).toBe(200)

    expect(await reply).toEqual({ ok: true, accountId: ACCOUNT })
    expect(connected).toEqual([
      { source: "google", secrets: { clientId: CLIENT_ID, clientSecret: CLIENT_SECRET, refreshToken: REFRESH_TOKEN } }
    ])
    expect(endpoint.forms).toEqual([
      {
        grant_type: "authorization_code",
        code: CODE,
        code_verifier: expect.stringMatching(/^[A-Za-z0-9_-]{43}$/),
        redirect_uri: redirectOf(address),
        client_id: CLIENT_ID,
        client_secret: CLIENT_SECRET
      }
    ])
  })

  it("opens Google's consent page with the challenge of the verifier it then sends, and never the client's secret", async () => {
    const { signIn, browser, endpoint } = signingIn()

    const reply = signIn.connect(CLIENT)
    const address = await browser.nth(1)
    await sentBack(address, allowed(address))
    await reply

    const opened = new URL(address)
    expect(`${opened.origin}${opened.pathname}`).toBe("https://accounts.google.com/o/oauth2/v2/auth")
    expect(opened.searchParams.get("client_id")).toBe(CLIENT_ID)
    const [{ code_verifier: verifier }] = endpoint.forms
    expect(opened.searchParams.get("code_challenge")).toBe(codeChallenge(verifier))
    expect(verifier).not.toBe(stateOf(address))
    expect(address).not.toContain(CLIENT_SECRET)
  })

  it("names a listener on 127.0.0.1 in the address it opens, which a request to [::1] does not reach", async () => {
    const { signIn, browser, connected } = signingIn()

    const reply = signIn.connect(CLIENT)
    const address = await browser.nth(1)
    const listener = new URL(redirectOf(address))

    expect(listener.hostname).toBe("127.0.0.1")
    const query = new URLSearchParams(allowed(address)).toString()
    // A machine with no IPv6 loopback refuses the connection in a way of its own: any failure to connect will do.
    await expect(httpRequest(`http://[::1]:${listener.port}${listener.pathname}?${query}`)).rejects.toThrow()
    expect(connected).toEqual([])
    await sentBack(address, allowed(address))
    expect(await reply).toEqual({ ok: true, accountId: ACCOUNT })
  })

  it("answers with the notice of an account made while FileVault is off, as the shell's accounts answer", async () => {
    const answered: SourceConnectReply = { ok: true, accountId: ACCOUNT, notice: "Made-up words of the shell's notice." }
    const { signIn, browser } = signingIn({ reply: answered })

    const reply = signIn.connect(CLIENT)
    const address = await browser.nth(1)
    await sentBack(address, allowed(address))

    expect(await reply).toStrictEqual(answered)
  })

  // The code was exchanged, so Google holds a grant whose refresh token went with the account the shell could not make.
  it.each<[string, SourceConnectReply]>([
    ["the core's refusal", { ok: false, error: { code: "unavailable" } }],
    ["the vault's words", { ok: false, message: "Made-up words of the vault." }]
  ])("answers with %s, as the shell's accounts answer, marked as coming after Google made its grant", async (_answer, answered) => {
    const { signIn, browser, endpoint } = signingIn({ reply: answered })

    const reply = signIn.connect(CLIENT)
    const address = await browser.nth(1)
    await sentBack(address, allowed(address))

    expect(await reply).toStrictEqual({ ...answered, granted: true })
    expect(endpoint.forms).toHaveLength(1)
  })

  it.each([
    ["another sign-in's state", (address: string) => ({ ...allowed(address), state: OTHER_STATE }), "state_mismatch"],
    [
      "its own state with a letter outside ASCII for its last",
      (address: string) => ({ ...allowed(address), state: `${stateOf(address).slice(0, 42)}é` }),
      "state_mismatch"
    ],
    ["another issuer", (address: string) => ({ ...allowed(address), iss: "https://issuer.example" }), "issuer_mismatch"],
    ["the user's Cancel", (address: string) => ({ state: stateOf(address), error: "access_denied" }), "cancelled"]
  ])("answers with no token asked for and nothing connected where the browser comes back with %s", async (_with, query, code) => {
    const { signIn, browser, endpoint, connected } = signingIn()

    const reply = signIn.connect(CLIENT)
    const address = await browser.nth(1)
    expect((await sentBack(address, query(address))).status).toBe(200)

    expect(await reply).toEqual({ ok: false, signIn: code })
    expect(endpoint.forms).toEqual([])
    expect(connected).toEqual([])
  })

  it("gives the user 300,000 ms to allow, then answers timed_out, refuses the browser and asks Google for no token", async () => {
    const { signIn, browser, endpoint, connected, timers } = signingIn()

    const reply = signIn.connect(CLIENT)
    const ended = watched(reply)
    const address = await browser.nth(1)

    timers.advance(299_999)
    expect((await httpRequest(`${new URL(redirectOf(address)).origin}/favicon.ico`)).status).toBe(404)
    expect(ended.settled).toBe(false)

    timers.advance(1)
    expect(await reply).toEqual({ ok: false, signIn: "timed_out" })

    await expect(sentBack(address, allowed(address))).rejects.toMatchObject({ code: "ECONNREFUSED" })
    expect(endpoint.forms).toEqual([])
    expect(connected).toEqual([])
  })

  it("gives Google's token endpoint 30,000 ms to answer the exchange, then answers unavailable and connects nothing", async () => {
    const endpoint = silent()
    const { signIn, browser, connected, timers } = signingIn({ endpoint })

    const reply = signIn.connect(CLIENT)
    const ended = watched(reply)
    const address = await browser.nth(1)
    await sentBack(address, allowed(address))
    await endpoint.asked

    timers.advance(29_999)
    await settled()
    expect(ended.settled).toBe(false)

    timers.advance(1)
    expect(await reply).toEqual({ ok: false, signIn: "unavailable" })
    expect(connected).toEqual([])
  })

  it("answers no_calendar where the calendar's box was left unticked, and connects nothing", async () => {
    const { signIn, browser, connected } = signingIn({
      endpoint: granting({ ...GRANT, scope: "openid https://www.googleapis.com/auth/userinfo.email" })
    })

    const reply = signIn.connect(CLIENT)
    const address = await browser.nth(1)
    await sentBack(address, allowed(address))

    expect(await reply).toEqual({ ok: false, signIn: "no_calendar" })
    expect(connected).toEqual([])
  })

  it("answers unavailable where the system browser does not open, and closes its port", async () => {
    const browser = standInBrowser({ opens: false })
    const { signIn, endpoint, connected } = signingIn({ browser })

    expect(await signIn.connect(CLIENT)).toEqual({ ok: false, signIn: "unavailable" })

    const [address] = browser.opened
    await expect(sentBack(address, allowed(address))).rejects.toMatchObject({ code: "ECONNREFUSED" })
    expect(endpoint.forms).toEqual([])
    expect(connected).toEqual([])
  })

  // Neither Google nor the browser is to blame for such a fault, so the log keeps what kind of fault it was.
  it("answers unavailable for a fault of the shell's own, which its line in the log names by its kind and none of its words", async () => {
    const { signIn, browser, connected, logged } = signingIn({
      randomBytes: () => {
        throw new RangeError("made-up words of a fault")
      }
    })

    expect(await signIn.connect(CLIENT)).toEqual({ ok: false, signIn: "unavailable" })

    expect(logged).toEqual([["warn", "google", "sign_in", { outcome: "unavailable", error: "RangeError" }]])
    expect(browser.opened).toEqual([])
    expect(connected).toEqual([])
  })

  it("is ended by closing it before the browser is opened: it answers cancelled, logs nothing but that, and opens nothing", async () => {
    const { signIn, browser, endpoint, logged } = signingIn()

    const reply = signIn.connect(CLIENT)
    signIn.close()

    expect(await reply).toEqual({ ok: false, signIn: "cancelled" })
    expect(logged).toEqual([["warn", "google", "sign_in", { outcome: "cancelled" }]])
    expect(browser.opened).toEqual([])
    expect(endpoint.forms).toEqual([])
  })

  it("is ended by a newer one, which goes on: it answers cancelled and closes its port", async () => {
    const { signIn, browser, endpoint, connected } = signingIn()
    const first = signIn.connect(CLIENT)
    const firstAddress = await browser.nth(1)

    const second = signIn.connect(CLIENT)

    expect(await first).toEqual({ ok: false, signIn: "cancelled" })
    await expect(sentBack(firstAddress, allowed(firstAddress))).rejects.toMatchObject({ code: "ECONNREFUSED" })
    const secondAddress = await browser.nth(2)
    await sentBack(secondAddress, allowed(secondAddress))
    expect(await second).toEqual({ ok: true, accountId: ACCOUNT })
    expect(endpoint.forms).toHaveLength(1)
    expect(connected).toHaveLength(1)
  })

  it("is ended by closing it after it ended an older one: it answers cancelled, closes its port and asks Google for nothing", async () => {
    const { signIn, browser, endpoint, connected } = signingIn()
    const first = signIn.connect(CLIENT)
    await browser.nth(1)
    const second = signIn.connect(CLIENT)
    const ended = watched(second)
    expect(await first).toEqual({ ok: false, signIn: "cancelled" })
    const address = await browser.nth(2)

    signIn.close()
    await settled()

    expect(ended.settled).toBe(true)
    expect(await second).toEqual({ ok: false, signIn: "cancelled" })
    await expect(sentBack(address, allowed(address))).rejects.toMatchObject({ code: "ECONNREFUSED" })
    expect(endpoint.forms).toEqual([])
    expect(connected).toEqual([])
  })

  it("is ended by closing it, as at quitting: it answers cancelled, closes its port and asks Google for nothing", async () => {
    const { signIn, browser, endpoint, connected } = signingIn()
    const reply = signIn.connect(CLIENT)
    const address = await browser.nth(1)

    signIn.close()

    expect(await reply).toEqual({ ok: false, signIn: "cancelled" })
    await expect(sentBack(address, allowed(address))).rejects.toMatchObject({ code: "ECONNREFUSED" })
    expect(endpoint.forms).toEqual([])
    expect(connected).toEqual([])
  })

  it("gives up an exchange under way when closed, answering cancelled and connecting nothing", async () => {
    const endpoint = silent()
    const { signIn, browser, connected } = signingIn({ endpoint })
    const reply = signIn.connect(CLIENT)
    const address = await browser.nth(1)
    await sentBack(address, allowed(address))
    await endpoint.asked

    signIn.close()

    expect(await reply).toEqual({ ok: false, signIn: "cancelled" })
    expect(connected).toEqual([])
  })

  it("writes one line to the log for each sign-in, with how it ended, and no line or reply holds what it was handed or sent", async () => {
    const refusal = Response.json({ error: "invalid_client", error_description: GOOGLES_WORDS }, { status: 401 })
    const answers = [Response.json(GRANT), refusal]
    const endpoint = tokenEndpoint(async () => answers.shift() ?? Response.json(GRANT))
    const { signIn, browser, logged } = signingIn({ endpoint })
    const comingBack = [allowed, (address: string) => ({ ...allowed(address), state: OTHER_STATE }), allowed]

    const replies: unknown[] = []
    for (const [n, query] of comingBack.entries()) {
      const reply = signIn.connect(CLIENT)
      const address = await browser.nth(n + 1)
      await sentBack(address, query(address))
      replies.push(await reply)
    }

    expect(logged).toEqual([
      ["info", "google", "sign_in", { outcome: "ok" }],
      ["warn", "google", "sign_in", { outcome: "state_mismatch" }],
      ["warn", "google", "sign_in", { outcome: "refused" }]
    ])
    const told = JSON.stringify([logged, replies])
    const states = browser.opened.map(stateOf)
    const verifiers = endpoint.forms.map(({ code_verifier: verifier }) => verifier)
    expect(states).toHaveLength(3)
    expect(verifiers).toHaveLength(2)
    for (const secret of [CODE, CLIENT_SECRET, REFRESH_TOKEN, GOOGLES_WORDS, ...states, ...verifiers]) expect(told).not.toContain(secret)
  })
})
