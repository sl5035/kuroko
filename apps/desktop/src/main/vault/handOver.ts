import type { Client, SecretName } from "@kuroko/protocol"
import { errorLabel, type Logger } from "../services/logger"
import type { Supervisor } from "../supervisor/supervisor"
import { isSourceSecret, type Vault } from "./vault"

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
  // How often each name was saved or removed since the app started. A core that outlived its connection is told of
  // these again, to forget one that no longer opens, and a count that moved says a key changed while it was opened.
  const changes = new Map<SecretName, number>()
  // The names whose key was removed since the app started and not saved again. A core that outlived its connection
  // holds such a key until it is told, so a hand-over begins by telling it to forget each, before any key is opened.
  const gone = new Set<SecretName>()
  // The hand-over of every key that was begun last: the connection it is to, and when the last key has been sent.
  let pass: { client: Pick<Client, "call">; done: Promise<void> } | null = null

  /** Tells the core what the vault holds under a name: the key, or none. The request is sent before this returns. */
  function send(client: Pick<Client, "call">, name: SecretName, value: string | null): void {
    void client.call("secrets.set", { name, value }).catch((err: unknown) => {
      // Nothing is tried again here: the next time the core is ready it is handed every key.
      logger.warn(SCOPE, "key not handed over", { name, error: errorLabel(err) })
    })
  }

  /**
   * Tells the core to forget each key that is gone, then opens each key and sends it. It stops once the supervisor has let go of the
   * connection, and leaves out a key that changed while it was being opened: that change was sent as it was made, and is the newer.
   */
  async function sendAll(client: Pick<Client, "call">): Promise<void> {
    for (const name of gone) send(client, name, null)
    for (const name of new Set([...(await vault.names()), ...changes.keys()])) {
      if (core.client !== client) return
      // This connection was told to forget it: as this began, or as the key was removed.
      if (gone.has(name)) continue
      const count = changes.get(name)
      const value = await vault.open(name)
      // The connection can only have gone, and the key only have changed, while it was being opened.
      if (core.client !== client) return
      if (changes.get(name) === count) send(client, name, value)
    }
  }

  /** Begins handing a connection every key. What it returns resolves once the last request was made, and never rejects. */
  function begin(client: Pick<Client, "call">): Promise<void> {
    // By design nothing fails in there. A meeting waits on this, and a wait that rejected would leave it waiting for good.
    const done = sendAll(client).catch((err: unknown) => logger.warn(SCOPE, "keys not handed over", { error: errorLabel(err) }))
    pass = { client, done }
    return done
  }

  // The supervisor has a connection only while the core is ready, and a new one each time the core becomes so.
  const coreChanged = (): void => {
    if (core.client !== null) void begin(core.client)
  }
  coreChanged()
  core.onChange(coreChanged)
  vault.onChange(({ name, value }) => {
    // A secret of a source's account is handed to no core yet.
    if (isSourceSecret(name)) return
    changes.set(name, (changes.get(name) ?? 0) + 1)
    if (value === null) gone.add(name)
    else gone.delete(name)
    if (core.client !== null) send(core.client, name, value)
  })
  return {
    handedOver(client) {
      if (pass?.client === client) return pass.done
      // The supervisor tells its listeners one after another, so one may ask of a connection before this heard of it.
      return core.client === client ? begin(client) : Promise.resolve()
    }
  }
}
