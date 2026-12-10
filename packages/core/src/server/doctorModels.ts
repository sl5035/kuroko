import { type DoctorCheck, type DoctorCodes, RpcError } from "@kuroko/protocol"
import { failureCode } from "../ingest/encoding"
import { keyNameOf } from "../models/config"
import type { ProviderRegistry } from "../models/registry"
import { PROVIDER_NAMES, ProviderError, type ProviderName } from "../models/types"
import type { Logger } from "../platform/logger"
import type { Secrets } from "../platform/secrets"
import type { Db } from "../store/database"
import { readSettings } from "../store/settings"

export interface ModelKeyDependencies {
  db: Db
  logger: Logger
  /** What builds each provider's client with its key, and refuses to build one for an address the key may not be sent to. */
  providers: Pick<ProviderRegistry, "get">
  secrets: Secrets
}

/** What a check found of a key: its status and code, and what the code's words name beside the provider. */
type Found = [DoctorCheck["status"], DoctorCodes["key"], DoctorCheck["fields"]?]

/**
 * Tries the key of each model provider the core holds one for, OpenAI first, by asking the provider which models it may use,
 * and stores nothing of what it lists. The checks run side by side, each settling as it ends.
 */
export function modelKeyChecks(dependencies: ModelKeyDependencies, signal: AbortSignal): Promise<DoctorCheck>[] {
  const held = PROVIDER_NAMES.filter((provider) => dependencies.secrets.has(keyNameOf(provider)))
  return held.map((provider) => modelKeyCheck(dependencies, provider, signal))
}

async function modelKeyCheck(dependencies: ModelKeyDependencies, provider: ProviderName, signal: AbortSignal): Promise<DoctorCheck> {
  const { db, logger, providers } = dependencies
  // An address the user set in place of the provider's own is where the listing goes, and so where the key is tried.
  const customAddress = readSettings(db, logger)["models.endpoints"][provider] !== undefined
  const check = (status: DoctorCheck["status"], code: DoctorCodes["key"], fields: DoctorCheck["fields"] = {}): DoctorCheck => ({
    id: `key.${provider}`,
    status,
    code,
    fields: { provider, customAddress, ...fields }
  })
  try {
    // How many, and never which: the names on the list are the provider's own words.
    return check("ok", "key_ok", { models: (await providers.get(provider).listModels(signal)).length })
  } catch (err) {
    return check(...failed(err, signal))
  }
}

/**
 * What a listing that failed says of the key. A provider can refuse to list its models for a key that still answers, so its
 * refusal is a warning and never the key's failure; a listing the limit or the caller called off is no reply.
 */
function failed(err: unknown, signal: AbortSignal): Found {
  if (signal.aborted) return ["unknown", "no_reply"]
  if (err instanceof RpcError && err.code === "not_configured") return ["unknown", "not_configured"]
  // Every adapter fails as its provider did, so anything else is a fault of Kuroko's own: this check fails, and the rest still answer.
  if (!(err instanceof ProviderError)) return ["warn", "check_failed", { failure: failureCode(err), status: null }]
  const status = err.status ?? null
  switch (err.failure) {
    case "auth":
      return ["warn", "key_not_listed", { status }]
    case "rate_limited":
      return ["warn", "rate_limited"]
    case "unavailable":
    case "timeout":
      return ["unknown", "unavailable"]
    case "bad_request":
    case "stalled":
    case "refused":
    case "cancelled":
      return ["warn", "check_failed", { failure: err.failure, status }]
  }
}
