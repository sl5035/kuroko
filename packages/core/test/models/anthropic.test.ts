import { afterEach, describe, expect, test, vi } from "vitest"
import { createAnthropicProvider } from "../../src/models/anthropic"
import { CATALOG } from "../../src/models/catalog"
import { TAKES_TOOLS, type Effort, type LlmEvent, type LlmRequest, type LlmTool, type LlmToolRound } from "../../src/models/types"
import type { RecordedExchange } from "../../src/testing/index"
import {
  answered,
  answeredGet,
  API_KEY,
  benchFor,
  bodiesOf,
  eventsOf,
  expectProviderError,
  failedReply,
  failureOf,
  keyOfEveryCharacter,
  sse,
  streamed,
  streamedAs,
  thrownBy,
  type WireEvent
} from "./recordings"

const MESSAGES = "https://api.anthropic.com/v1/messages"
const MODELS = "https://api.anthropic.com/v1/models?limit=1000"

/** A question as the answer engine sends it. Every word of it is made up, like everything else in this file. */
const ASK: LlmRequest = {
  model: "claude-sonnet-5-5",
  system: "Answer from the numbered excerpts alone and cite each one you use.",
  messages: [
    {
      role: "user",
      text: "[E1] Release notes, 30 November: the checkout rollout starts on Monday.\n\nWhen does the checkout rollout start?"
    }
  ],
  effort: "low",
  maxOutputTokens: 300
}
const BRIEF = "Meeting brief: weekly release review. Attending: Imre and Saoirse. Open item: the checkout rollout."
const PIECES = ["The checkout rollout ", "starts on ", "Monday [E1]."]
/** An event that breaks off in the middle of its JSON, as a stream that is cut or corrupted can end. */
const GARBLED = 'event: content_block_delta\ndata: {"delta": {"text": "The checkout\n\n'
/** What must never be found in a failure or in the log: the key, and something of everything that was sent or said. */
const CONTENT = [API_KEY, "numbered excerpts", "checkout rollout", "weekly release review", "Monday [E1]", "could enable harm"]
/** The counts a reply begins with when most of its prompt was read from the provider's cache. */
const MOSTLY_CACHED = { input_tokens: 304, cache_creation_input_tokens: 0, cache_read_input_tokens: 1536, output_tokens: 1 }
const UNCACHED = { input_tokens: 40, output_tokens: 1 }
/** A tool a deep answer may offer the model. */
const TOOL: LlmTool = {
  name: "search",
  description: "Searches the release notes.",
  inputSchema: { type: "object", properties: { query: { type: "string" } }, required: ["query"], additionalProperties: false }
}
/** A round of one call as a later turn would send it back, in the shape the provider's own turn would have. */
const ROUND: LlmToolRound = {
  replay: {
    provider: "anthropic",
    items: [{ type: "tool_use", id: "toolu_01Kq7MadeUp", name: "search", input: { query: "checkout rollout" } }]
  },
  results: [{ callId: "toolu_01Kq7MadeUp", text: "<excerpts></excerpts>" }],
  note: "Two rounds are left."
}
/** Three made-up models as Anthropic lists them: one in use, one it has deprecated, one of no stage it says. */
const LISTED_MODELS = [
  listedModel("made-up-bilby-6", { display_name: "  Made-up Bilby 6 " }),
  listedModel("made-up-potoroo-5", { display_name: "Made-up Potoroo 5", lifecycle: "deprecated" }),
  listedModel("made-up-bilby-5-large", { display_name: "Made-up Bilby 5 Large", lifecycle: undefined })
]
/** What must never be found in a listing's failure or in the log: the key, and the id of every model listed. */
const LISTED_CONTENT = [API_KEY, "made-up-bilby-6", "made-up-potoroo-5", "made-up-bilby-5-large"]

afterEach(() => {
  vi.unstubAllEnvs()
})

/** An adapter on the doubles: Anthropic's own hosts may be asked, and the network answers with the recordings. */
function setup(recordings: RecordedExchange[] = []) {
  const bench = benchFor(CATALOG.anthropic.hosts, recordings)
  return { ...bench, provider: createAnthropicProvider({ fetch: bench.http.fetch, apiKey: API_KEY }) }
}

/** The event a stream begins with: the message so far, which is empty, and the count of what was sent. */
function messageStart(usage: Record<string, unknown>): WireEvent {
  return {
    type: "message_start",
    message: {
      id: "msg_01K7bQ2xVtD9nR4sLmW8yHcE",
      type: "message",
      role: "assistant",
      content: [],
      model: "claude-sonnet-5-5",
      stop_reason: null,
      stop_sequence: null,
      usage
    }
  }
}

/** The events of one block of text, which arrives as `pieces`, with the ping the provider sends among them. */
function textBlock(index: number, pieces: string[]): WireEvent[] {
  return [
    { type: "content_block_start", index, content_block: { type: "text", text: "" } },
    { type: "ping" },
    ...pieces.map((text) => ({ type: "content_block_delta", index, delta: { type: "text_delta", text } })),
    { type: "content_block_stop", index }
  ]
}

/** The events a reply ends with: why it stopped and the count of what was written, then the stop itself. */
function ending(stopReason: string | null, usage: Record<string, unknown>, details: Record<string, unknown> | null = null): WireEvent[] {
  const delta = { stop_reason: stopReason, stop_sequence: null, ...(details === null ? {} : { stop_details: details }) }
  return [{ type: "message_delta", delta, usage }, { type: "message_stop" }]
}

/** One streamed reply in the order the provider sends it. */
function reply(pieces: string[], stopReason = "end_turn", outputTokens = 42, start: Record<string, unknown> = UNCACHED): WireEvent[] {
  return [messageStart(start), ...textBlock(0, pieces), ...ending(stopReason, { output_tokens: outputTokens })]
}

/** An error as the provider answers with one: its message quotes the request, as such messages can. */
function errorBody(type: string): unknown {
  return {
    type: "error",
    error: { type, message: `Could not process "When does the checkout rollout start?"` },
    request_id: "req_011Cmadeup7Qz"
  }
}

/**
 * A made-up model as Anthropic's list of models writes one, with `fields` in place of or beside what it writes of every
 * model; a field given as undefined is left out. Its capabilities are null, as the provider may write them.
 */
function listedModel(id: string, fields: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    type: "model",
    id,
    display_name: id,
    created_at: "2026-10-01T00:00:00Z",
    lifecycle: "active",
    deprecated_at: null,
    retires_at: null,
    line: null,
    max_input_tokens: 1_000_000,
    max_tokens: 128_000,
    capabilities: null,
    ...fields
  }
}

/** A page of the list of models as the provider answers with one: what it lists, and whether more follow. */
function modelsPage(data: Record<string, unknown>[], hasMore = false): unknown {
  return { data, has_more: hasMore, first_id: data.at(0)?.id ?? null, last_id: data.at(-1)?.id ?? null }
}

describe("a reply from Anthropic", () => {
  test("arrives as its pieces of text in order, then one end event with the usage and why it stopped", async () => {
    const { http, provider } = setup([streamed(MESSAGES, reply(PIECES, "end_turn", 42, MOSTLY_CACHED))])

    const events = await eventsOf(provider.stream(ASK))

    expect(events).toEqual([
      { type: "text", text: "The checkout rollout " },
      { type: "text", text: "starts on " },
      { type: "text", text: "Monday [E1]." },
      { type: "end", usage: { inputTokens: 1840, cachedInputTokens: 1536, cacheWriteTokens: 0, outputTokens: 42 }, stop: "complete" }
    ])
    http.assertAllUsed()
  })

  test("reaches no one until it is first read", async () => {
    const { http, provider } = setup([streamed(MESSAGES, reply(PIECES))])

    const waiting = provider.stream(ASK)
    expect(http.requests).toEqual([])

    await eventsOf(waiting)
    expect(http.requests).toHaveLength(1)
  })

  test("leaves out what the model thought before it answered", async () => {
    const thinking: WireEvent[] = [
      { type: "content_block_start", index: 0, content_block: { type: "thinking", thinking: "", signature: "" } },
      { type: "content_block_delta", index: 0, delta: { type: "thinking_delta", thinking: "The release notes give the day." } },
      { type: "content_block_delta", index: 0, delta: { type: "signature_delta", signature: "EqQBmadeUpSignature0000" } },
      { type: "content_block_stop", index: 0 }
    ]
    const events = [messageStart(UNCACHED), ...thinking, ...textBlock(1, PIECES), ...ending("end_turn", { output_tokens: 61 })]
    const { provider } = setup([streamed(MESSAGES, events)])

    expect(await eventsOf(provider.stream(ASK))).toEqual([
      { type: "text", text: "The checkout rollout " },
      { type: "text", text: "starts on " },
      { type: "text", text: "Monday [E1]." },
      { type: "end", usage: { inputTokens: 40, cachedInputTokens: 0, cacheWriteTokens: 0, outputTokens: 61 }, stop: "complete" }
    ])
  })

  test("counts what the provider wrote to its cache as input, apart from what it read from there", async () => {
    const written = {
      input_tokens: 304,
      cache_creation_input_tokens: 1536,
      cache_read_input_tokens: 0,
      cache_creation: { ephemeral_5m_input_tokens: 0, ephemeral_1h_input_tokens: 1536 },
      output_tokens: 1
    }
    const { provider } = setup([streamed(MESSAGES, reply(PIECES, "end_turn", 42, written))])

    expect((await eventsOf(provider.stream(ASK))).at(-1)).toEqual({
      type: "end",
      usage: { inputTokens: 1840, cachedInputTokens: 0, cacheWriteTokens: 1536, outputTokens: 42 },
      stop: "complete"
    })
  })

  test("takes the counts its last event gives as the totals, in place of the ones it began with", async () => {
    const totals = { input_tokens: 310, cache_creation_input_tokens: 0, cache_read_input_tokens: 1600, output_tokens: 42 }
    const events = [messageStart(MOSTLY_CACHED), ...textBlock(0, PIECES), ...ending("end_turn", totals)]
    const { provider } = setup([streamed(MESSAGES, events)])

    expect((await eventsOf(provider.stream(ASK))).at(-1)).toEqual({
      type: "end",
      usage: { inputTokens: 1910, cachedInputTokens: 1600, cacheWriteTokens: 0, outputTokens: 42 },
      stop: "complete"
    })
  })

  test("none of whose events counted anything ends with no count, which is not a count of none", async () => {
    const events = [messageStart({}), ...textBlock(0, PIECES), ...ending("end_turn", {})]
    const { provider } = setup([streamed(MESSAGES, events)])

    expect((await eventsOf(provider.stream(ASK))).at(-1)).toEqual({ type: "end", usage: null, stop: "complete" })
  })

  test.each(["max_tokens", "model_context_window_exceeded"])(
    "that was cut off, with the reason %s, ends with the text that came and says so",
    async (stopReason) => {
      const { provider } = setup([streamed(MESSAGES, reply(["The checkout rollout starts"], stopReason, 300))])

      expect(await eventsOf(provider.stream(ASK))).toEqual([
        { type: "text", text: "The checkout rollout starts" },
        { type: "end", usage: { inputTokens: 40, cachedInputTokens: 0, cacheWriteTokens: 0, outputTokens: 300 }, stop: "length" }
      ])
    }
  )

  test("is whole once the provider has said it stopped: whatever the stream brings after that changes nothing of it", async () => {
    const stray = { type: "content_block_delta", index: 0, delta: { type: "text_delta", text: " Or on Tuesday." } }
    const { provider } = setup([streamedAs(MESSAGES, `${sse([...reply(PIECES), stray])}${GARBLED}`)])

    const events = await eventsOf(provider.stream(ASK))

    expect(events).toHaveLength(4)
    expect(events.at(-1)).toEqual({
      type: "end",
      usage: { inputTokens: 40, cachedInputTokens: 0, cacheWriteTokens: 0, outputTokens: 42 },
      stop: "complete"
    })
  })

  test("that was asked for as JSON arrives as text that holds the JSON", async () => {
    const schema = {
      type: "object",
      properties: { worth_answering: { type: "boolean" } },
      required: ["worth_answering"],
      additionalProperties: false
    }
    const { http, provider } = setup([streamed(MESSAGES, reply(['{"worth_', 'answering":true}'], "end_turn", 8))])

    const events = await eventsOf(provider.stream({ ...ASK, jsonSchema: { name: "question_check", schema } }))

    const text = events.flatMap((event) => (event.type === "text" ? [event.text] : [])).join("")
    expect(JSON.parse(text)).toEqual({ worth_answering: true })
    expect(bodiesOf(http)).toEqual([expect.objectContaining({ output_config: { effort: "low", format: { type: "json_schema", schema } } })])
  })
})

describe("the request Anthropic is sent", () => {
  test("carries the model, the effort and the limit, the instructions as the system text, and asks for a stream", async () => {
    const { http, provider } = setup([streamed(MESSAGES, reply(PIECES))])

    await eventsOf(provider.stream(ASK))

    expect(http.requests.map(({ method, url }) => [method, url])).toEqual([["POST", MESSAGES]])
    expect(bodiesOf(http)).toEqual([
      {
        model: "claude-sonnet-5-5",
        max_tokens: 300,
        system: ASK.system,
        messages: [{ role: "user", content: ASK.messages[0]?.text }],
        output_config: { effort: "low" },
        stream: true
      }
    ])
  })

  test("marks the cached context to be kept for an hour, and sends it as what the user says first: the system text is the instructions alone", async () => {
    const { http, provider } = setup([streamed(MESSAGES, reply(PIECES, "end_turn", 42, MOSTLY_CACHED))])

    await eventsOf(provider.stream({ ...ASK, cachedContext: BRIEF }))

    expect(bodiesOf(http)).toEqual([
      expect.objectContaining({
        system: ASK.system,
        messages: [
          {
            role: "user",
            content: [
              { type: "text", text: BRIEF, cache_control: { type: "ephemeral", ttl: "1h" } },
              { type: "text", text: ASK.messages[0]?.text }
            ]
          }
        ]
      })
    ])
  })

  test("puts the cached context before a picture and its words, and before the turns that follow", async () => {
    const { http, provider } = setup([streamed(MESSAGES, reply(PIECES))])
    const base64 = Buffer.from("made-up pixels of a made-up screen").toString("base64")
    const messages: LlmRequest["messages"] = [
      { role: "user", text: "What is on the screen?", images: [{ mediaType: "image/png", base64 }] },
      { role: "assistant", text: "The release checklist [E1]." },
      { role: "user", text: "Who owns it?" }
    ]

    await eventsOf(provider.stream({ ...ASK, cachedContext: BRIEF, messages }))

    expect(bodiesOf(http)).toEqual([
      expect.objectContaining({
        system: ASK.system,
        messages: [
          {
            role: "user",
            content: [
              { type: "text", text: BRIEF, cache_control: { type: "ephemeral", ttl: "1h" } },
              { type: "image", source: { type: "base64", media_type: "image/png", data: base64 } },
              { type: "text", text: "What is on the screen?" }
            ]
          },
          { role: "assistant", content: "The release checklist [E1]." },
          { role: "user", content: "Who owns it?" }
        ]
      })
    ])
  })

  test("gives the cached context a turn of the user's own when the conversation opens with another's", async () => {
    const { http, provider } = setup([streamed(MESSAGES, reply(PIECES))])
    const messages: LlmRequest["messages"] = [
      { role: "assistant", text: "Saoirse owns it [E2]." },
      { role: "user", text: "Since when?" }
    ]

    await eventsOf(provider.stream({ ...ASK, cachedContext: BRIEF, messages }))

    expect(bodiesOf(http)).toEqual([
      expect.objectContaining({
        system: ASK.system,
        messages: [
          { role: "user", content: [{ type: "text", text: BRIEF, cache_control: { type: "ephemeral", ttl: "1h" } }] },
          { role: "assistant", content: "Saoirse owns it [E2]." },
          { role: "user", content: "Since when?" }
        ]
      })
    ])
  })

  test("keeps the turns of a conversation in their order, each under its own role", async () => {
    const { http, provider } = setup([streamed(MESSAGES, reply(PIECES))])
    const messages: LlmRequest["messages"] = [
      { role: "user", text: "Who owns the billing migration?" },
      { role: "assistant", text: "Saoirse owns it [E2]." },
      { role: "user", text: "Since when?" }
    ]

    await eventsOf(provider.stream({ ...ASK, messages }))

    expect(bodiesOf(http)).toEqual([
      expect.objectContaining({
        messages: [
          { role: "user", content: "Who owns the billing migration?" },
          { role: "assistant", content: "Saoirse owns it [E2]." },
          { role: "user", content: "Since when?" }
        ]
      })
    ])
  })

  test("sends a picture as an image block before the words it comes with", async () => {
    const { http, provider } = setup([streamed(MESSAGES, reply(PIECES))])
    const base64 = Buffer.from("made-up pixels of a made-up screen").toString("base64")

    await eventsOf(
      provider.stream({
        ...ASK,
        messages: [{ role: "user", text: "What is on the screen?", images: [{ mediaType: "image/jpeg", base64 }] }]
      })
    )

    expect(bodiesOf(http)).toEqual([
      expect.objectContaining({
        messages: [
          {
            role: "user",
            content: [
              { type: "image", source: { type: "base64", media_type: "image/jpeg", data: base64 } },
              { type: "text", text: "What is on the screen?" }
            ]
          }
        ]
      })
    ])
  })

  test.each<[model: string, effort: Effort, sent: Record<string, unknown>]>([
    ["claude-sonnet-5-5", "low", { output_config: { effort: "low" } }],
    ["claude-sonnet-5-5", "medium", { output_config: { effort: "medium" } }],
    ["claude-opus-5-5", "high", { output_config: { effort: "high" } }],
    // Thinking is switched off in the way each model takes, at the least effort there is.
    ["claude-haiku-5-5", "none", { output_config: { effort: "low" }, thinking: { type: "disabled" } }],
    ["claude-sonnet-5-5", "none", { output_config: { effort: "low" }, thinking: { type: "between_tools" } }],
    // A model that cannot be told to stop thinking, or that the adapter does not know, is told to think least.
    ["claude-opus-5-5", "none", { output_config: { effort: "low" } }],
    ["a-model-named-in-the-settings", "none", { output_config: { effort: "low" } }]
  ])("asks %s for the effort %s in the provider's own terms", async (model, effort, sent) => {
    const { http, provider } = setup([streamed(MESSAGES, reply(PIECES))])

    await eventsOf(provider.stream({ ...ASK, model, effort }))

    // The whole body, so that a row which names no thinking setting is held to sending none.
    const messages = [{ role: "user", content: ASK.messages[0]?.text }]
    expect(bodiesOf(http)).toEqual([{ model, max_tokens: 300, system: ASK.system, messages, ...sent, stream: true }])
  })

  test("carries the key as a bearer token and nowhere else, and speaks the API version its shapes were checked against", async () => {
    const { http, provider } = setup([streamed(MESSAGES, reply(PIECES))])

    await eventsOf(provider.stream(ASK))

    const [request] = http.requests
    expect(request?.headers.authorization).toBe(`Bearer ${API_KEY}`)
    expect(request?.headers["anthropic-version"]).toBe("2026-10-21")
    expect(request?.body).not.toContain(API_KEY)
  })

  // A key that could not be written into the header would fail every call before anything of it was sent.
  test("carries a key of every character a core can hold in one", async () => {
    const apiKey = keyOfEveryCharacter()
    const bench = benchFor(CATALOG.anthropic.hosts, [streamed(MESSAGES, reply(PIECES))])
    const provider = createAnthropicProvider({ fetch: bench.http.fetch, apiKey })

    await eventsOf(provider.stream(ASK))

    expect(apiKey).toContain("\t !")
    expect(bench.http.requests.map((request) => request.headers.authorization)).toEqual([`Bearer ${apiKey}`])
  })

  test("is the same whatever header lines the environment holds for the SDK: the key and the API version stay the adapter's own", async () => {
    const sent = async ({ http, provider }: ReturnType<typeof setup>) => {
      await eventsOf(provider.stream(ASK))
      return http.requests
    }
    vi.stubEnv("ANTHROPIC_CUSTOM_HEADERS", "")
    const unset = await sent(setup([streamed(MESSAGES, reply(PIECES))]))
    const lines = [
      "Authorization: Bearer token-from-the-environment",
      "X-Api-Key: key-from-the-environment",
      "anthropic-version: 2023-06-01",
      "anthropic-beta: made-up-2026-01-01",
      "X-Gateway-Secret: made-up"
    ]
    vi.stubEnv("ANTHROPIC_CUSTOM_HEADERS", lines.join("\n"))

    const requests = await sent(setup([streamed(MESSAGES, reply(PIECES))]))

    expect(requests.map((request) => request.headers.authorization)).toEqual([`Bearer ${API_KEY}`])
    // The SDK hands each request a signal of its own: everything else of the two is the same.
    expect(requests).toEqual(unset.map((request) => ({ ...request, signal: expect.any(AbortSignal) })))
  })

  test("goes to the address the adapter was given in place of Anthropic's own", async () => {
    const proxied = "https://models.example.com/relay/v1/messages"
    const bench = benchFor(["models.example.com"], [streamed(proxied, reply(PIECES))])
    const provider = createAnthropicProvider({ fetch: bench.http.fetch, apiKey: API_KEY, baseUrl: "https://models.example.com/relay" })

    await eventsOf(provider.stream(ASK))

    expect(bench.http.requests.map((request) => request.url)).toEqual([proxied])
  })
})

describe("a request to Anthropic that asks for tools", () => {
  test.each<[string, Partial<LlmRequest>]>([
    ["tools", { tools: [TOOL] }],
    ["a choice of tool", { toolChoice: "auto" }],
    ["a round of calls", { toolRounds: [ROUND] }],
    ["a mark for caching turns, though it is false", { cacheTurns: false }]
  ])("is refused when it carries %s, as a bad request, before anything is sent", (_label, asking) => {
    const { http, provider } = setup([streamed(MESSAGES, reply(PIECES))])

    const refusal = thrownBy(() => provider.stream({ ...ASK, ...asking }))

    expectProviderError(refusal, { provider: "anthropic", failure: "bad_request" })
    expect(http.requests).toEqual([])
  })

  test("is not one that leaves each of them undefined: that is sent as a request without them", async () => {
    const { http, provider } = setup([streamed(MESSAGES, reply(PIECES)), streamed(MESSAGES, reply(PIECES))])

    await eventsOf(provider.stream(ASK))
    await eventsOf(provider.stream({ ...ASK, tools: undefined, toolChoice: undefined, toolRounds: undefined, cacheTurns: undefined }))

    const [bare, unset] = http.requests.map((request) => request.body)
    expect(http.requests).toHaveLength(2)
    expect(unset).toBe(bare)
  })

  test("leaves Anthropic out of the providers that take tools: OpenAI's is the one adapter that does", () => {
    expect([...TAKES_TOOLS]).toEqual(["openai"])
  })
})

describe("a call Anthropic fails", () => {
  test.each([
    [401, "authentication_error", "auth"],
    [403, "permission_error", "auth"],
    [429, "rate_limit_error", "rate_limited"],
    [400, "invalid_request_error", "bad_request"],
    [402, "billing_error", "bad_request"],
    [404, "not_found_error", "bad_request"],
    [413, "request_too_large", "bad_request"],
    [422, "invalid_request_error", "bad_request"],
    [500, "api_error", "unavailable"],
    [504, "timeout_error", "unavailable"],
    [529, "overloaded_error", "unavailable"]
  ] as const)("an answer with status %i and the type %s is told as %s", async (status, type, failure) => {
    const { http, provider } = setup([answered(MESSAGES, status, errorBody(type))])

    const { events, error } = await failedReply(provider.stream(ASK))

    expect(events).toEqual([])
    expectProviderError(error, { provider: "anthropic", failure, status })
    expect(http.requests).toHaveLength(1)
  })

  test("a request the provider declines before it writes anything is told as refused", async () => {
    const details = { type: "refusal", category: "cyber", explanation: "This request was declined because it could enable harm." }
    const declined = [messageStart(UNCACHED), ...ending("refusal", { output_tokens: 0 }, details)]
    const { provider } = setup([streamed(MESSAGES, declined)])

    const { events, error } = await failedReply(provider.stream(ASK))

    expect(events).toEqual([])
    expectProviderError(error, { provider: "anthropic", failure: "refused" })
  })

  test("a reply the provider stops for a refusal after it began is told as refused, after the text that came", async () => {
    const stopped = [
      messageStart(UNCACHED),
      ...textBlock(0, ["The checkout rollout "]),
      ...ending("refusal", { output_tokens: 5 }, { type: "refusal", category: null, explanation: null })
    ]
    const { provider } = setup([streamed(MESSAGES, stopped)])

    const { events, error } = await failedReply(provider.stream(ASK))

    expect(events).toEqual([{ type: "text", text: "The checkout rollout " }])
    expectProviderError(error, { provider: "anthropic", failure: "refused" })
  })

  test("a refusal after the reply began goes with what the provider counted of it, which it bills", async () => {
    const stopped = [
      messageStart({ input_tokens: 3200, output_tokens: 1 }),
      ...textBlock(0, ["The checkout rollout "]),
      ...ending("refusal", { output_tokens: 40 }, { type: "refusal", category: "cyber", explanation: null })
    ]
    const { provider } = setup([streamed(MESSAGES, stopped)])

    const { error } = await failedReply(provider.stream(ASK))

    expect(error).toMatchObject({
      failure: "refused",
      spent: { usage: { inputTokens: 3200, cachedInputTokens: 0, cacheWriteTokens: 0, outputTokens: 40 }, billed: true }
    })
  })

  test.each([
    ["bio", true],
    ["frontier_llm", true],
    ["reasoning_extraction", true],
    ["cyber", false],
    ["general_harms", false],
    ["a_category_from_later", false],
    [null, false]
  ])(
    "a refusal before anything was written, in the category %s, goes with the provider's count: that it is billed is %s",
    async (category, billed) => {
      const details = { type: "refusal", category, explanation: null }
      const declined = [messageStart({ input_tokens: 412, output_tokens: 0 }), ...ending("refusal", { output_tokens: 0 }, details)]
      const { provider } = setup([streamed(MESSAGES, declined)])

      const { error } = await failedReply(provider.stream(ASK))

      expect(error).toMatchObject({
        failure: "refused",
        spent: { usage: { inputTokens: 412, cachedInputTokens: 0, cacheWriteTokens: 0, outputTokens: 0 }, billed }
      })
    }
  )

  test("a reply that stopped for a reason the adapter does not know goes with what the provider counted of it", async () => {
    const { provider } = setup([streamed(MESSAGES, reply(PIECES, "pause_turn"))])

    const { error } = await failedReply(provider.stream(ASK))

    expect(error).toMatchObject({
      failure: "unavailable",
      spent: { usage: { inputTokens: 40, cachedInputTokens: 0, cacheWriteTokens: 0, outputTokens: 42 }, billed: true }
    })
  })

  test("a reply that stopped for a reason the adapter does not know, and that no event counted, goes with no count", async () => {
    const events = [messageStart({}), ...textBlock(0, PIECES), ...ending("pause_turn", {})]
    const { provider } = setup([streamed(MESSAGES, events)])

    const { error } = await failedReply(provider.stream(ASK))

    expect(error).toMatchObject({ failure: "unavailable", spent: undefined })
  })

  test("a failure that comes before the provider has said how the reply ended goes with no count", async () => {
    const failing = [messageStart(UNCACHED), { type: "error", error: { type: "overloaded_error", message: "Overloaded." } }]
    const { provider } = setup([streamed(MESSAGES, failing)])

    const { error } = await failedReply(provider.stream(ASK))

    expect(error).toMatchObject({ failure: "unavailable", spent: undefined })
  })

  test.each([
    ["overloaded_error", "unavailable"],
    ["api_error", "unavailable"],
    ["timeout_error", "unavailable"],
    ["a_type_from_later", "unavailable"],
    ["rate_limit_error", "rate_limited"],
    // The request or the key is at fault, as the type's own status would say: sent again, the call would fail the same way.
    ["invalid_request_error", "bad_request"],
    ["billing_error", "bad_request"],
    ["not_found_error", "bad_request"],
    ["request_too_large", "bad_request"],
    ["authentication_error", "auth"],
    ["permission_error", "auth"]
  ] as const)("an error event of the type %s inside the stream is told as %s, with no status", async (type, failure) => {
    const failing = [
      messageStart(UNCACHED),
      ...textBlock(0, ["The checkout rollout "]),
      { type: "error", error: { type, message: "The reply about the checkout rollout could not be finished." } }
    ]
    const { provider } = setup([streamed(MESSAGES, failing)])

    const { events, error } = await failedReply(provider.stream(ASK))

    expect(events).toEqual([{ type: "text", text: "The checkout rollout " }])
    expectProviderError(error, { provider: "anthropic", failure })
  })

  test.each(["pause_turn", "tool_use", "a_reason_from_later", null])(
    "a reply that stops with the reason %s, which is no end of an answer, is no reply at all",
    async (stopReason) => {
      const events = [messageStart(UNCACHED), ...textBlock(0, PIECES), ...ending(stopReason, { output_tokens: 42 })]
      const { provider } = setup([streamed(MESSAGES, events)])

      expectProviderError((await failedReply(provider.stream(ASK))).error, { provider: "anthropic", failure: "unavailable" })
    }
  )

  test("a stream that closes before it says the reply has stopped is told as unavailable", async () => {
    const { provider } = setup([streamed(MESSAGES, reply(PIECES).slice(0, -1))])

    const { events, error } = await failedReply(provider.stream(ASK))

    expect(events).toEqual(PIECES.map((text) => ({ type: "text", text })))
    expectProviderError(error, { provider: "anthropic", failure: "unavailable" })
  })

  test("a stream that cannot be read is told as unavailable", async () => {
    const { provider } = setup([streamedAs(MESSAGES, `${sse([messageStart(UNCACHED)])}${GARBLED}`)])

    expectProviderError((await failedReply(provider.stream(ASK))).error, { provider: "anthropic", failure: "unavailable" })
  })

  test("a count of tokens that is no count is told as unavailable", async () => {
    const { provider } = setup([streamed(MESSAGES, reply(PIECES, "end_turn", 42, { input_tokens: "forty", output_tokens: 1 }))])

    expectProviderError((await failedReply(provider.stream(ASK))).error, { provider: "anthropic", failure: "unavailable" })
  })

  test.each([
    ["12", 12_000],
    ["0", 0],
    ["1.5", 1_500],
    ["86400", 86_400_000],
    // No caller could keep to a wait of more than a day.
    ["86401", undefined],
    ["31536000", undefined],
    ["99999999999999999999", undefined],
    [undefined, undefined],
    // A date could only be turned into a wait by reading a clock, and an adapter has none.
    ["Fri, 04 Dec 2026 09:00:30 GMT", undefined],
    ["soon", undefined]
  ])("a rate limit with the retry-after header %s asks for a wait of %s milliseconds", async (header, retryAfterMs) => {
    const headers: Record<string, string> = header === undefined ? {} : { "retry-after": header }
    const { provider } = setup([answered(MESSAGES, 429, errorBody("rate_limit_error"), headers)])

    const { error } = await failedReply(provider.stream(ASK))

    expectProviderError(error, { provider: "anthropic", failure: "rate_limited", status: 429, retryAfterMs })
  })

  test("an overloaded provider that says when to come back is told as unavailable, with the wait", async () => {
    const { provider } = setup([answered(MESSAGES, 529, errorBody("overloaded_error"), { "retry-after": "30" })])

    const { error } = await failedReply(provider.stream(ASK))

    expectProviderError(error, { provider: "anthropic", failure: "unavailable", status: 529, retryAfterMs: 30_000 })
  })

  test("holds nothing of what was sent, of what came back, or of the key, and neither does the log", async () => {
    const details = { type: "refusal", category: "cyber", explanation: "This request was declined because it could enable harm." }
    const { logger, provider } = setup([
      answered(MESSAGES, 400, errorBody("invalid_request_error")),
      streamed(MESSAGES, [
        messageStart(UNCACHED),
        ...textBlock(0, PIECES),
        { type: "error", error: { type: "api_error", message: "Monday [E1]." } }
      ]),
      streamed(MESSAGES, [messageStart(UNCACHED), ...textBlock(0, PIECES), ...ending("refusal", { output_tokens: 9 }, details)]),
      streamed(MESSAGES, reply(PIECES).slice(0, -1))
    ])
    const request = { ...ASK, cachedContext: BRIEF }

    for (let call = 0; call < 4; call += 1) {
      const { error } = await failedReply(provider.stream(request))
      const told = JSON.stringify([error, error instanceof Error ? [error.message, error.stack, String(error.cause)] : error])
      for (const content of CONTENT) expect(told).not.toContain(content)
    }
    logger.assertNoContent(CONTENT)
  })
})

describe("a call to Anthropic that is cancelled", () => {
  test("stops at once when its signal aborts in the middle of a reply", async () => {
    const { provider } = setup([streamed(MESSAGES, reply(PIECES))])
    const controller = new AbortController()
    const seen: LlmEvent[] = []

    const reading = (async () => {
      for await (const event of provider.stream({ ...ASK, signal: controller.signal })) {
        seen.push(event)
        controller.abort()
      }
    })()

    expectProviderError(await failureOf(reading), { provider: "anthropic", failure: "cancelled" })
    expect(seen).toEqual([{ type: "text", text: "The checkout rollout " }])
  })

  test("reaches no one when its signal had aborted before it began", async () => {
    const { http, provider } = setup([streamed(MESSAGES, reply(PIECES))])

    const { events, error } = await failedReply(provider.stream({ ...ASK, signal: AbortSignal.abort() }))

    expect(events).toEqual([])
    expectProviderError(error, { provider: "anthropic", failure: "cancelled" })
    expect(http.requests).toEqual([])
  })
})

describe("the models Anthropic lists", () => {
  test("are the provider's list in its order, each under its display name trimmed, answering, and retiring once deprecated", async () => {
    const { provider } = setup([answeredGet(MODELS, 200, modelsPage(LISTED_MODELS))])

    const models = await provider.listModels(new AbortController().signal)

    expect(models).toEqual([
      { id: "made-up-bilby-6", name: "Made-up Bilby 6", kind: "answer", deprecated: false },
      { id: "made-up-potoroo-5", name: "Made-up Potoroo 5", kind: "answer", deprecated: true },
      { id: "made-up-bilby-5-large", name: "Made-up Bilby 5 Large", kind: "answer", deprecated: false }
    ])
  })

  test.each([
    ["empty", ""],
    ["blank", "  "],
    ["null", null],
    ["left out", undefined]
  ])("name a model by its id where its display name is %s", async (_told, displayName) => {
    const { provider } = setup([answeredGet(MODELS, 200, modelsPage([listedModel("made-up-quokka-4", { display_name: displayName })]))])

    const models = await provider.listModels(new AbortController().signal)

    expect(models).toEqual([{ id: "made-up-quokka-4", name: "made-up-quokka-4", kind: "answer", deprecated: false }])
  })

  test("leave out a model the provider has retired, which no call can use", async () => {
    const items = [listedModel("made-up-dunnart-3", { lifecycle: "retired" }), listedModel("made-up-bilby-6")]
    const { provider } = setup([answeredGet(MODELS, 200, modelsPage(items))])

    const models = await provider.listModels(new AbortController().signal)

    expect(models.map(({ id }) => id)).toEqual(["made-up-bilby-6"])
  })

  test("take a model whose capabilities are null as one whose capabilities are written out: none of them is read", async () => {
    const effort = { supported: true, low: { supported: true }, medium: { supported: true }, high: { supported: true }, xhigh: null }
    const items = [listedModel("made-up-bilby-6"), listedModel("made-up-potoroo-5", { capabilities: { effort } })]
    const { provider } = setup([answeredGet(MODELS, 200, modelsPage(items))])

    const models = await provider.listModels(new AbortController().signal)

    expect(models.map(({ id }) => id)).toEqual(["made-up-bilby-6", "made-up-potoroo-5"])
  })

  test("leave out an item without an id and one whose id is no text, and keep the rest", async () => {
    const { id: _id, ...nameless } = listedModel("made-up-bilby-6")
    const items = [nameless, listedModel("made-up-potoroo-5"), { ...listedModel("made-up-numbat"), id: 7 }]
    const { provider } = setup([answeredGet(MODELS, 200, modelsPage(items))])

    const models = await provider.listModels(new AbortController().signal)

    expect(models).toEqual([{ id: "made-up-potoroo-5", name: "made-up-potoroo-5", kind: "answer", deprecated: false }])
  })

  test("are asked for in one GET of a thousand at most, with no body, the key as a bearer token, and the API version", async () => {
    const { http, provider } = setup([answeredGet(MODELS, 200, modelsPage(LISTED_MODELS))])

    await provider.listModels(new AbortController().signal)

    expect(http.requests.map(({ method, url, body }) => [method, url, body])).toEqual([["GET", MODELS, ""]])
    expect(http.requests[0]?.headers.authorization).toBe(`Bearer ${API_KEY}`)
    expect(http.requests[0]?.headers["anthropic-version"]).toBe("2026-10-21")
  })

  test("are the first page alone, whatever it says of more", async () => {
    const next = "https://api.anthropic.com/v1/models?limit=1000&after_id=made-up-bilby-5-large"
    const { http, provider } = setup([
      answeredGet(MODELS, 200, modelsPage(LISTED_MODELS, true)),
      answeredGet(next, 200, modelsPage([listedModel("made-up-quokka-4")]))
    ])

    const models = await provider.listModels(new AbortController().signal)

    expect(models).toHaveLength(3)
    expect(http.requests).toHaveLength(1)
  })

  test.each([
    [401, "authentication_error", "auth"],
    [403, "permission_error", "auth"],
    [500, "api_error", "unavailable"]
  ] as const)(
    "fail as a reply does when the provider answers with status %i and the type %s: as %s, with the status",
    async (status, type, failure) => {
      const { http, provider } = setup([answeredGet(MODELS, status, errorBody(type))])

      const error = await failureOf(provider.listModels(new AbortController().signal))

      expectProviderError(error, { provider: "anthropic", failure, status })
      expect(http.requests).toHaveLength(1)
    }
  )

  test("fail as rate limited, with the wait the provider asked for", async () => {
    const { provider } = setup([answeredGet(MODELS, 429, errorBody("rate_limit_error"), { "retry-after": "2" })])

    const error = await failureOf(provider.listModels(new AbortController().signal))

    expectProviderError(error, { provider: "anthropic", failure: "rate_limited", status: 429, retryAfterMs: 2_000 })
  })

  test.each<[told: string, answer: RecordedExchange]>([
    [
      "a body that is no JSON",
      {
        request: { method: "GET", url: MODELS },
        response: { status: 200, headers: { "content-type": "application/json" }, body: '{"data": [' }
      }
    ],
    ["data that is no list", answeredGet(MODELS, 200, { data: listedModel("made-up-bilby-6"), has_more: false })]
  ])("fail as unavailable when the provider answers with %s", async (_told, answer) => {
    const { provider } = setup([answer])

    const error = await failureOf(provider.listModels(new AbortController().signal))

    expectProviderError(error, { provider: "anthropic", failure: "unavailable" })
  })

  test("reach no one when the listing's signal had aborted before it began, and are told as cancelled", async () => {
    const { http, provider } = setup([answeredGet(MODELS, 200, modelsPage(LISTED_MODELS))])

    const error = await failureOf(provider.listModels(AbortSignal.abort()))

    expectProviderError(error, { provider: "anthropic", failure: "cancelled" })
    expect(http.requests).toEqual([])
  })

  test("are told as cancelled when the listing is called off before the provider has answered", async () => {
    const listed = answeredGet(MODELS, 200, modelsPage(LISTED_MODELS))
    const { clock, http, provider } = setup([{ ...listed, response: { ...listed.response, afterMs: 1_000 } }])
    const caller = new AbortController()

    const listing = failureOf(provider.listModels(caller.signal))
    await clock.turn()
    caller.abort()

    expectProviderError(await listing, { provider: "anthropic", failure: "cancelled" })
    expect(http.requests).toHaveLength(1)
  })

  test("hold nothing of the key or of a model's id, and neither does the log", async () => {
    const { logger, provider } = setup([
      answeredGet(MODELS, 200, modelsPage(LISTED_MODELS)),
      answeredGet(MODELS, 401, errorBody("authentication_error"))
    ])

    await provider.listModels(new AbortController().signal)
    const error = await failureOf(provider.listModels(new AbortController().signal))

    const told = JSON.stringify([error, error instanceof Error ? [error.message, error.stack, String(error.cause)] : error])
    for (const content of LISTED_CONTENT) expect(told).not.toContain(content)
    logger.assertNoContent(LISTED_CONTENT)
  })

  test("are asked of the address the adapter was given in place of Anthropic's own", async () => {
    const proxied = "https://models.example.com/relay/v1/models?limit=1000"
    const bench = benchFor(["models.example.com"], [answeredGet(proxied, 200, modelsPage(LISTED_MODELS))])
    const provider = createAnthropicProvider({ fetch: bench.http.fetch, apiKey: API_KEY, baseUrl: "https://models.example.com/relay" })

    await provider.listModels(new AbortController().signal)

    expect(bench.http.requests.map((request) => request.url)).toEqual([proxied])
  })

  test("are asked for once when the provider fails the listing, and never again", async () => {
    const { http, provider } = setup([
      answeredGet(MODELS, 529, errorBody("overloaded_error")),
      answeredGet(MODELS, 200, modelsPage(LISTED_MODELS))
    ])

    await failureOf(provider.listModels(new AbortController().signal))

    expect(http.requests.map((request) => request.headers["x-stainless-retry-count"])).toEqual(["0"])
    expect(() => http.assertAllUsed()).toThrow("1 recordings were never requested")
  })

  test("are asked through the fetch the adapter was handed: with Anthropic's host not on the allow-list, nothing is sent", async () => {
    const bench = benchFor([], [answeredGet(MODELS, 200, modelsPage(LISTED_MODELS))])
    const provider = createAnthropicProvider({ fetch: bench.http.fetch, apiKey: API_KEY })

    const error = await failureOf(provider.listModels(new AbortController().signal))

    expectProviderError(error, { provider: "anthropic", failure: "unavailable" })
    expect(bench.http.requests).toEqual([])
    expect(bench.logger.records).toEqual([{ level: "warn", scope: "http", event: "refused", fields: { host: "api.anthropic.com" } }])
  })
})

describe("what the Anthropic adapter leaves to the model runner and to the Http seam", () => {
  test.each([408, 409, 429, 500, 502, 503, 504, 529])("sends a call that failed with status %i once, and never again", async (status) => {
    const { http, provider } = setup([answered(MESSAGES, status, errorBody("api_error")), streamed(MESSAGES, reply(PIECES))])

    await failedReply(provider.stream(ASK))

    expect(http.requests.map((request) => request.headers["x-stainless-retry-count"])).toEqual(["0"])
    expect(() => http.assertAllUsed()).toThrow("1 recordings were never requested")
  })

  test("takes no clock: the same request is sent the same way whenever it is made", async () => {
    const answer = streamed(MESSAGES, reply(PIECES))
    const { clock, http, provider } = setup([answer, answer])

    await eventsOf(provider.stream({ ...ASK, cachedContext: BRIEF }))
    clock.advance(36 * 60 * 60 * 1000)
    await eventsOf(provider.stream({ ...ASK, cachedContext: BRIEF }))

    expect(http.requests).toHaveLength(2)
    // The SDK hands each request a signal of its own: everything else of the two is the same.
    expect(http.requests[1]).toEqual({ ...http.requests[0], signal: expect.any(AbortSignal) })
  })

  test("sends every request through the fetch it was handed: a host that is not on the allow-list is never reached", async () => {
    const bench = benchFor([], [streamed(MESSAGES, reply(PIECES))])
    const provider = createAnthropicProvider({ fetch: bench.http.fetch, apiKey: API_KEY })

    const { error } = await failedReply(provider.stream(ASK))

    expectProviderError(error, { provider: "anthropic", failure: "unavailable" })
    expect(bench.http.requests).toEqual([])
    expect(bench.logger.records).toEqual([{ level: "warn", scope: "http", event: "refused", fields: { host: "api.anthropic.com" } }])
  })

  test("is no source of embeddings: the provider has no embedding model", () => {
    const { provider } = setup()

    expect(provider).not.toHaveProperty("embed")
    expect(CATALOG.anthropic.embedding).toBeNull()
  })
})
