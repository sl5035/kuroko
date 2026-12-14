import { KurokoError } from "../platform/errors"
import type { BudgetClass } from "../store/modelCalls"

export const PROVIDER_NAMES = ["openai", "anthropic"] as const
export type ProviderName = (typeof PROVIDER_NAMES)[number]

/** The providers whose adapter takes a request that asks for tools. Any other refuses one as a bad request, before it sends anything. */
export const TAKES_TOOLS: ReadonlySet<ProviderName> = new Set<ProviderName>(["openai"])

/** What code asks for. Settings map each role to a provider and a model; code never names a model. */
export const MODEL_ROLES = ["answer.fast", "answer.deep", "classify", "extract", "embed"] as const
export type ModelRole = (typeof MODEL_ROLES)[number]

/** How much the model should think before it answers. Each adapter turns this into its provider's own setting. */
export type Effort = "none" | "low" | "medium" | "high"

/** A picture sent with a message, such as the user's screen. */
export interface LlmImage {
  mediaType: "image/png" | "image/jpeg"
  base64: string
}

export interface LlmMessage {
  role: "user" | "assistant"
  text: string
  images?: LlmImage[]
}

/** One request to a language model, in Kuroko's own terms: an adapter translates it and never adds to it. */
export interface LlmRequest {
  model: string
  /** The instructions: the stable start of the prompt. */
  system: string
  /** Stable context worth caching across calls, such as the meeting brief; it follows the instructions, with a user's standing. */
  cachedContext?: string
  /** The part that changes with every call: today's date, the evidence, the question. */
  messages: LlmMessage[]
  effort: Effort
  maxOutputTokens: number
  /** When set, the reply must be JSON that matches this JSON Schema. */
  jsonSchema?: { name: string; schema: Record<string, unknown> }
  /** The tools the model may ask for: the same, in the same order, on every turn of a run, since a change drops what was cached. */
  tools?: LlmTool[]
  /** Whether the model may ask for one of the tools: `auto` when omitted, or `none`. Forcing a call is not offered. */
  toolChoice?: "auto" | "none"
  /** The rounds of calls so far, in order, each sent after the messages as it came and was answered. */
  toolRounds?: LlmToolRound[]
  /** Marks this request's end as worth caching for the next turn. The ends earlier turns marked are marked again whatever this says. */
  cacheTurns?: boolean
  signal?: AbortSignal
}

/** A tool the model may ask for. The provider holds its input to the schema, and the caller checks it again. */
export interface LlmTool {
  name: string
  description: string
  /** JSON Schema in the dialect strict mode takes: every object closed and every property required, an optional value a union with null. */
  inputSchema: Record<string, unknown>
}

/** One call the model asked for. Its input is its arguments as parsed JSON, absent when they are not JSON; nothing has checked it. */
export interface LlmToolCall {
  id: string
  name: string
  input?: unknown
}

/** What one call came to, as the model is to read it. */
export interface LlmToolResult {
  /** The id of the call it answers. */
  callId: string
  /** What the tool found, wrapped and escaped by the caller as evidence is. */
  text: string
  /** The call was not run, or failed; the text says why. OpenAI has no such mark, so there the text alone says it. */
  failed?: boolean
}

/** What a provider needs back, as it came and in order, to go on from a turn that asked for calls. Only its own adapter reads the items. */
export interface LlmReplay {
  provider: ProviderName
  items: unknown[]
}

/** One round of calls as it goes back to the model: its turn as it came, a result for each of its calls, and a note behind them. */
export interface LlmToolRound {
  replay: LlmReplay
  /** One for each call the turn told of, in the order its call events came. */
  results: LlmToolResult[]
  /** What the model is told after the results, in the same turn: how many rounds are left, say. */
  note: string
}

export interface LlmUsage {
  inputTokens: number
  /** The part of the input the provider read from its cache; counted inside inputTokens. */
  cachedInputTokens: number
  /** The part of the input the provider wrote to its cache, which has a price of its own; counted inside inputTokens. */
  cacheWriteTokens: number
  outputTokens: number
}

/** What a call that failed had used by its provider's count, and whether the provider bills it: some refusals it counts and does not bill. */
export interface Spent {
  usage: LlmUsage
  billed: boolean
}

/**
 * A reply arrives as pieces of text and calls, each call told once its arguments are whole, then exactly one end event. A refused
 * reply has none: its stream throws the refusal. The end's usage is null when the provider gave no count, which is not a count of nothing.
 */
export type LlmEvent =
  | { type: "text"; text: string }
  | { type: "tool_call"; call: LlmToolCall }
  | {
      type: "end"
      usage: LlmUsage | null
      stop: "complete" | "length" | "tool_calls"
      /** Present when the reply stops for `tool_calls`, and only then. */
      replay?: LlmReplay
    }

/** Whether a request asks for anything of tool calling: tools, a choice of tool, rounds of calls, or a cache mark for turns. */
export function asksForTools({ tools, toolChoice, toolRounds, cacheTurns }: LlmRequest): boolean {
  return tools !== undefined || toolChoice !== undefined || toolRounds !== undefined || cacheTurns !== undefined
}

/** What a model serves, as far as its provider or the price list says: answers, vectors, or neither that is known. */
export type ModelKind = "answer" | "embedding" | "other"

/** One model as its provider lists it. What the provider's list does not say is null. */
export interface ListedModel {
  id: string
  /** The provider's own name for it, or its id where the provider gives none. */
  name: string
  /** What the provider says it serves; null where its list does not say. */
  kind: ModelKind | null
  /** Whether the provider has said that it is retiring the model. A model it has already retired is not listed. */
  deprecated: boolean
}

export interface LlmProvider {
  readonly name: ProviderName
  /** Streams one reply. Throws ProviderError when the provider fails or refuses the request. */
  stream(request: LlmRequest): AsyncIterable<LlmEvent>
  /** The models the key may use, as the provider lists them in one request. Throws ProviderError as `stream` does. */
  listModels(signal: AbortSignal): Promise<ListedModel[]>
}

export interface EmbedRequest {
  model: string
  dimensions: number
  texts: string[]
  /** Some providers embed a stored text and a question differently. */
  purpose: "document" | "query"
  signal?: AbortSignal
}

export interface EmbeddingProvider {
  readonly name: ProviderName
  /** One unit-length vector per text, in order. */
  embed(request: EmbedRequest): Promise<{ vectors: Float32Array[]; inputTokens: number }>
}

export type ProviderFailure = "auth" | "rate_limited" | "unavailable" | "bad_request" | "timeout" | "stalled" | "refused" | "cancelled"

/** A model call that failed. Its message names the provider and the kind of failure, never the prompt or the reply. */
export class ProviderError extends KurokoError {
  constructor(
    readonly provider: ProviderName,
    readonly failure: ProviderFailure,
    /** The HTTP status, when the provider answered at all. */
    readonly status?: number,
    /** How long the provider asked the caller to wait, in milliseconds, when it said. */
    readonly retryAfterMs?: number,
    /** What the call had used by then, when the provider said: a reply it refuses or cuts short is counted like any other. */
    readonly spent?: Spent
  ) {
    super(`${provider} call failed: ${failure}${status === undefined ? "" : ` (HTTP ${status})`}`)
  }

  /** Whether sending the same request again could succeed. */
  get retryable(): boolean {
    return this.failure === "rate_limited" || this.failure === "unavailable" || this.failure === "timeout"
  }
}

/** A call the role's open breaker turned away: nothing was sent, so it says nothing of what was asked. */
export class TurnedAwayError extends ProviderError {
  constructor(provider: ProviderName) {
    super(provider, "unavailable")
  }
}

/** What a caller sends for a role: the runner supplies the model and, unless the caller says otherwise, the effort. */
export type RoleRequest = Omit<LlmRequest, "model" | "effort"> & {
  effort?: Effort
  /** Whether the call is sent once: one that failed before it brought anything is then not tried again. */
  once?: boolean
  /** Whether the reply is given room to be long, which it is given the time for: the role's own limits are for a reply of usual length. */
  longReply?: boolean
  /** Who the call is for, which the meter keeps: what Kuroko starts unasked counts toward the cap. It is never sent. */
  budget: BudgetClass
}

/** How an embedding call is made: who it is for, what calls it off, and what it is for in the meter. */
export interface EmbedOptions {
  budget: BudgetClass
  signal?: AbortSignal
  purposeRef?: string
  once?: boolean
}

/** What the rest of the core calls to use a model. It applies the limits, the breaker and the meter to every call. */
export interface ModelRunner {
  /** Streams one reply from the model that serves the role; `purposeRef` names what the call is for in the meter. */
  stream(role: Exclude<ModelRole, "embed">, request: RoleRequest, purposeRef?: string): AsyncIterable<LlmEvent>
  /** One unit-length vector per text, in order, from the embedding model in use; with `once`, no request that failed is sent again. */
  embed(texts: string[], purpose: "document" | "query", options: EmbedOptions): Promise<Float32Array[]>
  /** The embedding model in use, or null when none is configured: then there are no vectors, and search is by keyword. */
  embedding(): { model: string; dimensions: number } | null
}
