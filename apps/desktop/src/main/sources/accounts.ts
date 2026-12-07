import { RpcError, type Client, type MethodName, type MethodParams, type MethodResult } from "@kuroko/protocol"
import type { CoreFailure, SourceRemoveReply } from "../../shared/ipc"
import { errorLabel, type Logger } from "../services/logger"
import type { Supervisor } from "../supervisor/supervisor"
import { VaultError, type Vault, type VaultName } from "../vault/vault"
import { accountsWithoutCredential, orphanedSecrets, secretsOf } from "./reconcile"

export interface SourceAccountsDeps {
  vault: Pick<Vault, "remove" | "held">
  /** The core's supervisor: its connection to the core while the core is ready, and each change of the core's state. */
  core: Pick<Supervisor, "onChange"> & { readonly client: Client | null }
  /** Runs `fn` once after `ms` milliseconds, and returns what cancels it. */
  setTimer(fn: () => void, ms: number): () => void
  logger: Pick<Logger, "info" | "warn" | "error">
}

/**
 * The accounts of sources, as the shell runs them: each is an account of the core's and the credential the vault holds
 * for it, removed together. No answer of these holds a credential.
 */
export interface SourceAccounts {
  /** Has the core remove an account, and drops its credential from the vault. */
  remove(request: { accountId: string }): Promise<SourceRemoveReply>
}

type Refused = { ok: false; error: CoreFailure }
type Asked<M extends MethodName> = { ok: true; result: MethodResult<M> } | Refused

const SCOPE = "sources"
/** How long the core has to answer. A core that is suspended or stuck answers nothing, so the shell does. */
const ANSWER_DEADLINE_MS = 15_000
/** How long after the core's accounts could not be read, while something waits on them, they are asked for again. */
const LOOK_AGAIN_MS = 5_000

/** What a log line may hold of a change the vault did not make: the code of what the file system threw, where it did. */
function vaultFailure(err: unknown): string {
  return errorLabel(err instanceof VaultError && err.cause !== undefined ? err.cause : err)
}

function refused(code: CoreFailure["code"]): Refused {
  return { ok: false, error: { code } }
}

/** What is kept of an error of the core's: its code, and the key of the words to show if the core gave one. */
function failure(err: RpcError): CoreFailure {
  return err.messageKey === undefined ? { code: err.code } : { code: err.code, messageKey: err.messageKey }
}

/**
 * Runs the accounts of sources through the core, and keeps the vault and the core's accounts in step: a credential the
 * vault holds for an account the core lists no more is dropped, and an account that never had one is removed.
 */
export function sourceAccounts({ vault, core, setTimer, logger }: SourceAccountsDeps): SourceAccounts {
  // The connection whose events are listened to, and the one that is still owed the look in which accounts are removed.
  let followed: Client | null = null
  let unreconciled: Client | null = null
  // Looks are made one after another: one that is asked for while another is under way is made once that one has ended.
  let looking = false
  let askedAgain = false
  let cancelLookAgain = (): void => {}

  /** Calls the core and answers with its result or with the code of what went wrong, after 15 seconds at the most. It never rejects. */
  async function ask<M extends MethodName>(client: Client, method: M, params: MethodParams<M>): Promise<Asked<M>> {
    // Giving the call up is what ends it: the connection then waits for no answer, and drops one that comes after all.
    const overdue = new AbortController()
    const cancelDeadline = setTimer(() => overdue.abort(), ANSWER_DEADLINE_MS)
    try {
      return { ok: true, result: await client.call(method, params, { signal: overdue.signal }) }
    } catch (err) {
      if (overdue.signal.aborted) {
        logger.warn(SCOPE, "call not answered", { method, waitedMs: ANSWER_DEADLINE_MS })
        return refused("unavailable")
      }
      // The error's message is a developer's, and stays in the shell.
      if (err instanceof RpcError) return { ok: false, error: failure(err) }
      logger.error(SCOPE, "call failed", { method, error: errorLabel(err) })
      return refused("internal")
    } finally {
      cancelDeadline()
    }
  }

  /** Drops entries from the vault. One that cannot be dropped is reported, and tried again the next time the accounts are looked at. */
  function drop(names: readonly VaultName[]): void {
    for (const name of names) {
      try {
        vault.remove(name)
      } catch (err) {
        logger.warn(SCOPE, "credential not dropped", { name, error: vaultFailure(err) })
      }
    }
  }

  /** Has the core remove an account that never had a credential. A refusal is reported, and not tried again on this connection. */
  async function removeForWant(client: Client, accountId: string): Promise<void> {
    const removed = await ask(client, "sources.remove", { accountId })
    if (removed.ok) logger.info(SCOPE, "account without a credential removed", { accountId })
    else logger.warn(SCOPE, "account without a credential not removed", { accountId, code: removed.error.code })
  }

  /**
   * Reads the core's accounts once and holds them against the vault: an entry whose account is gone is dropped, and in a
   * connection's first look that read them the accounts that never had a credential are removed.
   */
  async function look(): Promise<void> {
    const client = core.client
    if (client === null) return
    const listed = await ask(client, "sources.list", {})
    // The connection went while it answered: the next one is looked at as it becomes the supervisor's.
    if (core.client !== client) return
    if (!listed.ok) {
      logger.warn(SCOPE, "accounts not read", { code: listed.error.code })
      // Only a connection's first look is owed: any other is made again when the core next tells of a change.
      if (unreconciled === client) cancelLookAgain = setTimer(lookSoon, LOOK_AGAIN_MS)
      return
    }
    const { accounts } = listed.result
    // Nothing is awaited from here on: an entry sealed meanwhile, for an account made after this answer, would pass for
    // one whose account is gone.
    const held = vault.held()
    // Of a file that cannot be read nothing is known: no entry is dropped from it, and no account removed for want of one.
    if (held !== null) {
      drop(orphanedSecrets(accounts, held))
      if (unreconciled === client) for (const accountId of accountsWithoutCredential(accounts, held)) void removeForWant(client, accountId)
    }
    // Accounts are removed in this one look of a connection or in none: never when the core tells of a change.
    if (unreconciled === client) unreconciled = null
  }

  /** Looks at the core's accounts now, or once more after the look that is under way, whose listing may be the older. */
  function lookSoon(): void {
    cancelLookAgain()
    if (looking) {
      askedAgain = true
      return
    }
    looking = true
    void look()
      // By design nothing fails in there: what does all the same is reported, and the next look is made.
      .catch((err: unknown) => logger.error(SCOPE, "accounts not looked at", { error: errorLabel(err) }))
      .finally(() => {
        looking = false
        if (askedAgain) {
          askedAgain = false
          lookSoon()
        }
      })
  }

  // The supervisor has a connection only while the core is ready, and a new one each time the core becomes so.
  const coreChanged = (): void => {
    const client = core.client
    if (client === null || client === followed) return
    followed = client
    unreconciled = client
    client.on("sources.changed", lookSoon)
    // Asked for here, and not left to what the windows are passed: a subscription adds to the connection's others.
    void client.subscribe(["sources.changed"]).catch((err: unknown) => {
      logger.warn(SCOPE, "events not subscribed to", { error: errorLabel(err) })
    })
    lookSoon()
  }
  coreChanged()
  core.onChange(coreChanged)

  return {
    async remove({ accountId }) {
      const client = core.client
      if (client === null) return refused("unavailable")
      const removed = await ask(client, "sources.remove", { accountId })
      if (!removed.ok) return removed
      // Dropped only once the account is gone: in the other order a failure would leave an account without its credential.
      drop(secretsOf(accountId, vault.held() ?? []))
      logger.info(SCOPE, "account removed", { accountId })
      return { ok: true }
    }
  }
}
