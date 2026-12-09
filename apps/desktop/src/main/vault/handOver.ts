import { parseSourceSecretName, type Client } from "@kuroko/protocol"
import { errorLabel, type Logger } from "../services/logger"
import type { Supervisor } from "../supervisor/supervisor"
import { isSourceSecret, type Vault, type VaultName } from "./vault"

export interface KeyHandOverDeps {
  vault: Pick<Vault, "names" | "held" | "open" | "onChange">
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

/** The secrets of sources' accounts among the names a vault's file holds, in the file's order. */
function sourceSecrets(held: readonly string[] | null): VaultName[] {
  return (held ?? []).filter(isSourceSecret)
}

/**
 * Hands the core the vault's keys and the secrets of its sources' accounts: every one each time the core is ready, since a core
 * keeps them in memory and a new one has none, and each change as the vault makes it. Nothing else in the shell opens one.
 */
export function handOverKeys({ vault, core, logger }: KeyHandOverDeps): KeyHandOver {
  // How often each name was saved or removed since the app started. A core that outlived its connection is told of
  // these again, to forget one that no longer opens, and a count that moved says a key changed while it was opened.
  const changes = new Map<VaultName, number>()
  // The names whose key was removed since the app started and not saved again. A core that outlived its connection
  // holds such a key until it is told, so a hand-over begins by telling it to forget each, before any key is opened.
  const gone = new Set<VaultName>()
  // The hand-over of every key that was begun last: the connection it is to, and when the last key has been sent.
  let pass: { client: Pick<Client, "call">; done: Promise<void> } | null = null

  /** What tells the core of a source's secret, or nothing for one that is gone: a core forgets it with its account, never alone. */
  function tellOfSource(client: Pick<Client, "call">, name: string, value: string | null): Promise<unknown> | undefined {
    const account = parseSourceSecretName(name)
    return account === undefined || value === null ? undefined : client.call("sources.setSecret", { ...account, value })
  }

  /** Tells the core what the vault holds under a name: the key, or none. The request is sent before this returns. */
  function send(client: Pick<Client, "call">, name: VaultName, value: string | null): void {
    const told = isSourceSecret(name) ? tellOfSource(client, name, value) : client.call("secrets.set", { name, value })
    void told?.catch((err: unknown) => {
      // Nothing is tried again here: the next time the core is ready it is handed every key.
      logger.warn(SCOPE, "key not handed over", { name, error: errorLabel(err) })
    })
  }

  /**
   * Opens each of the names and sends what it holds. It stops once the supervisor has let go of the connection, and leaves out a
   * name that changed while it was being opened: that change was sent as it was made, and is the newer.
   */
  async function sendEach(client: Pick<Client, "call">, names: Iterable<VaultName>): Promise<void> {
    for (const name of names) {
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

  /** Tells the core to forget each key that is gone, then sends it every key. */
  async function sendKeys(client: Pick<Client, "call">): Promise<void> {
    for (const name of gone) send(client, name, null)
    const changed = [...changes.keys()].filter((name) => !isSourceSecret(name))
    await sendEach(client, new Set<VaultName>([...(await vault.names()), ...changed]))
  }

  /** Sends the core the secret of every source's account that the vault's file holds. */
  async function sendSources(client: Pick<Client, "call">): Promise<void> {
    // Unlike a key's, a name that changed and is in the file no more is not looked for: it is gone, which is told to no core.
    await sendEach(client, sourceSecrets(vault.held()))
  }

  /** Begins handing a connection every key. What it returns resolves once the last key was sent, and never rejects. */
  function begin(client: Pick<Client, "call">): Promise<void> {
    // By design nothing fails in there. A meeting waits on this, and a wait that rejected would leave it waiting for good.
    const failed = (err: unknown): void => logger.warn(SCOPE, "keys not handed over", { error: errorLabel(err) })
    const done = sendKeys(client).catch(failed)
    // The secrets of sources' accounts follow the keys and hold nobody up: a meeting needs the keys alone.
    void done.then(() => sendSources(client)).catch(failed)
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
    changes.set(name, (changes.get(name) ?? 0) + 1)
    // Only a key is forgotten by its name: a source's secret goes with its account.
    if (value === null && !isSourceSecret(name)) gone.add(name)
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
