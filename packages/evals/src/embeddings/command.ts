import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { parseArgs } from "node:util"
import { type Core, startCore, type StartCoreOptions } from "@kuroko/core"
import { connectCore } from "@kuroko/core/client"
import type { Clock } from "@kuroko/core/clock"
import { type Client, type MethodResult, RpcError, SETTINGS } from "@kuroko/protocol"
import { isParseFailure } from "../bench/command"
import { latency } from "../bench/search"
import type { EvalHost } from "../cli"

/** The command's name on `pnpm eval`. */
export const TIME_EMBEDDINGS = "time-embeddings"
/** How long no request is made before a cold call: a request 25 s or more after the last was measured at up to 870 ms. */
export const COLD_GAP_MS = 25_000
export const DEFAULT_COLD_CALLS = 20
export const DEFAULT_WARM_CALLS = 50
/** The length the vectors are cut to, as the catalog's embedding model has it. */
export const EMBEDDING_DIMENSIONS = 512
/** Made-up questions of the kind a meeting asks, embedded in turn. */
export const QUESTIONS: readonly string[] = [
  "Who owns the billing migration now?",
  "When is the checkout rewrite due?",
  "What did we decide about the coupon field?",
  "Which build fixed the card form retry?",
  "Who is on call for the receipts service this week?",
  "Is the hotel network timeout still open?",
  "What is blocking the export of invoices?",
  "Who reviewed the rounding change?",
  "When did the receipts move to the new template?",
  "What does the release note say about refunds?"
]

export interface EmbeddingTimesOptions {
  model: string
  cold: number
  warm: number
}

/** A core the command asks, and how it is let go: its own, or a test's. */
export interface TimingCore {
  client: Client
  stop(): Promise<void>
}

type Embedded = MethodResult<"dev.embedQuestion">

const KEY_VARIABLE = "OPENAI_API_KEY"
const CLIENT_NAME = "kuroko-eval"
const MOST_COLD_CALLS = 100
const MOST_WARM_CALLS = 500
const FLAGS = { cold: { type: "string" }, warm: { type: "string" } } as const
const EXIT_OK = 0
const EXIT_REFUSED = 1
const EXIT_USAGE = 2

/** Reads `<model> [--cold <n>] [--warm <n>]`, or returns undefined when they cannot be understood. */
export function parseEmbeddingTimesArgs(args: string[]): EmbeddingTimesOptions | undefined {
  const flags = flagsOf(args)
  if (flags === undefined) return undefined
  const [model, ...surplus] = flags.positionals
  if (model === undefined || surplus.length > 0 || !isEmbeddingModel(model)) return undefined
  const cold = countOf(flags.values.cold, { lowest: 0, highest: MOST_COLD_CALLS, otherwise: DEFAULT_COLD_CALLS })
  const warm = countOf(flags.values.warm, { lowest: 1, highest: MOST_WARM_CALLS, otherwise: DEFAULT_WARM_CALLS })
  return cold === undefined || warm === undefined ? undefined : { model, cold, warm }
}

/** The flags and the model of a command line, or undefined when the argument parser cannot read them. */
function flagsOf(args: string[]) {
  try {
    return parseArgs({ args, options: FLAGS, strict: true, allowPositionals: true })
  } catch (err) {
    if (isParseFailure(err)) return undefined
    throw err
  }
}

/** Whether the embedding model's setting takes the name by its own rule: the command sets the model as it is given. */
function isEmbeddingModel(model: string): boolean {
  return SETTINGS["models.embedding"].schema.safeParse({ provider: "openai", model, dimensions: EMBEDDING_DIMENSIONS }).success
}

/** The count a flag gives, written plainly and from `lowest` to `highest`; `otherwise` when none is given, undefined for any other. */
function countOf(given: string | undefined, { lowest, highest, otherwise }: { lowest: number; highest: number; otherwise: number }) {
  if (given === undefined) return otherwise
  const count = /^(0|[1-9]\d*)$/.test(given) ? Number(given) : Number.NaN
  return count >= lowest && count <= highest ? count : undefined
}

/**
 * Starts a core that serves the development methods on a new folder under the system's temporary one, and connects to it;
 * `stop` closes the connection, stops the core and removes the folder. A test replaces the platform and the adapters.
 */
export async function ownTimingCore(replaced?: Pick<StartCoreOptions, "platform" | "adapters">): Promise<TimingCore & { home: string }> {
  // A short name, since the socket's path inside the folder may be 103 bytes at most, under the real path the system reports.
  const home = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), "kk-time-"))
  const remove = (): void => fs.rmSync(home, { recursive: true, force: true })
  let core: Core | undefined
  try {
    core = await startCore({ home, devMethods: true, ...replaced })
    const client = await connectCore({ socketPath: core.socketPath, client: CLIENT_NAME })
    return { client, home, stop: stopper(core, client, remove) }
  } catch (err) {
    try {
      await core?.stop()
    } finally {
      remove()
    }
    throw err
  }
}

function stopper(core: Core, client: Client, remove: () => void): () => Promise<void> {
  return async () => {
    client.close()
    try {
      await core.stop()
      await client.closed
    } finally {
      remove()
    }
  }
}

/** Times the calls, prints what they took and resolves to the exit status: 0; 1 when the core refused a call; 2 when no key is set. */
export async function runEmbeddingTimes(
  options: EmbeddingTimesOptions,
  host: EvalHost,
  seams: { clock: Clock; startCore(): Promise<TimingCore> }
): Promise<number> {
  // Read as a core reads a key of its environment: with the white space around it dropped.
  const key = host.env?.[KEY_VARIABLE]?.trim() ?? ""
  if (key === "") {
    host.stderr.write(`set ${KEY_VARIABLE} to the key to time the model on\n`)
    return EXIT_USAGE
  }
  const core = await seams.startCore()
  try {
    const { client } = core
    try {
      await client.call("secrets.set", { name: "openai.apiKey", value: key })
      const embedding = { provider: "openai", model: options.model, dimensions: EMBEDDING_DIMENSIONS } as const
      await client.call("settings.set", { changes: { "models.embedding": embedding } })
    } catch (err) {
      if (!(err instanceof RpcError)) throw err
      host.stderr.write(`the core refused the setting: ${err.message}\n`)
      return EXIT_REFUSED
    }
    try {
      host.stdout.write(summary(await timedPhases(client, seams.clock, options)))
      return EXIT_OK
    } catch (err) {
      if (!(err instanceof RpcError)) throw err
      host.stderr.write(`the call failed: ${err.code}: ${err.message}\n`)
      return EXIT_REFUSED
    }
  } finally {
    await core.stop()
  }
}

/** What the core answered to each call, by phase; a call it refuses ends the run there, with its RpcError. */
async function timedPhases(client: Client, clock: Clock, { cold, warm }: EmbeddingTimesOptions) {
  const coldAnswers = await answersTo(client, questionsFor(cold), () => clock.sleep(COLD_GAP_MS))
  // Counted in neither phase: a call after a long wait pays for a new connection, which the warm calls then find open.
  const opening = await answersTo(client, questionsFor(1))
  const warmAnswers = await answersTo(client, questionsFor(warm))
  return { cold: coldAnswers, opening, warm: warmAnswers }
}

/** The questions of a phase of so many calls: the ten in turn, and again from the first after the tenth. */
function questionsFor(calls: number): string[] {
  return Array.from({ length: Math.ceil(calls / QUESTIONS.length) }, () => QUESTIONS)
    .flat()
    .slice(0, calls)
}

/** Has the core embed each question in one try, one after the other, each once `wait` is over when there is one. */
async function answersTo(client: Client, questions: string[], wait?: () => Promise<void>): Promise<Embedded[]> {
  const answers: Embedded[] = []
  for (const text of questions) {
    await wait?.()
    answers.push(await client.call("dev.embedQuestion", { text }))
  }
  return answers
}

/** The lines the command prints: what the core embedded with, and a line for each phase. */
function summary({ cold, opening, warm }: { cold: Embedded[]; opening: Embedded[]; warm: Embedded[] }): string {
  // Named from the answers, so that what is printed is what was timed, the model and the length of its vectors.
  const models = new Set([...cold, ...opening, ...warm].map(({ model, dimensions }) => `${model} at ${dimensions} dimensions`))
  return [
    `${[...models].join(" and ")}, ${QUESTIONS.length} made-up questions; no reply is kept`,
    phaseLine(`cold, ${COLD_GAP_MS / 1_000} s apart`, cold),
    phaseLine("warm, back to back", warm),
    ""
  ].join("\n")
}

/** A phase's count of calls and, of their times, the median, the 95th percentile and the slowest, to two decimals. */
function phaseLine(label: string, answers: Embedded[]): string {
  const counted = `  ${label.padEnd(20)}${String(answers.length).padStart(4)} calls`
  if (answers.length === 0) return counted
  const times = answers.map(({ ms }) => ms)
  const { p50, p95 } = latency(times)
  return `${counted}   median ${p50.toFixed(2)} ms   95th percentile ${p95.toFixed(2)} ms   slowest ${Math.max(...times).toFixed(2)} ms`
}
