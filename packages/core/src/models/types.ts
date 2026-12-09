import { KurokoError } from "../platform/errors"

export const PROVIDER_NAMES = ["openai", "anthropic"] as const
export type ProviderName = (typeof PROVIDER_NAMES)[number]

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
  signal?: AbortSignal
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
 * A reply arrives as pieces of text, then exactly one end event. A reply the provider refuses has none: its stream throws the refusal.
 * The end's usage is null when the provider gave no count of the reply, which is not a count of nothing.
 */
export type LlmEvent = { type: "text"; text: string } | { type: "end"; usage: LlmUsage | null; stop: "complete" | "length" }

export interface LlmProvider {
  readonly name: ProviderName
  /** Streams one reply. Throws ProviderError when the provider fails or refuses the request. */
  stream(request: LlmRequest): AsyncIterable<LlmEvent>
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

/** What a caller sends for a role: the runner supplies the model and, unless the caller says otherwise, the effort. */
export type RoleRequest = Omit<LlmRequest, "model" | "effort"> & {
  effort?: Effort
  /** Whether the call is sent once: one that failed before it brought anything is then not tried again. */
  once?: boolean
}

/** What the rest of the core calls to use a model. It applies the limits, the breaker and the meter to every call. */
export interface ModelRunner {
  /** Streams one reply from the model that serves the role; `purposeRef` names what the call is for in the meter. */
  stream(role: Exclude<ModelRole, "embed">, request: RoleRequest, purposeRef?: string): AsyncIterable<LlmEvent>
  /** One unit-length vector per text, in order, from the embedding model in use; with `once`, no request that failed is sent again. */
  embed(
    texts: string[],
    purpose: "document" | "query",
    options?: { signal?: AbortSignal; purposeRef?: string; once?: boolean }
  ): Promise<Float32Array[]>
  /** The embedding model in use, or null when none is configured: then there are no vectors, and search is by keyword. */
  embedding(): { model: string; dimensions: number } | null
}
