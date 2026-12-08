import { inspect } from "node:util"
import { describe, expect, expectTypeOf, test } from "vitest"
import { ConnectorError, RateLimitedError, SchemaDriftError } from "../../../src/connectors/errors"
import {
  CalendarCallError,
  createMcpClient,
  MCP_PROTOCOL_VERSION,
  READ_TOOLS,
  ToolNotAllowedError,
  type McpClient,
  type ReadTool
} from "../../../src/connectors/google/mcp"
import { GOOGLE_HOSTS, GOOGLE_RATE_PROFILE, googleAddresses } from "../../../src/connectors/google/token"
import { allowSource } from "../../../src/connectors/registry"
import { REQUEST_LIMIT_MS } from "../../../src/connectors/transport"
import { createAllowList } from "../../../src/platform/http"
import {
  FakeClock,
  MemoryLogger,
  RecordedHttp,
  type RecordedExchange,
  type RecordedResponse,
  type UnreachableExchange
} from "../../../src/testing/index"

// Google's answers here are written from its reference as of 2026-12-06, not recorded with a token: the output its calendar
// server's `tools/list` publishes for `list_events`, its guide to approvals (`resultType` "input_required", error -32021, a reason
// in `_meta["google.com/error"]`), what both of its servers answered calls with no valid token (a 401 whose body is a tool's
// failure), and the 403 for a rate that Google's REST APIs write, which the calendar server is not known to send. Made up: the
// tokens, the events, Maya Okafor, and every word put where Google writes its own.

/** Where the clock of every test stands. */
const NOW = Date.parse("2026-12-07T15:00:00.000Z")
/** A signal nothing aborts. */
const NEVER = new AbortController().signal
const CALENDAR_URL = "https://calendarmcp.googleapis.com/mcp/v1"
/** Kuroko's version, as each call names it. */
const VERSION = "0.1.0"
/** Neither has the form of Google's own, so that no secret scan takes one for a credential. */
const ACCESS_TOKEN = "made-up-access-token"
const RENEWED_TOKEN = "made-up-renewed-token"
/** What the calendar's read asks of a window, in the form `list_events` takes. */
const WINDOW_ARGUMENTS = {
  calendarId: "primary",
  startTime: "2026-12-07T14:30:00",
  endTime: "2026-12-08T09:00:00",
  timeZone: "UTC",
  orderBy: "startTime",
  eventType: ["DEFAULT"],
  pageSize: 250
}
/** What `list_events` gives for the window: one meeting, and no further page. */
const EVENTS = {
  events: [
    {
      id: "made-up-event-1",
      status: "confirmed",
      summary: "Made-up planning",
      start: { dateTime: "2026-12-07T16:00:00Z", timeZone: "UTC" },
      end: { dateTime: "2026-12-07T16:30:00Z", timeZone: "UTC" },
      attendees: [{ email: "maya.okafor@example.com", displayName: "Maya Okafor", responseStatus: "accepted", self: true }]
    }
  ]
}
/** A made-up text, put where Google writes words of its own: nothing of it may be repeated. */
const PLANTED = "cobalt-orchard rings at noon"
/** What both servers answer, with a 401, a call whose token they do not take: a tool's failure, in words of Google's. */
const TOKEN_REFUSED = { content: [{ type: "text", text: PLANTED }], isError: true, resultType: "complete" }

interface Seams {
  http: RecordedHttp
  clock: FakeClock
  logger: MemoryLogger
}

/** How many times a client asked for its token, and for a fresh one. */
interface Asked {
  token: number
  renew: number
}

/** The client as a caller that holds a tool's name as text sees it: a method's parameter takes the wider type. */
interface AnyNameCaller {
  call(tool: string, args: Readonly<Record<string, unknown>>, signal: AbortSignal): Promise<unknown>
}

/** A double that plays `exchanges` back on a clock at NOW, Google's hosts allowed as a core allows them, or a stand-in's instead. */
function seamsOn(exchanges: Array<RecordedExchange | UnreachableExchange>, endpoint?: string): Seams {
  const allowList = createAllowList()
  allowSource(allowList, { hosts: GOOGLE_HOSTS, rateProfile: GOOGLE_RATE_PROFILE }, endpoint)
  const clock = new FakeClock(NOW)
  const logger = new MemoryLogger()
  return { http: new RecordedHttp(exchanges, { allowList, clock, logger }), clock, logger }
}

/** A client on `seams` whose token is ACCESS_TOKEN and whose fresh one RENEWED_TOKEN, and a count of what it asked for. */
function clientOn(seams: Seams, url = CALENDAR_URL): { client: McpClient; asked: Asked } {
  const asked: Asked = { token: 0, renew: 0 }
  const client = createMcpClient(seams, {
    url,
    version: VERSION,
    token() {
      asked.token += 1
      return Promise.resolve(ACCESS_TOKEN)
    },
    renew() {
      asked.renew += 1
      return Promise.resolve(RENEWED_TOKEN)
    }
  })
  return { client, asked }
}

/** A POST to the calendar server, and the reply played back for it. Its body is asserted on `requests`. */
function post(response: RecordedResponse, url = CALENDAR_URL): RecordedExchange {
  return { request: { method: "POST", url }, response }
}

/** A reply whose body is JSON. */
function json(body: unknown, status = 200, headers: Record<string, string> = {}): RecordedResponse {
  return { status, headers: { "content-type": "application/json", ...headers }, body: JSON.stringify(body) }
}

/** A reply whose body is the event stream `body`. */
function stream(body: string, contentType = "text/event-stream"): RecordedResponse {
  return { status: 200, headers: { "content-type": contentType }, body }
}

/** The JSON-RPC answer to the request of `id` that carries `result`. */
function answer(result: unknown, id = 1): Record<string, unknown> {
  return { jsonrpc: "2.0", id, result }
}

/** The JSON-RPC answer to the request of `id` that carries an error of `code`, in words of Google's. */
function rpcError(code: number, id = 1): Record<string, unknown> {
  return { jsonrpc: "2.0", id, error: { code, message: PLANTED } }
}

/** A tool's result as the calendar server gives one: complete, with its structured content and the same written as text. */
function complete(structured: unknown): Record<string, unknown> {
  return {
    content: [{ type: "text", text: JSON.stringify(structured) }],
    structuredContent: structured,
    isError: false,
    resultType: "complete"
  }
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
  if (failure instanceof ConnectorError || failure instanceof CalendarCallError) return failure.code
  return failure instanceof Error ? failure.name : failure
}

/** What each of `responses` comes to, played each to a call of a client of its own: the call's result, or its failure in a word. */
async function callsOf(responses: Array<RecordedResponse | "unreachable">): Promise<unknown[]> {
  const ends: unknown[] = []
  for (const response of responses) {
    const { client } = clientOn(seamsOn([{ request: { method: "POST", url: CALENDAR_URL }, response }]))
    ends.push(await client.call("list_events", WINDOW_ARGUMENTS, NEVER).then((result) => result, wordOf))
  }
  return ends
}

/** The JSON-RPC id a request's body names. */
function idOf(body: string): unknown {
  const sent: unknown = JSON.parse(body)
  return typeof sent === "object" && sent !== null && "id" in sent ? sent.id : undefined
}

/** Gives the code under test its turns with no time passing: it runs on until it waits for a reply or for the clock. */
async function turns(clock: FakeClock): Promise<void> {
  for (let turn = 0; turn < 20; turn++) await clock.turn()
}

describe("the tools of Google's calendar server", () => {
  test("that Kuroko may call are list_events alone, in the list and in the type, written in the protocol of 2026-07-28", () => {
    expect(READ_TOOLS).toEqual(["list_events"])
    expectTypeOf<ReadTool>().toEqualTypeOf<"list_events">()
    expect(MCP_PROTOCOL_VERSION).toBe("2026-07-28")
  })

  test("refuse every other name before a token is asked for or anything is sent", async () => {
    const others = [
      "create_event",
      "update_event",
      "delete_event",
      "respond_to_event",
      "suggest_time",
      "get_event",
      "list_calendars",
      "search_events",
      ""
    ]
    const seams = seamsOn([])
    const { client, asked } = clientOn(seams)
    // Called through a type that takes any text, as a caller that holds the name as a string would: the list holds at run time.
    const caller: AnyNameCaller = client

    const failures: unknown[] = []
    for (const name of others) failures.push(await failureOf(caller.call(name, WINDOW_ARGUMENTS, NEVER)))

    expect(failures.map((failure) => failure instanceof ToolNotAllowedError)).toEqual(others.map(() => true))
    expect(seams.http.requests).toHaveLength(0)
    expect(asked).toEqual({ token: 0, renew: 0 })
  })
})

describe("a call", () => {
  test("posts the six headers and the body Google's servers take, the method and the tool repeated in headers of their own", async () => {
    const seams = seamsOn([post(json(answer(complete(EVENTS))))])
    const { client, asked } = clientOn(seams)

    await client.call("list_events", WINDOW_ARGUMENTS, NEVER)

    expect(seams.http.requests).toHaveLength(1)
    const [sent] = seams.http.requests
    expect(sent?.method).toBe("POST")
    expect(sent?.url).toBe(CALENDAR_URL)
    expect(sent?.headers).toStrictEqual({
      authorization: `Bearer ${ACCESS_TOKEN}`,
      "content-type": "application/json",
      accept: "application/json, text/event-stream",
      "mcp-protocol-version": "2026-07-28",
      "mcp-method": "tools/call",
      "mcp-name": "list_events"
    })
    expect(sent?.body).toBe(
      `{"jsonrpc":"2.0","id":1,"method":"tools/call","params":{"name":"list_events","arguments":${JSON.stringify(WINDOW_ARGUMENTS)},` +
        `"_meta":{"io.modelcontextprotocol/protocolVersion":"2026-07-28",` +
        `"io.modelcontextprotocol/clientInfo":{"name":"Kuroko","version":"${VERSION}"}}}}`
    )
    const body: unknown = JSON.parse(sent?.body ?? "")
    expect(body).toMatchObject({ method: sent?.headers["mcp-method"], params: { name: sent?.headers["mcp-name"] } })
    expect(asked).toEqual({ token: 1, renew: 0 })
  })

  test("numbers its requests from 1, each client on its own", async () => {
    const seams = seamsOn([
      post(json(answer(complete(EVENTS), 1))),
      post(json(answer(complete(EVENTS), 2))),
      post(json(answer(complete(EVENTS), 1)))
    ])
    const one = clientOn(seams).client
    const other = clientOn(seams).client

    await one.call("list_events", WINDOW_ARGUMENTS, NEVER)
    await one.call("list_events", WINDOW_ARGUMENTS, NEVER)
    await other.call("list_events", WINDOW_ARGUMENTS, NEVER)

    expect(seams.http.requests.map(({ body }) => idOf(body))).toEqual([1, 2, 1])
  })

  test("gives the same result from a JSON answer and from an event stream, wherever the answer stands in it", async () => {
    const ours = JSON.stringify(answer(complete(EVENTS)))
    const another = JSON.stringify(answer(complete({ events: [] }), 9))
    // Cut between two members, where a line break is only space to JSON.
    const cut = ours.indexOf(`"result"`)
    const replies = [
      json(answer(complete(EVENTS))),
      stream(`event: message\ndata: ${ours}\n\n`),
      stream(`event: message\ndata: ${another}\n\nevent: message\ndata: ${ours}\n\n`),
      stream(`event: message\ndata: ${ours.slice(0, cut)}\ndata: ${ours.slice(cut)}\n\n`),
      // A comment, the event's own id, which is no JSON-RPC id, lines that end in CR LF, and a content type in other case.
      stream(`: made-up comment\r\nid: 1\r\nevent: message\r\ndata:${ours}\r\n\r\n`, "Text/Event-Stream; charset=utf-8"),
      // An event that primes a reconnection holds no data to read.
      stream(`id: made-up-event-id\ndata:\n\ndata: ${ours}\n\n`),
      // The first answer to the request is the one kept.
      stream(`data: ${ours}\n\ndata: ${JSON.stringify(answer(complete({ events: [] })))}\n\n`)
    ]

    expect(await callsOf(replies)).toEqual(replies.map(() => EVENTS))
  })

  test("takes the structured content before its text, the text as JSON where there is none, and a result with no kind named", async () => {
    const replies = [
      json(answer({ ...complete(EVENTS), content: [{ type: "text", text: JSON.stringify({ events: [] }) }] })),
      json(answer({ content: [{ type: "text", text: JSON.stringify(EVENTS) }], isError: false, resultType: "complete" })),
      json(answer({ structuredContent: EVENTS }))
    ]

    expect(await callsOf(replies)).toEqual([EVENTS, EVENTS, EVENTS])
  })

  test("reaches the calendar address of a stand-in for Google", async () => {
    const base = "http://localhost:4010"
    const seams = seamsOn([post(json(answer(complete(EVENTS))), `${base}/mcp/v1`)], base)
    const { client } = clientOn(seams, googleAddresses(base).calendar)

    expect(await client.call("list_events", WINDOW_ARGUMENTS, NEVER)).toEqual(EVENTS)
    expect(seams.http.requests.map(({ url }) => url)).toEqual([`${base}/mcp/v1`])
  })
})

describe("a call the server does not answer with a result", () => {
  test("is asked once more with a fresh token after a 401, and the retry's answer is the result", async () => {
    const seams = seamsOn([post(json(answer(TOKEN_REFUSED), 401)), post(json(answer(complete(EVENTS), 2)))])
    const { client, asked } = clientOn(seams)

    const result = await client.call("list_events", WINDOW_ARGUMENTS, NEVER)

    expect(result).toEqual(EVENTS)
    expect(asked).toEqual({ token: 1, renew: 1 })
    expect(seams.http.requests.map(({ headers }) => headers.authorization)).toEqual([`Bearer ${ACCESS_TOKEN}`, `Bearer ${RENEWED_TOKEN}`])
    expect(seams.http.requests.map(({ body }) => idOf(body))).toEqual([1, 2])
  })

  test("reads a second 401 as a refused credential, though its body is a tool's failure, and asks no third time", async () => {
    const seams = seamsOn([
      post(json(answer(TOKEN_REFUSED), 401)),
      post(json(answer(TOKEN_REFUSED, 2), 401)),
      post(json(answer(complete(EVENTS), 3)))
    ])
    const { client, asked } = clientOn(seams)

    const failure = await failureOf(client.call("list_events", WINDOW_ARGUMENTS, NEVER))

    expect(wordOf(failure)).toBe("auth_failed")
    expect(seams.http.requests).toHaveLength(2)
    expect(asked).toEqual({ token: 1, renew: 1 })
  })

  test("reads a tool's failure as an administrator's block where Google names one, and as the tool's error otherwise", async () => {
    const failed = { content: [{ type: "text", text: PLANTED }], isError: true, resultType: "complete" }
    const told = (details: unknown): Record<string, unknown> => ({ ...failed, _meta: { "google.com/error": { details } } })
    const replies = [
      json(answer(told([{ "@type": "type.googleapis.com/google.rpc.ErrorInfo", reason: "AdminPolicyBlock", domain: "googleapis.com" }]))),
      json(answer(told([{ reason: "UserDeniedAction" }, { reason: "AdminPolicyBlock" }]))),
      json(answer(failed)),
      json(answer(told([{ reason: "UserDeniedAction" }]))),
      json(answer(told([{ reason: 7 }]))),
      json(answer(told("AdminPolicyBlock"))),
      json(answer({ ...failed, _meta: { "google.com/error": PLANTED } })),
      // A failure stays one beside a result.
      json(answer({ ...complete(EVENTS), isError: true }))
    ]

    expect(await callsOf(replies)).toEqual([
      "admin_blocked",
      "admin_blocked",
      "tool_error",
      "tool_error",
      "tool_error",
      "tool_error",
      "tool_error",
      "tool_error"
    ])
  })

  test("reads a call held for the user's approval, either way Google says so, and any other error as the server's", async () => {
    const waiting = {
      resultType: "input_required",
      inputRequests: { approval_choice: { message: PLANTED, requestedSchema: { type: "object" } } },
      requestState: "made-up-request-state"
    }
    const replies = [json(answer(waiting)), json(rpcError(-32021)), json(rpcError(-32600)), json(rpcError(-32601))]

    expect(await callsOf(replies)).toEqual(["approval_needed", "approval_needed", "rpc_error", "rpc_error"])
  })

  test("reads an answer of another protocol or to another request, and a body of no JSON, as drift", async () => {
    const ours = answer(complete(EVENTS))
    const replies = [
      json({ ...ours, jsonrpc: "1.0" }),
      json({ id: 1, result: complete(EVENTS) }),
      json(answer(complete(EVENTS), 2)),
      json({ ...ours, id: "1" }),
      json({ jsonrpc: "2.0", id: 1 }),
      stream(`data: ${JSON.stringify(answer(complete(EVENTS), 2))}\n\n`),
      // No empty line closes the event, so it never ended.
      stream(`data: ${JSON.stringify(ours)}\n`),
      stream(`data: ${PLANTED}\n\n`),
      { status: 200, headers: { "content-type": "application/json" }, body: `<html>${PLANTED}</html>` },
      { status: 200 },
      json([ours])
    ]

    expect(await callsOf(replies)).toEqual([
      "schema_drift at jsonrpc",
      "schema_drift at jsonrpc",
      "schema_drift at id",
      "schema_drift at id",
      "schema_drift at result",
      "schema_drift at id",
      "schema_drift at id",
      "schema_drift at id",
      "schema_drift at (root)",
      "schema_drift at (root)",
      "schema_drift at (root)"
    ])
  })

  test("reads a result with neither structured content nor JSON text in its place, or of a kind unknown, as drift", async () => {
    const replies = [
      json(answer({ content: [{ type: "text", text: PLANTED }], isError: false, resultType: "complete" })),
      json(answer({ content: [{ type: "text", text: "[1, 2]" }] })),
      json(answer({ content: [{ type: "image", data: "bWFkZS11cA==", mimeType: "image/png" }] })),
      json(answer({ content: [] })),
      json(answer({ resultType: "complete" })),
      json(answer({ structuredContent: [EVENTS] })),
      json(answer({ ...complete(EVENTS), resultType: "made-up-kind" })),
      json(answer({ ...complete(EVENTS), isError: "false" })),
      json(answer(PLANTED))
    ]

    expect(await callsOf(replies)).toEqual([
      "schema_drift at result.content.0.text",
      "schema_drift at result.content.0.text",
      "schema_drift at result.content.0.text",
      "schema_drift at result.content.0.text",
      "schema_drift at result.content.0.text",
      "schema_drift at result.structuredContent",
      "schema_drift at result.resultType",
      "schema_drift at result.isError",
      "schema_drift at result"
    ])
  })
})

describe("a refusal by its status", () => {
  test("is a limit with no time for a 403 whose body names a rate or a quota that ran out", async () => {
    const replies = ["rateLimitExceeded", "userRateLimitExceeded", "quotaExceeded"].map((reason) =>
      json({ error: { code: 403, errors: [{ domain: "usageLimits", reason }] } }, 403)
    )
    replies.push(json({ error: { code: 403, message: PLANTED, errors: [{ reason: "forbidden" }, { reason: "quotaExceeded" }] } }, 403))

    const failures: unknown[] = []
    for (const reply of replies) {
      const { client } = clientOn(seamsOn([post(reply)]))
      failures.push(await failureOf(client.call("list_events", WINDOW_ARGUMENTS, NEVER)))
    }

    expect(failures.map((failure) => failure instanceof RateLimitedError)).toEqual([true, true, true, true])
    expect(failures).toMatchObject(replies.map(() => ({ retryAt: null, resource: null })))
  })

  test("is no access for any other 403: another reason, or a body that is no JSON or not of that form", async () => {
    const replies = [
      json({ error: { code: 403, message: PLANTED, errors: [{ domain: "global", reason: "forbidden" }] } }, 403),
      json({ error: { code: 403, errors: [{ domain: "usageLimits", reason: 7 }, { domain: "usageLimits" }] } }, 403),
      { status: 403, body: `<html>${PLANTED}</html>` },
      { status: 403 },
      json(answer(TOKEN_REFUSED), 403)
    ]

    expect(await callsOf(replies)).toEqual(["forbidden", "forbidden", "forbidden", "forbidden", "forbidden"])
  })

  test("is limited until the reply's arrival plus a 403's retry-after, as the HTTP seam reads it, whatever the body says", async () => {
    const limited = json({ error: { code: 403, errors: [{ domain: "usageLimits", reason: "rateLimitExceeded" }] } }, 403, {
      "retry-after": "60"
    })
    const seams = seamsOn([post({ ...limited, afterMs: 1_250 })])
    const { client } = clientOn(seams)

    const calling = failureOf(client.call("list_events", WINDOW_ARGUMENTS, NEVER))
    await turns(seams.clock)
    seams.clock.advance(1_250)
    const failure = await calling

    expect(failure).toBeInstanceOf(RateLimitedError)
    expect(failure).toMatchObject({ retryAt: NOW + 1_250 + 60_000, resource: null })
  })

  test("is read as every request reads it otherwise: a limit, Google not answering, drift", async () => {
    const replies: Array<RecordedResponse | "unreachable"> = [
      json({ error: { code: 429, message: PLANTED, status: "RESOURCE_EXHAUSTED" } }, 429),
      { status: 503 },
      "unreachable",
      { status: 302, headers: { location: "https://accounts.google.com/" } },
      // What the servers answer a call whose headers do not repeat its method and tool.
      json({ jsonrpc: "2.0", id: 1, error: { code: -32020, message: "Header mismatch" } }, 400),
      { status: 404 }
    ]

    expect(await callsOf(replies)).toEqual([
      "rate_limited",
      "unavailable",
      "unavailable",
      "schema_drift at status",
      "schema_drift at status",
      "schema_drift at status"
    ])
  })

  test("is Google not answering once no reply has come in the transport's time", async () => {
    const seams = seamsOn([post({ ...json(answer(complete(EVENTS))), afterMs: 3_600_000 })])
    const { client } = clientOn(seams)

    const calling = failureOf(client.call("list_events", WINDOW_ARGUMENTS, NEVER))
    await turns(seams.clock)
    seams.clock.advance(REQUEST_LIMIT_MS)

    expect(wordOf(await calling)).toBe("unavailable")
    expect(seams.http.requests).toHaveLength(1)
  })
})

test("a call repeats nothing of the token or of what Google says, in a log record or in what it throws", async () => {
  const failing = [
    json(answer({ ...TOKEN_REFUSED, _meta: { "google.com/error": { details: [{ reason: PLANTED }] } } })),
    json(rpcError(-32021)),
    json(rpcError(-32600)),
    json(answer({ content: [{ type: "text", text: PLANTED }] })),
    json(answer({ ...complete(EVENTS), resultType: PLANTED })),
    stream(`data: ${PLANTED}\n\n`),
    { status: 200, body: `<html>${PLANTED}</html>` },
    json({ error: { code: 403, message: PLANTED, errors: [{ reason: PLANTED, message: PLANTED }] } }, 403),
    { status: 429, headers: { "retry-after": "30" }, body: PLANTED },
    { status: 503, body: PLANTED }
  ]
  const seams = seamsOn([
    ...failing.map((response) => post(response)),
    post(json(answer(TOKEN_REFUSED), 401)),
    post(json(answer(TOKEN_REFUSED, 2), 401))
  ])

  const failures: unknown[] = []
  // A client of its own for each call, so that each asks under the id 1 its answer names; the last meets both 401s.
  for (let call = 0; call <= failing.length; call++) {
    failures.push(await failureOf(clientOn(seams).client.call("list_events", WINDOW_ARGUMENTS, NEVER)))
  }
  // A refusal of the seam's own is logged, and its words are the host's alone.
  failures.push(await failureOf(clientOn(seams, "https://calendarmcp.example.com/mcp/v1").client.call("list_events", {}, NEVER)))

  expect(failures.map(wordOf)).toEqual([
    "tool_error",
    "approval_needed",
    "rpc_error",
    "schema_drift at result.content.0.text",
    "schema_drift at result.resultType",
    "schema_drift at id",
    "schema_drift at (root)",
    "forbidden",
    "rate_limited",
    "unavailable",
    "auth_failed",
    "HostNotAllowedError"
  ])
  const written = inspect(failures)
  for (const secret of [PLANTED, "cobalt", "orchard", ACCESS_TOKEN, RENEWED_TOKEN]) expect(written).not.toContain(secret)
  expect(seams.logger.records).toEqual([{ level: "warn", scope: "http", event: "refused", fields: { host: "calendarmcp.example.com" } }])
  seams.logger.assertNoContent([PLANTED, "cobalt", "orchard", ACCESS_TOKEN, RENEWED_TOKEN])
})
