import { SOURCE_SECRET_SLOT_SCHEMA, sourceSecretName } from "@kuroko/protocol"
import { z } from "zod"
import { isoTimeSchema, VISIBILITIES, type CheckResult } from "../connectors/contract"
import { SecretNotHeldError } from "../connectors/errors"
import type { Clock } from "../platform/clock"
import type { LogFields } from "../platform/logger"
import type { Random } from "../platform/random"
import type { Secrets } from "../platform/secrets"
import {
  OTHER_IDENTITY,
  readAccount,
  readAccountState,
  saveCheckAnswer,
  saveCheckError,
  type AccountIdentity,
  type AccountState,
  type CheckAnswer,
  type SourceAccount
} from "../store/accounts"
import type { Db } from "../store/database"
import { candidateSecretName, connectorOf, type Candidates, type ConnectorSeams } from "./accounts"
import { failureCode, isoTime } from "./encoding"
import type { JobHandlers, JobRequest } from "./jobs"
import { truncateLogSoon } from "./truncate"

/** The kind of the jobs that ask a source about an account's credential. */
export const CHECK_JOB = "check"

// The store's own, whose writer keeps this one code standing over a later failure: named here for whoever reads how a check ended.
export { OTHER_IDENTITY }

export interface CheckSeams extends ConnectorSeams {
  db: Db
  random: Random
  candidates: Candidates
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
      const { db, logger, secrets, candidates, onChanged } = seams
      const before = ownAccount(db, accountId)
      // An account that is gone, on its way out or not the core's to run is not asked about.
      if (before === undefined) return
      // Noted before the source is asked: a credential offered while this run waits is the next run's to ask about.
      const offer = candidates.get(accountId)
      const candidate = offer?.state === "checking"
      const asked = await ask(seams, before.account, candidate, signal)
      const now = ownAccount(db, accountId)
      // The account may have been removed while its source was asked: then nothing is stored and nobody is told, and
      // a credential offered in its place is forgotten with it.
      if (now === undefined) {
        takeCandidate(secrets, accountId)
        candidates.delete(accountId)
        return
      }
      const outcome = candidate
        ? settleCandidate(seams, accountId, offer.offerId, now.state, asked)
        : recordCheck(seams, accountId, now.state, asked)
      logger.info("sources", "checked", { accountId, candidate, ...outcome })
      // Told last: the job is settled as this returns, gone or due a day on, so whoever asks on hearing it finds no check under way.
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

/**
 * Asks the source, about the credential offered in the account's place when `candidate` says so. What it rejects with
 * comes back as a short code, unless the check was called off: that is thrown.
 */
async function ask(seams: CheckSeams, account: SourceAccount, candidate: boolean, signal: AbortSignal): Promise<Asked> {
  try {
    const result = RESULT_SCHEMA.safeParse(await connectorOf(seams, account, { candidate }).check(signal))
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
function recordCheck(seams: CheckSeams, accountId: string, state: AccountState, asked: Asked): LogFields {
  const { db, clock } = seams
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
  storeCheckAnswer(seams, accountId, { at, identity, answer: { problem, missing, containers, expiresAt } })
  return { problem, containers: containers.length }
}

/**
 * Stores what a source answered about an account's credential, and says whether it did, as `saveCheckAnswer` does. What the answer
 * before it named and this one names no more is erased by that: the emptying of the database's log file is asked for with the write.
 */
export function storeCheckAnswer(
  seams: { db: Db; clock: Clock; random: Random },
  accountId: string,
  check: { at: string; answer: CheckAnswer; identity: AccountIdentity | null }
): boolean {
  const { db } = seams
  return db.transaction(() => {
    const before = wordsOf(readAccountState(db, accountId))
    const stored = saveCheckAnswer(db, accountId, check)
    const kept = new Set(wordsOf(readAccountState(db, accountId)))
    if (before.some((word) => !kept.has(word))) truncateLogSoon(seams)
    return stored
  })
}

/** The source's own words that an account stores: what its last answer named, and the name of who it acts as. */
function wordsOf(state: AccountState | undefined): string[] {
  const { missing, containers } = state?.check?.answer ?? { missing: [], containers: [] }
  const who = state?.identity ?? null
  return [...missing, ...containers.flatMap(({ id, name }) => [id, name]), ...(who === null ? [] : [who.name])]
}

/**
 * Settles a credential offered in an account's place by what its source said of it, and returns that as the log may hold
 * it: one that acts as the account's own person takes the place of the account's own, and any other is forgotten.
 */
function settleCandidate(seams: CheckSeams, accountId: string, offerId: string, state: AccountState, asked: Asked): LogFields {
  const { secrets, candidates } = seams
  const refusal = refusalOf(state, asked)
  if (refusal !== null) {
    takeCandidate(secrets, accountId)
    candidates.set(accountId, { offerId, state: "refused", problem: refusal })
    return { error: refusal }
  }
  // The answer is the account's check from here on, as one about its own credential is. It is stored while the offer is held:
  // a run that cannot store it throws, and the try the queue makes next has to find the offer there to ask about.
  const outcome = recordCheck(seams, accountId, state, asked)
  for (const [name, value] of takeCandidate(secrets, accountId)) secrets.set(name, value)
  candidates.set(accountId, { offerId, state: "accepted", problem: null })
  return outcome
}

/** Why a credential offered in an account's place is not taken, as a short code; null for one that acts as the account's own person. */
function refusalOf(state: AccountState, asked: Asked): string | null {
  if ("error" in asked) return asked.error
  const { problem, identity } = asked.result
  // Nobody named is nobody to hold against the account's own person: then the source's own problem is the reason, if it has one.
  if (identity === null || state.identity === null) return problem ?? OTHER_IDENTITY
  return identity.ref === state.identity.ref ? null : OTHER_IDENTITY
}

/** Removes the secrets offered for an account from memory, and returns each under the name it would be held by once accepted. */
export function takeCandidate(secrets: Secrets, accountId: string): [name: string, value: string][] {
  const taken: [string, string][] = []
  // Every slot of every source: an offer is held under slots of its account's source, and so under none but these.
  for (const slot of SOURCE_SECRET_SLOT_SCHEMA.options) {
    const offered = candidateSecretName(accountId, slot)
    const value = secrets.get(offered)
    if (value === undefined) continue
    secrets.set(offered, null)
    taken.push([sourceSecretName(accountId, slot), value])
  }
  return taken
}
