import { afterEach, describe, expect, test, vi } from "vitest"
import { CATALOG } from "../../src/models/catalog"
import { createOpenAiProvider } from "../../src/models/openai"
import type { Effort, EmbedRequest, LlmEvent, LlmRequest } from "../../src/models/types"
import type { RecordedExchange } from "../../src/testing/index"
import {
  answered,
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
  type WireEvent
} from "./recordings"

const RESPONSES = "https://api.openai.com/v1/responses"
const EMBEDDINGS = "https://api.openai.com/v1/embeddings"
const MESSAGE_ID = "msg_5d0e93b1a47c"
/** Where the one part of a reply's message sits: every event about it says so. */
const AT = { item_id: MESSAGE_ID, output_index: 1, content_index: 0 }
const REASONING = { id: "rs_81f2c6d07e3a", type: "reasoning", summary: [] }

/** A question as the answer engine sends it. Every word of it is made up, like everything else in this file. */
const ASK: LlmRequest = {
  model: "gpt-6.2-sol",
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
const REFUSAL = "I can't help with drafting that message."
const TEXTS = ["the checkout rollout starts on Monday", "Saoirse owns the billing migration", "the staging database was rebuilt"]
const EMBED: EmbedRequest = { model: "text-embedding-3-small", dimensions: 4, texts: TEXTS, purpose: "document" }
/** An event that breaks off in the middle of its JSON, as a stream that is cut or corrupted can end. */
const GARBLED = 'event: response.output_text.delta\ndata: {"delta": "starts on\n\n'
/** What must never be found in a failure or in the log: the key, and something of everything that was sent or said. */
const CONTENT = [API_KEY, "numbered excerpts", "checkout rollout", "weekly release review", "Monday [E1]", "drafting that message"]

afterEach(() => {
  vi.unstubAllEnvs()
})

/** An adapter on the doubles: OpenAI's own hosts may be asked, and the network answers with the recordings. */
function setup(recordings: RecordedExchange[] = []) {
  const bench = benchFor(CATALOG.openai.hosts, recordings)
  return { ...bench, provider: createOpenAiProvider({ fetch: bench.http.fetch, apiKey: API_KEY }) }
}

/** The response object that the events of a stream carry, as the provider's reference shows it. */
function response(fields: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    id: "resp_0b6f2e41c9a7d3550e18",
    object: "response",
    access_programs: null,
    created_at: 1796374800,
    status: "in_progress",
    completed_at: null,
    error: null,
    incomplete_details: null,
    instructions: null,
    max_output_tokens: 300,
    model: "gpt-6.2-sol",
    output: [],
    parallel_tool_calls: true,
    previous_response_id: null,
    reasoning: { effort: "low", summary: null },
    store: false,
    temperature: 1,
    text: { format: { type: "text" } },
    tool_choice: "auto",
    tools: [],
    top_p: 1,
    truncation: "disabled",
    usage: null,
    user: null,
    metadata: {},
    ...fields
  }
}

function usage(inputTokens: number, cachedTokens: number, outputTokens: number): Record<string, unknown> {
  return {
    input_tokens: inputTokens,
    input_tokens_details: { cached_tokens: cachedTokens, cache_write_tokens: 0 },
    output_tokens: outputTokens,
    output_tokens_details: { reasoning_tokens: 0 },
    total_tokens: inputTokens + outputTokens
  }
}

/** How a reply ended: the type of its last event, and what that event's response says besides what the reply held. */
interface Ending {
  type: "response.completed" | "response.incomplete" | "response.failed"
  fields: Record<string, unknown>
}

function completed(counted: Record<string, unknown> | null): Ending {
  return { type: "response.completed", fields: { status: "completed", completed_at: 1796374802, usage: counted } }
}

function incomplete(reason: string, counted: Record<string, unknown> | null): Ending {
  return { type: "response.incomplete", fields: { status: "incomplete", incomplete_details: { reason }, usage: counted } }
}

function failed(code: string): Ending {
  const error = { code, message: "The model could not finish its reply about the checkout rollout." }
  return { type: "response.failed", fields: { status: "failed", error } }
}

/** The events before any text: the response begins, the model reasons, and a message is opened with `part`, still empty. */
function opening(part: Record<string, unknown> = { type: "output_text", text: "", annotations: [], logprobs: [] }): WireEvent[] {
  return [
    { type: "response.created", response: response() },
    { type: "response.in_progress", response: response() },
    { type: "response.output_item.added", output_index: 0, item: REASONING },
    { type: "response.output_item.done", output_index: 0, item: REASONING },
    {
      type: "response.output_item.added",
      output_index: 1,
      item: { id: MESSAGE_ID, status: "in_progress", type: "message", role: "assistant", content: [] }
    },
    { type: "response.content_part.added", ...AT, part }
  ]
}

/**
 * The events of a message with one part, numbered as the provider numbers them. With an `ending`, the last event is the
 * response as it then stands, which holds the message unless the response failed.
 */
function stream(deltas: WireEvent[], part: Record<string, unknown>, ending?: Ending): WireEvent[] {
  const status = ending?.type === "response.incomplete" ? "incomplete" : "completed"
  const message = { id: MESSAGE_ID, status, type: "message", role: "assistant", content: [part] }
  const output = ending?.type === "response.failed" ? [] : [REASONING, message]
  const events: WireEvent[] = [
    ...opening("refusal" in part ? { ...part, refusal: "" } : { ...part, text: "" }),
    ...deltas,
    { type: "response.content_part.done", ...AT, part },
    { type: "response.output_item.done", output_index: 1, item: message },
    ...(ending === undefined ? [] : [{ type: ending.type, response: response({ output, ...ending.fields }) }])
  ]
  return events.map((event, position) => ({ ...event, sequence_number: position }))
}

/** One streamed reply in the order the provider sends it: the text arrives as `pieces`, and `ending` says how the reply ended. */
function reply(pieces: string[], ending?: Ending): WireEvent[] {
  const text = pieces.join("")
  const deltas = [
    ...pieces.map((delta) => ({ type: "response.output_text.delta", ...AT, delta, logprobs: [] })),
    { type: "response.output_text.done", ...AT, text, logprobs: [] }
  ]
  return stream(deltas, { type: "output_text", text, annotations: [], logprobs: [] }, ending)
}

/** A reply in which the model writes a refusal where its text would be. */
function refusal(): WireEvent[] {
  const deltas = [
    { type: "response.refusal.delta", ...AT, delta: REFUSAL },
    { type: "response.refusal.done", ...AT, refusal: REFUSAL }
  ]
  return stream(deltas, { type: "refusal", refusal: REFUSAL }, completed(usage(64, 0, 11)))
}

/** An error as the provider answers with one: its message quotes the request, as such messages can. */
function errorBody(code: string, type = "invalid_request_error"): unknown {
  return { error: { message: `Could not process "When does the checkout rollout start?"`, type, param: null, code } }
}

/** The vector as the provider sends it when asked for base64: its numbers as 32-bit floats, least significant byte first. */
function base64Floats(values: number[]): string {
  return Buffer.from(new Float32Array(values).buffer).toString("base64")
}

/** An embeddings response for the vectors, listed in the given order of their indexes. */
function embeddings(vectors: number[][], order = vectors.map((_, index) => index)): unknown {
  return {
    object: "list",
    data: order.map((index) => ({ object: "embedding", index, embedding: base64Floats(vectors[index] ?? []) })),
    model: "text-embedding-3-small",
    usage: { prompt_tokens: 19, total_tokens: 19 }
  }
}

describe("a reply from OpenAI", () => {
  test("arrives as its pieces of text in order, then one end event with the usage and why it stopped", async () => {
    const { http, provider } = setup([streamed(RESPONSES, reply(PIECES, completed(usage(1840, 1536, 42))))])

    const events = await eventsOf(provider.stream(ASK))

    expect(events).toEqual([
      { type: "text", text: "The checkout rollout " },
      { type: "text", text: "starts on " },
      { type: "text", text: "Monday [E1]." },
      { type: "end", usage: { inputTokens: 1840, cachedInputTokens: 1536, cacheWriteTokens: 0, outputTokens: 42 }, stop: "complete" }
    ])
    http.assertAllUsed()
  })

  test("tells what the provider wrote to its cache apart from what it read from there", async () => {
    const counted = { ...usage(1840, 0, 42), input_tokens_details: { cached_tokens: 0, cache_write_tokens: 1536 } }
    const { provider } = setup([streamed(RESPONSES, reply(PIECES, completed(counted)))])

    expect((await eventsOf(provider.stream(ASK))).at(-1)).toEqual({
      type: "end",
      usage: { inputTokens: 1840, cachedInputTokens: 0, cacheWriteTokens: 1536, outputTokens: 42 },
      stop: "complete"
    })
  })

  test("reaches no one until it is first read", async () => {
    const { http, provider } = setup([streamed(RESPONSES, reply(PIECES, completed(usage(40, 0, 9))))])

    const waiting = provider.stream(ASK)
    expect(http.requests).toEqual([])

    await eventsOf(waiting)
    expect(http.requests).toHaveLength(1)
  })

  test("that the length limit cut off ends with the text that came and says so", async () => {
    const cutOff = reply(["The checkout rollout starts"], incomplete("max_output_tokens", usage(310, 0, 300)))
    const { provider } = setup([streamed(RESPONSES, cutOff)])

    expect(await eventsOf(provider.stream(ASK))).toEqual([
      { type: "text", text: "The checkout rollout starts" },
      { type: "end", usage: { inputTokens: 310, cachedInputTokens: 0, cacheWriteTokens: 0, outputTokens: 300 }, stop: "length" }
    ])
  })

  test.each([
    ["that the length limit cut off", incomplete("max_output_tokens", null), "length"],
    ["that completed", completed(null), "complete"]
  ] as const)("%s with no count of its tokens ends with no count, which is not a count of none", async (_how, ending, stop) => {
    const { provider } = setup([streamed(RESPONSES, reply(["The checkout rollout starts"], ending))])

    expect(await eventsOf(provider.stream(ASK))).toEqual([
      { type: "text", text: "The checkout rollout starts" },
      { type: "end", usage: null, stop }
    ])
  })

  test("is whole once the provider has said how it ended: what the stream brings after that changes nothing of it", async () => {
    const stray = { type: "response.output_text.delta", ...AT, delta: " Or on Tuesday.", logprobs: [] }
    const whole = sse([...reply(PIECES, completed(usage(40, 0, 9))), stray])
    const { provider } = setup([streamedAs(RESPONSES, `${whole}${GARBLED}`)])

    const events = await eventsOf(provider.stream(ASK))

    expect(events).toHaveLength(4)
    expect(events.at(-1)).toEqual({
      type: "end",
      usage: { inputTokens: 40, cachedInputTokens: 0, cacheWriteTokens: 0, outputTokens: 9 },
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
    const { http, provider } = setup([streamed(RESPONSES, reply(['{"worth_', 'answering":true}'], completed(usage(90, 0, 8))))])

    const events = await eventsOf(
      provider.stream({ ...ASK, model: "gpt-6-luna", effort: "none", jsonSchema: { name: "question_check", schema } })
    )

    const text = events.flatMap((event) => (event.type === "text" ? [event.text] : [])).join("")
    expect(JSON.parse(text)).toEqual({ worth_answering: true })
    expect(bodiesOf(http)).toEqual([
      expect.objectContaining({
        model: "gpt-6-luna",
        reasoning: { effort: "none" },
        text: { format: { type: "json_schema", name: "question_check", schema, strict: true } }
      })
    ])
  })
})

describe("the request OpenAI is sent", () => {
  test("carries the model, the effort and the limit, leads with the instructions, and asks for a stream nobody keeps", async () => {
    const { http, provider } = setup([streamed(RESPONSES, reply(PIECES, completed(usage(40, 0, 9))))])

    await eventsOf(provider.stream(ASK))

    expect(http.requests.map(({ method, url }) => [method, url])).toEqual([["POST", RESPONSES]])
    expect(bodiesOf(http)).toEqual([
      {
        model: "gpt-6.2-sol",
        input: [
          { role: "developer", content: ASK.system },
          { role: "user", content: ASK.messages[0]?.text }
        ],
        reasoning: { effort: "low" },
        max_output_tokens: 300,
        prompt_cache_options: { mode: "explicit" },
        store: false,
        stream: true
      }
    ])
  })

  test.each<[model: string, effort: Effort, sent: string]>([
    ["gpt-6.2-sol", "low", "low"],
    ["gpt-6.2-sol", "medium", "medium"],
    ["gpt-6.2-sol", "high", "high"],
    ["gpt-6-luna", "none", "none"],
    // The provider rejects a request that asks any other model for none, so such a model is asked to think least.
    ["gpt-6.2-sol", "none", "low"],
    ["a-model-named-in-the-settings", "none", "low"]
  ])("asks %s for the effort %s in the provider's own terms", async (model, effort, sent) => {
    const { http, provider } = setup([streamed(RESPONSES, reply(PIECES, completed(usage(40, 0, 9))))])

    await eventsOf(provider.stream({ ...ASK, model, effort }))

    expect(bodiesOf(http)).toEqual([expect.objectContaining({ model, reasoning: { effort: sent } })])
  })

  test("marks the cached context, after the instructions, as the end of what the provider is to keep", async () => {
    const { http, provider } = setup([streamed(RESPONSES, reply(PIECES, completed(usage(1840, 1536, 42))))])

    await eventsOf(provider.stream({ ...ASK, cachedContext: BRIEF }))

    expect(bodiesOf(http)).toEqual([
      expect.objectContaining({
        input: [
          { role: "developer", content: ASK.system },
          { role: "user", content: [{ type: "input_text", text: BRIEF, prompt_cache_breakpoint: { mode: "explicit" } }] },
          { role: "user", content: ASK.messages[0]?.text }
        ],
        prompt_cache_options: { mode: "explicit" }
      })
    ])
  })

  test("keeps the turns of a conversation in their order, each under its own role", async () => {
    const { http, provider } = setup([streamed(RESPONSES, reply(PIECES, completed(usage(60, 0, 9))))])
    const messages: LlmRequest["messages"] = [
      { role: "user", text: "Who owns the billing migration?" },
      { role: "assistant", text: "Saoirse owns it [E2]." },
      { role: "user", text: "Since when?" }
    ]

    await eventsOf(provider.stream({ ...ASK, messages }))

    expect(bodiesOf(http)).toEqual([
      expect.objectContaining({
        input: [
          { role: "developer", content: ASK.system },
          { role: "user", content: "Who owns the billing migration?" },
          { role: "assistant", content: "Saoirse owns it [E2]." },
          { role: "user", content: "Since when?" }
        ]
      })
    ])
  })

  test("sends a picture as a data URL after the words it comes with", async () => {
    const { http, provider } = setup([streamed(RESPONSES, reply(PIECES, completed(usage(900, 0, 9))))])
    const base64 = Buffer.from("made-up pixels of a made-up screen").toString("base64")

    await eventsOf(
      provider.stream({
        ...ASK,
        messages: [{ role: "user", text: "What is on the screen?", images: [{ mediaType: "image/png", base64 }] }]
      })
    )

    expect(bodiesOf(http)).toEqual([
      expect.objectContaining({
        input: [
          { role: "developer", content: ASK.system },
          {
            role: "user",
            content: [
              { type: "input_text", text: "What is on the screen?" },
              { type: "input_image", image_url: `data:image/png;base64,${base64}`, detail: "auto" }
            ]
          }
        ]
      })
    ])
  })

  test("carries the key as a bearer token and nowhere else, and names no organization or project", async () => {
    const { http, provider } = setup([streamed(RESPONSES, reply(PIECES, completed(usage(40, 0, 9))))])

    await eventsOf(provider.stream(ASK))

    const [request] = http.requests
    expect(request?.headers.authorization).toBe(`Bearer ${API_KEY}`)
    expect(request?.body).not.toContain(API_KEY)
    expect(Object.keys(request?.headers ?? {}).filter((name) => name.startsWith("openai-"))).toEqual([])
  })

  // A key that could not be written into the header would fail every call before anything of it was sent.
  test("carries a key of every character a core can hold in one, for a reply and for embeddings", async () => {
    const apiKey = keyOfEveryCharacter()
    const vectors = TEXTS.map((_, index) => [index === 0 ? 1 : 0, index === 1 ? 1 : 0, index === 2 ? 1 : 0, 0])
    const recordings = [streamed(RESPONSES, reply(PIECES, completed(usage(40, 0, 9)))), answered(EMBEDDINGS, 200, embeddings(vectors))]
    const bench = benchFor(CATALOG.openai.hosts, recordings)
    const provider = createOpenAiProvider({ fetch: bench.http.fetch, apiKey })

    await eventsOf(provider.stream(ASK))
    await provider.embed(EMBED)

    expect(apiKey).toContain("\t !")
    expect(bench.http.requests.map((request) => request.headers.authorization)).toEqual([`Bearer ${apiKey}`, `Bearer ${apiKey}`])
  })

  test("is the same whatever header lines the environment holds for the SDK: the key stays the adapter's own", async () => {
    const recordings = (): RecordedExchange[] => [
      streamed(RESPONSES, reply(PIECES, completed(usage(40, 0, 9)))),
      answered(EMBEDDINGS, 200, embeddings([[1, 0, 0, 0]]))
    ]
    const sent = async ({ http, provider }: ReturnType<typeof setup>) => {
      await eventsOf(provider.stream(ASK))
      await provider.embed({ ...EMBED, texts: ["the checkout rollout starts on Monday"] })
      return http.requests
    }
    vi.stubEnv("OPENAI_CUSTOM_HEADERS", "")
    const unset = await sent(setup(recordings()))
    const lines = [
      "Authorization: Bearer token-from-the-environment",
      "OpenAI-Organization: org-from-the-environment",
      "X-Gateway-Secret: made-up"
    ]
    vi.stubEnv("OPENAI_CUSTOM_HEADERS", lines.join("\n"))

    const requests = await sent(setup(recordings()))

    expect(requests.map((request) => request.headers.authorization)).toEqual([`Bearer ${API_KEY}`, `Bearer ${API_KEY}`])
    // The SDK hands each request a signal of its own: everything else of the two is the same.
    expect(requests).toEqual(unset.map((request) => ({ ...request, signal: expect.any(AbortSignal) })))
  })

  test("goes to the address the adapter was given in place of OpenAI's own", async () => {
    const proxied = "https://models.example.com/relay/v1/responses"
    const bench = benchFor(["models.example.com"], [streamed(proxied, reply(PIECES, completed(usage(40, 0, 9))))])
    const provider = createOpenAiProvider({ fetch: bench.http.fetch, apiKey: API_KEY, baseUrl: "https://models.example.com/relay/v1" })

    await eventsOf(provider.stream(ASK))

    expect(bench.http.requests.map((request) => request.url)).toEqual([proxied])
  })
})

describe("a call OpenAI fails", () => {
  test.each([
    [401, "invalid_api_key", "auth"],
    [403, "unsupported_country_region_territory", "auth"],
    [429, "rate_limit_exceeded", "rate_limited"],
    [429, "slow_down", "rate_limited"],
    [400, "invalid_value", "bad_request"],
    [404, "model_not_found", "bad_request"],
    [422, "unprocessable", "bad_request"],
    [500, "server_error", "unavailable"],
    [503, "server_is_overloaded", "unavailable"],
    // The provider turns the prompt down for what it asks: that is a refusal, under whatever status it comes.
    [400, "invalid_prompt", "refused"]
  ] as const)("an answer with status %i and the code %s is told as %s", async (status, code, failure) => {
    const { http, provider } = setup([answered(RESPONSES, status, errorBody(code))])

    const { events, error } = await failedReply(provider.stream(ASK))

    expect(events).toEqual([])
    expectProviderError(error, { provider: "openai", failure, status })
    expect(http.requests).toHaveLength(1)
  })

  test.each([
    ["server_error", "unavailable"],
    ["rate_limit_exceeded", "rate_limited"],
    ["bio_policy", "refused"],
    // The request itself is at fault: sent again it would fail the same way, and it says nothing of how the model is doing.
    ["data_residency_mismatch", "bad_request"],
    ["invalid_image", "bad_request"],
    ["invalid_image_format", "bad_request"],
    ["invalid_base64_image", "bad_request"],
    ["invalid_image_url", "bad_request"],
    ["invalid_image_mode", "bad_request"],
    ["image_too_large", "bad_request"],
    ["image_too_small", "bad_request"],
    ["image_parse_error", "bad_request"],
    ["image_file_too_large", "bad_request"],
    ["image_file_not_found", "bad_request"],
    ["unsupported_image_media_type", "bad_request"],
    ["empty_image_file", "bad_request"],
    // The provider's own trouble, and a code nobody knows yet.
    ["vector_store_timeout", "unavailable"],
    ["failed_to_download_image", "unavailable"],
    ["a_code_from_later", "unavailable"]
  ] as const)("a response that fails with the code %s after it began is told as %s, with no status", async (code, failure) => {
    const { provider } = setup([streamed(RESPONSES, reply(["The checkout rollout "], failed(code)))])

    const { events, error } = await failedReply(provider.stream(ASK))

    expect(events).toEqual([{ type: "text", text: "The checkout rollout " }])
    expectProviderError(error, { provider: "openai", failure })
  })

  test.each([
    ["server_error", "unavailable"],
    ["rate_limit_exceeded", "rate_limited"],
    ["image_parse_error", "bad_request"],
    ["invalid_prompt", "refused"]
  ] as const)("an error event with the code %s inside the stream is told as %s", async (code, failure) => {
    const before = reply(["The checkout rollout "])
    const message = "Something went wrong with the checkout rollout reply."
    const error: WireEvent = { type: "error", code, message, param: null, sequence_number: before.length }
    const { provider } = setup([streamed(RESPONSES, [...before, error])])

    const told = await failedReply(provider.stream(ASK))

    expect(told.events).toEqual([{ type: "text", text: "The checkout rollout " }])
    expectProviderError(told.error, { provider: "openai", failure })
  })

  test.each<[told: string, ending: Ending, failure: string]>([
    [
      "a response that fails",
      {
        type: "response.failed",
        fields: { status: "failed", error: { code: "server_error", message: "It broke." }, usage: usage(3200, 0, 40) }
      },
      "unavailable"
    ],
    ["a reply the content filter cut short", incomplete("content_filter", usage(3200, 0, 40)), "refused"],
    ["a reply cut short for a reason the adapter does not know", incomplete("a_reason_from_later", usage(3200, 0, 40)), "unavailable"]
  ])("%s goes with what the provider counted of it", async (_told, ending, failure) => {
    const { provider } = setup([streamed(RESPONSES, reply(["The checkout rollout "], ending))])

    const { error } = await failedReply(provider.stream(ASK))

    expect(error).toMatchObject({
      failure,
      spent: { usage: { inputTokens: 3200, cachedInputTokens: 0, cacheWriteTokens: 0, outputTokens: 40 }, billed: true }
    })
  })

  test("a response that fails with no count of what it used goes with none", async () => {
    const uncounted: Ending = {
      type: "response.failed",
      fields: { status: "failed", error: { code: "server_error", message: "It broke." }, usage: null }
    }
    const { provider } = setup([streamed(RESPONSES, reply(["The checkout rollout "], uncounted))])

    const { error } = await failedReply(provider.stream(ASK))

    expect(error).toMatchObject({ failure: "unavailable", spent: undefined })
  })

  test("a refusal the model writes in place of a reply is told as refused, and none of its words are passed on", async () => {
    const { provider } = setup([streamed(RESPONSES, refusal())])

    const { events, error } = await failedReply(provider.stream(ASK))

    expect(events).toEqual([])
    expectProviderError(error, { provider: "openai", failure: "refused" })
  })

  test("a reply the provider's content filter cut short is told as refused", async () => {
    const filtered = reply(["The checkout rollout "], incomplete("content_filter", usage(64, 0, 5)))
    const { provider } = setup([streamed(RESPONSES, filtered)])

    const { events, error } = await failedReply(provider.stream(ASK))

    expect(events).toEqual([{ type: "text", text: "The checkout rollout " }])
    expectProviderError(error, { provider: "openai", failure: "refused" })
  })

  test("a reply cut short for a reason the adapter does not know is no reply at all", async () => {
    const { provider } = setup([streamed(RESPONSES, reply(["The checkout "], incomplete("a_reason_from_later", usage(64, 0, 5))))])

    expectProviderError((await failedReply(provider.stream(ASK))).error, { provider: "openai", failure: "unavailable" })
  })

  test("a stream that closes before it says how the reply ended is told as unavailable", async () => {
    const { provider } = setup([streamed(RESPONSES, reply(PIECES))])

    const { events, error } = await failedReply(provider.stream(ASK))

    expect(events).toEqual(PIECES.map((text) => ({ type: "text", text })))
    expectProviderError(error, { provider: "openai", failure: "unavailable" })
  })

  test("a stream that cannot be read is told as unavailable", async () => {
    const { provider } = setup([streamedAs(RESPONSES, `${sse(reply(["The checkout rollout "]))}${GARBLED}`)])

    expectProviderError((await failedReply(provider.stream(ASK))).error, { provider: "openai", failure: "unavailable" })
  })

  test("a count of tokens that is no count is told as unavailable", async () => {
    const { provider } = setup([streamed(RESPONSES, reply(PIECES, completed({ ...usage(40, 0, 9), input_tokens: "forty" })))])

    expectProviderError((await failedReply(provider.stream(ASK))).error, { provider: "openai", failure: "unavailable" })
  })

  test("a piece of text that is no text is told as unavailable", async () => {
    const odd: WireEvent = { type: "response.output_text.delta", ...AT, delta: 7, logprobs: [] }
    const { provider } = setup([streamed(RESPONSES, [...opening(), odd])])

    expectProviderError((await failedReply(provider.stream(ASK))).error, { provider: "openai", failure: "unavailable" })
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
    const { provider } = setup([answered(RESPONSES, 429, errorBody("rate_limit_exceeded", "rate_limit_error"), headers)])

    const { error } = await failedReply(provider.stream(ASK))

    expectProviderError(error, { provider: "openai", failure: "rate_limited", status: 429, retryAfterMs })
  })

  test("an overloaded model that says when to come back is told as unavailable, with the wait", async () => {
    const overloaded = errorBody("server_is_overloaded", "service_unavailable_error")
    const { provider } = setup([answered(RESPONSES, 503, overloaded, { "retry-after": "30" })])

    const { error } = await failedReply(provider.stream(ASK))

    expectProviderError(error, { provider: "openai", failure: "unavailable", status: 503, retryAfterMs: 30_000 })
  })

  test("holds nothing of what was sent, of what came back, or of the key, and neither does the log", async () => {
    const { logger, provider } = setup([
      answered(RESPONSES, 400, errorBody("invalid_value")),
      streamed(RESPONSES, reply(PIECES, failed("server_error"))),
      streamed(RESPONSES, refusal()),
      streamed(RESPONSES, reply(PIECES))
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

describe("a call to OpenAI that is cancelled", () => {
  test("stops at once when its signal aborts in the middle of a reply", async () => {
    const { provider } = setup([streamed(RESPONSES, reply(PIECES, completed(usage(40, 0, 9))))])
    const controller = new AbortController()
    const seen: LlmEvent[] = []

    const reading = (async () => {
      for await (const event of provider.stream({ ...ASK, signal: controller.signal })) {
        seen.push(event)
        controller.abort()
      }
    })()

    expectProviderError(await failureOf(reading), { provider: "openai", failure: "cancelled" })
    expect(seen).toEqual([{ type: "text", text: "The checkout rollout " }])
  })

  test("reaches no one when its signal had aborted before it began", async () => {
    const { http, provider } = setup([streamed(RESPONSES, reply(PIECES, completed(usage(40, 0, 9))))])

    const { events, error } = await failedReply(provider.stream({ ...ASK, signal: AbortSignal.abort() }))

    expect(events).toEqual([])
    expectProviderError(error, { provider: "openai", failure: "cancelled" })
    expect(http.requests).toEqual([])
  })

  test("is told as cancelled when it was an embedding too", async () => {
    const { http, provider } = setup([answered(EMBEDDINGS, 200, embeddings([[1, 0, 0, 0]]))])

    const error = await failureOf(provider.embed({ ...EMBED, signal: AbortSignal.abort() }))

    expectProviderError(error, { provider: "openai", failure: "cancelled" })
    expect(http.requests).toEqual([])
  })
})

describe("embeddings from OpenAI", () => {
  test("come from one request for the whole batch, which names the model and the length of the vectors", async () => {
    const { http, provider } = setup([
      answered(
        EMBEDDINGS,
        200,
        embeddings([
          [1, 0, 0, 0],
          [0, 1, 0, 0],
          [0, 0, 1, 0]
        ])
      )
    ])

    const { inputTokens } = await provider.embed(EMBED)

    expect(inputTokens).toBe(19)
    expect(http.requests.map(({ method, url }) => [method, url])).toEqual([["POST", EMBEDDINGS]])
    expect(bodiesOf(http)).toEqual([{ model: "text-embedding-3-small", input: TEXTS, dimensions: 4, encoding_format: "base64" }])
  })

  test("are one vector for each text, in the order of the texts, whatever order the provider lists them in", async () => {
    const vectors = [
      [1, 0, 0, 0],
      [0, 1, 0, 0],
      [0, 0, 1, 0]
    ]
    const { provider } = setup([answered(EMBEDDINGS, 200, embeddings(vectors, [2, 0, 1]))])

    const embedded = await provider.embed(EMBED)

    expect(embedded.vectors.map((vector) => Array.from(vector))).toEqual(vectors)
    expect(embedded.vectors.every((vector) => vector instanceof Float32Array)).toBe(true)
  })

  test("are scaled to unit length, whatever length the provider gave them", async () => {
    const { provider } = setup([
      answered(
        EMBEDDINGS,
        200,
        embeddings([
          [3, 4, 0, 0],
          [0, 0, 5, 12],
          [0.25, 0.25, 0.25, 0.25]
        ])
      )
    ])

    const { vectors } = await provider.embed(EMBED)

    expect(vectors).toEqual([
      Float32Array.from([0.6, 0.8, 0, 0]),
      Float32Array.from([0, 0, 5 / 13, 12 / 13]),
      Float32Array.from([0.5, 0.5, 0.5, 0.5])
    ])
    for (const vector of vectors) expect(Math.hypot(...vector)).toBeCloseTo(1, 6)
  })

  test("embed a question as they embed a stored text", async () => {
    const answer = embeddings([[1, 0, 0, 0]])
    const { http, provider } = setup([answered(EMBEDDINGS, 200, answer), answered(EMBEDDINGS, 200, answer)])
    const texts = ["who owns the billing migration"]

    await provider.embed({ ...EMBED, texts, purpose: "document" })
    await provider.embed({ ...EMBED, texts, purpose: "query" })

    expect(http.requests[1]?.body).toBe(http.requests[0]?.body)
  })

  test.each([
    [
      "too few vectors",
      [
        [1, 0, 0, 0],
        [0, 1, 0, 0]
      ]
    ],
    [
      "a vector of another length",
      [
        [1, 0, 0, 0],
        [0, 1, 0, 0],
        [0, 0, 1]
      ]
    ],
    [
      "a vector with no length",
      [
        [1, 0, 0, 0],
        [0, 1, 0, 0],
        [0, 0, 0, 0]
      ]
    ]
  ])("fail as unavailable when the provider answers with %s", async (_label, vectors) => {
    const { provider } = setup([answered(EMBEDDINGS, 200, embeddings(vectors))])

    expectProviderError(await failureOf(provider.embed(EMBED)), { provider: "openai", failure: "unavailable" })
  })

  test("fail as unavailable when the provider lists one text twice and another not at all", async () => {
    const vectors = [
      [1, 0, 0, 0],
      [0, 1, 0, 0],
      [0, 0, 1, 0]
    ]
    const { provider } = setup([answered(EMBEDDINGS, 200, embeddings(vectors, [0, 1, 1]))])

    expectProviderError(await failureOf(provider.embed(EMBED)), { provider: "openai", failure: "unavailable" })
  })

  test("fail as a reply does: by the status, with the wait the provider asked for", async () => {
    const limited = answered(EMBEDDINGS, 429, errorBody("rate_limit_exceeded", "rate_limit_error"), { "retry-after": "7" })
    const { provider } = setup([limited, answered(EMBEDDINGS, 401, errorBody("invalid_api_key"))])

    expectProviderError(await failureOf(provider.embed(EMBED)), {
      provider: "openai",
      failure: "rate_limited",
      status: 429,
      retryAfterMs: 7_000
    })
    expectProviderError(await failureOf(provider.embed(EMBED)), { provider: "openai", failure: "auth", status: 401 })
  })
})

describe("what the OpenAI adapter leaves to the model runner and to the Http seam", () => {
  test.each([408, 409, 429, 500, 502, 503, 504])("sends a call that failed with status %i once, and never again", async (status) => {
    const { http, provider } = setup([
      answered(RESPONSES, status, errorBody("server_error", "server_error")),
      streamed(RESPONSES, reply(PIECES, completed(usage(40, 0, 9))))
    ])

    await failedReply(provider.stream(ASK))

    expect(http.requests.map((request) => request.headers["x-stainless-retry-count"])).toEqual(["0"])
    expect(() => http.assertAllUsed()).toThrow("1 recordings were never requested")
  })

  test("sends an embedding call that failed once, and never again", async () => {
    const { http, provider } = setup([
      answered(EMBEDDINGS, 500, errorBody("server_error", "server_error")),
      answered(EMBEDDINGS, 200, embeddings([[1, 0, 0, 0]]))
    ])

    await failureOf(provider.embed({ ...EMBED, texts: ["the checkout rollout starts on Monday"] }))

    expect(http.requests).toHaveLength(1)
  })

  test("takes no clock: the same request is sent the same way whenever it is made", async () => {
    const answer = streamed(RESPONSES, reply(PIECES, completed(usage(40, 0, 9))))
    const { clock, http, provider } = setup([answer, answer])

    await eventsOf(provider.stream({ ...ASK, cachedContext: BRIEF }))
    clock.advance(36 * 60 * 60 * 1000)
    await eventsOf(provider.stream({ ...ASK, cachedContext: BRIEF }))

    expect(http.requests).toHaveLength(2)
    // The SDK hands each request a signal of its own: everything else of the two is the same.
    expect(http.requests[1]).toEqual({ ...http.requests[0], signal: expect.any(AbortSignal) })
  })

  test("sends every request through the fetch it was handed: a host that is not on the allow-list is never reached", async () => {
    const bench = benchFor([], [streamed(RESPONSES, reply(PIECES, completed(usage(40, 0, 9)))), answered(EMBEDDINGS, 200, embeddings([]))])
    const provider = createOpenAiProvider({ fetch: bench.http.fetch, apiKey: API_KEY })

    const { error } = await failedReply(provider.stream(ASK))
    const embedError = await failureOf(provider.embed(EMBED))

    expectProviderError(error, { provider: "openai", failure: "unavailable" })
    expectProviderError(embedError, { provider: "openai", failure: "unavailable" })
    expect(bench.http.requests).toEqual([])
    expect(bench.logger.records).toEqual([
      { level: "warn", scope: "http", event: "refused", fields: { host: "api.openai.com" } },
      { level: "warn", scope: "http", event: "refused", fields: { host: "api.openai.com" } }
    ])
  })
})
