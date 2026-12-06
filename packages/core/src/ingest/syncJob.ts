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
import { KurokoError } from "../platform/errors"
import { keptResource, keptRetryAt } from "../platform/http"
import type { AccountState, SourceAccount } from "../store/accounts"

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
  if (err instanceof SchemaDriftError) return { kind: "blocked", code: err.code, path: err.path }
  if (err instanceof ForbiddenError || err instanceof StreamGoneError) return { kind: "blocked", code: err.code, path: null }
  // Only whoever knows where the run began can say whether a cursor that expired is left for the next check.
  if (err instanceof CursorExpiredError) return { kind: "cursor_expired" }
  return undefined
}

/** Raised when a batch asks for a pause until something that is no moment of the fixed form. */
export class InvalidBatchError extends KurokoError {
  readonly code = "invalid_batch"

  constructor() {
    super("a batch's resumeAt is no moment of the form YYYY-MM-DDTHH:MM:SS.sssZ")
  }
}
