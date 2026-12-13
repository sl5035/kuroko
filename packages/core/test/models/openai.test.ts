import { afterEach, describe, expect, test, vi } from "vitest"
import { z } from "zod"
import { NOTE_INSTRUCTIONS, NOTE_SCHEMA, noteRequest } from "../../src/ingest/notes"
import { recording, replaying } from "../../src/models/cassette"
import { CATALOG } from "../../src/models/catalog"
import { createOpenAiProvider } from "../../src/models/openai"
import { LONGEST_RETRY_MS } from "../../src/models/run"
import type { Effort, EmbedRequest, LlmEvent, LlmProvider, LlmReplay, LlmRequest, LlmToolRound, RoleRequest } from "../../src/models/types"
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
import { calls, elapse, openModelBench, reading } from "./support"

const RESPONSES = "https://api.openai.com/v1/responses"
const EMBEDDINGS = "https://api.openai.com/v1/embeddings"
const MODELS = "https://api.openai.com/v1/models"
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
/** Three made-up models as OpenAI lists them: one it names a day to shut down, one it names none for, one it says nothing of. */
const LISTED_MODELS = [
  listedModel("made-up-wombat-2", { shutdown_date: "2027-01-15" }),
  listedModel("made-up-quoll-mini", { shutdown_date: null }),
  listedModel("text-embedding-made-up")
]
/** What must never be found in a listing's failure or in the log: the key, and the id of every model listed. */
const LISTED_CONTENT = [API_KEY, "made-up-wombat-2", "made-up-quoll-mini", "text-embedding-made-up"]
/** The question with two tools the model may call, as a deep answer would send it. */
const WITH_TOOLS: LlmRequest = {
  ...ASK,
  tools: [
    {
      name: "search",
      description: "Searches what the sources hold.",
      inputSchema: { type: "object", properties: { query: { type: "string" } }, required: ["query"], additionalProperties: false }
    },
    {
      name: "read",
      description: "Reads an excerpt whole.",
      inputSchema: { type: "object", properties: { excerpt: { type: "string" } }, required: ["excerpt"], additionalProperties: false }
    }
  ]
}
/** The model's reasoning as its item is finished: sealed, since the provider keeps nothing of a reply to go on from. */
const SEALED = { ...REASONING, encrypted_content: "bWFkZS11cCByZWFzb25pbmc=" }
/** What the model writes to itself before its calls, as its item is finished. */
const PREAMBLE = {
  id: "msg_9c4e21f7b38a",
  status: "completed",
  type: "message",
  role: "assistant",
  content: [{ type: "output_text", text: "Searching the release notes.", annotations: [], logprobs: [] }],
  phase: "commentary"
}
/** Two calls the model asks for side by side, each as its item is finished, its members in the provider's order. */
const SEARCH_CALL = {
  id: "fc_3b9e05d1c7a2",
  type: "function_call",
  status: "completed",
  arguments: '{"query":"checkout rollout start"}',
  call_id: "call_8f41c2e6d0b7",
  name: "search"
}
const READ_CALL = {
  id: "fc_c62a7f09e1d4",
  type: "function_call",
  status: "completed",
  arguments: '{"excerpt":"E1"}',
  call_id: "call_1d7b3e9a5c20",
  name: "read"
}
/** Finished items no turn of calls can be read from, each at its place: what is wrong with each, and the item. */
const UNREADABLE_ITEMS: [told: string, place: number, item: unknown][] = [
  ["of no type", 1, without(SEARCH_CALL, "type")],
  ["at a place that is no whole number", 1.5, SEARCH_CALL],
  ["at a place below 0", -1, SEARCH_CALL],
  ["a call with no call_id", 1, without(SEARCH_CALL, "call_id")],
  ["a call whose arguments are not a string", 1, { ...SEARCH_CALL, arguments: { query: "checkout rollout start" } }]
]
/** The two tools of `WITH_TOOLS` as the provider is sent them: each a strict function, in their order. */
const SENT_TOOLS = [
  {
    type: "function",
    name: "search",
    description: "Searches what the sources hold.",
    parameters: { type: "object", properties: { query: { type: "string" } }, required: ["query"], additionalProperties: false },
    strict: true
  },
  {
    type: "function",
    name: "read",
    description: "Reads an excerpt whole.",
    parameters: { type: "object", properties: { excerpt: { type: "string" } }, required: ["excerpt"], additionalProperties: false },
    strict: true
  }
]
/** The model's reasoning, what it wrote to itself and the one call it asked for on the turn after a round, each as its item is finished. */
const SEALED_AGAIN = { ...REASONING, id: "rs_d1c6cbb0b1df", encrypted_content: "bWFkZS11cCByZWFzb25pbmcsIHNlY29uZCB0dXJu" }
const PREAMBLE_AGAIN = {
  ...PREAMBLE,
  id: "msg_df5e1d0b08f6",
  content: [{ type: "output_text", text: "Checking whether the rollout moved.", annotations: [], logprobs: [] }]
}
const RECHECK_CALL = {
  ...SEARCH_CALL,
  id: "fc_eb5ec2639e5b",
  arguments: '{"query":"checkout rollout moved"}',
  call_id: "call_3e5f4973f6e2"
}
/** What a search found, as its caller wraps it for the model. */
const FOUND = "<excerpts>[E1] Release notes, 30 November: the checkout rollout starts on Monday.</excerpts>"
/** The first round of a run as it goes back: the turn as it ended, a result for each call in the order they were told, and a note. */
const FIRST_ROUND: LlmToolRound = {
  replay: { provider: "openai", items: [SEALED, PREAMBLE, SEARCH_CALL, READ_CALL] },
  results: [
    { callId: "call_8f41c2e6d0b7", text: FOUND },
    { callId: "call_1d7b3e9a5c20", text: "Reading E1 failed: its source could not be reached.", failed: true }
  ],
  note: "Two rounds are left."
}
const SECOND_ROUND: LlmToolRound = {
  replay: { provider: "openai", items: [SEALED_AGAIN, PREAMBLE_AGAIN, RECHECK_CALL] },
  results: [{ callId: "call_3e5f4973f6e2", text: "<excerpts></excerpts>" }],
  note: "One round is left."
}
/** The round that leaves none: its turn's reasoning and one more search, which found nothing, and the note that says so. */
const THIRD_ROUND: LlmToolRound = {
  replay: {
    provider: "openai",
    items: [
      { ...REASONING, id: "rs_7c3a9e05b1f2", encrypted_content: "bWFkZS11cCByZWFzb25pbmcsIHRoaXJkIHJvdW5k" },
      { ...SEARCH_CALL, id: "fc_2d8b6f41a9c3", arguments: '{"query":"checkout rollout owner"}', call_id: "call_9e0c5a7d3b16" }
    ]
  },
  results: [{ callId: "call_9e0c5a7d3b16", text: "<excerpts></excerpts>" }],
  note: "No round is left: answer from what was found."
}
/** A round that Anthropic's turn began, as it would come back to a run whose turns two providers served. */
const THEIR_ROUND: LlmToolRound = {
  replay: {
    provider: "anthropic",
    items: [{ type: "tool_use", id: "toolu_01Kq7MadeUp", name: "search", input: { query: "checkout rollout" } }]
  },
  results: [{ callId: "toolu_01Kq7MadeUp", text: "<excerpts></excerpts>" }],
  note: "One round is left."
}
/** The model's reasoning and its answer on the turn after its last round, each as its item is finished. */
const SEALED_LAST = { ...REASONING, id: "rs_a43d1ee61f5e", encrypted_content: "bWFkZS11cCByZWFzb25pbmcsIHRoaXJkIHR1cm4=" }
const ANSWER = {
  ...PREAMBLE,
  id: "msg_84b990452706",
  content: [{ type: "output_text", text: "The checkout rollout starts on Monday [E1].", annotations: [], logprobs: [] }],
  phase: "final_answer"
}
/** What these tests read of a request's input: what each item is, and the parts of each message sent as a list of them. */
const SENT_INPUT_SCHEMA = z.object({
  input: z.array(
    z.object({
      type: z.string().optional(),
      role: z.string().optional(),
      content: z.union([z.string(), z.array(z.object({ prompt_cache_breakpoint: z.unknown().optional() }))]).optional()
    })
  )
})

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

/**
 * A turn as the provider streams one, written by hand from the SDK's event types, since no keyed run has recorded one: begun,
 * then each item's events in the order given, then `ending`, whose response lists the finished items with every seal changed.
 */
function turn(items: WireEvent[][], ending: Ending): WireEvent[] {
  const events = items.flat()
  // The ending's list differs from the finished items in each seal, so that an adapter that read the items there is found out.
  const output = events.flatMap((event) => (event.type === "response.output_item.done" ? [resealed(event.item)] : []))
  const numbered: WireEvent[] = [
    { type: "response.created", response: response() },
    { type: "response.in_progress", response: response() },
    ...events,
    { type: ending.type, response: response({ output, ...ending.fields }) }
  ]
  return numbered.map((event, position) => ({ ...event, sequence_number: position }))
}

function resealed(item: unknown): unknown {
  if (typeof item !== "object" || item === null || !("encrypted_content" in item)) return item
  return { ...item, encrypted_content: "b3RoZXJ3aXNlIHNlYWxlZA==" }
}

/** The events of the model's reasoning at its place: added with nothing sealed in it yet, then finished as `item`. */
function reasoningAt(place: number, item: { encrypted_content: string }): WireEvent[] {
  const { encrypted_content: _sealed, ...begun } = item
  return [
    { type: "response.output_item.added", output_index: place, item: begun },
    { type: "response.output_item.done", output_index: place, item }
  ]
}

/** The events of a message at its place: added empty, each of its parts written in two pieces, then finished as `item`. */
function messageAt(place: number, item: { id: string; content: { text: string }[] }): WireEvent[] {
  const parts = item.content.flatMap((part, index) => {
    const at = { item_id: item.id, output_index: place, content_index: index }
    return [
      { type: "response.content_part.added", ...at, part: { ...part, text: "" } },
      ...halves(part.text).map((delta) => ({ type: "response.output_text.delta", ...at, delta, logprobs: [] })),
      { type: "response.output_text.done", ...at, text: part.text, logprobs: [] },
      { type: "response.content_part.done", ...at, part }
    ]
  })
  return [
    { type: "response.output_item.added", output_index: place, item: { ...item, status: "in_progress", content: [] } },
    ...parts,
    { type: "response.output_item.done", output_index: place, item }
  ]
}

/** The events of a call at its place: added with no arguments, its arguments written in two pieces, then finished as `item`. */
function callAt(place: number, item: { id: string; arguments: string }): WireEvent[] {
  const at = { item_id: item.id, output_index: place }
  return [
    { type: "response.output_item.added", output_index: place, item: { ...item, arguments: "", status: "in_progress" } },
    ...halves(item.arguments).map((delta) => ({ type: "response.function_call_arguments.delta", ...at, delta })),
    { type: "response.function_call_arguments.done", ...at, arguments: item.arguments },
    { type: "response.output_item.done", output_index: place, item }
  ]
}

/** A text cut in two at its middle: the arguments of each call here are then two pieces neither of which is JSON. */
function halves(text: string): string[] {
  const middle = Math.floor(text.length / 2)
  return [text.slice(0, middle), text.slice(middle)]
}

/** The item without one of its members, the others in their order. */
function without(item: Record<string, unknown>, member: string): Record<string, unknown> {
  return Object.fromEntries(Object.entries(item).filter(([name]) => name !== member))
}

/** What goes back to the provider from a reply whose last event is `last`, when that is an end that carries it. */
function replayOf(last: LlmEvent | undefined): LlmReplay | undefined {
  return last?.type === "end" ? last.replay : undefined
}

/** A message of the user's as it is sent marked for the provider's cache: one part, which ends what the provider is to keep. */
function marked(text: string | undefined): Record<string, unknown> {
  return { role: "user", content: [{ type: "input_text", text, prompt_cache_breakpoint: { mode: "explicit" } }] }
}

/** The outputs of a round's calls as the provider is sent them: one for each result, in their order, with its text alone. */
function outputsOf({ results }: LlmToolRound): Record<string, unknown>[] {
  return results.map(({ callId, text }) => ({ type: "function_call_output", call_id: callId, output: text }))
}

/** What each item of a request's input is, in order: its type, or the role of a message sent without one. */
function kindsOf(body: unknown): string[] {
  return SENT_INPUT_SCHEMA.parse(body).input.map(({ type, role }) => type ?? role ?? "neither")
}

/** The places in a request's input of the items that carry a mark for the provider's cache. */
function marksOf(body: unknown): number[] {
  return SENT_INPUT_SCHEMA.parse(body).input.flatMap(({ content }, place) =>
    Array.isArray(content) && content.some((part) => part.prompt_cache_breakpoint !== undefined) ? [place] : []
  )
}

/**
 * Asks `WITH_TOOLS`'s question in two rounds of calls and an answer, each request made from the ends before it as the
 * slow path is to make them, and gives each turn's events.
 */
async function inTwoRounds(provider: LlmProvider): Promise<LlmEvent[][]> {
  const notes = ["One round is left.", "No round is left: answer from what was found."]
  const turns: LlmEvent[][] = []
  const rounds: LlmToolRound[] = []
  for (;;) {
    // The same tools on every turn, and each turn's end marked for the next, but the last's: no turn comes after it.
    const asked = { ...WITH_TOOLS, toolRounds: [...rounds], cacheTurns: rounds.length < notes.length }
    const events = await eventsOf(provider.stream(asked))
    turns.push(events)
    const replay = replayOf(events.at(-1))
    const note = notes[rounds.length]
    if (replay === undefined || note === undefined) return turns
    // A result for each call, in the order the calls were told.
    const told = events.flatMap((event) => (event.type === "tool_call" ? [event.call] : []))
    rounds.push({ replay, results: told.map(({ id }) => ({ callId: id, text: FOUND })), note })
  }
}

/** Runs the two rounds on the network double, through a recording: what was sent, the lines written, and each turn's events. */
async function twoRoundsRecorded() {
  const { http, provider } = setup([
    streamed(
      RESPONSES,
      turn([reasoningAt(0, SEALED), messageAt(1, PREAMBLE), callAt(2, SEARCH_CALL), callAt(3, READ_CALL)], completed(usage(900, 0, 60)))
    ),
    streamed(
      RESPONSES,
      turn([reasoningAt(0, SEALED_AGAIN), messageAt(1, PREAMBLE_AGAIN), callAt(2, RECHECK_CALL)], completed(usage(1420, 896, 40)))
    ),
    streamed(RESPONSES, turn([reasoningAt(0, SEALED_LAST), messageAt(1, ANSWER)], completed(usage(1610, 1408, 30))))
  ])
  const lines: string[] = []
  const turns = await inTwoRounds(recording(provider, (line) => lines.push(line)))
  return { http, lines, turns }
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

/** A made-up model as OpenAI's list of models writes one, with `fields` in place of or beside what it writes of every model. */
function listedModel(id: string, fields: Record<string, unknown> = {}): Record<string, unknown> {
  return { id, object: "model", created: 1796374800, owned_by: "system", ...fields }
}

/** The list of models as the provider answers with it, around what it lists. */
function modelsPage(data: unknown): unknown {
  return { object: "list", data }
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

describe("a reading of a chunk for search, sent to OpenAI", () => {
  const CHUNK = { title: "#platform", text: "Ravi Menon (2026-11-04 09:00): Signing keys rotate every 30 days." }

  /** The reading's request for the model and room given, as the runner hands it to the provider. */
  function readingRequest(room: number): LlmRequest {
    const { budget: _budget, longReply: _longReply, ...request } = noteRequest(CHUNK, room)
    return { ...request, model: "gpt-6-luna", effort: "none" }
  }

  test("goes out as the instructions, then the chunk's title and text in the material, under the strict schema, with no effort and nothing kept", async () => {
    const { http, provider } = setup([streamed(RESPONSES, reply(['{"statements":[]}'], completed(usage(540, 0, 6))))])

    await eventsOf(provider.stream(readingRequest(600)))

    expect(bodiesOf(http)).toEqual([
      {
        model: "gpt-6-luna",
        input: [
          { role: "developer", content: NOTE_INSTRUCTIONS },
          { role: "user", content: "<material>\n#platform\nRavi Menon (2026-11-04 09:00): Signing keys rotate every 30 days.\n</material>" }
        ],
        reasoning: { effort: "none" },
        max_output_tokens: 600,
        text: { format: { type: "json_schema", name: "indexed_excerpt", schema: NOTE_SCHEMA.schema, strict: true } },
        prompt_cache_options: { mode: "explicit" },
        store: false,
        stream: true
      }
    ])
  })

  test("ends a reply the room cut off as cut off at its length, which the reading asks for again with more room", async () => {
    const { provider } = setup([
      streamed(RESPONSES, reply(['{"statements":[{"says":"Signing'], incomplete("max_output_tokens", usage(540, 0, 600))))
    ])

    const events = await eventsOf(provider.stream(readingRequest(600)))

    expect(events.at(-1)).toMatchObject({ type: "end", stop: "length" })
  })
})

describe("a turn of calls from OpenAI", () => {
  test("tells two calls side by side as two events, in their order, each once its item is finished", async () => {
    const wire = turn([reasoningAt(0, SEALED), callAt(1, SEARCH_CALL), callAt(2, READ_CALL)], completed(usage(900, 0, 60)))
    const { provider } = setup([streamed(RESPONSES, wire)])

    const events = await eventsOf(provider.stream(WITH_TOOLS))

    expect(events).toHaveLength(3)
    expect(events[0]).toStrictEqual({
      type: "tool_call",
      call: { id: "call_8f41c2e6d0b7", name: "search", input: { query: "checkout rollout start" } }
    })
    expect(events[1]).toStrictEqual({ type: "tool_call", call: { id: "call_1d7b3e9a5c20", name: "read", input: { excerpt: "E1" } } })
    expect(events[2]).toMatchObject({ type: "end", stop: "tool_calls" })
  })

  test("tells each call as soon as its item is finished, and not before: a turn cut off before its end has told the calls whose items finished", async () => {
    // Cut off before its ending, with the second call's arguments whole and its item not yet finished.
    const items = [reasoningAt(0, SEALED), callAt(1, SEARCH_CALL), callAt(2, READ_CALL).slice(0, -1)]
    const { provider } = setup([streamed(RESPONSES, turn(items, completed(usage(900, 0, 60))).slice(0, -1))])

    const { events, error } = await failedReply(provider.stream(WITH_TOOLS))

    expect(events).toStrictEqual([
      { type: "tool_call", call: { id: "call_8f41c2e6d0b7", name: "search", input: { query: "checkout rollout start" } } }
    ])
    expectProviderError(error, { provider: "openai", failure: "unavailable" })
  })

  test("ends the turn as asking for calls, with every item of its output in order, each as it came", async () => {
    // The `created_by` the provider writes is kept with the rest: it is left out only of what goes back.
    const creator = "resp_0b6f2e41c9a7d3550e18"
    const sealed = { ...SEALED, created_by: creator }
    const search = { ...SEARCH_CALL, created_by: creator }
    const wire = turn([reasoningAt(0, sealed), callAt(1, search), callAt(2, READ_CALL)], completed(usage(900, 0, 60)))
    const { provider } = setup([streamed(RESPONSES, wire)])

    const end = (await eventsOf(provider.stream(WITH_TOOLS))).at(-1)

    expect(end).toStrictEqual({
      type: "end",
      usage: { inputTokens: 900, cachedInputTokens: 0, cacheWriteTokens: 0, outputTokens: 60 },
      stop: "tool_calls",
      replay: { provider: "openai", items: [sealed, search, READ_CALL] }
    })
    // Member for member, as each item's own event finished it: not as it was added, nor as the ending lists it.
    expect(JSON.stringify(replayOf(end)?.items)).toBe(JSON.stringify([sealed, search, READ_CALL]))
  })

  test("keeps the message the model wrote before its calls in its place, and hands on its text", async () => {
    const wire = turn(
      [reasoningAt(0, SEALED), messageAt(1, PREAMBLE), callAt(2, SEARCH_CALL), callAt(3, READ_CALL)],
      completed(usage(900, 0, 60))
    )
    const { provider } = setup([streamed(RESPONSES, wire)])

    const events = await eventsOf(provider.stream(WITH_TOOLS))

    expect(events.map((event) => event.type)).toEqual(["text", "text", "tool_call", "tool_call", "end"])
    expect(events.slice(0, 2)).toEqual([
      { type: "text", text: "Searching the " },
      { type: "text", text: "release notes." }
    ])
    expect(JSON.stringify(replayOf(events.at(-1))?.items)).toBe(JSON.stringify([SEALED, PREAMBLE, SEARCH_CALL, READ_CALL]))
  })

  test("keeps an item of a type it does not know in its place, tells nothing of it, and sends it back with the turn", async () => {
    // A type the provider could begin to send after the SDK's types were read: the turn must not fail for it.
    const unknown = { id: "mu_6b2f0d9e4a17", type: "made_up_item", status: "completed", detail: { origin: "made up" } }
    const itsEvents: WireEvent[] = [
      { type: "response.output_item.added", output_index: 1, item: { ...unknown, status: "in_progress" } },
      { type: "response.output_item.done", output_index: 1, item: unknown }
    ]
    const wire = turn([reasoningAt(0, SEALED), itsEvents, callAt(2, SEARCH_CALL)], completed(usage(900, 0, 60)))
    const { http, provider } = setup([streamed(RESPONSES, wire), streamed(RESPONSES, reply(PIECES, completed(usage(900, 0, 9))))])

    const events = await eventsOf(provider.stream(WITH_TOOLS))

    expect(events.map((event) => event.type)).toEqual(["tool_call", "end"])
    const end = events.at(-1)
    if (end?.type !== "end" || end.replay === undefined) throw new Error("the turn did not end asking for calls")
    expect(JSON.stringify(end.replay.items)).toBe(JSON.stringify([SEALED, unknown, SEARCH_CALL]))

    const round: LlmToolRound = {
      replay: end.replay,
      results: [{ callId: "call_8f41c2e6d0b7", text: FOUND }],
      note: "Two rounds are left."
    }
    await eventsOf(provider.stream({ ...WITH_TOOLS, toolRounds: [round] }))

    const sentBack = ["reasoning", "made_up_item", "function_call", "function_call_output", "user"]
    expect(kindsOf(bodiesOf(http)[1])).toEqual(["developer", "user", ...sentBack])
    expect(http.requests[1]?.body).toContain(JSON.stringify(unknown))
  })

  test("tells a call whose arguments are not JSON with no input, so that its caller can answer it as failed", async () => {
    const unfinished = { ...SEARCH_CALL, arguments: '{"query":"checkout rollout' }
    const { provider } = setup([streamed(RESPONSES, turn([reasoningAt(0, SEALED), callAt(1, unfinished)], completed(usage(900, 0, 60))))])

    const [told, end] = await eventsOf(provider.stream(WITH_TOOLS))

    expect(told).toStrictEqual({ type: "tool_call", call: { id: "call_8f41c2e6d0b7", name: "search" } })
    expect(replayOf(end)?.items).toEqual([SEALED, unfinished])
  })

  test("ends a turn cut at its length as length, after the calls that came, with nothing to send back", async () => {
    const cutOff = turn([reasoningAt(0, SEALED), callAt(1, SEARCH_CALL)], incomplete("max_output_tokens", usage(900, 0, 300)))
    const { provider } = setup([streamed(RESPONSES, cutOff)])

    expect(await eventsOf(provider.stream(WITH_TOOLS))).toStrictEqual([
      { type: "tool_call", call: { id: "call_8f41c2e6d0b7", name: "search", input: { query: "checkout rollout start" } } },
      { type: "end", usage: { inputTokens: 900, cachedInputTokens: 0, cacheWriteTokens: 0, outputTokens: 300 }, stop: "length" }
    ])
  })

  test("takes the finished items in the order of their places, and tells the calls in the order they finished", async () => {
    const wire = turn([reasoningAt(0, SEALED), callAt(2, READ_CALL), callAt(1, SEARCH_CALL)], completed(usage(900, 0, 60)))
    const { provider } = setup([streamed(RESPONSES, wire)])

    const events = await eventsOf(provider.stream(WITH_TOOLS))

    expect(events.flatMap((event) => (event.type === "tool_call" ? [event.call.id] : []))).toEqual([
      "call_1d7b3e9a5c20",
      "call_8f41c2e6d0b7"
    ])
    expect(replayOf(events.at(-1))?.items).toEqual([SEALED, SEARCH_CALL, READ_CALL])
  })

  test("reads a reply to a request without tools as it always did: a finished call in it is no event, and the reply ends complete with nothing to send back", async () => {
    const wire = turn([reasoningAt(0, SEALED), callAt(1, SEARCH_CALL), callAt(2, READ_CALL)], completed(usage(900, 0, 60)))
    const { provider } = setup([streamed(RESPONSES, wire)])

    expect(await eventsOf(provider.stream(ASK))).toStrictEqual([
      { type: "end", usage: { inputTokens: 900, cachedInputTokens: 0, cacheWriteTokens: 0, outputTokens: 60 }, stop: "complete" }
    ])
  })

  test.each<[string, Partial<LlmRequest>]>([
    ["a choice of tool", { toolChoice: "auto" }],
    ["a round of calls", { toolRounds: [FIRST_ROUND] }],
    ["a mark for caching turns", { cacheTurns: true }]
  ])("reads a reply to a request without tools as it always did, though the request carries %s", async (_label, carried) => {
    const wire = turn([reasoningAt(0, SEALED), callAt(1, SEARCH_CALL), callAt(2, READ_CALL)], completed(usage(900, 0, 60)))
    const { provider } = setup([streamed(RESPONSES, wire)])

    expect(await eventsOf(provider.stream({ ...ASK, ...carried }))).toStrictEqual([
      { type: "end", usage: { inputTokens: 900, cachedInputTokens: 0, cacheWriteTokens: 0, outputTokens: 60 }, stop: "complete" }
    ])
  })

  test.each(UNREADABLE_ITEMS)(
    "reads a reply to a request without tools as it always did, though its finished item is %s",
    async (_told, place, item) => {
      const odd: WireEvent = { type: "response.output_item.done", output_index: place, item }
      const { provider } = setup([streamed(RESPONSES, turn([reasoningAt(0, SEALED), [odd]], completed(usage(900, 0, 60))))])

      expect(await eventsOf(provider.stream(ASK))).toStrictEqual([
        { type: "end", usage: { inputTokens: 900, cachedInputTokens: 0, cacheWriteTokens: 0, outputTokens: 60 }, stop: "complete" }
      ])
    }
  )

  test("fails a turn of calls whose finished items leave a place empty, or name one place twice, as unavailable", async () => {
    const ending = completed(usage(900, 0, 60))
    const unwhole = [
      turn([reasoningAt(0, SEALED), callAt(2, SEARCH_CALL)], ending),
      // A place far out of range leaves places empty like any other, and must make nothing as long as itself.
      turn([reasoningAt(0, SEALED), callAt(2 ** 31, SEARCH_CALL)], ending),
      turn([reasoningAt(0, SEALED), callAt(1, SEARCH_CALL), callAt(1, READ_CALL)], ending),
      // One place empty and another named twice, yet three items that end at place 2 as a whole turn's do: no count alone finds it.
      turn([reasoningAt(0, SEALED), callAt(2, SEARCH_CALL), callAt(2, READ_CALL)], ending)
    ]

    for (const wire of unwhole) {
      const { provider } = setup([streamed(RESPONSES, wire)])
      const { error } = await failedReply(provider.stream(WITH_TOOLS))

      expectProviderError(error, { provider: "openai", failure: "unavailable" })
      expect(error).toMatchObject({
        spent: { usage: { inputTokens: 900, cachedInputTokens: 0, cacheWriteTokens: 0, outputTokens: 60 }, billed: true }
      })
    }
  })

  test.each(UNREADABLE_ITEMS)("fails a reply whose finished item is %s, as unavailable", async (_told, place, item) => {
    const odd: WireEvent = { type: "response.output_item.done", output_index: place, item }
    const { provider } = setup([streamed(RESPONSES, turn([reasoningAt(0, SEALED), [odd]], completed(usage(900, 0, 60))))])

    const { events, error } = await failedReply(provider.stream(WITH_TOOLS))

    expect(events).toEqual([])
    expectProviderError(error, { provider: "openai", failure: "unavailable" })
  })

  test("keeps nothing to send back from a reply that asked for no call", async () => {
    const { provider } = setup([streamed(RESPONSES, reply(PIECES, completed(usage(900, 0, 60))))])

    expect(await eventsOf(provider.stream(WITH_TOOLS))).toStrictEqual([
      ...PIECES.map((text) => ({ type: "text", text })),
      { type: "end", usage: { inputTokens: 900, cachedInputTokens: 0, cacheWriteTokens: 0, outputTokens: 60 }, stop: "complete" }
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

describe("the request OpenAI is sent with tools", () => {
  test("carries each tool as a strict function in its order, the choice of tool, calls side by side, the sealed reasoning, and every earlier turn's reasoning", async () => {
    const { http, provider } = setup([streamed(RESPONSES, reply(PIECES, completed(usage(40, 0, 9))))])

    await eventsOf(provider.stream(WITH_TOOLS))

    expect(bodiesOf(http)).toEqual([
      {
        model: "gpt-6.2-sol",
        input: [
          { role: "developer", content: ASK.system },
          { role: "user", content: ASK.messages[0]?.text }
        ],
        reasoning: { effort: "low", context: "all_turns" },
        max_output_tokens: 300,
        tools: SENT_TOOLS,
        tool_choice: "auto",
        parallel_tool_calls: true,
        include: ["reasoning.encrypted_content"],
        prompt_cache_options: { mode: "explicit" },
        store: false,
        stream: true
      }
    ])
  })

  test("asks for no call when the request says none", async () => {
    const { http, provider } = setup([streamed(RESPONSES, reply(PIECES, completed(usage(40, 0, 9))))])

    await eventsOf(provider.stream({ ...WITH_TOOLS, toolChoice: "none" }))

    expect(bodiesOf(http)).toEqual([expect.objectContaining({ tools: SENT_TOOLS, tool_choice: "none", parallel_tool_calls: true })])
  })

  test.each<[string, Partial<LlmRequest>]>([
    ["a choice of no tool", { toolChoice: "none" }],
    ["a choice of any tool", { toolChoice: "auto" }],
    ["a mark for caching turns, though it is false", { cacheTurns: false }],
    ["an empty list of rounds", { toolRounds: [] }]
  ])("sends a request without tools as today, though it carries %s", async (_label, carried) => {
    const answer = streamed(RESPONSES, reply(PIECES, completed(usage(40, 0, 9))))
    const { http, provider } = setup([answer, answer])

    await eventsOf(provider.stream(ASK))
    await eventsOf(provider.stream({ ...ASK, ...carried }))

    const [today, carrying] = http.requests.map((request) => request.body)
    expect(http.requests).toHaveLength(2)
    expect(carrying).toBe(today)
  })

  test("marks the question's end for the provider's cache when asked to cache the turn, with no tools as with them", async () => {
    const answer = streamed(RESPONSES, reply(PIECES, completed(usage(40, 0, 9))))
    const { http, provider } = setup([answer, answer, answer, answer])

    await eventsOf(provider.stream({ ...ASK, cacheTurns: true }))
    await eventsOf(provider.stream({ ...WITH_TOOLS, cacheTurns: true }))
    await eventsOf(provider.stream({ ...ASK, cacheTurns: false }))
    await eventsOf(provider.stream(ASK))

    const [withoutTools, withTools, notAsked, unsaid] = bodiesOf(http)
    const markedQuestion = [{ role: "developer", content: ASK.system }, marked(ASK.messages[0]?.text)]
    expect(withoutTools).toEqual({
      model: "gpt-6.2-sol",
      input: markedQuestion,
      reasoning: { effort: "low" },
      max_output_tokens: 300,
      prompt_cache_options: { mode: "explicit" },
      store: false,
      stream: true
    })
    expect(withTools).toEqual(expect.objectContaining({ input: markedQuestion }))
    const plainQuestion = [
      { role: "developer", content: ASK.system },
      { role: "user", content: ASK.messages[0]?.text }
    ]
    expect([notAsked, unsaid]).toEqual([
      expect.objectContaining({ input: plainQuestion }),
      expect.objectContaining({ input: plainQuestion })
    ])
  })

  test("marks the last image of a question that has images, and not its text", async () => {
    const { http, provider } = setup([streamed(RESPONSES, reply(PIECES, completed(usage(1800, 0, 9))))])
    const wholeScreen = Buffer.from("made-up pixels of a made-up screen").toString("base64")
    const oneWindow = Buffer.from("made-up pixels of a made-up window").toString("base64")
    const images = [
      { mediaType: "image/png" as const, base64: wholeScreen },
      { mediaType: "image/jpeg" as const, base64: oneWindow }
    ]

    await eventsOf(
      provider.stream({ ...WITH_TOOLS, messages: [{ role: "user", text: "What is on the screen?", images }], cacheTurns: true })
    )

    expect(bodiesOf(http)).toEqual([
      expect.objectContaining({
        input: [
          { role: "developer", content: ASK.system },
          {
            role: "user",
            content: [
              { type: "input_text", text: "What is on the screen?" },
              { type: "input_image", image_url: `data:image/png;base64,${wholeScreen}`, detail: "auto" },
              {
                type: "input_image",
                image_url: `data:image/jpeg;base64,${oneWindow}`,
                detail: "auto",
                prompt_cache_breakpoint: { mode: "explicit" }
              }
            ]
          }
        ]
      })
    ])
  })

  test("sends each round after the question: its turn's items as they came, an output for each call in the order of the results, then its note as the user's", async () => {
    const { http, provider } = setup([streamed(RESPONSES, reply(PIECES, completed(usage(900, 0, 9))))])
    // The read's item finished first, so its result comes first, though the turn lists the search before it.
    const round: LlmToolRound = { ...FIRST_ROUND, results: FIRST_ROUND.results.toReversed() }

    await eventsOf(provider.stream({ ...WITH_TOOLS, toolRounds: [round] }))

    expect(bodiesOf(http)).toEqual([
      expect.objectContaining({
        input: [
          { role: "developer", content: ASK.system },
          marked(ASK.messages[0]?.text),
          SEALED,
          PREAMBLE,
          SEARCH_CALL,
          READ_CALL,
          { type: "function_call_output", call_id: "call_1d7b3e9a5c20", output: "Reading E1 failed: its source could not be reached." },
          { type: "function_call_output", call_id: "call_8f41c2e6d0b7", output: FOUND },
          { role: "user", content: "Two rounds are left." }
        ]
      })
    ])
    // Member for member, in the order the provider wrote them: `toEqual` above cannot see the order.
    for (const item of round.replay.items) expect(http.requests[0]?.body).toContain(JSON.stringify(item))
  })

  test("sends each round with no tools as with them, and nothing of what tools add", async () => {
    const { http, provider } = setup([streamed(RESPONSES, reply(PIECES, completed(usage(900, 0, 9))))])

    await eventsOf(provider.stream({ ...ASK, toolRounds: [FIRST_ROUND] }))

    expect(bodiesOf(http)).toEqual([
      {
        model: "gpt-6.2-sol",
        input: [
          { role: "developer", content: ASK.system },
          marked(ASK.messages[0]?.text),
          ...FIRST_ROUND.replay.items,
          ...outputsOf(FIRST_ROUND),
          { role: "user", content: "Two rounds are left." }
        ],
        reasoning: { effort: "low" },
        max_output_tokens: 300,
        prompt_cache_options: { mode: "explicit" },
        store: false,
        stream: true
      }
    ])
  })

  test("sends back every member of an item but `created_by`, which the provider writes on output only, the others in their order", async () => {
    const { http, provider } = setup([streamed(RESPONSES, reply(PIECES, completed(usage(900, 0, 9))))])
    const creator = "resp_0b6f2e41c9a7d3550e18"
    // Written in the middle of the call's members, as the provider may: the members after it keep their place.
    const search = {
      id: "fc_3b9e05d1c7a2",
      type: "function_call",
      created_by: creator,
      status: "completed",
      arguments: '{"query":"checkout rollout start"}',
      call_id: "call_8f41c2e6d0b7",
      name: "search"
    }
    const round: LlmToolRound = {
      ...FIRST_ROUND,
      replay: { provider: "openai", items: [{ ...SEALED, created_by: creator }, PREAMBLE, search, READ_CALL] }
    }
    const kept = JSON.stringify(round.replay)

    await eventsOf(provider.stream({ ...WITH_TOOLS, toolRounds: [round] }))

    const sent = http.requests[0]?.body
    for (const item of [SEALED, PREAMBLE, SEARCH_CALL, READ_CALL]) expect(sent).toContain(JSON.stringify(item))
    expect(sent).not.toContain("created_by")
    // Left out on the way out: what the turn kept is what the provider wrote.
    expect(JSON.stringify(round.replay)).toBe(kept)
  })

  test("keeps the marks earlier turns placed, the question's end and every round's note but the last, whatever the request says of caching", async () => {
    const answer = streamed(RESPONSES, reply(PIECES, completed(usage(1400, 0, 9))))
    const { http, provider } = setup([answer, answer])

    // Three rounds, since with two the only earlier note is also the latest.
    const toolRounds = [FIRST_ROUND, SECOND_ROUND, THIRD_ROUND]

    await eventsOf(provider.stream({ ...WITH_TOOLS, toolRounds, cacheTurns: false }))
    await eventsOf(provider.stream({ ...WITH_TOOLS, toolRounds }))

    const input = [
      { role: "developer", content: ASK.system },
      marked(ASK.messages[0]?.text),
      ...FIRST_ROUND.replay.items,
      ...outputsOf(FIRST_ROUND),
      marked("Two rounds are left."),
      ...SECOND_ROUND.replay.items,
      ...outputsOf(SECOND_ROUND),
      marked("One round is left."),
      ...THIRD_ROUND.replay.items,
      ...outputsOf(THIRD_ROUND),
      { role: "user", content: "No round is left: answer from what was found." }
    ]
    expect(bodiesOf(http)).toEqual([expect.objectContaining({ input }), expect.objectContaining({ input })])
  })

  test("marks the last round's note too when asked to cache the turn", async () => {
    const { http, provider } = setup([streamed(RESPONSES, reply(PIECES, completed(usage(1400, 0, 9))))])

    await eventsOf(provider.stream({ ...WITH_TOOLS, toolRounds: [FIRST_ROUND, SECOND_ROUND], cacheTurns: true }))

    expect(bodiesOf(http)).toEqual([
      expect.objectContaining({
        input: [
          { role: "developer", content: ASK.system },
          marked(ASK.messages[0]?.text),
          ...FIRST_ROUND.replay.items,
          ...outputsOf(FIRST_ROUND),
          marked("Two rounds are left."),
          ...SECOND_ROUND.replay.items,
          ...outputsOf(SECOND_ROUND),
          marked("One round is left.")
        ]
      })
    ])
  })

  test("keeps the cached context's own mark before the question's", async () => {
    const { http, provider } = setup([streamed(RESPONSES, reply(PIECES, completed(usage(1400, 0, 9))))])

    await eventsOf(provider.stream({ ...WITH_TOOLS, cachedContext: BRIEF, toolRounds: [FIRST_ROUND] }))

    expect(bodiesOf(http)).toEqual([
      expect.objectContaining({
        input: [
          { role: "developer", content: ASK.system },
          marked(BRIEF),
          marked(ASK.messages[0]?.text),
          ...FIRST_ROUND.replay.items,
          ...outputsOf(FIRST_ROUND),
          { role: "user", content: "Two rounds are left." }
        ]
      })
    ])
  })

  test("puts no mark on messages that end with the assistant's turn", async () => {
    const answer = streamed(RESPONSES, reply(PIECES, completed(usage(60, 0, 9))))
    const { http, provider } = setup([answer, answer])
    const messages: LlmRequest["messages"] = [
      { role: "user", text: "Who owns the billing migration?" },
      { role: "assistant", text: "Saoirse owns it [E2]." }
    ]

    await eventsOf(provider.stream({ ...WITH_TOOLS, messages, cacheTurns: true }))
    await eventsOf(provider.stream({ ...WITH_TOOLS, messages, toolRounds: [FIRST_ROUND] }))

    const conversation = [
      { role: "developer", content: ASK.system },
      { role: "user", content: "Who owns the billing migration?" },
      { role: "assistant", content: "Saoirse owns it [E2]." }
    ]
    expect(bodiesOf(http)).toEqual([
      expect.objectContaining({ input: conversation }),
      expect.objectContaining({
        input: [...conversation, ...FIRST_ROUND.replay.items, ...outputsOf(FIRST_ROUND), { role: "user", content: "Two rounds are left." }]
      })
    ])
  })

  test("refuses a round that another provider's turn began, as a bad request, before anything is sent", () => {
    const { http, provider } = setup([streamed(RESPONSES, reply(PIECES, completed(usage(40, 0, 9))))])

    const refusal = thrownBy(() => provider.stream({ ...WITH_TOOLS, toolRounds: [FIRST_ROUND, THEIR_ROUND] }))

    expectProviderError(refusal, { provider: "openai", failure: "bad_request" })
    expect(http.requests).toEqual([])
  })

  test("is metered as a call that reached no provider when it refuses another provider's round", async () => {
    const { runner, clock, db } = openModelBench({
      client: (_double, options) => createOpenAiProvider({ fetch: options.fetch, apiKey: options.apiKey })
    })
    const deep: RoleRequest = {
      system: ASK.system,
      messages: ASK.messages,
      maxOutputTokens: 300,
      tools: WITH_TOOLS.tools,
      toolRounds: [FIRST_ROUND, THEIR_ROUND],
      budget: "asked"
    }

    const refused = reading(runner.stream("answer.deep", deep))
    await clock.turn()
    // Long enough for a second try to have gone out, had the failure been one to try again.
    await elapse(clock, LONGEST_RETRY_MS)

    expect(await refused.ended).toMatchObject({ provider: "openai", failure: "bad_request" })
    expect(refused.events).toEqual([])
    expect(calls(db)).toMatchObject([
      {
        role: "answer.deep",
        provider: "openai",
        costUsd: 0,
        firstTokenMs: null,
        totalMs: 0,
        outcome: "error",
        errorCode: "bad_request"
      }
    ])
  })
})

describe("two rounds of calls with OpenAI", () => {
  test("sends the second and third requests with every earlier turn as it came, the message before its calls included", async () => {
    const { http } = await twoRoundsRecorded()

    const firstRound = ["reasoning", "message", "function_call", "function_call", "function_call_output", "function_call_output", "user"]
    const secondRound = ["reasoning", "message", "function_call", "function_call_output", "user"]
    expect(bodiesOf(http).map(kindsOf)).toEqual([
      ["developer", "user"],
      ["developer", "user", ...firstRound],
      ["developer", "user", ...firstRound, ...secondRound]
    ])
    // Byte for byte, each reasoning item with the seal its own finished event gave it.
    const [, second, third] = http.requests.map((request) => request.body)
    for (const item of [SEALED, PREAMBLE, SEARCH_CALL, READ_CALL]) {
      expect(second).toContain(JSON.stringify(item))
      expect(third).toContain(JSON.stringify(item))
    }
    for (const item of [SEALED_AGAIN, PREAMBLE_AGAIN, RECHECK_CALL]) expect(third).toContain(JSON.stringify(item))
  })

  test("keeps every earlier cache mark in the third request, and adds none at its end", async () => {
    const { http } = await twoRoundsRecorded()

    // The question is at place 1 and the first round's note at 8; the second round's note, at 13, ends the third request.
    expect(bodiesOf(http).map(marksOf)).toEqual([[1], [1, 8], [1, 8]])
  })

  test("asks for the same tools, choice of tool, calls side by side, sealed reasoning and every earlier turn's reasoning on every request of the run", async () => {
    const { http } = await twoRoundsRecorded()

    // With other tools or another context, a later turn would lose the cached prefix or the earlier turns' reasoning, unseen.
    const besidesInput = {
      model: "gpt-6.2-sol",
      input: expect.any(Array),
      reasoning: { effort: "low", context: "all_turns" },
      max_output_tokens: 300,
      tools: SENT_TOOLS,
      tool_choice: "auto",
      parallel_tool_calls: true,
      include: ["reasoning.encrypted_content"],
      prompt_cache_options: { mode: "explicit" },
      store: false,
      stream: true
    }
    expect(bodiesOf(http)).toEqual([besidesInput, besidesInput, besidesInput])
  })

  test("replays from its recording to the same events, each later request made from a replayed end finding its line", async () => {
    const { lines, turns } = await twoRoundsRecorded()

    const replayed = await inTwoRounds(replaying(lines, "openai"))

    expect(lines).toHaveLength(3)
    expect(turns.map((events) => events.map((event) => event.type))).toEqual([
      ["text", "text", "tool_call", "tool_call", "end"],
      ["text", "text", "tool_call", "end"],
      ["text", "text", "end"]
    ])
    expect(replayed).toStrictEqual(turns)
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

describe("the models OpenAI lists", () => {
  test("are the provider's list in order, named by their ids, of no kind it says, and retiring once it names a day to shut down", async () => {
    const { provider } = setup([answeredGet(MODELS, 200, modelsPage(LISTED_MODELS))])

    const models = await provider.listModels(new AbortController().signal)

    expect(models).toEqual([
      { id: "made-up-wombat-2", name: "made-up-wombat-2", kind: null, deprecated: true },
      { id: "made-up-quoll-mini", name: "made-up-quoll-mini", kind: null, deprecated: false },
      { id: "text-embedding-made-up", name: "text-embedding-made-up", kind: null, deprecated: false }
    ])
  })

  test("are asked for in one GET with no body, which carries the key as a bearer token", async () => {
    const { http, provider } = setup([answeredGet(MODELS, 200, modelsPage(LISTED_MODELS))])

    await provider.listModels(new AbortController().signal)

    expect(http.requests.map(({ method, url, body }) => [method, url, body])).toEqual([["GET", MODELS, ""]])
    expect(http.requests[0]?.headers.authorization).toBe(`Bearer ${API_KEY}`)
  })

  test("leave out an item without an id and one whose id is no text, and keep the rest", async () => {
    const items = [
      without(listedModel("made-up-wombat-2"), "id"),
      listedModel("made-up-quoll-mini"),
      { ...listedModel("made-up-numbat"), id: 7 }
    ]
    const { provider } = setup([answeredGet(MODELS, 200, modelsPage(items))])

    const models = await provider.listModels(new AbortController().signal)

    expect(models).toEqual([{ id: "made-up-quoll-mini", name: "made-up-quoll-mini", kind: null, deprecated: false }])
  })

  test.each([
    [401, "invalid_api_key", "auth"],
    [403, "unsupported_country_region_territory", "auth"],
    [500, "server_error", "unavailable"]
  ] as const)(
    "fail as a reply does when the provider answers with status %i and the code %s: as %s, with the status",
    async (status, code, failure) => {
      const { http, provider } = setup([answeredGet(MODELS, status, errorBody(code))])

      const error = await failureOf(provider.listModels(new AbortController().signal))

      expectProviderError(error, { provider: "openai", failure, status })
      expect(http.requests).toHaveLength(1)
    }
  )

  test("fail as rate limited, with the wait the provider asked for", async () => {
    const { provider } = setup([answeredGet(MODELS, 429, errorBody("rate_limit_exceeded", "rate_limit_error"), { "retry-after": "2" })])

    const error = await failureOf(provider.listModels(new AbortController().signal))

    expectProviderError(error, { provider: "openai", failure: "rate_limited", status: 429, retryAfterMs: 2_000 })
  })

  test.each<[told: string, answer: RecordedExchange]>([
    [
      "a body that is no JSON",
      {
        request: { method: "GET", url: MODELS },
        response: { status: 200, headers: { "content-type": "application/json" }, body: '{"object": "list", "data": [' }
      }
    ],
    ["data that is no list", answeredGet(MODELS, 200, modelsPage(listedModel("made-up-wombat-2")))]
  ])("fail as unavailable when the provider answers with %s", async (_told, answer) => {
    const { provider } = setup([answer])

    const error = await failureOf(provider.listModels(new AbortController().signal))

    expectProviderError(error, { provider: "openai", failure: "unavailable" })
  })

  test("reach no one when the listing's signal had aborted before it began, and are told as cancelled", async () => {
    const { http, provider } = setup([answeredGet(MODELS, 200, modelsPage(LISTED_MODELS))])

    const error = await failureOf(provider.listModels(AbortSignal.abort()))

    expectProviderError(error, { provider: "openai", failure: "cancelled" })
    expect(http.requests).toEqual([])
  })

  test("are told as cancelled when the listing is called off before the provider has answered", async () => {
    const listed = answeredGet(MODELS, 200, modelsPage(LISTED_MODELS))
    const { clock, http, provider } = setup([{ ...listed, response: { ...listed.response, afterMs: 1_000 } }])
    const caller = new AbortController()

    const listing = failureOf(provider.listModels(caller.signal))
    await clock.turn()
    caller.abort()

    expectProviderError(await listing, { provider: "openai", failure: "cancelled" })
    expect(http.requests).toHaveLength(1)
  })

  test("hold nothing of the key or of a model's id, and neither does the log", async () => {
    const { logger, provider } = setup([
      answeredGet(MODELS, 200, modelsPage(LISTED_MODELS)),
      answeredGet(MODELS, 401, errorBody("invalid_api_key"))
    ])

    await provider.listModels(new AbortController().signal)
    const error = await failureOf(provider.listModels(new AbortController().signal))

    const told = JSON.stringify([error, error instanceof Error ? [error.message, error.stack, String(error.cause)] : error])
    for (const content of LISTED_CONTENT) expect(told).not.toContain(content)
    logger.assertNoContent(LISTED_CONTENT)
  })

  test("are asked of the address the adapter was given in place of OpenAI's own", async () => {
    const proxied = "https://models.example.com/relay/v1/models"
    const bench = benchFor(["models.example.com"], [answeredGet(proxied, 200, modelsPage(LISTED_MODELS))])
    const provider = createOpenAiProvider({ fetch: bench.http.fetch, apiKey: API_KEY, baseUrl: "https://models.example.com/relay/v1" })

    await provider.listModels(new AbortController().signal)

    expect(bench.http.requests.map((request) => request.url)).toEqual([proxied])
  })

  test("are asked for once when the provider fails the listing, and never again", async () => {
    const { http, provider } = setup([
      answeredGet(MODELS, 503, errorBody("server_is_overloaded", "service_unavailable_error")),
      answeredGet(MODELS, 200, modelsPage(LISTED_MODELS))
    ])

    await failureOf(provider.listModels(new AbortController().signal))

    expect(http.requests.map((request) => request.headers["x-stainless-retry-count"])).toEqual(["0"])
    expect(() => http.assertAllUsed()).toThrow("1 recordings were never requested")
  })

  test("are asked through the fetch the adapter was handed: with OpenAI's host not on the allow-list, nothing is sent", async () => {
    const bench = benchFor([], [answeredGet(MODELS, 200, modelsPage(LISTED_MODELS))])
    const provider = createOpenAiProvider({ fetch: bench.http.fetch, apiKey: API_KEY })

    const error = await failureOf(provider.listModels(new AbortController().signal))

    expectProviderError(error, { provider: "openai", failure: "unavailable" })
    expect(bench.http.requests).toEqual([])
    expect(bench.logger.records).toEqual([{ level: "warn", scope: "http", event: "refused", fields: { host: "api.openai.com" } }])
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
