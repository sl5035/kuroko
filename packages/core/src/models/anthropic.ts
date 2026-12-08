// Shapes checked on 2026-12-04 against Anthropic's API documentation and the types of @anthropic-ai/sdk, version 1.17.0;
// those of the list of models were written from the same types on 2026-12-08.
import { Anthropic, APIError, APIUserAbortError } from "@anthropic-ai/sdk"
import { z } from "zod"
import type { Fetch } from "../platform/http"
import { withOwnHeaders } from "./ownHeaders"
import {
  asksForTools,
  type ListedModel,
  type LlmEvent,
  type LlmImage,
  type LlmMessage,
  type LlmProvider,
  type LlmRequest,
  ProviderError,
  type ProviderFailure
} from "./types"

export interface AnthropicProviderOptions {
  /** The Http seam's fetch: the only way the SDK is given to reach the network. */
  fetch: Fetch
  apiKey: string
  /** Where the API is served, in place of https://api.anthropic.com. */
  baseUrl?: string
}

/** The tokens a reply has been counted so far, as the provider splits them. */
interface Counted {
  input: number
  cacheWritten: number
  cacheRead: number
  output: number
}

/** Why a reply stopped, in the provider's words: the reason, and for a refusal the policy it was refused under. */
interface Stopped {
  reason?: string | null
  category?: string | null
}

const NAME = "anthropic"
const DEFAULT_BASE_URL = "https://api.anthropic.com"
// The version of the API the shapes here were checked against, which is the one the SDK speaks.
const API_VERSION = "2026-10-21"
// Every call here sends JSON and is answered in it, a stream's events too.
const JSON_TYPE = "application/json"
// The SDK cannot be told to set no timer of its own, so it is given the longest one a timer can hold.
const LONGEST_TIMER_MS = 2 ** 31 - 1
const NOTHING_COUNTED: Counted = { input: 0, cacheWritten: 0, cacheRead: 0, output: 0 }
// The most models the provider lists on a page. A listing asks for that one page, whatever it says of more.
const LISTED_AT_ONCE = 1_000
// The policies under which the provider bills a refusal that came before it wrote anything, as its documentation listed them on 2026-12-05.
const BILLED_UNWRITTEN: ReadonlySet<string> = new Set(["bio", "frontier_llm", "reasoning_extraction"])
// How each model is told not to think before it answers. A model that is not listed cannot be told so, or not in a way known here.
const THINKING_OFF: ReadonlyMap<string, Anthropic.ThinkingConfigParam> = new Map([
  ["claude-haiku-5-5", { type: "disabled" }],
  ["claude-sonnet-5-5", { type: "between_tools" }]
])
// Why a reply that was not refused stopped, in the provider's words and in the core's.
const STOPS: ReadonlyMap<string, "complete" | "length"> = new Map([
  ["end_turn", "complete"],
  ["max_tokens", "length"],
  ["model_context_window_exceeded", "length"]
])

// The types of error that blame the request or the key, with the kind of failure the status of each would give it.
const BLAMED_ON_THE_CALL: ReadonlyMap<string, ProviderFailure> = new Map([
  ["authentication_error", "auth"],
  ["permission_error", "auth"],
  ["invalid_request_error", "bad_request"],
  ["billing_error", "bad_request"],
  ["not_found_error", "bad_request"],
  ["request_too_large", "bad_request"]
])

const TEXT_SCHEMA = z.string()
const COUNT_SCHEMA = z.int().nonnegative()
// The counts an event carries. Each is a total so far, and an event leaves out the ones it has nothing new to say of.
const USAGE_SCHEMA = z.object({
  input_tokens: COUNT_SCHEMA.nullish(),
  cache_creation_input_tokens: COUNT_SCHEMA.nullish(),
  cache_read_input_tokens: COUNT_SCHEMA.nullish(),
  output_tokens: COUNT_SCHEMA.nullish()
})
const MESSAGE_START_SCHEMA = z.object({ message: z.object({ usage: USAGE_SCHEMA }) })
const MESSAGE_DELTA_SCHEMA = z.object({
  delta: z.object({ stop_reason: z.string().nullish(), stop_details: z.object({ category: z.string().nullish() }).nullish() }),
  usage: USAGE_SCHEMA
})
// A list of models is read item by item: one that cannot be read is left out, and the others are still listed.
const LISTED_SCHEMA = z.array(z.unknown())
const LISTED_MODEL_SCHEMA = z.object({ id: z.string(), display_name: z.string().nullish(), lifecycle: z.string().nullish() })
// No caller could keep to a wait of more than a day, and a number too long to hold is no time at all: such a header is taken as none.
const LONGEST_WAIT_SECONDS = 24 * 60 * 60
const SECONDS_SCHEMA = z
  .string()
  .regex(/^\d+(\.\d+)?$/)
  .transform(Number)
  .pipe(z.number().max(LONGEST_WAIT_SECONDS))

/** Anthropic as a provider of replies. It sends each call once and sets no time limit: the model runner owns both. */
export function createAnthropicProvider({ fetch, apiKey, baseUrl = DEFAULT_BASE_URL }: AnthropicProviderOptions): LlmProvider {
  const client = new Anthropic({
    apiKey,
    baseURL: baseUrl,
    fetch: withOwnHeaders(fetch, {
      accept: JSON_TYPE,
      "anthropic-version": API_VERSION,
      authorization: `Bearer ${apiKey}`,
      "content-type": JSON_TYPE
    }),
    maxRetries: 0,
    timeout: LONGEST_TIMER_MS,
    // The SDK's own log goes to the console and can hold what was asked and answered; its level would else come from the environment.
    logLevel: "off",
    // Left out, the SDK reads the environment for whether to trace its calls, and for a key that no call here uses.
    openTelemetry: false,
    webhookKey: null
  })
  return {
    name: NAME,
    stream(request) {
      // Tools wait for this adapter's first run against its provider: a request that asks for them is refused, and nothing is sent.
      if (asksForTools(request)) throw new ProviderError(NAME, "bad_request")
      return streamReply(client, request)
    },
    listModels: (signal) => listModels(client, signal)
  }
}

async function* streamReply(client: Anthropic, request: LlmRequest): AsyncGenerator<LlmEvent> {
  const { signal } = request
  let counted: Counted | undefined
  let stopped: Stopped = {}
  let end: LlmEvent | undefined
  try {
    for await (const event of await client.messages.create(messagesBody(request), { signal })) {
      // The stream is read to its close, which leaves the connection fit for the next call; nothing after the reply's end counts.
      if (end !== undefined) continue
      if (signal?.aborted) throw new ProviderError(NAME, "cancelled")
      if (event.type === "content_block_delta" && event.delta.type === "text_delta") {
        yield { type: "text", text: TEXT_SCHEMA.parse(event.delta.text) }
      } else if (event.type === "message_start") {
        counted = countedWith(counted, MESSAGE_START_SCHEMA.parse(event).message.usage)
      } else if (event.type === "message_delta") {
        const { delta, usage } = MESSAGE_DELTA_SCHEMA.parse(event)
        counted = countedWith(counted, usage)
        stopped = { reason: delta.stop_reason, category: delta.stop_details?.category }
      } else if (event.type === "message_stop") {
        end = endOf(counted, stopped)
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

function messagesBody(request: LlmRequest): Anthropic.MessageCreateParamsStreaming {
  const { model, system, cachedContext, messages, effort, maxOutputTokens, jsonSchema } = request
  const thinking = effort === "none" ? THINKING_OFF.get(model) : undefined
  return {
    model,
    max_tokens: maxOutputTokens,
    system,
    messages: withCachedContext(messages.map(messageParam), cachedContext),
    output_config: {
      // The provider has no effort below low: a model that cannot be told to stop thinking is at least told to think least.
      effort: effort === "none" ? "low" : effort,
      ...(jsonSchema === undefined ? {} : { format: { type: "json_schema", schema: jsonSchema.schema } })
    },
    ...(thinking === undefined ? {} : { thinking }),
    stream: true
  }
}

/**
 * The messages with the cached context as the first thing the user says, marked as the end of what the provider is to keep.
 * It holds what people wrote, not what Kuroko instructs, so it is sent with a user's standing and never as system text.
 */
function withCachedContext(messages: Anthropic.MessageParam[], cachedContext: string | undefined): Anthropic.MessageParam[] {
  if (cachedContext === undefined) return messages
  const [first, ...later] = messages
  // A conversation that opens with another's turn is given one of the user's, for the context alone.
  if (first?.role !== "user") return [{ role: "user", content: [cachedBlock(cachedContext)] }, ...messages]
  const said = typeof first.content === "string" ? [{ type: "text" as const, text: first.content }] : first.content
  return [{ role: "user", content: [cachedBlock(cachedContext), ...said] }, ...later]
}

/** The cached context as the block that ends what the provider is to keep: the instructions before it are kept with it. */
function cachedBlock(text: string): Anthropic.TextBlockParam {
  // An hour, so that the entry outlasts the gaps between a meeting's questions: left at five minutes it would be written anew each time.
  return { type: "text", text, cache_control: { type: "ephemeral", ttl: "1h" } }
}

function messageParam({ role, text, images = [] }: LlmMessage): Anthropic.MessageParam {
  if (images.length === 0) return { role, content: text }
  // The provider reads a picture best when it comes before the words about it.
  return { role, content: [...images.map(imageBlock), { type: "text", text }] }
}

function imageBlock({ mediaType, base64 }: LlmImage): Anthropic.ImageBlockParam {
  return { type: "image", source: { type: "base64", media_type: mediaType, data: base64 } }
}

/**
 * The count with an event's totals put in place of the ones it had. An event that counts nothing leaves the count as
 * it was: none at all, when no event before it gave one.
 */
function countedWith(counted: Counted | undefined, usage: z.infer<typeof USAGE_SCHEMA>): Counted | undefined {
  if (Object.values(usage).every((count) => count === null || count === undefined)) return counted
  const before = counted ?? NOTHING_COUNTED
  return {
    input: usage.input_tokens ?? before.input,
    cacheWritten: usage.cache_creation_input_tokens ?? before.cacheWritten,
    cacheRead: usage.cache_read_input_tokens ?? before.cacheRead,
    output: usage.output_tokens ?? before.output
  }
}

/** The end event of a reply that stopped for this reason; throws for one that was refused, or that stopped for no reason known here. */
function endOf(counted: Counted | undefined, { reason, category }: Stopped): LlmEvent {
  // The provider counts what it read from its cache, and what it wrote there, apart from the rest of the input. No count
  // is not a count of nothing: a reply no event counted is told as such, and its cost is then not known.
  const usage =
    counted === undefined
      ? null
      : {
          inputTokens: counted.input + counted.cacheWritten + counted.cacheRead,
          cachedInputTokens: counted.cacheRead,
          cacheWriteTokens: counted.cacheWritten,
          outputTokens: counted.output
        }
  const stop = STOPS.get(reason ?? "")
  if (stop !== undefined) return { type: "end", usage, stop }
  // A refusal is billed like any reply once it had written something; before that, only under some policies.
  const billed = reason !== "refusal" || (counted?.output ?? 0) > 0 || BILLED_UNWRITTEN.has(category ?? "")
  const spent = usage === null ? undefined : { usage, billed }
  throw new ProviderError(NAME, reason === "refusal" ? "refused" : "unavailable", undefined, undefined, spent)
}

/**
 * The models the key may use, in the provider's order, each under its display name. Every one answers, since the provider
 * has no embedding model; one it has retired is left out, since a call to it fails.
 */
async function listModels(client: Anthropic, signal: AbortSignal): Promise<ListedModel[]> {
  try {
    const { data } = await client.models.list({ limit: LISTED_AT_ONCE }, { signal })
    return LISTED_SCHEMA.parse(data).flatMap((item): ListedModel[] => {
      const model = LISTED_MODEL_SCHEMA.safeParse(item)
      if (!model.success || model.data.lifecycle === "retired") return []
      const { id, display_name: displayName, lifecycle } = model.data
      const name = displayName?.trim() ?? ""
      return [{ id, name: name === "" ? id : name, kind: "answer", deprecated: lifecycle === "deprecated" }]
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
  return new ProviderError(NAME, failureOf(err.status, err.type), err.status, retryAfterMs(err.headers))
}

/** The kind of a failure the provider reported: by its status, or by its type alone when it came inside a stream that had begun. */
function failureOf(status: number | undefined, type: string | null): ProviderFailure {
  if (status === 401 || status === 403) return "auth"
  if (status === 429 || type === "rate_limit_error") return "rate_limited"
  // With no status, only a type that is known to blame the call does: any other is taken as the provider's own trouble.
  if (status === undefined) return BLAMED_ON_THE_CALL.get(type ?? "") ?? "unavailable"
  return status < 500 ? "bad_request" : "unavailable"
}

/** The wait the provider asked for, when it gave one in seconds; a date would take a clock to read, and an adapter has none. */
function retryAfterMs(headers: Headers | undefined): number | undefined {
  const seconds = SECONDS_SCHEMA.safeParse(headers?.get("retry-after"))
  return seconds.success ? Math.round(seconds.data * 1000) : undefined
}
