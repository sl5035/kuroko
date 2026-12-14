import { CATALOG, costOf, secretsFromEnv, type ProviderAdapters } from "@kuroko/core/bench"
import type { Clock } from "@kuroko/core/clock"
import { openModels, type Provider } from "../answers/models"
import { GRADER_ROLE, type Grader } from "./grade"

/** A grader on a model of a provider, with what lets go of it. */
export interface OpenedGrader extends Grader {
  close(): void
}

const GRADER_PROVIDER: Provider = "anthropic"
const GRADER_KEY = `${GRADER_PROVIDER}.apiKey`

/**
 * Opens the grader on Anthropic's model for the fast answer, through a model runner of the evaluation's own on a temporary data folder
 * that is gone once it is closed; undefined when the environment holds no key of Anthropic's, whatever other key it holds.
 */
export function openGrader(
  env: Record<string, string | undefined>,
  seams: { clock: Clock; adapters?: ProviderAdapters }
): OpenedGrader | undefined {
  const apiKey = secretsFromEnv(env)[GRADER_KEY]
  if (apiKey === undefined) return undefined
  const { model, effort } = CATALOG[GRADER_PROVIDER].roles[GRADER_ROLE]
  const roles = { [GRADER_ROLE]: { provider: GRADER_PROVIDER, model, effort } }
  const models = openModels({ ...seams, provider: GRADER_PROVIDER, apiKey, roles })
  return { runner: models.runner, model, costOf: (usage) => costOf(GRADER_PROVIDER, model, usage), close: models.close }
}
