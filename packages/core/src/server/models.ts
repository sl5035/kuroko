import { MODELS_NOT_LISTED, RpcError } from "@kuroko/protocol"
import { describeListed } from "../models/listing"
import type { ProviderRegistry } from "../models/registry"
import { ProviderError, type ProviderFailure, type ProviderName } from "../models/types"
import type { Clock } from "../platform/clock"
import type { Logger } from "../platform/logger"
import type { ServiceHandlers } from "./rpc"

/** How long a provider has to list its models: less than the 15 seconds a window waits for any call. */
export const LIST_LIMIT_MS = 10_000

export interface ModelsDependencies {
  providers: Pick<ProviderRegistry, "get">
  clock: Clock
  logger: Logger
}

/** The method that asks a provider which models the key may use. */
export function modelsHandlers({ providers, clock, logger }: ModelsDependencies): Pick<ServiceHandlers, "models.list"> {
  return {
    async "models.list"({ provider }, { signal }) {
      // Throws not_configured, naming the key, before anything is sent when the core holds none for the provider.
      const client = providers.get(provider)
      const limit = new AbortController()
      const cancelLimit = clock.setTimeout(() => limit.abort(), LIST_LIMIT_MS)
      try {
        const models = describeListed(provider, await client.listModels(AbortSignal.any([signal, limit.signal])))
        logger.info("models", "listed", { provider, models: models.length })
        return { models }
      } catch (err) {
        if (!(err instanceof ProviderError)) throw err
        // An adapter tells a listing it was told to stop as cancelled, whoever told it: only the limit's own signal says time ran out.
        const failure = err.failure === "cancelled" && limit.signal.aborted ? "time_limit" : err.failure
        logger.warn("models", "list_failed", { provider, failure, status: err.status })
        throw refusalOf(provider, failure, err.status)
      } finally {
        cancelLimit()
      }
    }
  }
}

/** What a window is told of a listing that failed. A refused key has a message key of its own: it may lack only the right to list. */
function refusalOf(provider: ProviderName, failure: ProviderFailure | "time_limit", status: number | undefined): RpcError {
  const answered = status === undefined ? "" : ` (HTTP ${status})`
  switch (failure) {
    case "auth":
      return new RpcError("provider_error", `${provider} would not list its models for the key the core holds${answered}`, {
        messageKey: MODELS_NOT_LISTED
      })
    case "rate_limited":
      return new RpcError("rate_limited", `${provider} asked for a wait before it lists its models again${answered}`)
    case "time_limit":
      return new RpcError("provider_error", `${provider} did not list its models within ${LIST_LIMIT_MS} ms`)
    default:
      return new RpcError("provider_error", `${provider} did not list its models: ${failure}${answered}`)
  }
}
