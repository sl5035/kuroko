import type { MethodResult } from "@kuroko/protocol"
import { t } from "@shared/i18n"
import type { CoreFailure } from "@shared/ipc"
import type { CoreAnswer } from "./coreQuery"
import { METERED_ROLES } from "./models"

/** What the calls for one role used on one day, as the core counts it. */
type DayUsage = MethodResult<"usage.summary">["usage"][number]
type RoleTotal = Omit<DayUsage, "day">

/** What the calls for one role used over the days of a period. */
export interface RoleUsage extends RoleTotal {
  /** The role in words, or the core's own name for a role this window has no words for. */
  label: string
}

/** The two periods the section shows, each by role. */
export interface UsagePeriods {
  today: RoleUsage[]
  week: RoleUsage[]
}

/** The days before today that the longer period counts: with today they are the last seven days. */
const DAYS_BEFORE_TODAY = 6
/** The least cost that is shown as a number: a hundredth of a cent. */
const LEAST_COST_SHOWN = 0.0001

/** The first moment of the day that lies so many days before `now`, by this Mac's clock, as the core takes a time. */
function dayStart(now: Date, daysBefore: number): string {
  // Counted back by the calendar: a day on which the clocks change is an hour shorter or longer.
  return new Date(now.getFullYear(), now.getMonth(), now.getDate() - daysBefore).toISOString()
}

/** Since when each period counts: today from its first moment, and the last seven days, of which today is the last. */
export function usageSince(now: Date): { today: string; week: string } {
  return { today: dayStart(now, 0), week: dayStart(now, DAYS_BEFORE_TODAY) }
}

/** Two costs as one. A cost the core does not know adds nothing, and the sum is unknown only when both are. */
function costsAdded(one: number | null, other: number | null): number | null {
  if (one === null) return other
  return other === null ? one : one + other
}

function added(one: RoleTotal, other: RoleTotal): RoleTotal {
  return {
    role: one.role,
    calls: one.calls + other.calls,
    inputTokens: one.inputTokens + other.inputTokens,
    cachedTokens: one.cachedTokens + other.cachedTokens,
    outputTokens: one.outputTokens + other.outputTokens,
    costUsd: costsAdded(one.costUsd, other.costUsd)
  }
}

/**
 * What each role used over all the days the core sent, a row for each role: first the roles the Models section has,
 * in its order and its words, then any other by the core's own name. A cost is of the days that have one.
 */
export function byRole(usage: DayUsage[]): RoleUsage[] {
  const totals = new Map<string, RoleTotal>()
  for (const { role, calls, inputTokens, cachedTokens, outputTokens, costUsd } of usage) {
    const total = { role, calls, inputTokens, cachedTokens, outputTokens, costUsd }
    const before = totals.get(role)
    totals.set(role, before === undefined ? total : added(before, total))
  }
  const named = METERED_ROLES.flatMap(({ role, label }): RoleUsage[] => {
    const total = totals.get(role)
    totals.delete(role)
    return total === undefined ? [] : [{ ...total, label }]
  })
  const others = [...totals.values()].sort((one, other) => (one.role < other.role ? -1 : 1))
  return [...named, ...others.map((total) => ({ ...total, label: total.role }))]
}

function inDollars(amount: number): string {
  return amount.toLocaleString("en-US", { style: "currency", currency: "USD", minimumFractionDigits: 4, maximumFractionDigits: 4 })
}

/** A cost in dollars, to a hundredth of a cent, or that it is unknown, for one the core could not tell. */
export function costInWords(costUsd: number | null): string {
  if (costUsd === null) return t("Unknown")
  // Rounded, a cost this small would read as that of a call that was free, or as more than it is.
  if (costUsd > 0 && costUsd < LEAST_COST_SHOWN) return t("< {cost}", { cost: inDollars(LEAST_COST_SHOWN) })
  return inDollars(costUsd)
}

/**
 * What the section has of its two calls, as one answer: both periods by role once each call was answered, and what
 * went wrong with either of them.
 */
export function usageRead(
  today: CoreAnswer<"usage.summary">,
  week: CoreAnswer<"usage.summary">
): { data: UsagePeriods | null; error: CoreFailure | null } {
  const data = today.data && week.data ? { today: byRole(today.data.usage), week: byRole(week.data.usage) } : null
  return { data, error: today.error ?? week.error }
}
