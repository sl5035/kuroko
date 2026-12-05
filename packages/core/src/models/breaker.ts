/**
 * What a role's breaker knows of the model that serves it. Closed, it counts the calls in a row that were slow to the first
 * token or failed. Open, the model is left alone until `until`, a reading of the monotonic clock. On trial, one call is trying it again.
 */
export type BreakerState = { status: "closed"; failures: number } | { status: "open"; until: number } | { status: "trial" }

/** What a call's end says of the model: "ignored" when it says nothing, as when the caller cancelled the call. */
export type CallVerdict = "ok" | "failed" | "ignored"

export const CLOSED: BreakerState = { status: "closed", failures: 0 }
/** So many calls in a row that were slow to the first token or failed open a role's breaker. */
export const FAILURES_TO_OPEN = 3
/** How long an open breaker keeps calls from the role's own model before it lets one try again. */
export const OPEN_MS = 60_000

/**
 * Says whether a call may go to the role's own model now, and what the breaker is from then on. Once an open breaker's
 * time is up, one call is let through as the trial, and until that call has ended every other call is still kept from the model.
 */
export function admit(state: BreakerState, now: number): { own: boolean; trial: boolean; state: BreakerState } {
  if (state.status === "closed") return { own: true, trial: false, state }
  // Each trial gets a state of its own, never a shared one: a trial's call is known by the state it was let through into.
  if (state.status === "open" && now >= state.until) return { own: true, trial: true, state: { status: "trial" } }
  return { own: false, trial: false, state }
}

/**
 * What the breaker is once a call to the role's own model has ended; `trial` says the call was let through as the trial.
 * A breaker that has opened is changed by its trial alone: a call let in before it opened ends without a say in it.
 */
export function settle(state: BreakerState, { verdict, trial }: { verdict: CallVerdict; trial: boolean }, now: number): BreakerState {
  if (state.status === "open" || (state.status === "trial" && !trial)) return state
  // A trial that proved nothing leaves the next call to try in its place.
  if (verdict === "ignored") return state.status === "trial" ? { status: "open", until: now } : state
  if (verdict === "ok") return CLOSED
  const failures = state.status === "closed" ? state.failures + 1 : FAILURES_TO_OPEN
  return failures >= FAILURES_TO_OPEN ? { status: "open", until: now + OPEN_MS } : { status: "closed", failures }
}
