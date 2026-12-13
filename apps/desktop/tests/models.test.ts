import fs from "node:fs"
import path from "node:path"
import { fileURLToPath } from "node:url"
import { MODELS_NOT_LISTED, SETTINGS, WINDOW_SETTING_CHANGES_SCHEMA } from "@kuroko/protocol"
import { describe, expect, it } from "vitest"
import {
  CORE_CHOICE,
  effortNoteInWords,
  EFFORTS,
  embeddingDraft,
  isEffort,
  isProvider,
  listedModelNote,
  METERED_ROLES,
  modelListAskingInWords,
  modelListInWords,
  modelOptions,
  modelSave,
  NO_EDITS,
  PROVIDERS,
  roleDraft,
  roleRows,
  showModelsInWords,
  withProvider,
  type ModelListing,
  type ModelSettings
} from "../src/renderer/lib/models"
import { failureInWords } from "../src/renderer/lib/unread"

const ROLES_SCHEMA = SETTINGS["models.roles"].schema
const EMBEDDING_SCHEMA = SETTINGS["models.embedding"].schema
/** What a role is given when it is not left to the core, as the protocol's setting has it. */
const ROLE_MODEL_SHAPE = ROLES_SCHEMA.shape["answer.fast"].unwrap().shape

/** The settings as a core that was never changed holds them: every model left to the core. */
const UNCHANGED: ModelSettings = {
  "models.roles": SETTINGS["models.roles"].default,
  "models.embedding": SETTINGS["models.embedding"].default
}
const SONNET = { provider: "anthropic", model: "claude-made-up-5", effort: "medium" } as const
const SMALL = { provider: "openai", model: "embedding-made-up-3", dimensions: 512 } as const

/** What a save comes to: the changes it would send, which have to be ones the protocol takes from a window. */
function changesOf(save: ReturnType<typeof modelSave>): unknown {
  if (!("changes" in save)) throw new Error(`nothing to save: ${save.missing}`)
  expect(WINDOW_SETTING_CHANGES_SCHEMA.safeParse(save.changes).success).toBe(true)
  return save.changes
}

/** A made-up model as a provider's list reaches the window: one that answers, that its provider keeps and that Kuroko can price. */
function listedModel(id: string, more: Partial<ModelListing> = {}): ModelListing {
  return { id, name: id, kind: "answer", deprecated: false, priced: true, ...more }
}

/** A provider's list that holds every kind of model, in an order that mixes them. */
const EVERY_KIND = [
  listedModel("made-up-embedding-1", { kind: "embedding" }),
  listedModel("made-up-wombat-2"),
  listedModel("made-up-image-1", { kind: "other" }),
  listedModel("made-up-quoll-mini"),
  listedModel("made-up-embedding-2", { kind: "embedding" }),
  listedModel("made-up-voice-1", { kind: "other" })
]

describe("the rows of the Models section", () => {
  it("are one for each role the protocol's setting has, in its order, each with the role in words", () => {
    const rows = roleRows(UNCHANGED["models.roles"])

    expect(rows.map(({ role }) => role)).toEqual(Object.keys(ROLES_SCHEMA.shape))
    expect(rows.map(({ label }) => label)).toEqual(["Fast answers", "Deep answers", "Classifying", "Reading for search"])
    expect(rows.every(({ about }) => about.length > 0)).toBe(true)
  })

  it("follow the setting the core sent, and leave out what is no role", () => {
    const { classify, extract } = UNCHANGED["models.roles"]
    const sent = { extract, classify, "made.up": null }

    expect(roleRows(sent as unknown as ModelSettings["models.roles"]).map(({ role }) => role)).toEqual(["extract", "classify"])
  })
})

describe("the names the core counts its model calls under", () => {
  // The embedding model's calls are counted under a name of their own, which no setting has.
  it("are the roles of the protocol's setting, in its order and in the section's words, then the embedding model's", () => {
    expect(METERED_ROLES.map(({ role }) => role)).toEqual([...Object.keys(ROLES_SCHEMA.shape), "embed"])
    expect(METERED_ROLES.map(({ label }) => label)).toEqual([
      "Fast answers",
      "Deep answers",
      "Classifying",
      "Reading for search",
      "Embedding"
    ])
  })
})

describe("the choices a control offers", () => {
  it("are every provider the protocol's setting takes, by name", () => {
    expect(PROVIDERS.map(({ provider }) => provider)).toEqual(ROLE_MODEL_SHAPE.provider.options)
    expect(PROVIDERS.map(({ label }) => label)).toEqual(["OpenAI", "Anthropic"])
    expect(ROLE_MODEL_SHAPE.provider.options.every(isProvider)).toBe(true)
  })

  it("are every effort the protocol's setting takes, from none to the most", () => {
    expect(EFFORTS.map(({ effort }) => effort)).toEqual(ROLE_MODEL_SHAPE.effort.options)
    expect(EFFORTS.map(({ label }) => label)).toEqual(["No thinking", "Low effort", "Medium effort", "High effort"])
    expect(ROLE_MODEL_SHAPE.effort.options.every(isEffort)).toBe(true)
  })

  it("are not what a page could send in their place", () => {
    expect([CORE_CHOICE, "", "google", "constructor", "toString"].filter(isProvider)).toEqual([])
    expect(["", "max", "constructor", "toString"].filter(isEffort)).toEqual([])
  })
})

describe("what is said under an effort that is chosen", () => {
  // The core asks a model not to think only when it knows how that model is told so, and no window is told which those are.
  it("is that not every model can be asked not to think, and what the core asks of one that cannot", () => {
    expect(effortNoteInWords("none")).toBe(
      "Not every model can be asked not to think. One that cannot is asked for low effort instead, and may still think before it answers."
    )
  })

  it("is nothing for an effort that every model takes", () => {
    const taken = EFFORTS.map(({ effort }) => effort).filter((effort) => effort !== "none")

    expect(taken).toEqual(["low", "medium", "high"])
    expect(taken.map(effortNoteInWords)).toEqual([null, null, null])
  })
})

describe("what a role's controls show", () => {
  it("is the core's own choice for a role the setting leaves to the core, with no model and the least effort every model takes", () => {
    expect(roleDraft(null)).toEqual({ provider: CORE_CHOICE, model: "", effort: "low" })
  })

  it("is the provider, the model and the effort the setting names", () => {
    expect(roleDraft(SONNET)).toEqual(SONNET)
  })

  it("is the embedding model the setting names, its vector's length as text, or the core's own choice", () => {
    expect(embeddingDraft(null)).toEqual({ provider: CORE_CHOICE, model: "", dimensions: "" })
    expect(embeddingDraft(SMALL)).toEqual({ provider: "openai", model: "embedding-made-up-3", dimensions: "512" })
  })

  it("loses its model when another provider is picked, and nothing when the same one is", () => {
    const draft = roleDraft(SONNET)

    expect(withProvider(draft, "openai")).toEqual({ provider: "openai", model: "", effort: "medium" })
    expect(withProvider(draft, CORE_CHOICE)).toEqual({ provider: CORE_CHOICE, model: "", effort: "medium" })
    expect(withProvider(draft, "anthropic")).toBe(draft)
    expect(withProvider(embeddingDraft(SMALL), "anthropic")).toEqual({ provider: "anthropic", model: "", dimensions: "512" })
  })
})

describe("what saving the Models section sends", () => {
  it("is nothing while nothing was changed", () => {
    expect(changesOf(modelSave(UNCHANGED, NO_EDITS))).toEqual({})
  })

  it("is nothing for controls that were touched and show what the core holds", () => {
    const stored = { ...UNCHANGED, "models.roles": { ...UNCHANGED["models.roles"], "answer.deep": SONNET }, "models.embedding": SMALL }
    const edits = { roles: { "answer.fast": roleDraft(null), "answer.deep": roleDraft(SONNET) }, embedding: embeddingDraft(SMALL) }

    expect(changesOf(modelSave(stored, edits))).toEqual({})
  })

  it("is every role, the one that was changed with the others as the core holds them", () => {
    const stored = { ...UNCHANGED, "models.roles": { ...UNCHANGED["models.roles"], "answer.deep": SONNET } }
    const edits = { roles: { classify: { provider: "openai", model: "gpt-made-up", effort: "none" } } } as const

    expect(changesOf(modelSave(stored, edits))).toEqual({
      "models.roles": {
        "answer.fast": null,
        "answer.deep": SONNET,
        classify: { provider: "openai", model: "gpt-made-up", effort: "none" },
        extract: null
      }
    })
  })

  it("names a model without the blanks typed around it", () => {
    const edits = { roles: { extract: { provider: "anthropic", model: "  claude-made-up-5 \t", effort: "high" } } } as const

    expect(changesOf(modelSave(UNCHANGED, edits))).toMatchObject({
      "models.roles": { extract: { provider: "anthropic", model: "claude-made-up-5", effort: "high" } }
    })
  })

  it("leaves a role to the core again when Default is picked for it", () => {
    const stored = { ...UNCHANGED, "models.roles": { ...UNCHANGED["models.roles"], "answer.deep": SONNET } }
    const edits = { roles: { "answer.deep": withProvider(roleDraft(SONNET), CORE_CHOICE) } }

    expect(changesOf(modelSave(stored, edits))).toEqual({ "models.roles": UNCHANGED["models.roles"] })
  })

  it.each(["", "   "])("waits for the model of a role that has a provider and the model %j, and says which role", (model) => {
    const edits = { roles: { "answer.deep": { provider: "openai", model, effort: "low" } } } as const

    expect(modelSave(UNCHANGED, edits)).toEqual({
      missing: "Deep answers has a provider and no model. Type the model's name, or choose Default."
    })
  })

  it("is the embedding model alone when only that was changed, its vector's length as a number", () => {
    const edits = { roles: {}, embedding: { provider: "openai", model: "embedding-made-up-3", dimensions: " 512 " } } as const

    expect(changesOf(modelSave(UNCHANGED, edits))).toEqual({ "models.embedding": SMALL })
  })

  it("is both settings when a role and the embedding model were changed", () => {
    const edits = { roles: { "answer.fast": roleDraft(SONNET) }, embedding: embeddingDraft(SMALL) }

    expect(changesOf(modelSave(UNCHANGED, edits))).toEqual({
      "models.roles": { ...UNCHANGED["models.roles"], "answer.fast": SONNET },
      "models.embedding": SMALL
    })
  })

  it("leaves the embedding model to the core again when Default is picked for it", () => {
    const stored = { ...UNCHANGED, "models.embedding": SMALL }
    const edits = { roles: {}, embedding: withProvider(embeddingDraft(SMALL), CORE_CHOICE) }

    expect(changesOf(modelSave(stored, edits))).toEqual({ "models.embedding": null })
  })

  // A window takes no schema from the protocol, so the lengths it lets through are written out: this holds the two together.
  it.each(["1", "512", "4096"])("takes the vector length %s, which the protocol's setting takes as well", (dimensions) => {
    const edits = { roles: {}, embedding: { provider: "openai", model: "embedding-made-up-3", dimensions } } as const

    expect(changesOf(modelSave(UNCHANGED, edits))).toEqual({ "models.embedding": { ...SMALL, dimensions: Number(dimensions) } })
    expect(EMBEDDING_SCHEMA.safeParse({ ...SMALL, dimensions: Number(dimensions) }).success).toBe(true)
  })

  it.each(["", "0", "4097", "12.5", "-3", "1e3", "five hundred"])(
    "waits for a vector length in place of %j, and says what one is",
    (dimensions) => {
      const edits = { roles: {}, embedding: { provider: "openai", model: "embedding-made-up-3", dimensions } } as const

      expect(modelSave(UNCHANGED, edits)).toEqual({
        missing: "Embedding needs its model's name and the length of its vectors, a whole number from 1 to 4,096, or choose Default."
      })
    }
  )

  it("holds the longest vector to the protocol's own limit", () => {
    expect(EMBEDDING_SCHEMA.safeParse({ ...SMALL, dimensions: 4_096 }).success).toBe(true)
    expect(EMBEDDING_SCHEMA.safeParse({ ...SMALL, dimensions: 4_097 }).success).toBe(false)
    expect(EMBEDDING_SCHEMA.safeParse({ ...SMALL, dimensions: 0 }).success).toBe(false)
  })

  it("waits for the name of an embedding model that has a provider and none", () => {
    const edits = { roles: {}, embedding: { provider: "openai", model: " ", dimensions: "512" } } as const

    expect(modelSave(UNCHANGED, edits)).toHaveProperty("missing")
  })
})

describe("the models a row's field offers from its provider's list", () => {
  it("are for a role the models that answer, then those Kuroko cannot tell, each in the order the provider listed them", () => {
    expect(modelOptions(EVERY_KIND, "role").map(({ id }) => id)).toEqual([
      "made-up-wombat-2",
      "made-up-quoll-mini",
      "made-up-image-1",
      "made-up-voice-1"
    ])
  })

  it("are for the embedding model the models that make vectors, then those Kuroko cannot tell, each in the order the provider listed them", () => {
    expect(modelOptions(EVERY_KIND, "embedding").map(({ id }) => id)).toEqual([
      "made-up-embedding-1",
      "made-up-embedding-2",
      "made-up-image-1",
      "made-up-voice-1"
    ])
  })

  // Every model Anthropic lists answers: it has no embedding model.
  it("are none for the embedding model from a list of models that all answer", () => {
    expect(modelOptions([listedModel("claude-made-up-5"), listedModel("claude-made-up-6")], "embedding")).toEqual([])
  })

  it("are each under the provider's name for it, marked where the provider is retiring it and where Kuroko has no price for it", () => {
    const marked = [
      listedModel("claude-made-up-5", { name: "Claude Made-up 5" }),
      listedModel("claude-made-up-4", { name: "Claude Made-up 4", deprecated: true }),
      listedModel("claude-made-up-x", { name: "Claude Made-up X", priced: false }),
      listedModel("claude-made-up-3", { name: "Claude Made-up 3", deprecated: true, priced: false })
    ]

    expect(modelOptions(marked, "role")).toEqual([
      { id: "claude-made-up-5", label: "Claude Made-up 5" },
      { id: "claude-made-up-4", label: "Claude Made-up 4, retiring" },
      { id: "claude-made-up-x", label: "Claude Made-up X, no price" },
      { id: "claude-made-up-3", label: "Claude Made-up 3, retiring, no price" }
    ])
  })
})

describe("what is said under a model its provider's list holds", () => {
  const RETIRING = "OpenAI is retiring this model."
  const NO_PRICE =
    "Kuroko has no price for this model, so Usage leaves its calls out of what it says they cost, and nothing Kuroko does by itself runs on it."
  const LISTING = [
    listedModel("made-up-kept"),
    listedModel("made-up-retiring", { deprecated: true }),
    listedModel("made-up-unpriced", { priced: false }),
    listedModel("made-up-both", { deprecated: true, priced: false })
  ]

  it("is that its provider is retiring it, and on a line of its own that Kuroko has no price for it", () => {
    expect(listedModelNote(LISTING, "made-up-both", "openai")).toEqual([RETIRING, NO_PRICE])
  })

  it("is either line alone for a model that is only retiring, or only has no price", () => {
    expect(listedModelNote(LISTING, "made-up-retiring", "openai")).toEqual([RETIRING])
    expect(listedModelNote(LISTING, "made-up-unpriced", "openai")).toEqual([NO_PRICE])
  })

  it("is nothing for a model its provider keeps and Kuroko can price", () => {
    expect(listedModelNote(LISTING, "made-up-kept", "openai")).toEqual([])
  })

  it("is not said of a model the list does not hold, of which nothing is known", () => {
    expect(listedModelNote(LISTING, "made-up-typed", "openai")).toBeNull()
    expect(listedModelNote(LISTING, "", "openai")).toBeNull()
    expect(listedModelNote([], "made-up-both", "openai")).toBeNull()
  })

  // A name is saved without the blanks typed around it, so that is the model the row names.
  it("is of the model named, without the blanks typed around its name", () => {
    expect(listedModelNote(LISTING, "  made-up-retiring \t", "openai")).toEqual([RETIRING])
  })

  it("names the provider that is retiring the model", () => {
    expect(listedModelNote(LISTING, "made-up-retiring", "anthropic")).toEqual(["Anthropic is retiring this model."])
  })

  // Usage sums the calls it can price and still shows a cost for the role, so a cost it does not know is never what it says.
  it("says that Usage leaves the calls of a model with no price out of their cost, never that the cost is unknown", () => {
    const said = [
      ...(listedModelNote(LISTING, "made-up-unpriced", "openai") ?? []),
      ...modelOptions(LISTING, "role").map(({ label }) => label)
    ]

    expect(said[0]).toMatch(/Usage leaves its calls out of what it says they cost/)
    for (const words of said) expect(words).not.toMatch(/unknown/i)
  })
})

describe("what a row says of asking its provider for the models", () => {
  it("names the provider on the button, and as the one asked while the list is awaited", () => {
    expect(showModelsInWords("openai")).toBe("Show OpenAI's models")
    expect(showModelsInWords("anthropic")).toBe("Show Anthropic's models")
    expect(modelListAskingInWords("openai", false)).toBe("Asking OpenAI for its models…")
    expect(modelListAskingInWords("anthropic", false)).toBe("Asking Anthropic for its models…")
  })

  // The request, and the key with it, goes to an address the settings give a provider in place of its own.
  it("names the address set for the provider as the one asked, where the settings give one", () => {
    expect(modelListAskingInWords("openai", true)).toBe("Asking the address set for OpenAI for its models…")
    expect(modelListAskingInWords("anthropic", true)).toBe("Asking the address set for Anthropic for its models…")
  })
})

describe("what a row says when its provider's models were not listed", () => {
  it("sends the user to Keys for a provider whose key the core does not hold", () => {
    expect(modelListInWords("openai", { code: "not_configured" })).toBe("Add OpenAI's key under Keys to see its models.")
    expect(modelListInWords("anthropic", { code: "not_configured" })).toBe("Add Anthropic's key under Keys to see its models.")
  })

  it("says that the provider asks for a wait, and that a name can still be typed", () => {
    expect(modelListInWords("anthropic", { code: "rate_limited" })).toBe(
      "Anthropic asks Kuroko to wait before it lists its models again. You can still type a model's name."
    )
  })

  // A key that may not list models may still answer: the words under the core's key say so, as every section says them.
  it("says what a key the provider refused may lack, in the words of the core's message key", () => {
    const refused = { code: "provider_error", messageKey: MODELS_NOT_LISTED } as const

    expect(modelListInWords("openai", refused)).toBe(failureInWords(refused))
    expect(modelListInWords("openai", refused)).toBe(
      "The provider would not list its models for this key. The key may lack that permission, which says nothing of whether it answers. You can still type a model's name."
    )
  })

  it("says that the core is not running, as every section says it", () => {
    expect(modelListInWords("openai", { code: "unavailable" })).toBe(failureInWords({ code: "unavailable" }))
    expect(modelListInWords("openai", { code: "unavailable" })).toBe("Kuroko's core is not running right now. Try again in a moment.")
  })

  it.each(["provider_error", "internal"] as const)("names the provider and the code of any other failure: %s", (code) => {
    expect(modelListInWords("openai", { code })).toBe(
      `Kuroko couldn't read OpenAI's list of models (${code}). You can still type a model's name.`
    )
  })
})

// scripts/i18n.mjs lists every text passed to t(), so a text in that list is one a translation can replace.
describe("every one of the texts of a provider's list of models", () => {
  it("is in the list the interface keeps for translation", () => {
    const file = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../src/shared/i18n/locales/en.json")
    const listed = JSON.parse(fs.readFileSync(file, "utf8")) as string[]
    const [unpriced] = listedModelNote([listedModel("made-up-unpriced", { priced: false })], "made-up-unpriced", "openai") ?? []
    const told = [
      unpriced,
      modelListInWords("openai", { code: "unavailable" }),
      modelListInWords("openai", { code: "provider_error", messageKey: MODELS_NOT_LISTED }),
      // The others name a provider, a model or a code, so the list holds them as they are written.
      "Show {provider}'s models",
      "Asking {provider} for its models…",
      "Asking the address set for {provider} for its models…",
      "{name}, retiring",
      "{name}, no price",
      "{name}, retiring, no price",
      "{provider} is retiring this model.",
      "Add {provider}'s key under Keys to see its models.",
      "{provider} asks Kuroko to wait before it lists its models again. You can still type a model's name.",
      "Kuroko couldn't read {provider}'s list of models ({code}). You can still type a model's name."
    ]

    for (const text of told) expect(listed).toContain(text)
  })
})
