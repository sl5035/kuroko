import type { DoctorCheck, DoctorCodes } from "@kuroko/protocol"
import type { CheckResult } from "../connectors/contract"
import { AuthFailedError, ForbiddenError, RateLimitedError, SecretNotHeldError, UnavailableError } from "../connectors/errors"
import { connectorOf, type ConnectorSeams } from "../ingest/accounts"
import { failureCode, isoTime } from "../ingest/encoding"
import { listAccounts, readAccountState, type AccountIdentity, type AccountInUse } from "../store/accounts"
import type { Db } from "../store/database"
import { limitedUntil } from "../store/streamRuns"

/** What a check found of an account's credential: its status and code, and what the code's words name beside the source. */
type Found = [DoctorCheck["status"], DoctorCodes["source"], DoctorCheck["fields"]?]

/**
 * Asks the source of each account the core runs, paused ones too, about the account's credential as the account's own check
 * does, and stores nothing of what it answers. The checks run side by side, oldest account first, each settling as it ends.
 */
export function sourceChecks(dependencies: ConnectorSeams & { db: Db }, signal: AbortSignal): Promise<DoctorCheck>[] {
  const { db, clock } = dependencies
  const now = isoTime(clock.now())
  return listAccounts(db).flatMap((account) => {
    const state = readAccountState(db, account.id)
    return state?.managed === true ? [sourceCheck(dependencies, account, state.identity, now, signal)] : []
  })
}

/** Asks an account's source about its credential, and holds the answer to `own`, the person the account acts as. */
async function sourceCheck(
  dependencies: ConnectorSeams & { db: Db },
  account: AccountInUse,
  own: AccountIdentity | null,
  now: string,
  signal: AbortSignal
): Promise<DoctorCheck> {
  const check = (status: DoctorCheck["status"], code: DoctorCodes["source"], fields: DoctorCheck["fields"] = {}): DoctorCheck => ({
    id: `source.${account.id}`,
    status,
    code,
    fields: { source: account.source, ...fields }
  })
  const until = limitedUntil(dependencies.db, account.id, now)
  // The source asked to be left alone until then: a request now would be refused, or spend what the account's reads are owed.
  if (until !== null) return check("warn", "rate_limited", { until })
  try {
    return check(...answered(await connectorOf(dependencies, account).check(signal), own))
  } catch (err) {
    return check(...failed(err, signal))
  }
}

/**
 * What a source's answer says of the credential. One it refuses is refused whoever the answer names, and one that acts as
 * another person than the account's own, both being named, is that person's, whatever it may lack.
 */
function answered({ problem, identity, missing }: CheckResult, own: AccountIdentity | null): Found {
  if (problem === "auth_failed") return ["fail", "key_rejected"]
  if (identity !== null && own !== null && identity.ref !== own.ref) return ["warn", "other_identity"]
  // How many rights it lacks, and never their names: those are the source's own words.
  if (problem === "forbidden" || missing.length > 0) return ["warn", "key_restricted", { missing: missing.length }]
  return ["ok", "source_ok"]
}

/** What a check that threw says of the credential, by the kind of failure: one the limit or the caller called off is no reply. */
function failed(err: unknown, signal: AbortSignal): Found {
  if (signal.aborted) return ["unknown", "no_reply"]
  if (err instanceof AuthFailedError) return ["fail", "key_rejected"]
  if (err instanceof ForbiddenError) return ["warn", "key_restricted", { missing: 0 }]
  if (err instanceof RateLimitedError) return ["warn", "rate_limited", { until: err.retryAt === null ? null : isoTime(err.retryAt) }]
  if (err instanceof SecretNotHeldError) return ["unknown", "no_credential"]
  if (err instanceof UnavailableError) return ["unknown", "unavailable"]
  return ["warn", "check_failed", { error: failureCode(err) }]
}
