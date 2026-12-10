import type { Clock } from "../platform/clock"
import { errorFields, type Logger } from "../platform/logger"
import { newId, type Random } from "../platform/random"
import type { Db } from "../store/database"
import { insertModelCall, type BudgetClass, type ModelCallOutcome } from "../store/modelCalls"
import type { CostOf } from "./config"
import type { LlmUsage, ModelRole, ProviderName } from "./types"

/** One call as it ended, for the meter to keep. */
export interface MeteredCall {
  role: ModelRole
  provider: ProviderName
  model: string
  /** What the provider counted of the call; nothing when it gave no count. */
  usage: LlmUsage
  /**
   * What tells the call's cost: `priced` from the usage as Kuroko prices it, `free` when the provider counts the call and does
   * not bill it, `unknown` when a provider was reached and gave no count.
   */
  cost: "priced" | "free" | "unknown"
  /** The wall-clock time the call began at, in epoch milliseconds. */
  startedAt: number
  /** Milliseconds until the first piece of text or call; null when none came. */
  firstTokenMs: number | null
  totalMs: number
  outcome: ModelCallOutcome
  /** A short code for what went wrong, never a message; null when nothing did. */
  errorCode: string | null
  /** What the call was made for, as its caller names it. */
  purposeRef?: string
  /** Who the call was for. */
  budget: BudgetClass
}

export interface Meter {
  /** Keeps one call as a row. It never fails the call it measures: a row that cannot be written is logged instead. */
  record(call: MeteredCall): void
}

/** The meter of a core: every model call, however it ended, becomes one row that holds no content, with the cost Kuroko prices it at. */
export function createMeter(deps: { db: Db; clock: Clock; random: Random; logger: Logger; costOf: CostOf }): Meter {
  const { db, clock, random, logger, costOf } = deps
  return {
    record(call) {
      const { role, provider, model, usage } = call
      try {
        insertModelCall(db, {
          id: newId(clock, random),
          role,
          provider,
          model,
          inputTokens: usage.inputTokens,
          cachedTokens: usage.cachedInputTokens,
          outputTokens: usage.outputTokens,
          costUsd: costUsdOf(call, costOf),
          firstTokenMs: call.firstTokenMs === null ? null : Math.round(call.firstTokenMs),
          totalMs: Math.round(call.totalMs),
          outcome: call.outcome,
          errorCode: call.errorCode,
          at: new Date(call.startedAt).toISOString(),
          purposeRef: call.purposeRef ?? null,
          budget: call.budget
        })
      } catch (err) {
        // The isolation boundary: a call ends as it ended, whether or not the row that says so could be written.
        logger.error("models", "meter_failed", { role, provider, model, ...errorFields(err) })
      }
    }
  }
}

/** What a call's row says it cost: null where that cannot be told, which is not a cost of nothing. */
function costUsdOf({ provider, model, usage, cost }: MeteredCall, costOf: CostOf): number | null {
  if (cost === "unknown") return null
  return cost === "free" ? 0 : costOf(provider, model, usage)
}
