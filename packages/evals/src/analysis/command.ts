import fs from "node:fs"
import path from "node:path"
import { parseArgs } from "node:util"
import { z } from "zod"
import type { EvalHost } from "../cli"
import { countOf, isParseFailure, readWorkspaces } from "../scoring/command"
import { evidenceFileOf, gradesFileOf, handFileOf, readAnswers, readGrades, readHandGrades, VERSIONS, type Version } from "../scoring/files"
import { scoreAnswers } from "../scoring/score"
import { analyze, type Analysis } from "./analyze"
import { DEFAULT_DRAW } from "./draw"
import { readObjectTimes, readShown } from "./inputs"
import { accuracyCsvOf, chartCsvOf, chartTexOf, comparisonsCsvOf, markdownOf, slicesCsvOf, versionsCsvOf } from "./report"
import { parseComparison, type ComparisonSpec } from "./scopes"

/** The command's name. */
export const ANALYZE = "analyze"

/** The lines of the usage that tell of the analysis. */
export const ANALYSIS_USAGE = `  analyze <answers file> --workspace <dir> [--workspace <dir> ...] [--out <dir>] [--compare <comparison> ...]
          [--deciding <comparison> ...] [--primary-versus <version>] [--draw <count>]
                     read an answers file with the AI grader's verdicts, the grades by hand and the evidence beside it, and
                     write analysis-<name>.json, a summary in analysis-<name>.md, CSVs, a pgfplots chart and the answers
                     the grader and the rule disagree on, to <dir>, packages/evals/results unless told otherwise: the
                     accuracy of each version by the grader, which decides, and by the rule; its outcomes, times, costs and
                     citations; its accuracy by every value of the questions' labels and by whether the newest statement
                     of the gold answer was shown; the grader's agreement with the grades by hand; and each comparison,
                     <a>,<b> with any conditions after an @ (primary, <slice>=<value> or <slice>!=<value>), with its
                     exact McNemar p and a bootstrap interval over workspaces, Holm's correction across the deciding ones;
                     --primary-versus sets every other version against <version> on the primary questions; it also draws
                     <count> answers, 200 unless told otherwise, over-sampling those graded incorrect and the questions the
                     versions disagree on, to analysis-<name>.hand-draw.jsonl for hand-grade --drawn; no model is called`

const EXIT_OK = 0
const OPTIONS_SCHEMA = z.object({
  workspace: z.array(z.string()).min(1),
  out: z.string().optional(),
  compare: z.array(z.string()).default([]),
  deciding: z.array(z.string()).default([]),
  "primary-versus": z.string().optional(),
  draw: z.string().optional()
})

export interface AnalyzeOptions {
  answersFile: string
  workspaceDirs: string[]
  outDir: string | undefined
  compare: ComparisonSpec[]
  deciding: ComparisonSpec[]
  primaryVersus: Version | undefined
  drawSize: number
}

/** Reads the arguments of `analyze`; undefined when they cannot be understood. */
export function parseAnalyzeArgs(args: readonly string[]): AnalyzeOptions | undefined {
  let parsed: { values: unknown; positionals: string[] }
  try {
    parsed = parseArgs({
      args: [...args],
      options: {
        workspace: { type: "string", multiple: true },
        out: { type: "string" },
        compare: { type: "string", multiple: true },
        deciding: { type: "string", multiple: true },
        "primary-versus": { type: "string" },
        draw: { type: "string" }
      },
      strict: true,
      allowPositionals: true
    })
  } catch (err) {
    if (isParseFailure(err)) return undefined
    throw err
  }
  const values = OPTIONS_SCHEMA.safeParse(parsed.values)
  const [answersFile] = parsed.positionals
  if (!values.success || answersFile === undefined || parsed.positionals.length !== 1) return undefined
  const { workspace, out, compare, deciding, draw } = values.data
  const primaryVersus = values.data["primary-versus"]
  const drawSize = draw === undefined ? DEFAULT_DRAW : countOf(draw)
  const [compared, decided] = [compare.map(parseComparison), deciding.map(parseComparison)]
  const known = (specs: (ComparisonSpec | undefined)[]): specs is ComparisonSpec[] => specs.every((spec) => spec !== undefined)
  if (drawSize === undefined || !known(compared) || !known(decided)) return undefined
  if (primaryVersus !== undefined && !VERSIONS.some((version) => version === primaryVersus)) return undefined
  return {
    answersFile,
    workspaceDirs: workspace,
    outDir: out,
    compare: compared,
    deciding: decided,
    primaryVersus: VERSIONS.find((version) => version === primaryVersus),
    drawSize
  }
}

/**
 * Analyzes an answers file with the grades and the evidence beside it, writes the analysis, its summary, its CSVs, its chart, the
 * disagreements and the draw for grading by hand into the folder, and prints the accuracy of each version and the comparisons;
 * resolves to the exit status, 0.
 */
export function runAnalyze(host: EvalHost, options: AnalyzeOptions, defaultOutDir: string): number {
  const { answersFile, workspaceDirs, drawSize } = options
  const outDir = options.outDir ?? defaultOutDir
  const scored = scoreAnswers(readAnswers(answersFile), readWorkspaces(workspaceDirs))
  const evidenceFile = evidenceFileOf(answersFile)
  const objectTimes = new Map(workspaceDirs.flatMap((dir) => [...readObjectTimes(dir)]))
  const answered = VERSIONS.filter((version) => scored.some(({ answer }) => answer.version === version))
  const comparisons = comparisonsOf(options, answered)
  const { analysis, disagreements, drawn } = analyze({
    answersFile: path.basename(answersFile),
    scored,
    grades: readGrades(gradesFileOf(answersFile)),
    handGrades: readHandGrades(handFileOf(answersFile)),
    shown: fs.existsSync(evidenceFile) ? readShown(evidenceFile) : null,
    objectTimes,
    comparisons,
    deciding: new Set(options.deciding.map(({ name }) => name)),
    drawSize
  })
  const base = path.join(outDir, `analysis-${path.basename(answersFile, path.extname(answersFile))}`)
  const files = {
    json: `${base}.json`,
    summary: `${base}.md`,
    chart: `${base}.chart.tex`,
    chartCsv: `${base}.chart.csv`,
    accuracy: `${base}.accuracy.csv`,
    versions: `${base}.versions.csv`,
    comparisons: `${base}.comparisons.csv`,
    slices: `${base}.slices.csv`,
    disagreements: `${base}.disagreements.jsonl`,
    drawn: `${base}.hand-draw.jsonl`
  }
  const named = { disagreements: path.basename(files.disagreements), drawn: path.basename(files.drawn) }
  fs.mkdirSync(outDir, { recursive: true })
  fs.writeFileSync(files.json, `${JSON.stringify(analysis, null, 2)}\n`)
  fs.writeFileSync(
    files.summary,
    markdownOf(analysis, { ...named, chart: path.basename(files.chart), chartCsv: path.basename(files.chartCsv) })
  )
  fs.writeFileSync(files.chart, chartTexOf(analysis))
  fs.writeFileSync(files.chartCsv, chartCsvOf(analysis))
  fs.writeFileSync(files.accuracy, accuracyCsvOf(analysis))
  fs.writeFileSync(files.versions, versionsCsvOf(analysis))
  fs.writeFileSync(files.comparisons, comparisonsCsvOf(analysis))
  fs.writeFileSync(files.slices, slicesCsvOf(analysis))
  fs.writeFileSync(files.disagreements, linesOf(disagreements))
  fs.writeFileSync(files.drawn, linesOf(drawn))
  host.stdout.write(
    `${headlineOf(analysis)}${Object.values(files)
      .map((file) => `wrote ${file}\n`)
      .join("")}`
  )
  return EXIT_OK
}

/**
 * The comparisons to make, each once in the order they were named: those of --compare, every other version against the one of
 * --primary-versus on the primary questions, and those of --deciding.
 */
function comparisonsOf(options: AnalyzeOptions, answered: readonly Version[]): ComparisonSpec[] {
  const { primaryVersus } = options
  const againstPrimary = (primaryVersus === undefined ? [] : answered.filter((version) => version !== primaryVersus)).flatMap(
    (version) => parseComparison(`${version},${primaryVersus}@primary`) ?? []
  )
  const all = [...options.compare, ...againstPrimary, ...options.deciding]
  return all.filter((spec, index) => all.findIndex(({ name }) => name === spec.name) === index)
}

/** The accuracy of each version by the grader and by the rule, and each comparison, as lines of text. */
function headlineOf(analysis: Analysis): string {
  const accuracy = (correct: number, n: number): string => `${n === 0 ? "-" : (correct / n).toFixed(3)} (${correct} of ${n})`
  // A version's name has two spaces at least after it, however long it is.
  const labelWidth = Math.max(18, ...analysis.accuracy.map(({ version }) => version.length + 2))
  const rows = analysis.accuracy.map(({ version, grader, rule }) => {
    const { overall } = grader
    return `  ${version.padEnd(labelWidth)}${accuracy(overall.correct, overall.n).padEnd(22)}${accuracy(rule.overall.correct, rule.overall.n)}`
  })
  const comparisons = analysis.comparisons.map((row) => {
    const status = row.holmP === null ? "exploratory" : `deciding, Holm p ${row.holmP.toPrecision(4)}`
    const difference = row.difference === null ? "-" : row.difference.toFixed(3)
    return `  ${row.first} vs ${row.second} on ${row.scope}: ${row.firstOnly} against ${row.secondOnly} of ${row.n}, difference ${difference}, McNemar p ${row.pValue.toPrecision(4)}, ${status}`
  })
  return [
    `${analysis.answersFile}: ${analysis.answers} answers from ${analysis.workspaces.length} workspaces`,
    `accuracy of each version by the AI grader, which decides, and by the rule`,
    `  ${"".padEnd(labelWidth)}${"grader".padEnd(22)}rule`,
    ...rows,
    ...(comparisons.length === 0 ? [] : ["comparisons by the AI grader", ...comparisons]),
    ""
  ].join("\n")
}

function linesOf(items: readonly unknown[]): string {
  return items.map((item) => `${JSON.stringify(item)}\n`).join("")
}
