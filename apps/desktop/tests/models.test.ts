import { SETTINGS, WINDOW_SETTING_CHANGES_SCHEMA } from "@kuroko/protocol"
import { describe, expect, it } from "vitest"
import {
  CORE_CHOICE,
  effortNoteInWords,
  EFFORTS,
  embeddingDraft,
  isEffort,
  isProvider,
  METERED_ROLES,
  modelSave,
  NO_EDITS,
  PROVIDERS,
  roleDraft,
  roleRows,
  withProvider,
  type ModelSettings
} from "../src/renderer/lib/models"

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

describe("the rows of the Models section", () => {
  it("are one for each role the protocol's setting has, in its order, each with the role in words", () => {
    const rows = roleRows(UNCHANGED["models.roles"])

    expect(rows.map(({ role }) => role)).toEqual(Object.keys(ROLES_SCHEMA.shape))
    expect(rows.map(({ label }) => label)).toEqual(["Fast answers", "Deep answers", "Classifying", "Extracting"])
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
    expect(METERED_ROLES.map(({ label }) => label)).toEqual(["Fast answers", "Deep answers", "Classifying", "Extracting", "Embedding"])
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
