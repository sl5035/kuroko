import { RpcError, type Settings } from "@kuroko/protocol"
import { allowedHost, createAllowList, HostNotAllowedError, type AllowList, type Fetch, type Http } from "../platform/http"
import type { Logger } from "../platform/logger"
import type { Secrets } from "../platform/secrets"
import { keyNameOf, type ProviderCatalog } from "./config"
import type { EmbeddingProvider, LlmProvider, ProviderName } from "./types"

/** What an adapter is handed to build a provider's client. */
export interface ProviderOptions {
  apiKey: string
  /** Where requests go in place of the provider's own address; its own address when omitted. */
  baseUrl?: string
  /** The Http seam's fetch, which refuses every host that is not on the allow-list. */
  fetch: Fetch
}

/** A provider's client: it streams replies, and embeds when the provider has an embedding model. */
export type ProviderClient = LlmProvider & Partial<Pick<EmbeddingProvider, "embed">>

/** What builds each provider's client. A test puts its doubles here. */
export type ProviderAdapters = Readonly<Record<ProviderName, (options: ProviderOptions) => ProviderClient>>

export interface ProviderRegistry {
  /**
   * The provider's client, built with the key and the endpoint the provider has now and kept until either changes.
   * Throws `not_configured` when the provider has no key, or when its endpoint may not be used.
   */
  get(provider: ProviderName): ProviderClient
  /**
   * Told once a key or a setting has changed: lets go of each client whose key or endpoint is no longer the one it was
   * built with, and of its hosts. Nothing asks for a provider whose key is gone, so this does not wait to be asked.
   */
  mayHaveChanged(): void
}

export interface ProviderRegistryDeps {
  adapters: ProviderAdapters
  /** Read for the hosts each provider's own address is served from. */
  catalog: Readonly<Record<ProviderName, Pick<ProviderCatalog, "hosts">>>
  secrets: Secrets
  /** The settings as they stand; asked at every use, so that a change takes effect with the next one. */
  settings(): Pick<Settings, "models.endpoints">
  http: Http
  allowList: AllowList
  logger: Logger
}

interface Built {
  apiKey: string
  endpoint: string | undefined
  /** The hosts that were allowed for this client, as the allow-list holds them. */
  hosts: readonly string[]
  client: ProviderClient
}

/**
 * Builds each provider's client when it is first asked for, and again when its key or its endpoint has changed. A
 * provider's hosts are on the allow-list for as long as a client built for them is kept: without its key, nothing can be sent to it.
 */
export function createProviderRegistry(deps: ProviderRegistryDeps): ProviderRegistry {
  const { adapters, catalog, secrets, settings, http, allowList, logger } = deps
  const built = new Map<ProviderName, Built>()

  function build(provider: ProviderName, apiKey: string, endpoint: string | undefined): ProviderClient {
    // With an endpoint of its own, nothing of the provider's goes to its usual address, so that address is not allowed.
    const named = endpoint === undefined ? catalog[provider].hosts : [endpointHost(provider, endpoint, logger)]
    const hosts = named.map((host) => host.toLowerCase())
    for (const host of hosts) allowList.allow(host)
    const client = adapters[provider]({ apiKey, baseUrl: endpoint, fetch: http.fetch })
    built.set(provider, { apiKey, endpoint, hosts, client })
    logger.info("models", "provider_built", { provider, hosts: hosts.join(" "), ownAddress: endpoint === undefined })
    return client
  }

  /** Lets go of the provider's client, and of each host that was allowed for it and that no client still kept is reached at. */
  function drop(provider: ProviderName): void {
    const gone = built.get(provider)
    if (gone === undefined) return
    built.delete(provider)
    const stillReached = new Set([...built.values()].flatMap((kept) => kept.hosts))
    for (const host of gone.hosts) {
      if (!stillReached.has(host)) allowList.revoke(host)
    }
  }

  return {
    get(provider) {
      const keyName = keyNameOf(provider)
      const apiKey = secrets.get(keyName)
      const endpoint = settings()["models.endpoints"][provider]
      const kept = built.get(provider)
      if (kept !== undefined && kept.apiKey === apiKey && kept.endpoint === endpoint) return kept.client
      // A key the core was told to forget, or an address it was told to leave, lives on neither in a client nor on the allow-list.
      drop(provider)
      if (apiKey === undefined) {
        throw new RpcError("not_configured", `${provider} cannot be used: the key ${keyName} is not set`, {
          details: { missing: [keyName] }
        })
      }
      return build(provider, apiKey, endpoint)
    },
    mayHaveChanged() {
      const endpoints = settings()["models.endpoints"]
      for (const [provider, kept] of [...built]) {
        if (kept.apiKey !== secrets.get(keyNameOf(provider)) || kept.endpoint !== endpoints[provider]) drop(provider)
      }
    }
  }
}

/** The host of the endpoint the settings give a provider, or `not_configured` when the Http seam would refuse a request to it. */
function endpointHost(provider: ProviderName, endpoint: string, logger: Logger): string {
  // The seam's own rules judge the address, against a list that holds its host alone: what passes here is not refused there.
  const itsOwnHost = createAllowList([URL.parse(endpoint)?.host ?? ""])
  try {
    return allowedHost(endpoint, "https", itsOwnHost, logger)
  } catch (err) {
    if (!(err instanceof HostNotAllowedError)) throw err
    throw new RpcError("not_configured", `the endpoint the settings give ${provider} may not be used: ${err.message}`, {
      details: { setting: "models.endpoints", provider }
    })
  }
}
