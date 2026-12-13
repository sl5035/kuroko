import { seededRandom } from "@kuroko/core/bench"
import {
  keyOf,
  questionKeyOf,
  VERSIONS,
  type Grade,
  type HandGrade,
  type Question,
  type SourceObject,
  type Version
} from "../scoring/files"
import { BOOTSTRAP_SEED, metricsOf, type Mean, type Scored, type Share } from "../scoring/score"
import {
  agreementOf,
  bootstrapDifference,
  BOOTSTRAP_RESAMPLES,
  holm,
  mcnemarExact,
  mean,
  weightedAgreementOf,
  wilsonInterval,
  type Agreement,
  type Interval,
  type PairedUnit
} from "../scoring/stats"
import type { Verdict } from "../scoring/verdict"
import { drawStratified, DRAW_SEED, STRATA, type Stratum, type StratumDraw } from "./draw"
import { newestShown } from "./inputs"
import { describeConditions, meets, NEWEST_SHOWN, valueOf, type ComparisonSpec, type QuestionView } from "./scopes"

export const KINDS = ["changed", "history", "unchanged", "unanswerable"] as const
export type Kind = (typeof KINDS)[number]

/**
 * What came of an answer by the deciding grade: correct where the AI grader says so, and otherwise the kind of error the rule
 * finds, or wrong where the rule found none.
 */
export const OUTCOMES = ["correct", "outdated", "wrong", "not_recorded", "made_up", "failed"] as const
export type Outcome = (typeof OUTCOMES)[number]

/** What the analysis is given: the answers with the rule's verdicts, the grades, and what each question's versions were shown. */
export interface AnalysisInput {
  answersFile: string
  scored: readonly Scored[]
  grades: readonly Grade[]
  handGrades: readonly HandGrade[]
  /** The objects of the excerpts shown for each question, by what names the question; null where no evidence file was read. */
  shown: ReadonlyMap<string, readonly SourceObject[]> | null
  /** When each object of the workspaces last changed, by what names the object. */
  objectTimes: ReadonlyMap<string, number>
  comparisons: readonly ComparisonSpec[]
  /** The names of the comparisons that decide, which Holm's correction is applied across. */
  deciding: ReadonlySet<string>
  drawSize: number
}

/** A count of correct answers out of `n`, with the share and its Wilson 95% interval; both null when `n` is 0. */
export interface AccuracyCell {
  n: number
  correct: number
  accuracy: number | null
  interval: Interval | null
}

export interface AccuracyTable {
  overall: AccuracyCell
  kinds: Record<Kind, AccuracyCell>
  primary: AccuracyCell
}

export interface VersionAccuracy {
  version: Version
  /** By the AI grader, whose grade decides. */
  grader: AccuracyTable
  /** By the rule, beside it. */
  rule: AccuracyTable
}

/** An answer the AI grader and the rule disagree on. */
export interface Disagreement {
  workspace: string
  questionId: string
  version: Version
  kind: Kind
  grader: "correct" | "incorrect"
  rule: Verdict
  question: string
  gold: string | null
  answer: string
  notRecorded: boolean
}

export interface VersionOutcomes {
  version: Version
  n: number
  counts: Record<Outcome, number>
  /** The outdated answers among all of the version's answers, and among those to changed questions, where one can be outdated. */
  outdated: { all: Share; changed: Share }
}

export interface Slice {
  /** A label's name, or the slice of whether the newest statement was shown. */
  key: string
  values: { value: string; questions: number; versions: (AccuracyCell & { version: Version })[] }[]
}

export interface ComparisonResult {
  name: string
  first: Version
  second: Version
  scope: string
  deciding: boolean
  /** The questions both versions answered within the scope. */
  n: number
  firstCorrect: number
  secondCorrect: number
  firstOnly: number
  secondOnly: number
  /** The first version's accuracy less the second's; null over no questions. */
  difference: number | null
  /** The 95% interval of the difference by a paired bootstrap that draws whole workspaces again. */
  interval: Interval | null
  /** The exact two-sided McNemar p-value. */
  pValue: number
  /** Corrected by Holm's method across the deciding comparisons; null for an exploratory one. */
  holmP: number | null
}

export interface VersionTimeAndCost {
  version: Version
  answers: number
  /** The answers that did not fail, which the times are of: the search and the answer together. */
  timed: number
  medianMs: number | null
  p95Ms: number | null
  meanInputTokens: number | null
  meanOutputTokens: number | null
  /** The answers that have a cost, which the mean is of. */
  priced: number
  meanUsd: number | null
  totalUsd: number
}

export interface ChartPoint {
  version: Version
  medianMs: number | null
  accuracy: number | null
  low: number | null
  high: number | null
  n: number
}

export interface VersionCitations {
  version: Version
  precision: Mean
  recall: Mean
  /** Answers to changed questions that cite a source of a replaced value and none of the answer as it stands. */
  citesOnlyOutdated: Share
}

/** How the AI grader agrees with the grades by hand, as counted and as weighted to stand for every answer. */
export interface AgreementPair {
  raw: Agreement
  weighted: Agreement
}

export interface AgreementReport {
  /** How the grades by hand are weighted. */
  weighting: string
  /** The grades by hand that were read, and those of an answer the analysis has, that did not fail. */
  handGrades: number
  matched: number
  overall: AgreementPair
  versions: (AgreementPair & { version: Version })[]
  strata: { stratum: Stratum; answers: number; graded: number; weight: number | null; raw: Agreement }[]
  /** The answers of strata no grade by hand fell in, which the weighted figures cannot stand for. */
  uncovered: number
}

export interface Analysis {
  suite: "analysis"
  answersFile: string
  answers: number
  workspaces: string[]
  versions: Version[]
  /** The models whose grades decide. */
  graders: string[]
  questions: {
    all: number
    kinds: Record<Kind, number>
    primary: number
    /** `labels` where questions are labelled primary or not, and `all` where none says, so that every question counts as primary. */
    primaryFrom: "labels" | "all"
  }
  accuracy: VersionAccuracy[]
  disagreements: number
  outcomes: VersionOutcomes[]
  slices: Slice[]
  bootstrap: { resamples: number; seed: number; resampled: "workspaces" }
  comparisons: ComparisonResult[]
  timeAndCost: VersionTimeAndCost[]
  chart: { questions: "primary" | "all"; points: ChartPoint[] }
  citations: VersionCitations[]
  agreement: AgreementReport
  draw: { seed: number; size: number; strata: StratumDraw[] }
}

/** An answer drawn for grading by hand, as the list of the draw holds it. */
export interface DrawnLine {
  workspace: string
  questionId: string
  version: Version
  stratum: Stratum
}

/** An answer with everything the analysis makes of it. */
interface Judged extends Scored {
  graderCorrect: boolean
  ruleCorrect: boolean
  outcome: Outcome
  view: QuestionView
}

const WEIGHTING =
  "post-stratified: each grade by hand stands for the answers of its stratum over the grades by hand in that stratum, so that " +
  "the weighted figures estimate the agreement over every answer that did not fail; the raw figures count the grades as they are"
const PRIMARY_LABEL = "primary"

/**
 * Everything the analysis reports of one answers file, with the disagreements of the AI grader and the rule, and the draw for
 * grading by hand. Throws for an answer that did not fail and has no grade of the AI grader, and for a comparison of a version
 * the file holds no answer of.
 */
export function analyze(input: AnalysisInput): { analysis: Analysis; disagreements: Disagreement[]; drawn: DrawnLine[] } {
  const primaryLabelled = input.scored.some(({ question }) => Object.hasOwn(question.labels, PRIMARY_LABEL))
  const judged = judge(input, primaryLabelled)
  const versions = VERSIONS.filter((version) => judged.some(({ answer }) => answer.version === version))
  for (const { name, first, second } of input.comparisons) {
    const missing = [first, second].find((version) => !versions.includes(version))
    if (missing !== undefined) throw new Error(`the comparison ${name} names ${missing}, which has no answer in ${input.answersFile}`)
  }
  const views = uniqueViews(judged)
  const ofVersion = (version: Version): Judged[] => judged.filter(({ answer }) => answer.version === version)
  const strata = strataOf(judged)
  const { drawn, strata: drawStrata } = drawStratified(
    judged.flatMap((one) => {
      const stratum = strata.get(keyOf(one.answer))
      return stratum === undefined ? [] : [{ key: keyOf(one.answer), stratum, one }]
    }),
    input.drawSize
  )
  const analysis: Analysis = {
    suite: "analysis",
    answersFile: input.answersFile,
    answers: judged.length,
    workspaces: [...new Set(views.map(({ question }) => question.workspace))].sort(),
    versions,
    graders: [...new Set(input.grades.map(({ grader }) => grader))].sort(),
    questions: {
      all: views.length,
      kinds: byKind((kind) => views.filter(({ question }) => question.kind === kind).length),
      primary: views.filter(({ primary }) => primary).length,
      primaryFrom: primaryLabelled ? "labels" : "all"
    },
    accuracy: versions.map((version) => {
      const answers = ofVersion(version)
      return { version, grader: tableOf(answers, (one) => one.graderCorrect), rule: tableOf(answers, (one) => one.ruleCorrect) }
    }),
    disagreements: judged.filter((one) => one.graderCorrect !== one.ruleCorrect).length,
    outcomes: versions.map((version) => outcomesOf(version, ofVersion(version))),
    slices: slicesOf(views, versions, judged),
    bootstrap: { resamples: BOOTSTRAP_RESAMPLES, seed: BOOTSTRAP_SEED, resampled: "workspaces" },
    comparisons: comparisonsOf(input.comparisons, input.deciding, judged),
    timeAndCost: versions.map((version) => timeAndCostOf(version, ofVersion(version))),
    chart: {
      questions: primaryLabelled ? "primary" : "all",
      points: versions.map((version) => {
        const answers = ofVersion(version)
        const { n, accuracy, interval } = cellOf(
          answers.filter(({ view }) => view.primary),
          (one) => one.graderCorrect
        )
        const { medianMs } = metricsOf(answers).time
        return { version, medianMs, accuracy, low: interval?.low ?? null, high: interval?.high ?? null, n }
      })
    },
    citations: versions.map((version) => {
      const { citations, changed } = metricsOf(ofVersion(version))
      return { version, precision: citations.precision, recall: citations.recall, citesOnlyOutdated: changed.citesOutdated }
    }),
    agreement: agreementReportOf(judged, input.handGrades, strata, versions),
    draw: { seed: DRAW_SEED, size: input.drawSize, strata: drawStrata }
  }
  return {
    analysis,
    disagreements: judged.filter((one) => one.graderCorrect !== one.ruleCorrect).map(disagreementOf),
    drawn: drawn.map(({ one, stratum }) => ({ ...gradedKey(one), stratum }))
  }
}

/**
 * Each answer with its deciding grade, the rule's, its outcome and its question's view; the last grade of an answer counts. Every
 * question is primary where none is labelled primary or not.
 */
function judge(input: AnalysisInput, primaryLabelled: boolean): Judged[] {
  const grades = new Map(input.grades.map((grade) => [keyOf(grade), grade.verdict === "correct"]))
  const ungraded = input.scored.filter(({ answer }) => answer.error === null && !grades.has(keyOf(answer)))
  if (ungraded.length > 0) {
    throw new Error(
      `${ungraded.length} answers of ${input.answersFile} that did not fail have no grade of the AI grader: run pnpm eval grade first`
    )
  }
  return input.scored.map((one) => {
    const graderCorrect = one.answer.error === null && grades.get(keyOf(one.answer)) === true
    const ruleCorrect = one.verdict === "correct"
    const outcome: Outcome =
      one.answer.error !== null ? "failed" : graderCorrect ? "correct" : one.verdict === "correct" ? "wrong" : one.verdict
    const view: QuestionView = {
      question: one.question,
      primary: primaryLabelled ? one.question.labels[PRIMARY_LABEL] === true : true,
      newestShown: input.shown === null ? null : newestShown(one.question, input.shown, input.objectTimes)
    }
    return { ...one, graderCorrect, ruleCorrect, outcome, view }
  })
}

/** The questions the answers are to, each once, in the order they first come. */
function uniqueViews(judged: readonly Judged[]): QuestionView[] {
  const views = new Map<string, QuestionView>()
  for (const { view } of judged) {
    const key = questionKeyOf(view.question.workspace, view.question.id)
    if (!views.has(key)) views.set(key, view)
  }
  return [...views.values()]
}

function cellOf(answers: readonly Judged[], correct: (one: Judged) => boolean): AccuracyCell {
  const counted = answers.filter(correct).length
  return {
    n: answers.length,
    correct: counted,
    accuracy: answers.length === 0 ? null : counted / answers.length,
    interval: wilsonInterval(counted, answers.length)
  }
}

function tableOf(answers: readonly Judged[], correct: (one: Judged) => boolean): AccuracyTable {
  return {
    overall: cellOf(answers, correct),
    kinds: byKind((kind) =>
      cellOf(
        answers.filter(({ question }) => question.kind === kind),
        correct
      )
    ),
    primary: cellOf(
      answers.filter(({ view }) => view.primary),
      correct
    )
  }
}

function outcomesOf(version: Version, answers: readonly Judged[]): VersionOutcomes {
  const counts = Object.fromEntries(OUTCOMES.map((outcome) => [outcome, answers.filter((one) => one.outcome === outcome).length]))
  const changed = answers.filter(({ question }) => question.kind === "changed")
  const outdated = (of: readonly Judged[]): Share => shareOf(of.filter((one) => one.outcome === "outdated").length, of.length)
  return {
    version,
    n: answers.length,
    counts: counts as Record<Outcome, number>,
    outdated: { all: outdated(answers), changed: outdated(changed) }
  }
}

/**
 * The accuracy of each version by each value of every label the questions carry, and by whether the newest statement of the
 * gold answer was shown; a label a question lacks has the value `none` for it.
 */
function slicesOf(views: readonly QuestionView[], versions: readonly Version[], judged: readonly Judged[]): Slice[] {
  const keys = [...new Set(views.flatMap(({ question }) => Object.keys(question.labels)))].sort()
  return [...keys, NEWEST_SHOWN].map((key) => {
    const raw = (view: QuestionView): string | number | boolean | null =>
      key === NEWEST_SHOWN ? view.newestShown : (view.question.labels[key] ?? null)
    const values = [...new Map(views.map((view) => [valueOf(view, key), raw(view)])).entries()]
    return {
      key,
      values: values
        .sort(([, a], [, b]) => labelOrder(a, b))
        .map(([value]) => {
          const within = judged.filter(({ view }) => valueOf(view, key) === value)
          return {
            value,
            questions: views.filter((view) => valueOf(view, key) === value).length,
            versions: versions.map((version) => ({
              version,
              ...cellOf(
                within.filter(({ answer }) => answer.version === version),
                (one) => one.graderCorrect
              )
            }))
          }
        })
    }
  })
}

/** Numbers by their size, then other values by their text, and a missing value last. */
function labelOrder(a: string | number | boolean | null, b: string | number | boolean | null): number {
  if (a === null || b === null) return a === b ? 0 : a === null ? 1 : -1
  if (typeof a === "number" && typeof b === "number") return a - b
  if (typeof a === "number" || typeof b === "number") return typeof a === "number" ? -1 : 1
  const [first, second] = [String(a), String(b)]
  return first === second ? 0 : first < second ? -1 : 1
}

/** Each comparison over the questions in its scope by the deciding grade, the deciding ones corrected by Holm's method together. */
function comparisonsOf(specs: readonly ComparisonSpec[], deciding: ReadonlySet<string>, judged: readonly Judged[]): ComparisonResult[] {
  const results = specs.map((spec) => compareOn(spec, deciding.has(spec.name), judged))
  const decidingResults = results.filter((result) => result.deciding)
  const corrected = holm(decidingResults.map(({ pValue }) => pValue))
  return results.map((result) => {
    const index = decidingResults.indexOf(result)
    return { ...result, holmP: index < 0 ? null : (corrected[index] ?? null) }
  })
}

function compareOn(spec: ComparisonSpec, deciding: boolean, judged: readonly Judged[]): ComparisonResult {
  const inScope = judged.filter(({ view }) => meets(view, spec.conditions))
  const seconds = new Map(
    inScope
      .filter(({ answer }) => answer.version === spec.second)
      .map((one) => [questionKeyOf(one.answer.workspace, one.answer.questionId), one])
  )
  const pairs = inScope.flatMap((one) => {
    if (one.answer.version !== spec.first) return []
    const other = seconds.get(questionKeyOf(one.answer.workspace, one.answer.questionId))
    return other === undefined ? [] : [{ workspace: one.question.workspace, first: one.graderCorrect, second: other.graderCorrect }]
  })
  const units = new Map<string, PairedUnit>()
  for (const pair of pairs) {
    const unit = units.get(pair.workspace) ?? { first: 0, second: 0, n: 0 }
    units.set(pair.workspace, { first: unit.first + Number(pair.first), second: unit.second + Number(pair.second), n: unit.n + 1 })
  }
  const firstOnly = pairs.filter((pair) => pair.first && !pair.second).length
  const secondOnly = pairs.filter((pair) => pair.second && !pair.first).length
  return {
    name: spec.name,
    first: spec.first,
    second: spec.second,
    scope: describeConditions(spec.conditions),
    deciding,
    n: pairs.length,
    firstCorrect: pairs.filter((pair) => pair.first).length,
    secondCorrect: pairs.filter((pair) => pair.second).length,
    firstOnly,
    secondOnly,
    difference: pairs.length === 0 ? null : (firstOnly - secondOnly) / pairs.length,
    interval: bootstrapDifference([...units.values()], seededRandom(BOOTSTRAP_SEED)),
    pValue: mcnemarExact(firstOnly, secondOnly),
    holmP: null
  }
}

function timeAndCostOf(version: Version, answers: readonly Judged[]): VersionTimeAndCost {
  const { time, cost } = metricsOf(answers)
  return {
    version,
    answers: answers.length,
    timed: time.n,
    medianMs: time.medianMs,
    p95Ms: time.p95Ms,
    meanInputTokens: mean(answers.map(({ answer }) => answer.inputTokens)),
    meanOutputTokens: mean(answers.map(({ answer }) => answer.outputTokens)),
    priced: cost.n,
    meanUsd: cost.meanUsd,
    totalUsd: cost.totalUsd
  }
}

/**
 * The stratum of every answer that did not fail, by what names the answer: whether the AI grader called it incorrect, and
 * otherwise whether it called any version's answer to the same question incorrect, a failed answer among them.
 */
function strataOf(judged: readonly Judged[]): Map<string, Stratum> {
  const disputed = new Set<string>()
  const byQuestion = new Map<string, boolean[]>()
  for (const one of judged) {
    const key = questionKeyOf(one.answer.workspace, one.answer.questionId)
    byQuestion.set(key, [...(byQuestion.get(key) ?? []), one.graderCorrect])
  }
  for (const [key, verdicts] of byQuestion) if (verdicts.includes(true) && verdicts.includes(false)) disputed.add(key)
  return new Map(
    judged
      .filter(({ answer }) => answer.error === null)
      .map((one): [string, Stratum] => {
        const question = questionKeyOf(one.answer.workspace, one.answer.questionId)
        return [keyOf(one.answer), !one.graderCorrect ? "incorrect" : disputed.has(question) ? "disputed" : "settled"]
      })
  )
}

/**
 * The AI grader against the grades by hand, the last grade of an answer counting: counted as they are, and post-stratified, each
 * standing for the answers of its stratum over the grades in that stratum. A grade of an answer that failed is left out.
 */
function agreementReportOf(
  judged: readonly Judged[],
  handGrades: readonly HandGrade[],
  strata: ReadonlyMap<string, Stratum>,
  versions: readonly Version[]
): AgreementReport {
  const byHand = new Map(handGrades.map((grade) => [keyOf(grade), grade.verdict === "correct"]))
  const graded = judged.flatMap((one) => {
    const [hand, stratum] = [byHand.get(keyOf(one.answer)), strata.get(keyOf(one.answer))]
    return hand === undefined || stratum === undefined ? [] : [{ one, hand, stratum }]
  })
  const sizes = STRATA.map((stratum) => {
    const answers = [...strata.values()].filter((of) => of === stratum).length
    const gradedIn = graded.filter((grade) => grade.stratum === stratum).length
    return { stratum, answers, graded: gradedIn, weight: gradedIn === 0 ? null : answers / gradedIn }
  })
  const weightOf = (stratum: Stratum): number => sizes.find((size) => size.stratum === stratum)?.weight ?? 0
  const pair = (of: typeof graded): AgreementPair => ({
    raw: agreementOf(of.map(({ one, hand }) => [one.graderCorrect, hand])),
    weighted: weightedAgreementOf(
      of.map(({ one, hand, stratum }) => ({ first: one.graderCorrect, second: hand, weight: weightOf(stratum) }))
    )
  })
  return {
    weighting: WEIGHTING,
    handGrades: byHand.size,
    matched: graded.length,
    overall: pair(graded),
    versions: versions.map((version) => ({ version, ...pair(graded.filter(({ one }) => one.answer.version === version)) })),
    strata: sizes.map((size) => ({
      ...size,
      raw: agreementOf(graded.filter((grade) => grade.stratum === size.stratum).map(({ one, hand }) => [one.graderCorrect, hand]))
    })),
    uncovered: sizes.filter((size) => size.graded === 0).reduce((sum, size) => sum + size.answers, 0)
  }
}

function disagreementOf(one: Judged): Disagreement {
  const { answer, question } = one
  return {
    ...gradedKey(one),
    kind: question.kind,
    grader: one.graderCorrect ? "correct" : "incorrect",
    rule: one.verdict,
    question: question.question,
    gold: question.answer,
    answer: answer.answer,
    notRecorded: answer.notRecorded
  }
}

function gradedKey({ answer }: Scored): { workspace: string; questionId: string; version: Version } {
  return { workspace: answer.workspace, questionId: answer.questionId, version: answer.version }
}

function shareOf(count: number, n: number): Share {
  return { count, n, share: n === 0 ? null : count / n }
}

function byKind<T>(of: (kind: Question["kind"]) => T): Record<Kind, T> {
  return Object.fromEntries(KINDS.map((kind) => [kind, of(kind)])) as Record<Kind, T>
}
