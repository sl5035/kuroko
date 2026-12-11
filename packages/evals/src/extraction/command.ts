import fs from "node:fs"
import path from "node:path"
import { withCore, type StartCoreOptions } from "@kuroko/core"
import { secretsFromEnv } from "@kuroko/core/bench"
import type { Clock } from "@kuroko/core/clock"
import { tempHome } from "@kuroko/core/testing"
import { RpcError, type Client, type MethodResult } from "@kuroko/protocol"
import { z } from "zod"
import type { EvalHost } from "../cli"
import { MOST_ASKS } from "../lines/command"
import { workspaceFiles } from "../workspaces/emit"
import { extractionWorld, labelledUnits, type LabelledUnit } from "./labelled"
import { PRECISION_FLOOR, scoreExtraction, staysOnModel, type ExtractionScore } from "./score"

/** A reading of a unit that `dev.extractUnit` tells, from what passed the checks made in code to what each check dropped. */
type Reading = Omit<Extract<MethodResult<"dev.extractUnit">, { outcome: "read" }>, "outcome">

/** What `pnpm eval record-extraction` keeps, in packages/evals/results/extraction-<provider>.json. */
export interface ExtractionResult {
  suite: "extraction"
  workspace: string
  provider: "openai" | "anthropic"
  /** The model the recording's first line names. */
  model: string
  score: ExtractionScore
  /** Each labelled unit's reading, with how many statements its labels hold and how many of them the reading found. */
  perUnit: ({ id: string; gold: number; found: number } & Reading)[]
}

export interface ExtractionSeams {
  recordingDir: string
  resultDir: string
  /** The clock the run's core keeps, but for its calendar, which it reads in UTC on any Mac. */
  clock: Clock
  /** What a test starts the command's core with in place of the real seams and adapters. */
  core?: Pick<StartCoreOptions, "platform" | "adapters">
}

type Provider = ExtractionResult["provider"]

/** What came of putting a labelled unit to the extraction model: what the method told, or the message of the refusal its last ask got. */
interface Got {
  unit: LabelledUnit
  got: MethodResult<"dev.extractUnit"> | { rejected: string }
}

/** A unit as a run that records read it, with the kind of each failure its calls left in the recording. */
interface Asked extends Got {
  failures: string[]
}

// In the order a key is looked for: the first of them whose key the environment holds is the one whose model is asked.
const PROVIDERS: readonly Provider[] = ["openai", "anthropic"]
// What the command reads of a recorded call: the model that was asked, and how the call failed when it did.
const RECORDED_SCHEMA = z.looseObject({ model: z.string(), failure: z.looseObject({ failure: z.string() }).optional() })
// The codes `dev.extractUnit` refuses a provider's failure with: any other refusal is the core's, and stops the run.
const PROVIDER_FAILURES: ReadonlySet<string> = new Set(["provider_error", "rate_limited", "not_configured"])
const CLIENT_NAME = "evals"
// A line is sent with its day: read in one zone on every Mac, a recording's requests are the same wherever it is replayed.
const CALENDAR_ZONE = "UTC"
const NO_KEY = "no key to read the labelled units with: set OPENAI_API_KEY or ANTHROPIC_API_KEY"
const NOT_KEPT = "nothing was kept: a recording is kept only when every unit was read and no call failed"
const MOVES_UP = "the extraction role moves up a tier, to the provider's model of answers, with an effort that model takes"
// Made up: a replay reaches no provider, and its core needs a key only to give the extraction role to that provider's model.
const REPLAY_KEY = "made-up-key-of-a-replay"
const NO_ANSWER = "its recording holds no line for what the model is asked now, or the core failed, and the core's log says which"
// A replay reaches no provider, so a provider's failure is a call the breaker turned away once calls the recording lacks opened it.
const TURNED_AWAY =
  "the role's breaker turned its call away, left open by three calls in a row before it that its recording holds no line for"
// A recording answers a request by the hash of all of it, so whatever shapes a request is what a recording rests on.
const RESTS_ON = [
  "A recording rests on the extraction's instructions and schema, its cap of output tokens, the catalog's model and effort for the role,",
  "how units are cut and how a unit's lines, their days in UTC, its people, items and open facts are written, the labelled world,",
  "the order its units are read in, and, for the verdicts its readings ask, the verdict's instructions and schema, its cap of output",
  "tokens and its effort, and how a side of a pair is written."
].join(" ")
const WITHOUT_A_KEY = [
  "Without a key, remove the recording and its result in the same change",
  "and ask the owner to record again with `pnpm eval record-extraction`. Never edit a recording."
].join(" ")
const EXIT_KEPT = 0
const EXIT_NOT_KEPT = 1

/**
 * Puts every labelled unit to the extraction model of a core of its own, with the key the environment holds, and prints the score with
 * what the owner's rule makes of it. Keeps the replies and the score and resolves to 0, or to 1 when a unit was not read or a call failed.
 */
export async function recordExtraction(host: EvalHost, seams: ExtractionSeams): Promise<number> {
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
  const asked = await onOwnCore(seams, { record: (call) => void recorded.push(call) }, held, (client, accountId) =>
    askAll(client, accountId, recorded)
  )
  const calls = recorded.map((call) => RECORDED_SCHEMA.parse(JSON.parse(call)))
  const workspace = extractionWorld().name
  host.stdout.write(scoreText(workspace, provider, asked, calls[0]?.model))
  const faults = faultsOf(asked)
  if (faults.length > 0) {
    host.stderr.write(`${NOT_KEPT}\n${faults.map((fault) => `  ${fault}\n`).join("")}`)
    return EXIT_NOT_KEPT
  }
  // A recording that is kept has a line for each labelled unit, so it has a first.
  const [first] = z.tuple([RECORDED_SCHEMA], z.unknown()).parse(calls)
  const result: ExtractionResult = { suite: "extraction", workspace, provider, model: first.model, ...scored(asked) }
  const recordingFile = path.join(seams.recordingDir, `extraction-${provider}.jsonl`)
  const resultFile = path.join(seams.resultDir, `extraction-${provider}.json`)
  fs.mkdirSync(seams.recordingDir, { recursive: true })
  fs.writeFileSync(recordingFile, recorded.map((call) => `${call}\n`).join(""))
  fs.mkdirSync(seams.resultDir, { recursive: true })
  fs.writeFileSync(resultFile, `${JSON.stringify(result, null, 2)}\n`)
  host.stdout.write(`wrote ${recordingFile}\nwrote ${resultFile}\n`)
  return EXIT_KEPT
}

/**
 * Puts every labelled unit once to the extraction model of a core that answers from a recording made with a provider, and reaches none.
 * Rejects at the first unit the recording does not answer, or whose call the breaker turned away once the recording failed three in a row,
 * naming it and saying what a recording rests on and what to do without a key.
 */
export async function replayExtraction(
  recording: readonly string[],
  provider: Provider,
  seams: Pick<ExtractionSeams, "clock" | "core">
): Promise<Pick<ExtractionResult, "score" | "perUnit">> {
  const read = await onOwnCore(seams, { replay: recording }, { provider, key: REPLAY_KEY }, async (client, accountId) => {
    const answered: Got[] = []
    for (const unit of labelledUnits()) {
      const got = await extract(client, accountId, unit).catch((err: unknown) => stopAt(unit, err))
      answered.push({ unit, got })
    }
    return answered
  })
  return scored(read)
}

/**
 * Runs `use` against a core of its own on a temporary data folder, gone when it ends, holding the labelled world and one provider's key,
 * and resolves to what `use` came to. The core loads no vector extension: it embeds nothing, so every call reads a unit.
 */
async function onOwnCore<T>(
  { clock, core }: Pick<ExtractionSeams, "clock" | "core">,
  cassette: NonNullable<StartCoreOptions["cassette"]>,
  { provider, key }: { provider: Provider; key: string },
  use: (client: Client, accountId: string) => Promise<T>
): Promise<T> {
  const temp = tempHome()
  try {
    const world = extractionWorld()
    // An account is named after the folder it is loaded from, so the folder is named after the world.
    const workspaceDir = path.join(temp.home, world.name)
    fs.mkdirSync(workspaceDir)
    for (const [name, text] of Object.entries(workspaceFiles(world))) fs.writeFileSync(path.join(workspaceDir, name), text)
    const platform = { ...core?.platform, clock: inCalendarZone(clock) }
    const own = { home: temp.home, client: CLIENT_NAME, devMethods: true, vecExtensionPath: null, cassette, ...core, platform }
    return await withCore(own, async (client) => {
      await client.call("secrets.set", { name: `${provider}.apiKey`, value: key })
      const { accountId } = await client.call("dev.seed", { path: workspaceDir })
      return use(client, accountId)
    })
  } finally {
    temp.remove()
  }
}

/** The clock, whose calendar is read in UTC whatever the Mac's zone. */
function inCalendarZone(clock: Clock): Clock {
  return {
    now: () => clock.now(),
    monotonic: () => clock.monotonic(),
    setTimeout: (fn, ms) => clock.setTimeout(fn, ms),
    sleep: (ms, signal) => clock.sleep(ms, signal),
    turn: () => clock.turn(),
    timeZone: () => CALENDAR_ZONE
  }
}

/** Puts every labelled unit to the extraction model, in the units' order, and says of each what its calls left in `recorded`. */
async function askAll(client: Client, accountId: string, recorded: readonly string[]): Promise<Asked[]> {
  const asked: Asked[] = []
  for (const unit of labelledUnits()) {
    const from = recorded.length
    const got = await askUntilRead(client, accountId, unit, recorded)
    asked.push({ unit, got, failures: recorded.slice(from).flatMap(failureOf) })
  }
  return asked
}

/**
 * Puts a unit to the extraction model, and again while its call was cut before it left a reply: it came late, or an open breaker
 * turned it away. A call that left a line in `recorded` is never asked again: a replay would answer both with the first.
 */
async function askUntilRead(client: Client, accountId: string, unit: LabelledUnit, recorded: readonly string[]): Promise<Got["got"]> {
  for (let asks = 1; ; asks += 1) {
    const before = recorded.length
    const got = await extract(client, accountId, unit).catch((err: unknown) => rejectionOf(err))
    if (!("rejected" in got) || recorded.length > before || asks === MOST_ASKS) return got
  }
}

/** What the reading of a labelled unit comes to, on a core that holds the labelled world. */
async function extract(client: Client, accountId: string, unit: LabelledUnit): Promise<MethodResult<"dev.extractUnit">> {
  return client.call("dev.extractUnit", { accountId, ...unit.holds })
}

/** The message of a refusal of a provider's failure, which names no text; any other refusal is thrown on as it came. */
function rejectionOf(err: unknown): { rejected: string } {
  if (!(err instanceof RpcError) || !PROVIDER_FAILURES.has(err.code)) throw err
  return { rejected: err.message }
}

/**
 * Throws what a replay stops with at a unit whose reading failed. A call the recording has no line for is answered `internal`,
 * as any fault inside the core is, and one the breaker turned away `provider_error`: for these the error says what to do. Any other
 * refusal is thrown on as it came.
 */
function stopAt(unit: LabelledUnit, err: unknown): never {
  if (!(err instanceof RpcError) || (err.code !== "internal" && err.code !== "provider_error")) throw err
  const why = err.code === "internal" ? NO_ANSWER : TURNED_AWAY
  throw new Error(`the replay stopped at the unit ${unit.id}: ${why}. ${RESTS_ON} ${WITHOUT_A_KEY}`, { cause: err })
}

/** The units that were read, with their readings. */
function readOf(units: readonly Got[]): { unit: LabelledUnit; reading: Reading }[] {
  return units.flatMap(({ unit, got }) => {
    if ("rejected" in got || got.outcome !== "read") return []
    const { outcome: _outcome, ...reading } = got
    return [{ unit, reading }]
  })
}

/** What a result holds of the units that were read: their score, and what each reading came to. */
function scored(units: readonly Got[]): Pick<ExtractionResult, "score" | "perUnit"> {
  const read = readOf(units).map(({ unit, reading }) => ({ unit, reading, passed: reading.passed }))
  return {
    score: scoreExtraction(read),
    perUnit: read.map((one) => ({ id: one.unit.id, gold: one.unit.gold.length, found: scoreExtraction([one]).found, ...one.reading }))
  }
}

/** The kind of failure a recorded call holds, and none for a call that was answered. */
function failureOf(call: string): string[] {
  const { failure } = RECORDED_SCHEMA.parse(JSON.parse(call))
  return failure === undefined ? [] : [failure.failure]
}

/**
 * What keeps a run from being kept, a sentence for each cause with its units. The score is read against every unit, so each needs a
 * reading, and a call that failed is replayed otherwise than it ran: failures can open a breaker.
 */
function faultsOf(asked: readonly Asked[]): string[] {
  const unread = asked.flatMap(({ unit, got }) => {
    if ("rejected" in got) return [`${unit.id} (${got.rejected})`]
    return got.outcome === "read" ? [] : [`${unit.id} (${got.outcome}: ${got.why})`]
  })
  const failed = asked.flatMap(({ unit, failures }) => (failures.length === 0 ? [] : [`${unit.id} (${failures.join(", ")})`]))
  const causes: [cause: string, units: string[]][] = [
    ["not read", unread],
    ["a call that failed", failed]
  ]
  return causes.filter(([, units]) => units.length > 0).map(([cause, units]) => `${cause}: ${units.join(", ")}`)
}

/** The score as lines of text: how many units were read, the precision with what the owner's rule makes of it, and the recall. */
function scoreText(workspace: string, provider: Provider, asked: readonly Asked[], model: string | undefined): string {
  const { score } = scored(asked)
  const recall =
    score.recall === null ? "none, nothing labelled" : `${hundredths(score.found, score.gold)}, ${score.found} of ${score.gold}`
  return [
    `extraction on the units of the ${workspace} workspace, asked of ${provider}: ${score.units} of ${asked.length} units read`,
    `  precision ${precisionText(score, model)}`,
    `  recall ${recall}`,
    ""
  ].join("\n")
}

/** The precision and what the rule makes of it: at or above the floor the model stays, below it the role moves up a tier. */
function precisionText(score: ExtractionScore, model: string | undefined): string {
  if (score.precision === null) return `none, nothing passed: ${MOVES_UP}`
  const measured = `${hundredths(score.correct, score.passed)}, ${score.correct} of ${score.passed}`
  // A statement passed, so its unit's reply was recorded, and the recording's first line names the model.
  if (staysOnModel(score) && model !== undefined) return `${measured}: extraction stays on ${model}`
  return `${measured}, below ${PRECISION_FLOOR}: ${MOVES_UP}`
}

// Cut to two places, never rounded up: a precision just below the floor never reads as the floor.
function hundredths(part: number, whole: number): string {
  return (Math.floor((part * 100) / whole) / 100).toFixed(2)
}
