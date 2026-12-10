import { MODEL_NAME_SCHEMA } from "@kuroko/protocol"
import { z } from "zod"
import { PROVIDER_NAMES, type ProviderName } from "./types"

/** A model's prices in dollars per million tokens. */
export interface ModelPrice {
  input: number
  /** For input the provider read from its cache; the input price where the provider has no other. */
  cachedInput?: number
  /** For input the provider wrote to its cache, kept for as long as the adapter asks; the input price where the provider has no other. */
  cacheWrite?: number
  output: number
  /** The longest prompt, in input tokens, that these prices hold for; a prompt of any length when omitted. */
  upToInputTokens?: number
}

const PRICED_MODES = ["chat", "responses", "embedding"] as const

/** What the price list says a model serves: replies through either of OpenAI's two APIs, or vectors. */
export type PricedMode = (typeof PRICED_MODES)[number]

/** A model's prices in the price list, with what it serves. */
export interface ListedPrice extends ModelPrice {
  mode: PricedMode
}

/** LiteLLM's prices of OpenAI's and Anthropic's models, as read at one commit on one day. */
export interface PriceList {
  /** The address of the file read, at its commit. */
  source: string
  /** The commit of LiteLLM's repository the copy is of: forty hexadecimal digits. */
  commit: string
  /** The day, in UTC, the copy was read: YYYY-MM-DD. */
  readOn: string
  models: Readonly<Record<ProviderName, Readonly<Record<string, ListedPrice>>>>
}

// In dollars: of a token in LiteLLM's file, of a million in the list.
const PRICE_SCHEMA = z.number().nonnegative()

// A model's entry, its fields in the order the file is written in: an entry parsed by it comes out in that order.
const LISTED_PRICE_SCHEMA = z.strictObject({
  mode: z.enum(PRICED_MODES),
  input: PRICE_SCHEMA,
  cachedInput: PRICE_SCHEMA.optional(),
  cacheWrite: PRICE_SCHEMA.optional(),
  output: PRICE_SCHEMA,
  upToInputTokens: z.int().positive().optional()
})
const MODELS_SCHEMA = z.record(MODEL_NAME_SCHEMA, LISTED_PRICE_SCHEMA)

/** What a price list must be: the shipped one is checked against it as the core loads, and `pnpm prices` writes nothing else. */
export const PRICE_LIST_SCHEMA: z.ZodType<PriceList> = z.strictObject({
  source: z.string(),
  commit: z.string().regex(/^[0-9a-f]{40}$/),
  readOn: z.iso.date(),
  models: z.strictObject({ openai: MODELS_SCHEMA, anthropic: MODELS_SCHEMA })
})

// What the list takes from an entry of LiteLLM's file, whose prices are per token. The other keys stay, to be looked through.
const LITELLM_ENTRY_SCHEMA = z.looseObject({
  litellm_provider: z.string(),
  mode: z.enum(PRICED_MODES),
  input_cost_per_token: PRICE_SCHEMA,
  output_cost_per_token: PRICE_SCHEMA,
  cache_read_input_token_cost: PRICE_SCHEMA.optional(),
  cache_creation_input_token_cost: PRICE_SCHEMA.optional(),
  cache_creation_input_token_cost_above_1hr: PRICE_SCHEMA.optional()
})

type CacheWriteKey = "cache_creation_input_token_cost" | "cache_creation_input_token_cost_above_1hr"

/**
 * For each provider the list keeps, the key of the price of a write to its cache kept as long as its adapter asks, and
 * whether an entry without that price is left out: Anthropic's adapter asks for an hour, which costs more than five minutes.
 */
const CACHE_WRITES: Readonly<Record<ProviderName, { key: CacheWriteKey; required: boolean }>> = {
  openai: { key: "cache_creation_input_token_cost", required: false },
  anthropic: { key: "cache_creation_input_token_cost_above_1hr", required: true }
}

// The higher input price of a prompt longer than so many thousand tokens. One for batches or another tier of service has a suffix.
const LONGER_PROMPT_KEY = /^input_cost_per_token_above_(\d+)k_tokens$/

/**
 * The price list of a copy of LiteLLM's `model_prices_and_context_window.json`: the entries of OpenAI and Anthropic that serve
 * chat, responses or embeddings, under a name with no slash that a setting can hold, in dollars per million tokens.
 */
export function priceListOf(litellm: unknown, read: { source: string; commit: string; readOn: string }): PriceList {
  const entries = z.record(z.string(), z.unknown()).parse(litellm)
  const models: Record<ProviderName, Record<string, ListedPrice>> = { openai: {}, anthropic: {} }
  for (const name of Object.keys(entries).toSorted()) {
    const kept = keptPrice(name, entries[name])
    if (kept !== null) models[kept.provider][name] = kept.price
  }
  return PRICE_LIST_SCHEMA.parse({ ...read, models })
}

/** The prices of a model of one of the providers kept, from its entry in LiteLLM's file; null for an entry the list leaves out. */
function keptPrice(name: string, value: unknown): { provider: ProviderName; price: ListedPrice } | null {
  const parsed = LITELLM_ENTRY_SCHEMA.safeParse(value)
  // A name with a slash is LiteLLM's own route to a model, which the provider's API does not take.
  if (!parsed.success || name.includes("/") || !MODEL_NAME_SCHEMA.safeParse(name).success) return null
  const entry = parsed.data
  const provider = PROVIDER_NAMES.find((kept) => kept === entry.litellm_provider)
  if (provider === undefined) return null
  const write = entry[CACHE_WRITES[provider].key]
  if (write === undefined && CACHE_WRITES[provider].required) return null
  const longerPrompts = Object.keys(entry).flatMap((key) => {
    const thousands = LONGER_PROMPT_KEY.exec(key)?.[1]
    return thousands === undefined ? [] : [Number(thousands) * 1_000]
  })
  const price: ListedPrice = {
    mode: entry.mode,
    input: perMillion(entry.input_cost_per_token),
    ...(entry.cache_read_input_token_cost === undefined ? {} : { cachedInput: perMillion(entry.cache_read_input_token_cost) }),
    ...(write === undefined ? {} : { cacheWrite: perMillion(write) }),
    output: perMillion(entry.output_cost_per_token),
    ...(longerPrompts.length === 0 ? {} : { upToInputTokens: Math.min(...longerPrompts) })
  }
  return { provider, price }
}

// A price per token times a million keeps the error of a binary fraction (1e-7 gives 0.09999999999999999): rounding to a
// millionth of a dollar drops it.
function perMillion(perToken: number): number {
  return Math.round(perToken * 1e12) / 1e6
}
