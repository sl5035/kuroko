import { describe, expect, test } from "vitest"
import { KurokoError } from "../../../src/platform/errors"
import type { Fetch } from "../../../src/platform/http"
import type { RecordedExchange } from "../../../src/testing/index"
import { keptHeaders, RecordingRefusedError, type RecordingRules } from "../../../src/testing/recorder/normalize"
import { RecordingStoppedError, Tape } from "../../../src/testing/recorder/tape"

/** A request as a test's source was sent it. */
interface Sent {
  method: string
  url: string
  headers: Record<string, string>
  body: string
}

// Made up, and of no vendor's form: a scan for secrets must not take it for a key.
const SECRET = "made-up-token"
const API = "https://api.example.test"
const ME = `${API}/v1/me`
const PAGE = `${API}/v1/streams/chat/pages/0`
const ITEM = `${API}/v1/items/m1`
const GRAPHQL = `${API}/graphql`
const STAND_IN = "http://127.0.0.1:4010"
const JSON_TYPE = { "content-type": "application/json" }
const VIEWER = '{"query":"query Viewer { viewer { id } }"}'
const TEAMS = '{"query":"query Teams { teams { nodes { id } } }"}'
const ONLY_READS = "was not sent: a recorder only reads"
const NO_REFUSAL = "a recording holds no refusal"
const NOT_RECORDED = "a read asked api.example.test for what the first pass did not record"
const FIRST_PAGE: RecordedExchange = {
  request: { method: "GET", url: PAGE },
  response: { status: 200, headers: JSON_TYPE, body: '{"page":1}' }
}
const VIEWED: RecordedExchange = {
  request: { method: "POST", url: GRAPHQL, body: VIEWER },
  response: { status: 200, headers: JSON_TYPE, body: '{"data":{}}' }
}

/** The rules of a recording that keeps the fixed headers, replaces nothing and knows one secret, with a test's own laid over them. */
function rules(own: Partial<RecordingRules> = {}): RecordingRules {
  return { keptHeaders: keptHeaders(null), replacements: [], secrets: [SECRET], ...own }
}

/** What a source answers: a status and a body that is JSON, or no body where `body` is null. */
function reply(status = 200, body: string | null = "{}", headers: Record<string, string> = {}): Response {
  return new Response(body, { status, headers: { ...(body === null ? {} : JSON_TYPE), ...headers } })
}

/** How a tape writes down a reply of a status and a JSON body that came with no header a recording keeps but the one that says so. */
function written(status = 200, body = "{}"): RecordedExchange["response"] {
  return { status, headers: JSON_TYPE, body }
}

/**
 * A tape on a source of the test's own, which answers each request with the next of `replies`, or throws it, and keeps what it
 * was sent: `sent` is every request that reached the source. The options a test gives are laid over a recording's own.
 */
function taped(replies: (Response | Error)[], own: Partial<ConstructorParameters<typeof Tape>[0]> = {}): { tape: Tape; sent: Sent[] } {
  const sent: Sent[] = []
  const left = [...replies]
  const network: Fetch = async (input, init) => {
    const request = new Request(input, init)
    sent.push({ method: request.method, url: request.url, headers: Object.fromEntries(request.headers), body: await request.text() })
    const next = left.shift()
    if (next === undefined) throw new Error("the test's source was asked more often than it has replies")
    if (next instanceof Error) throw next
    return next
  }
  return { tape: new Tape({ network, rules: rules(), reads: [], ...own }), sent }
}

/** What a request that is to fail rejects with; the test fails where it is answered. */
async function refusalOf(request: Promise<Response>): Promise<unknown> {
  const answered = await request.then(
    () => true,
    (err: unknown) => err
  )
  if (answered === true) throw new Error("the request was answered, and was to be refused")
  return answered
}

describe("Tape.life", () => {
  test("asks the source once, and writes down what was asked and what it said", async () => {
    const { tape, sent } = taped([reply(200, '{"id":"u1"}')])

    const response = await tape.life("credential")(ME, { method: "get", headers: { authorization: `Bearer ${SECRET}` } })

    expect(response.status).toBe(200)
    expect(sent).toEqual([{ method: "GET", url: ME, headers: { authorization: `Bearer ${SECRET}` }, body: "" }])
    expect(tape.asked).toBe(1)
    expect(tape.of("credential")).toStrictEqual([{ request: { method: "GET", url: ME }, response: written(200, '{"id":"u1"}') }])
    expect(tape.stopped).toBeUndefined()
  })

  test("hands the connector the response as it is written down", async () => {
    const said = reply(200, '{"login":"kkdev"}', { "set-cookie": "session=abc", etag: '"v1"' })
    const { tape } = taped([said], { rules: rules({ replacements: [{ from: "kkdev", to: "tallybrook-dev" }] }) })

    const response = await tape.life("credential")(ME)

    expect(response).not.toBe(said)
    expect(response.status).toBe(200)
    expect(Object.fromEntries(response.headers)).toEqual({ ...JSON_TYPE, etag: '"v1"' })
    expect(await response.text()).toBe('{"login":"tallybrook-dev"}')
  })

  test("answers a second life from what the first recorded, and asks nothing", async () => {
    const { tape, sent } = taped([reply(200, '{"id":"u1"}')])

    const first = await tape.life("credential")(ME)
    const second = await tape.life("credential")(ME)

    expect(await first.text()).toBe('{"id":"u1"}')
    expect(await second.text()).toBe('{"id":"u1"}')
    expect(sent).toHaveLength(1)
    expect(tape.asked).toBe(1)
    expect(tape.of("credential")).toHaveLength(1)
  })

  test("within one life the same request twice is asked twice and written twice", async () => {
    const { tape, sent } = taped([reply(200, '{"page":1}'), reply(200, '{"page":2}')])
    const life = tape.life("exchanges")

    const first = await life(PAGE)
    const second = await life(PAGE)

    expect([await first.text(), await second.text()]).toEqual(['{"page":1}', '{"page":2}'])
    expect(sent).toHaveLength(2)
    expect(tape.asked).toBe(2)
    expect(tape.of("exchanges")).toStrictEqual([
      { request: { method: "GET", url: PAGE }, response: written(200, '{"page":1}') },
      { request: { method: "GET", url: PAGE }, response: written(200, '{"page":2}') }
    ])
  })

  // The recorded double knows no request header: a connector that asks an address again is played what that second asking got.
  test("plays a later life the responses a request got in the order they were first given, a 304 behind its 200", async () => {
    const { tape, sent } = taped([reply(200, '{"page":1}', { etag: '"v1"' }), reply(304, null, { etag: '"v1"' }), reply(200, '{"page":2}')])
    const first = tape.life("exchanges")
    await first(PAGE)
    await first(PAGE, { headers: { "if-none-match": '"v1"' } })
    const later = tape.life("exchanges")

    const statuses = [(await later(PAGE)).status, (await later(PAGE)).status]

    expect(statuses).toEqual([200, 304])
    expect(sent).toHaveLength(2)

    const third = await later(PAGE)

    expect(await third.text()).toBe('{"page":2}')
    expect(sent).toHaveLength(3)
    expect(tape.of("exchanges")).toHaveLength(3)
  })

  test("tells two posts apart by their bodies", async () => {
    const { tape, sent } = taped([reply(200, '{"data":{"viewer":{"id":"u1"}}}'), reply(200, '{"data":{"teams":{"nodes":[]}}}')], {
      reads: ["/graphql"]
    })
    const first = tape.life("exchanges")
    await first(GRAPHQL, { method: "POST", body: VIEWER })
    await first(GRAPHQL, { method: "POST", body: TEAMS })

    const again = await tape.life("exchanges")(GRAPHQL, { method: "POST", body: TEAMS })

    expect(await again.text()).toBe('{"data":{"teams":{"nodes":[]}}}')
    expect(sent.map(({ method, body }) => [method, body])).toEqual([
      ["POST", VIEWER],
      ["POST", TEAMS]
    ])
    expect(tape.of("exchanges").map(({ request }) => request)).toStrictEqual([
      { method: "POST", url: GRAPHQL, body: VIEWER },
      { method: "POST", url: GRAPHQL, body: TEAMS }
    ])
  })

  test("keeps each section apart", async () => {
    const { tape, sent } = taped([reply(200, '{"asked":1}'), reply(200, '{"asked":2}')])

    await tape.life("exchanges")(PAGE)
    const listed = await tape.life("listing")(PAGE)

    expect(await listed.text()).toBe('{"asked":2}')
    expect(sent).toHaveLength(2)
    expect(tape.of("exchanges")).toHaveLength(1)
    expect(tape.of("listing")).toHaveLength(1)
    expect([tape.of("credential"), tape.of("fetched"), tape.of("aside")]).toEqual([[], [], []])
  })

  test.each([200, 204, 301, 304, 399, 404, 410])("keeps a %i", async (status) => {
    const body = status === 204 || status === 304 ? null : '{"said":true}'
    const { tape } = taped([reply(status, body)])

    const response = await tape.life("fetched")(ITEM)

    expect(response.status).toBe(status)
    expect(await response.text()).toBe(body ?? "")
    expect(tape.of("fetched")).toStrictEqual([
      { request: { method: "GET", url: ITEM }, response: body === null ? { status } : written(status, body) }
    ])
    expect(tape.stopped).toBeUndefined()
  })

  test.each([400, 401, 403, 429, 500, 503])("stops at a %i and writes nothing of it", async (status) => {
    const { tape, sent } = taped([reply(status, '{"message":"okapi-harbor"}')])

    const refusal = await refusalOf(tape.life("credential")(ME))

    expect(refusal).toEqual(new RecordingStoppedError(`api.example.test answered GET /v1/me with ${status}: ${NO_REFUSAL}`))
    expect(tape.stopped).toBe(refusal)
    expect(tape.of("credential")).toEqual([])
    expect(sent).toHaveLength(1)
    expect(tape.asked).toBe(1)
  })

  test.each([405, 409, 411])("stops at a %i, which stands beside a status it keeps", async (status) => {
    const { tape } = taped([reply(status)])

    await expect(tape.life("fetched")(ITEM)).rejects.toThrow(
      new RecordingStoppedError(`api.example.test answered GET /v1/items/m1 with ${status}: ${NO_REFUSAL}`)
    )
    expect(tape.of("fetched")).toEqual([])
  })

  // Left unread, a long body holds its connection open, and with it the process that is to end.
  test("lets go of the body of a response it stops at, and stops all the same where the body cannot be let go", async () => {
    const refused = reply(401, '{"message":"okapi-harbor"}')
    let tried = false
    const held = new ReadableStream({
      cancel: () => {
        tried = true
        return Promise.reject(new Error("okapi-harbor cannot be let go"))
      }
    })
    const stop = new RecordingStoppedError(`api.example.test answered GET /v1/me with 401: ${NO_REFUSAL}`)

    await expect(taped([refused]).tape.life("credential")(ME)).rejects.toThrow(stop)
    await expect(taped([new Response(held, { status: 401 })]).tape.life("credential")(ME)).rejects.toThrow(stop)

    expect(refused.bodyUsed).toBe(true)
    expect(tried).toBe(true)
  })

  test("with keeps given, holds any status, and no other", async () => {
    const all = taped([reply(500, '{"message":"down"}')], { keeps: () => true })
    const none = taped([reply(200)], { keeps: () => false })

    const response = await all.tape.life("aside")(ME)

    expect(response.status).toBe(500)
    expect(all.tape.of("aside")).toStrictEqual([{ request: { method: "GET", url: ME }, response: written(500, '{"message":"down"}') }])
    expect(all.tape.stopped).toBeUndefined()
    await expect(none.tape.life("aside")(ME)).rejects.toThrow(
      new RecordingStoppedError(`api.example.test answered GET /v1/me with 200: ${NO_REFUSAL}`)
    )
  })

  test.each(["DELETE", "PUT", "PATCH"])("does not send a %s", async (method) => {
    const { tape, sent } = taped([reply()], { reads: ["/v1/items/m1"] })

    const refusal = await refusalOf(tape.life("fetched")(ITEM, { method, body: "{}" }))

    expect(refusal).toEqual(new RecordingStoppedError(`a ${method} to api.example.test/v1/items/m1 ${ONLY_READS}`))
    expect(tape.stopped).toBe(refusal)
    expect(sent).toEqual([])
    expect(tape.asked).toBe(0)
    expect(tape.of("fetched")).toEqual([])
  })

  test("does not send a POST to a path that is no declared read", async () => {
    const beside = taped([reply()], { reads: ["/graphql"] })
    const undeclared = taped([reply()])

    await expect(beside.tape.life("exchanges")(`${API}/graphql/v2`, { method: "POST", body: VIEWER })).rejects.toThrow(
      new RecordingStoppedError(`a POST to api.example.test/graphql/v2 ${ONLY_READS}`)
    )
    await expect(undeclared.tape.life("exchanges")(ITEM, { method: "POST" })).rejects.toThrow(
      new RecordingStoppedError(`a POST to api.example.test/v1/items/m1 ${ONLY_READS}`)
    )
    expect([beside.sent, undeclared.sent]).toEqual([[], []])
  })

  test("sends a POST to a declared read, and not one that holds the word mutation", async () => {
    const reading = taped([reply(), reply()], { reads: ["/graphql"] })
    const writing = taped([reply()], { reads: ["/graphql"] })
    const permuted = '{"query":"query Order { permutation { id } }"}'
    const deleting = '{"query":"mutation { issueDelete(id: \\"1\\") { success } }"}'

    await reading.tape.life("exchanges")(GRAPHQL, { method: "POST", body: VIEWER })
    await reading.tape.life("exchanges")(GRAPHQL, { method: "POST", body: permuted })
    const refusal = await refusalOf(writing.tape.life("exchanges")(GRAPHQL, { method: "POST", body: deleting }))

    expect(reading.sent.map(({ body }) => body)).toEqual([VIEWER, permuted])
    expect(reading.tape.asked).toBe(2)
    expect(refusal).toEqual(new RecordingStoppedError("a POST to api.example.test/graphql was not sent: it holds the word mutation"))
    expect(writing.tape.stopped).toBe(refusal)
    expect(writing.sent).toEqual([])
  })

  test("looks at whether a POST goes to a declared read before it looks for the word mutation", async () => {
    const { tape } = taped([])

    await expect(tape.life("exchanges")(ITEM, { method: "POST", body: "mutation { okapi-harbor }" })).rejects.toThrow(
      new RecordingStoppedError(`a POST to api.example.test/v1/items/m1 ${ONLY_READS}`)
    )
  })

  test("sends a HEAD as it sends a GET", async () => {
    const { tape, sent } = taped([reply(200, null, { etag: '"v1"' })])

    const response = await tape.life("exchanges")(PAGE, { method: "HEAD" })

    expect(response.headers.get("etag")).toBe('"v1"')
    expect(sent.map(({ method }) => method)).toEqual(["HEAD"])
    expect(tape.of("exchanges")).toStrictEqual([
      { request: { method: "HEAD", url: PAGE }, response: { status: 200, headers: { etag: '"v1"' } } }
    ])
  })

  test("tells a request of another method apart, at the same address", async () => {
    const { tape, sent } = taped([reply(200, '{"page":1}'), reply(200, null)])
    await tape.life("exchanges")(PAGE)

    const headed = await tape.life("exchanges")(PAGE, { method: "HEAD" })

    expect(await headed.text()).toBe("")
    expect(sent.map(({ method }) => method)).toEqual(["GET", "HEAD"])
  })

  test("names the source's own host where a stand-in was asked", async () => {
    const standIn = { rules: rules({ address: { asked: STAND_IN, own: API } }) }
    const answered = taped([reply(200, `{"self":"${STAND_IN}/v1/me"}`)], standIn)
    const refused = taped([reply(401)], standIn)
    const reading = taped([], standIn)
    const played = taped([], standIn)
    played.tape.load("exchanges", [])

    await answered.tape.life("credential")(`${STAND_IN}/v1/me`)
    await answered.tape.life("credential")(`${STAND_IN}/v1/me`)

    expect(answered.sent.map(({ url }) => url)).toEqual([`${STAND_IN}/v1/me`])
    expect(answered.tape.of("credential")).toStrictEqual([
      { request: { method: "GET", url: ME }, response: written(200, `{"self":"${ME}"}`) }
    ])
    await expect(refused.tape.life("credential")(`${STAND_IN}/v1/me`)).rejects.toThrow(
      new RecordingStoppedError(`api.example.test answered GET /v1/me with 401: ${NO_REFUSAL}`)
    )
    await expect(reading.tape.life("fetched")(`${STAND_IN}/v1/items/m1`, { method: "DELETE" })).rejects.toThrow(
      new RecordingStoppedError(`a DELETE to api.example.test/v1/items/m1 ${ONLY_READS}`)
    )
    await expect(played.tape.life("exchanges")(`${STAND_IN}/v1/me`)).rejects.toThrow(
      new RecordingStoppedError(`${NOT_RECORDED}: GET /v1/me`)
    )
  })

  // What an address asks for behind its path can hold what an account holds, and a message is repeated to whoever runs the recorder.
  test("names the path of a request it stops at, and nothing an address holds behind it", async () => {
    const searched = `${API}/v1/search?q=okapi-harbor`
    const played = taped([])
    played.tape.load("exchanges", [])

    await expect(taped([reply(403)]).tape.life("exchanges")(searched)).rejects.toThrow(
      new RecordingStoppedError(`api.example.test answered GET /v1/search with 403: ${NO_REFUSAL}`)
    )
    await expect(taped([]).tape.life("exchanges")(searched, { method: "PUT" })).rejects.toThrow(
      new RecordingStoppedError(`a PUT to api.example.test/v1/search ${ONLY_READS}`)
    )
    await expect(
      taped([], { reads: ["/v1/search"] }).tape.life("exchanges")(searched, { method: "POST", body: "mutation { okapi-harbor }" })
    ).rejects.toThrow(new RecordingStoppedError("a POST to api.example.test/v1/search was not sent: it holds the word mutation"))
    await expect(played.tape.life("exchanges")(searched)).rejects.toThrow(new RecordingStoppedError(`${NOT_RECORDED}: GET /v1/search`))
  })

  test("a refusal of what may be written down stops the recording", async () => {
    const { tape, sent } = taped([reply(200, `{"token":"${SECRET}"}`)])

    const refusal = await refusalOf(tape.life("credential")(ME))

    expect(refusal).toEqual(new RecordingRefusedError("a response holds the credential"))
    expect(tape.stopped).toBe(refusal)
    expect(tape.of("credential")).toEqual([])
    expect(sent).toHaveLength(1)
    expect(tape.asked).toBe(1)
  })

  test("a request that may not be written down is not sent, and stops the recording", async () => {
    const { tape, sent } = taped([reply()])

    const refusal = await refusalOf(tape.life("credential")(`${ME}?auth=${SECRET}`))

    expect(refusal).toEqual(new RecordingRefusedError("a request holds the credential outside its headers"))
    expect(tape.stopped).toBe(refusal)
    expect(sent).toEqual([])
    expect(tape.asked).toBe(0)
  })

  test("what the network throws is passed on, and kept only when it is Kuroko's", async () => {
    const unreachable = new TypeError("fetch failed")
    const offTheList = new KurokoError("request to api.example.test refused: the host is not on the allow-list")
    const failing = taped([unreachable])
    const refused = taped([offTheList])

    expect(await refusalOf(failing.tape.life("credential")(ME))).toBe(unreachable)
    expect(await refusalOf(refused.tape.life("credential")(ME))).toBe(offTheList)

    expect(failing.tape.stopped).toBeUndefined()
    expect(refused.tape.stopped).toBe(offTheList)
    expect([failing.tape.of("credential"), refused.tape.of("credential")]).toEqual([[], []])
  })

  test("counts the requests the source answered, whatever it answered, and none that the network threw for", async () => {
    const { tape, sent } = taped([reply(), new TypeError("fetch failed"), reply(404), reply(500)])
    const life = tape.life("fetched")

    await life(ITEM)
    await refusalOf(life(ITEM))
    await life(ITEM)
    await refusalOf(life(ITEM))

    expect(sent).toHaveLength(4)
    expect(tape.asked).toBe(3)
  })

  test("keeps the first error of Kuroko's that a life threw, and no later one", async () => {
    const { tape } = taped([reply(401)])
    const life = tape.life("credential")

    const first = await refusalOf(life(ME))
    const later = await refusalOf(life(`${ME}?auth=${SECRET}`))

    expect(later).toEqual(new RecordingRefusedError("a request holds the credential outside its headers"))
    expect(tape.stopped).toBe(first)
  })

  // A source that has just refused is not asked again: a connector, or the suite, may read on after a read that failed.
  test("asks the source nothing more once the recording has stopped, and goes on playing what it holds", async () => {
    const { tape, sent } = taped([reply(200, '{"page":1}'), reply(429), reply(200, '{"id":"u1"}')])
    await tape.life("exchanges")(PAGE)
    const stop = await refusalOf(tape.life("exchanges")(ITEM))

    const played = await tape.life("exchanges")(PAGE)
    const refusals = [await refusalOf(tape.life("exchanges")(ME)), await refusalOf(tape.life("credential")(ME))]

    expect(await played.text()).toBe('{"page":1}')
    expect(refusals).toEqual([stop, stop])
    expect(refusals[0]).toBe(stop)
    expect(tape.stopped).toBe(stop)
    expect(sent.map(({ url }) => url)).toEqual([PAGE, ITEM])
    expect(tape.asked).toBe(2)
  })

  test("hands on the signal of the request, and passes on what a request that is called off rejects with", async () => {
    const calledOff = new AbortController()
    const reason = new Error("called off")
    let reached = (): void => {}
    const underWay = new Promise<void>((resolve) => {
      reached = resolve
    })
    const network: Fetch = (input, init) => {
      const { signal } = new Request(input, init)
      reached()
      return new Promise((_resolve, reject) => signal.addEventListener("abort", () => reject(signal.reason)))
    }
    const tape = new Tape({ network, rules: rules(), reads: [] })

    const asking = refusalOf(tape.life("exchanges")(new Request(PAGE, { signal: calledOff.signal })))
    await underWay
    calledOff.abort(reason)

    expect(await asking).toBe(reason)
    expect(tape.stopped).toBeUndefined()
    expect(tape.of("exchanges")).toEqual([])
  })
})

describe("Tape.load", () => {
  test("plays a section loaded from an earlier pass and never asks for it", async () => {
    const { tape, sent } = taped([reply()], { reads: ["/graphql"] })
    tape.load("exchanges", [FIRST_PAGE, VIEWED])

    const page = await tape.life("exchanges")(PAGE)
    const viewer = await tape.life("exchanges")(GRAPHQL, { method: "POST", body: VIEWER })

    expect([await page.text(), await viewer.text()]).toEqual(['{"page":1}', '{"data":{}}'])
    expect(tape.stopped).toBeUndefined()

    const refusal = await refusalOf(tape.life("exchanges")(`${API}/v1/streams/chat/pages/9`))

    expect(refusal).toEqual(new RecordingStoppedError(`${NOT_RECORDED}: GET /v1/streams/chat/pages/9`))
    expect(tape.stopped).toBe(refusal)
    expect(sent).toEqual([])
    expect(tape.asked).toBe(0)
    expect(tape.of("exchanges")).toStrictEqual([FIRST_PAGE, VIEWED])
  })

  test("plays a life what the section holds once, and asks for no second answer to it", async () => {
    const { tape, sent } = taped([reply()])
    tape.load("exchanges", [FIRST_PAGE])
    const life = tape.life("exchanges")
    await life(PAGE)

    await expect(life(PAGE)).rejects.toThrow(new RecordingStoppedError(`${NOT_RECORDED}: GET /v1/streams/chat/pages/0`))
    expect(sent).toEqual([])
  })

  // So a section loaded from an earlier pass is never asked for, whatever the request is.
  test("stops a request it would never send at the loaded section, before it looks at what the request is", async () => {
    const deleting = taped([reply()])
    const writing = taped([reply()], { reads: ["/graphql"] })
    deleting.tape.load("exchanges", [FIRST_PAGE])
    writing.tape.load("exchanges", [FIRST_PAGE])

    await expect(deleting.tape.life("exchanges")(ITEM, { method: "DELETE" })).rejects.toThrow(
      new RecordingStoppedError(`${NOT_RECORDED}: DELETE /v1/items/m1`)
    )
    await expect(writing.tape.life("exchanges")(GRAPHQL, { method: "POST", body: "mutation { okapi-harbor }" })).rejects.toThrow(
      new RecordingStoppedError(`${NOT_RECORDED}: POST /graphql`)
    )
    expect([deleting.sent, writing.sent]).toEqual([[], []])
  })

  test("refuses a request that may not be written down before it looks for an answer to it", async () => {
    const { tape } = taped([])
    tape.load("exchanges", [{ request: { method: "GET", url: `${ME}?auth=${SECRET}` }, response: written() }])

    await expect(tape.life("exchanges")(`${ME}?auth=${SECRET}`)).rejects.toThrow(
      new RecordingRefusedError("a request holds the credential outside its headers")
    )
  })

  // The recorded double's own rule: a request's body counts only where the exchange holds one.
  test("plays an exchange that holds no body for a request of its method and address, whatever the request's body", async () => {
    const { tape, sent } = taped([], { reads: ["/graphql"] })
    tape.load("exchanges", [{ request: { method: "POST", url: GRAPHQL }, response: written(200, '{"data":{}}') }])

    const played = await tape.life("exchanges")(GRAPHQL, { method: "POST", body: VIEWER })

    expect(await played.text()).toBe('{"data":{}}')
    expect(sent).toEqual([])
  })

  test("leaves every other section open", async () => {
    const { tape, sent } = taped([reply(200, '{"ids":[]}')])
    tape.load("exchanges", [FIRST_PAGE])

    const listed = await tape.life("listing")(PAGE)

    expect(await listed.text()).toBe('{"ids":[]}')
    expect(sent).toHaveLength(1)
    expect(tape.of("listing")).toHaveLength(1)
  })

  test("closes a section that is loaded with nothing", async () => {
    const { tape, sent } = taped([reply()])
    tape.load("credential", [])

    await expect(tape.life("credential")(ME)).rejects.toThrow(new RecordingStoppedError(`${NOT_RECORDED}: GET /v1/me`))
    expect(sent).toEqual([])
  })

  // The recorded double takes each exchange it is handed for an answer of its own, and the tape answers as the double will.
  test("plays an exchange that was handed over twice two times in a life", async () => {
    const { tape } = taped([])
    tape.load("exchanges", [FIRST_PAGE, FIRST_PAGE])
    const life = tape.life("exchanges")

    const statuses = [(await life(PAGE)).status, (await life(PAGE)).status]

    expect(statuses).toEqual([200, 200])
    expect(tape.of("exchanges")).toStrictEqual([FIRST_PAGE, FIRST_PAGE])
    await expect(life(PAGE)).rejects.toThrow(new RecordingStoppedError(`${NOT_RECORDED}: GET /v1/streams/chat/pages/0`))
  })

  test("plays an exchange that holds an empty text as a response with no body, which a 304 needs", async () => {
    const { tape } = taped([])
    tape.load("exchanges", [
      { request: { method: "GET", url: PAGE }, response: { status: 304, body: "" } },
      { request: { method: "GET", url: ME }, response: { status: 200, body: "" } }
    ])
    const life = tape.life("exchanges")

    const unchanged = await life(PAGE)
    const empty = await life(ME)

    expect([unchanged.status, unchanged.body]).toEqual([304, null])
    expect([empty.status, empty.body, empty.headers.get("content-type")]).toEqual([200, null, null])
  })
})

describe("Tape.stop", () => {
  test("stop() ends the recording for a reason of its own, and the first reason stays", () => {
    const { tape } = taped([])
    const pause = "the connector asks not to be read again before 2026-10-10T11:00:00.000Z: record then"

    const first = tape.stop(pause)
    const second = tape.stop("another reason")

    expect(first).toEqual(new RecordingStoppedError(pause))
    expect(second).toEqual(new RecordingStoppedError("another reason"))
    expect(tape.stopped).toBe(first)
  })

  test("a reason of its own gives way to what stopped a request before it", async () => {
    const { tape } = taped([reply(401)])

    const refusal = await refusalOf(tape.life("credential")(ME))
    const own = tape.stop("a reason of its own")

    expect(own).toEqual(new RecordingStoppedError("a reason of its own"))
    expect(tape.stopped).toBe(refusal)
  })

  test("after stop() the source is asked nothing more, and a request is told the reason", async () => {
    const { tape, sent } = taped([reply()])

    const own = tape.stop("a reason of its own")

    expect(await refusalOf(tape.life("exchanges")(PAGE))).toBe(own)
    expect(sent).toEqual([])
    expect(tape.asked).toBe(0)
  })
})
