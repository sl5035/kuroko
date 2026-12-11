import type { DecisionVerdict, MethodResult } from "@kuroko/protocol"
import type { LabelledPair } from "./pairs"

/** What `dev.judgeDecisions` answered for one pair. */
export type VerdictOutcome = MethodResult<"dev.judgeDecisions">

/** The precision on the labelled pairs at or above which the verdict stays on its model; below it, the verdict moves to the deep one. */
export const VERDICT_PRECISION_FLOOR = 0.95

export interface VerdictScore {
  pairs: number
  /** The pairs the model judged. */
  judged: number
  /** The pairs code kept as `supersedes`. */
  supersedes: number
  /** Of the pairs kept as `supersedes`, those a careful reader says supersede. */
  correct: number
  /** The pairs a careful reader says supersede. */
  gold: number
  /** correct / supersedes; null when no pair was kept as superseding. */
  precision: number | null
  /** correct / gold; null when no gold pair supersedes. */
  recall: number | null
  /** For each gold verdict, how often each outcome was given. */
  confusion: Record<DecisionVerdict, Record<DecisionVerdict | "unanswered" | "skipped", number>>
}

/**
 * The score of verdicts on labelled pairs. A pair is correct when its outcome is judged with its gold verdict: one that went
 * unanswered or was skipped is counted in the confusion and never as correct.
 */
export function scoreVerdicts(judged: readonly { pair: LabelledPair; outcome: VerdictOutcome }[]): VerdictScore {
  const confusion = {
    same: noOutcomes(),
    compatible: noOutcomes(),
    scoped: noOutcomes(),
    supersedes: noOutcomes(),
    conflicts: noOutcomes()
  }
  for (const { pair, outcome } of judged) confusion[pair.gold][outcome.outcome === "judged" ? outcome.verdict : outcome.outcome] += 1
  const supersedes = judged.filter(({ outcome }) => outcome.outcome === "judged" && outcome.verdict === "supersedes")
  const correct = supersedes.filter(({ pair }) => pair.gold === "supersedes").length
  const gold = judged.filter(({ pair }) => pair.gold === "supersedes").length
  return {
    pairs: judged.length,
    judged: judged.filter(({ outcome }) => outcome.outcome === "judged").length,
    supersedes: supersedes.length,
    correct,
    gold,
    precision: supersedes.length === 0 ? null : correct / supersedes.length,
    recall: gold === 0 ? null : correct / gold,
    confusion
  }
}

/** Whether the verdict stays on the small model: precision at or above the floor. */
export function verdictStays(score: VerdictScore): boolean {
  return score.precision !== null && score.precision >= VERDICT_PRECISION_FLOOR
}

function noOutcomes(): Record<DecisionVerdict | "unanswered" | "skipped", number> {
  return { same: 0, compatible: 0, scoped: 0, supersedes: 0, conflicts: 0, unanswered: 0, skipped: 0 }
}
