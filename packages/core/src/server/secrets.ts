import { SECRET_NAMES } from "@kuroko/protocol"
import type { Logger } from "../platform/logger"
import type { Secrets } from "../platform/secrets"
import type { ServiceHandlers } from "./rpc"

type SecretsHandlers = Pick<ServiceHandlers, "secrets.set" | "secrets.status">

export interface SecretsDependencies {
  secrets: Secrets
  logger: Logger
  /** Told once a key has been set or forgotten: the models the core can use may then be others than before. */
  modelsMayHaveChanged(): void
}

/** The methods that hand the core its keys and say which it holds. A key is kept in memory, and none is ever answered with. */
export function secretsHandlers({ secrets, logger, modelsMayHaveChanged }: SecretsDependencies): SecretsHandlers {
  return {
    "secrets.set"({ name, value }) {
      secrets.set(name, value)
      logger.info("secrets", value === null ? "forgotten" : "set", { name })
      modelsMayHaveChanged()
      return {}
    },
    "secrets.status"() {
      return { secrets: SECRET_NAMES.map((name) => ({ name, set: secrets.has(name) })) }
    }
  }
}
