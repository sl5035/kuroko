import fs from "node:fs"
import path from "node:path"
import { parseArgs } from "node:util"
import type { ProviderAdapters } from "@kuroko/core/bench"
import type { Clock } from "@kuroko/core/clock"
import { z } from "zod"
import type { EvalHost } from "../cli"
import { RETRIEVAL_RESULT_DIR } from "../retrieval/command"
import {
  GROUPS,
  gradesFileOf,
  handFileOf,
  keyOf,
  questionsByKey,
  readAnswers,
  readDrawn,
  readGrades,
  readHandGrades,
  readQuestions,
  type Drawn,
  type Question
} from "./files"
import { DEFAULT_LIMIT_USD, gradeAnswers, MOST_FAILED_IN_A_ROW, MOST_TRIES, type Grader, type Grading } from "./grade"
import { openGrader } from "./grader"
import { DEFAULT_HAND_GRADES, gradeByHand, keysOf } from "./handGrade"
import { compare, scoreAnswers, verdictLines, type CompareResult, type Metrics, type Scored } from "./score"

/** What a test hands a scoring command in place of where its result is kept and of the grader on its provider. */
export interface ScoringSeams {
  /** The folder `score` writes into when no `--out` names one. */
  resultDir?: string
  /** The grader `grade` asks, in place of the one it opens on the provider. */
  grader?: Grader
  /** What `grade` builds its grader's client with in place of the adapters that reach the providers. */
  core?: { adapters?: ProviderAdapters }
}

/** The lines of the usage that tell of the scoring commands. */
export const SCORING_USAGE = `  score <answers file> --workspace <dir> [--workspace <dir> ...] [--out <dir>]
                     give each answer of an answers file its verdict by rule against the gold of its workspace, and write
                     the accuracy, the outdated answers, the citations, the times and the costs of each version, the versions
                     in pairs, and how the graders agree, to compare-<name>.json and compare-<name>.csv in <dir>,
                     packages/evals/results unless told otherwise, and each answer's verdict as a line to
                     compare-<name>.verdicts.jsonl there; no model is called
  grade <answers file> --workspace <dir> [--workspace <dir> ...] [--limit-usd <n>]
                     put each answer of an answers file that has no grade yet to an AI grader, Anthropic's model for the fast
                     answer with the key in ANTHROPIC_API_KEY, with the question and the gold answer and nothing of the version,
                     and append its verdicts to <answers file>.grades.jsonl; a failed call is tried again twice, and no call
                     is made once the calls have cost more than <n> dollars, 2 unless told otherwise
  hand-grade <answers file> --workspace <dir> [--workspace <dir> ...] [--n <count> | --drawn <file>]
                     show <count> answers of an answers file, 100 unless told otherwise, spread evenly over the versions and
                     the groups of questions, or the answers <file> lists in its order, such as the draw analyze writes,
                     one at a time with the question and the gold answer and nothing of the version, and append the grade
                     each key gives to <answers file>.hand.jsonl: y correct, n incorrect, s skip, q save and leave; what
                     the file holds already is not shown again`

const SCORE = "score"
const GRADE = "grade"
const HAND_GRADE = "hand-grade"
const NO_KEY = "no key to grade with: set ANTHROPIC_API_KEY"
const DOLLARS = /^\d{1,6}(\.\d{1,6})?$/
const NO_TERMINAL = "hand-grade reads its keys from the terminal it runs in, and this run has none"
const COUNT = /^[1-9]\d{0,8}$/
// What the options of a scoring command come to once read: the workspace folders, and a text for each other option that was given.
const ARGS_SCHEMA = z.object({ workspace: z.array(z.string()).min(1) }).catchall(z.string())
const EXIT_OK = 0
const EXIT_FAILED = 1
const CSV_HEADER = "version,n,accuracy,accuracy_low,accuracy_high,median_ms,p95_ms,mean_cost_usd"
const VERSION_WIDTH = 18
const CELL_GAP = 2

/**
 * Runs one of the scoring commands and resolves to its exit status, or to undefined when the arguments are not a scoring
 * command that can be understood.
 */
export async function runScoring(
  argv: readonly string[],
  host: EvalHost,
  clock: Clock,
  seams: ScoringSeams = {}
): Promise<number | undefined> {
  const [command, ...args] = argv
  if (command === SCORE) {
    const parsed = parseScoringArgs(args, ["out"])
    if (parsed === undefined) return undefined
    return runScore(host, { ...parsed, outDir: parsed.values.out ?? seams.resultDir ?? RETRIEVAL_RESULT_DIR })
  }
  if (command === GRADE) {
    const parsed = parseScoringArgs(args, ["limit-usd"])
    const limit = parsed?.values["limit-usd"]
    if (parsed === undefined || (limit !== undefined && !DOLLARS.test(limit))) return undefined
    return runGrade(host, { ...parsed, limitUsd: limit === undefined ? DEFAULT_LIMIT_USD : Number(limit) }, { ...seams, clock })
  }
  if (command === HAND_GRADE) {
    const parsed = parseScoringArgs(args, ["n", "drawn"])
    const n = parsed?.values.n === undefined ? DEFAULT_HAND_GRADES : countOf(parsed.values.n)
    const drawnFile = parsed?.values.drawn
    // A list names its answers itself, so a count beside it would say nothing.
    if (parsed === undefined || n === undefined || (drawnFile !== undefined && parsed.values.n !== undefined)) return undefined
    return runHandGrade(host, { ...parsed, n, drawnFile })
  }
  return undefined
}

/**
 * Scores an answers file against the workspaces its answers come from, writes the comparison as JSON, a CSV with a row for each
 * version and a line for each answer's verdict, and prints the accuracy of each version by group; resolves to the exit status, 0.
 */
export function runScore(
  host: EvalHost,
  { answersFile, workspaceDirs, outDir }: { answersFile: string; workspaceDirs: readonly string[]; outDir: string }
): number {
  const scored = scoreAnswers(readAnswers(answersFile), readWorkspaces(workspaceDirs))
  const grades = readGrades(gradesFileOf(answersFile))
  const handGrades = readHandGrades(handFileOf(answersFile))
  const result = compare(path.basename(answersFile), scored, grades, handGrades)
  const name = path.basename(answersFile, path.extname(answersFile))
  const jsonFile = path.join(outDir, `compare-${name}.json`)
  const csvFile = path.join(outDir, `compare-${name}.csv`)
  const verdictsFile = path.join(outDir, `compare-${name}.verdicts.jsonl`)
  fs.mkdirSync(outDir, { recursive: true })
  fs.writeFileSync(jsonFile, `${JSON.stringify(result, null, 2)}\n`)
  fs.writeFileSync(csvFile, csvOf(result))
  fs.writeFileSync(
    verdictsFile,
    verdictLines(scored)
      .map((line) => `${JSON.stringify(line)}\n`)
      .join("")
  )
  host.stdout.write(`${tableOf(result)}wrote ${jsonFile}\nwrote ${csvFile}\nwrote ${verdictsFile}\n`)
  return EXIT_OK
}

/**
 * Puts the answers of an answers file that have no grade yet to the AI grader, and keeps its verdicts in the grades file beside the
 * answers file; resolves to the exit status: 0, or 1 when there is no key to grade with or the grader kept giving no verdict.
 */
export async function runGrade(
  host: EvalHost,
  { answersFile, workspaceDirs, limitUsd }: { answersFile: string; workspaceDirs: readonly string[]; limitUsd: number },
  seams: Pick<ScoringSeams, "grader" | "core"> & { clock: Clock }
): Promise<number> {
  const scored = scoreAnswers(readAnswers(answersFile), readWorkspaces(workspaceDirs))
  const opened = seams.grader === undefined ? openGrader(host.env, { clock: seams.clock, adapters: seams.core?.adapters }) : undefined
  const grader = seams.grader ?? opened
  if (grader === undefined) {
    host.stderr.write(`${NO_KEY}\n`)
    return EXIT_FAILED
  }
  try {
    const gradesFile = gradesFileOf(answersFile)
    const grading = await gradeAnswers({ scored, gradesFile, limitUsd }, grader)
    host.stdout.write(gradingText(grading, { model: grader.model, limitUsd, gradesFile }))
    return grading.gaveUp ? EXIT_FAILED : EXIT_OK
  } finally {
    opened?.close()
  }
}

/**
 * Shows answers of an answers file in the terminal the command runs in, for the owner to grade, and keeps the grades in the hand
 * file beside the answers file; resolves to the exit status, 0, or 1 when there is no terminal to read keys from. The answers are
 * those a file lists where one is named, and otherwise a draw spread evenly over the versions and the groups.
 */
export async function runHandGrade(
  host: EvalHost,
  options: { answersFile: string; workspaceDirs: readonly string[]; n: number; drawnFile?: string }
): Promise<number> {
  const { answersFile, workspaceDirs, n, drawnFile } = options
  if (host.stdin === undefined) {
    host.stderr.write(`${NO_TERMINAL}\n`)
    return EXIT_FAILED
  }
  const scored = scoreAnswers(readAnswers(answersFile), readWorkspaces(workspaceDirs))
  const listed = drawnFile === undefined ? undefined : answersListed(scored, readDrawn(drawnFile))
  const terminal = { keys: keysOf(host.stdin), write: (text: string) => void host.stdout.write(text) }
  await gradeByHand({ scored, handFile: handFileOf(answersFile), n, listed }, terminal)
  return EXIT_OK
}

/** The answers a list names, in its order; throws for one the answers file does not hold. */
function answersListed(scored: readonly Scored[], listed: readonly Drawn[]): Scored[] {
  const byKey = new Map(scored.map((one) => [keyOf(one.answer), one]))
  return listed.map((drawn) => {
    const one = byKey.get(keyOf(drawn))
    if (one === undefined) {
      throw new Error(`the answers file holds no answer of ${drawn.version} to the question ${drawn.questionId} of ${drawn.workspace}`)
    }
    return one
  })
}

/** The questions of every workspace folder, by what names them. */
export function readWorkspaces(workspaceDirs: readonly string[]): Map<string, Question> {
  return questionsByKey(workspaceDirs.flatMap(readQuestions))
}

/**
 * Reads the arguments the scoring commands share, an answers file and one workspace folder or more, with the options one
 * command takes besides, each by its name; undefined when they cannot be understood.
 */
export function parseScoringArgs(
  args: readonly string[],
  others: readonly string[] = []
): { answersFile: string; workspaceDirs: string[]; values: Record<string, string> } | undefined {
  const options = Object.fromEntries(others.map((name) => [name, { type: "string" as const }]))
  try {
    const { values, positionals } = parseArgs({
      args: [...args],
      options: { ...options, workspace: { type: "string", multiple: true } },
      strict: true,
      allowPositionals: true
    })
    const named = ARGS_SCHEMA.safeParse(values)
    const [answersFile] = positionals
    if (answersFile === undefined || positionals.length !== 1 || !named.success) return undefined
    const { workspace, ...given } = named.data
    return { answersFile, workspaceDirs: workspace, values: given }
  } catch (err) {
    if (isParseFailure(err)) return undefined
    throw err
  }
}

/** The count an option names; undefined when it is no whole number above zero. */
export function countOf(given: string): number | undefined {
  return COUNT.test(given) ? Number(given) : undefined
}

/** Whether an error is the argument parser's own, about arguments it could not read: each of those carries one of its codes. */
export function isParseFailure(err: unknown): boolean {
  return err instanceof Error && "code" in err && typeof err.code === "string" && err.code.startsWith("ERR_PARSE_ARGS_")
}

/** What a run of the grader came to, as lines of text: the grades it gave, the answers it left, and what its calls cost. */
function gradingText(grading: Grading, { model, limitUsd, gradesFile }: { model: string; limitUsd: number; gradesFile: string }): string {
  const { graded, held, failed, left, spentUsd, unpriced, gaveUp } = grading
  const over =
    spentUsd > limitUsd ? `, which is past the limit of ${limitUsd}: run the command again with a higher --limit-usd to go on` : ""
  const uncounted = unpriced === 0 ? "" : `; ${unpriced} calls gave no count of what they used, and are not in it`
  return [
    `${model} graded ${graded.correct + graded.incorrect} answers: ${graded.correct} correct, ${graded.incorrect} incorrect`,
    `${held} answers had a grade already, ${failed} got no verdict in ${MOST_TRIES} tries, ${left} were not put to the grader`,
    `the calls cost ${spentUsd.toFixed(4)} dollars${over}${uncounted}`,
    ...(gaveUp
      ? [`the run gave up after ${MOST_FAILED_IN_A_ROW} answers in a row got no verdict: run the command again later to go on`]
      : []),
    `the grades are in ${gradesFile}`,
    ""
  ].join("\n")
}

/** The accuracy of each version as lines of text: the versions down, the groups across, each cell with its number of answers. */
function tableOf({ answersFile, answers, workspaces, versions }: CompareResult): string {
  const columns = ["overall", ...GROUPS]
  const width = (column: string): number => Math.max(column.length, "0.000 (0000)".length) + CELL_GAP
  const labelWidth = Math.max(VERSION_WIDTH, ...versions.map(({ version }) => version.length + CELL_GAP))
  const row = (label: string, cells: readonly string[]): string =>
    `  ${label.padEnd(labelWidth)}${cells.map((cell, index) => cell.padEnd(width(columns[index] ?? ""))).join("")}`.trimEnd()
  const cell = ({ accuracy, n }: Metrics): string => `${accuracy === null ? "-" : accuracy.toFixed(3)} (${n})`
  return [
    `${answersFile}: ${answers} answers from ${workspaces.length === 1 ? "1 workspace" : `${workspaces.length} workspaces`}`,
    "accuracy by the rule, with the number of answers",
    row("", columns),
    ...versions.map(({ version, overall, groups }) => row(version, [cell(overall), ...GROUPS.map((group) => cell(groups[group]))])),
    ""
  ].join("\n")
}

/** A row for each version, for a chart: its accuracy with the two ends of the interval, its times and its mean cost. */
function csvOf({ versions }: CompareResult): string {
  const rows = versions.map(({ version, overall }) => {
    const { n, accuracy, accuracyInterval, time, cost } = overall
    const numbers = [accuracy, accuracyInterval?.low, accuracyInterval?.high, time.medianMs, time.p95Ms, cost.meanUsd]
    return [version, n, ...numbers.map((number) => (number === null || number === undefined ? "" : rounded(number)))].join(",")
  })
  return `${[CSV_HEADER, ...rows].join("\n")}\n`
}

/** To six places, which keeps a cost of a hundredth of a cent and drops the noise of a division. */
function rounded(value: number): number {
  return Math.round(value * 1_000_000) / 1_000_000
}
