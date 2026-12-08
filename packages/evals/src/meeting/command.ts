import fs from "node:fs"
import path from "node:path"
import { withCore, type StartCoreOptions } from "@kuroko/core"
import {
  meetingCandidates,
  meetingChips,
  openStore,
  secretsFromEnv,
  type CandidateRecord,
  type ChipRecord,
  type Logger
} from "@kuroko/core/bench"
import type { Clock } from "@kuroko/core/clock"
import { tempHome } from "@kuroko/core/testing"
import type { Client } from "@kuroko/protocol"
import { z } from "zod"
import type { EvalHost } from "../cli"
import { readMeetingLabels, readRecordedMeeting, type MeetingLabel, type RecordedEvent } from "./labels"
import { classifierTimes, scoreChips, turnOutcomes, type ChipScore, type ClassifierTimes, type TurnOutcome } from "./score"

/** What `pnpm eval record-meeting` keeps, in packages/evals/results/meeting-chips-<provider>.json. */
export interface MeetingChipsResult {
  suite: "meeting-chips"
  /** The recording replayed, by its file's name without its extension. */
  meeting: string
  provider: "openai" | "anthropic"
  /**
   * The models the run's calls name, each once, in the order the recording of its replies first names them. Each is an object:
   * the formatter wants a list of plain texts on one line, which `JSON.stringify(result, null, 2)` does not write, and
   * `packages/evals/results/` is formatted.
   */
  models: { model: string }[]
  /** The chips the gates and guards showed, a chip for every candidate the rules made, and none. */
  scores: { shown: ChipScore; everyCandidate: ChipScore; never: ChipScore }
  classifier: ClassifierTimes
  perTurn: TurnOutcome[]
}

export interface MeetingSeams {
  workspaceDir: string
  meetingFile: string
  labelsFile: string
  recordingDir: string
  resultDir: string
  /** What a test starts the command's core with in place of the real seams and adapters. */
  core?: Pick<StartCoreOptions, "platform" | "adapters">
}

/** After the last event, how long the command waits for the last chips before it finishes the meeting. */
export const SETTLE_MS = 10_000

type Provider = MeetingChipsResult["provider"]

// In the order a key is looked for: the first of them whose key the environment holds is the one whose models are asked.
const PROVIDERS: readonly Provider[] = ["openai", "anthropic"]
// What the command reads of a recorded call: the model that was asked.
const RECORDED_SCHEMA = z.looseObject({ model: z.string() })
const CLIENT_NAME = "evals"
const NO_KEY = "no key to replay the meeting with: set OPENAI_API_KEY or ANTHROPIC_API_KEY"
// Every chip is opened as it appears and nothing is embedded, so the pause, a dismissed topic and search by meaning never act.
const WHAT_IT_IS = "each chip was opened as it appeared, and search read keywords alone: a look at gross failure, not a measure of rates"
const SILENT: Logger = { debug() {}, info() {}, warn() {}, error() {} }
const EXIT_KEPT = 0
const EXIT_NO_KEY = 1

/**
 * Replays the labelled meeting through a core of its own, with the key the environment holds and chips on, opening each chip as
 * it appears; prints what came of each way of choosing chips; keeps the replies and the result. Resolves to 0, or 1 with no key.
 */
export async function recordMeeting(host: EvalHost, seams: MeetingSeams): Promise<number> {
  const keys = secretsFromEnv(host.env)
  const [held] = PROVIDERS.flatMap((provider) => {
    const key = keys[`${provider}.apiKey`]
    return key === undefined ? [] : [{ provider, key }]
  })
  if (held === undefined) {
    host.stderr.write(`${NO_KEY}\n`)
    return EXIT_NO_KEY
  }
  // Read before the core starts: a meeting that its labels do not fit is refused before any model is asked.
  const events = readRecordedMeeting(seams.meetingFile)
  const labels = readMeetingLabels(seams.labelsFile, events)
  const recorded: string[] = []
  const { candidates, chips } = await onOwnCore(seams, held, events, recorded)
  const appeared = new Set(chips.flatMap(({ candidateId, chipMs }) => (chipMs === null ? [] : [candidateId])))
  const shown = new Set(candidates.flatMap(({ id, turnEndMs }) => (appeared.has(id) ? [turnEndMs] : [])))
  const result: MeetingChipsResult = {
    suite: "meeting-chips",
    meeting: path.basename(seams.meetingFile, path.extname(seams.meetingFile)),
    provider: held.provider,
    models: [...new Set(recorded.map((call) => RECORDED_SCHEMA.parse(JSON.parse(call)).model))].map((model) => ({ model })),
    scores: {
      shown: scoreChips(labels, shown),
      everyCandidate: scoreChips(labels, new Set(candidates.map(({ turnEndMs }) => turnEndMs))),
      never: scoreChips(labels, new Set())
    },
    classifier: classifierTimes(candidates),
    perTurn: turnOutcomes(labels, candidates, chips)
  }
  host.stdout.write(resultText(result, labels))
  const recordingFile = path.join(seams.recordingDir, `meeting-chips-${held.provider}.jsonl`)
  const resultFile = path.join(seams.resultDir, `meeting-chips-${held.provider}.json`)
  fs.mkdirSync(seams.recordingDir, { recursive: true })
  fs.writeFileSync(recordingFile, recorded.map((call) => `${call}\n`).join(""))
  fs.mkdirSync(seams.resultDir, { recursive: true })
  fs.writeFileSync(resultFile, `${JSON.stringify(result, null, 2)}\n`)
  host.stdout.write(`wrote ${recordingFile}\nwrote ${resultFile}\n`)
  return EXIT_KEPT
}

/**
 * Replays the meeting on a core of its own on a temporary data folder, which is gone when it ends, and reads what it stored of the
 * meeting's candidates once it has stopped. The core holds the workspace and the one provider's key, has chips on, and loads no
 * vector extension: it embeds nothing, and searches by keyword alone. Every call to a model is written to `recorded`.
 */
async function onOwnCore(
  { workspaceDir, core }: MeetingSeams,
  { provider, key }: { provider: Provider; key: string },
  events: readonly RecordedEvent[],
  recorded: string[]
): Promise<{ candidates: CandidateRecord[]; chips: ChipRecord[] }> {
  const temp = tempHome()
  try {
    const cassette = { record: (call: string) => void recorded.push(call) }
    const own = { home: temp.home, client: CLIENT_NAME, devMethods: true, vecExtensionPath: null, cassette, ...core }
    const { meetingId, clock } = await withCore(own, async (client, clock) => {
      await client.call("secrets.set", { name: `${provider}.apiKey`, value: key })
      await client.call("dev.seed", { path: workspaceDir })
      await client.call("settings.set", { changes: { "meeting.suggestions": "chips" } })
      return { meetingId: await replay(client, clock, events), clock }
    })
    const db = openStore({ paths: temp.paths, clock, logger: SILENT, vecExtensionPath: null })
    try {
      return { candidates: meetingCandidates(db, meetingId), chips: meetingChips(db, meetingId) }
    } finally {
      db.close()
    }
  } finally {
    temp.remove()
  }
}

/**
 * Plays the meeting through a session that takes transcript events and keeps its meeting, sending each event once the clock has
 * reached its time from the session's start, and opening each chip as it appears; finishes it `SETTLE_MS` after the last event,
 * and resolves to its id. A chip that could not be opened fails the replay, once the last chips have had their time.
 */
async function replay(client: Client, clock: Clock, events: readonly RecordedEvent[]): Promise<string> {
  const opens = new Map<string, Promise<void>>()
  let failed: { err: unknown } | undefined
  client.on("suggestion.state", ({ chip }) => {
    if (chip === null || opens.has(chip.answerId)) return
    // Not awaited here, so that the events go on in time: a failure is held, and thrown once the meeting has been played.
    const open = client.call("suggestion.open", { answerId: chip.answerId }).then(
      () => undefined,
      (err: unknown) => void (failed ??= { err })
    )
    opens.set(chip.answerId, open)
  })
  await client.subscribe(["suggestion.state"])
  const { meetingId } = await client.call("session.start", { keep: true, source: "transcript" })
  const began = clock.monotonic()
  for (const { atMs, event } of events) {
    const wait = atMs - (clock.monotonic() - began)
    if (wait > 0) await clock.sleep(wait)
    await client.call("session.transcriptEvent", event)
  }
  await clock.sleep(SETTLE_MS)
  await Promise.all(opens.values())
  if (failed !== undefined) throw failed.err
  await client.call("session.finish", {})
  return meetingId
}

/** The result as lines of text: what was replayed, what each way of choosing chips comes to, and how the classifier did. */
function resultText({ meeting, provider, scores, classifier }: MeetingChipsResult, labels: readonly MeetingLabel[]): string {
  const answerable = labels.filter(({ label }) => label === "answerable").length
  const row = (way: string, values: string): string => `  ${way.padEnd(17)}${values}`
  const scored = ({ chips, right, wrong, missed }: ChipScore): string => `chips ${chips}, right ${right}, wrong ${wrong}, missed ${missed}`
  const { asked, judged, late, failed, medianMs, slowestMs } = classifier
  const times = medianMs === null || slowestMs === null ? "no time" : `middle ${medianMs} ms, slowest ${slowestMs} ms`
  const replayed = `the labelled meeting ${meeting}, replayed with suggestions on and asked of ${provider}`
  return [
    `${replayed}: ${labels.length} turns of the other side, ${answerable} answerable`,
    row("shown", scored(scores.shown)),
    row("every candidate", scored(scores.everyCandidate)),
    row("never", scored(scores.never)),
    row("the classifier", `asked ${asked}, judged ${judged}, late ${late}, failed ${failed}, ${times}`),
    `  ${WHAT_IT_IS}`,
    ""
  ].join("\n")
}
