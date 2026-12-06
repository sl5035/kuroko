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

export interface KeyHandOver {
  /**
   * Resolves once the connection was sent every key the vault holds, and at once for one that is not the supervisor's.
   * It never rejects. A core takes what it is sent in order, so what is asked of it after this finds the keys there.
   */
  handedOver(client: Pick<Client, "call">): Promise<void>
}

const SCOPE = "vault"

/**
 * Hands the core the vault's keys: every one each time the core is ready, since a core keeps a key in memory and a
 * new one has none, and each change as the vault makes it. Nothing else in the shell opens a key.
 */
export function handOverKeys({ vault, core, logger }: KeyHandOverDeps): KeyHandOver {
  // Every name saved or removed since the app started. A core that outlived its connection may hold a key the vault
  // has lost since, so it is told of these again, and of the ones that are gone to forget them.
  const changed = new Set<SecretName>()
  // The hand-over of every key that was begun last: the connection it is to, and when the last key has been sent.
  let pass: { client: Pick<Client, "call">; done: Promise<void> } | null = null

  /** Tells the core what the vault holds under a name now: the key, or none. The request is sent before this returns. */
  function send(client: Pick<Client, "call">, name: SecretName): void {
    void client.call("secrets.set", { name, value: vault.open(name) }).catch((err: unknown) => {
      // Nothing is tried again here: the next time the core is ready it is handed every key.
      logger.warn(SCOPE, "key not handed over", { name, error: errorLabel(err) })
    })
  }

  /** Hands a connection every key. Each request is made inside this call, and what it returns resolves once the last was. */
  function begin(client: Pick<Client, "call">): Promise<void> {
    for (const name of new Set([...vault.names(), ...changed])) send(client, name)
    const done = Promise.resolve()
    pass = { client, done }
    return done
  }

  // The supervisor has a connection only while the core is ready, and a new one each time the core becomes so.
  const coreChanged = (): void => {
    if (core.client !== null) void begin(core.client)
  }
  coreChanged()
  core.onChange(coreChanged)
  vault.onChange((name) => {
    changed.add(name)
    if (core.client !== null) send(core.client, name)
  })
  return {
    handedOver(client) {
      if (pass?.client === client) return pass.done
      // The supervisor tells its listeners one after another, so one may ask of a connection before this heard of it.
      return core.client === client ? begin(client) : Promise.resolve()
    }
  }
}
