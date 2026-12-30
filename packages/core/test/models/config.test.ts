import { RpcError, SECRET_NAMES, SETTINGS, type Settings } from "@kuroko/protocol"
import { describe, expect, expectTypeOf, test } from "vitest"
import {
  keyNameOf,
  resolveEmbedding,
  resolveRole,
  servingModel,
  type EmbeddingModel,
  type ModelCatalog,
  type RoleModel,
  type TextRole
} from "../../src/models/config"
import { MODEL_ROLES, PROVIDER_NAMES, type Effort, type ProviderName } from "../../src/models/types"
import { memorySecrets, type Secrets } from "../../src/platform/secrets"
import { thrownBy } from "../store/support"
import { CATALOG, settingsAsNew } from "./support"

const TEXT_ROLES = ["answer.fast", "answer.deep", "classify", "extract"] as const
const KEYS: ProviderName[][] = [[], ["openai"], ["anthropic"], ["openai", "anthropic"]]

function holding(providers: ProviderName[]): Secrets {
  return memorySecrets(Object.fromEntries(providers.map((provider) => [`${provider}.apiKey`, `made-up-${provider}-key`])))
}

/** The settings of a new core, with one role given to a provider's made-up model. */
function withRole(role: TextRole, provider: ProviderName): Settings {
  const settings: Settings = {
    "answer.notes": "",
    "answer.withdraw": false,
    "stt.provider": null,
    "stt.endpoints": {},
    "stt.keyterms": false,
    "stt.ownTerms": [],
    "stt.blockedTerms": [],
    "meeting.brief": false,
    "meeting.cue": false,
    "sources.endpoints": {},
    "sources.code": false,
    "meeting.suggestions": "off",
    "cost.dailyCapUsd": 5,
    "backups.secondFolder": null,
    ...settingsAsNew()
  }
  settings["models.roles"][role] = { provider, model: `made-up-${provider}-numbat`, effort: "high" }
  return settings
}

function withEmbedding(provider: ProviderName): Settings {
  return {
    "answer.notes": "",
    "answer.withdraw": false,
    "stt.provider": null,
    "stt.endpoints": {},
    "stt.keyterms": false,
    "stt.ownTerms": [],
    "stt.blockedTerms": [],
    "meeting.brief": false,
    "meeting.cue": false,
    "sources.endpoints": {},
    "sources.code": false,
    "meeting.suggestions": "off",
    "cost.dailyCapUsd": 5,
    "backups.secondFolder": null,
    ...settingsAsNew(),
    "models.embedding": { provider, model: `made-up-${provider}-embedding`, dimensions: 256 }
  }
}

function named(keys: readonly ProviderName[]): string {
  return keys.length === 0 ? "no key" : `a key for ${keys.join(" and ")}`
}

/** Sets of keys as the rows of a table of tests: what each is called, and the providers it holds a key for. */
function rows(sets: readonly (readonly ProviderName[])[]): [label: string, keys: ProviderName[]][] {
  return sets.map((keys) => [named(keys), [...keys]])
}

describe("the model settings and the core's own lists", () => {
  test("name the same roles, providers and efforts, so that whatever the settings can hold the core can use", () => {
    expectTypeOf<keyof Settings["models.roles"]>().toEqualTypeOf<TextRole>()
    expectTypeOf<NonNullable<Settings["models.roles"][TextRole]>>().toEqualTypeOf<RoleModel>()
    expectTypeOf<NonNullable<Settings["models.embedding"]>>().toEqualTypeOf<EmbeddingModel>()
    expectTypeOf<keyof Settings["models.endpoints"]>().toEqualTypeOf<ProviderName>()
    expectTypeOf<NonNullable<Settings["models.roles"][TextRole]>["effort"]>().toEqualTypeOf<Effort>()
  })

  test("give every role a language model has a place in the settings, and the role that embeds none there", () => {
    expect(Object.keys(SETTINGS["models.roles"].default)).toEqual(MODEL_ROLES.filter((role) => role !== "embed"))
    expect(TEXT_ROLES).toEqual(MODEL_ROLES.filter((role) => role !== "embed"))
  })

  test("give every provider a place for an endpoint", () => {
    expect(Object.keys(SETTINGS["models.endpoints"].schema.shape)).toEqual([...PROVIDER_NAMES])
  })
})

describe("keyNameOf", () => {
  test.each(PROVIDER_NAMES)("names the key of %s as the protocol does", (provider) => {
    expect(keyNameOf(provider)).toBe(`${provider}.apiKey`)
    expect(SECRET_NAMES).toContain(keyNameOf(provider))
  })
})

describe.each(TEXT_ROLES)("resolveRole for %s", (role) => {
  test.each(rows(KEYS.filter((keys) => keys.length > 0)))(
    "with nothing set and %s, is the catalog's choice for the first provider that has a key, OpenAI before Anthropic",
    (_label, keys) => {
      const provider = keys.includes("openai") ? "openai" : "anthropic"

      expect(resolveRole(role, settingsAsNew(), holding(keys), CATALOG)).toEqual({ provider, ...CATALOG[provider].roles[role] })
    }
  )

  test("with nothing set and no key, is not configured, and the error names every key that would do", () => {
    const thrown = thrownBy(() => resolveRole(role, settingsAsNew(), holding([]), CATALOG))

    expect(thrown).toBeInstanceOf(RpcError)
    expect(thrown).toMatchObject({
      code: "not_configured",
      message: `no model serves the role ${role}: none of the keys openai.apiKey, anthropic.apiKey is set`,
      details: { missing: ["openai.apiKey", "anthropic.apiKey"] }
    })
  })

  test.each(
    PROVIDER_NAMES.flatMap((provider) => rows(KEYS.filter((keys) => keys.includes(provider))).map((row) => [provider, ...row] as const))
  )("set to %s, with %s, is what the settings say", (provider, _label, keys) => {
    expect(resolveRole(role, withRole(role, provider), holding(keys), CATALOG)).toEqual({
      provider,
      model: `made-up-${provider}-numbat`,
      effort: "high"
    })
  })

  // A role the user gave to one provider is never served by the other, whatever keys there are.
  test.each(
    PROVIDER_NAMES.flatMap((provider) => rows(KEYS.filter((keys) => !keys.includes(provider))).map((row) => [provider, ...row] as const))
  )("set to %s, with %s, is not configured, and the error names that provider's key", (provider, _label, keys) => {
    const thrown = thrownBy(() => resolveRole(role, withRole(role, provider), holding(keys), CATALOG))

    expect(thrown).toBeInstanceOf(RpcError)
    expect(thrown).toMatchObject({
      code: "not_configured",
      message: `the role ${role} is set to ${provider}, and the key ${provider}.apiKey is not set`,
      details: { missing: [`${provider}.apiKey`] }
    })
  })

  test("is not changed by what the settings say of another role", () => {
    const other = TEXT_ROLES.find((name) => name !== role) ?? role

    expect(resolveRole(role, withRole(other, "anthropic"), holding(["openai", "anthropic"]), CATALOG)).toEqual({
      provider: "openai",
      ...CATALOG.openai.roles[role]
    })
  })
})

describe("resolveRole", () => {
  test("goes by the keys of the model providers alone: a key for speech serves no role", () => {
    const speechOnly = memorySecrets({ "assemblyai.apiKey": "made-up-key", "deepgram.apiKey": "made-up-key" })

    expect(thrownBy(() => resolveRole("classify", settingsAsNew(), speechOnly, CATALOG))).toMatchObject({ code: "not_configured" })
  })

  test("says nothing of a key but its name", () => {
    const thrown = thrownBy(() => resolveRole("classify", withRole("classify", "openai"), holding(["anthropic"]), CATALOG))

    expect(JSON.stringify([thrown, String(thrown)])).not.toContain("made-up-anthropic-key")
  })
})

describe.each(TEXT_ROLES)("servingModel for %s", (role) => {
  test("with nothing set and no key, is none", () => {
    expect(servingModel(role, settingsAsNew(), holding([]), CATALOG)).toBeNull()
  })

  test.each(rows(KEYS.filter((keys) => keys.length > 0)))(
    "with nothing set and %s, is the catalog's choice for the first provider that has a key, OpenAI before Anthropic",
    (_label, keys) => {
      const provider = keys.includes("openai") ? "openai" : "anthropic"

      expect(servingModel(role, settingsAsNew(), holding(keys), CATALOG)).toEqual({ provider, ...CATALOG[provider].roles[role] })
    }
  )

  test.each(
    PROVIDER_NAMES.flatMap((provider) => rows(KEYS.filter((keys) => keys.includes(provider))).map((row) => [provider, ...row] as const))
  )("set to %s, with %s, is what the settings say", (provider, _label, keys) => {
    expect(servingModel(role, withRole(role, provider), holding(keys), CATALOG)).toEqual({
      provider,
      model: `made-up-${provider}-numbat`,
      effort: "high"
    })
  })

  // Never the other provider's model in its place, whatever keys there are.
  test.each(
    PROVIDER_NAMES.flatMap((provider) => rows(KEYS.filter((keys) => !keys.includes(provider))).map((row) => [provider, ...row] as const))
  )("set to %s, with %s, is none", (provider, _label, keys) => {
    expect(servingModel(role, withRole(role, provider), holding(keys), CATALOG)).toBeNull()
  })
})

describe("servingModel", () => {
  test.each([
    ["an error", new Error("the keychain could not be read")],
    ["a refusal of another kind", new RpcError("unavailable", "the keychain could not be read")]
  ])("throws %s that asking for a key throws, as it was thrown: only a role no key serves is none", (_what, failure) => {
    const failing: Secrets = {
      ...holding(["openai"]),
      has() {
        throw failure
      }
    }

    expect(thrownBy(() => servingModel("extract", settingsAsNew(), failing, CATALOG))).toBe(failure)
    expect(thrownBy(() => servingModel("extract", withRole("extract", "anthropic"), failing, CATALOG))).toBe(failure)
  })
})

describe("resolveEmbedding", () => {
  const WITH_OPENAI = rows(KEYS.filter((keys) => keys.includes("openai")))
  const WITHOUT_OPENAI = rows(KEYS.filter((keys) => !keys.includes("openai")))

  test.each(WITH_OPENAI)("with nothing set and %s, is the catalog's embedding model for OpenAI", (_label, keys) => {
    expect(resolveEmbedding(settingsAsNew(), holding(keys), CATALOG)).toEqual({
      provider: "openai",
      model: "made-up-numbat-embedding",
      dimensions: 16
    })
  })

  test.each(WITHOUT_OPENAI)("with nothing set and %s, is none: no provider that has an embedding model has a key", (_label, keys) => {
    expect(resolveEmbedding(settingsAsNew(), holding(keys), CATALOG)).toBeNull()
  })

  test.each(WITH_OPENAI)("set to OpenAI, with %s, is what the settings say", (_label, keys) => {
    expect(resolveEmbedding(withEmbedding("openai"), holding(keys), CATALOG)).toEqual({
      provider: "openai",
      model: "made-up-openai-embedding",
      dimensions: 256
    })
  })

  // Vectors of one provider are never made by another in its place: without the key there are none.
  test.each(WITHOUT_OPENAI)("set to OpenAI, with %s, is none", (_label, keys) => {
    expect(resolveEmbedding(withEmbedding("openai"), holding(keys), CATALOG)).toBeNull()
  })

  test.each(rows(KEYS))("set to a provider that has no embedding model, with %s, is none", (_label, keys) => {
    expect(resolveEmbedding(withEmbedding("anthropic"), holding(keys), CATALOG)).toBeNull()
  })

  test("goes by what the catalog says each provider has, and takes the first that has both a model and a key", () => {
    const swapped: ModelCatalog = {
      openai: { ...CATALOG.openai, embedding: null },
      anthropic: { ...CATALOG.anthropic, embedding: { model: "made-up-bilby-embedding", dimensions: 32 } }
    }
    const both: ModelCatalog = { ...CATALOG, anthropic: swapped.anthropic }

    expect(resolveEmbedding(settingsAsNew(), holding(["openai", "anthropic"]), swapped)).toEqual({
      provider: "anthropic",
      model: "made-up-bilby-embedding",
      dimensions: 32
    })
    expect(resolveEmbedding(settingsAsNew(), holding(["openai"]), swapped)).toBeNull()
    expect(resolveEmbedding(settingsAsNew(), holding(["openai", "anthropic"]), both)?.provider).toBe("openai")
    expect(resolveEmbedding(settingsAsNew(), holding(["anthropic"]), both)?.provider).toBe("anthropic")
  })
})
