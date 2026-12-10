// Shapes checked on 2026-12-04 against OpenAI's API documentation, and again on 2026-12-06 against the types of the
// openai SDK, version 7.71.0; those of tools, of turns of calls and of the list of models were written from the same types on 2026-12-08.
import { APIError, APIUserAbortError, OpenAI } from "openai"
import { z } from "zod"
import type { Fetch } from "../platform/http"
import { withOwnHeaders } from "./ownHeaders"
import {
  type EmbeddingProvider,
  type EmbedRequest,
  type ListedModel,
  type LlmEvent,
  type LlmMessage,
  type LlmProvider,
  type LlmRequest,
  type LlmToolCall,
  type LlmToolRound,
  ProviderError,
  type ProviderFailure
} from "./types"

export interface OpenAiProviderOptions {
  /** The Http seam's fetch: the only way the SDK is given to reach the network. */
  fetch: Fetch
  apiKey: string
  /** Where the API is served, in place of https://api.openai.com/v1. */
  baseUrl?: string
}

type InputMessage = OpenAI.Responses.EasyInputMessage
type InputItem = OpenAI.Responses.ResponseInputItem
type FinalEventType = "response.completed" | "response.incomplete" | "response.failed"

/** An item of a reply's output once it is finished: its place, the item as it came, and the call it is, when it is one. */
interface Finished {
  place: number
  item: unknown
  call?: LlmToolCall
}

const NAME = "openai"
const DEFAULT_BASE_URL = "https://api.openai.com/v1"
// Every call here sends JSON and is answered in it, a stream's events too.
const JSON_TYPE = "application/json"
// The SDK cannot be told to set no timer of its own, so it is given the longest one a timer can hold.
const LONGEST_TIMER_MS = 2 ** 31 - 1
// The models that take the effort `none`. The provider rejects a request that asks any other model for it.
const TAKES_NONE: ReadonlySet<string> = new Set(["gpt-6-luna"])
// The codes under which the provider turns a request down for what it asks or holds, whatever status they arrive with.
const REFUSAL_CODES: ReadonlySet<string> = new Set([
  "invalid_prompt",
  "bio_policy",
  "misalignment_policy_violation",
  "image_content_policy_violation"
])

// The codes that say the request itself is at fault, an image in it above all: sent again, it would fail the same way.
const REQUEST_CODES: ReadonlySet<string> = new Set([
  "data_residency_mismatch",
  "invalid_image",
  "invalid_image_format",
  "invalid_base64_image",
  "invalid_image_url",
  "invalid_image_mode",
  "image_too_large",
  "image_too_small",
  "image_parse_error",
  "image_file_too_large",
  "image_file_not_found",
  "unsupported_image_media_type",
  "empty_image_file"
])

const TEXT_SCHEMA = z.string()
// Only the place and the type of a finished item are read: the item itself is kept whole, to go back as it came.
const OUTPUT_ITEM_SCHEMA = z.object({ output_index: z.int().nonnegative(), item: z.object({ type: z.string() }) })
const FUNCTION_CALL_SCHEMA = z.object({ call_id: z.string(), name: z.string(), arguments: z.string() })
const COUNT_SCHEMA = z.int().nonnegative()
// What is read of the response an ending event carries. Its count may be missing: the provider's example of an unfinished reply has none.
const FINAL_RESPONSE_SCHEMA = z.object({
  usage: z
    .object({
      input_tokens: COUNT_SCHEMA,
      input_tokens_details: z.object({ cached_tokens: COUNT_SCHEMA, cache_write_tokens: COUNT_SCHEMA.nullish() }).nullish(),
      output_tokens: COUNT_SCHEMA
    })
    .nullish(),
  incomplete_details: z.object({ reason: z.string().nullish() }).nullish(),
  error: z.object({ code: z.string().nullish() }).nullish()
})
const EMBEDDINGS_SCHEMA = z.object({
  data: z.array(z.object({ index: COUNT_SCHEMA, embedding: z.array(z.number()) })),
  usage: z.object({ prompt_tokens: COUNT_SCHEMA })
})
// A list of models is read item by item: one that cannot be read is left out, and the others are still listed.
const LISTED_SCHEMA = z.array(z.unknown())
const LISTED_MODEL_SCHEMA = z.object({ id: z.string(), shutdown_date: z.string().nullish() })
// No caller could keep to a wait of more than a day, and a number too long to hold is no time at all: such a header is taken as none.
const LONGEST_WAIT_SECONDS = 24 * 60 * 60
const SECONDS_SCHEMA = z
  .string()
  .regex(/^\d+(\.\d+)?$/)
  .transform(Number)
  .pipe(z.number().max(LONGEST_WAIT_SECONDS))

/** OpenAI as a provider of replies and of embeddings. It sends each call once and sets no time limit: the model runner owns both. */
export function createOpenAiProvider({
  fetch,
  apiKey,
  baseUrl = DEFAULT_BASE_URL
}: OpenAiProviderOptions): LlmProvider & EmbeddingProvider {
  const client = new OpenAI({
    apiKey,
    baseURL: baseUrl,
    fetch: withOwnHeaders(fetch, { accept: JSON_TYPE, authorization: `Bearer ${apiKey}`, "content-type": JSON_TYPE }),
    maxRetries: 0,
    timeout: LONGEST_TIMER_MS,
    // The SDK's own log goes to the console and can hold what was asked and answered; its level would else come from the environment.
    logLevel: "off",
    // Left out, each of these is read from the environment of the core's process.
    organization: null,
    project: null,
    adminAPIKey: null,
    webhookSecret: null
  })
  return {
    name: NAME,
    stream(request) {
      // A turn another provider began cannot be gone on from here: the request is refused before anything is sent.
      if (request.toolRounds?.some(({ replay }) => replay.provider !== NAME)) throw new ProviderError(NAME, "bad_request")
      return streamReply(client, request)
    },
    embed: (request) => embed(client, request),
    listModels: (signal) => listModels(client, signal)
  }
}

async function* streamReply(client: OpenAI, request: LlmRequest): AsyncGenerator<LlmEvent> {
  const { signal } = request
  // A reply to a request without tools can hold no call, so its finished items are not read: none of them can then fail it.
  const finished: Finished[] | undefined = request.tools === undefined ? undefined : []
  let end: LlmEvent | undefined
  try {
    for await (const event of await client.responses.create(responsesBody(request), { signal })) {
      // The stream is read to its close, which leaves the connection fit for the next call; nothing after the reply's end counts.
      if (end !== undefined) continue
      if (signal?.aborted) throw new ProviderError(NAME, "cancelled")
      if (event.type === "response.output_text.delta") {
        yield { type: "text", text: TEXT_SCHEMA.parse(event.delta) }
      } else if (event.type === "response.output_item.done" && finished !== undefined) {
        const item = finishedItem(event)
        finished.push(item)
        if (item.call !== undefined) yield { type: "tool_call", call: item.call }
      } else if (event.type === "response.refusal.delta" || event.type === "response.refusal.done") {
        throw new ProviderError(NAME, "refused")
      } else if (event.type === "response.completed" || event.type === "response.incomplete" || event.type === "response.failed") {
        end = endOf(event.type, event.response, finished)
      }
    }
  } catch (err) {
    // Once the reply has ended, whatever the connection does next changes nothing of it.
    if (end === undefined) throw toProviderError(err, signal)
  }
  // A stream that closes before it has said how the reply ended was cut off: by the caller, or else on the provider's side.
  if (end === undefined) throw new ProviderError(NAME, signal?.aborted ? "cancelled" : "unavailable")
  yield end
}

function responsesBody(request: LlmRequest): OpenAI.Responses.ResponseCreateParamsStreaming {
  const { model, system, cachedContext, messages, effort, maxOutputTokens, jsonSchema } = request
  const { tools, toolChoice, toolRounds = [], cacheTurns } = request
  // No effort below `low` is one every model takes, so a model that is not known to take `none` is asked for that.
  const reasoningEffort = effort === "none" && !TAKES_NONE.has(model) ? "low" : effort
  // The ends earlier turns of a run marked, the question's and each round's note but the last, are marked again, or the provider
  // would not look for what it cached there. This request's own end is marked only when the next is to read it.
  const markedQuestion = toolRounds.length > 0 || cacheTurns === true
  const last = messages.length - 1
  return {
    model,
    // The instructions lead the input as a message: the newest models read the `instructions` field last, and never from their cache.
    input: [
      { role: "developer", content: system },
      ...(cachedContext === undefined ? [] : [cachedInput(cachedContext)]),
      // A mark in the assistant's turn has not been tried with the provider, so only a question of the user's is marked.
      ...messages.map((message, place) => inputMessage(message, markedQuestion && place === last && message.role === "user")),
      ...toolRounds.flatMap((round, place) => roundInput(round, place < toolRounds.length - 1 || cacheTurns === true))
    ],
    // Left to the model, the note after a round may end the turn for reasoning, and every earlier round's would be dropped without a sign.
    reasoning: tools === undefined ? { effort: reasoningEffort } : { effort: reasoningEffort, context: "all_turns" },
    max_output_tokens: maxOutputTokens,
    ...(jsonSchema === undefined
      ? {}
      : { text: { format: { type: "json_schema", name: jsonSchema.name, schema: jsonSchema.schema, strict: true } } }),
    ...(tools === undefined
      ? {}
      : {
          tools: tools.map(({ name, description, inputSchema }) => ({
            type: "function",
            name,
            description,
            parameters: inputSchema,
            strict: true
          })),
          tool_choice: toolChoice ?? "auto",
          parallel_tool_calls: true,
          // No reply is kept to go on from (`store` is false), so a turn's reasoning comes back sealed, to go back with the turn.
          include: ["reasoning.encrypted_content"]
        }),
    // Only the input up to a mark is cached. Left to itself, the provider writes every whole prompt to its cache at a higher
    // price, and a prompt that ends differently each time is never read back from there.
    prompt_cache_options: { mode: "explicit" },
    // Nothing reads a reply back from the provider, which would else keep it and its prompt for thirty days or more.
    store: false,
    stream: true
  }
}

/**
 * The cached context as an input of its own, marked as the end of what the provider is to keep for later calls.
 * It holds what people wrote, not what Kuroko instructs, so it is sent with a user's standing and never a developer's.
 */
function cachedInput(text: string): InputMessage {
  return { role: "user", content: [{ type: "input_text", text, prompt_cache_breakpoint: { mode: "explicit" } }] }
}

/** A message as an input, its last part marked as the end of what the provider is to keep for later calls when `marked`. */
function inputMessage({ role, text, images = [] }: LlmMessage, marked: boolean): InputMessage {
  if (images.length === 0 && !marked) return { role, content: text }
  // A mark ends the prefix it is put on: on the text, it would leave the images out of what is cached.
  const mark = marked ? { prompt_cache_breakpoint: { mode: "explicit" as const } } : {}
  return {
    role,
    content: [
      { type: "input_text", text, ...(images.length === 0 ? mark : {}) },
      ...images.map(({ mediaType, base64 }, place) => ({
        type: "input_image" as const,
        image_url: `data:${mediaType};base64,${base64}`,
        detail: "auto" as const,
        ...(place === images.length - 1 ? mark : {})
      }))
    ]
  }
}

/** A round of calls as the provider takes it back: its turn's items as they came, an output for each call, then the note. */
function roundInput({ replay, results, note }: LlmToolRound, marked: boolean): InputItem[] {
  return [
    // They are this adapter's own output items, which the provider takes back as input.
    ...(replay.items.map(withoutCreatedBy) as InputItem[]),
    ...results.map(({ callId, text }): InputItem => ({ type: "function_call_output", call_id: callId, output: text })),
    { role: "user", content: marked ? [{ type: "input_text", text: note, prompt_cache_breakpoint: { mode: "explicit" } }] : note }
  ]
}

/** An output item as it goes back: as it came, less the `created_by` that the provider writes on output only. */
function withoutCreatedBy(item: unknown): unknown {
  if (typeof item !== "object" || item === null || !("created_by" in item)) return item
  const { created_by: _createdBy, ...rest } = item
  return rest
}

/** A finished item of a reply's output, kept as it came at its place, and the call it is when the model asked for one. */
function finishedItem(event: OpenAI.Responses.ResponseOutputItemDoneEvent): Finished {
  const { output_index: place, item } = OUTPUT_ITEM_SCHEMA.parse(event)
  // The event's own item is what goes back to the provider: zod's copy leaves out every member the schema does not name.
  if (item.type !== "function_call") return { place, item: event.item }
  const { call_id: id, name, arguments: text } = FUNCTION_CALL_SCHEMA.parse(event.item)
  const input = inputOf(text)
  return { place, item: event.item, call: input === undefined ? { id, name } : { id, name, input } }
}

/** A call's input: its arguments as JSON, or undefined, which no JSON text gives, when they are not JSON. */
function inputOf(text: string): unknown {
  try {
    return JSON.parse(text)
  } catch {
    // The call is still told, without an input: the provider wants an answer to every call it made, a failed one's too.
    return undefined
  }
}

/**
 * The end event for a stream's last response, with every finished item of a turn that asked for calls; throws for a reply that
 * failed, was refused, or was cut short for no known reason, and for a turn whose items leave a place empty or fill one twice.
 */
function endOf(type: FinalEventType, response: unknown, finished: Finished[] | undefined): LlmEvent {
  const { usage: counted, incomplete_details: incomplete, error } = FINAL_RESPONSE_SCHEMA.parse(response)
  // No count is not a count of nothing: a reply the provider did not count is told as such, and its cost is then not known.
  const usage =
    counted === null || counted === undefined
      ? null
      : {
          inputTokens: counted.input_tokens,
          cachedInputTokens: counted.input_tokens_details?.cached_tokens ?? 0,
          cacheWriteTokens: counted.input_tokens_details?.cache_write_tokens ?? 0,
          outputTokens: counted.output_tokens
        }
  // A reply that failed, was refused or was cut short goes with the provider's count of it, when it gave one, to be priced by it.
  const spent = usage === null ? undefined : { usage, billed: true }
  const failed = (failure: ProviderFailure): ProviderError => new ProviderError(NAME, failure, undefined, undefined, spent)
  if (type === "response.failed") throw failed(failureOf(undefined, error?.code))
  if (type === "response.incomplete" && incomplete?.reason === "content_filter") throw failed("refused")
  if (type === "response.incomplete" && incomplete?.reason !== "max_output_tokens") throw failed("unavailable")
  if (type === "response.completed" && finished?.some(({ call }) => call !== undefined)) {
    const items = finished.toSorted((first, second) => first.place - second.place)
    // A turn goes back whole or not at all: with a place left empty or filled twice, no later request could go on from it.
    if (items.some(({ place }, position) => place !== position)) throw failed("unavailable")
    return { type: "end", usage, stop: "tool_calls", replay: { provider: NAME, items: items.map(({ item }) => item) } }
  }
  return { type: "end", usage, stop: type === "response.completed" ? "complete" : "length" }
}

async function embed(
  client: OpenAI,
  { model, dimensions, texts, signal }: EmbedRequest
): Promise<{ vectors: Float32Array[]; inputTokens: number }> {
  try {
    // A stored text and a question are embedded alike here, so what the request is for changes nothing.
    const response = EMBEDDINGS_SCHEMA.parse(await client.embeddings.create({ model, input: texts, dimensions }, { signal }))
    const rows = response.data.toSorted((first, second) => first.index - second.index)
    const whole =
      rows.length === texts.length && rows.every((row, position) => row.index === position && row.embedding.length === dimensions)
    if (!whole) throw new ProviderError(NAME, "unavailable")
    return { vectors: rows.map((row) => unitVector(row.embedding)), inputTokens: response.usage.prompt_tokens }
  } catch (err) {
    throw toProviderError(err, signal)
  }
}

/** The vector scaled to length 1: callers are promised unit length, and it is made so here instead of taken on trust. */
function unitVector(values: number[]): Float32Array {
  const length = Math.sqrt(values.reduce((sum, value) => sum + value * value, 0))
  // A vector with no length points nowhere, and one that is not a number throughout cannot be compared with any other.
  if (!(length > 0 && Number.isFinite(length))) throw new ProviderError(NAME, "unavailable")
  return Float32Array.from(values, (value) => value / length)
}

/**
 * The models the key may use, in the provider's order. The list names each by its id alone and says nothing of what it
 * serves; a model the provider has named a day to shut down is one it is retiring.
 */
async function listModels(client: OpenAI, signal: AbortSignal): Promise<ListedModel[]> {
  try {
    const { data } = await client.models.list({ signal })
    return LISTED_SCHEMA.parse(data).flatMap((item): ListedModel[] => {
      const model = LISTED_MODEL_SCHEMA.safeParse(item)
      if (!model.success) return []
      const { id, shutdown_date: shutdownDate } = model.data
      return [{ id, name: id, kind: null, deprecated: Boolean(shutdownDate) }]
    })
  } catch (err) {
    throw toProviderError(err, signal)
  }
}

/** The failure a caller is told of: its kind, its status and the wait the provider asked for, and nothing of what was sent or said. */
function toProviderError(err: unknown, signal: AbortSignal | undefined): ProviderError {
  if (err instanceof ProviderError) return err
  if (signal?.aborted || err instanceof APIUserAbortError) return new ProviderError(NAME, "cancelled")
  // A connection that drops and a reply that cannot be read are no error of the SDK's own: either way the call was not served.
  if (!(err instanceof APIError)) return new ProviderError(NAME, "unavailable")
  return new ProviderError(NAME, failureOf(err.status, err.code), err.status, retryAfterMs(err.headers))
}

/** The kind of a failure the provider reported: by its status, or by its code alone when it came inside a stream that had begun. */
function failureOf(status: number | undefined, code: string | null | undefined): ProviderFailure {
  if (typeof code === "string" && REFUSAL_CODES.has(code)) return "refused"
  if (status === 401 || status === 403) return "auth"
  if (status === 429 || code === "rate_limit_exceeded") return "rate_limited"
  // With no status, only a code that is known to blame the request does: any other is taken as the provider's own trouble.
  if (status === undefined) return typeof code === "string" && REQUEST_CODES.has(code) ? "bad_request" : "unavailable"
  return status < 500 ? "bad_request" : "unavailable"
}

/** The wait the provider asked for, when it gave one in seconds; a date would take a clock to read, and an adapter has none. */
function retryAfterMs(headers: Headers | undefined): number | undefined {
  const seconds = SECONDS_SCHEMA.safeParse(headers?.get("retry-after"))
  return seconds.success ? Math.round(seconds.data * 1000) : undefined
}
