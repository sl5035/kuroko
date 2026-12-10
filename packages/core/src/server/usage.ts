import { isoTime } from "../ingest/encoding"
import { BUDGET_WINDOW_MS, type Budget } from "../models/budget"
import type { Clock } from "../platform/clock"
import type { Db } from "../store/database"
import { spendSince, usageSummary } from "../store/modelCalls"
import { sttSpendSince, sttUsageSummary } from "../store/sttUsage"
import type { ServiceHandlers } from "./rpc"

// Every stored time sorts after the empty text, so it stands for the beginning of them all.
const EVER = ""

type UsageHandlers = Pick<ServiceHandlers, "usage.summary" | "usage.budget">

/**
 * The methods that report what the model calls used and what the speech-to-text streams came to, both from the same
 * moment on, and where the cap on what Kuroko spends by itself stands: numbers, lengths and costs, and nothing of what was said.
 */
export function usageHandlers({ db, clock, budget }: { db: Db; clock: Clock; budget: Budget }): UsageHandlers {
  return {
    "usage.summary": ({ since = EVER }) => ({ usage: usageSummary(db, { since }), speech: sttUsageSummary(db, { since }) }),
    "usage.budget"() {
      // Usage's pause speaks of embedding: the other work the cap holds asks `standing` of its own roles before it starts.
      const { capUsd, unpromptedUsd, unpricedCalls, paused } = budget.standing("embed")
      const since = isoTime(clock.now() - BUDGET_WINDOW_MS)
      const askedUsd = spendSince(db, "asked", since).costUsd
      return { capUsd, unpromptedUsd, unpricedCalls, askedUsd, speechUsd: sttSpendSince(db, since), paused }
    }
  }
}
