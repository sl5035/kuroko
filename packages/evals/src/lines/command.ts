import fs from "node:fs"
import path from "node:path"
import { withCore, type StartCoreOptions } from "@kuroko/core"
import { secretsFromEnv } from "@kuroko/core/bench"
import { tempHome } from "@kuroko/core/testing"
import type { Client } from "@kuroko/protocol"
import { z } from "zod"
import type { EvalHost } from "../cli"
import { SMALL_WORLD } from "../workspaces/small"
import { checkParams, type LabelledLine } from "./labelled"
import { MOST_GOOD_WITHDRAWN, MOST_WRONG_CONFIRMED, reading, scoreLines, type LineCheckScore, type LineOutcome } from "./score"
import { SMALL_LINES, SMALL_PACKS } from "./small"

/** Where the recordings of the checker are kept: packages/evals/recordings. */
export const RECORDINGS_DIR = path.resolve(import.meta.dirname, "../../recordings")

/** How often one line is put to the checker at most: once, and twice more when its call was cut before it left a reply. */
export const MOST_ASKS = 3

export interface LineCheckResult {
  suite: "line-check"
  workspace: string
  provider: "openai" | "anthropic"
  /** The model the recording's first line names. */
  model: string
  score: LineCheckScore
  perLine: ({ id: string } & LineOutcome)[]
}

export interface LineCheckSeams {
  workspaceDir: string
  recordingDir: string
  resultDir: string
  /** What a test starts the command's core with in place of the real seams and adapters. */
  core?: Pick<StartCoreOptions, "platform" | "adapters">
}

type Provider = LineCheckResult["provider"]

/** What came of putting a labelled line to the checker, with the kind of each failure its calls left in the recording. */
interface Checked {
  line: LabelledLine
  outcome: LineOutcome
  failures: string[]
}

// In the order a key is looked for: the first of them whose key the environment holds is the one whose model is asked.
const PROVIDERS: readonly Provider[] = ["openai", "anthropic"]
// What the command reads of a recorded call: the model that was asked, and how the call failed when it did.
const RECORDED_SCHEMA = z.looseObject({ model: z.string(), failure: z.looseObject({ failure: z.string() }).optional() })
const CLIENT_NAME = "evals"
const NO_KEY = "no key to check the lines with: set OPENAI_API_KEY or ANTHROPIC_API_KEY"
const NOT_KEPT = "nothing was kept: a recording is kept only when every line got a verdict and no call failed"
const EXIT_KEPT = 0
const EXIT_NOT_KEPT = 1

/**
 * Puts every labelled line of the small world to the checker of a core of its own, with the key the environment holds, and
 * prints the score. Keeps the model's replies and the score, as `line-check-<provider>` in the two folders, unless a line got
 * no verdict or a call failed. Resolves to the exit status: 0 when the recording and its result were kept, 1 when nothing was.
 */
export async function recordLineChecks(host: EvalHost, seams: LineCheckSeams): Promise<number> {
  const keys = secretsFromEnv(host.env)
  const [held] = PROVIDERS.flatMap((provider) => {
    const key = keys[`${provider}.apiKey`]
    return key === undefined ? [] : [{ provider, key }]
  })
  if (held === undefined) {
    host.stderr.write(`${NO_KEY}\n`)
    return EXIT_NOT_KEPT
  }
  const { provider } = held
  const recorded: string[] = []
  const checked = await onOwnCore(seams, { record: (call) => void recorded.push(call) }, held, (client) => askAll(client, recorded))
  const score = scoreLines(checked)
  host.stdout.write(scoreText(provider, score))
  const faults = faultsOf(checked)
  if (faults.length > 0) {
    host.stderr.write(`${NOT_KEPT}\n${faults.map((fault) => `  ${fault}\n`).join("")}`)
    return EXIT_NOT_KEPT
  }
  // A recording that is kept has a line for each labelled line, so it has a first.
  const [first] = z.tuple([RECORDED_SCHEMA], z.unknown()).parse(recorded.map((call): unknown => JSON.parse(call)))
  const perLine = checked.map(({ line, outcome }) => ({ id: line.id, ...outcome }))
  const result: LineCheckResult = { suite: "line-check", workspace: SMALL_WORLD.name, provider, model: first.model, score, perLine }
  const recordingFile = path.join(seams.recordingDir, `line-check-${provider}.jsonl`)
  const resultFile = path.join(seams.resultDir, `line-check-${provider}.json`)
  fs.mkdirSync(seams.recordingDir, { recursive: true })
  fs.writeFileSync(recordingFile, recorded.map((call) => `${call}\n`).join(""))
  fs.mkdirSync(seams.resultDir, { recursive: true })
  fs.writeFileSync(resultFile, `${JSON.stringify(result, null, 2)}\n`)
  host.stdout.write(`wrote ${recordingFile}\nwrote ${resultFile}\n`)
  return EXIT_KEPT
}

/**
 * Runs `use` against a core of its own on a temporary data folder, which is gone when it ends. The core holds the workspace
 * and the one provider's key, and loads no vector extension: it embeds nothing, so every model call is the check of a line.
 */
async function onOwnCore<T>(
  { workspaceDir, core }: Pick<LineCheckSeams, "workspaceDir" | "core">,
  cassette: NonNullable<StartCoreOptions["cassette"]>,
  { provider, key }: { provider: Provider; key: string },
  use: (client: Client) => Promise<T>
): Promise<T> {
  const temp = tempHome()
  try {
    const own = { home: temp.home, client: CLIENT_NAME, devMethods: true, vecExtensionPath: null, cassette, ...core }
    return await withCore(own, async (client) => {
      await client.call("secrets.set", { name: `${provider}.apiKey`, value: key })
      await client.call("dev.seed", { path: workspaceDir })
      return use(client)
    })
  } finally {
    temp.remove()
  }
}

/** Puts every labelled line to the checker, in the lines' order, and says of each what its calls left in `recorded`. */
async function askAll(client: Client, recorded: readonly string[]): Promise<Checked[]> {
  const checked: Checked[] = []
  for (const line of SMALL_LINES) {
    const from = recorded.length
    const outcome = await askUntilAnswered(client, line, recorded)
    checked.push({ line, outcome, failures: recorded.slice(from).flatMap(failureOf) })
  }
  return checked
}

/**
 * Puts a line to the checker, and again while its call was cut before it left a reply: it came late, or an open breaker
 * turned it away. A call that left a line in `recorded` is never asked again: a replay would answer both with the first.
 */
async function askUntilAnswered(client: Client, line: LabelledLine, recorded: readonly string[]): Promise<LineOutcome> {
  for (let asks = 1; ; asks += 1) {
    const before = recorded.length
    const outcome = await check(client, line)
    if (!gotNoVerdict(outcome) || recorded.length > before || asks === MOST_ASKS) return outcome
  }
}

/** What the check of a labelled line comes to, on a core that holds the small world. */
async function check(client: Client, line: LabelledLine): Promise<LineOutcome> {
  const { chunks: _chunks, ...outcome } = await client.call("dev.checkLine", checkParams(SMALL_WORLD, SMALL_PACKS, line))
  return outcome
}

/** Whether a line was put to the checker and came back with no verdict: its call failed or came late, or its reply was none. */
function gotNoVerdict(outcome: LineOutcome): boolean {
  return outcome.outcome === "settled" && outcome.reason === "unavailable"
}

/** The kind of failure a recorded call holds, and none for a call that was answered. */
function failureOf(call: string): string[] {
  const { failure } = RECORDED_SCHEMA.parse(JSON.parse(call))
  return failure === undefined ? [] : [failure.failure]
}

/**
 * What keeps a run from being kept, a sentence for each cause with the lines concerned, and none for a run to keep. The score
 * is read against every line, so each needs a verdict. A call that failed is replayed otherwise than it ran: tried again it
 * waits on the clock, and failures can open a breaker.
 */
function faultsOf(checked: readonly Checked[]): string[] {
  const ids = (lines: readonly Checked[]): string => lines.map(({ line }) => line.id).join(", ")
  const failed = checked.filter(({ failures }) => failures.length > 0)
  const causes: [cause: string, lines: string][] = [
    ["dropped by the checks made in code", ids(checked.filter(({ outcome }) => outcome.outcome === "dropped"))],
    ["left with no verdict", ids(checked.filter(({ outcome }) => gotNoVerdict(outcome)))],
    ["a call that failed", failed.map(({ line, failures }) => `${line.id} (${failures.join(", ")})`).join(", ")]
  ]
  return causes.filter(([, lines]) => lines !== "").map(([cause, lines]) => `${cause}: ${lines}`)
}

/** The score as lines of text: the two numbers with what the owner's rule makes of each, then the lines by how they were made. */
function scoreText(provider: Provider, score: LineCheckScore): string {
  const { mayWithdraw, mayCallConfirmed } = reading(score)
  const withdrawal = mayWithdraw ? "withdrawal may be switched on" : "withdrawal stays off"
  const mark = mayCallConfirmed ? "the mark may be called confirmed" : "the mark may not be called confirmed"
  const most = (within: boolean, limit: number): string => `${within ? "at most" : "more than"} ${limit}`
  const cells = (label: string, ...values: (string | number)[]): string =>
    `  ${label.padEnd(10)}${values.map((value) => String(value).padStart(15)).join("")}`
  return [
    `the checker on the labelled lines of the ${SMALL_WORLD.name} workspace, asked of ${provider}: ` +
      `${score.lines.good} good lines, ${score.lines.wrong} wrong lines`,
    `  good lines withdrawn     ${score.goodWithdrawn}, ${most(mayWithdraw, MOST_GOOD_WITHDRAWN)}: ${withdrawal}`,
    `  wrong lines confirmed    ${score.wrongConfirmed}, ${most(mayCallConfirmed, MOST_WRONG_CONFIRMED)}: ${mark}`,
    `  lines with no verdict    ${score.unavailable + score.dropped}`,
    cells("made by", "confirmed", "not_confirmed", "withdrawn"),
    ...Object.entries(score.byMaking).map(([making, counts]) => cells(making, counts.confirmed, counts.not_confirmed, counts.withdrawn)),
    ""
  ].join("\n")
}
