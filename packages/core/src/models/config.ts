import { RpcError, type SecretName, type Settings } from "@kuroko/protocol"
import type { Secrets } from "../platform/secrets"
import { PROVIDER_NAMES, type Effort, type LlmUsage, type ModelRole, type ProviderName } from "./types"

/** A role a language model serves: every role but the one that turns text into vectors. */
export type TextRole = Exclude<ModelRole, "embed">

/** The settings that say which models are used and where each provider is reached. */
export type ModelSettings = Pick<Settings, "models.roles" | "models.embedding" | "models.endpoints">

export interface RoleModel {
  provider: ProviderName
  model: string
  effort: Effort
}

export interface EmbeddingModel {
  provider: ProviderName
  model: string
  /** How many numbers each vector has. */
  dimensions: number
}

/** What the registry and the runner read of one provider in the catalog of the providers' models. */
export interface ProviderCatalog {
  /** The hosts the provider's own address is served from, each as the allow-list takes it. */
  hosts: readonly string[]
  /** The model and effort that serve each role until the settings name another. */
  roles: Readonly<Record<TextRole, Omit<RoleModel, "provider">>>
  /** The model a role's calls go to while its own is slow or failing; a role that is given none fails fast instead. */
  backups?: Readonly<Partial<Record<TextRole, Omit<RoleModel, "provider">>>>
  /** The embedding model used until the settings name another; null for a provider that has none. */
  embedding: Omit<EmbeddingModel, "provider"> | null
}

export type ModelCatalog = Readonly<Record<ProviderName, ProviderCatalog>>

/** What a call cost in US dollars as Kuroko prices it; null when Kuroko cannot say. */
export type CostOf = (provider: ProviderName, model: string, usage: LlmUsage) => number | null

/** The name of the key a provider's calls are made with. */
export function keyNameOf(provider: ProviderName): SecretName {
  return `${provider}.apiKey`
}

/**
 * The provider, model and effort that serve a role: what the settings name, or else the catalog's choice for the first provider
 * that has a key, OpenAI before Anthropic. Throws `not_configured`, naming the key that is missing, sooner than use another provider.
 */
export function resolveRole(role: TextRole, settings: Pick<Settings, "models.roles">, secrets: Secrets, catalog: ModelCatalog): RoleModel {
  const chosen = settings["models.roles"][role]
  if (chosen !== null) {
    const key = keyNameOf(chosen.provider)
    if (secrets.has(key)) return chosen
    throw notConfigured(`the role ${role} is set to ${chosen.provider}, and the key ${key} is not set`, [key])
  }
  const provider = PROVIDER_NAMES.find((name) => secrets.has(keyNameOf(name)))
  if (provider === undefined) {
    const keys = PROVIDER_NAMES.map(keyNameOf)
    throw notConfigured(`no model serves the role ${role}: none of the keys ${keys.join(", ")} is set`, keys)
  }
  return { provider, ...catalog[provider].roles[role] }
}

/** The provider, model and effort that serve a role now, or null while no provider with a key serves it; any other refusal is thrown. */
export function servingModel(
  role: TextRole,
  settings: Pick<Settings, "models.roles">,
  secrets: Secrets,
  catalog: ModelCatalog
): RoleModel | null {
  try {
    return resolveRole(role, settings, secrets, catalog)
  } catch (err) {
    if (err instanceof RpcError && err.code === "not_configured") return null
    throw err
  }
}

/**
 * The embedding model in use: the one the settings name, or else the catalog's for the first provider that has both an
 * embedding model and a key. Null when there is none to use, as when the provider the settings name lacks either.
 */
export function resolveEmbedding(
  settings: Pick<Settings, "models.embedding">,
  secrets: Secrets,
  catalog: ModelCatalog
): EmbeddingModel | null {
  const chosen = settings["models.embedding"]
  if (chosen !== null) return catalog[chosen.provider].embedding !== null && secrets.has(keyNameOf(chosen.provider)) ? chosen : null
  for (const provider of PROVIDER_NAMES) {
    const embedding = catalog[provider].embedding
    if (embedding !== null && secrets.has(keyNameOf(provider))) return { provider, ...embedding }
  }
  return null
}

function notConfigured(message: string, missing: SecretName[]): RpcError {
  return new RpcError("not_configured", message, { details: { missing } })
}
