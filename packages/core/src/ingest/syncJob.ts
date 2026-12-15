import { z } from "zod"
import { cursorSchema, isoTimeSchema, type Batch, type Connector } from "../connectors/contract"
import {
  AuthFailedError,
  CursorExpiredError,
  ForbiddenError,
  RateLimitedError,
  SchemaDriftError,
  SecretNotHeldError,
  StreamGoneError,
  UnavailableError
} from "../connectors/errors"
import { keptPath } from "../connectors/transport"
import { KurokoError } from "../platform/errors"
import { keptResource, keptRetryAt } from "../platform/http"
import type { Random } from "../platform/random"
import {
  markStreamError,
  markStreamOk,
  readAccount,
  readAccountState,
  readStream,
  restartStream,
  type AccountState,
  type SourceAccount,
  type StreamRef
} from "../store/accounts"
import type { Db } from "../store/database"
import {
  clearUnavailableRuns,
  countUnavailableRun,
  dropPassedLimits,
  endReconcile,
  limitedUntil,
  markStreamBlocked,
  readStreamRun,
  saveLimit,
  streamBlockedBy
} from "../store/streamRuns"
import { connectorOf, refetchRequest, SYNC_JOB, syncRequest, type ConnectorSeams } from "./accounts"
import { appendBatch } from "./append"
import { OTHER_IDENTITY, storeCheckAnswer } from "./check"
import { failureCode, isoTime } from "./encoding"
import type { FirstReads } from "./firstReads"
import { enqueue, type JobHandlers } from "./jobs"

/** The most batches one run of a stream's read stores before it goes back into the queue. */
export const RUN_BATCHES = 5
/** A run that has lasted this long when it has stored a batch reads no further one: in milliseconds. */
export const RUN_LIMIT_MS = 20_000
/** How long a stream waits when its source limits it and names no time, in milliseconds. */
export const LIMITED_WAIT_MS = 60_000
/** How long a stream waits after the first, the second and every further run in a row that found its source unavailable. */
export const UNAVAILABLE_WAITS_MS: readonly [number, number, number] = [60_000, 300_000, 1_800_000]
/** From which run in a row that found the source unavailable the stream shows it as its error. */
export const UNAVAILABLE_SHOWN_FROM = 3
/** The longest pause a connector's batch may ask for, in milliseconds. */
export const LONGEST_PAUSE_MS = 86_400_000

/** Calls off whatever asks an account's source, and gives each such job the signal that says so. */
export interface AccountStops {
  /** The signal that aborts when the account is next stopped. */
  signal(accountId: string): AbortSignal
  /** Calls off whatever holds the account's signal now. A job that takes the signal afterwards is not called off by it. */
  stop(accountId: string): void
}

export function createAccountStops(): AccountStops {
  const controllers = new Map<string, AbortController>()
  return {
    signal(accountId) {
      const controller = controllers.get(accountId) ?? new AbortController()
      controllers.set(accountId, controller)
      return controller.signal
    },
    stop(accountId) {
      controllers.get(accountId)?.abort()
      controllers.delete(accountId)
    }
  }
}

// The ends of a run after which nothing reads the stream until a check passes, a secret comes or the source lets it.
const HALTING: ReadonlySet<RunOutcome["kind"]> = new Set(["secret_not_held", "auth_failed", "blocked"])

/** How one run of a stream's read ended. What is written, and when the stream is read next, follow from this alone. */
export type RunOutcome =
  | { kind: "current"; windowEnd: string }
  | { kind: "more" }
  | { kind: "paced"; until: number }
  | { kind: "limited"; until: number; resource: string | null }
  | { kind: "unavailable" }
  | { kind: "secret_not_held" }
  | { kind: "auth_failed" }
  | { kind: "blocked"; code: "forbidden" | "stream_gone" | "schema_drift" | "cursor_expired"; path: string | null }
  | { kind: "cursor_expired" }
  | { kind: "stopped" }

/** Whether an account's streams are read at all: the core runs it, what it reads is chosen, and it is neither paused nor on its way out. */
export function isRead(account: Pick<SourceAccount, "status"> | undefined, state: AccountState | undefined): state is AccountState {
  return (
    account !== undefined &&
    state !== undefined &&
    state.managed &&
    state.configured &&
    account.status !== "paused" &&
    account.status !== "disconnected"
  )
}

/** What a failed read of a source comes to; undefined for a failure that is none of the source's own, which is thrown on. */
export function outcomeOfFailure(err: unknown, now: number): RunOutcome | undefined {
  if (err instanceof RateLimitedError) {
    return { kind: "limited", until: keptRetryAt(err.retryAt, now) ?? now + LIMITED_WAIT_MS, resource: keptResource(err.resource) }
  }
  if (err instanceof UnavailableError) return { kind: "unavailable" }
  if (err instanceof SecretNotHeldError) return { kind: "secret_not_held" }
  if (err instanceof AuthFailedError) return { kind: "auth_failed" }
  if (err instanceof SchemaDriftError) return { kind: "blocked", code: err.code, path: keptPath(err.path) }
  if (err instanceof ForbiddenError || err instanceof StreamGoneError) return { kind: "blocked", code: err.code, path: null }
  // Only whoever knows where the run began can say whether a cursor that expired is the stream's error.
  if (err instanceof CursorExpiredError) return { kind: "cursor_expired" }
  return undefined
}

export interface SyncJobSeams extends ConnectorSeams {
  db: Db
  random: Random
  stops: AccountStops
  /** Told the ids of the answers that lost what they said to a deletion, once the batch that brought it is stored; never of none. */
  onAnswersErased(answerIds: string[]): void
  /** Told the ids of the subjects whose facts a deletion changed, once the batch or the part that brought it is stored; never of none. */
  onFactsChanged(subjectIds: string[]): void
  /** Told the id of an account whose listing a run changed beyond its streams' own fields. */
  onChanged(accountId: string): void
  /** Told how far each stream's first read has got, and when a run's end says something of it. */
  firstReads: FirstReads
}

/** Raised when a batch asks for a pause until something that is no moment of the fixed form. */
export class InvalidBatchError extends KurokoError {
  readonly code = "invalid_batch"

  constructor() {
    super("a batch's resumeAt is no moment of the form YYYY-MM-DDTHH:MM:SS.sssZ")
  }
}

/** How a run ended, with what it stored on the way: its batches, the events the log gained and the items that failed. */
interface RunEnd {
  outcome: RunOutcome
  batches: number
  inserted: number
  failures: number
}

const REQUEST_SCHEMA = z.strictObject({ accountId: z.string(), stream: z.string() })

/** What a job runner needs to read the streams of the accounts the core runs, a few batches to a run. */
export function syncHandlers(seams: SyncJobSeams): JobHandlers {
  return {
    [SYNC_JOB]: async (payload, jobSignal) => {
      const ref = REQUEST_SCHEMA.parse(payload)
      const { db, clock, logger, stops } = seams
      const { accountId } = ref
      const account = readAccount(db, accountId)
      const state = readAccountState(db, accountId)
      // Nothing is written or queued for an account that is not read, or a stream it reads no more: what changes that queues the stream.
      if (account === undefined || !isRead(account, state) || !state.streams.includes(ref.stream)) return
      // A credential the source refused, or one that acts as somebody else, asks nothing more until a check says otherwise.
      if (state.check?.answer?.problem === "auth_failed" || state.check?.error === OTHER_IDENTITY) return
      const now = clock.now()
      dropPassedLimits(db, accountId, isoTime(now))
      const limited = limitedUntil(db, accountId, isoTime(now))
      if (limited !== null) {
        // Looked up as each run starts: a start, a wake and "read again" make the job due at once, and none of them ends a limit.
        enqueue(seams, { ...syncRequest(accountId, ref.stream), delayMs: Date.parse(limited) - now })
        return
      }
      const stopped = stops.signal(accountId)
      const signal = jobSignal === undefined ? stopped : AbortSignal.any([jobSignal, stopped])
      const startedAt = clock.monotonic()
      let connector: Connector
      let run: RunEnd
      try {
        connector = connectorOf(seams, account)
        run = await read(seams, connector, ref, signal)
      } catch (err) {
        markStreamError(db, ref, { error: failureCode(err), at: isoTime(clock.now()) })
        throw err
      }
      const { outcome, batches, inserted, failures } = run
      // One transaction: an outcome stored without the request for its next run would be stored once more by the try the queue makes.
      db.transaction(() => {
        const delayMs = settle(seams, ref, outcome, connector.capabilities.pollSeconds)
        if (delayMs !== undefined) enqueue(seams, { ...syncRequest(accountId, ref.stream), delayMs })
      })
      if (outcome.kind === "current") seams.firstReads.caughtUp(ref)
      else if (HALTING.has(outcome.kind)) seams.firstReads.halted(ref)
      const durationMs = Math.round(clock.monotonic() - startedAt)
      // A path is kept only in the form of a schema's keys and positions. A stream's name is not logged: it may be a channel's.
      const path = outcome.kind === "blocked" && outcome.path !== null ? { path: outcome.path } : {}
      logger.info("ingest", "sync_run", {
        accountId,
        source: account.source,
        outcome: outcome.kind,
        batches,
        inserted,
        failures,
        durationMs,
        ...path
      })
      // Told last and with nothing awaited after it, as a check tells: whoever lists on hearing it finds the run's job gone.
      if (outcome.kind === "auth_failed") seams.onChanged(accountId)
    }
  }
}

/**
 * Reads a stream from its stored cursor to a window that ends now, storing each batch as it arrives, until the source has no more
 * or one of the run's limits is met, and says how the run ended. What is none of a run's outcomes is thrown.
 */
async function read(seams: SyncJobSeams, connector: Connector, ref: StreamRef, signal: AbortSignal): Promise<RunEnd> {
  const { db, clock, random } = seams
  const { reconcile } = readStreamRun(db, ref)
  const cursor = cursorSchema.parse(readStream(db, ref)?.cursor ?? null)
  const startedAt = clock.monotonic()
  // Fixed before the first request, so a source that never stops changing cannot keep the run going.
  const windowEnd = isoTime(clock.now())
  // The cursor moves past an item that failed: only a read by id brings it back, so where there is one it is set aside at once.
  const readsById = connector.fetch !== undefined
  const stored = { batches: 0, inserted: 0, failures: 0 }
  const ended = (outcome: RunOutcome): RunEnd => ({ outcome, ...stored })
  try {
    for await (const batch of connector.sync(ref.stream, cursor, { end: windowEnd }, signal)) {
      if (signal.aborted) return ended({ kind: "stopped" })
      const pausedUntil = pauseOf(batch)
      const marked = reconcile ? { ...batch, events: batch.events.map((event) => ({ ...event, via: "reconcile" as const })) } : batch
      const appended = appendBatch({ db, clock, random }, { ...ref, batch: marked, windowEnd, holdAtFirstFailure: readsById })
      stored.batches += 1
      stored.inserted += appended.inserted
      stored.failures += appended.failures
      seams.firstReads.read(ref, batch.progress)
      if (appended.erasedAnswers.length > 0) seams.onAnswersErased(appended.erasedAnswers)
      if (appended.changedSubjects.length > 0) seams.onFactsChanged(appended.changedSubjects)
      // Asked for at once, as a request with a delay would put off a re-read that waits for an earlier item: it waits by itself.
      if (readsById && appended.failures > 0) enqueue(seams, refetchRequest(ref.accountId, ref.stream))
      if (pausedUntil !== undefined) return ended({ kind: "paced", until: pausedUntil })
      if (stored.batches === RUN_BATCHES || clock.monotonic() - startedAt >= RUN_LIMIT_MS) return ended({ kind: "more" })
      // One batch, then the event loop gets its turn: a source read without a pause keeps no live work waiting.
      await clock.turn()
    }
  } catch (err) {
    // A read that was called off rejects with whatever its signal was aborted with: the signal says so, and no error's class.
    if (signal.aborted) return ended({ kind: "stopped" })
    const outcome = outcomeOfFailure(err, clock.now())
    if (outcome === undefined) throw err
    // A cursor that expires in a read from the start, or again before that read has reached its window, would expire for ever.
    if (outcome.kind === "cursor_expired" && (cursor === null || reconcile)) {
      return ended({ kind: "blocked", code: "cursor_expired", path: null })
    }
    return ended(outcome)
  }
  // A connector that ends quietly once it is called off has not read its stream to the window's end.
  return ended(signal.aborted ? { kind: "stopped" } : { kind: "current", windowEnd })
}

/** Until when a batch asks its stream to be left alone, in epoch milliseconds, or undefined; throws InvalidBatchError for no moment. */
function pauseOf(batch: Batch): number | undefined {
  if (batch.resumeAt === undefined) return undefined
  const until = isoTimeSchema.safeParse(batch.resumeAt).success ? Date.parse(batch.resumeAt) : Number.NaN
  // The form alone lets a thirteenth month through, and a 30 February is read as 2 March: neither is the moment that was written.
  if (Number.isNaN(until) || isoTime(until) !== batch.resumeAt) throw new InvalidBatchError()
  return until
}

/**
 * Writes what an outcome says of a stream, and returns how long the stream waits for its next run, in milliseconds: undefined
 * where none is asked for, and the stream is left to whatever queues it next.
 */
function settle(seams: SyncJobSeams, ref: StreamRef, outcome: RunOutcome, pollSeconds: number): number | undefined {
  const { db, clock } = seams
  const now = clock.now()
  const at = isoTime(now)
  if (outcome.kind === "stopped" || outcome.kind === "secret_not_held") return undefined
  if (outcome.kind === "unavailable") return unavailableWaitMs(countUnavailableRun(db, ref, { shownFrom: UNAVAILABLE_SHOWN_FROM, at }))
  // Every other end of a run has asked the source and had an answer: the row of runs that found it unavailable is over.
  clearUnavailableRuns(db, ref, at)
  switch (outcome.kind) {
    case "current":
      // A re-read that found the stream blocked asked for nothing more: it is asked for in the run's transaction, before the block goes.
      if (streamBlockedBy(db, ref) !== null) enqueue(seams, refetchRequest(ref.accountId, ref.stream))
      markStreamOk(db, ref, { windowEnd: outcome.windowEnd, at })
      endReconcile(db, ref)
      return pollSeconds * 1_000
    case "more":
      return 0
    case "paced":
      return Math.min(Math.max(0, outcome.until - now), LONGEST_PAUSE_MS)
    case "limited":
      saveLimit(db, { accountId: ref.accountId, resource: outcome.resource, until: isoTime(outcome.until), at })
      return outcome.until - now
    case "auth_failed":
      // The source's answer to a read is the newest word on the credential: it is the account's check from here on.
      storeCheckAnswer(seams, ref.accountId, {
        at,
        identity: null,
        answer: { problem: "auth_failed", missing: [], containers: [], expiresAt: null }
      })
      return undefined
    case "blocked":
      // The read a check queues next begins at the start: the cursor that expired is of no use to it.
      if (outcome.code === "cursor_expired") restartStream(db, ref, at)
      markStreamError(db, ref, { error: outcome.code, at })
      // The source refused the stream itself: nothing else asks it about the stream until a read reaches the window's end.
      if (outcome.code === "forbidden" || outcome.code === "stream_gone") markStreamBlocked(db, ref, { code: outcome.code, at })
      return undefined
    case "cursor_expired":
      restartStream(db, ref, at)
      return 0
  }
}

/** How long a stream waits after the `runs`th run in a row that found its source unavailable, in milliseconds. */
function unavailableWaitMs(runs: number): number {
  const [first, second, later] = UNAVAILABLE_WAITS_MS
  return runs <= 1 ? first : runs === 2 ? second : later
}
