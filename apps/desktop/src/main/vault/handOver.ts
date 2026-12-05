import type { Client, SecretName } from "@kuroko/protocol"
import { errorLabel, type Logger } from "../services/logger"
import type { Supervisor } from "../supervisor/supervisor"
import type { Vault } from "./vault"

export interface KeyHandOverDeps {
  vault: Pick<Vault, "names" | "open" | "onChange">
  /** The core's supervisor: its connection to the core while the core is ready, and each change of the core's state. */
  core: Pick<Supervisor, "onChange"> & { readonly client: Pick<Client, "call"> | null }
  logger: Pick<Logger, "warn">
}

const SCOPE = "vault"

/**
 * Hands the core the vault's keys: every one each time the core is ready, since a core keeps a key in memory and a
 * new one has none, and each change as the vault makes it. Nothing else in the shell opens a key.
 */
export function handOverKeys({ vault, core, logger }: KeyHandOverDeps): void {
  // Every name saved or removed since the app started. A core that outlived its connection may hold a key the vault
  // has lost since, so it is told of these again, and of the ones that are gone to forget them.
  const changed = new Set<SecretName>()

  /** Tells the core what the vault holds under a name now: the key, or none. The request is sent before this returns. */
  function send(client: Pick<Client, "call">, name: SecretName): void {
    void client.call("secrets.set", { name, value: vault.open(name) }).catch((err: unknown) => {
      // Nothing is tried again here: the next time the core is ready it is handed every key.
      logger.warn(SCOPE, "key not handed over", { name, error: errorLabel(err) })
    })
  }

  // The supervisor has a connection only while the core is ready, and a new one each time the core becomes so.
  const sendAll = (): void => {
    const client = core.client
    if (client === null) return
    for (const name of new Set([...vault.names(), ...changed])) send(client, name)
  }
  sendAll()
  core.onChange(sendAll)
  vault.onChange((name) => {
    changed.add(name)
    if (core.client !== null) send(core.client, name)
  })
}
