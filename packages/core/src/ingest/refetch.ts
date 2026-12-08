import { z } from "zod"
import { readAccount, readAccountState, type SourceAccount, type StreamRef } from "../store/accounts"
import { dropPassedLimits, limitedUntil, saveLimit } from "../store/streamRuns"
import { OTHER_IDENTITY, storeCheckAnswer } from "./check"
import { failureCode, isoTime } from "./encoding"
import { enqueue, type JobRequest } from "./jobs"
import { isRead, type RunOutcome, type SyncJobSeams } from "./syncJob"

/** The most items one run asks a source for by id. */
export const REFETCH_ITEMS = 50
/** How long a re-read or a sweep waits after a run that found its source unavailable, in milliseconds. */
export const UNAVAILABLE_WAIT_MS = 1_800_000
/** The reason an item is recorded as failing with when a read by id that asked for it said nothing of it. */
export const UNANSWERED = "unanswered"
/** The reason an item is recorded as failing with when the reply to a read by id of that item alone did not fit. */
export const UNREADABLE_REPLY = "schema_drift"
/** The ends of an ask that leave the work as it stands, to go on once the source can be asked again. */
export const INTERRUPTIONS: ReadonlySet<RunOutcome["kind"]> = new Set(["limited", "unavailable", "secret_not_held", "auth_failed"])

/** What a job about one stream holds once it may ask the stream's source: the account, and the signal that calls it off. */
export interface StreamJobStart {
  ref: StreamRef
  account: SourceAccount
  signal: AbortSignal
}

const REQUEST_SCHEMA = z.strictObject({ accountId: z.string(), stream: z.string() })

/**
 * Looks at a stream's account as a job about the stream starts. Undefined when the source is not to be asked: the account is
 * not read, reads the stream no more or has its credential refused, or it is limited and the job was asked for again for then.
 */
export function startStreamJob(
  seams: Pick<SyncJobSeams, "db" | "clock" | "random" | "stops">,
  request: (accountId: string, stream: string) => JobRequest,
  payload: unknown,
  jobSignal: AbortSignal | undefined
): StreamJobStart | undefined {
  const { db, clock, stops } = seams
  const ref = REQUEST_SCHEMA.parse(payload)
  const account = readAccount(db, ref.accountId)
  const state = readAccountState(db, ref.accountId)
  if (account === undefined || !isRead(account, state) || !state.streams.includes(ref.stream)) return undefined
  if (state.check?.answer?.problem === "auth_failed" || state.check?.error === OTHER_IDENTITY) return undefined
  const now = clock.now()
  dropPassedLimits(db, ref.accountId, isoTime(now))
  const limited = limitedUntil(db, ref.accountId, isoTime(now))
  if (limited !== null) {
    enqueue(seams, { ...request(ref.accountId, ref.stream), delayMs: Date.parse(limited) - now })
    return undefined
  }
  const own = stops.signal(ref.accountId)
  return { ref, account, signal: jobSignal === undefined ? own : AbortSignal.any([jobSignal, own]) }
}

/**
 * Writes what an ask the source did not answer comes to for the account, and returns how long the job waits for its
 * next run; undefined when nothing is queued, and whatever next asks for the account's reads asks for the job again.
 */
export function settleFailedAsk(
  seams: Pick<SyncJobSeams, "db" | "clock" | "random" | "onChanged">,
  accountId: string,
  outcome: RunOutcome
): number | undefined {
  const { db, clock } = seams
  const now = clock.now()
  const at = isoTime(now)
  if (outcome.kind === "limited") {
    saveLimit(db, { accountId, resource: outcome.resource, until: isoTime(outcome.until), at })
    return outcome.until - now
  }
  if (outcome.kind === "unavailable") return UNAVAILABLE_WAIT_MS
  if (outcome.kind === "auth_failed") {
    // As for a read of a stream: the source's answer is the newest word on the credential, and the account's check from here on.
    storeCheckAnswer(seams, accountId, {
      at,
      identity: null,
      answer: { problem: "auth_failed", missing: [], containers: [], expiresAt: null }
    })
    seams.onChanged(accountId)
  }
  return undefined
}

/**
 * What a run's record says of an ask the source did not answer: the outcome's own word where it only interrupts, and
 * `failed` for any other, with the error's code and, for a reply that did not fit, the path. Never a value.
 */
export function failedAskFields(err: unknown, outcome: RunOutcome): Record<string, string> {
  if (INTERRUPTIONS.has(outcome.kind)) return { outcome: outcome.kind }
  const failed = { outcome: "failed", error: failureCode(err) }
  return outcome.kind === "blocked" && outcome.path !== null ? { ...failed, path: outcome.path } : failed
}
