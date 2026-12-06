import { z } from "zod"
import { isoTimeSchema, VISIBILITIES, type CheckResult } from "../connectors/contract"
import { SecretNotHeldError } from "../connectors/errors"
import type { LogFields } from "../platform/logger"
import {
  OTHER_IDENTITY,
  readAccount,
  readAccountState,
  saveCheckAnswer,
  saveCheckError,
  type AccountState,
  type SourceAccount
} from "../store/accounts"
import type { Db } from "../store/database"
import { connectorOf, type ConnectorSeams } from "./accounts"
import { failureCode, isoTime } from "./encoding"
import type { JobHandlers, JobRequest } from "./jobs"

/** The kind of the jobs that ask a source about an account's credential. */
export const CHECK_JOB = "check"

// The store's own, whose writer keeps this one code standing over a later failure: named here for whoever reads how a check ended.
export { OTHER_IDENTITY }

export interface CheckSeams extends ConnectorSeams {
  db: Db
  /** Told the id of an account whose check has ended, whatever came of it. */
  onChanged(accountId: string): void
}

/** What asking a source came to: its answer, or the short code of why there is none, and whether that was for want of a secret. */
type Asked = { result: CheckResult } | { error: string; notHeld: boolean }

const REQUEST_SCHEMA = z.strictObject({ accountId: z.string() })
// What a connector may answer a check with: anything else would be stored, and then refused by every listing of the accounts.
const RESULT_SCHEMA = z.strictObject({
  problem: z.enum(["auth_failed", "forbidden"]).nullable(),
  identity: z.strictObject({ ref: z.string().min(1), name: z.string() }).nullable(),
  missing: z.array(z.string()),
  containers: z.array(z.strictObject({ id: z.string().min(1), name: z.string(), visibility: z.enum(VISIBILITIES) })),
  expiresAt: isoTimeSchema.nullable()
})
const INVALID_RESULT = "invalid_result"

/** What asks for an account's credential to be checked: one job for an account, however often it is asked for. */
export function checkRequest(accountId: string): JobRequest {
  return { kind: CHECK_JOB, key: accountId, payload: { accountId } }
}

/** What a job runner needs to check accounts' credentials. A check is made once: what it could not learn is stored, not tried again. */
export function checkHandlers(seams: CheckSeams): JobHandlers {
  return {
    [CHECK_JOB]: async (payload, signal = new AbortController().signal) => {
      const { accountId } = REQUEST_SCHEMA.parse(payload)
      const { db, logger, onChanged } = seams
      const before = ownAccount(db, accountId)
      // An account that is gone, on its way out or not the core's to run is not asked about.
      if (before === undefined) return
      const asked = await ask(seams, before.account, signal)
      const now = ownAccount(db, accountId)
      // The account may have been removed while its source was asked: then nothing is stored, and nobody is told.
      if (now === undefined) return
      const outcome = recordCheck(seams, accountId, now.state, asked)
      logger.info("sources", "checked", { accountId, ...outcome })
      // Told last: the queue lets go of the job as this returns, so whoever asks on hearing it finds no check under way.
      onChanged(accountId)
    }
  }
}

/** An account the core runs and how it stands, or undefined for one that is gone, on its way out or not the core's own. */
export function ownAccount(db: Db, accountId: string): { account: SourceAccount; state: AccountState } | undefined {
  const account = readAccount(db, accountId)
  const state = readAccountState(db, accountId)
  if (account === undefined || state === undefined || account.status === "disconnected" || !state.managed) return undefined
  return { account, state }
}

/** Asks the source. What it rejects with comes back as a short code, unless the check was called off: that is thrown. */
async function ask(seams: CheckSeams, account: SourceAccount, signal: AbortSignal): Promise<Asked> {
  try {
    const result = RESULT_SCHEMA.safeParse(await connectorOf(seams, account).check(signal))
    return result.success ? { result: result.data } : { error: INVALID_RESULT, notHeld: false }
  } catch (err) {
    // A check that was called off has learnt nothing, and the queue keeps the job of one that throws.
    if (signal.aborted) throw err
    return { error: failureCode(err), notHeld: err instanceof SecretNotHeldError }
  }
}

/**
 * Stores what a check came to, and returns it as the log may hold it: a code or a count, and never what the source names,
 * a person or a permission.
 */
function recordCheck({ db, clock }: CheckSeams, accountId: string, state: AccountState, asked: Asked): LogFields {
  const at = isoTime(clock.now())
  if ("error" in asked) {
    // Not being handed a secret says nothing of the credential or of the source: nothing is stored.
    if (!asked.notHeld) saveCheckError(db, accountId, { error: asked.error, at })
    return { error: asked.error }
  }
  const { problem, identity, missing, containers, expiresAt } = asked.result
  // Who an account acts as is its own: an answer about somebody else's credential says nothing of the account's.
  if (identity !== null && state.identity !== null && identity.ref !== state.identity.ref) {
    saveCheckError(db, accountId, { error: OTHER_IDENTITY, at })
    return { error: OTHER_IDENTITY }
  }
  saveCheckAnswer(db, accountId, { at, identity, answer: { problem, missing, containers, expiresAt } })
  return { problem, containers: containers.length }
}
