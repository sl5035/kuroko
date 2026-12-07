import { describe, expect, test } from "vitest"
import type { RateProfile } from "../../../src/platform/http"
import {
  keptHeaders,
  recordedRequest,
  recordedResponse,
  RecordingRefusedError,
  type RecordingRules,
  type Replacement
} from "../../../src/testing/recorder/normalize"

// Made up, and of no vendor's form: a scan for secrets must not take it for a key.
const SECRET = "made-up-token"
const API = "https://api.example.test"
const ME = `${API}/v1/me`
const GRAPHQL = `${API}/graphql`
const STAND_IN = "http://127.0.0.1:4010"
const PAGES = "/v1/streams/chat/pages"
const FIXED = ["content-type", "date", "etag", "last-modified", "link", "location", "retry-after"]
// One budget, which every response names itself: how a source that counts by the hour tells of its limit.
const PROFILE: RateProfile = {
  budgets: [{ resource: null, remainingHeader: "X-RateLimit-Remaining", resetHeader: "X-RateLimit-Reset" }],
  resourceHeader: "X-RateLimit-Resource",
  resetUnit: "seconds",
  limitedUntilReset: true
}
const LOGIN: Replacement = { from: "kkdev", to: "tallybrook-dev" }
const ADDRESS: Replacement = { from: "kkdev@mail.example.org", to: "robin@example.test" }
const NAMED: Replacement = { from: "maya-real", to: "robin-example" }
const CARRIES = "a request carries a credential in its address"
const HOLDS = "a request holds the credential outside its headers"
const NAMES_REPLACED = "a request names a text the recording replaces, so its recording could not be played back"
const NAMES_MADE_UP = "a request names a made-up text of the recording, which the source was not asked for"

/** The rules of a recording that keeps the fixed headers, replaces nothing and knows two secrets, with a test's own laid over them. */
function rules(own: Partial<RecordingRules> = {}): RecordingRules {
  return { keptHeaders: keptHeaders(null), replacements: [], secrets: ["made-up-client-secret", SECRET], ...own }
}

/** A GET of an address as a request is handed over to be written down: with an empty text for its body. */
function get(url: string): { method: string; url: string; body: string } {
  return { method: "GET", url, body: "" }
}

/** A POST of a body to the address a source's reads are posted to. */
function post(body: string, url = GRAPHQL): { method: string; url: string; body: string } {
  return { method: "POST", url, body }
}

/** A response of status 200 as it is handed over to be written down, with its body and the headers a test gives it. */
function answer(body: string, headers: Record<string, string> = {}): { status: number; headers: Headers; body: string } {
  return { status: 200, headers: new Headers(headers), body }
}

describe("keptHeaders", () => {
  test("keeps seven headers of every source", () => {
    expect(keptHeaders(null)).toEqual(new Set(FIXED))
  })

  test("adds the headers a rate profile names and those asked for, in lower case", () => {
    const withResource = keptHeaders(PROFILE, ["X-Complexity"])
    const withNone = keptHeaders({ ...PROFILE, resourceHeader: null }, ["X-Complexity"])

    expect(withResource).toEqual(new Set([...FIXED, "x-ratelimit-remaining", "x-ratelimit-reset", "x-ratelimit-resource", "x-complexity"]))
    expect(withResource.size).toBe(11)
    expect(withNone).toEqual(new Set([...FIXED, "x-ratelimit-remaining", "x-ratelimit-reset", "x-complexity"]))
    expect(withNone.size).toBe(10)
  })

  test("adds the headers of every budget, and of a budget whose source sends no reset its remaining header alone", () => {
    const profile: RateProfile = {
      budgets: [
        { resource: "requests", remainingHeader: "x-ratelimit-requests-remaining", resetHeader: "x-ratelimit-requests-reset" },
        { resource: "complexity", remainingHeader: "x-ratelimit-complexity-remaining", resetHeader: null }
      ],
      resourceHeader: null,
      resetUnit: "milliseconds",
      limitedUntilReset: false
    }

    expect(keptHeaders(profile)).toEqual(
      new Set([...FIXED, "x-ratelimit-requests-remaining", "x-ratelimit-requests-reset", "x-ratelimit-complexity-remaining"])
    )
  })
})

describe("recordedRequest", () => {
  test("writes a request's method in capitals, its address as a URL writes it, and its body only where it has one", () => {
    const query = '{ "query": "{ viewer { id } }" }'

    expect(recordedRequest({ method: "get", url: ME, body: "" }, rules())).toStrictEqual({ method: "GET", url: ME })
    expect(recordedRequest(get("HTTPS://API.EXAMPLE.TEST"), rules())).toStrictEqual({ method: "GET", url: `${API}/` })
    expect(recordedRequest(post(query), rules())).toStrictEqual({ method: "POST", url: GRAPHQL, body: query })
  })

  test("writes the source's own address where a stand-in was asked, in the address and every time in the body", () => {
    const standIn = rules({ address: { asked: STAND_IN, own: API } })
    const asked = post(`{"first":"${STAND_IN}${PAGES}/0","next":"${STAND_IN}${PAGES}/1"}`, `${STAND_IN}/graphql`)

    expect(recordedRequest(get(`${STAND_IN}${PAGES}/0`), standIn)).toStrictEqual({ method: "GET", url: `${API}${PAGES}/0` })
    expect(recordedRequest(asked, standIn)).toStrictEqual({
      method: "POST",
      url: GRAPHQL,
      body: `{"first":"${API}${PAGES}/0","next":"${API}${PAGES}/1"}`
    })
  })

  test.each(["token", "key", "access_token", "ACCESS_TOKEN"])("refuses an address with the parameter %s", (parameter) => {
    expect(() => recordedRequest(get(`${ME}?page=2&${parameter}=abc`), rules())).toThrow(new RecordingRefusedError(CARRIES))
  })

  test("writes an address whose parameter only ends in such a name, or begins with one", () => {
    const paged = `${API}/v1/items?per_page=3&pageToken=abc&keys=2`

    expect(recordedRequest(get(paged), rules())).toStrictEqual({ method: "GET", url: paged })
  })

  test("refuses a request that holds the secret in its address or in its body, and says nothing of it", () => {
    expect(() => recordedRequest(get(`${ME}?auth=${SECRET}`), rules())).toThrow(new RecordingRefusedError(HOLDS))
    expect(() => recordedRequest(post(`{"auth":"${SECRET}"}`), rules())).toThrow(new RecordingRefusedError(HOLDS))
  })

  test("refuses a request that names a text it replaces, and one that names a made-up text", () => {
    const replacing = rules({ replacements: [NAMED] })

    expect(() => recordedRequest(get(`${API}/v1/users/maya-real`), replacing)).toThrow(new RecordingRefusedError(NAMES_REPLACED))
    expect(() => recordedRequest(post('{"login":"maya-real"}'), replacing)).toThrow(new RecordingRefusedError(NAMES_REPLACED))
    expect(() => recordedRequest(get(`${API}/v1/users/robin-example`), replacing)).toThrow(new RecordingRefusedError(NAMES_MADE_UP))
    expect(() => recordedRequest(post('{"login":"robin-example"}'), replacing)).toThrow(new RecordingRefusedError(NAMES_MADE_UP))
    expect(recordedRequest(get(`${API}/v1/users/7`), replacing)).toStrictEqual({ method: "GET", url: `${API}/v1/users/7` })
  })

  test("refuses a request that is at fault more than once for the first fault, in a fixed order", () => {
    const replacing = rules({ replacements: [NAMED] })

    expect(() => recordedRequest(get(`${ME}?token=${SECRET}`), replacing)).toThrow(new RecordingRefusedError(CARRIES))
    expect(() => recordedRequest(get(`${API}/v1/users/maya-real?auth=${SECRET}`), replacing)).toThrow(new RecordingRefusedError(HOLDS))
    expect(() => recordedRequest(get(`${API}/v1/users/maya-real?like=robin-example`), replacing)).toThrow(
      new RecordingRefusedError(NAMES_REPLACED)
    )
  })
})

describe("recordedResponse", () => {
  test("keeps the allowed headers alone, in lower case", () => {
    const headers = new Headers({
      "Content-Type": "application/json",
      Date: "Sat, 10 Oct 2026 10:00:00 GMT",
      ETag: '"v1"',
      "Set-Cookie": "session=abc",
      "X-Request-Id": "15"
    })

    expect(recordedResponse({ status: 200, headers, body: "{}" }, rules())).toStrictEqual({
      status: 200,
      headers: { "content-type": "application/json", date: "Sat, 10 Oct 2026 10:00:00 GMT", etag: '"v1"' },
      body: "{}"
    })
  })

  test("keeps the headers its rules name beside the fixed ones", () => {
    const answered = answer("{}", { "X-RateLimit-Remaining": "4999", "X-Request-Id": "15", "X-Powered-By": "a server" })
    const kept = keptHeaders(PROFILE, ["X-Request-Id"])

    expect(recordedResponse(answered, rules({ keptHeaders: kept }))).toStrictEqual({
      status: 200,
      headers: { "x-ratelimit-remaining": "4999", "x-request-id": "15" },
      body: "{}"
    })
  })

  test("leaves headers out where none is kept, and the body out where it is empty", () => {
    const unchanged = { status: 304, headers: new Headers({ "x-request-id": "15" }), body: "" }

    expect(recordedResponse(unchanged, rules())).toStrictEqual({ status: 304 })
  })

  test("writes the made-up text for the account's, every time, in the body and in a kept header", () => {
    const answered = answer('{"login":"kkdev","url":"https://example.test/kkdev"}', { location: "https://example.test/kkdev/next" })

    expect(recordedResponse(answered, rules({ replacements: [LOGIN] }))).toStrictEqual({
      status: 200,
      headers: { location: "https://example.test/tallybrook-dev/next" },
      body: '{"login":"tallybrook-dev","url":"https://example.test/tallybrook-dev"}'
    })
  })

  test("writes the longer of two texts first, whatever order they came in", () => {
    const answered = answer('{"login":"kkdev","email":"kkdev@mail.example.org"}')
    const written = { status: 200, body: '{"login":"tallybrook-dev","email":"robin@example.test"}' }
    const given = [LOGIN, ADDRESS]

    expect(recordedResponse(answered, rules({ replacements: given }))).toStrictEqual(written)
    expect(recordedResponse(answered, rules({ replacements: [ADDRESS, LOGIN] }))).toStrictEqual(written)
    // The list stays as it was given: a recording plants its made-up texts in the order of the flags they came by.
    expect(given).toEqual([LOGIN, ADDRESS])
  })

  test("of two texts of one length, writes the one given first", () => {
    const first = { from: "abcd", to: "FIRST" }
    const second = { from: "bcde", to: "SECOND" }

    expect(recordedResponse(answer("abcde"), rules({ replacements: [first, second] }))).toStrictEqual({ status: 200, body: "FIRSTe" })
    expect(recordedResponse(answer("abcde"), rules({ replacements: [second, first] }))).toStrictEqual({ status: 200, body: "aSECOND" })
  })

  test("writes a made-up text that holds $& as it is", () => {
    const answered = answer('{"login":"kkdev"}', { location: "https://example.test/kkdev" })

    expect(recordedResponse(answered, rules({ replacements: [{ from: "kkdev", to: "robin-$&-example" }] }))).toStrictEqual({
      status: 200,
      headers: { location: "https://example.test/robin-$&-example" },
      body: '{"login":"robin-$&-example"}'
    })
  })

  test("writes the source's own address for a stand-in's, every time, in the body and in a kept header", () => {
    const answered = answer(`{"self":"${STAND_IN}${PAGES}/0","next":"${STAND_IN}${PAGES}/1"}`, {
      link: `<${STAND_IN}${PAGES}/1>; rel="next", <${STAND_IN}${PAGES}/3>; rel="last"`
    })

    expect(recordedResponse(answered, rules({ address: { asked: STAND_IN, own: API } }))).toStrictEqual({
      status: 200,
      headers: { link: `<${API}${PAGES}/1>; rel="next", <${API}${PAGES}/3>; rel="last"` },
      body: `{"self":"${API}${PAGES}/0","next":"${API}${PAGES}/1"}`
    })
  })

  test("refuses a response that holds the secret in its body or in a kept header, and not one that holds it in a dropped header", () => {
    const refusal = new RecordingRefusedError("a response holds the credential")

    expect(() => recordedResponse(answer(`{"token":"${SECRET}"}`), rules())).toThrow(refusal)
    expect(() => recordedResponse(answer("{}", { location: `https://example.test/?next=${SECRET}` }), rules())).toThrow(refusal)
    expect(recordedResponse(answer("{}", { "set-cookie": `session=${SECRET}` }), rules())).toStrictEqual({ status: 200, body: "{}" })
  })
})

test("an empty secret refuses nothing", () => {
  const unset = rules({ secrets: [""] })

  expect(recordedRequest(get(ME), unset)).toStrictEqual({ method: "GET", url: ME })
  expect(recordedResponse(answer("{}", { etag: '"v1"' }), unset)).toStrictEqual({ status: 200, headers: { etag: '"v1"' }, body: "{}" })
})
