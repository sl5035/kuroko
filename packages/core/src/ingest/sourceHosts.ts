import { SOURCE_NAMES, sourceSecretName, type Settings } from "@kuroko/protocol"
import { allowSource, type ConnectorRegistry } from "../connectors/registry"
import type { AllowList } from "../platform/http"
import type { Secrets } from "../platform/secrets"
import { listAccounts, readAccountState, type SourceAccount } from "../store/accounts"
import type { Db } from "../store/database"
import { candidateSecretName, slotsOf } from "./accounts"

export interface SourceHostsSeams {
  db: Db
  connectors: ConnectorRegistry
  secrets: Secrets
  /** The settings as they stand; asked at every look, so that a change takes effect with the next one. */
  settings(): Pick<Settings, "sources.endpoints">
  /** A part of the allow-list that is the sources' alone: what is revoked here stays allowed wherever else it was. */
  allowList: AllowList
}

/** Keeps the hosts of each source on the allow-list for as long as an account of that source holds a credential. */
export interface SourceHosts {
  /** Told once a secret was set or forgotten, an account went, a check ended or a setting changed: allows and revokes to match. */
  mayHaveChanged(): void
}

export function createSourceHosts({ db, connectors, secrets, settings, allowList }: SourceHostsSeams): SourceHosts {
  // What the last look allowed. The registry cannot say: the host of an address the settings held then is in no entry.
  const allowed: string[] = []

  /** Whether the core runs the account and holds, for every slot of its source, the account's own secret or one offered in its place. */
  function holdsCredential({ id, source }: Pick<SourceAccount, "id" | "source">): boolean {
    if (readAccountState(db, id)?.managed !== true) return false
    return slotsOf(source).every((slot) => secrets.has(sourceSecretName(id, slot)) || secrets.has(candidateSecretName(id, slot)))
  }

  return {
    mayHaveChanged() {
      const endpoints = settings()["sources.endpoints"]
      const holding = listAccounts(db).filter(holdsCredential)
      // Revoked before anything is allowed again, as allowSource leaves to its caller: it takes no host off the list itself.
      for (const host of allowed.splice(0)) allowList.revoke(host)
      for (const source of SOURCE_NAMES) {
        if (!holding.some((account) => account.source === source)) continue
        allowed.push(...allowSource(allowList, connectors[source], endpoints[source]).hosts)
      }
    }
  }
}
