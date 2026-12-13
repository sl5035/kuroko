import type { Version } from "../scoring/files"
import type { Agreement, Interval } from "../scoring/stats"
import { KINDS, OUTCOMES, type AccuracyCell, type AccuracyTable, type Analysis, type ChartPoint } from "./analyze"

/** The names of the files an analysis writes beside its JSON, as they are named in its summary. */
export interface ReportFiles {
  disagreements: string
  drawn: string
  chart: string
  chartCsv: string
}

const SCOPES = ["all", ...KINDS, "primary"] as const
// Below this a p-value is written with an exponent, so that its first digits still show.
const SMALLEST_FIXED_P = 0.001
// What a number of a CSV keeps: enough for a tiny p-value, and too few for the noise of a division.
const SIGNIFICANT_DIGITS = 12

/** Everything of an analysis as Markdown tables, with the files that hold what a table cannot. */
export function markdownOf(analysis: Analysis, files: ReportFiles): string {
  const { questions, agreement } = analysis
  const kinds = KINDS.map((kind) => `${kind} ${questions.kinds[kind]}`).join(", ")
  const primary =
    questions.primaryFrom === "labels"
      ? `${questions.primary} questions are labelled primary.`
      : "No question is labelled primary or not, so every question counts as primary."
  return [
    `# Analysis of ${analysis.answersFile}`,
    "",
    `${analysis.answers} answers from ${analysis.workspaces.length} workspaces to ${questions.all} questions (${kinds}), by ` +
      `${analysis.versions.join(", ")}. The grade of the AI grader (${analysis.graders.join(", ") || "none"}) decides, and the ` +
      `rule's stands beside it. ${primary}`,
    "",
    "## Accuracy by the AI grader",
    "",
    accuracyTable(analysis, "grader"),
    "## Accuracy by the rule",
    "",
    accuracyTable(analysis, "rule"),
    `The AI grader and the rule disagree on ${analysis.disagreements} answers, each listed in \`${files.disagreements}\`.`,
    "",
    "## Outcomes",
    "",
    "An answer the AI grader calls correct is correct. One it calls incorrect takes the rule's kind of error: outdated (a replaced " +
      "value given as current), not recorded, made up (an answer where nothing is recorded) or failed, and wrong otherwise.",
    "",
    table(
      ["Version", "Answers", ...OUTCOMES.map(outcomeName), "Outdated share", "Outdated share of changed"],
      analysis.outcomes.map(({ version, n, counts, outdated }) => [
        version,
        String(n),
        ...OUTCOMES.map((outcome) => String(counts[outcome])),
        fixed(outdated.all.share, 3),
        `${fixed(outdated.changed.share, 3)} (${outdated.changed.n})`
      ])
    ),
    "## Paired comparisons",
    "",
    `By the AI grader's grade, over the questions both versions answered. The interval is of a paired bootstrap that draws whole ` +
      `workspaces again, ${analysis.bootstrap.resamples} times under the seed ${analysis.bootstrap.seed}. Holm's correction is ` +
      "applied across the deciding comparisons alone; the others are exploratory.",
    "",
    comparisonsTable(analysis),
    "## Time and cost",
    "",
    "The time is of the search and the answer together, over the answers that did not fail; tokens are over every answer, and " +
      "dollars over those that have a cost.",
    "",
    table(
      ["Version", "Answers", "Median ms", "95th percentile ms", "Mean input tokens", "Mean output tokens", "Dollars an answer", "Dollars"],
      analysis.timeAndCost.map((row) => [
        row.version,
        String(row.answers),
        fixed(row.medianMs, 0),
        fixed(row.p95Ms, 0),
        fixed(row.meanInputTokens, 1),
        fixed(row.meanOutputTokens, 1),
        fixed(row.meanUsd, 6),
        fixed(row.totalUsd, 4)
      ])
    ),
    "## Citations",
    "",
    "Precision and recall against each question's gold evidence, an answer that cites nothing having no precision; and the " +
      "answers to changed questions that cite a source of a replaced value and none of the answer as it stands.",
    "",
    table(
      ["Version", "Precision", "Recall", "Cite only outdated"],
      analysis.citations.map(({ version, precision, recall, citesOnlyOutdated }) => [
        version,
        `${fixed(precision.mean, 3)} (${precision.n})`,
        `${fixed(recall.mean, 3)} (${recall.n})`,
        `${citesOnlyOutdated.count} of ${citesOnlyOutdated.n}`
      ])
    ),
    "## The AI grader against the grades by hand",
    "",
    `${agreement.matched} of the ${agreement.handGrades} grades by hand are of answers that did not fail. Weighting: ` +
      `${agreement.weighting}. ${agreement.uncovered} answers lie in strata no grade by hand fell in.`,
    "",
    "Counted, with the weighted estimate of the answers beside each cell:",
    "",
    twoByTwo(agreement.overall.raw, agreement.overall.weighted),
    table(
      [
        "Version",
        "Graded",
        "Both correct",
        "Grader only",
        "Hand only",
        "Both incorrect",
        "Agreement",
        "Kappa",
        "Weighted agreement",
        "Weighted kappa"
      ],
      [
        ...agreement.versions.map(({ version, raw, weighted }) => agreementRow(version, raw, weighted)),
        agreementRow("all", agreement.overall.raw, agreement.overall.weighted)
      ]
    ),
    "By stratum, counted:",
    "",
    table(
      ["Stratum", "Answers", "Graded", "Weight", "Both correct", "Grader only", "Hand only", "Both incorrect", "Agreement", "Kappa"],
      agreement.strata.map(({ stratum, answers, graded, weight, raw }) => [
        stratum,
        String(answers),
        String(graded),
        fixed(weight, 3),
        ...cellsOf(raw),
        fixed(raw.agree, 3),
        fixed(raw.kappa, 3)
      ])
    ),
    "## The draw for grading by hand",
    "",
    `${analysis.draw.size} answers asked for, drawn by stratum under the seed ${analysis.draw.seed} and mixed, listed in ` +
      `\`${files.drawn}\` for \`pnpm eval hand-grade <answers file> --workspace <dir> ... --drawn ${files.drawn}\`, which shows ` +
      "nothing of an answer's version or stratum. The weight is how many answers each drawn answer stands for.",
    "",
    table(
      ["Stratum", "Meaning", "Share", "Answers", "Drawn", "Weight"],
      analysis.draw.strata.map(({ stratum, meaning, share, answers, drawn, weight }) => [
        stratum,
        meaning,
        fixed(share, 2),
        String(answers),
        String(drawn),
        fixed(weight, 3)
      ])
    ),
    "## Slices",
    "",
    "Accuracy by the AI grader, with the number of answers, by each value of every label the questions carry and by whether the " +
      "newest statement of the gold answer was among the excerpts shown (`none` where a slice does not apply).",
    "",
    ...analysis.slices.flatMap(({ key, values }) => [
      `### ${key}`,
      "",
      table(
        ["Value", "Questions", ...analysis.versions],
        values.map(({ value, questions: count, versions }) => [value, String(count), ...versions.map(shortCell)])
      )
    ]),
    "## Accuracy against time",
    "",
    `One point a version: the median time of its answers on a log scale, against its accuracy on ${chartQuestions(analysis)} ` +
      `questions. \`${files.chart}\` is a pgfplots picture to \\input in a document that loads pgfplots, and \`${files.chartCsv}\` ` +
      "holds its points.",
    "",
    table(
      ["Version", "Median ms", "Accuracy", "95% interval", "Answers"],
      analysis.chart.points.map(({ version, medianMs, accuracy, low, high, n }) => [
        version,
        fixed(medianMs, 0),
        fixed(accuracy, 3),
        low === null || high === null ? "-" : interval({ low, high }),
        String(n)
      ])
    )
  ].join("\n")
}

/** The chart as a pgfplots picture, a point a version with its name beside it; a version with no time or no accuracy is left out. */
export function chartTexOf(analysis: Analysis): string {
  const plotted = analysis.chart.points.filter(
    (point): point is ChartPoint & { medianMs: number; accuracy: number } => point.medianMs !== null && point.accuracy !== null
  )
  return [
    `% Accuracy on ${chartQuestions(analysis)} against the median time of an answer, a point a version, from ` + `${analysis.answersFile}.`,
    "% \\input it in a document that loads pgfplots.",
    "\\begin{tikzpicture}",
    "  \\begin{axis}[",
    "    xmode=log,",
    "    xlabel={Median time of an answer (ms)},",
    `    ylabel={Accuracy on ${chartQuestions(analysis)}},`,
    "    enlarge x limits=0.2,",
    "    enlarge y limits=0.1,",
    "    clip=false,",
    "    nodes near coords,",
    "    point meta=explicit symbolic,",
    "    every node near coord/.append style={font=\\scriptsize, anchor=west}",
    "  ]",
    "    \\addplot+[only marks, mark=*] coordinates {",
    ...plotted.map(({ version, medianMs, accuracy }) => `      (${round(medianMs)}, ${round(accuracy)}) [${version}]`),
    "    };",
    "  \\end{axis}",
    "\\end{tikzpicture}",
    ""
  ].join("\n")
}

export function chartCsvOf(analysis: Analysis): string {
  return csv(
    ["version", "median_ms", "accuracy", "accuracy_low", "accuracy_high", "n"],
    analysis.chart.points.map(({ version, medianMs, accuracy, low, high, n }) => [version, medianMs, accuracy, low, high, n])
  )
}

/** A row for each version, grade and scope: the scopes are every question, each kind and the primary questions. */
export function accuracyCsvOf(analysis: Analysis): string {
  const rows = analysis.accuracy.flatMap(({ version, grader, rule }) =>
    (["grader", "rule"] as const).flatMap((by) =>
      SCOPES.map((scope) => {
        const { n, correct, accuracy, interval: around } = scopeCell(by === "grader" ? grader : rule, scope)
        return [version, by, scope, n, correct, accuracy, around?.low ?? null, around?.high ?? null]
      })
    )
  )
  return csv(["version", "grade", "scope", "n", "correct", "accuracy", "accuracy_low", "accuracy_high"], rows)
}

/** A row for each version: its outcomes, times, tokens, costs and citations. */
export function versionsCsvOf(analysis: Analysis): string {
  const rows = analysis.versions.map((version) => {
    const outcomes = analysis.outcomes.find((row) => row.version === version)
    const time = analysis.timeAndCost.find((row) => row.version === version)
    const cited = analysis.citations.find((row) => row.version === version)
    return [
      version,
      outcomes?.n ?? null,
      ...OUTCOMES.map((outcome) => outcomes?.counts[outcome] ?? null),
      outcomes?.outdated.all.share ?? null,
      outcomes?.outdated.changed.share ?? null,
      time?.medianMs ?? null,
      time?.p95Ms ?? null,
      time?.meanInputTokens ?? null,
      time?.meanOutputTokens ?? null,
      time?.meanUsd ?? null,
      time?.totalUsd ?? null,
      cited?.precision.mean ?? null,
      cited?.recall.mean ?? null,
      cited?.citesOnlyOutdated.share ?? null
    ]
  })
  const header = ["version", "answers", ...OUTCOMES, "outdated_share", "outdated_share_of_changed", "median_ms", "p95_ms"]
  const rest = ["mean_input_tokens", "mean_output_tokens", "mean_usd", "total_usd", "citation_precision", "citation_recall"]
  return csv([...header, ...rest, "cites_only_outdated_share"], rows)
}

export function comparisonsCsvOf(analysis: Analysis): string {
  return csv(
    [
      ...["name", "first", "second", "scope", "deciding", "n", "first_correct", "second_correct", "first_only", "second_only"],
      ...["difference", "difference_low", "difference_high", "p", "holm_p"]
    ],
    analysis.comparisons.map((row) => [
      row.name,
      row.first,
      row.second,
      row.scope,
      row.deciding,
      row.n,
      row.firstCorrect,
      row.secondCorrect,
      row.firstOnly,
      row.secondOnly,
      row.difference,
      row.interval?.low ?? null,
      row.interval?.high ?? null,
      row.pValue,
      row.holmP
    ])
  )
}

export function slicesCsvOf(analysis: Analysis): string {
  const rows = analysis.slices.flatMap(({ key, values }) =>
    values.flatMap(({ value, questions, versions }) =>
      versions.map(({ version, n, correct, accuracy, interval: around }) => {
        return [key, value, questions, version, n, correct, accuracy, around?.low ?? null, around?.high ?? null]
      })
    )
  )
  return csv(["slice", "value", "questions", "version", "n", "correct", "accuracy", "accuracy_low", "accuracy_high"], rows)
}

function chartQuestions({ chart }: Analysis): string {
  return chart.questions === "primary" ? "the primary questions" : "all questions"
}

function accuracyTable(analysis: Analysis, by: "grader" | "rule"): string {
  return table(
    ["Version", ...SCOPES],
    analysis.accuracy.map((row) => [row.version, ...SCOPES.map((scope) => longCell(scopeCell(row[by], scope)))])
  )
}

function scopeCell(of: AccuracyTable, scope: (typeof SCOPES)[number]): AccuracyCell {
  if (scope === "all") return of.overall
  return scope === "primary" ? of.primary : of.kinds[scope]
}

function comparisonsTable(analysis: Analysis): string {
  return table(
    ["Comparison", "Questions", "Pairs", "First only", "Second only", "Difference", "95% interval", "McNemar p", "Holm p", "Status"],
    analysis.comparisons.map((row) => [
      `${row.first} vs ${row.second}`,
      row.scope,
      String(row.n),
      String(row.firstOnly),
      String(row.secondOnly),
      fixed(row.difference, 3),
      row.interval === null ? "-" : interval(row.interval),
      pValue(row.pValue),
      row.holmP === null ? "-" : pValue(row.holmP),
      row.deciding ? "deciding" : "exploratory"
    ])
  )
}

function twoByTwo(raw: Agreement, weighted: Agreement): string {
  const cell = (counted: number, estimated: number): string => `${counted} (${fixed(estimated, 1)})`
  return table(
    ["", "Hand: correct", "Hand: incorrect"],
    [
      ["Grader: correct", cell(raw.cells.bothCorrect, weighted.cells.bothCorrect), cell(raw.cells.firstOnly, weighted.cells.firstOnly)],
      [
        "Grader: incorrect",
        cell(raw.cells.secondOnly, weighted.cells.secondOnly),
        cell(raw.cells.bothIncorrect, weighted.cells.bothIncorrect)
      ]
    ]
  )
}

function agreementRow(label: string, raw: Agreement, weighted: Agreement): string[] {
  return [
    label,
    String(raw.n),
    ...cellsOf(raw),
    fixed(raw.agree, 3),
    fixed(raw.kappa, 3),
    fixed(weighted.agree, 3),
    fixed(weighted.kappa, 3)
  ]
}

function cellsOf({ cells }: Agreement): string[] {
  return [cells.bothCorrect, cells.firstOnly, cells.secondOnly, cells.bothIncorrect].map(String)
}

function outcomeName(outcome: (typeof OUTCOMES)[number]): string {
  return outcome.replace("_", " ")
}

function longCell({ n, accuracy, interval: around }: AccuracyCell): string {
  if (accuracy === null || around === null) return `- (${n})`
  return `${fixed(accuracy, 3)} ${interval(around)} (${n})`
}

function shortCell({ n, accuracy }: AccuracyCell & { version: Version }): string {
  return `${fixed(accuracy, 3)} (${n})`
}

function interval({ low, high }: Interval): string {
  return `[${low.toFixed(3)}, ${high.toFixed(3)}]`
}

function pValue(p: number): string {
  return p >= SMALLEST_FIXED_P ? p.toFixed(4) : p.toExponential(2)
}

function fixed(value: number | null, places: number): string {
  return value === null ? "-" : value.toFixed(places)
}

function table(header: readonly string[], rows: readonly (readonly string[])[]): string {
  const line = (cells: readonly string[]): string => `| ${cells.map((cell) => cell.replaceAll("|", "\\|")).join(" | ")} |`
  return [line(header), line(header.map(() => "---")), ...rows.map(line), ""].join("\n")
}

function csv(header: readonly string[], rows: readonly (readonly (string | number | boolean | null)[])[]): string {
  const cell = (value: string | number | boolean | null): string => {
    if (value === null) return ""
    if (typeof value === "number") return String(Number(value.toPrecision(SIGNIFICANT_DIGITS)))
    const text = String(value)
    return /[",\n]/.test(text) ? `"${text.replaceAll('"', '""')}"` : text
  }
  return `${[header, ...rows].map((row) => row.map(cell).join(",")).join("\n")}\n`
}

/** To six places, which keeps a cost of a hundredth of a cent and drops the noise of a division. */
function round(value: number): number {
  return Math.round(value * 1_000_000) / 1_000_000
}
