import fs from "node:fs"
import path from "node:path"
import { withCore, type StartCoreOptions } from "@kuroko/core"
import { secretsFromEnv } from "@kuroko/core/bench"
import { tempHome } from "@kuroko/core/testing"
import { RpcError, type Client } from "@kuroko/protocol"
import { z } from "zod"
import type { EvalHost } from "../cli"
import { MOST_ASKS } from "../lines/command"
import { LABELLED_PAIRS, type LabelledPair } from "./pairs"
import { scoreVerdicts, VERDICT_PRECISION_FLOOR, verdictStays, type VerdictOutcome, type VerdictScore } from "./score"

/** What `pnpm eval record-verdicts` keeps, in packages/evals/results/verdict-<provider>.json. */
export interface VerdictResult {
  suite: "verdict"
  provider: "openai" | "anthropic"
  /** The model the recording's first line names. */
  model: string
  score: VerdictScore
  perPair: { id: string; outcome: VerdictOutcome }[]
}

export interface VerdictSeams {
  recordingDir: string
  resultDir: string
  /** What a test starts the command's core with in place of the real seams and adapters. */
  core?: Pick<StartCoreOptions, "platform" | "adapters">
}

type Provider = VerdictResult["provider"]

/** What came of putting a labelled pair to the verdict: what the method answered, or the message of the refusal its last ask got. */
interface Got {
  pair: LabelledPair
  got: VerdictOutcome | { rejected: string }
}

/** A pair as a run that records judged it, with the kind of each failure its calls left in the recording. */
interface Asked extends Got {
  failures: string[]
}

// In the order a key is looked for: the first of them whose key the environment holds is the one whose model is asked.
const PROVIDERS: readonly Provider[] = ["openai", "anthropic"]
// What the command reads of a recorded call: the model that was asked, and how the call failed when it did.
const RECORDED_SCHEMA = z.looseObject({ model: z.string(), failure: z.looseObject({ failure: z.string() }).optional() })
// The code `dev.judgeDecisions` refuses a provider's failure with: any other refusal is the core's, and stops the run.
const PROVIDER_FAILURE = "unavailable"
const CLIENT_NAME = "evals"
const NO_KEY = "no key to judge the pairs of decisions with: set OPENAI_API_KEY or ANTHROPIC_API_KEY"
const NOT_KEPT = "nothing was kept: a recording is kept only when every pair was judged and no call failed"
const MOVES = "the verdict moves to the deep model, answer.deep"
// Made up: a replay reaches no provider, and its core needs a key only to give the verdict's role to that provider's model.
const REPLAY_KEY = "made-up-key-of-a-replay"
const NO_ANSWER = "its recording holds no line for what the model is asked now, or the core failed, and the core's log says which"
// A recording answers a request by the hash of all of it, so whatever shapes a request is what a recording rests on.
const RESTS_ON = [
  "A recording rests on the verdict's instructions and schema, its cap of output tokens and its effort, the catalog's model for the role,",
  "how a side of a pair is written, and the pairs."
].join(" ")
const WITHOUT_A_KEY = [
  "Without a key, remove the recording and its result in the same change",
  "and ask the owner to record again with `pnpm eval record-verdicts`. Never edit a recording."
].join(" ")
const EXIT_KEPT = 0
const EXIT_NOT_KEPT = 1

/**
 * Puts every labelled pair to the verdict of a core of its own, with the key the environment holds, and prints the score with what
 * the owner's rule makes of it. Keeps the replies and the score and resolves to 0, or to 1 when a pair was not judged or a call failed.
 */
export async function recordVerdicts(host: EvalHost, seams: VerdictSeams): Promise<number> {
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
  const asked = await onOwnCore(seams, { record: (call) => void recorded.push(call) }, held, (client) => askAll(client, recorded))
  const calls = recorded.map((call) => RECORDED_SCHEMA.parse(JSON.parse(call)))
  host.stdout.write(scoreText(provider, asked, calls[0]?.model))
  const faults = faultsOf(asked)
  if (faults.length > 0) {
    host.stderr.write(`${NOT_KEPT}\n${faults.map((fault) => `  ${fault}\n`).join("")}`)
    return EXIT_NOT_KEPT
  }
  // A recording that is kept has a line for each labelled pair, so it has a first.
  const [first] = z.tuple([RECORDED_SCHEMA], z.unknown()).parse(calls)
  const result: VerdictResult = { suite: "verdict", provider, model: first.model, ...scored(asked) }
  const recordingFile = path.join(seams.recordingDir, `verdict-${provider}.jsonl`)
  const resultFile = path.join(seams.resultDir, `verdict-${provider}.json`)
  fs.mkdirSync(seams.recordingDir, { recursive: true })
  fs.writeFileSync(recordingFile, recorded.map((call) => `${call}\n`).join(""))
  fs.mkdirSync(seams.resultDir, { recursive: true })
  fs.writeFileSync(resultFile, `${JSON.stringify(result, null, 2)}\n`)
  host.stdout.write(`wrote ${recordingFile}\nwrote ${resultFile}\n`)
  return EXIT_KEPT
}

/**
 * Puts every labelled pair once to the verdict of a core that answers from a recording made with a provider, and reaches none.
 * Rejects at the first pair the recording does not answer, naming it and saying what a recording rests on and what to do without a key.
 */
export async function replayVerdicts(
  recording: readonly string[],
  provider: "openai" | "anthropic",
  seams: Pick<VerdictSeams, "core">
): Promise<Pick<VerdictResult, "score" | "perPair">> {
  const judged = await onOwnCore(seams, { replay: recording }, { provider, key: REPLAY_KEY }, async (client) => {
    const answered: Got[] = []
    for (const pair of LABELLED_PAIRS) {
      const got = await judge(client, pair).catch((err: unknown) => stopAt(pair, err))
      answered.push({ pair, got })
    }
    return answered
  })
  return scored(judged)
}

/**
 * Runs `use` against a core of its own on a temporary data folder, gone when it ends, holding one provider's key and no workspace,
 * and resolves to what `use` came to. The core loads no vector extension: it embeds nothing, so every call judges a pair.
 */
async function onOwnCore<T>(
  { core }: Pick<VerdictSeams, "core">,
  cassette: NonNullable<StartCoreOptions["cassette"]>,
  { provider, key }: { provider: Provider; key: string },
  use: (client: Client) => Promise<T>
): Promise<T> {
  const temp = tempHome()
  try {
    const own = { home: temp.home, client: CLIENT_NAME, devMethods: true, vecExtensionPath: null, cassette, ...core }
    return await withCore(own, async (client) => {
      await client.call("secrets.set", { name: `${provider}.apiKey`, value: key })
      return use(client)
    })
  } finally {
    temp.remove()
  }
}

/** Puts every labelled pair to the verdict, in the pairs' order, and says of each what its calls left in `recorded`. */
async function askAll(client: Client, recorded: readonly string[]): Promise<Asked[]> {
  const asked: Asked[] = []
  for (const pair of LABELLED_PAIRS) {
    const from = recorded.length
    const got = await askUntilJudged(client, pair, recorded)
    asked.push({ pair, got, failures: recorded.slice(from).flatMap(failureOf) })
  }
  return asked
}

/**
 * Puts a pair to the verdict, and again while its call was cut before it left a reply: it came late, or an open breaker
 * turned it away. A call that left a line in `recorded` is never asked again: a replay would answer both with the first.
 */
async function askUntilJudged(client: Client, pair: LabelledPair, recorded: readonly string[]): Promise<Got["got"]> {
  for (let asks = 1; ; asks += 1) {
    const before = recorded.length
    const got = await judge(client, pair).catch((err: unknown) => rejectionOf(err))
    if (!("rejected" in got) || recorded.length > before || asks === MOST_ASKS) return got
  }
}

/** What the verdict on a labelled pair comes to. */
async function judge(client: Client, pair: LabelledPair): Promise<VerdictOutcome> {
  return client.call("dev.judgeDecisions", pair.params)
}

/** The message of a refusal of a provider's failure, which names no text; any other refusal is thrown on as it came. */
function rejectionOf(err: unknown): { rejected: string } {
  if (!(err instanceof RpcError) || err.code !== PROVIDER_FAILURE) throw err
  return { rejected: err.message }
}

/**
 * Throws what a replay stops with at a pair whose verdict failed. A call the recording has no line for is answered `internal`,
 * as any fault inside the core is: for that the error says what to do. Any other refusal is thrown on as it came.
 */
function stopAt(pair: LabelledPair, err: unknown): never {
  if (!(err instanceof RpcError) || err.code !== "internal") throw err
  throw new Error(`the replay stopped at the pair ${pair.id}: ${NO_ANSWER}. ${RESTS_ON} ${WITHOUT_A_KEY}`, { cause: err })
}

/** What a result holds of the pairs the method answered: their score, and what each came to. */
function scored(pairs: readonly Got[]): Pick<VerdictResult, "score" | "perPair"> {
  const answered = pairs.flatMap(({ pair, got }) => ("rejected" in got ? [] : [{ pair, outcome: got }]))
  return { score: scoreVerdicts(answered), perPair: answered.map(({ pair, outcome }) => ({ id: pair.id, outcome })) }
}

/** The kind of failure a recorded call holds, and none for a call that was answered. */
function failureOf(call: string): string[] {
  const { failure } = RECORDED_SCHEMA.parse(JSON.parse(call))
  return failure === undefined ? [] : [failure.failure]
}

/**
 * What keeps a run from being kept, a sentence for each cause with its pairs. The score is read against every pair, so each needs a
 * verdict, and a call that failed is replayed otherwise than it ran: failures can open a breaker.
 */
function faultsOf(asked: readonly Asked[]): string[] {
  const unjudged = asked.flatMap(({ pair, got }) => {
    if ("rejected" in got) return [`${pair.id} (${got.rejected})`]
    return got.outcome === "judged" ? [] : [`${pair.id} (${got.outcome}: ${got.why})`]
  })
  const failed = asked.flatMap(({ pair, failures }) => (failures.length === 0 ? [] : [`${pair.id} (${failures.join(", ")})`]))
  const causes: [cause: string, pairs: string[]][] = [
    ["not judged", unjudged],
    ["a call that failed", failed]
  ]
  return causes.filter(([, pairs]) => pairs.length > 0).map(([cause, pairs]) => `${cause}: ${pairs.join(", ")}`)
}

/** The score as lines of text: how many pairs were judged, the precision with what the owner's rule makes of it, and the recall. */
function scoreText(provider: Provider, asked: readonly Asked[], model: string | undefined): string {
  const { score } = scored(asked)
  const recall =
    score.recall === null ? "none, no pair supersedes" : `${hundredths(score.correct, score.gold)}, ${score.correct} of ${score.gold}`
  return [
    `the verdict between two decisions on the pairs written by hand, asked of ${provider}: ${score.judged} of ${asked.length} pairs judged`,
    `  precision ${precisionText(score, model)}`,
    `  recall ${recall}`,
    ""
  ].join("\n")
}

/** The precision and what the rule makes of it: at or above the floor the verdict stays on its model, below it it moves to the deep one. */
function precisionText(score: VerdictScore, model: string | undefined): string {
  if (score.precision === null) return `none, no pair was kept as superseding: ${MOVES}`
  const measured = `${hundredths(score.correct, score.supersedes)}, ${score.correct} of ${score.supersedes}`
  // A pair was kept as superseding, so its reply was recorded, and the recording's first line names the model.
  if (verdictStays(score) && model !== undefined) return `${measured}: the verdict stays on ${model}`
  return `${measured}, below ${VERDICT_PRECISION_FLOOR}: ${MOVES}`
}

// Cut to two places, never rounded up: a precision just below the floor never reads as the floor.
function hundredths(part: number, whole: number): string {
  return (Math.floor((part * 100) / whole) / 100).toFixed(2)
}
