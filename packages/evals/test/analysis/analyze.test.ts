import { describe, expect, test } from "vitest"
import { analyze, type AnalysisInput } from "../../src/analysis/analyze"
import { objectKeyOf } from "../../src/analysis/inputs"
import { parseComparison, type ComparisonSpec } from "../../src/analysis/scopes"
import { questionKeyOf, questionsByKey, type Answer, type Grade, type HandGrade, type Question } from "../../src/scoring/files"
import { scoreAnswers, type Scored } from "../../src/scoring/score"
import { answer, object, question } from "../scoring/support"

const GRADER = "made-up-grader"

/**
 * Two changed questions that are primary, a history question and an unanswerable one, each answered by the timeline and by plain
 * RAG. The timeline gives every gold answer and says that nothing is recorded where nothing is; RAG gives the replaced value of
 * the first, the gold of the second, another value for the history question, and makes up an answer to the last.
 */
const QUESTIONS: Question[] = [
  question("c1", {
    kind: "changed",
    group: "changed-conversation",
    answer: "Theo",
    previous: "Maya",
    evidence: [object("slack/m-old"), object("slack/m-new")],
    labels: { primary: true, lookAlike: "echo", changes: 2 }
  }),
  question("c2", {
    kind: "changed",
    group: "changed-conversation",
    answer: "20",
    previous: "10",
    labels: { primary: true, lookAlike: null, changes: 1 }
  }),
  question("h1", { kind: "history", group: "history", answer: "Maya", labels: { primary: false, lookAlike: null, changes: 10 } }),
  question("u1", { kind: "unanswerable", group: "unanswerable", answer: null, labels: { primary: false } })
]
const ANSWERS: Answer[] = [
  answer("timeline", "c1", { answer: "Theo owns it.", inputTokens: 3_000, outputTokens: 50 }),
  answer("timeline", "c2", { answer: "It is 20.", inputTokens: 1_000, outputTokens: 30 }),
  answer("timeline", "h1", { answer: "Maya had it.", inputTokens: 2_000, outputTokens: 40 }),
  answer("timeline", "u1", { notRecorded: true, inputTokens: 2_000, outputTokens: 0 }),
  answer("rag", "c1", { answer: "Maya owns it." }),
  answer("rag", "c2", { answer: "It is 20." }),
  answer("rag", "h1", { answer: "Lena had it." }),
  answer("rag", "u1", { answer: "It is 5,000 dollars." })
]
// The AI grader calls the timeline's history answer incorrect, where the rule calls it correct, and RAG's correct, where the rule
// calls it wrong.
const GRADED: Record<string, boolean> = {
  "timeline/c1": true,
  "timeline/c2": true,
  "timeline/h1": false,
  "timeline/u1": true,
  "rag/c1": false,
  "rag/c2": true,
  "rag/h1": true,
  "rag/u1": false
}

function scoredOf(questions: readonly Question[], answers: readonly Answer[]): Scored[] {
  return scoreAnswers(answers, questionsByKey(questions))
}

function gradesOf(verdicts: Record<string, boolean>, workspace = "w"): Grade[] {
  return Object.entries(verdicts).map(([key, correct]) => {
    const [version, questionId] = key.split("/")
    return { workspace, questionId, version, grader: GRADER, verdict: correct ? "correct" : "incorrect" } as Grade
  })
}

function handOf(verdicts: Record<string, boolean>): HandGrade[] {
  return gradesOf(verdicts).map(({ grader: _grader, ...grade }) => grade)
}

function comparisons(...names: string[]): ComparisonSpec[] {
  return names.map((name) => {
    const spec = parseComparison(name)
    if (spec === undefined) throw new Error(`${name} is no comparison`)
    return spec
  })
}

function inputOf(given: Partial<AnalysisInput> = {}): AnalysisInput {
  return {
    answersFile: "answers.jsonl",
    scored: scoredOf(QUESTIONS, ANSWERS),
    grades: gradesOf(GRADED),
    handGrades: [],
    shown: null,
    objectTimes: new Map(),
    comparisons: [],
    deciding: new Set(),
    drawSize: 200,
    ...given
  }
}

describe("the accuracy of each version", () => {
  test("is by the AI grader, which decides, and by the rule beside it, overall, by kind and on the primary questions", () => {
    const { analysis } = analyze(inputOf())
    const [timeline, rag] = [
      analysis.accuracy.find((row) => row.version === "timeline"),
      analysis.accuracy.find((row) => row.version === "rag")
    ]

    expect(analysis.versions).toEqual(["rag", "timeline"])
    expect([
      timeline?.grader.overall.correct,
      timeline?.rule.overall.correct,
      rag?.grader.overall.correct,
      rag?.rule.overall.correct
    ]).toEqual([3, 4, 2, 1])
    expect(timeline?.grader.kinds.history).toMatchObject({ n: 1, correct: 0, accuracy: 0 })
    expect(rag?.grader.primary).toMatchObject({ n: 2, correct: 1, accuracy: 0.5 })
    expect(rag?.grader.overall.interval?.low).toBeCloseTo(0.15, 2)
    expect(analysis.questions).toEqual({
      all: 4,
      kinds: { changed: 2, history: 1, unchanged: 0, unanswerable: 1 },
      primary: 2,
      primaryFrom: "labels"
    })
  })

  test("lists every answer the AI grader and the rule disagree on", () => {
    const { analysis, disagreements } = analyze(inputOf())

    expect(analysis.disagreements).toBe(2)
    expect(disagreements.map(({ version, questionId, grader, rule }) => [version, questionId, grader, rule])).toEqual([
      ["timeline", "h1", "incorrect", "correct"],
      ["rag", "h1", "correct", "wrong"]
    ])
  })

  test("cannot be told while an answer that did not fail has no grade of the AI grader", () => {
    const { "rag/u1": _left, ...fewer } = GRADED

    expect(() => analyze(inputOf({ grades: gradesOf(fewer) }))).toThrow(
      "1 answers of answers.jsonl that did not fail have no grade of the AI grader: run pnpm eval grade first"
    )
  })

  test("counts an answer that failed as incorrect, without a grade", () => {
    const failed = answer("timeline", "c1", { error: "provider_error" })
    const scored = scoredOf(QUESTIONS, [...ANSWERS.filter((one) => one !== ANSWERS[0]), failed])
    const { "timeline/c1": _failed, ...rest } = GRADED

    const { analysis } = analyze(inputOf({ scored, grades: gradesOf(rest) }))

    expect(analysis.accuracy.find((row) => row.version === "timeline")?.grader.overall.correct).toBe(2)
    expect(analysis.outcomes.find((row) => row.version === "timeline")?.counts.failed).toBe(1)
  })
})

describe("the outcomes of each version", () => {
  test("are correct by the AI grader, and otherwise the rule's kind of error, or wrong where the rule found none", () => {
    const { analysis } = analyze(inputOf())
    const counts = (version: string): Record<string, number> | undefined => analysis.outcomes.find((row) => row.version === version)?.counts

    expect(counts("timeline")).toEqual({ correct: 3, outdated: 0, wrong: 1, not_recorded: 0, made_up: 0, failed: 0 })
    expect(counts("rag")).toEqual({ correct: 2, outdated: 1, wrong: 0, not_recorded: 0, made_up: 1, failed: 0 })
  })

  test("give the outdated share among all answers and among those to changed questions", () => {
    const { analysis } = analyze(inputOf())

    expect(analysis.outcomes.find((row) => row.version === "rag")?.outdated).toEqual({
      all: { count: 1, n: 4, share: 0.25 },
      changed: { count: 1, n: 2, share: 0.5 }
    })
  })
})

describe("the slices", () => {
  test("are every label by each of its values, numbers by size and a missing value last, then whether the newest statement was shown", () => {
    const { analysis } = analyze(inputOf())
    const values = analysis.slices.map(({ key, values: of }) => [key, of.map(({ value, questions }) => `${value}:${questions}`)])

    expect(values).toEqual([
      ["changes", ["1:1", "2:1", "10:1", "none:1"]],
      ["lookAlike", ["echo:1", "none:3"]],
      ["primary", ["false:2", "true:2"]],
      ["newestShown", ["none:4"]]
    ])
  })

  // With the echo, c1: RAG gave the replaced value. Without, c2, h1 and u1: RAG right on the first two by the grader, the timeline
  // on the first and the last.
  test("give each version's accuracy by the AI grader within a value", () => {
    const { analysis } = analyze(inputOf())
    const lookAlike = analysis.slices.find(({ key }) => key === "lookAlike")?.values

    expect(
      lookAlike?.map(({ value, versions }) => [value, versions.map(({ version, n, correct }) => `${version} ${correct}/${n}`)])
    ).toEqual([
      ["echo", ["rag 0/1", "timeline 1/1"]],
      ["none", ["rag 2/3", "timeline 2/3"]]
    ])
  })

  test("of questions without labels are only whether the newest statement was shown, every question being primary", () => {
    const plain = QUESTIONS.map((one) => ({ ...one, labels: {} }))

    const { analysis } = analyze(inputOf({ scored: scoredOf(plain, ANSWERS) }))

    expect(analysis.slices.map(({ key }) => key)).toEqual(["newestShown"])
    expect(analysis.questions).toMatchObject({ primary: 4, primaryFrom: "all" })
    expect(analysis.chart.questions).toBe("all")
  })

  test("tell whether the newest statement of the gold answer was among the excerpts shown", () => {
    const objectTimes = new Map([
      [objectKeyOf("w", object("slack/m-old")), 1],
      [objectKeyOf("w", object("slack/m-new")), 2]
    ])
    const shown = new Map([[questionKeyOf("w", "c1"), [object("slack/m-old")]]])

    const { analysis } = analyze(inputOf({ shown, objectTimes }))

    const slice = analysis.slices.find(({ key }) => key === "newestShown")
    expect(slice?.values.map(({ value, questions }) => [value, questions])).toEqual([
      ["no", 1],
      ["none", 3]
    ])
  })
})

describe("the comparisons", () => {
  /** In `w1` four questions the timeline gets right and RAG wrong, and in `w2` two both get right; each primary in turn. */
  function twoWorkspaces(): Pick<AnalysisInput, "scored" | "grades"> {
    const asked = [1, 2, 3, 4, 5, 6].map((index) =>
      question(`q${index}`, { workspace: index <= 4 ? "w1" : "w2", answer: "gold", labels: { primary: index % 2 === 0 } })
    )
    const answers = asked.flatMap(({ id, workspace }) => [answer("timeline", id, { workspace }), answer("rag", id, { workspace })])
    const grades = asked.flatMap(({ id, workspace }) => [
      ...gradesOf({ [`timeline/${id}`]: true }, workspace),
      ...gradesOf({ [`rag/${id}`]: workspace === "w2" }, workspace)
    ])
    return { scored: scoredOf(asked, answers), grades }
  }

  // Over all six, 4 against 0: p = 2 × 0.5⁴ = 0.125. On the primary three, 2 against 0: p = 2 × 0.5² = 0.5.
  test("give the discordant counts and the exact McNemar p by the AI grader, and Holm's correction across the deciding ones", () => {
    const specs = comparisons("timeline,rag", "timeline,rag@primary", "rag,timeline@primary=false")

    const { analysis } = analyze(
      inputOf({ ...twoWorkspaces(), comparisons: specs, deciding: new Set(["timeline,rag", "timeline,rag@primary"]) })
    )

    expect(
      analysis.comparisons.map(({ name, n, firstOnly, secondOnly, pValue, holmP, deciding }) => [
        name,
        n,
        firstOnly,
        secondOnly,
        pValue,
        holmP,
        deciding
      ])
    ).toEqual([
      ["timeline,rag", 6, 4, 0, 0.125, 0.25, true],
      ["timeline,rag@primary", 3, 2, 0, 0.5, 0.5, true],
      ["rag,timeline@primary=false", 3, 0, 2, 0.5, null, false]
    ])
    expect(analysis.comparisons[0]?.difference).toBeCloseTo(4 / 6, 12)
  })

  // Drawn whole, the two workspaces differ by 1 (w1 twice), 4 / 6 (one of each) or 0 (w2 twice), each extreme a quarter of the
  // time; drawn by question, a difference of 0 would take six of six questions from w2.
  test("give a bootstrap interval that draws whole workspaces again", () => {
    const { analysis } = analyze(inputOf({ ...twoWorkspaces(), comparisons: comparisons("timeline,rag") }))

    expect(analysis.comparisons[0]?.interval).toEqual({ low: 0, high: 1 })
    expect(analysis.bootstrap).toEqual({ resamples: 10_000, seed: 20_261_207, resampled: "workspaces" })
  })

  test("cannot be made of a version the answers file holds no answer of", () => {
    expect(() => analyze(inputOf({ comparisons: comparisons("timeline,rag-history") }))).toThrow(
      "the comparison timeline,rag-history names rag-history, which has no answer in answers.jsonl"
    )
  })
})

describe("the agreement of the AI grader with the grades by hand", () => {
  // The strata: incorrect holds timeline/h1, rag/c1 and rag/u1; disputed timeline/c1, timeline/u1 and rag/h1, each to a
  // question another version got wrong or right; settled timeline/c2 and rag/c2. Graded by hand: two of the incorrect, one of
  // each other, so they weigh 3 / 2, 3 and 2.
  const HAND = { "timeline/h1": true, "rag/c1": false, "timeline/c1": true, "timeline/c2": true }

  test("is counted as it is, and post-stratified: each grade stands for its stratum's answers over its grades", () => {
    const { analysis } = analyze(
      inputOf({ handGrades: [...handOf(HAND), { workspace: "elsewhere", questionId: "x", version: "rag", verdict: "correct" }] })
    )
    const { overall, strata } = analysis.agreement

    expect([analysis.agreement.handGrades, analysis.agreement.matched]).toEqual([5, 4])
    expect(strata.map(({ stratum, answers, graded, weight }) => [stratum, answers, graded, weight])).toEqual([
      ["incorrect", 3, 2, 1.5],
      ["disputed", 3, 1, 3],
      ["settled", 2, 1, 2]
    ])
    // Counted: they agree on 3 of 4; the grader calls 2 correct and the hand 3, so chance gives 0.5 and kappa is 0.5.
    expect(overall.raw).toMatchObject({
      n: 4,
      agree: 0.75,
      kappa: 0.5,
      cells: { bothCorrect: 2, firstOnly: 0, secondOnly: 1, bothIncorrect: 1 }
    })
    // Weighted: 3 + 2 both correct, 1.5 by hand alone and 1.5 both incorrect, of 8; chance gives 0.625 × 0.8125 + 0.375 × 0.1875.
    expect(overall.weighted.cells).toEqual({ bothCorrect: 5, firstOnly: 0, secondOnly: 1.5, bothIncorrect: 1.5 })
    expect(overall.weighted.agree).toBeCloseTo(0.8125, 12)
    expect(overall.weighted.kappa).toBeCloseTo(5 / 9, 12)
    expect(analysis.agreement.uncovered).toBe(0)
  })

  test("is given for each version with the same weights", () => {
    const { analysis } = analyze(inputOf({ handGrades: handOf(HAND) }))
    const timeline = analysis.agreement.versions.find(({ version }) => version === "timeline")

    expect(timeline?.raw).toMatchObject({ n: 3, cells: { bothCorrect: 2, firstOnly: 0, secondOnly: 1, bothIncorrect: 0 } })
    expect(timeline?.weighted.cells).toEqual({ bothCorrect: 5, firstOnly: 0, secondOnly: 1.5, bothIncorrect: 0 })
  })

  test("says how many answers lie in strata no grade by hand fell in", () => {
    const { analysis } = analyze(inputOf({ handGrades: handOf({ "rag/c1": false }) }))

    expect(analysis.agreement.uncovered).toBe(5)
    expect(analysis.agreement.overall.weighted.cells.bothIncorrect).toBe(3)
  })
})

describe("the draw for grading by hand", () => {
  // Of 4 from strata of 3, 3 and 2: 1.6, 1.2 and 1.2 round down to 1 each, and the one left goes to the incorrect.
  test("takes each stratum by its share, and names each drawn answer with its stratum and without its grade", () => {
    const { analysis, drawn } = analyze(inputOf({ drawSize: 4 }))

    expect(analysis.draw.strata.map(({ stratum, answers, drawn: taken }) => [stratum, answers, taken])).toEqual([
      ["incorrect", 3, 2],
      ["disputed", 3, 1],
      ["settled", 2, 1]
    ])
    expect(drawn).toHaveLength(4)
    expect(Object.keys(drawn[0] ?? {}).sort()).toEqual(["questionId", "stratum", "version", "workspace"])
  })

  test("leaves out an answer that failed", () => {
    const scored = scoredOf(QUESTIONS, [...ANSWERS, answer("timeline-small", "c1", { error: "bad_reply" })])

    const { drawn } = analyze(inputOf({ scored }))

    expect(drawn).toHaveLength(8)
    expect(drawn.some(({ version }) => version === "timeline-small")).toBe(false)
  })
})

describe("the time, cost, chart and citations of each version", () => {
  test("give the tokens' means, and the chart's point at the median time and the accuracy on the primary questions", () => {
    const { analysis } = analyze(inputOf())

    expect(analysis.timeAndCost.find(({ version }) => version === "timeline")).toMatchObject({
      meanInputTokens: 2_000,
      meanOutputTokens: 30
    })
    expect(analysis.chart.questions).toBe("primary")
    expect(analysis.chart.points.map(({ version, accuracy, n }) => [version, accuracy, n])).toEqual([
      ["rag", 0.5, 2],
      ["timeline", 1, 2]
    ])
  })

  test("give the citations as the scorer counts them", () => {
    const cited = ANSWERS.map((one) =>
      one.version === "rag" && one.questionId === "c1" ? { ...one, citations: [object("slack/m-old")] } : one
    )
    const withOld = QUESTIONS.map((one) =>
      one.id === "c1" ? { ...one, evidence: [object("slack/m-new")], previousEvidence: [object("slack/m-old")] } : one
    )

    const { analysis } = analyze(inputOf({ scored: scoredOf(withOld, cited) }))

    expect(analysis.citations.find(({ version }) => version === "rag")).toMatchObject({
      precision: { mean: 0, n: 1 },
      citesOnlyOutdated: { count: 1, n: 2 }
    })
  })
})
