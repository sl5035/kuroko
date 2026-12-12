import type { ReadingResult } from "./command"
import type { Count, LookAlikeCount, ReadingScore } from "./score"

/** A row's name and the score it shows. */
interface Row {
  workspace: string
  home: string
  score: ReadingScore
}

/**
 * The result as Markdown: a table each for the statements read, the look-alike lines read as a decision and the linking, a row for each
 * workspace's home and one for each setting of linking pooled, every share beside its counts and a pooled one beside its 95% interval.
 */
export function readingReport({ workspaces, pooled }: ReadingResult): string {
  const rows: Row[] = [
    ...workspaces.flatMap(({ workspace, homes }) => [
      { workspace, home: "on", score: homes.on },
      { workspace, home: "off", score: homes.off }
    ]),
    { workspace: "pooled", home: "on", score: pooled.on },
    { workspace: "pooled", home: "off", score: pooled.off }
  ]
  // Both settings of linking read the same workspaces, so they share the statements told.
  const { notInLastVersion, all } = pooled.on.statements
  return [
    "# Reading against the generator's truth",
    "",
    "## Statements a claim was read from",
    "",
    "Of the lines that state a decision's value, its first statement or a change, those a decision claim was read from: in the document,",
    "from the section of that decision. A statement of the document that a later edit replaced is not in its last version, the only one",
    `the core reads, and is left out: ${notInLastVersion} of the ${all.n + notInLastVersion} statements told, pooled.`,
    "",
    table(
      ["workspace", "home", "all", "chat", "meeting", "document", "first", "same words", "other words", "by reference"],
      rows.map(({ workspace, home, score: { statements } }) => [
        workspace,
        home,
        share(statements.all),
        share(statements.byPlace.chat),
        share(statements.byPlace.meeting),
        share(statements.byPlace.document),
        share(statements.byWording.first),
        share(statements.byWording.same),
        share(statements.byWording.other),
        share(statements.byWording.reference)
      ])
    ),
    "## Look-alike lines read as a decision",
    "",
    "Of the later lines that change nothing (an echo of an old value, a proposal nobody takes up, a narrower case), those a decision claim",
    "was read from, and the speech acts of those claims.",
    "",
    table(
      ["workspace", "home", "all", "echo", "proposal", "narrower"],
      rows.map(({ workspace, home, score: { lookAlikes } }) => [
        workspace,
        home,
        lookAlike(lookAlikes.all),
        lookAlike(lookAlikes.byKind.echo),
        lookAlike(lookAlikes.byKind.proposal),
        lookAlike(lookAlikes.byKind.narrower)
      ])
    ),
    "## Linking",
    "",
    "Over the pairs of claims read from statements: precision is the share of the pairs on one topic that are of one decision, recall the",
    "share of the pairs of one decision that are on one topic. A pair shares its claims with other pairs, so the intervals are narrower than",
    "they should be. Topics per decision counts the decisions on 1, 2, … topics; decisions per topic the topics holding 1, 2, … decisions.",
    "Other claims were read from a line that states no decision's value and is no look-alike line.",
    "",
    table(
      ["workspace", "home", "claims", "precision", "recall", "topics per decision", "decisions per topic", "other claims"],
      rows.map(({ workspace, home, score: { claims, linking, otherClaims } }) => [
        workspace,
        home,
        `${linking.claims} of ${claims}`,
        share(linking.precision),
        share(linking.recall),
        spread(linking.topicsPerDecision),
        spread(linking.decisionsPerTopic),
        String(otherClaims)
      ])
    )
  ].join("\n")
}

function table(header: readonly string[], rows: readonly string[][]): string {
  const line = (cells: readonly string[]): string => `| ${cells.join(" | ")} |`
  return [line(header), line(header.map(() => "---")), ...rows.map(line)].map((one) => `${one}\n`).join("")
}

/** A share to two places with its counts, and its interval where it has one: "0.75 (3/4)", "0.62 (5/8; 0.31–0.86)". */
function share({ hits, n, share: value, interval }: Count): string {
  const counts = `${hits}/${n}`
  if (value === null) return `– (${counts})`
  const range = interval === undefined || interval === null ? "" : `; ${interval.low.toFixed(2)}–${interval.high.toFixed(2)}`
  return `${value.toFixed(2)} (${counts}${range})`
}

function lookAlike({ lines, speechActs }: LookAlikeCount): string {
  const acts = Object.entries(speechActs).map(([act, claims]) => `${act} ${claims}`)
  return acts.length === 0 ? share(lines) : `${share(lines)}: ${acts.join(", ")}`
}

/** A spread as "1:40 2:5", the number of topics or decisions before how many hold that many. */
function spread(counted: Record<string, number>): string {
  const entries = Object.entries(counted).toSorted(([one], [other]) => Number(one) - Number(other))
  return entries.length === 0 ? "–" : entries.map(([size, held]) => `${size}:${held}`).join(" ")
}
