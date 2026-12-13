import type { MethodResult, Settings } from "@kuroko/protocol"
import { t } from "@shared/i18n"
import type { CoreFailure } from "@shared/ipc"
import type { CoreAnswer } from "./coreQuery"
import { counted } from "./diagnostics"
import { METERED_ROLES } from "./models"

/** What the calls for one role used on one day, as the core counts it. */
type DayUsage = MethodResult<"usage.summary">["usage"][number]
type RoleTotal = Omit<DayUsage, "day">

/** What the calls for one role used over the days of a period. */
export interface RoleUsage extends RoleTotal {
  /** The role in words, or the core's own name for a role this window has no words for. */
  label: string
}

/** What the speech-to-text streams opened at one provider on one day came to, as the core counts it. */
type DaySpeech = MethodResult<"usage.summary">["speech"][number]
type ProviderTotal = Omit<DaySpeech, "day">

/** What the streams opened at one provider came to over the days of a period. */
export interface SpeechUsage extends ProviderTotal {
  /** The provider's own name, or the core's name for one this window has no words for. */
  label: string
}

/** The two periods the section shows, each by role, and what speech-to-text came to in each, by provider. */
export interface UsagePeriods {
  today: RoleUsage[]
  week: RoleUsage[]
  speech: { today: SpeechUsage[]; week: SpeechUsage[] }
}

/** The days before today that the longer period counts: with today they are the last seven days. */
const DAYS_BEFORE_TODAY = 6
/** The least cost that is shown as a number: a hundredth of a cent. */
const LEAST_COST_SHOWN = 0.0001

// A line for each provider the protocol has, which the compiler asks for, in the order the section lists them.
const SPEECH_PROVIDER_WORDS: Record<NonNullable<Settings["stt.provider"]>, string> = {
  assemblyai: t("AssemblyAI"),
  deepgram: t("Deepgram")
}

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

function speechAdded(one: ProviderTotal, other: ProviderTotal): ProviderTotal {
  return {
    provider: one.provider,
    streams: one.streams + other.streams,
    openMs: one.openMs + other.openMs,
    audioMs: one.audioMs + other.audioMs,
    costUsd: costsAdded(one.costUsd, other.costUsd)
  }
}

/**
 * What the streams opened at each provider came to over all the days the core sent, a row for each provider: first
 * those this window has words for, then any other by the core's own name. A cost is of the days that have one.
 */
export function byProvider(speech: DaySpeech[]): SpeechUsage[] {
  const totals = new Map<string, ProviderTotal>()
  for (const { provider, streams, openMs, audioMs, costUsd } of speech) {
    const total = { provider, streams, openMs, audioMs, costUsd }
    const before = totals.get(provider)
    totals.set(provider, before === undefined ? total : speechAdded(before, total))
  }
  const named = Object.entries(SPEECH_PROVIDER_WORDS).flatMap(([provider, label]): SpeechUsage[] => {
    const total = totals.get(provider)
    totals.delete(provider)
    return total === undefined ? [] : [{ ...total, label }]
  })
  const others = [...totals.values()].sort((one, other) => (one.provider < other.provider ? -1 : 1))
  return [...named, ...others.map((total) => ({ ...total, label: total.provider }))]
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
 * How long something lasted, in digits: minutes and seconds, with the hours before them from an hour on, such as
 * "0:45" and "1:02:03". A part of a second is left out, so two lengths that differ by seconds read apart.
 */
export function durationInDigits(ms: number): string {
  const seconds = Math.floor(ms / 1_000)
  const minutes = Math.floor(seconds / 60)
  const hours = Math.floor(minutes / 60)
  const two = (count: number): string => String(count).padStart(2, "0")
  return hours > 0 ? `${hours}:${two(minutes % 60)}:${two(seconds % 60)}` : `${minutes}:${two(seconds % 60)}`
}

/**
 * What the section has of its two calls, as one answer: both periods by role, with what speech-to-text came to in
 * each by provider, once each call was answered, and what went wrong with either of them.
 */
export function usageRead(
  today: CoreAnswer<"usage.summary">,
  week: CoreAnswer<"usage.summary">
): { data: UsagePeriods | null; error: CoreFailure | null } {
  const data =
    today.data && week.data
      ? {
          today: byRole(today.data.usage),
          week: byRole(week.data.usage),
          speech: { today: byProvider(today.data.speech), week: byProvider(week.data.speech) }
        }
      : null
  return { data, error: today.error ?? week.error }
}

/**
 * What the section has of its three calls, for the line that says what it lacks: both periods once the cap's call is
 * answered too, and what went wrong with any of the three.
 */
export function usageAndBudgetRead(
  read: { data: UsagePeriods | null; error: CoreFailure | null },
  budget: CoreAnswer<"usage.budget">
): { data: UsagePeriods | null; error: CoreFailure | null } {
  return { data: budget.data === null ? null : read.data, error: read.error ?? budget.error }
}

/** What Usage says of the cap, a sentence or two a line. */
export interface BudgetWords {
  /** The cap, and what the work it holds cost in the last 24 hours. */
  cap: string
  /** What answers, searches and speech-to-text cost beside it in that time, never counted. */
  beside: string
  /** How many calls of that work had no known cost; null when none had. */
  unpriced: string | null
  /** What is paused and why, or what the cap holds while nothing is. */
  paused: string
}

/** The cap in dollars: to the cent, and finer where it was set finer. */
function capInDollars(capUsd: number): string {
  return capUsd.toLocaleString("en-US", { style: "currency", currency: "USD", minimumFractionDigits: 2, maximumFractionDigits: 4 })
}

function pausedInWords({ capUsd, paused }: MethodResult<"usage.budget">): string {
  switch (paused) {
    case null:
      return t(
        "What Kuroko did by itself in the last 24 hours is under the cap. The cap holds that work: embedding new and changed items and reading what people write and say for search, judging the other side's questions and preparing their suggestions while suggestions are on, and searching further for an answer. None of it runs on a model Kuroko has no price for."
      )
    case "over_cap":
      // At a cap of 0 no spending that passes out of the 24 hours ends the pause: only a raised cap does.
      if (capUsd === 0) {
        return t(
          "Paused: the cap is {cap}, so Kuroko embeds nothing new or changed and does not read what people write and say for search by itself until the cap is raised, and search finds new items by their words alone. Meanwhile no question of the other side is judged, no suggestion is prepared and no answer is searched further. Answers you ask for are still given, with no further search, and listening is never paused.",
          { cap: capInDollars(capUsd) }
        )
      }
      return t(
        "Paused: what Kuroko did by itself in the last 24 hours reached the cap, so it is not embedding new or changed items or reading what people write and say for search, and search finds those items by their words alone. Meanwhile no question of the other side is judged, no suggestion is prepared and no answer is searched further. Embedding and the reading of what people write and say go on by themselves as that spending passes out of the last 24 hours. Answers you ask for are still given, with no further search, and listening is never paused."
      )
    case "unpriced_model":
      return t(
        "Paused: Kuroko has no price for the embedding model in use, so the cap could not count what embedding costs, and Kuroko is not embedding new or changed items: search finds them by their words alone. Meanwhile no suggestion is prepared and no answer is searched further. Under Models, choose Default for Embedding, or a model Kuroko has a price for. Answers you ask for are still given, with no further search, and listening is never paused."
      )
  }
}

/** How many excerpts of the sources and meetings are read for search, and how many wait to be, as the core's health says. */
export type ReadingCounts = Pick<MethodResult<"health">["notes"], "read" | "waiting">

/** How far the reading for search has come: the excerpts read so far, and those left to read. */
export function readingInWords({ read, waiting }: ReadingCounts): string {
  return t("Excerpts read for search so far: {read}. Left to read: {waiting}.", { read: counted(read), waiting: counted(waiting) })
}

/** The lines Usage shows of the cap, from what the core answers. */
export function budgetWords(budget: MethodResult<"usage.budget">): BudgetWords {
  return {
    cap: t("Kuroko may spend {cap} in any 24 hours on work it does by itself. In the last 24 hours that work cost {spent}.", {
      cap: capInDollars(budget.capUsd),
      spent: costInWords(budget.unpromptedUsd)
    }),
    beside: t("Not counted toward that: answers and searches you asked for cost {asked}, and speech-to-text {speech}.", {
      asked: costInWords(budget.askedUsd),
      speech: costInWords(budget.speechUsd)
    }),
    unpriced:
      budget.unpricedCalls === 0
        ? null
        : t("Calls of that work whose cost Kuroko could not tell, and so could not count: {count}.", {
            count: counted(budget.unpricedCalls)
          }),
    paused: pausedInWords(budget)
  }
}
