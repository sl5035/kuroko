import { seededRandom } from "@kuroko/core/bench"
import {
  GROUPS,
  keyOf,
  questionKeyOf,
  VERSIONS,
  type Answer,
  type Grade,
  type Group,
  type HandGrade,
  type Question,
  type SourceObject,
  type Version
} from "./files"
import {
  agreementOf,
  bootstrapDifference,
  BOOTSTRAP_RESAMPLES,
  mcnemarExact,
  mean,
  percentile,
  wilsonInterval,
  type Agreement,
  type Interval,
  type PairedUnit
} from "./stats"
import { verdictOf, VERDICTS, type Verdict } from "./verdict"

/** An answer with its question and what the rule makes of it. */
export interface Scored {
  answer: Answer
  question: Question
  verdict: Verdict
}

/** A count out of `n`, and the share it comes to; null when `n` is 0. */
export interface Share {
  count: number
  n: number
  share: number | null
}

/** A mean over the `n` answers it is defined for; null when there are none. */
export interface Mean {
  mean: number | null
  n: number
}

/** The numbers of one version over some of its answers: all of them, or those to the questions of one group. */
export interface Metrics {
  n: number
  correct: number
  accuracy: number | null
  /** The Wilson 95% interval of the accuracy. */
  accuracyInterval: Interval | null
  verdicts: Record<Verdict, number>
  /**
   * Over the answers to changed questions: those the rule calls outdated, and those that cite outdated sources, which is at least
   * one source of the replaced value and none of the answer as it stands.
   */
  changed: { outdated: Share; citesOutdated: Share }
  /** What an answer cites against its question's evidence; an answer that cites nothing has no precision, and is left out of that mean. */
  citations: { precision: Mean; recall: Mean }
  /** Saying that nothing is recorded, the unanswerable questions being the positives. */
  notRecorded: {
    truePositives: number
    falsePositives: number
    falseNegatives: number
    precision: number | null
    recall: number | null
    f1: number | null
    /** The answerable questions the version would not answer. */
    refused: Share
  }
  /** The search and the answer together, over the answers that did not fail; `withinLimit` counts those that took at most the limit. */
  time: { n: number; medianMs: number | null; p95Ms: number | null; withinLimit: Share }
  /** Over the answers that have a cost. */
  cost: { n: number; meanUsd: number | null; totalUsd: number }
}

export interface VersionScore {
  version: Version
  /** The models that wrote the version's answers: one, unless the file mixes runs. */
  models: string[]
  overall: Metrics
  groups: Record<Group, Metrics>
}

/** Two versions on the questions both were asked: `firstOnly` and `secondOnly` count the pairs only one of them got right. */
export interface PairMetrics {
  n: number
  firstOnly: number
  secondOnly: number
  /** The exact two-sided McNemar p-value of the two counts. */
  pValue: number
  /** The first version's accuracy less the second's; null when the two share no question. */
  difference: number | null
  /** The 95% interval of the difference, from the paired bootstrap. */
  differenceInterval: Interval | null
}

export interface PairScore {
  first: Version
  second: Version
  overall: PairMetrics
  groups: Record<Group, PairMetrics>
}

export interface AgreementScore {
  /** The models whose verdicts the grades file holds. */
  graders: string[]
  graderVsHand: Agreement
  graderVsRule: Agreement
  ruleVsHand: Agreement
}

export interface CompareResult {
  suite: "compare"
  answersFile: string
  answers: number
  workspaces: string[]
  /** The questions that got an answer from any version, by group. */
  questions: Record<Group, number>
  timeLimitMs: number
  bootstrap: { resamples: number; seed: number; resampled: "workspaces" | "questions" }
  versions: VersionScore[]
  pairs: PairScore[]
  /** Null when neither an AI grader's verdicts nor grades by hand were read. */
  agreement: AgreementScore | null
}

/** What the rule made of one answer, as a line of the verdicts file holds it. */
export interface VerdictLine {
  workspace: string
  questionId: string
  version: Version
  group: Group
  verdict: Verdict
  /** Whether the answer cites outdated sources; null for an answer to a question that is not a changed one. */
  citesOutdated: boolean | null
}

/** How long the search and the answer may take together for the answer to count as in time. */
export const TIME_LIMIT_MS = 4_000
/** The seed every paired bootstrap draws under, so that a result file says the same on every run. */
export const BOOTSTRAP_SEED = 20_261_207
/** From this many workspaces on, a bootstrap draws whole workspaces again, and below it questions. */
export const WORKSPACES_TO_RESAMPLE = 4

const P95 = 0.95
const MEDIAN = 0.5

/** Gives each answer its question and the rule's verdict; throws for an answer whose question none of the workspaces holds. */
export function scoreAnswers(answers: readonly Answer[], questions: ReadonlyMap<string, Question>): Scored[] {
  return answers.map((answer) => {
    const question = questions.get(questionKeyOf(answer.workspace, answer.questionId))
    if (question === undefined) {
      throw new Error(`no workspace that was named holds the question ${answer.questionId} of the workspace ${answer.workspace}`)
    }
    return { answer, question, verdict: verdictOf(question, answer) }
  })
}

/** Every number of the comparison, from the scored answers of one answers file and the grades that stand beside it. */
export function compare(
  answersFile: string,
  scored: readonly Scored[],
  grades: readonly Grade[] = [],
  handGrades: readonly HandGrade[] = []
): CompareResult {
  const workspaces = [...new Set(scored.map(({ question }) => question.workspace))].sort()
  const resampled = workspaces.length >= WORKSPACES_TO_RESAMPLE ? "workspaces" : "questions"
  const versions = VERSIONS.filter((version) => scored.some(({ answer }) => answer.version === version))
  return {
    suite: "compare",
    answersFile,
    answers: scored.length,
    workspaces,
    questions: byGroup(
      (group) => new Set(inGroup(scored, group).map(({ question }) => questionKeyOf(question.workspace, question.id))).size
    ),
    timeLimitMs: TIME_LIMIT_MS,
    bootstrap: { resamples: BOOTSTRAP_RESAMPLES, seed: BOOTSTRAP_SEED, resampled },
    versions: versions.map((version) => versionScore(version, ofVersion(scored, version))),
    pairs: pairsOf(versions).map(([first, second]) => pairScore(first, second, scored, resampled)),
    agreement: grades.length + handGrades.length === 0 ? null : agreementScore(scored, grades, handGrades)
  }
}

/** A line for each answer, in their order, with what the comparison counts of it: its verdict and whether it cites outdated sources. */
export function verdictLines(scored: readonly Scored[]): VerdictLine[] {
  return scored.map((one) => {
    const { workspace, questionId, version } = one.answer
    const { group, kind } = one.question
    return { workspace, questionId, version, group, verdict: one.verdict, citesOutdated: kind === "changed" ? citesOutdated(one) : null }
  })
}

/** The numbers of some answers of one version. */
export function metricsOf(scored: readonly Scored[]): Metrics {
  const correct = count(scored, ({ verdict }) => verdict === "correct")
  const changed = scored.filter(({ question }) => question.kind === "changed")
  const timed = scored.filter(({ answer }) => answer.error === null).map(({ answer }) => answer.retrievalMs + answer.ms)
  const costs = scored.flatMap(({ answer }) => (answer.costUsd === null ? [] : [answer.costUsd]))
  return {
    n: scored.length,
    correct,
    accuracy: scored.length === 0 ? null : correct / scored.length,
    accuracyInterval: wilsonInterval(correct, scored.length),
    verdicts: Object.fromEntries(VERDICTS.map((verdict) => [verdict, count(scored, (one) => one.verdict === verdict)])) as Record<
      Verdict,
      number
    >,
    changed: {
      outdated: shareOf(
        count(changed, ({ verdict }) => verdict === "outdated"),
        changed.length
      ),
      citesOutdated: shareOf(count(changed, citesOutdated), changed.length)
    },
    citations: {
      precision: meanOf(scored.map(citationPrecision)),
      recall: meanOf(scored.map(citationRecall))
    },
    notRecorded: notRecordedOf(scored),
    time: {
      n: timed.length,
      medianMs: percentile(timed, MEDIAN),
      p95Ms: percentile(timed, P95),
      withinLimit: shareOf(
        count(timed, (ms) => ms <= TIME_LIMIT_MS),
        timed.length
      )
    },
    cost: { n: costs.length, meanUsd: mean(costs), totalUsd: costs.reduce((sum, cost) => sum + cost, 0) }
  }
}

/** The pairs of versions that are compared: each version against `rag`, and `timeline` against each other version. */
export function pairsOf(versions: readonly Version[]): [first: Version, second: Version][] {
  const has = (version: Version): boolean => versions.includes(version)
  const againstRag = has("rag")
    ? versions.filter((version) => version !== "rag").map((version): [Version, Version] => [version, "rag"])
    : []
  const others = versions.filter((version) => version !== "timeline" && version !== "rag")
  return [...againstRag, ...(has("timeline") ? others.map((version): [Version, Version] => ["timeline", version]) : [])]
}

/** Two versions on the questions both were asked, the first's answers against the second's. */
export function pairMetrics(first: readonly Scored[], second: readonly Scored[], resampled: "workspaces" | "questions"): PairMetrics {
  const others = new Map(second.map((one) => [questionKeyOf(one.question.workspace, one.question.id), one]))
  const pairs = first.flatMap((one) => {
    const other = others.get(questionKeyOf(one.question.workspace, one.question.id))
    return other === undefined
      ? []
      : [{ workspace: one.question.workspace, first: one.verdict === "correct", second: other.verdict === "correct" }]
  })
  const firstOnly = count(pairs, (pair) => pair.first && !pair.second)
  const secondOnly = count(pairs, (pair) => pair.second && !pair.first)
  const units = new Map<string, PairedUnit>()
  for (const [index, pair] of pairs.entries()) {
    const key = resampled === "workspaces" ? pair.workspace : String(index)
    const unit = units.get(key) ?? { first: 0, second: 0, n: 0 }
    units.set(key, { first: unit.first + Number(pair.first), second: unit.second + Number(pair.second), n: unit.n + 1 })
  }
  return {
    n: pairs.length,
    firstOnly,
    secondOnly,
    pValue: mcnemarExact(firstOnly, secondOnly),
    difference: pairs.length === 0 ? null : (firstOnly - secondOnly) / pairs.length,
    differenceInterval: bootstrapDifference([...units.values()], seededRandom(BOOTSTRAP_SEED))
  }
}

function versionScore(version: Version, scored: readonly Scored[]): VersionScore {
  return {
    version,
    models: [...new Set(scored.map(({ answer }) => answer.model))].sort(),
    overall: metricsOf(scored),
    groups: byGroup((group) => metricsOf(inGroup(scored, group)))
  }
}

function pairScore(first: Version, second: Version, scored: readonly Scored[], resampled: "workspaces" | "questions"): PairScore {
  const [firsts, seconds] = [ofVersion(scored, first), ofVersion(scored, second)]
  return {
    first,
    second,
    overall: pairMetrics(firsts, seconds, resampled),
    groups: byGroup((group) => pairMetrics(inGroup(firsts, group), inGroup(seconds, group), resampled))
  }
}

/** How the AI grader, the rule and the grades by hand agree, each two over the answers both graded. */
function agreementScore(scored: readonly Scored[], grades: readonly Grade[], handGrades: readonly HandGrade[]): AgreementScore {
  const byRule = new Map(scored.map((one) => [keyOf(one.answer), one.verdict === "correct"]))
  const byGrader = new Map(grades.map((grade) => [keyOf(grade), grade.verdict === "correct"]))
  const byHand = new Map(handGrades.map((grade) => [keyOf(grade), grade.verdict === "correct"]))
  const both = (first: ReadonlyMap<string, boolean>, second: ReadonlyMap<string, boolean>): Agreement => {
    const pairs = [...byRule.keys()].flatMap((key): [boolean, boolean][] => {
      const [one, other] = [first.get(key), second.get(key)]
      return one === undefined || other === undefined ? [] : [[one, other]]
    })
    return agreementOf(pairs)
  }
  return {
    graders: [...new Set(grades.map(({ grader }) => grader))].sort(),
    graderVsHand: both(byGrader, byHand),
    graderVsRule: both(byGrader, byRule),
    ruleVsHand: both(byRule, byHand)
  }
}

function notRecordedOf(scored: readonly Scored[]): Metrics["notRecorded"] {
  const said = ({ answer }: Scored): boolean => answer.error === null && answer.notRecorded
  const unanswerable = scored.filter(({ question }) => question.kind === "unanswerable")
  const answerable = scored.filter(({ question }) => question.kind !== "unanswerable")
  const truePositives = count(unanswerable, said)
  const falsePositives = count(answerable, said)
  const falseNegatives = unanswerable.length - truePositives
  const precision = truePositives + falsePositives === 0 ? null : truePositives / (truePositives + falsePositives)
  const recall = unanswerable.length === 0 ? null : truePositives / unanswerable.length
  return {
    truePositives,
    falsePositives,
    falseNegatives,
    precision,
    recall,
    f1: f1Of(precision, recall),
    refused: shareOf(falsePositives, answerable.length)
  }
}

/** The harmonic mean of the two; null when either is undefined, and 0 when both are 0. */
function f1Of(precision: number | null, recall: number | null): number | null {
  if (precision === null || recall === null) return null
  return precision + recall === 0 ? 0 : (2 * precision * recall) / (precision + recall)
}

/**
 * Whether an answer rests on the old value's sources and on none of the current value's. One that cites both is not counted: a cited
 * stretch of a chat names the message with the old value and the one that replaced it alike.
 */
function citesOutdated({ answer, question }: Scored): boolean {
  const cites = (objects: readonly SourceObject[]): boolean => answer.citations.some((cited) => names(objects, cited))
  return cites(question.previousEvidence) && !cites(question.evidence)
}

/** The share of what an answer cites that is evidence of its question; null for an answer that cites nothing. */
function citationPrecision({ answer, question }: Scored): number | null {
  const cited = distinct(answer.citations)
  return cited.length === 0 ? null : count(cited, (one) => names(question.evidence, one)) / cited.length
}

/** The share of its question's evidence that an answer cites; null for a question that has none. */
function citationRecall({ answer, question }: Scored): number | null {
  const evidence = distinct(question.evidence)
  return evidence.length === 0 ? null : count(evidence, (one) => names(answer.citations, one)) / evidence.length
}

function names(objects: readonly SourceObject[], wanted: SourceObject): boolean {
  return objects.some((object) => object.source === wanted.source && object.objectId === wanted.objectId)
}

function distinct(objects: readonly SourceObject[]): SourceObject[] {
  return objects.filter((object, index) => objects.findIndex((other) => names([other], object)) === index)
}

function meanOf(values: readonly (number | null)[]): Mean {
  const defined = values.filter((value) => value !== null)
  return { mean: mean(defined), n: defined.length }
}

function shareOf(counted: number, n: number): Share {
  return { count: counted, n, share: n === 0 ? null : counted / n }
}

function count<T>(items: readonly T[], holds: (item: T) => boolean): number {
  return items.filter(holds).length
}

function ofVersion(scored: readonly Scored[], version: Version): Scored[] {
  return scored.filter(({ answer }) => answer.version === version)
}

function inGroup(scored: readonly Scored[], group: Group): Scored[] {
  return scored.filter(({ question }) => question.group === group)
}

function byGroup<T>(of: (group: Group) => T): Record<Group, T> {
  return Object.fromEntries(GROUPS.map((group) => [group, of(group)])) as Record<Group, T>
}
