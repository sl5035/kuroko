import { SECRET_NAMES, type SecretName } from "@kuroko/protocol"
import type { Logger } from "../platform/logger"
import type { Secrets } from "../platform/secrets"
import type { ServiceHandlers } from "./rpc"

type SecretsHandlers = Pick<ServiceHandlers, "secrets.set" | "secrets.status">

export interface SecretsDependencies {
  secrets: Secrets
  logger: Logger
  /** Told once a key has been set or forgotten: the models the core can use may then be others than before. */
  configurationMayHaveChanged(): void
  /** Told the name of a key that is forgotten or is now another than it was: what was built with the old one must let go of it. */
  keyChanged(name: SecretName): void
}

/** The methods that hand the core its keys and say which it holds. A key is kept in memory, and none is ever answered with. */
export function secretsHandlers({ secrets, logger, configurationMayHaveChanged, keyChanged }: SecretsDependencies): SecretsHandlers {
  return {
    "secrets.set"({ name, value }) {
      const before = secrets.get(name)
      secrets.set(name, value)
      logger.info("secrets", value === null ? "forgotten" : "set", { name })
      configurationMayHaveChanged()
      // The shell hands over every key again each time it has reached the core: a key that stays as it was changes nothing.
      if (secrets.get(name) !== before) keyChanged(name)
      return {}
    },
    "secrets.status"() {
      return { secrets: SECRET_NAMES.map((name) => ({ name, set: secrets.has(name) })) }
    }
  }
}
