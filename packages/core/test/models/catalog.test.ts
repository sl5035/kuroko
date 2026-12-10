import { describe, expect, test } from "vitest"
import { CATALOG, costOf, priceOf, PRICES_READ_ON } from "../../src/models/catalog"
import { listedPrice, PRICE_LIST } from "../../src/models/prices"
import { MODEL_ROLES, PROVIDER_NAMES, type LlmUsage, type ProviderName } from "../../src/models/types"

const EFFORTS = ["none", "low", "medium", "high"]
const NOTHING: LlmUsage = { inputTokens: 0, cachedInputTokens: 0, cacheWriteTokens: 0, outputTokens: 0 }
const MILLION = 1_000_000

/** Every model the catalog starts a role with, the embedding model among them. */
function defaultModels(provider: ProviderName): string[] {
  const { roles, embedding } = CATALOG[provider]
  return [...Object.values(roles).map((role) => role.model), ...(embedding === null ? [] : [embedding.model])]
}

/** Every model the catalog sends a role's calls to while the role's own is slow or failing. */
function backupModels(provider: ProviderName): string[] {
  return Object.values(CATALOG[provider].backups).map((backup) => backup.model)
}

describe("CATALOG", () => {
  test("knows every provider, and the hosts each one's API is served from", () => {
    expect(Object.keys(CATALOG).toSorted()).toEqual([...PROVIDER_NAMES].toSorted())
    expect(CATALOG.openai.hosts).toEqual(["api.openai.com"])
    expect(CATALOG.anthropic.hosts).toEqual(["api.anthropic.com"])
  })

  test.each(PROVIDER_NAMES)("gives every role a model to start with on %s, where the provider offers one", (provider) => {
    const { roles, embedding } = CATALOG[provider]

    for (const role of MODEL_ROLES) {
      if (role === "embed") continue
      expect(roles[role].model, role).toMatch(/^\S+$/)
      expect(EFFORTS, role).toContain(roles[role].effort)
    }
    // Of the two, only OpenAI has an embedding model.
    if (provider === "openai") expect(embedding).toEqual({ model: expect.stringMatching(/^\S+$/), dimensions: expect.any(Number) })
    else expect(embedding).toBeNull()
  })

  test("starts the roles with these models and efforts", () => {
    expect(CATALOG.openai.roles).toEqual({
      "answer.fast": { model: "gpt-6.2-sol", effort: "low" },
      "answer.deep": { model: "gpt-6.2-sol", effort: "medium" },
      classify: { model: "gpt-6-luna", effort: "none" },
      extract: { model: "gpt-6-luna", effort: "none" }
    })
    expect(CATALOG.openai.embedding).toEqual({ model: "text-embedding-3-small", dimensions: 512 })
    expect(CATALOG.anthropic.roles).toEqual({
      "answer.fast": { model: "claude-sonnet-5-5", effort: "low" },
      "answer.deep": { model: "claude-opus-5-5", effort: "medium" },
      classify: { model: "claude-haiku-5-5", effort: "none" },
      extract: { model: "claude-haiku-5-5", effort: "none" }
    })
  })

  test("gives the fast answers of each provider its small model to go to while their own is slow or failing, and no other role a backup", () => {
    expect(CATALOG.openai.backups).toEqual({ "answer.fast": { model: "gpt-6-luna", effort: "none" } })
    expect(CATALOG.anthropic.backups).toEqual({ "answer.fast": { model: "claude-haiku-5-5", effort: "none" } })
  })

  test.each(PROVIDER_NAMES)(
    "names as a role's backup on %s another model than the role starts with: its own would never be gone to",
    (provider) => {
      const { roles, backups } = CATALOG[provider]

      for (const role of MODEL_ROLES) {
        if (role === "embed") continue
        expect(backups[role]?.model, role).not.toBe(roles[role].model)
      }
    }
  )

  test.each(PROVIDER_NAMES)("has a price for every model a role starts with or goes to on %s", (provider) => {
    for (const model of [...defaultModels(provider), ...backupModels(provider)]) expect(costOf(provider, model, NOTHING), model).toBe(0)
  })

  test("says on which day its prices were read", () => {
    expect(PRICES_READ_ON).toMatch(/^\d{4}-\d{2}-\d{2}$/)
    expect(Number.isNaN(Date.parse(PRICES_READ_ON))).toBe(false)
  })
})

describe("priceOf", () => {
  test("gives the catalog's own price for a model the catalog has, whatever the price list says of it", () => {
    expect(priceOf("openai", "gpt-6.2-sol")).toBe(CATALOG.openai.prices["gpt-6.2-sol"])
  })
})

describe("costOf", () => {
  test.each<[provider: ProviderName, model: string, input: number, cachedInput: number, output: number]>([
    ["openai", "gpt-6.2-sol", 2, 0.1, 10],
    ["openai", "gpt-6-luna", 0.1, 0.01, 0.5],
    ["anthropic", "claude-opus-5-5", 4, 0.2, 20],
    ["anthropic", "claude-sonnet-5-5", 2, 0.1, 10],
    ["anthropic", "claude-haiku-5-5", 0.1, 0.01, 0.5]
  ])("prices a million tokens of %s %s at $%d in, $%d read from the cache and $%d out", (provider, model, input, cachedInput, output) => {
    const tokens = 100_000

    expect(costOf(provider, model, { ...NOTHING, inputTokens: tokens })).toBeCloseTo(input / 10, 10)
    expect(costOf(provider, model, { ...NOTHING, inputTokens: tokens, cachedInputTokens: tokens })).toBeCloseTo(cachedInput / 10, 10)
    expect(costOf(provider, model, { ...NOTHING, outputTokens: tokens })).toBeCloseTo(output / 10, 10)
  })

  test("counts the cached part of the input at its own price and the rest at the full one, and adds the output", () => {
    const usage = { inputTokens: 12_000, cachedInputTokens: 4_000, cacheWriteTokens: 0, outputTokens: 500 }

    // 8,000 at $2, 4,000 at $0.10 and 500 at $10, each for a million.
    expect(costOf("openai", "gpt-6.2-sol", usage)).toBeCloseTo(0.0214, 10)
  })

  test.each<[provider: ProviderName, model: string, cacheWrite: number]>([
    ["openai", "gpt-6.2-sol", 2.5],
    ["openai", "gpt-6-luna", 0.125],
    ["anthropic", "claude-opus-5-5", 8],
    ["anthropic", "claude-sonnet-5-5", 4],
    ["anthropic", "claude-haiku-5-5", 0.2]
  ])("prices a million tokens of %s %s written to the cache at $%d", (provider, model, cacheWrite) => {
    const tokens = 100_000

    expect(costOf(provider, model, { ...NOTHING, inputTokens: tokens, cacheWriteTokens: tokens })).toBeCloseTo(cacheWrite / 10, 10)
  })

  test("counts what was written to the cache at its own price, apart from what was read from there and from the rest", () => {
    const written = { inputTokens: 3_210, cachedInputTokens: 0, cacheWriteTokens: 1_500, outputTokens: 300 }
    const both = { inputTokens: 12_000, cachedInputTokens: 4_000, cacheWriteTokens: 2_000, outputTokens: 500 }

    // 1,710 at $2, 1,500 at $4 and 300 at $10, each for a million.
    expect(costOf("anthropic", "claude-sonnet-5-5", written)).toBeCloseTo(0.01242, 10)
    // 6,000 at $2, 4,000 at $0.10, 2,000 at $2.50 and 500 at $10, each for a million.
    expect(costOf("openai", "gpt-6.2-sol", both)).toBeCloseTo(0.0224, 10)
  })

  test("prices an embedding by its input alone", () => {
    expect(costOf("openai", "text-embedding-3-small", { ...NOTHING, inputTokens: MILLION })).toBeCloseTo(0.02, 10)
  })

  test("prices a model the catalog lacks at the price list's prices", () => {
    const model = Object.keys(PRICE_LIST.models.anthropic).find((listed) => !Object.hasOwn(CATALOG.anthropic.prices, listed)) ?? ""
    const price = listedPrice("anthropic", model)

    expect(price?.input).toBeGreaterThan(0)
    expect(costOf("anthropic", model, { ...NOTHING, inputTokens: 100_000 })).toBeCloseTo((price?.input ?? 0) / 10, 10)
  })

  test.each([
    ["openai", "a-model-nobody-priced"],
    ["anthropic", "a-model-nobody-priced"],
    // A price is one provider's: the other one's model of that name is not known.
    ["anthropic", "gpt-6.2-sol"],
    ["openai", "claude-sonnet-5-5"],
    ["openai", ""],
    // Names that every object has a member under are no models.
    ["openai", "constructor"],
    ["openai", "toString"],
    ["anthropic", "__proto__"],
    ["anthropic", "hasOwnProperty"]
  ] as const)("does not know what %s %s costs, and says so instead of guessing", (provider, model) => {
    expect(costOf(provider, model, { inputTokens: 1_000, cachedInputTokens: 0, cacheWriteTokens: 0, outputTokens: 1_000 })).toBeNull()
  })

  test.each([
    ["openai", "gpt-6.2-sol", 272_000],
    ["openai", "gpt-6-luna", 272_000],
    ["anthropic", "claude-haiku-5-5", 100_000]
  ] as const)(
    "prices a prompt for %s %s up to %d tokens, and no longer one: that is billed at prices it does not keep",
    (provider, model, longest) => {
      expect(costOf(provider, model, { ...NOTHING, inputTokens: longest })).not.toBeNull()
      expect(costOf(provider, model, { ...NOTHING, inputTokens: longest + 1 })).toBeNull()
      // What was read from the cache is part of the prompt's length.
      expect(costOf(provider, model, { ...NOTHING, inputTokens: longest + 1, cachedInputTokens: longest })).toBeNull()
    }
  )

  test.each([
    ["anthropic", "claude-opus-5-5"],
    ["anthropic", "claude-sonnet-5-5"]
  ] as const)("prices a prompt of any length for %s %s", (provider, model) => {
    expect(costOf(provider, model, { ...NOTHING, inputTokens: 900_000 })).not.toBeNull()
  })
})
