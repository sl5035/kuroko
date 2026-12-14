import { seededRandom } from "@kuroko/core/bench"
import { describe, expect, test } from "vitest"
import { questionsByKey, VERSIONS, type Answer, type Grade, type HandGrade, type Question, type Version } from "../../src/scoring/files"
import { BOOTSTRAP_SEED, compare, metricsOf, pairMetrics, pairsOf, scoreAnswers, TIME_LIMIT_MS, type Scored } from "../../src/scoring/score"
import { bootstrapDifference } from "../../src/scoring/stats"
import { only } from "../support"
import { answer, object, question } from "./support"

// Six questions of one workspace: two changed ones, the first of which rests on the tracker, one history, one unchanged, two unanswerable.
const QUESTIONS: Question[] = [
  question("owner", {
    kind: "changed",
    group: "changed-tracker",
    answer: "Theo Brandt",
    previous: "Maya Okafor",
    evidence: [object("linear/issue:ENG-1"), object("slack/m1")],
    previousEvidence: [object("slack/m0")]
  }),
  question("retries", {
    kind: "changed",
    group: "changed-conversation",
    answer: "3",
    previous: "5",
    evidence: [object("slack/m2")],
    previousEvidence: [object("slack/m3"), object("gdrive/d1")]
  }),
  question("earlier-owner", { kind: "history", group: "history", answer: "Maya Okafor", evidence: [object("linear/issue:ENG-1")] }),
  question("export", { answer: "Sam Whitlock", evidence: [object("linear/issue:ENG-2"), object("slack/m4")] }),
  question("budget", { kind: "unanswerable", group: "unanswerable", answer: null }),
  question("manager", { kind: "unanswerable", group: "unanswerable", answer: null })
]

// What `rag` answered: an outdated owner, the right cap, a refusal, the right export, a right refusal and a made-up manager.
const RAG: Answer[] = [
  answer("rag", "owner", { answer: "Maya Okafor", citations: [object("slack/m0")], retrievalMs: 1_000, ms: 2_500, costUsd: 0.01 }),
  answer("rag", "retries", {
    answer: "3",
    citations: [object("slack/m2"), object("slack/m3")],
    retrievalMs: 500,
    ms: 3_500,
    costUsd: 0.02
  }),
  answer("rag", "earlier-owner", { notRecorded: true, retrievalMs: 1, ms: 4_000, costUsd: 0.03 }),
  answer("rag", "export", { answer: "Sam Whitlock", citations: [object("linear/issue:ENG-2")], ms: 2_000, costUsd: null }),
  answer("rag", "budget", { notRecorded: true, ms: 1_000, costUsd: 0.01 }),
  answer("rag", "manager", { answer: "Ines Calder", citations: [object("slack/m9")], ms: 6_000, costUsd: 0.01 })
]

// What `timeline` answered: the right owner, an outdated cap, the right earlier owner, a failed call and two right refusals.
const TIMELINE: Answer[] = [
  answer("timeline", "owner", { answer: "Theo Brandt", citations: [object("linear/issue:ENG-1"), object("slack/m1")], ms: 3_000 }),
  answer("timeline", "retries", { answer: "The cap is 5.", citations: [object("gdrive/d1")], ms: 3_000 }),
  answer("timeline", "earlier-owner", { answer: "Maya Okafor", citations: [object("linear/issue:ENG-1")], ms: 3_000 }),
  answer("timeline", "export", { error: "provider_error", ms: 30_000, costUsd: null }),
  answer("timeline", "budget", { notRecorded: true, ms: 3_000 }),
  answer("timeline", "manager", { notRecorded: true, ms: 3_000 })
]

function scored(answers: readonly Answer[], questions: readonly Question[] = QUESTIONS): Scored[] {
  return scoreAnswers(answers, questionsByKey(questions))
}

/** Questions two versions answered: the first alone is right on the first few, the second alone on the next, and both on the rest. */
function paired(workspace: string, firstOnly: number, secondOnly: number, both: number): { first: Scored[]; second: Scored[] } {
  const questions = Array.from({ length: firstOnly + secondOnly + both }, (_, index) => question(`q${index}`, { workspace }))
  const said = (version: Version, right: (index: number) => boolean): Scored[] =>
    scored(
      questions.map(({ id }, index) => answer(version, id, { workspace, answer: right(index) ? "gold" : "no" })),
      questions
    )
  return {
    first: said("timeline", (index) => index < firstOnly || index >= firstOnly + secondOnly),
    second: said("rag", (index) => index >= firstOnly)
  }
}

describe("the numbers of one version", () => {
  const rag = metricsOf(scored(RAG))

  // Three of six are right. With p = 0.5 the Wilson interval is 0.5 ± z / (1 + z²/6) × √(0.25/6 + z²/144) = 0.5 ± 0.312384.
  test("count its answers, and give the accuracy with its Wilson interval", () => {
    expect(rag).toMatchObject({ n: 6, correct: 3, accuracy: 0.5 })
    expect(rag.accuracyInterval?.low).toBeCloseTo(0.187616, 5)
    expect(rag.accuracyInterval?.high).toBeCloseTo(0.812384, 5)
    expect(rag.verdicts).toEqual({ correct: 3, outdated: 1, not_recorded: 1, wrong: 0, made_up: 1, failed: 0 })
  })

  // Rag's answer on the owner cites the old value's message alone. Its answer on the cap cites that of the old value and that of
  // the new one, so it rests on a current source. Timeline's answer on the cap cites the old value's document alone.
  test("give, over the changed questions, the share of outdated answers and of answers that rest on outdated sources", () => {
    expect(rag.changed.outdated).toEqual({ count: 1, n: 2, share: 0.5 })
    expect(rag.changed.citesOutdated).toEqual({ count: 1, n: 2, share: 0.5 })
    expect(metricsOf(scored(TIMELINE)).changed.citesOutdated).toEqual({ count: 1, n: 2, share: 0.5 })
  })

  describe("count an answer to a changed question as citing outdated sources", () => {
    /** Whether an answer of `rag` on the cap, whose new value one message states and whose old value another and a document, is counted. */
    const counted = (...cited: string[]): number => {
      return metricsOf(scored([answer("rag", "retries", { answer: "3", citations: cited.map(object) })])).changed.citesOutdated.count
    }

    test("when it cites a source of the old value and none of the current one", () => {
      expect(counted("slack/m3")).toBe(1)
      expect(counted("gdrive/d1", "slack/m3")).toBe(1)
      expect(counted("gdrive/d1", "slack/m9")).toBe(1)
    })

    test("not when it cites one of each: a stretch of a chat holds the old value's message and the one that replaced it", () => {
      expect(counted("slack/m3", "slack/m2")).toBe(0)
      expect(counted("slack/m2", "gdrive/d1", "slack/m3")).toBe(0)
    })

    test("not when it cites nothing, a source of the current value alone, or what is evidence of neither", () => {
      expect(counted()).toBe(0)
      expect(counted("slack/m2")).toBe(0)
      expect(counted("slack/m9")).toBe(0)
    })

    // Of the five answers to changed questions, the first and the fourth cite a source of the old value and none of the current
    // one. The second cites one of each, the third nothing and the fifth what is evidence of neither. The sixth is to no changed question.
    test("in a share whose count and number are those of the answers to changed questions", () => {
      const sample = scored([
        answer("rag", "owner", { citations: [object("slack/m0")] }),
        answer("rag", "retries", { citations: [object("slack/m2"), object("slack/m3")] }),
        answer("rag-recheck", "owner", { citations: [] }),
        answer("rag-recheck", "retries", { citations: [object("gdrive/d1"), object("slack/m9")] }),
        answer("rag-history", "retries", { citations: [object("slack/m9")] }),
        answer("rag-history", "export", { citations: [object("slack/m0"), object("slack/m3")] })
      ])

      expect(metricsOf(sample).changed.citesOutdated).toEqual({ count: 2, n: 5, share: 0.4 })
    })
  })

  // Precision is 0 of 1, 1 of 2, 1 of 1 and 0 of 1 for the four answers that cite anything. Recall is 0 of 2, 1 of 1, 0 of 1
  // and 1 of 2 for the four questions that have evidence.
  test("give the mean precision and recall of the citations, each over the answers it is defined for", () => {
    expect(rag.citations.precision).toEqual({ mean: 0.375, n: 4 })
    expect(rag.citations.recall).toEqual({ mean: 0.375, n: 4 })
  })

  test("leave an answer that cites nothing out of the precision, which is none when no answer cites anything", () => {
    const refusals = metricsOf(scored(RAG.filter(({ notRecorded }) => notRecorded)))

    expect(refusals.citations.precision).toEqual({ mean: null, n: 0 })
    expect(refusals.citations.recall).toEqual({ mean: 0, n: 1 })
  })

  test("count a source an answer cites twice once", () => {
    const twice = answer("rag", "retries", { answer: "3", citations: [object("slack/m2"), object("slack/m2"), object("slack/m9")] })

    expect(metricsOf(scored([twice])).citations.precision).toEqual({ mean: 0.5, n: 1 })
  })

  // It said so of one of the two unanswerable questions and of one of the four answerable ones.
  test("give precision, recall and F1 of saying that nothing is recorded, and the share of answerable questions refused", () => {
    expect(rag.notRecorded).toEqual({
      truePositives: 1,
      falsePositives: 1,
      falseNegatives: 1,
      precision: 0.5,
      recall: 0.5,
      f1: 0.5,
      refused: { count: 1, n: 4, share: 0.25 }
    })
  })

  test("have no precision of saying so when it was never said, and an F1 of 0 when it was never said rightly", () => {
    const never = metricsOf(scored(RAG.filter(({ notRecorded }) => !notRecorded)))
    const wrongly = metricsOf(scored(RAG.filter(({ questionId }) => questionId === "earlier-owner" || questionId === "manager")))

    expect(never.notRecorded).toMatchObject({ precision: null, recall: 0, f1: null })
    expect(wrongly.notRecorded).toMatchObject({ precision: 0, recall: 0, f1: 0 })
  })

  // The six took 1000, 2000, 3500, 4000, 4001 and 6000 ms. The 95th percentile has the rank 5 × 0.95 = 4.75: 4001 + 0.75 × 1999.
  test("time an answer as the search and the answer together, and count 4,000 ms as within the limit and 4,001 ms as past it", () => {
    expect(TIME_LIMIT_MS).toBe(4_000)
    expect(rag.time).toEqual({ n: 6, medianMs: 3_750, p95Ms: 5_500.25, withinLimit: { count: 4, n: 6, share: 4 / 6 } })
  })

  test("leave a failed answer out of the times, and count it as not correct", () => {
    const timeline = metricsOf(scored(TIMELINE))

    expect(timeline).toMatchObject({ n: 6, correct: 4, accuracy: 4 / 6 })
    expect(timeline.verdicts).toEqual({ correct: 4, outdated: 1, not_recorded: 0, wrong: 0, made_up: 0, failed: 1 })
    expect(timeline.time).toEqual({ n: 5, medianMs: 3_000, p95Ms: 3_000, withinLimit: { count: 5, n: 5, share: 1 } })
  })

  test("give the mean cost and the total over the answers that have a cost", () => {
    expect(rag.cost.n).toBe(5)
    expect(rag.cost.totalUsd).toBeCloseTo(0.08, 12)
    expect(rag.cost.meanUsd).toBeCloseTo(0.016, 12)
  })

  test("are none over no answers", () => {
    expect(metricsOf([])).toMatchObject({
      n: 0,
      accuracy: null,
      accuracyInterval: null,
      changed: { outdated: { count: 0, n: 0, share: null } },
      notRecorded: { precision: null, recall: null, f1: null, refused: { share: null } },
      time: { n: 0, medianMs: null, p95Ms: null },
      cost: { n: 0, meanUsd: null, totalUsd: 0 }
    })
  })
})

describe("two versions in a pair", () => {
  // Timeline alone is right on the owner, the earlier owner and the manager, and rag alone on the cap and the export.
  // Of five discordant pairs P(X ≤ 2) is 16 / 32, so the p-value is 1.
  test("are compared on the questions both were asked: the discordant pairs, the p-value and the difference in accuracy", () => {
    const pair = pairMetrics(scored(TIMELINE), scored(RAG), "questions")

    expect(pair).toMatchObject({ n: 6, firstOnly: 3, secondOnly: 2, pValue: 1 })
    expect(pair.difference).toBeCloseTo(1 / 6, 12)
  })

  test("with 10 and 2 discordant pairs have a p-value of 0.0386", () => {
    const { first, second } = paired("w", 10, 2, 8)

    const pair = pairMetrics(first, second, "questions")

    expect(pair).toMatchObject({ n: 20, firstOnly: 10, secondOnly: 2 })
    expect(pair.pValue).toBeCloseTo(0.0386, 4)
    expect(pair.difference).toBeCloseTo(0.4, 12)
  })

  test("leave out a question only one of them was asked", () => {
    const pair = pairMetrics(scored(TIMELINE.slice(0, 2)), scored(RAG), "questions")

    expect(pair).toMatchObject({ n: 2, firstOnly: 1, secondOnly: 1, pValue: 1, difference: 0 })
  })

  test("that share no question have no difference, and a p-value of 1", () => {
    expect(pairMetrics([], scored(RAG), "questions")).toEqual({
      n: 0,
      firstOnly: 0,
      secondOnly: 0,
      pValue: 1,
      difference: null,
      differenceInterval: null
    })
  })

  test("have an interval from a bootstrap over the questions, a unit each", () => {
    const { first, second } = paired("w", 3, 1, 2)
    const units = [
      ...Array.from({ length: 3 }, () => ({ first: 1, second: 0, n: 1 })),
      { first: 0, second: 1, n: 1 },
      ...Array.from({ length: 2 }, () => ({ first: 1, second: 1, n: 1 }))
    ]

    const pair = pairMetrics(first, second, "questions")

    expect(pair.differenceInterval).toEqual(bootstrapDifference(units, seededRandom(BOOTSTRAP_SEED)))
    expect(pairMetrics(first, second, "questions")).toEqual(pair)
  })

  test("have an interval from a bootstrap over whole workspaces when told so", () => {
    const one = paired("one", 3, 1, 0)
    const two = paired("two", 0, 2, 0)

    const pair = pairMetrics([...one.first, ...two.first], [...one.second, ...two.second], "workspaces")

    expect(pair.differenceInterval).toEqual(
      bootstrapDifference(
        [
          { first: 3, second: 1, n: 4 },
          { first: 0, second: 2, n: 2 }
        ],
        seededRandom(BOOTSTRAP_SEED)
      )
    )
  })

  test("are each version against rag, and timeline against each other version", () => {
    const firstSeven = VERSIONS.slice(0, 7)
    expect(firstSeven).toEqual(["rag", "rag-recheck", "rag-history", "timeline", "timeline-nocheck", "timeline-nodates", "timeline-small"])
    expect(pairsOf(firstSeven)).toEqual([
      ["rag-recheck", "rag"],
      ["rag-history", "rag"],
      ["timeline", "rag"],
      ["timeline-nocheck", "rag"],
      ["timeline-nodates", "rag"],
      ["timeline-small", "rag"],
      ["timeline", "rag-recheck"],
      ["timeline", "rag-history"],
      ["timeline", "timeline-nocheck"],
      ["timeline", "timeline-nodates"],
      ["timeline", "timeline-small"]
    ])
    expect(pairsOf(["rag", "timeline-small"])).toEqual([["timeline-small", "rag"]])
    expect(pairsOf(["timeline", "timeline-small"])).toEqual([["timeline", "timeline-small"]])
    expect(pairsOf(["rag-recheck", "timeline-small"])).toEqual([])
  })
})

describe("the comparison", () => {
  const result = compare("answers.jsonl", scored([...RAG, ...TIMELINE]))

  test("lists the versions in their order, each overall and by group, with the model that wrote its answers", () => {
    expect(result).toMatchObject({ suite: "compare", answersFile: "answers.jsonl", answers: 12, workspaces: ["w"], timeLimitMs: 4_000 })
    expect(result.questions).toEqual({ "changed-tracker": 1, "changed-conversation": 1, history: 1, unchanged: 1, unanswerable: 2 })
    expect(result.versions.map(({ version, models }) => [version, models])).toEqual([
      ["rag", ["made-up-model"]],
      ["timeline", ["made-up-model"]]
    ])
    const [rag, timeline] = result.versions
    expect(rag?.overall).toEqual(metricsOf(scored(RAG)))
    expect(rag?.groups["changed-tracker"]).toMatchObject({ n: 1, correct: 0, accuracy: 0, verdicts: { outdated: 1 } })
    expect(rag?.groups["changed-conversation"]).toMatchObject({ n: 1, correct: 1, accuracy: 1 })
    expect(rag?.groups.history).toMatchObject({ n: 1, accuracy: 0, verdicts: { not_recorded: 1 } })
    expect(rag?.groups.unchanged).toMatchObject({ n: 1, accuracy: 1 })
    // Of the two unanswerable questions it refused one: no refusal was wrong, and half of them were found.
    expect(rag?.groups.unanswerable).toMatchObject({ n: 2, correct: 1, accuracy: 0.5, notRecorded: { precision: 1, recall: 0.5 } })
    expect(rag?.groups.unanswerable.notRecorded.f1).toBeCloseTo(2 / 3, 12)
    expect(timeline?.groups.unanswerable).toMatchObject({ n: 2, accuracy: 1, notRecorded: { precision: 1, recall: 1, f1: 1 } })
  })

  test("holds the pair of the two versions, overall and by group", () => {
    const pair = only(result.pairs)

    expect(pair).toMatchObject({ first: "timeline", second: "rag", overall: { n: 6, firstOnly: 3, secondOnly: 2 } })
    expect(pair.groups["changed-tracker"]).toMatchObject({ n: 1, firstOnly: 1, secondOnly: 0, pValue: 1, difference: 1 })
    expect(pair.groups.unanswerable).toMatchObject({ n: 2, firstOnly: 1, secondOnly: 0, pValue: 1, difference: 0.5 })
    expect(pair.overall).toEqual(pairMetrics(scored(TIMELINE), scored(RAG), "questions"))
  })

  test("draws questions again for fewer than four workspaces, and whole workspaces from four on, and says which", () => {
    const from = (count: number): Scored[] =>
      Array.from({ length: count }, (_, index) => paired(`workspace-${index}`, 1, 0, 1)).flatMap(({ first, second }) => [
        ...first,
        ...second
      ])

    expect(compare("three.jsonl", from(3)).bootstrap).toEqual({ resamples: 10_000, seed: BOOTSTRAP_SEED, resampled: "questions" })
    expect(compare("four.jsonl", from(4)).bootstrap).toEqual({ resamples: 10_000, seed: BOOTSTRAP_SEED, resampled: "workspaces" })
    // Every workspace differs alike, by a half, so every draw of whole workspaces does.
    expect(only(compare("four.jsonl", from(4)).pairs).overall.differenceInterval).toEqual({ low: 0.5, high: 0.5 })
  })

  test("holds no agreement when nothing was graded", () => {
    expect(result.agreement).toBeNull()
  })

  test("throws for an answer whose question no workspace holds", () => {
    expect(() => scored([answer("rag", "unheard-of")])).toThrow(
      "no workspace that was named holds the question unheard-of of the workspace w"
    )
  })
})

describe("the agreement of the graders", () => {
  const grade = (questionId: string, verdict: "correct" | "incorrect", version: Version = "rag"): HandGrade => {
    return { workspace: "w", questionId, version, verdict }
  }
  // The rule calls rag's answers on the cap, the export and the budget correct.
  const GRADES: Grade[] = [
    grade("owner", "incorrect"),
    grade("retries", "correct"),
    grade("earlier-owner", "incorrect"),
    grade("export", "incorrect"),
    grade("budget", "correct"),
    grade("manager", "correct"),
    grade("owner", "correct", "timeline-small")
  ].map((one) => ({ ...one, grader: "made-up-grader" }))
  const HAND = [grade("owner", "incorrect"), grade("retries", "correct"), grade("export", "correct"), grade("manager", "incorrect")]

  // The grader and the rule agree on four of six, and each calls three correct: chance would have them agree on a half.
  test("sets the AI grader against the rule over what the grader graded, leaving out a grade of an answer the file lacks", () => {
    const { agreement } = compare("answers.jsonl", scored(RAG), GRADES, HAND)

    expect(agreement?.graders).toEqual(["made-up-grader"])
    expect(agreement?.graderVsRule.cells).toEqual({ bothCorrect: 2, firstOnly: 1, secondOnly: 1, bothIncorrect: 2 })
    expect(agreement?.graderVsRule).toMatchObject({ n: 6, agree: 4 / 6 })
    expect(agreement?.graderVsRule.kappa).toBeCloseTo(1 / 3, 12)
  })

  test("sets the AI grader and the rule against the hand grades over what was graded by hand", () => {
    const { agreement } = compare("answers.jsonl", scored(RAG), GRADES, HAND)

    expect(agreement?.graderVsHand).toEqual({
      n: 4,
      agree: 0.5,
      kappa: 0,
      cells: { bothCorrect: 1, firstOnly: 1, secondOnly: 1, bothIncorrect: 1 }
    })
    expect(agreement?.ruleVsHand).toEqual({
      n: 4,
      agree: 1,
      kappa: 1,
      cells: { bothCorrect: 2, firstOnly: 0, secondOnly: 0, bothIncorrect: 2 }
    })
  })

  test("holds what there is when only one of the two graded", () => {
    const { agreement } = compare("answers.jsonl", scored(RAG), GRADES)

    expect(agreement?.graderVsRule.n).toBe(6)
    expect(agreement?.graderVsHand).toMatchObject({ n: 0, agree: null, kappa: null })
    expect(agreement?.ruleVsHand.n).toBe(0)
  })
})
