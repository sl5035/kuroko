import { RpcError, SETTINGS } from "@kuroko/protocol"
import type { Clock } from "../platform/clock"
import type { Logger } from "../platform/logger"
import type { Secrets } from "../platform/secrets"
import type { Db } from "../store/database"
import { spendSince } from "../store/modelCalls"
import { readProductSetting } from "../store/settings"
import { resolveEmbedding, resolveRole, type CostOf, type EmbeddingModel, type ModelCatalog, type RoleModel } from "./config"
import type { LlmUsage, ModelRole } from "./types"

/** How far back the cap counts, in milliseconds: a rolling 24 hours, so that nothing depends on a time zone. */
export const BUDGET_WINDOW_MS = 86_400_000

/** Where the cap on work Kuroko starts by itself stands at one moment, for work on one role's model. */
export interface BudgetStanding {
  /** The most that such work may cost in any 24 hours, in US dollars, as the settings hold it now. */
  capUsd: number
  /** What the unprompted calls that began in the last 24 hours cost, of those whose cost is known. */
  unpromptedUsd: number
  /** Those calls whose cost is not known, which the cap cannot count. */
  unpricedCalls: number
  /** Why such work may not start now: the cap is reached, or the role's model has no price; null while it may. */
  paused: "over_cap" | "unpriced_model" | null
  /** While the cap is reached, when the earliest call that counted leaves the 24 hours, in epoch milliseconds; null otherwise. */
  nextLookAt: number | null
}

/** What the rest of the core asks, for every role the work calls, before it starts work unasked. Work that has begun finishes. */
export interface Budget {
  /** Where the cap stands now for work on the model that serves `role`, read anew from the store and the settings at each call. */
  standing(role: ModelRole): BudgetStanding
}

export interface BudgetDependencies {
  db: Db
  clock: Clock
  logger: Logger
  secrets: Secrets
  catalog: ModelCatalog
  /** What the meter prices a call at: a model it gives no cost for at no usage has no price. */
  costOf: CostOf
}

const NO_USAGE: LlmUsage = { inputTokens: 0, cachedInputTokens: 0, cacheWriteTokens: 0, outputTokens: 0 }

/** Builds the cap of a core. */
export function createBudget(deps: BudgetDependencies): Budget {
  const { db, clock, logger, secrets, catalog, costOf } = deps
  // The scheduler looks at every pass, so a stored cap that no longer fits is logged once in a run and not after every job.
  let saidCapDoesNotFit = false

  /** The cap the settings hold now, read by its key alone: its default where the stored one no longer fits. */
  function readCap(): number {
    const { value, fits } = readProductSetting(db, "cost.dailyCapUsd", SETTINGS["cost.dailyCapUsd"])
    if (!fits && !saidCapDoesNotFit) {
      logger.warn("store", "setting_invalid", { key: "cost.dailyCapUsd" })
      saidCapDoesNotFit = true
    }
    return value
  }

  /** The model that would serve the role now, or null when no key would let one. */
  function servingModel(role: ModelRole): RoleModel | EmbeddingModel | null {
    // Its setting alone is read, and one that no longer fits goes unlogged here: the scheduler looks at every pass, and each
    // call of the model logs it.
    if (role === "embed") {
      const embedding = readProductSetting(db, "models.embedding", SETTINGS["models.embedding"]).value
      return resolveEmbedding({ "models.embedding": embedding }, secrets, catalog)
    }
    const roles = readProductSetting(db, "models.roles", SETTINGS["models.roles"]).value
    try {
      return resolveRole(role, { "models.roles": roles }, secrets, catalog)
    } catch (err) {
      if (err instanceof RpcError && err.code === "not_configured") return null
      throw err
    }
  }

  return {
    standing(role) {
      const capUsd = readCap()
      // The window is open at its far end, so a call is out of it at the very moment `nextLookAt` names.
      const since = new Date(clock.now() - BUDGET_WINDOW_MS).toISOString()
      const { costUsd, unpriced, firstAt } = spendSince(db, "unprompted", since)
      const spent = { capUsd, unpromptedUsd: costUsd, unpricedCalls: unpriced }
      if (costUsd >= capUsd) {
        // Null at a cap of 0 with nothing in the window that cost anything: only a change of the cap ends that hold.
        return { ...spent, paused: "over_cap", nextLookAt: firstAt === null ? null : Date.parse(firstAt) + BUDGET_WINDOW_MS }
      }
      const model = servingModel(role)
      // A role no model would serve sends nothing, so nothing it does could go uncounted.
      const priced = model === null || costOf(model.provider, model.model, NO_USAGE) !== null
      return { ...spent, paused: priced ? null : "unpriced_model", nextLookAt: null }
    }
  }
}
