import fs from "node:fs"
import path from "node:path"
import { withCore, type StartCoreOptions } from "@kuroko/core"
import { callTimes, openStore, secretsFromEnv, type CallTime } from "@kuroko/core/bench"
import type { Clock } from "@kuroko/core/clock"
import { tempHome, type TempHome } from "@kuroko/core/testing"
import { RpcError, type Client } from "@kuroko/protocol"
import { z } from "zod"
import { latency, SILENT } from "../bench/search"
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

/** What came of putting a labelled line to the checker. */
interface Checked {
  line: LabelledLine
  outcome: LineOutcome
}

/** A line as a run that records checked it, with the kind of each failure its calls left in the recording. */
interface Asked extends Checked {
  failures: string[]
}

// In the order a key is looked for: the first of them whose key the environment holds is the one whose model is asked.
const PROVIDERS: readonly Provider[] = ["openai", "anthropic"]
// What the command reads of a recorded call: the model that was asked, and how the call failed when it did.
const RECORDED_SCHEMA = z.looseObject({ model: z.string(), failure: z.looseObject({ failure: z.string() }).optional() })
const CLIENT_NAME = "evals"
// The role whose model checks a line.
const CHECKER_ROLE = "classify"
const NO_KEY = "no key to check the lines with: set OPENAI_API_KEY or ANTHROPIC_API_KEY"
const NOT_KEPT = "nothing was kept: a recording is kept only when every line got a verdict and no call failed"
// Made up: a replay reaches no provider, and its core needs a key only to give the checker's role to that provider's model.
const REPLAY_KEY = "made-up-key-of-a-replay"
const NO_ANSWER = "its recording holds no line for what the checker is asked now, or the core failed, and the core's log says which"
// A recording answers a request by the hash of all of it, so whatever shapes a request is what a recording rests on.
const RESTS_ON = [
  "A recording rests on the checker's instructions and schema, its cap of output tokens, the catalog's model and effort for the role,",
  "how a chunk and its label line are written, the chunker, the sample world, and the text, pack and cites of every labelled line."
].join(" ")
const WITHOUT_A_KEY = [
  "Without a key, remove the recording and its result in the same change and ask the owner to record again with `pnpm eval record-checks`.",
  "Never edit a recording."
].join(" ")
const EXIT_KEPT = 0
const EXIT_NOT_KEPT = 1

/**
 * Puts every labelled line to the checker of a core of its own, with the key the environment holds, prints the score and how long
 * the calls took, and keeps the replies and the score unless a line got no verdict or a call failed. Resolves to the exit status:
 * 0 when they were kept, 1 when not.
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
  const { used: checked, calls } = await onOwnCore(seams, { record: (call) => void recorded.push(call) }, held, (client) =>
    askAll(client, recorded)
  )
  const { score, perLine } = scored(checked)
  host.stdout.write(scoreText(provider, score, calls))
  const faults = faultsOf(checked)
  if (faults.length > 0) {
    host.stderr.write(`${NOT_KEPT}\n${faults.map((fault) => `  ${fault}\n`).join("")}`)
    return EXIT_NOT_KEPT
  }
  // A recording that is kept has a line for each labelled line, so it has a first.
  const [first] = z.tuple([RECORDED_SCHEMA], z.unknown()).parse(recorded.map((call): unknown => JSON.parse(call)))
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
 * Puts every labelled line once to the checker of a core that answers from a recording made with a provider, and reaches none.
 * Rejects at the first line the recording does not answer, naming it and saying what a recording rests on and what to do without a key.
 */
export async function replayLineChecks(
  recording: readonly string[],
  provider: "openai" | "anthropic",
  seams: Pick<LineCheckSeams, "workspaceDir" | "core">
): Promise<Pick<LineCheckResult, "score" | "perLine">> {
  const { used: checked } = await onOwnCore(seams, { replay: recording }, { provider, key: REPLAY_KEY }, async (client) => {
    const answered: Checked[] = []
    for (const line of SMALL_LINES) {
      const outcome = await check(client, line).catch((err: unknown) => stopAt(line, err))
      answered.push({ line, outcome })
    }
    return answered
  })
  return scored(checked)
}

/**
 * Runs `use` against a core of its own on a temporary data folder, which is gone when it ends, and resolves to what `use` came to
 * and the checker's calls. The core holds the workspace and the one provider's key, and loads no vector extension: it embeds
 * nothing, so every model call is the check of a line.
 */
async function onOwnCore<T>(
  { workspaceDir, core }: Pick<LineCheckSeams, "workspaceDir" | "core">,
  cassette: NonNullable<StartCoreOptions["cassette"]>,
  { provider, key }: { provider: Provider; key: string },
  use: (client: Client) => Promise<T>
): Promise<{ used: T; calls: CallTime[] }> {
  const temp = tempHome()
  try {
    const own = { home: temp.home, client: CLIENT_NAME, devMethods: true, vecExtensionPath: null, cassette, ...core }
    const { used, clock } = await withCore(own, async (client, clock) => {
      await client.call("secrets.set", { name: `${provider}.apiKey`, value: key })
      await client.call("dev.seed", { path: workspaceDir })
      return { used: await use(client), clock }
    })
    return { used, calls: checkerCalls(temp, clock) }
  } finally {
    temp.remove()
  }
}

/**
 * The checker's calls as the meter of the folder's core kept them, read once that core has stopped: a call cut late leaves its
 * row there, and no reply in the recording.
 */
function checkerCalls({ paths }: TempHome, clock: Clock): CallTime[] {
  const db = openStore({ paths, clock, logger: SILENT, vecExtensionPath: null })
  try {
    return callTimes(db, { role: CHECKER_ROLE })
  } finally {
    db.close()
  }
}

/** Puts every labelled line to the checker, in the lines' order, and says of each what its calls left in `recorded`. */
async function askAll(client: Client, recorded: readonly string[]): Promise<Asked[]> {
  const checked: Asked[] = []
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

/**
 * Throws what a replay stops with at a line whose check failed. A call the recording has no line for is answered `internal`,
 * as any fault inside the core is: for that the error says what to do. Any other refusal is thrown on as it came.
 */
function stopAt(line: LabelledLine, err: unknown): never {
  if (!(err instanceof RpcError) || err.code !== "internal") throw err
  throw new Error(`the replay stopped at the line ${line.id}: ${NO_ANSWER}. ${RESTS_ON} ${WITHOUT_A_KEY}`, { cause: err })
}

/** What a result holds of the lines that were checked: their score, and what each came to. */
function scored(checked: readonly Checked[]): Pick<LineCheckResult, "score" | "perLine"> {
  return { score: scoreLines(checked), perLine: checked.map(({ line, outcome }) => ({ id: line.id, ...outcome })) }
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
 * What keeps a run from being kept, a sentence for each cause with its lines. The score is read against every line, so each needs a
 * verdict, and a call that failed is replayed otherwise than it ran: failures can open a breaker.
 */
function faultsOf(checked: readonly Asked[]): string[] {
  const ids = (lines: readonly Asked[]): string => lines.map(({ line }) => line.id).join(", ")
  const failed = checked.filter(({ failures }) => failures.length > 0)
  const causes: [cause: string, lines: string][] = [
    ["dropped by the checks made in code", ids(checked.filter(({ outcome }) => outcome.outcome === "dropped"))],
    ["left with no verdict", ids(checked.filter(({ outcome }) => gotNoVerdict(outcome)))],
    ["a call that failed", failed.map(({ line, failures }) => `${line.id} (${failures.join(", ")})`).join(", ")]
  ]
  return causes.filter(([, lines]) => lines !== "").map(([cause, lines]) => `${cause}: ${lines}`)
}

/**
 * The score as lines of text: the two numbers with what the owner's rule makes of each, the checker's calls, then the lines by how
 * they were made.
 */
function scoreText(provider: Provider, score: LineCheckScore, calls: readonly CallTime[]): string {
  const { mayWithdraw, mayCallConfirmed } = reading(score)
  const measured = `the checker on the labelled lines of the ${SMALL_WORLD.name} workspace, asked of ${provider}`
  const withdrawal = mayWithdraw ? "withdrawal may be switched on" : "withdrawal stays off"
  const mark = mayCallConfirmed ? "the mark may be called confirmed" : "the mark may not be called confirmed"
  const most = (within: boolean, limit: number): string => `${within ? "at most" : "more than"} ${limit}`
  const cells = (label: string, ...values: (string | number)[]): string =>
    `  ${label.padEnd(10)}${values.map((value) => String(value).padStart(15)).join("")}`
  return [
    `${measured}: ${score.lines.good} good lines, ${score.lines.wrong} wrong lines`,
    `  good lines withdrawn     ${score.goodWithdrawn}, ${most(mayWithdraw, MOST_GOOD_WITHDRAWN)}: ${withdrawal}`,
    `  wrong lines confirmed    ${score.wrongConfirmed}, ${most(mayCallConfirmed, MOST_WRONG_CONFIRMED)}: ${mark}`,
    `  lines with no verdict    ${score.unavailable + score.dropped}`,
    callsRow(calls),
    cells("made by", "confirmed", "not_confirmed", "withdrawn"),
    ...Object.entries(score.byMaking).map(([making, counts]) => cells(making, counts.confirmed, counts.not_confirmed, counts.withdrawn)),
    ""
  ].join("\n")
}

/** How many calls the checker was asked and how many of them came late, and of their times the median and the slowest. */
function callsRow(calls: readonly CallTime[]): string {
  const late = calls.filter(({ outcome }) => outcome === "timeout").length
  const counted = `  calls to the checker     ${calls.length}, ${late} came late`
  if (calls.length === 0) return counted
  const times = calls.map(({ totalMs }) => totalMs)
  return `${counted}: median ${latency(times).p50} ms, slowest ${Math.max(...times)} ms`
}
