import type { Effort, LlmUsage, ModelRole, ProviderName } from "./types"

/** A model's prices in dollars per million tokens. */
interface ModelPrice {
  input: number
  /** For input the provider read from its cache; the input price where the provider has no other. */
  cachedInput?: number
  /** For input the provider wrote to its cache, kept for as long as the adapter asks; the input price where the provider has no other. */
  cacheWrite?: number
  output: number
  /** The longest prompt, in input tokens, that these prices hold for; a prompt of any length when omitted. */
  upToInputTokens?: number
}

/** What is known of a provider before it is asked anything. */
interface ProviderCatalog {
  /** The hosts its API is served from: the allow-list has to hold them before a call can be made. */
  hosts: readonly string[]
  /** The model each role starts with, and how much it is asked to think. */
  roles: Readonly<Record<Exclude<ModelRole, "embed">, { model: string; effort: Effort }>>
  /** The model a role's calls go to while its own is slow or failing. A role that is given none fails fast until its own is tried again. */
  backups: Readonly<Partial<Record<Exclude<ModelRole, "embed">, { model: string; effort: Effort }>>>
  /** The model the `embed` role starts with and the length its vectors are cut to; null where the provider has no embedding model. */
  embedding: { model: string; dimensions: number } | null
  /** Prices by model. A model that is absent has no price that could be confirmed. */
  prices: Readonly<Record<string, ModelPrice>>
}

/** The day the catalog's prices were read from the providers' own pricing pages. */
export const PRICES_READ_ON = "2026-12-05"

/** Each provider's hosts, the model every role starts with, and what its models cost. */
export const CATALOG: Readonly<Record<ProviderName, ProviderCatalog>> = {
  openai: {
    hosts: ["api.openai.com"],
    roles: {
      "answer.fast": { model: "gpt-6.2-sol", effort: "low" },
      "answer.deep": { model: "gpt-6.2-sol", effort: "medium" },
      classify: { model: "gpt-6-luna", effort: "none" },
      extract: { model: "gpt-6-luna", effort: "none" }
    },
    // A live answer cannot wait for a model that is slow, so it has the provider's small one to go to. Background roles wait instead.
    backups: { "answer.fast": { model: "gpt-6-luna", effort: "none" } },
    embedding: { model: "text-embedding-3-small", dimensions: 512 },
    prices: {
      // A prompt of more than 272,000 tokens is billed at higher prices, which are not kept here.
      // A write to the cache is priced as one kept for half an hour, which is what the adapter's requests get.
      "gpt-6.2-sol": { input: 2, cachedInput: 0.1, cacheWrite: 2.5, output: 10, upToInputTokens: 272_000 },
      "gpt-6-luna": { input: 0.1, cachedInput: 0.01, cacheWrite: 0.125, output: 0.5, upToInputTokens: 272_000 },
      "text-embedding-3-small": { input: 0.02, output: 0 }
    }
  },
  anthropic: {
    hosts: ["api.anthropic.com"],
    roles: {
      "answer.fast": { model: "claude-sonnet-5-5", effort: "low" },
      "answer.deep": { model: "claude-opus-5-5", effort: "medium" },
      classify: { model: "claude-haiku-5-5", effort: "none" },
      extract: { model: "claude-haiku-5-5", effort: "none" }
    },
    backups: { "answer.fast": { model: "claude-haiku-5-5", effort: "none" } },
    embedding: null,
    prices: {
      // A write to the cache is priced as one kept for an hour, which is what the adapter asks for.
      "claude-opus-5-5": { input: 4, cachedInput: 0.2, cacheWrite: 8, output: 20 },
      "claude-sonnet-5-5": { input: 2, cachedInput: 0.1, cacheWrite: 4, output: 10 },
      // A prompt of more than 100,000 tokens is billed at higher prices, which are not kept here.
      "claude-haiku-5-5": { input: 0.1, cachedInput: 0.01, cacheWrite: 0.2, output: 0.5, upToInputTokens: 100_000 }
    }
  }
}

/**
 * What a call cost in dollars, or null where the catalog cannot say: a model it has no price for, or a prompt too long for its price.
 * What the provider read from its cache and what it wrote there each have a price of their own; the rest of the input has the plain one.
 */
export function costOf(provider: ProviderName, model: string, usage: LlmUsage): number | null {
  const { prices } = CATALOG[provider]
  // A model is named by the settings, so the name can be one that every object has a member under.
  const price = Object.hasOwn(prices, model) ? prices[model] : undefined
  if (price === undefined) return null
  if (price.upToInputTokens !== undefined && usage.inputTokens > price.upToInputTokens) return null
  const { inputTokens, cachedInputTokens, cacheWriteTokens, outputTokens } = usage
  const cache = cachedInputTokens * (price.cachedInput ?? price.input) + cacheWriteTokens * (price.cacheWrite ?? price.input)
  const input = (inputTokens - cachedInputTokens - cacheWriteTokens) * price.input + cache
  return (input + outputTokens * price.output) / 1_000_000
}
