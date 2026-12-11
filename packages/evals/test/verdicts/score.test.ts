import type { DecisionVerdict } from "@kuroko/protocol"
import { describe, expect, test } from "vitest"
import type { LabelledPair } from "../../src/verdicts/pairs"
import { scoreVerdicts, VERDICT_PRECISION_FLOOR, verdictStays, type VerdictOutcome, type VerdictScore } from "../../src/verdicts/score"

// What a core answers for a pair: each verdict code kept, the ways a model leaves a pair unanswered, and a pair never asked.
const SUPERSEDES: VerdictOutcome = { outcome: "judged", verdict: "supersedes", quotesFound: true }
const CONFLICTS: VerdictOutcome = { outcome: "judged", verdict: "conflicts", quotesFound: true }
const SAME: VerdictOutcome = { outcome: "judged", verdict: "same", quotesFound: true }
const COMPATIBLE: VerdictOutcome = { outcome: "judged", verdict: "compatible", quotesFound: true }
const SCOPED: VerdictOutcome = { outcome: "judged", verdict: "scoped", quotesFound: true }
const QUOTES_NOT_FOUND: VerdictOutcome = { outcome: "judged", verdict: "compatible", quotesFound: false }
const UNREADABLE: VerdictOutcome = { outcome: "unanswered", why: "unreadable" }
const REFUSED: VerdictOutcome = { outcome: "unanswered", why: "refused" }
const SKIPPED: VerdictOutcome = { outcome: "skipped", why: "no_model" }

const NO_OUTCOMES = { same: 0, compatible: 0, scoped: 0, supersedes: 0, conflicts: 0, unanswered: 0, skipped: 0 }
/** The score of no pairs. */
const NO_PAIRS: VerdictScore = {
  pairs: 0,
  judged: 0,
  supersedes: 0,
  correct: 0,
  gold: 0,
  precision: null,
  recall: null,
  confusion: { same: NO_OUTCOMES, compatible: NO_OUTCOMES, scoped: NO_OUTCOMES, supersedes: NO_OUTCOMES, conflicts: NO_OUTCOMES }
}

/** A pair written for the test under its gold verdict. A score reads a pair's gold and nothing else of it. */
function labelled(gold: DecisionVerdict): LabelledPair {
  return {
    id: `cap-${gold}`,
    params: {
      question: "What is the cap on parallel exports?",
      older: { line: "Exports are capped at 4 in parallel.", day: "2026-03-02" },
      newer: { line: "We're raising the export cap from 4 to 6 in parallel.", day: "2026-04-13" }
    },
    gold
  }
}

/** So many pairs of one gold verdict that came to the same outcome. */
function answered(times: number, gold: DecisionVerdict, outcome: VerdictOutcome): { pair: LabelledPair; outcome: VerdictOutcome }[] {
  return Array.from({ length: times }, () => ({ pair: labelled(gold), outcome }))
}

/** A score of so many pairs kept as superseding, so many of them correct, and the rest a careful reader calls conflicting. */
function kept(correct: number, of: number): VerdictScore {
  return scoreVerdicts([...answered(correct, "supersedes", SUPERSEDES), ...answered(of - correct, "conflicts", SUPERSEDES)])
}

describe("the score of verdicts on labelled pairs", () => {
  test("is each number as counted by hand, over pairs of each gold verdict and everything a core answers", () => {
    const score = scoreVerdicts([
      ...answered(6, "supersedes", SUPERSEDES),
      ...answered(2, "supersedes", CONFLICTS),
      ...answered(1, "supersedes", QUOTES_NOT_FOUND),
      ...answered(1, "supersedes", UNREADABLE),
      ...answered(1, "supersedes", SKIPPED),
      ...answered(2, "conflicts", SUPERSEDES),
      ...answered(3, "conflicts", CONFLICTS),
      ...answered(3, "same", SAME),
      ...answered(1, "same", SUPERSEDES),
      ...answered(4, "compatible", COMPATIBLE),
      ...answered(1, "compatible", REFUSED),
      ...answered(2, "scoped", SCOPED),
      ...answered(1, "scoped", COMPATIBLE)
    ])

    expect(score).toEqual<VerdictScore>({
      pairs: 28,
      judged: 25,
      supersedes: 9,
      correct: 6,
      gold: 11,
      precision: 6 / 9,
      recall: 6 / 11,
      confusion: {
        same: { ...NO_OUTCOMES, same: 3, supersedes: 1 },
        compatible: { ...NO_OUTCOMES, compatible: 4, unanswered: 1 },
        scoped: { ...NO_OUTCOMES, scoped: 2, compatible: 1 },
        supersedes: { ...NO_OUTCOMES, supersedes: 6, conflicts: 2, compatible: 1, unanswered: 1, skipped: 1 },
        conflicts: { ...NO_OUTCOMES, supersedes: 2, conflicts: 3 }
      }
    })
  })

  test("counts a pair unanswered or skipped in the confusion and among the gold, and never as judged or correct", () => {
    const score = scoreVerdicts([
      ...answered(1, "supersedes", UNREADABLE),
      ...answered(1, "supersedes", REFUSED),
      ...answered(1, "supersedes", SKIPPED)
    ])

    expect(score).toEqual<VerdictScore>({
      ...NO_PAIRS,
      pairs: 3,
      gold: 3,
      recall: 0,
      confusion: { ...NO_PAIRS.confusion, supersedes: { ...NO_OUTCOMES, unanswered: 2, skipped: 1 } }
    })
  })

  // Code files a pair whose quotes do not stand as compatible, so the score reads what code kept, never what the model said.
  test("counts a pair whose quotes were not found under the verdict code kept", () => {
    const score = scoreVerdicts(answered(1, "supersedes", QUOTES_NOT_FOUND))

    expect([score.judged, score.supersedes, score.correct]).toEqual([1, 0, 0])
    expect(score.confusion.supersedes).toEqual({ ...NO_OUTCOMES, compatible: 1 })
  })

  test("counts a pair kept as superseding as correct only where a careful reader says it supersedes", () => {
    const score = scoreVerdicts([
      ...answered(1, "same", SUPERSEDES),
      ...answered(1, "compatible", SUPERSEDES),
      ...answered(1, "scoped", SUPERSEDES),
      ...answered(1, "conflicts", SUPERSEDES)
    ])

    expect([score.supersedes, score.correct, score.gold, score.precision, score.recall]).toEqual([4, 0, 0, 0, null])
  })

  test("has a row for each gold verdict and a count for each outcome, also for those no pair has", () => {
    const { confusion } = scoreVerdicts(answered(1, "same", SAME))

    expect(Object.keys(confusion)).toEqual(["same", "compatible", "scoped", "supersedes", "conflicts"])
    for (const row of Object.values(confusion)) {
      expect(Object.keys(row)).toEqual(["same", "compatible", "scoped", "supersedes", "conflicts", "unanswered", "skipped"])
    }
    expect(confusion).toEqual({ ...NO_PAIRS.confusion, same: { ...NO_OUTCOMES, same: 1 } })
  })

  test("is nothing but zeros, and no precision or recall, for no pairs", () => {
    expect(scoreVerdicts([])).toEqual(NO_PAIRS)
  })
})

describe("whether the verdict stays on its model", () => {
  test("stays at 0.95 and moves below it, the floor as the number it is", () => {
    const nineteenOfTwenty = kept(19, 20)
    const eighteenOfNineteen = kept(18, 19)
    const twentyOfTwentyOne = kept(20, 21)

    expect(VERDICT_PRECISION_FLOOR).toBe(0.95)
    expect([nineteenOfTwenty.correct, nineteenOfTwenty.supersedes, nineteenOfTwenty.precision]).toEqual([19, 20, 0.95])
    expect(verdictStays(nineteenOfTwenty)).toBe(true)
    expect([eighteenOfNineteen.correct, eighteenOfNineteen.supersedes, eighteenOfNineteen.precision]).toEqual([18, 19, 18 / 19])
    expect(eighteenOfNineteen.precision).toBeLessThan(0.95)
    expect(verdictStays(eighteenOfNineteen)).toBe(false)
    expect([twentyOfTwentyOne.correct, twentyOfTwentyOne.supersedes, twentyOfTwentyOne.precision]).toEqual([20, 21, 20 / 21])
    expect(twentyOfTwentyOne.precision).toBeGreaterThan(0.95)
    expect(verdictStays(twentyOfTwentyOne)).toBe(true)
  })

  test("does not stay when no pair was kept as superseding, whose precision is none", () => {
    const score = scoreVerdicts([...answered(3, "supersedes", CONFLICTS), ...answered(2, "same", SAME)])

    expect(score.precision).toBeNull()
    expect(verdictStays(score)).toBe(false)
  })

  test("stays on every pair kept as superseding being correct, however many gold ones it missed", () => {
    const score = scoreVerdicts([...answered(1, "supersedes", SUPERSEDES), ...answered(9, "supersedes", COMPATIBLE)])

    expect([score.precision, score.recall]).toEqual([1, 0.1])
    expect(verdictStays(score)).toBe(true)
  })
})
