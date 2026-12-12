import {
  CATALOG,
  costOf,
  createAllowList,
  createAnthropicProvider,
  createHttp,
  createModelRunner,
  createOpenAiProvider,
  createProviderRegistry,
  memorySecrets,
  openStore,
  seededRandom,
  type LlmUsage,
  type ModelRunner,
  type ModelSettings,
  type ProviderAdapters
} from "@kuroko/core/bench"
import type { Clock } from "@kuroko/core/clock"
import { tempHome } from "@kuroko/core/testing"
import { SILENT } from "../bench/search"

/** A provider whose models a runner of the evaluation's own asks. */
export type Provider = keyof typeof CATALOG

/** The provider whose models answer, check and embed: every version is asked of it, so the versions differ in nothing else. */
export const PROVIDER = "openai"

/** The name of the key the comparison is run with. */
export const KEY_NAME = `${PROVIDER}.apiKey`

/**
 * The two models of the comparison, each with the role its calls are made under. The small one is the catalog's for `classify`,
 * asked as `extract`: a role sets how long a reply may take, and `classify` has the 2.5 seconds of a live answer's path.
 */
export const ANSWER_MODELS = {
  fast: { role: "answer.fast", ...CATALOG[PROVIDER].roles["answer.fast"] },
  small: { role: "extract", ...CATALOG[PROVIDER].roles.classify }
} as const

export type AnswerModel = (typeof ANSWER_MODELS)[keyof typeof ANSWER_MODELS]

/** The embedding model a core that holds this provider's key alone searches by meaning with; null if the catalog gave it none. */
export const EMBEDDING_MODEL = CATALOG[PROVIDER].embedding?.model ?? null

/** The roles the versions' calls are made under, each served by its model of the comparison. */
export const ANSWER_ROLES: Partial<ModelSettings["models.roles"]> = {
  "answer.fast": { provider: PROVIDER, model: ANSWER_MODELS.fast.model, effort: ANSWER_MODELS.fast.effort },
  extract: { provider: PROVIDER, model: ANSWER_MODELS.small.model, effort: ANSWER_MODELS.small.effort }
}

const NO_ROLES: ModelSettings["models.roles"] = { "answer.fast": null, "answer.deep": null, classify: null, extract: null }
// No model has a backup here: an answer the backup wrote while its model was slow would be counted as that model's.
const WITHOUT_BACKUPS = { openai: { ...CATALOG.openai, backups: {} }, anthropic: { ...CATALOG.anthropic, backups: {} } }
const ADAPTERS: ProviderAdapters = { openai: createOpenAiProvider, anthropic: createAnthropicProvider }
// Draws only the ids of the rows the runner's meter keeps, in a store that is gone when the run ends.
const SEED = 1

/** What a call cost in dollars by the core's price list; null where the list has no price for it. */
export function priceOf(model: AnswerModel, usage: LlmUsage): number | null {
  return costOf(PROVIDER, model.model, usage)
}

/**
 * Builds a model runner as a core builds its own, on the Http seam and the core's adapters, with one provider's key and the models
 * of the roles given. Its meter writes to a store in a temporary folder of its own, which `close` removes.
 */
export function openModels(options: {
  clock: Clock
  provider: Provider
  apiKey: string
  roles: Partial<ModelSettings["models.roles"]>
  /** What builds each provider's client, in place of the adapters that reach the providers; a test puts its doubles here. */
  adapters?: ProviderAdapters
}): { runner: ModelRunner; close(): void } {
  const { clock, provider, apiKey, roles, adapters = ADAPTERS } = options
  const temp = tempHome()
  const db = openStore({ paths: temp.paths, clock, logger: SILENT, vecExtensionPath: null })
  const secrets = memorySecrets({ [`${provider}.apiKey`]: apiKey })
  const allowList = createAllowList()
  const chosen: ModelSettings = { "models.roles": { ...NO_ROLES, ...roles }, "models.embedding": null, "models.endpoints": {} }
  const settings = (): ModelSettings => chosen
  const http = createHttp({ allowList, clock, logger: SILENT })
  const providers = createProviderRegistry({ adapters, catalog: CATALOG, secrets, settings, http, allowList, logger: SILENT })
  const random = seededRandom(SEED)
  const runner = createModelRunner({ db, clock, random, logger: SILENT, secrets, settings, catalog: WITHOUT_BACKUPS, costOf, providers })
  return {
    runner,
    close() {
      db.close()
      temp.remove()
    }
  }
}
