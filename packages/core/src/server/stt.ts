import { RpcError, type SecretName, type Settings } from "@kuroko/protocol"
import type { CloudSttOptions } from "../live/stt/stream"
import { STT_PROVIDER_NAMES, type SttProvider, type SttProviderName } from "../live/stt/types"
import type { Clock } from "../platform/clock"
import type { AllowList } from "../platform/http"
import type { Logger } from "../platform/logger"
import type { Secrets } from "../platform/secrets"
import type { WebSockets } from "../platform/websockets"
import type { Db } from "../store/database"
import { readSettings } from "../store/settings"

/** How each speech-to-text provider is built, and the hosts its streams reach at its own address. */
export type SttProviderTable = Readonly<
  Record<SttProviderName, { hosts: readonly string[]; create(options: CloudSttOptions): SttProvider }>
>

/** Which speech-to-text provider the settings and the keys a core holds come to. */
export interface SttChoice {
  /** The provider a session started now would use, or null while none is set up with a key. */
  configured(): SttProviderName | null
  /**
   * Builds that provider on the user's own key, with the hosts it reaches put on the allow-list.
   * Throws the RpcError `not_configured` that names the key to set.
   */
  provider(): SttProvider
}

export interface SttSeams {
  db: Db
  clock: Clock
  logger: Logger
  secrets: Secrets
  allowList: AllowList
  sockets: WebSockets
  providers: SttProviderTable
}

const SECRET_OF: Readonly<Record<SttProviderName, SecretName>> = { assemblyai: "assemblyai.apiKey", deepgram: "deepgram.apiKey" }

/** The speech-to-text provider that is built on the key of that name, or undefined when the key is for something else. */
export function sttProviderOf(secret: SecretName): SttProviderName | undefined {
  return STT_PROVIDER_NAMES.find((name) => SECRET_OF[name] === secret)
}

/** Reads the choice of a provider from the settings and the keys afresh each time it is asked, so a change of either counts at once. */
export function chooseStt({ db, clock, logger, secrets, allowList, sockets, providers }: SttSeams): SttChoice {
  // The provider the settings name and no other, so that audio never goes to one the user did not choose; else any that has a key.
  const candidates = (settings: Settings): readonly SttProviderName[] =>
    settings["stt.provider"] === null ? STT_PROVIDER_NAMES : [settings["stt.provider"]]
  const withKey = (settings: Settings): SttProviderName | undefined => candidates(settings).find((name) => secrets.has(SECRET_OF[name]))

  return {
    configured: () => withKey(readSettings(db, logger)) ?? null,
    provider() {
      const settings = readSettings(db, logger)
      const name = withKey(settings)
      const apiKey = name === undefined ? undefined : secrets.get(SECRET_OF[name])
      if (name === undefined || apiKey === undefined) {
        const missing = candidates(settings).map((candidate) => SECRET_OF[candidate])
        throw new RpcError("not_configured", `no key is set for speech-to-text: set ${missing.join(" or ")}`, {
          details: { secrets: missing }
        })
      }
      const url = settings["stt.endpoints"][name]
      // An address of the user's own stands in for the provider's, so only its host is let through.
      for (const host of url === undefined ? providers[name].hosts : [new URL(url).host]) allowList.allow(host)
      logger.info("live", "stt_provider_built", { provider: name, customAddress: url !== undefined })
      return providers[name].create({ sockets, clock, logger, apiKey, url })
    }
  }
}
