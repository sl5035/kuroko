import fs from "node:fs"
import path from "node:path"
import {
  confirming,
  createTestPlatform,
  FakeClock,
  ScriptedLlm,
  type LogRecord,
  type MemoryLogger,
  type ReplyStep
} from "@kuroko/core/testing"
import { describe, expect, test, vi } from "vitest"
import { z } from "zod"
import { run, SMALL_WORKSPACE_DIR } from "../../src/cli"
import { RECORDINGS_DIR } from "../../src/lines/command"
import { recordMeeting, SETTLE_MS, type MeetingChipsResult, type MeetingSeams } from "../../src/meeting/command"
import { MEETING_LABEL_SCHEMA } from "../../src/meeting/labels"
import { RETRIEVAL_RESULT_DIR } from "../../src/retrieval/command"
import { SMALL_WORLD } from "../../src/workspaces/small"
import { fakeHost, only, ownTempFolder, plainLists } from "../support"

// A run starts a whole core, loads the workspace into it and replays a meeting on its clock: seconds on a busy machine.
vi.setConfig({ testTimeout: 120_000 })

/** A request as a stand-in was sent it. */
type Sent = ScriptedLlm["requests"][number]
type Provider = MeetingChipsResult["provider"]

/** What a test runs the command with, and watches it by: a stand-in for each provider, the clock they and the core share, its log. */
interface StandIns {
  openai: ScriptedLlm
  anthropic: ScriptedLlm
  seams: MeetingSeams
  clock: FakeClock
  log: MemoryLogger
}

/** What a test watches of a run as it goes: the moments the clock is to stop at on its way, and what it sees at each. */
interface Pace {
  stops?: readonly number[]
  watch?(atMs: number): void
}

// Made up, like every key in a test: it only makes the core take the stand-in for each model it asks.
const MADE_UP_KEY = "made-up-key-of-the-meeting"
// The sample workspace's own question about the owner, a suggestion put as a question, and an ask its records do not answer:
// each a candidate by the rules, of four words or more and a question mark.
const OWNER = "Who owns the billing migration now?"
const LUNCH = "Should we order lunch for the whole team?"
const ACCOUNT_MANAGER = "Who is the account manager at the payment processor?"
// What the stand-in of the classifier makes of each line, and how long it takes: the first and the last ask, the second does not.
const VERDICTS = new Map([
  [OWNER, { pauseMs: 300, verdict: { verdict: "ask", kind: "owner" } }],
  [LUNCH, { pauseMs: 500, verdict: { verdict: "no", kind: "other" } }],
  [ACCOUNT_MANAGER, { pauseMs: 700, verdict: { verdict: "ask", kind: "owner" } }]
])
// What the workspace's hand-over message says of the owner, and the line the stand-in's answer makes of it, which a check confirms.
const HAND_OVER = "Theo's got it from here"
const HEADLINE = "Theo's got the billing migration from Maya Okafor"
// The meeting of the test's own: each line of the other side, and its turn's end a tenth of a second after it was sent.
const MEETING = [
  { atMs: 2_000, kind: "final", channel: "system", text: OWNER, startMs: 200, endMs: 1_800 },
  { atMs: 2_100, kind: "turnEnd", channel: "system", text: "", startMs: 1_800, endMs: 1_800 },
  { atMs: 6_000, kind: "final", channel: "system", text: LUNCH, startMs: 4_200, endMs: 5_800 },
  { atMs: 6_100, kind: "turnEnd", channel: "system", text: "", startMs: 5_800, endMs: 5_800 },
  { atMs: 10_000, kind: "final", channel: "system", text: ACCOUNT_MANAGER, startMs: 8_200, endMs: 9_800 },
  { atMs: 10_100, kind: "turnEnd", channel: "system", text: "", startMs: 9_800, endMs: 9_800 }
]
const LABELS = [
  { turnEndMs: 1_800, label: "answerable", question: "owner", kind: "owner" },
  { turnEndMs: 5_800, label: "not_an_ask" },
  { turnEndMs: 9_800, label: "unanswerable", question: "account-manager", kind: "owner" }
]
const NO_KEY = "no key to replay the meeting with: set OPENAI_API_KEY or ANTHROPIC_API_KEY\n"
const COUNT_SCHEMA = z.int().nonnegative()
const MS_SCHEMA = z.int().nonnegative().nullable()
const SCORE_SCHEMA = z.strictObject({ chips: COUNT_SCHEMA, right: COUNT_SCHEMA, wrong: COUNT_SCHEMA, missed: COUNT_SCHEMA })
// The result's shape and nothing more, which a kept result has to parse as: written out here, and held to the type by the compiler.
const RESULT_SCHEMA: z.ZodType<MeetingChipsResult> = z.strictObject({
  suite: z.literal("meeting-chips"),
  meeting: z.string().min(1),
  provider: z.enum(["openai", "anthropic"]),
  models: z.array(z.strictObject({ model: z.string().min(1) })),
  scores: z.strictObject({ shown: SCORE_SCHEMA, everyCandidate: SCORE_SCHEMA, never: SCORE_SCHEMA }),
  classifier: z.strictObject({
    asked: COUNT_SCHEMA,
    judged: COUNT_SCHEMA,
    late: COUNT_SCHEMA,
    failed: COUNT_SCHEMA,
    medianMs: MS_SCHEMA,
    slowestMs: MS_SCHEMA
  }),
  perTurn: z.array(
    z.strictObject({
      turnEndMs: COUNT_SCHEMA,
      label: MEETING_LABEL_SCHEMA.shape.label,
      question: z.string().min(1).nullable(),
      verdict: z.enum(["ask", "no", "unfinished"]).nullable(),
      outcome: z.enum(["pending", "judged", "late", "failed", "rationed", "superseded", "stopped"]).nullable(),
      classifyMs: MS_SCHEMA,
      chip: z
        .enum([
          "budget",
          "capped",
          "paused",
          "topic",
          "off",
          "taken",
          "not_ready",
          "not_confirmed",
          "gap",
          "speaking",
          "ended",
          "opened",
          "dismissed",
          "expired",
          "replaced",
          "erased"
        ])
        .nullable(),
      chipMs: MS_SCHEMA
    })
  )
})

/** The line a request puts to the classifier, as it was heard; undefined for a request that is no classifier's. */
function heardIn(request: Sent): string | undefined {
  if (request.jsonSchema?.name !== "question_verdict") return undefined
  return /<heard>(.*)<\/heard>$/.exec(request.messages[0]?.text ?? "")?.[1]
}

/** The number of the excerpt of a message that holds these words. */
function excerptHolding(message: string, words: string): number {
  let excerpt: string | undefined
  for (const line of message.split("\n")) {
    excerpt = /^\[E(\d+)\]/.exec(line)?.[1] ?? excerpt
    if (excerpt !== undefined && line.includes(words)) return Number(excerpt)
  }
  throw new Error("the evidence holds no excerpt that says so")
}

/**
 * A stand-in's reply: the classifier's verdict on the line it is shown, or the answer to the question asked. Only the owner's
 * question is answered, by a line that cites what the hand-over said of the owner; any other is not recorded.
 */
function replyTo(request: Sent): ReplyStep[] {
  const message = request.messages[0]?.text ?? ""
  const heard = heardIn(request)
  if (heard !== undefined) {
    const judged = VERDICTS.get(heard)
    if (judged === undefined) throw new Error("the classifier was asked about a line the meeting does not hold")
    return [{ pauseMs: judged.pauseMs }, JSON.stringify(judged.verdict)]
  }
  return message.endsWith(`Question: ${OWNER}`) ? [`${HEADLINE} [E${excerptHolding(message, HAND_OVER)}]\n`] : ["NOT_RECORDED"]
}

/**
 * What a test runs the command with: a stand-in for each provider, answering as `replyTo` does and confirming every line it checks, a
 * clock set after the workspace's end, the meeting and its labels in a folder of the test's own, and two folders not made yet.
 */
function standIns(): StandIns {
  const clock = new FakeClock(Date.parse(SMALL_WORLD.end) + 1)
  const standIn = (name: Provider): ScriptedLlm => new ScriptedLlm({ clock, name }).replyAlways(replyTo).checkReplyAlways(confirming)
  const [openai, anthropic] = [standIn("openai"), standIn("anthropic")]
  const folder = ownTempFolder()
  const platform = createTestPlatform({ clock })
  const meetingFile = path.join(folder, "made-up-meeting.jsonl")
  const labelsFile = path.join(folder, "made-up-meeting.labels.json")
  fs.writeFileSync(meetingFile, MEETING.map((event) => `${JSON.stringify(event)}\n`).join(""))
  fs.writeFileSync(labelsFile, `${JSON.stringify(LABELS)}\n`)
  const seams: MeetingSeams = {
    workspaceDir: SMALL_WORKSPACE_DIR,
    meetingFile,
    labelsFile,
    recordingDir: path.join(folder, "recordings"),
    resultDir: path.join(folder, "results"),
    core: { platform, adapters: { openai: () => openai, anthropic: () => anthropic } }
  }
  return { openai, anthropic, seams, clock, log: platform.logger }
}

/**
 * Runs the command to its end on its core's clock: held until the session starts (loading takes no time on it), then moved 100 ms at a
 * time, or less to stop at each of `stops`, twenty event-loop turns before each; `watch` sees each moment from the start before it passes.
 */
async function paced(running: Promise<number>, { clock, log }: Pick<StandIns, "clock" | "log">, pace: Pace = {}): Promise<number> {
  const { stops = [], watch = () => {} } = pace
  const state = { over: false, started: false }
  // Followed with both handlers, so that a run that fails is not left unhandled while the clock moves: the caller gets it whole.
  void running.then(
    () => (state.over = true),
    () => (state.over = true)
  )
  while (!state.over) {
    for (let turn = 0; turn < 20; turn++) await clock.turn()
    if (state.started) {
      const at = clock.monotonic()
      watch(at)
      clock.advance(Math.min(at - (at % 100) + 100, ...stops.filter((stop) => stop > at)) - at)
    }
    // Looked at after the move, so that the session's start has reached the command too before the clock first moves.
    state.started ||= log.records.some(({ scope, event }) => scope === "live" && event === "started")
  }
  return running
}

type Folders = Pick<MeetingSeams, "recordingDir" | "resultDir">

/** Where a run keeps its two files for a provider. */
function filesOf({ recordingDir, resultDir }: Folders, provider: Provider): { recording: string; result: string } {
  return {
    recording: path.join(recordingDir, `meeting-chips-${provider}.jsonl`),
    result: path.join(resultDir, `meeting-chips-${provider}.json`)
  }
}

/** The calls a recording holds, in its order. */
function callsIn(file: string): Record<string, unknown>[] {
  return fs
    .readFileSync(file, "utf8")
    .split("\n")
    .filter((line) => line !== "")
    .map((line) => JSON.parse(line) as Record<string, unknown>)
}

/** Whether neither of a run's two folders was made. */
function keptNothing({ recordingDir, resultDir }: Folders): boolean {
  return !fs.existsSync(recordingDir) && !fs.existsSync(resultDir)
}

/** The names of the files a folder holds; none for a folder that is not there. */
function namesIn(folder: string): string[] {
  return fs.existsSync(folder) ? fs.readdirSync(folder) : []
}

/** The records of a scope's event in a log, by their fields. */
function logged(log: MemoryLogger, scope: string, event: string): LogRecord["fields"][] {
  return log.records.filter((record) => record.scope === scope && record.event === event).map(({ fields }) => fields)
}

describe("recordMeeting", () => {
  test("with no key in the environment says which two variables it reads and exits with 1: no core is started and nothing kept", async () => {
    const { openai, anthropic, seams, log } = standIns()
    const { host, stdout, stderr } = fakeHost()

    expect(await recordMeeting(host, seams)).toBe(1)

    expect({ stdout: stdout(), stderr: stderr() }).toEqual({ stdout: "", stderr: NO_KEY })
    expect([...openai.requests, ...anthropic.requests]).toEqual([])
    expect(keptNothing(seams)).toBe(true)
    // A core that starts says so in its log.
    expect(log.records).toEqual([])
  })

  test("replays the meeting with suggestions on and reports the chips shown beside a chip for every candidate and none, keeping the replies and the result", async () => {
    const { openai, anthropic, seams, ...watched } = standIns()
    const { host, stdout, stderr } = fakeHost({ OPENAI_API_KEY: MADE_UP_KEY })
    const { meetingFile, labelsFile, recordingDir, resultDir, core } = seams

    const status = run(["record-meeting"], host, SMALL_WORKSPACE_DIR, { meetingFile, labelsFile, recordingDir, resultDir, core })
    expect(await paced(status, watched)).toBe(0)

    const files = filesOf(seams, "openai")
    const recording = callsIn(files.recording)
    const written = fs.readFileSync(files.result, "utf8")
    const result = RESULT_SCHEMA.parse(JSON.parse(written))
    // One core, without search by meaning: it embeds nothing, so every call there is to record is the classifier's or an answer's.
    expect(logged(watched.log, "core", "ready").map(({ vectorSearch }) => vectorSearch)).toEqual([false])
    expect([...openai.embedRequests, ...anthropic.embedRequests, ...anthropic.requests]).toEqual([])
    expect(openai.requests.map(heardIn).filter((heard) => heard !== undefined)).toEqual([OWNER, LUNCH, ACCOUNT_MANAGER])
    expect(recording).toHaveLength(openai.requests.length)
    expect(new Set(recording.map(({ model }) => model))).toEqual(new Set(openai.requests.map(({ model }) => model)))
    expect(result).toEqual({
      suite: "meeting-chips",
      meeting: "made-up-meeting",
      provider: "openai",
      models: [...new Set(recording.map(({ model }) => model))].map((model) => ({ model })),
      scores: {
        shown: { chips: 1, right: 1, wrong: 0, missed: 0 },
        everyCandidate: { chips: 3, right: 1, wrong: 2, missed: 0 },
        never: { chips: 0, right: 0, wrong: 0, missed: 1 }
      },
      classifier: { asked: 3, judged: 3, late: 0, failed: 0, medianMs: 500, slowestMs: 700 },
      perTurn: [
        {
          turnEndMs: 1_800,
          label: "answerable",
          question: "owner",
          verdict: "ask",
          outcome: "judged",
          classifyMs: 300,
          chip: "opened",
          chipMs: expect.any(Number)
        },
        {
          turnEndMs: 5_800,
          label: "not_an_ask",
          question: null,
          verdict: "no",
          outcome: "judged",
          classifyMs: 500,
          chip: null,
          chipMs: null
        },
        {
          turnEndMs: 9_800,
          label: "unanswerable",
          question: "account-manager",
          verdict: "ask",
          outcome: "judged",
          classifyMs: 700,
          chip: "not_confirmed",
          chipMs: null
        }
      ]
    })
    expect(written).toBe(`${JSON.stringify(result, null, 2)}\n`)
    expect(plainLists(result, "result")).toEqual([])
    expect(stdout().split("\n")).toEqual([
      "the labelled meeting made-up-meeting, replayed with suggestions on and asked of openai: 3 turns of the other side, 1 answerable",
      "  shown            chips 1, right 1, wrong 0, missed 0",
      "  every candidate  chips 3, right 1, wrong 2, missed 0",
      "  never            chips 0, right 0, wrong 0, missed 1",
      "  the classifier   asked 3, judged 3, late 0, failed 0, middle 500 ms, slowest 700 ms",
      "  each chip was opened as it appeared, and search read keywords alone: a look at gross failure, not a measure of rates",
      `wrote ${files.recording}`,
      `wrote ${files.result}`,
      ""
    ])
    expect(stderr()).toBe("")
    watched.log.assertNoContent([OWNER, LUNCH, ACCOUNT_MANAGER, HAND_OVER, HEADLINE])
  })

  test("opens each chip as it appears: its answer is shown, and read cited once it has ended", async () => {
    const { seams, ...watched } = standIns()

    expect(await paced(recordMeeting(fakeHost({ OPENAI_API_KEY: MADE_UP_KEY }).host, seams), watched)).toBe(0)

    const coded = logged(watched.log, "live", "suggestion")
    const opened = only(coded.filter(({ chip }) => chip === "opened"))
    const ended = logged(watched.log, "answer", "timing").filter(({ answerId }) => answerId === opened.answerId)
    expect(coded.map(({ chip }) => chip)).toEqual(["opened", "not_confirmed"])
    expect(ended.map(({ trigger, outcome }) => ({ trigger, outcome }))).toEqual([{ trigger: "suggested", outcome: "cited" }])
  })

  test("throws what refused to open a chip once the meeting has played and settled, not before, and keeps nothing", async () => {
    const { openai, seams, ...watched } = standIns()
    // A core's fault as the chip is opened, after its answer was shown: the line that records it opened cannot be written.
    const opened = ({ scope, event, fields }: LogRecord): boolean => scope === "live" && event === "suggestion" && fields.chip === "opened"
    watched.log.failNext(opened, new Error("the log could not be written"))
    const { host, stdout, stderr } = fakeHost({ OPENAI_API_KEY: MADE_UP_KEY })
    const running = recordMeeting(host, seams)
    const state = { over: false }
    void running.catch(() => {
      state.over = true
    })
    const overAt = new Map<number, boolean>()

    const run = paced(running, watched, { stops: [20_099], watch: (at) => void overAt.set(at, state.over) })
    await expect(run).rejects.toThrow("suggestion.open failed inside the core")

    expect(logged(watched.log, "rpc", "handler_failed").map(({ method }) => method)).toEqual(["suggestion.open"])
    // The meeting was played to its end after the refusal, and the refusal thrown only once the 10,000 ms after it had passed.
    expect(openai.requests.map(heardIn).filter((heard) => heard !== undefined)).toEqual([OWNER, LUNCH, ACCOUNT_MANAGER])
    expect(overAt.get(20_099)).toBe(false)
    expect(keptNothing(seams)).toBe(true)
    expect({ stdout: stdout(), stderr: stderr() }).toEqual({ stdout: "", stderr: "" })
  })

  test("sends each event when the clock has reached its time, and finishes the meeting 10,000 ms after the last: not at 9,999", async () => {
    const { openai, seams, ...watched } = standIns()
    const seen = new Map<number, { asked: (string | undefined)[]; ended: boolean }>()
    const watch = (at: number): void => {
      const asked = openai.requests.filter((request) => heardIn(request) !== undefined).map(heardIn)
      seen.set(at, { asked, ended: logged(watched.log, "live", "ended").length > 0 })
    }
    const stops = [2_099, 6_099, 10_099, 20_099]

    expect(await paced(recordMeeting(fakeHost({ OPENAI_API_KEY: MADE_UP_KEY }).host, seams), watched, { stops, watch })).toBe(0)

    expect(SETTLE_MS).toBe(10_000)
    // Each turn's end is put to the classifier as it is sent, with its own line alone: that line had been sent, and no later one.
    expect([2_099, 2_100, 6_099, 6_100, 10_099, 10_100].map((at) => seen.get(at)?.asked)).toEqual([
      [],
      [OWNER],
      [OWNER],
      [OWNER, LUNCH],
      [OWNER, LUNCH],
      [OWNER, LUNCH, ACCOUNT_MANAGER]
    ])
    expect([20_099, 20_100].map((at) => seen.get(at)?.ended)).toEqual([false, true])
  })

  test.each([
    ["anthropic", { ANTHROPIC_API_KEY: MADE_UP_KEY }],
    ["openai", { ANTHROPIC_API_KEY: MADE_UP_KEY, OPENAI_API_KEY: MADE_UP_KEY }]
  ] as const)("asks %s, and names both files after it, when the environment holds %o", async (provider, env) => {
    const { seams, ...standIn } = standIns()

    expect(await paced(recordMeeting(fakeHost(env).host, seams), standIn)).toBe(0)

    const files = filesOf(seams, provider)
    const result = RESULT_SCHEMA.parse(JSON.parse(fs.readFileSync(files.result, "utf8")))
    expect({ openai: standIn.openai.requests.length > 0, anthropic: standIn.anthropic.requests.length > 0 }).toEqual({
      openai: false,
      anthropic: false,
      [provider]: true
    })
    expect([fs.readdirSync(seams.recordingDir), fs.readdirSync(seams.resultDir)]).toEqual([
      [path.basename(files.recording)],
      [path.basename(files.result)]
    ])
    expect(result.provider).toBe(provider)
  })
})

describe("a kept result of the labelled meeting", () => {
  // None is kept until the owner has recorded the meeting with a key; nothing replays its recording, which pnpm check could not.
  test("in the repository parses as the result's shape, and is kept with the recording of its replies", () => {
    const results = namesIn(RETRIEVAL_RESULT_DIR).filter((name) => name.startsWith("meeting-chips-"))
    const recordings = namesIn(RECORDINGS_DIR).filter((name) => name.startsWith("meeting-chips-"))
    const kept = (names: string[], extension: RegExp): string[] => names.map((name) => name.replace(extension, "")).sort()

    for (const name of results) RESULT_SCHEMA.parse(JSON.parse(fs.readFileSync(path.join(RETRIEVAL_RESULT_DIR, name), "utf8")))

    expect(kept(results, /\.json$/)).toEqual(kept(recordings, /\.jsonl$/))
  })
})

describe("pnpm eval record-meeting", () => {
  // A value of blanks counts as unset, as it does for the core that the `kuroko` command line starts, and so does another provider's key.
  test("reads its key from the environment of its process: with none there it exits with 1 and says which variables to set", async () => {
    const folder = ownTempFolder()
    const [recordingDir, resultDir] = [path.join(folder, "recordings"), path.join(folder, "results")]
    const { host, stdout, stderr } = fakeHost({ OPENAI_API_KEY: " ", DEEPGRAM_API_KEY: MADE_UP_KEY })
    // Read only by a run that took a key all the same, which the stand-ins then keep from reaching a provider.
    const { core } = standIns().seams

    expect(await run(["record-meeting"], host, SMALL_WORKSPACE_DIR, { recordingDir, resultDir, core })).toBe(1)

    expect({ stdout: stdout(), stderr: stderr() }).toEqual({ stdout: "", stderr: NO_KEY })
    expect(fs.readdirSync(folder)).toEqual([])
  })
})
