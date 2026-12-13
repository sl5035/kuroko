import type { MethodResult, Settings } from "@kuroko/protocol"
import { t } from "@shared/i18n"
import type { CoreFailure } from "@shared/ipc"
import { counted } from "./diagnostics"
import { failureInWords } from "./unread"

/** The settings the Models section shows and changes. */
export type ModelSettings = Pick<Settings, "models.roles" | "models.embedding">

type Roles = ModelSettings["models.roles"]
type Embedding = ModelSettings["models.embedding"]

/** A role a language model serves, as the protocol's setting of the roles names it. */
type ModelRole = keyof Roles
type RoleModel = Roles[ModelRole]
/** A provider of language models, as a setting names it. */
export type Provider = NonNullable<RoleModel>["provider"]
type Effort = NonNullable<RoleModel>["effort"]

/** The first choice of every control: the model is left to the core. */
export const CORE_CHOICE = "default"
export type ProviderChoice = Provider | typeof CORE_CHOICE

/** What the controls of one role hold. A provider that was just picked has no model yet. */
export interface RoleDraft {
  provider: ProviderChoice
  model: string
  effort: Effort
}

/** What the controls of the embedding model hold, the length of its vectors as it was typed. */
export interface EmbeddingDraft {
  provider: ProviderChoice
  model: string
  dimensions: string
}

/** What was changed in the section and is not saved. A control that is not among it shows what the core holds. */
export interface ModelEdits {
  roles: Partial<Record<ModelRole, RoleDraft>>
  embedding?: EmbeddingDraft
}

/** One model as `models.list` answers with it. */
export type ModelListing = MethodResult<"models.list">["models"][number]

/** A model a row's field offers: its id, which is what the field takes, under its name and what Kuroko knows of it. */
interface ModelOption {
  id: string
  label: string
}

/** What saving would do: change these settings, none of them when the edits change nothing, or wait for what is still to fill in. */
type ModelSave = { changes: Partial<ModelSettings> } | { missing: string }

export const NO_EDITS: ModelEdits = { roles: {} }

/** The longest vector the protocol's setting takes, which a test holds this to. */
const MOST_DIMENSIONS = 4_096
/** What a role is asked for when it is first given a provider: the least effort that every model takes. */
const STARTING_EFFORT: Effort = "low"

// A line for each role, provider and effort the protocol's settings have, which the compiler asks for: a window takes
// no list from the protocol's code.
const ROLE_WORDS: Record<ModelRole, { label: string; about: string }> = {
  "answer.fast": { label: t("Fast answers"), about: t("Answers while the question is still open. Speed counts most.") },
  "answer.deep": { label: t("Deep answers"), about: t("Answers that are worth a longer wait. Quality counts most.") },
  classify: { label: t("Classifying"), about: t("Telling what is a question, and checking a claim. Speed and price count most.") },
  extract: {
    label: t("Reading for search"),
    about: t("Reading what people write and say, in the background: what each excerpt settles, so that search finds it. Price counts most.")
  }
}
const PROVIDER_WORDS: Record<Provider, string> = { openai: t("OpenAI"), anthropic: t("Anthropic") }
const EFFORT_WORDS: Record<Effort, string> = {
  none: t("No thinking"),
  low: t("Low effort"),
  medium: t("Medium effort"),
  high: t("High effort")
}

/** What the section's choices mean. It names the providers in the order the core tries them, so another provider changes it. */
export const MODEL_CHOICES_IN_WORDS = t(
  "Kuroko gives each kind of work to a model. Default leaves the model to Kuroko: its own choice for the first provider that has a key, OpenAI before Anthropic. A role you give to a provider stays there: without that provider's key it fails, and no other provider is asked."
)

function isModelRole(role: string): role is ModelRole {
  return Object.hasOwn(ROLE_WORDS, role)
}

export function isProvider(value: string): value is Provider {
  return Object.hasOwn(PROVIDER_WORDS, value)
}

export function isEffort(value: string): value is Effort {
  return Object.hasOwn(EFFORT_WORDS, value)
}

/** The providers a control offers after the core's own choice, each by its name. */
export const PROVIDERS: Array<{ provider: Provider; label: string }> = Object.keys(PROVIDER_WORDS)
  .filter(isProvider)
  .map((provider) => ({ provider, label: PROVIDER_WORDS[provider] }))

/** How much a model may be asked to think before it answers, from not at all to the most. */
export const EFFORTS: Array<{ effort: Effort; label: string }> = Object.keys(EFFORT_WORDS)
  .filter(isEffort)
  .map((effort) => ({ effort, label: EFFORT_WORDS[effort] }))

/**
 * What to know of an effort before it is saved, or null. The core asks a model not to think only where it knows how
 * that model is told so, and no window is told which models those are.
 */
export function effortNoteInWords(effort: Effort): string | null {
  if (effort !== "none") return null
  return t(
    "Not every model can be asked not to think. One that cannot is asked for low effort instead, and may still think before it answers."
  )
}

/**
 * The names the core counts its model calls under, each in the words it has in this section, in the section's order:
 * the roles, then the embedding model's own name, which no setting has.
 */
export const METERED_ROLES: ReadonlyArray<{ role: string; label: string }> = [
  ...Object.keys(ROLE_WORDS)
    .filter(isModelRole)
    .map((role) => ({ role, label: ROLE_WORDS[role].label })),
  { role: "embed", label: t("Embedding") }
]

/** A row for each role the core's setting names, in the setting's own order, with the role in words. */
export function roleRows(roles: Roles): Array<{ role: ModelRole; label: string; about: string }> {
  return Object.keys(roles)
    .filter(isModelRole)
    .map((role) => ({ role, ...ROLE_WORDS[role] }))
}

/** What a role's controls show for what the core holds: its own choice, or the model the setting names. */
export function roleDraft(stored: RoleModel): RoleDraft {
  return stored ?? { provider: CORE_CHOICE, model: "", effort: STARTING_EFFORT }
}

/** What the embedding model's controls show for what the core holds. */
export function embeddingDraft(stored: Embedding): EmbeddingDraft {
  return stored === null ? { provider: CORE_CHOICE, model: "", dimensions: "" } : { ...stored, dimensions: String(stored.dimensions) }
}

/** The controls once another provider is picked: the model that was named is the provider's before, so it goes. */
export function withProvider<D extends { provider: ProviderChoice; model: string }>(draft: D, provider: ProviderChoice): D {
  return provider === draft.provider ? draft : { ...draft, provider, model: "" }
}

/** A role's controls as the setting's value: null for the core's choice, undefined while no model is named. */
function roleValue({ provider, model, effort }: RoleDraft): RoleModel | undefined {
  if (provider === CORE_CHOICE) return null
  return model.trim() === "" ? undefined : { provider, model: model.trim(), effort }
}

/** The length of a vector as it was typed: a whole number from 1 to the longest the setting takes, or null. */
function vectorLength(typed: string): number | null {
  if (!/^\d+$/.test(typed.trim())) return null
  const length = Number(typed.trim())
  return length >= 1 && length <= MOST_DIMENSIONS ? length : null
}

function embeddingValue({ provider, model, dimensions }: EmbeddingDraft): Embedding | undefined {
  if (provider === CORE_CHOICE) return null
  const length = vectorLength(dimensions)
  return model.trim() === "" || length === null ? undefined : { provider, model: model.trim(), dimensions: length }
}

function sameRole(one: RoleModel, other: RoleModel): boolean {
  if (one === null || other === null) return one === other
  return one.provider === other.provider && one.model === other.model && one.effort === other.effort
}

function sameEmbedding(one: Embedding, other: Embedding): boolean {
  if (one === null || other === null) return one === other
  return one.provider === other.provider && one.model === other.model && one.dimensions === other.dimensions
}

/**
 * What saving the edits would do to what the core holds. A setting is sent whole, so the roles that were not touched
 * go with the one that was, as the core holds them.
 */
export function modelSave(stored: ModelSettings, edits: ModelEdits): ModelSave {
  const roles = { ...stored["models.roles"] }
  for (const { role, label } of roleRows(roles)) {
    const draft = edits.roles[role]
    if (draft === undefined) continue
    const value = roleValue(draft)
    if (value === undefined) {
      return { missing: t("{role} has a provider and no model. Type the model's name, or choose Default.", { role: label }) }
    }
    roles[role] = value
  }
  const embedding = edits.embedding === undefined ? stored["models.embedding"] : embeddingValue(edits.embedding)
  if (embedding === undefined) {
    return {
      missing: t("Embedding needs its model's name and the length of its vectors, a whole number from 1 to {most}, or choose Default.", {
        most: counted(MOST_DIMENSIONS)
      })
    }
  }
  const changes: Partial<ModelSettings> = {}
  if (roleRows(roles).some(({ role }) => !sameRole(roles[role], stored["models.roles"][role]))) changes["models.roles"] = roles
  if (!sameEmbedding(embedding, stored["models.embedding"])) changes["models.embedding"] = embedding
  return { changes }
}

/** A listed model's name, marked where its provider is retiring it and where Kuroko has no price for it. */
function optionLabel({ name, deprecated, priced }: ModelListing): string {
  if (deprecated && !priced) return t("{name}, retiring, no price", { name })
  if (deprecated) return t("{name}, retiring", { name })
  return priced ? name : t("{name}, no price", { name })
}

/**
 * The models a row's field offers from its provider's list: a role's are the models that answer, the embedding model's
 * those that make vectors, and after them those Kuroko cannot tell, which may still serve; each in the provider's order.
 */
export function modelOptions(listing: readonly ModelListing[], row: "role" | "embedding"): ModelOption[] {
  const serving = row === "role" ? "answer" : "embedding"
  return [...listing.filter(({ kind }) => kind === serving), ...listing.filter(({ kind }) => kind === "other")].map((model) => ({
    id: model.id,
    label: optionLabel(model)
  }))
}

/**
 * What to know of the model a row names, where its provider's list holds it: that the provider is retiring it, and that
 * Kuroko has no price for it, each a line of its own. Null for a model the list does not hold, of which nothing is known.
 */
export function listedModelNote(listing: readonly ModelListing[], id: string, provider: Provider): string[] | null {
  const model = listing.find((listed) => listed.id === id.trim())
  if (model === undefined) return null
  const lines: string[] = []
  if (model.deprecated) lines.push(t("{provider} is retiring this model.", { provider: PROVIDER_WORDS[provider] }))
  if (!model.priced) {
    lines.push(
      t(
        "Kuroko has no price for this model, so Usage leaves its calls out of what it says they cost, and nothing Kuroko does by itself runs on it."
      )
    )
  }
  return lines
}

/** What the button that asks a provider for its models says. */
export function showModelsInWords(provider: Provider): string {
  return t("Show {provider}'s models", { provider: PROVIDER_WORDS[provider] })
}

/**
 * What a row says while its provider is asked for its models. Where the settings give the provider an address in place
 * of its own, the request goes there, and the key with it.
 */
export function modelListAskingInWords(provider: Provider, viaAddress: boolean): string {
  const words = { provider: PROVIDER_WORDS[provider] }
  return viaAddress ? t("Asking the address set for {provider} for its models…", words) : t("Asking {provider} for its models…", words)
}

/** What a row says when its provider's models were not listed: why, and what to do next. */
export function modelListInWords(provider: Provider, failure: CoreFailure): string {
  const words = { provider: PROVIDER_WORDS[provider] }
  if (failure.code === "not_configured") return t("Add {provider}'s key under Keys to see its models.", words)
  if (failure.code === "rate_limited") {
    return t("{provider} asks Kuroko to wait before it lists its models again. You can still type a model's name.", words)
  }
  // A key the provider refused, and a core that is away, are said as every section says them.
  if (failure.messageKey !== undefined || failure.code === "unavailable") return failureInWords(failure)
  return t("Kuroko couldn't read {provider}'s list of models ({code}). You can still type a model's name.", {
    ...words,
    code: failure.code
  })
}
