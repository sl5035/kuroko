import { describe, expect, it } from "vitest"
import { openLoopback } from "../src/main/google/loopback"
import { httpRequest } from "./httpRequest"
import { manualTimers } from "./manualTimers"
import { stoppedAfterTest } from "./stoppedAfterTest"

const PATH = "/oauth2/callback"
const PAGE = "<!doctype html><title>Made-up page</title><p>Made-up words of the page the browser shows."
const STATE = "made-up-state-of-a-sign-in-of-43-characters"
const CODE = "4/0AMadeUpAuthorizationCodeOfGoogle"
// Written from Google's reference of a desktop app's sign-in, with the issuer RFC 9207 adds, and made-up values.
const QUERY = `state=${STATE}&iss=https%3A%2F%2Faccounts.google.com&code=${encodeURIComponent(CODE)}`

/** A listener on the test's own timers, closed once the test finishes, whatever came of it. */
async function listening() {
  const timers = manualTimers()
  const opening = openLoopback({ path: PATH, limitMs: 300_000, page: PAGE, setTimer: timers.setTimer })
  const loopback = await stoppedAfterTest(opening, async (opened) => opened.close())
  // How the wait for the answer has ended, as far as the code has run.
  const seen: { query: string | null; failure: unknown } = { query: null, failure: null }
  void loopback.callback.then(
    (query) => {
      seen.query = query
    },
    (err: unknown) => {
      seen.failure = err
    }
  )
  return { loopback, timers, seen, origin: `http://127.0.0.1:${new URL(loopback.redirectUri).port}` }
}

describe("the listener a sign-in's answer comes back to", () => {
  it("is bound to 127.0.0.1 alone, at a port the system gave it, and names that address", async () => {
    const { loopback } = await listening()

    expect(loopback.host).toBe("127.0.0.1")
    expect(loopback.redirectUri).toMatch(/^http:\/\/127\.0\.0\.1:\d+\/oauth2\/callback$/)
    expect(Number(new URL(loopback.redirectUri).port)).toBeGreaterThan(0)
  })

  it("answers the first GET on its path with the page, which repeats nothing of the request, and hands its query back", async () => {
    const { loopback, timers } = await listening()

    const answered = await httpRequest(`${loopback.redirectUri}?${QUERY}`)

    expect(answered.status).toBe(200)
    expect(answered.headers).toMatchObject({
      "content-type": "text/html; charset=utf-8",
      "cache-control": "no-store",
      "content-security-policy": "default-src 'none'; style-src 'unsafe-inline'",
      "referrer-policy": "no-referrer",
      connection: "close"
    })
    expect(answered.body).toBe(PAGE)
    for (const sent of [STATE, CODE, encodeURIComponent(CODE)]) expect(answered.body).not.toContain(sent)
    expect(await loopback.callback).toBe(QUERY)
    expect(timers.pending()).toBe(0)
  })

  it("takes no connection once it has its answer", async () => {
    const { loopback } = await listening()
    await httpRequest(`${loopback.redirectUri}?${QUERY}`)

    await expect(httpRequest(`${loopback.redirectUri}?${QUERY}`)).rejects.toMatchObject({ code: "ECONNREFUSED" })
  })

  // A browser asks for /favicon.ico as well, and anything on this Mac can knock.
  it.each([
    ["a GET on another path", "GET", "/favicon.ico"],
    ["a POST on its path", "POST", `${PATH}?${QUERY}`],
    ["a HEAD on its path", "HEAD", `${PATH}?${QUERY}`]
  ])("answers %s with 404, and goes on waiting", async (_request, method, target) => {
    const { loopback, origin, seen } = await listening()

    expect((await httpRequest(`${origin}${target}`, method)).status).toBe(404)

    expect(seen).toEqual({ query: null, failure: null })
    expect((await httpRequest(`${loopback.redirectUri}?${QUERY}`)).status).toBe(200)
    expect(await loopback.callback).toBe(QUERY)
  })

  it("waits 300,000 ms for its answer, and then refuses connections", async () => {
    const { loopback, timers, origin, seen } = await listening()

    timers.advance(299_999)
    expect((await httpRequest(`${origin}/favicon.ico`)).status).toBe(404)
    expect(seen).toEqual({ query: null, failure: null })

    timers.advance(1)
    await expect(loopback.callback).rejects.toMatchObject({ name: "SignInError", code: "timed_out" })
    await expect(httpRequest(`${loopback.redirectUri}?${QUERY}`)).rejects.toMatchObject({ code: "ECONNREFUSED" })
  })

  // A machine with no IPv6 loopback refuses the connection in a way of its own: any failure to connect will do.
  it("cannot be reached at the IPv6 loopback address, and goes on waiting", async () => {
    const { loopback, seen } = await listening()
    const { port } = new URL(loopback.redirectUri)

    await expect(httpRequest(`http://[::1]:${port}${PATH}?${QUERY}`)).rejects.toThrow()

    expect(seen).toEqual({ query: null, failure: null })
    expect((await httpRequest(`${loopback.redirectUri}?${QUERY}`)).status).toBe(200)
  })

  it("ends the wait when it is closed, and refuses connections from then on", async () => {
    const { loopback, timers } = await listening()

    loopback.close()

    await expect(loopback.callback).rejects.toMatchObject({ name: "SignInError", code: "cancelled" })
    await expect(httpRequest(`${loopback.redirectUri}?${QUERY}`)).rejects.toMatchObject({ code: "ECONNREFUSED" })
    expect(timers.pending()).toBe(0)
  })
})
