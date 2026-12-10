import {
  RpcError,
  SOURCE_SECRET_SLOT_SCHEMA,
  SOURCE_SECRET_SLOTS,
  sourceSecretName,
  type Client,
  type MethodName,
  type MethodParams,
  type MethodResult,
  type SourceName,
  type SourceSecretSlot
} from "@kuroko/protocol"
import type { CoreFailure, SourceConnectReply, SourceCredentialReply, SourceRemoveReply, SourceSecrets } from "../../shared/ipc"
import type { CoreState } from "../../shared/types"
import { errorLabel, type Logger } from "../services/logger"
import type { Supervisor } from "../supervisor/supervisor"
import { VaultError, type Vault, type VaultName } from "../vault/vault"
import { ENCRYPTED_DISK_SOURCES, fileVaultNotice, type FileVaultState } from "./fileVault"
import { accountsWithoutCredential, orphanedSecrets, secretsOf, type ListedAccount } from "./reconcile"

export interface SourceAccountsDeps {
  vault: Pick<Vault, "set" | "remove" | "removeAccount" | "held">
  /** The core's supervisor: its connection to the core while the core is ready, and each change of the core's state. */
  core: Pick<Supervisor, "onChange"> & { readonly client: Client | null }
  /** Runs `fn` once after `ms` milliseconds, and returns what cancels it. */
  setTimer(fn: () => void, ms: number): () => void
  logger: Pick<Logger, "info" | "warn" | "error">
  /** Whether FileVault is on: asked before the core is asked to make an account of a source of ENCRYPTED_DISK_SOURCES. */
  fileVaultState(): Promise<FileVaultState>
}

/**
 * The accounts of sources, as the shell runs them: each is an account of the core's and the credential the vault holds
 * for it, made, replaced and removed together. No answer of these holds a credential.
 */
export interface SourceAccounts {
  /**
   * Has the core make an account, with its source's own options where it has any, and seals its credential. A credential that
   * cannot be sealed leaves no account. One of a source of ENCRYPTED_DISK_SOURCES is made whatever FileVault's state, and comes
   * with words that say so where FileVault is not known to be on.
   */
  connect(request: { source: SourceName; label?: string; secrets: SourceSecrets; options?: unknown }): Promise<SourceConnectReply>
  /** Offers the core a credential in place of an account's own, and seals it only once the core uses it. A Google account takes none. */
  replaceCredential(request: { accountId: string; secrets: SourceSecrets }): Promise<SourceCredentialReply>
  /** Has the core remove an account, and drops its credential from the vault. */
  remove(request: { accountId: string }): Promise<SourceRemoveReply>
}

interface Refused {
  ok: false
  error: CoreFailure
}
type Asked<M extends MethodName> = { ok: true; result: MethodResult<M> } | Refused

/** How a credential offered to the core ended: in use, on the connection that said so; refused with the check's code; or gone. */
type Settled = { state: "accepted"; on: Client } | { state: "refused"; problem: string | null } | { state: "lost" }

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

/** Rejects once the signal aborts, and never settles otherwise. */
function aborted(signal: AbortSignal): Promise<never> {
  const giveUp = (reject: (err: RpcError) => void): void => reject(new RpcError("cancelled", "the wait for an answer was given up"))
  return new Promise((_, reject) => signal.addEventListener("abort", () => giveUp(reject), { once: true }))
}

/** The secrets with their slots, in the order of the slots, or null unless there is exactly one for each slot and for no other. */
function inSlots(secrets: SourceSecrets, slots: readonly SourceSecretSlot[]): Array<[SourceSecretSlot, string]> | null {
  const offered = slots.flatMap((slot): Array<[SourceSecretSlot, string]> => {
    const value = secrets[slot]
    return value === undefined ? [] : [[slot, value]]
  })
  return offered.length === slots.length && Object.keys(secrets).length === slots.length ? offered : null
}

/** The slots a core lists for an account as the protocol types them, or null when it lists one this build keeps no secret under. */
function listedSlots({ secrets }: Pick<ListedAccount, "secrets">): SourceSecretSlot[] | null {
  const slots = secrets.flatMap(({ slot }) => SOURCE_SECRET_SLOT_SCHEMA.safeParse(slot).data ?? [])
  return slots.length === secrets.length ? slots : null
}

/**
 * Runs the accounts of sources through the core, and keeps the vault and the core's accounts in step: a credential the
 * vault holds for an account the core lists no more is dropped, and an account that never had one is removed.
 */
export function sourceAccounts({ vault, core, setTimer, logger, fileVaultState }: SourceAccountsDeps): SourceAccounts {
  // The accounts being connected here: made in the core, their credential not sealed yet.
  const connecting = new Set<string>()
  // The accounts whose credential is being replaced here, from the request until its seal has ended: one at a time for each.
  const replacing = new Set<string>()
  // The credentials offered to the core that it has not settled, by account: the offer's id, and what ends the wait for it.
  const offers = new Map<string, { offerId: string; settle(how: Settled): void }>()
  // Whether the supervisor gave the core up and has had no connection since: nothing would settle an offer that waits from then.
  let givenUp = false
  // The connection whose events are listened to, and the one that is still owed the look in which accounts are removed.
  let followed: Client | null = null
  let unreconciled: Client | null = null
  // Looks are made one after another: one that is asked for while another is under way is made once that one has ended.
  let looking = false
  let askedAgain = false
  let cancelLookAgain = (): void => {}

  /**
   * Calls the core and answers with its result or with the code of what went wrong, after 15 seconds at the most. It never
   * rejects. A call that is given up stays with the core, which may serve it yet: `late` hears the result it then comes to.
   */
  async function ask<M extends MethodName>(
    client: Client,
    method: M,
    params: MethodParams<M>,
    late?: (result: MethodResult<M>) => void
  ): Promise<Asked<M>> {
    // Giving the call up is what ends it here. The connection stops waiting for an answer too, unless one is still to be heard.
    const overdue = new AbortController()
    const cancelDeadline = setTimer(() => overdue.abort(), ANSWER_DEADLINE_MS)
    const answer = client.call(method, params, late === undefined ? { signal: overdue.signal } : {})
    try {
      // Every call is waited for in this one way, so that answers are acted on in the order the core gave them.
      return { ok: true, result: await Promise.race([answer, aborted(overdue.signal)]) }
    } catch (err) {
      if (overdue.signal.aborted) {
        logger.warn(SCOPE, "call not answered", { method, waitedMs: ANSWER_DEADLINE_MS })
        // Only a result is of interest late: a refusal changed nothing in the core, and neither does a connection that closes.
        if (late !== undefined) void answer.then(late, () => {})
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

  /** Seals each secret under its account's name, one after another, and rejects with what the first that could not be sealed threw. */
  async function seal(accountId: string, secrets: ReadonlyArray<[SourceSecretSlot, string]>): Promise<void> {
    try {
      for (const [slot, value] of secrets) await vault.set(sourceSecretName(accountId, slot), value)
    } finally {
      // An account that went while its secret was being sealed left an entry that nothing else would drop.
      lookSoon()
    }
  }

  /** Has the core remove an account that never had a credential. A refusal is reported, and not tried again on this connection. */
  async function removeForWant(client: Client, accountId: string): Promise<void> {
    const removed = await ask(client, "sources.remove", { accountId })
    if (removed.ok) logger.info(SCOPE, "account without a credential removed", { accountId })
    else logger.warn(SCOPE, "account without a credential not removed", { accountId, code: removed.error.code })
  }

  /**
   * Reads the core's accounts once and holds them against the vault: an entry whose account is gone is dropped, and a connection's first
   * look that read them removes the accounts that never had a credential. Then it ends the wait for each offer the core has settled.
   */
  async function look(): Promise<void> {
    const client = core.client
    if (client === null) return
    const listed = await ask(client, "sources.list", {})
    // The connection went while it answered: the next one is looked at as it becomes the supervisor's.
    if (core.client !== client) return
    if (!listed.ok) {
      logger.warn(SCOPE, "accounts not read", { code: listed.error.code })
      // A connection's first look is owed, and an offer waits on one: any other is made again when the core next tells of a change.
      if (offers.size > 0 || unreconciled === client) cancelLookAgain = setTimer(lookSoon, LOOK_AGAIN_MS)
      return
    }
    const { accounts } = listed.result
    // Nothing is awaited from here on: an entry sealed meanwhile, for an account made after this answer, would pass for
    // one whose account is gone.
    const held = vault.held()
    // Of a file that cannot be read nothing is known: no entry is dropped from it, and no account removed for want of one.
    if (held !== null) {
      drop(orphanedSecrets(accounts, held))
      if (unreconciled === client) {
        for (const accountId of accountsWithoutCredential(accounts, held, connecting)) void removeForWant(client, accountId)
      }
    }
    // Accounts are removed in this one look of a connection or in none: never when the core tells of a change.
    if (unreconciled === client) unreconciled = null
    for (const [accountId, waiting] of offers) {
      const candidate = accounts.find((account) => account.accountId === accountId)?.candidate ?? null
      // The account went, the core was started again, or another offer stands in its place: a standing under another id is not its own.
      if (candidate === null || candidate.offerId !== waiting.offerId) waiting.settle({ state: "lost" })
      else if (candidate.state === "accepted") waiting.settle({ state: "accepted", on: client })
      else if (candidate.state === "refused") waiting.settle({ state: "refused", problem: candidate.problem })
    }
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

  /** Waits until the core has settled a credential that was offered to it, or until the offer is lost. */
  function settled(accountId: string, offerId: string): Promise<Settled> {
    // The core answered the offer on a connection the supervisor had let go of for good: no listing will be read for it.
    if (givenUp) return Promise.resolve({ state: "lost" })
    return new Promise((resolve) => {
      const settle = (how: Settled): void => {
        offers.delete(accountId)
        resolve(how)
      }
      offers.set(accountId, { offerId, settle })
      // The core may have settled it before this heard the offer's id: an event of the core's is no promise of order.
      lookSoon()
    })
  }

  /**
   * Hands the core a credential for an account whose first one no check has named anybody for. "named" when a check
   * has named somebody meanwhile: such an account takes a new credential only as an offer.
   */
  async function setAgain(
    client: Client,
    accountId: string,
    secrets: ReadonlyArray<[SourceSecretSlot, string]>
  ): Promise<"taken" | "named" | Refused> {
    for (const [slot, value] of secrets) {
      const set = await ask(client, "sources.setSecret", { accountId, slot, value })
      if (!set.ok) return set.error.code === "conflict" ? "named" : set
    }
    return "taken"
  }

  /** Offers the core a credential in place of the account's own, and waits for the core's check of it. */
  async function offer(client: Client, accountId: string, secrets: SourceSecrets): Promise<Settled | Refused> {
    const offered = await ask(client, "sources.replaceCredential", { accountId, secrets })
    return offered.ok ? settled(accountId, offered.result.offerId) : offered
  }

  /**
   * Has the core take a credential in place of an account's own: at once while no check has named who the account acts as, and as an offer
   * the core checks from then on. Resolves to the connection on which the core took it or said it uses it, else to the window's answer.
   */
  async function handToCore(
    client: Client,
    { accountId, identity }: Pick<ListedAccount, "accountId" | "identity">,
    secrets: ReadonlyArray<[SourceSecretSlot, string]>
  ): Promise<SourceCredentialReply | { took: Client }> {
    if (identity === null) {
      const set = await setAgain(client, accountId, secrets)
      if (set === "taken") return { took: client }
      if (set !== "named") return set
    }
    const how = await offer(client, accountId, Object.fromEntries(secrets))
    if ("ok" in how) return how
    if (how.state === "accepted") return { took: how.on }
    return how.state === "lost" ? refused("unavailable") : { ok: false, refused: how.problem ?? "refused" }
  }

  // The supervisor has a connection only while the core is ready, and a new one each time the core becomes so.
  const coreChanged = (state?: CoreState): void => {
    const client = core.client
    if (client !== null && client !== followed) {
      followed = client
      unreconciled = client
      client.on("sources.changed", lookSoon)
      // Asked for here, and not left to what the windows are passed: a subscription adds to the connection's others.
      void client.subscribe(["sources.changed"]).catch((err: unknown) => {
        logger.warn(SCOPE, "events not subscribed to", { error: errorLabel(err) })
      })
      lookSoon()
    }
    // A core that is given up settles nothing more, and its accounts are read no more: an offer that waited on it is lost.
    givenUp = state === "failed" || state === "stopped"
    if (givenUp) for (const waiting of offers.values()) waiting.settle({ state: "lost" })
  }
  coreChanged()
  core.onChange(coreChanged)

  return {
    async connect({ source, label, secrets, options }) {
      const offered = inSlots(secrets, SOURCE_SECRET_SLOTS[source])
      if (offered === null) return refused("invalid_params")
      // Asked before the core is, and refusing nothing: what macOS answers changes only the words an account that was made comes with.
      const fileVault = ENCRYPTED_DISK_SOURCES.includes(source) ? await fileVaultState() : "on"
      const client = core.client
      if (client === null) return refused("unavailable")
      // The window is told that a connection which was given up did not happen, so an account it leads to after all is removed.
      const madeLate = (made: MethodResult<"sources.connect">): void => void removeForWant(client, made.accountId)
      const params = { source, ...(label === undefined ? {} : { label }), ...(options === undefined ? {} : { options }) }
      const made = await ask(client, "sources.connect", params, madeLate)
      if (!made.ok) return made
      const { accountId } = made.result
      // Noted before anything more is awaited: until its credential is sealed, a look finds this account with one nowhere.
      connecting.add(accountId)
      try {
        // The vault tells the hand-over of each secret as it is sealed, which sends it to the core before this resolves.
        await seal(accountId, offered)
      } catch (err) {
        if (!(err instanceof VaultError)) throw err
        logger.warn(SCOPE, "credential not sealed", { accountId, error: vaultFailure(err) })
        // What was sealed before the secret that could not be is dropped first: left behind, it would keep an account whose removal fails.
        drop(secretsOf(accountId, vault.held() ?? []))
        // The account is in the one database whichever connection asks: the one it was made on may be gone by now.
        await removeForWant(core.client ?? client, accountId)
        return { ok: false, message: err.message }
      } finally {
        connecting.delete(accountId)
      }
      logger.info(SCOPE, "account connected", { accountId, source })
      if (fileVault === "on") return { ok: true, accountId }
      logger.warn(SCOPE, "file vault not on", { source, state: fileVault })
      return { ok: true, accountId, notice: fileVaultNotice(fileVault) }
    },

    async replaceCredential({ accountId, secrets }) {
      const client = core.client
      if (client === null) return refused("unavailable")
      // One at a time: the core takes a second offer once it has settled the first, whose standing may not have been read by then.
      if (replacing.has(accountId)) return refused("conflict")
      replacing.add(accountId)
      try {
        const listed = await ask(client, "sources.list", {})
        if (!listed.ok) return listed
        const account = listed.result.accounts.find((one) => one.accountId === accountId)
        if (account === undefined || !account.managed) return refused("not_found")
        // A Google credential is a grant only a sign-in makes: while no check has named anybody, the core would take this one as set again.
        if (account.source === "google") return refused("conflict")
        const slots = listedSlots(account)
        const offered = slots === null ? null : inSlots(secrets, slots)
        if (offered === null) return refused("invalid_params")
        // The core has the credential first, and the vault only once the core uses it: nothing is sealed that the core did not take.
        const handed = await handToCore(client, account, offered)
        if (!("took" in handed)) return handed
        try {
          await seal(accountId, offered)
        } catch (err) {
          if (!(err instanceof VaultError)) throw err
          logger.warn(SCOPE, "credential in use and not sealed", { accountId, error: vaultFailure(err) })
          // A core that started meanwhile was handed the old one: then all that is known is that this one was not saved.
          return core.client === handed.took ? { ok: true, saved: false, message: err.message } : { ok: false, message: err.message }
        }
        logger.info(SCOPE, "credential replaced", { accountId })
        return { ok: true, saved: true, inUse: core.client === handed.took }
      } finally {
        replacing.delete(accountId)
      }
    },

    async remove({ accountId }) {
      const client = core.client
      if (client === null) return refused("unavailable")
      const removed = await ask(client, "sources.remove", { accountId })
      if (!removed.ok) return removed
      // Dropped only once the account is gone: in the other order a failure would leave an account without its credential. A later
      // build's slots go too: no build needs what is left of an account the core has removed.
      try {
        // Nothing is dropped from a file that cannot be read: the first look that reads it drops the entries under this build's slots.
        if (vault.removeAccount(accountId) === null) logger.warn(SCOPE, "credential left in a file not read", { accountId })
      } catch (err) {
        logger.warn(SCOPE, "credential not dropped", { accountId, error: vaultFailure(err) })
      }
      logger.info(SCOPE, "account removed", { accountId })
      return { ok: true }
    }
  }
}
