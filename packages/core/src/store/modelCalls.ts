import type { Db } from "./database"

export type ModelCallOutcome = "ok" | "error" | "cancelled" | "timeout" | "stalled"

/** Who a model call is for: the user, who asked for it, or Kuroko, which started it unasked. Only the second counts toward the cap. */
export const BUDGET_CLASSES = ["asked", "unprompted"] as const
export type BudgetClass = (typeof BUDGET_CLASSES)[number]

/** The error code of a call an open breaker turned away. It is kept as a row, and was sent to no provider. */
export const TURNED_AWAY = "breaker_open"

/** One call to a model as the meter keeps it: what it used, how long it took and how it ended, and nothing of what was said. */
export interface ModelCall {
  id: string
  role: string
  provider: string
  model: string
  /** Every token sent, those the provider read from its cache among them. */
  inputTokens: number
  cachedTokens: number
  outputTokens: number
  /** In US dollars; null when the model's price is not known. */
  costUsd: number | null
  /** Milliseconds until the first piece of text or call; null when none came. */
  firstTokenMs: number | null
  totalMs: number
  outcome: ModelCallOutcome
  /** A short code for what went wrong, never a message; null when nothing did. */
  errorCode: string | null
  at: string
  /** What the call was made for, as its caller names it: an answer's id, a batch's. */
  purposeRef: string | null
  /** Who the call was for. */
  budget: BudgetClass
}

/** What the calls for one role used on one day. */
export interface UsageRow {
  /** The day in UTC, as YYYY-MM-DD. */
  day: string
  role: string
  calls: number
  inputTokens: number
  cachedTokens: number
  outputTokens: number
  /** The cost of the calls whose price is known, in US dollars; null when none of them has one. */
  costUsd: number | null
}

/** How long a call took and how it ended, as the meter kept it. */
export type CallTime = Pick<ModelCall, "totalMs" | "outcome">

export function insertModelCall(db: Db, call: ModelCall): void {
  db.run(
    `INSERT INTO model_call (id, role, provider, model, input_tokens, cached_tokens, output_tokens, cost_usd, first_token_ms,
       total_ms, outcome, error_code, at, purpose_ref, budget)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    call.id,
    call.role,
    call.provider,
    call.model,
    call.inputTokens,
    call.cachedTokens,
    call.outputTokens,
    call.costUsd,
    call.firstTokenMs,
    call.totalMs,
    call.outcome,
    call.errorCode,
    call.at,
    call.purposeRef,
    call.budget
  )
}

/**
 * Totals the calls made at `since` or later by day and by role, however each call ended; the earliest day comes first.
 * A call that was turned away is not among them: nothing was asked of a provider, so it is no call that was made.
 */
export function usageSummary(db: Db, { since }: { since: string }): UsageRow[] {
  return db.all<UsageRow>(
    `SELECT substr(at, 1, 10) AS day, role, count(*) AS calls, sum(input_tokens) AS inputTokens, sum(cached_tokens) AS cachedTokens,
       sum(output_tokens) AS outputTokens, sum(cost_usd) AS costUsd
     FROM model_call WHERE at >= ? AND error_code IS NOT ? GROUP BY day, role ORDER BY day, role`,
    since,
    TURNED_AWAY
  )
}

/** How long each call made for a role took and how it ended, in the order the calls were kept; a call turned away is not among them. */
export function callTimes(db: Db, { role }: { role: string }): CallTime[] {
  return db.all<CallTime>(
    "SELECT total_ms AS totalMs, outcome FROM model_call WHERE role = ? AND error_code IS NOT ? ORDER BY rowid",
    role,
    TURNED_AWAY
  )
}
