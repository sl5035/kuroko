import { createHash } from "node:crypto"
import fs from "node:fs"
import path from "node:path"
import { describe, expect, test } from "vitest"
import { CATALOG } from "../../src/models/catalog"
import { PRICE_LIST_SCHEMA, priceListOf, type PriceList } from "../../src/models/priceList"
import { listedPrice, PRICE_LIST } from "../../src/models/prices"
import { PROVIDER_NAMES, type ProviderName } from "../../src/models/types"
import { runProcess } from "../platform/support"

// What a made-up copy says of where and when it was read.
const READ = { source: "https://example.com/made-up-prices.json", commit: "0123456789abcdef0123456789abcdef01234567", readOn: "2026-12-06" }

/** LiteLLM's entry for one of OpenAI's models for replies, at $2 in and $10 out for a million tokens; `fields` says what is otherwise. */
function entry(fields: Record<string, unknown> = {}): Record<string, unknown> {
  return { litellm_provider: "openai", mode: "chat", input_cost_per_token: 2e-6, output_cost_per_token: 1e-5, ...fields }
}

/** An entry for one of Anthropic's models for replies, with the price of a write to the cache kept for an hour. */
function anthropicEntry(fields: Record<string, unknown> = {}): Record<string, unknown> {
  return entry({ litellm_provider: "anthropic", cache_creation_input_token_cost_above_1hr: 4e-6, ...fields })
}

/** The models kept from a made-up copy of LiteLLM's file, by provider. */
function keptOf(copy: Record<string, unknown>): PriceList["models"] {
  return priceListOf(copy, READ).models
}

describe("priceListOf", () => {
  test("keeps OpenAI's models for replies through either API or for vectors and Anthropic's for replies, named as a setting can", () => {
    const longest = `made-up-${"x".repeat(92)}`
    const models = keptOf({
      "made-up-chat": entry(),
      "made-up-responses": entry({ mode: "responses" }),
      "made-up-embedding": entry({ mode: "embedding", output_cost_per_token: 0 }),
      "made-up-claude": anthropicEntry(),
      // LiteLLM's own route to a model, a name no provider's API takes.
      "openai/made-up-x": entry(),
      "made-up-image": entry({ mode: "image_generation" }),
      "made-up-vertex": entry({ litellm_provider: "vertex_ai" }),
      "made-up chat": entry(),
      [longest]: entry(),
      [`${longest}x`]: entry()
    })

    expect(longest).toHaveLength(100)
    expect(Object.keys(models.openai)).toEqual(["made-up-chat", "made-up-embedding", "made-up-responses", longest])
    expect(Object.values(models.openai).map(({ mode }) => mode)).toEqual(["chat", "embedding", "responses", "chat"])
    expect(Object.keys(models.anthropic)).toEqual(["made-up-claude"])
  })

  test.each([
    [2e-6, 2],
    [1.25e-7, 0.125],
    [2.5e-6, 2.5],
    [1e-8, 0.01],
    // Times a million without rounding, 1e-7 is 0.09999999999999999.
    [1e-7, 0.1]
  ])("turns a price of $%s a token into $%s for a million", (perToken, perMillion) => {
    const prices = { cache_read_input_token_cost: perToken, cache_creation_input_token_cost: perToken }
    const { openai } = keptOf({ "made-up-chat": entry({ input_cost_per_token: perToken, output_cost_per_token: perToken, ...prices }) })

    expect(openai["made-up-chat"]).toEqual({
      mode: "chat",
      input: perMillion,
      cachedInput: perMillion,
      cacheWrite: perMillion,
      output: perMillion
    })
  })

  test("takes each of a model's prices from its own field: the input, a read from the cache, a write to it and the output", () => {
    const { openai } = keptOf({
      "made-up-chat": entry({ cache_read_input_token_cost: 1.25e-7, cache_creation_input_token_cost: 2.5e-6 })
    })

    expect(openai["made-up-chat"]).toEqual({ mode: "chat", input: 2, cachedInput: 0.125, cacheWrite: 2.5, output: 10 })
  })

  test("prices Anthropic's writes to the cache as kept for an hour, which its adapter asks for, and OpenAI's at their one price", () => {
    const writes = { cache_creation_input_token_cost: 2.5e-6, cache_creation_input_token_cost_above_1hr: 4e-6 }
    const models = keptOf({ "made-up-claude": anthropicEntry(writes), "made-up-chat": entry(writes) })

    expect(models.anthropic["made-up-claude"]?.cacheWrite).toBe(4)
    expect(models.openai["made-up-chat"]?.cacheWrite).toBe(2.5)
  })

  test("leaves out Anthropic's model with no price for a write kept an hour, rather than price its writes at five minutes'", () => {
    const models = keptOf({ "made-up-claude": entry({ litellm_provider: "anthropic", cache_creation_input_token_cost: 2.5e-6 }) })

    expect(models.anthropic).toEqual({})
  })

  test("gives a model no price for what is read from the cache or written there where its entry has none", () => {
    const models = keptOf({ "made-up-chat": entry(), "made-up-claude": anthropicEntry() })

    expect(models.openai["made-up-chat"]).toEqual({ mode: "chat", input: 2, output: 10 })
    expect(models.anthropic["made-up-claude"]).toEqual({ mode: "chat", input: 2, cacheWrite: 4, output: 10 })
  })

  test("holds the prices to the shortest prompt past which the input costs more, and a price for batches of prompts to none", () => {
    const { openai } = keptOf({
      "made-up-long": entry({ input_cost_per_token_above_272k_tokens: 4e-6, input_cost_per_token_above_100k_tokens: 3e-6 }),
      "made-up-batches": entry({ input_cost_per_token_above_272k_tokens_batches: 2e-6 })
    })

    expect(openai["made-up-long"]?.upToInputTokens).toBe(100_000)
    expect(openai["made-up-batches"]).toEqual({ mode: "chat", input: 2, output: 10 })
  })

  test.each<[what: string, fields: Record<string, unknown>]>([
    ["a negative input price", { input_cost_per_token: -2e-6 }],
    ["an input price that is no number", { input_cost_per_token: Number.NaN }],
    ["an input price written as text", { input_cost_per_token: "2e-6" }],
    ["no input price", { input_cost_per_token: undefined }],
    ["a negative output price", { output_cost_per_token: -1e-5 }],
    ["an output price that is no number", { output_cost_per_token: Number.NaN }],
    ["an output price written as text", { output_cost_per_token: "1e-5" }],
    ["no output price", { output_cost_per_token: undefined }],
    ["an infinite price for what is read from the cache", { cache_read_input_token_cost: Number.POSITIVE_INFINITY }],
    ["a price for a write to the cache written as text", { cache_creation_input_token_cost: "free" }]
  ])("leaves out a model with %s", (_what, fields) => {
    // A field given as undefined is one the entry lacks.
    const copy = Object.fromEntries(Object.entries(entry(fields)).filter(([, value]) => value !== undefined))

    expect(keptOf({ "made-up-chat": copy }).openai).toEqual({})
  })

  test.each([[[]], [null]])("refuses a copy that is %j at its top level rather than an object of models", (copy) => {
    expect(() => priceListOf(copy, READ)).toThrow()
  })

  test.each([
    ["at a commit that is not forty hexadecimal digits", { commit: "311ff90e" }],
    ["on a day that no calendar has", { readOn: "2026-02-30" }]
  ])("refuses a copy said to be read %s", (_what, read) => {
    expect(() => priceListOf({ "made-up-chat": entry() }, { ...READ, ...read })).toThrow()
  })

  test("writes the names in the order of their UTF-16 code units, the fields of each in one order, and a list its schema takes", () => {
    const full = entry({
      input_cost_per_token_above_200k_tokens: 4e-6,
      cache_creation_input_token_cost: 2.5e-6,
      cache_read_input_token_cost: 2e-7
    })
    const list = priceListOf(
      {
        "made-up-a": entry(),
        "made-up-Z": entry(),
        "made-up-full": full,
        "made-up-9": entry(),
        "made-up-B": entry(),
        "made-up-10": entry()
      },
      READ
    )

    expect(Object.keys(list.models.openai)).toEqual(["made-up-10", "made-up-9", "made-up-B", "made-up-Z", "made-up-a", "made-up-full"])
    expect(Object.keys(list.models.openai["made-up-full"] ?? {})).toEqual([
      "mode",
      "input",
      "cachedInput",
      "cacheWrite",
      "output",
      "upToInputTokens"
    ])
    expect(PRICE_LIST_SCHEMA.parse(list)).toEqual(list)
  })
})

describe("the price list the core is built with", () => {
  // The day, the commit and the hash are pinned together: a new copy changes all three.
  test("is LiteLLM's list at commit 311ff90e as read on 2026-12-06: 136 of OpenAI's models and 24 of Anthropic's", () => {
    expect(PRICE_LIST.readOn).toBe("2026-12-06")
    expect(PRICE_LIST.commit).toBe("311ff90e2df5e4b73a1b8833df851107c737c8df")
    expect(PRICE_LIST.source).toBe(
      "https://github.com/BerriAI/litellm/blob/311ff90e2df5e4b73a1b8833df851107c737c8df/model_prices_and_context_window.json"
    )
    expect(Object.keys(PRICE_LIST.models.openai)).toHaveLength(136)
    expect(Object.keys(PRICE_LIST.models.anthropic)).toHaveLength(24)
    expect(createHash("sha256").update(JSON.stringify(PRICE_LIST.models)).digest("hex")).toBe(
      "8b3ea812cea31eb4d5ebdb59e13f8c639e8fef5f222a965eadc77d597a060ced"
    )
  })

  // The catalog was read from the providers' own pages, so a difference is a mistake of one of the two, named here.
  test("prices each model of the catalog as the catalog does", () => {
    const fields = ["input", "cachedInput", "cacheWrite", "output", "upToInputTokens"] as const
    const differences = PROVIDER_NAMES.flatMap((provider) =>
      Object.entries(CATALOG[provider].prices).flatMap(([model, price]) => {
        const listed = listedPrice(provider, model)
        return fields.flatMap((field) =>
          listed?.[field] === price[field] ? [] : [{ model: `${provider} ${model}`, field, catalog: price[field], list: listed?.[field] }]
        )
      })
    )

    expect(differences).toEqual([])
  })
})

describe("listedPrice", () => {
  const inheritedNames = ["constructor", "toString", "__proto__", "hasOwnProperty"]
  test.each(PROVIDER_NAMES.flatMap((provider) => inheritedNames.map((model): [ProviderName, string] => [provider, model])))(
    "has no price for %s %s, a name every object has a member under",
    (provider, model) => {
      expect(listedPrice(provider, model)).toBeUndefined()
    }
  )

  test("keeps each provider's prices to its own models", () => {
    expect(listedPrice("anthropic", "claude-sonnet-5-5")).toBeDefined()
    expect(listedPrice("openai", "claude-sonnet-5-5")).toBeUndefined()
  })
})

describe("pnpm prices", () => {
  const listFile = path.resolve(import.meta.dirname, "../../src/models/prices.generated.json")
  const usage = `usage: pnpm prices <file> <commit> <day>

  Writes packages/core/src/models/prices.generated.json from <file>, a copy of LiteLLM's model_prices_and_context_window.json
  at <commit> of https://github.com/BerriAI/litellm, read on <day> (YYYY-MM-DD, in UTC). It fetches nothing. To download a copy:
  curl -fsSL -o <file> https://raw.githubusercontent.com/BerriAI/litellm/<commit>/model_prices_and_context_window.json
`

  test.each([[[]], [["a-copy.json", "311ff90e", "2026-12-06", "more"]]])(
    "given %j prints its usage, which ends a sentence before the command that downloads a copy, exits with 2 and writes nothing",
    async (args) => {
      const listed = fs.readFileSync(listFile, "utf8")

      expect(await runProcess("scripts/prices.ts", args)).toEqual({ status: 2, stdout: "", stderr: usage })
      expect(fs.readFileSync(listFile, "utf8")).toBe(listed)
    }
  )
})
