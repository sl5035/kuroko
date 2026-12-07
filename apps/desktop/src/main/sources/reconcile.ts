import type { MethodResult } from "@kuroko/protocol"
import { isSourceSecret, type VaultName } from "../vault/vault"

/** An account as the core lists it. */
export type ListedAccount = MethodResult<"sources.list">["accounts"][number]

/** The start of every name an entry of the vault can have for an account, whichever its slot. */
function prefixOf(accountId: string): string {
  return `source.${accountId}.`
}

/** The secrets of sources' accounts that the vault holds for one account, among the names its file holds. */
export function secretsOf(accountId: string, held: readonly string[]): VaultName[] {
  return held.filter(isSourceSecret).filter((name) => name.startsWith(prefixOf(accountId)))
}

/**
 * The vault's entries to drop: each secret of a source's account whose account the core lists no more. An entry whose
 * name this build cannot read is none of them, and stays.
 */
export function orphanedSecrets(accounts: readonly ListedAccount[], held: readonly string[]): VaultName[] {
  const listed = accounts.map(({ accountId }) => prefixOf(accountId))
  return held.filter(isSourceSecret).filter((name) => !listed.some((prefix) => name.startsWith(prefix)))
}

/**
 * The accounts to remove for want of a credential: the core runs each, none was ever set up, each one's source needs a secret,
 * and neither the core nor the vault holds any for it, under any slot. An account the shell is connecting right now is left out.
 */
export function accountsWithoutCredential(
  accounts: readonly ListedAccount[],
  held: readonly string[],
  connecting: ReadonlySet<string>
): string[] {
  return accounts
    .filter(({ managed, configured, secrets }) => managed && !configured && secrets.length > 0 && secrets.every((secret) => !secret.held))
    .map(({ accountId }) => accountId)
    .filter((accountId) => !connecting.has(accountId) && !held.some((name) => name.startsWith(prefixOf(accountId))))
}
