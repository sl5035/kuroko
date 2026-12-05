import { SECRET_NAMES } from "@kuroko/protocol"
import type { Logger } from "../platform/logger"
import type { Secrets } from "../platform/secrets"
import type { ServiceHandlers } from "./rpc"

type SecretsHandlers = Pick<ServiceHandlers, "secrets.set" | "secrets.status">

/** The methods that hand the core its keys and say which it holds. A key is kept in memory, and none is ever answered with. */
export function secretsHandlers({ secrets, logger }: { secrets: Secrets; logger: Logger }): SecretsHandlers {
  return {
    "secrets.set"({ name, value }) {
      secrets.set(name, value)
      logger.info("secrets", value === null ? "forgotten" : "set", { name })
      return {}
    },
    "secrets.status"() {
      return { secrets: SECRET_NAMES.map((name) => ({ name, set: secrets.has(name) })) }
    }
  }
}
