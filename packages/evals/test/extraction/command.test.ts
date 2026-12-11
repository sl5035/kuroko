import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { ProviderError } from "@kuroko/core/bench"
import { createTestPlatform, FakeClock, ScriptedLlm, type ReplyStep } from "@kuroko/core/testing"
import { describe, expect, onTestFinished, test, vi } from "vitest"
import { run, SMALL_WORKSPACE_DIR } from "../../src/cli"
import { recordExtraction, replayExtraction, type ExtractionResult, type ExtractionSeams } from "../../src/extraction/command"
import { extractionWorld, labelledUnits } from "../../src/extraction/labelled"
import { MOST_ASKS } from "../../src/lines/command"
import { fakeHost, ownTempFolder, plainLists } from "../support"

// A run starts a whole core, loads the labelled world into it and puts every labelled unit to its extraction model.
vi.setConfig({ testTimeout: 60_000 })

/** A request as a stand-in was sent it. */
type Sent = ScriptedLlm["extractRequests"][number]
/** What a stand-in makes of a request: the steps of its reply. */
type Reply = (request: Sent) => ReplyStep[]
type Provider = ExtractionResult["provider"]
type Folders = Pick<ExtractionSeams, "recordingDir" | "resultDir">

// Made up, like every key in a test: it only makes the core take the stand-in for the model that reads a unit.
const MADE_UP_KEY = "made-up-key-of-the-extraction"
const NO_STATEMENT: Reply = () => [JSON.stringify({ claims: [] })]
const NO_KEY = "no key to read the labelled units with: set OPENAI_API_KEY or ANTHROPIC_API_KEY\n"
const NOT_KEPT = "nothing was kept: a recording is kept only when every unit was read and no call failed\n"
const MOVES_UP = "the extraction role moves up a tier, to the provider's model of answers, with an effort that model takes"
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
const UNITS = labelledUnits()
const GOLD = UNITS.flatMap(({ gold }) => gold).length
// A decision on each line that settles one: nine said right. Line 2 of the thread is a guess, which settles nothing.
const NINE_OF_TEN: Record<string, number[]> = {
  "dual-write-longer": [1],
  "webhook-retries": [1, 2, 5, 6],
  design: [5, 7, 9, 11],
  "billing-sync-opening": [7]
}
// And line 4 of the thread, a suggestion, as a decision too.
const NINE_OF_ELEVEN: Record<string, number[]> = { ...NINE_OF_TEN, "webhook-retries": [1, 2, 4, 5, 6] }
// Every decision here is given one question, which the first unit's founds: each written one of the thread and of the design document then
// meets that one in force, whose words code cannot compare, and is put to the verdict, four a reading at most. The meeting's is spoken.
const VERDICTS = 8

/** The text of a line as a request writes it. */
function lineOf(request: Sent, line: number): string {
  const [, text] = new RegExp(`^\\[${line}\\] \\S+ \\S+ \\| .*? \\| (.*)$`, "m").exec(request.messages[0]?.text ?? "") ?? []
  if (text === undefined) throw new Error(`the request has no line ${line}`)
  return text
}

/** A reply that says each line is a decision on a question no item covers, in the line's own words. */
function decidingOn(lines: readonly number[]): Reply {
  return (request) => {
    const claims = lines.map((line) => {
      const text = lineOf(request, line)
      const empty = { basis: "", person: "", date_phrase: "", date_iso: "", since_phrase: "", since_iso: "", replaces: "" }
      return {
        line,
        quote: text,
        speech_act: "decides",
        subject: "new",
        new_topic: "What was settled",
        predicate: "decision",
        value: text,
        ...empty
      }
    })
    return [JSON.stringify({ claims })]
  }
}

/**
 * Scripts the reply to each call a stand-in is asked for the labelled units, in their order: those `byUnit` names get its replies, one
 * for each call, and every other unit one reply with no statement.
 */
function scripting(standIn: ScriptedLlm, byUnit: Record<string, Reply[]>): void {
  for (const unit of UNITS) for (const reply of byUnit[unit.id] ?? [NO_STATEMENT]) standIn.extractReply(reply)
}

/** Each unit's reply decides on the lines given for it. */
function deciding(lines: Record<string, number[]>): Record<string, Reply[]> {
  return Object.fromEntries(Object.entries(lines).map(([id, on]) => [id, [decidingOn(on)]]))
}

function failingWith(failure: ProviderError["failure"], retryAfterMs?: number): Reply {
  return () => [{ fail: new ProviderError("openai", failure, undefined, retryAfterMs) }]
}

/**
 * What a test runs the command with in place of the providers: a stand-in for each, a clock set after the labelled world's end on a Mac
 * in the zone given, and two folders that do not exist yet.
 */
function standIns(zone = "UTC") {
  const clock = new FakeClock(Date.parse(extractionWorld().end) + 1, zone)
  const [openai, anthropic] = [new ScriptedLlm({ clock, name: "openai" }), new ScriptedLlm({ clock, name: "anthropic" })]
  const folder = ownTempFolder()
  const platform = createTestPlatform({ clock })
  const seams: ExtractionSeams = {
    recordingDir: path.join(folder, "recordings"),
    resultDir: path.join(folder, "results"),
    clock,
    core: { platform, adapters: { openai: () => openai, anthropic: () => anthropic } }
  }
  return { openai, anthropic, seams, log: platform.logger }
}

/** Stand-ins that fail any call made to them: a replay reaches no provider. */
function unreachable() {
  const made = standIns()
  for (const standIn of [made.openai, made.anthropic]) {
    standIn.extractReplyAlways(() => {
      throw new Error("a stand-in that was to be asked nothing was asked to read a unit")
    })
  }
  return made
}

/** Where a run keeps its two files for a provider. */
function filesOf({ recordingDir, resultDir }: Folders, provider: Provider): { recording: string; result: string } {
  return { recording: path.join(recordingDir, `extraction-${provider}.jsonl`), result: path.join(resultDir, `extraction-${provider}.json`) }
}

/** The lines of a recording, in its order. */
function linesOf(file: string): string[] {
  return fs
    .readFileSync(file, "utf8")
    .split("\n")
    .filter((line) => line !== "")
}

function resultIn(file: string): ExtractionResult {
  return JSON.parse(fs.readFileSync(file, "utf8")) as ExtractionResult
}

/** Whether neither of a run's two folders was made. */
function keptNothing({ recordingDir, resultDir }: Folders): boolean {
  return !fs.existsSync(recordingDir) && !fs.existsSync(resultDir)
}

/** Records a run that is kept, in which nine of ten decisions are said right, and resolves to its seams and the two files it kept. */
async function keptRun(zone = "UTC"): Promise<{ seams: ExtractionSeams; recording: string; result: string }> {
  const { openai, seams } = standIns(zone)
  scripting(openai, deciding(NINE_OF_TEN))
  expect(await recordExtraction(fakeHost({ OPENAI_API_KEY: MADE_UP_KEY }).host, seams)).toBe(0)
  return { seams, ...filesOf(seams, "openai") }
}

/**
 * A folder of the test's own that the system gives as its temporary directory until the test ends, so that whatever is made
 * there meanwhile can be seen. Its name is short: a core's socket lies under it, and the path of a socket has little room.
 */
function ownTemporaryDirectory(): string {
  const folder = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), "t-"))
  vi.stubEnv("TMPDIR", folder)
  onTestFinished(() => {
    vi.unstubAllEnvs()
    fs.rmSync(folder, { recursive: true, force: true })
  })
  return folder
}

describe("recordExtraction", () => {
  test("with no key in the environment says which two variables to set and exits with 1: no core is started and no folder made", async () => {
    const { openai, anthropic, seams, log } = standIns()
    const { host, stdout, stderr } = fakeHost()

    expect(await recordExtraction(host, seams)).toBe(1)

    expect({ stdout: stdout(), stderr: stderr() }).toEqual({ stdout: "", stderr: NO_KEY })
    expect([...openai.extractRequests, ...anthropic.extractRequests]).toEqual([])
    expect(keptNothing(seams)).toBe(true)
    // A core that starts says so in its log.
    expect(log.records).toEqual([])
  })

  test("puts each labelled unit to the extraction model once, in the units' order, and keeps the replies and their score in two files", async () => {
    const { openai, anthropic, seams, log } = standIns()
    scripting(openai, deciding(NINE_OF_TEN))
    const { host, stdout, stderr } = fakeHost({ OPENAI_API_KEY: MADE_UP_KEY })

    expect(await recordExtraction(host, seams)).toBe(0)

    const files = filesOf(seams, "openai")
    const recording = linesOf(files.recording).map((line) => JSON.parse(line) as Record<string, unknown>)
    const written = fs.readFileSync(files.result, "utf8")
    const result = JSON.parse(written) as ExtractionResult
    const model = openai.extractRequests[0]?.model
    expect(openai.extractRequests).toHaveLength(UNITS.length)
    expect(openai.verdictRequests).toHaveLength(VERDICTS)
    expect([...openai.requests, ...anthropic.requests, ...anthropic.extractRequests, ...anthropic.verdictRequests]).toEqual([])
    // One core, without search by meaning: it embeds nothing, so the only calls there are to record are the readings and their verdicts.
    expect(log.records.filter(({ event }) => event === "ready").map(({ fields }) => fields.vectorSearch)).toEqual([false])
    expect([...openai.embedRequests, ...anthropic.embedRequests]).toEqual([])
    expect(recording.map((call) => [call.kind, call.model, "failure" in call])).toEqual(
      Array.from({ length: UNITS.length + VERDICTS }, () => ["stream", model, false])
    )
    expect(result).toEqual({
      suite: "extraction",
      workspace: "labelled",
      provider: "openai",
      model,
      score: { units: UNITS.length, passed: 10, correct: 9, gold: GOLD, found: 9, precision: 0.9, recall: 9 / GOLD },
      perUnit: UNITS.map((unit) => expect.objectContaining({ id: unit.id, gold: unit.gold.length }))
    })
    // A unit's reading is what `dev.extractUnit` told of it: the passed statements in their own words, and how many it found.
    const decided = result.perUnit.filter(({ passed }) => passed.length > 0)
    expect(decided.map(({ id, proposed, found, stored }) => ({ id, proposed, found, stored }))).toEqual([
      { id: "dual-write-longer", proposed: 1, found: 1, stored: 1 },
      { id: "webhook-retries", proposed: 4, found: 3, stored: 4 },
      { id: "design", proposed: 4, found: 4, stored: 4 },
      { id: "billing-sync-opening", proposed: 1, found: 1, stored: 1 }
    ])
    expect(decided.find(({ id }) => id === "webhook-retries")?.passed[3]).toEqual({
      line: 6,
      speechAct: "decides",
      subject: null,
      predicate: "decision",
      value: "Will do, Jonas. 3 it is, and I'll change the retry policy today."
    })
    expect(written).toBe(`${JSON.stringify(result, null, 2)}\n`)
    expect(plainLists(result, "result")).toEqual([])
    expect(stdout().split("\n")).toEqual([
      `extraction on the units of the labelled workspace, asked of openai: ${UNITS.length} of ${UNITS.length} units read`,
      `  precision 0.90, 9 of 10: extraction stays on ${model}`,
      expect.stringMatching(new RegExp(`^ {2}recall 0\\.\\d\\d, 9 of ${GOLD}$`)),
      `wrote ${files.recording}`,
      `wrote ${files.result}`,
      ""
    ])
    expect(stderr()).toBe("")
  })

  test("says that the extraction role moves up a tier when the precision is below 0.9, and keeps the run all the same", async () => {
    const { openai, seams } = standIns()
    scripting(openai, deciding(NINE_OF_ELEVEN))
    const { host, stdout, stderr } = fakeHost({ OPENAI_API_KEY: MADE_UP_KEY })

    expect(await recordExtraction(host, seams)).toBe(0)

    expect(stdout().split("\n")[1]).toBe(`  precision 0.81, 9 of 11, below 0.9: ${MOVES_UP}`)
    expect(resultIn(filesOf(seams, "openai").result).score).toMatchObject({ passed: 11, correct: 9 })
    expect(stderr()).toBe("")
  })

  test("says that the role moves up a tier when no statement passed, and that the reading found none of the labelled ones", async () => {
    const { seams } = standIns()
    const { host, stdout } = fakeHost({ OPENAI_API_KEY: MADE_UP_KEY })

    expect(await recordExtraction(host, seams)).toBe(0)

    expect(stdout().split("\n").slice(1, 3)).toEqual([`  precision none, nothing passed: ${MOVES_UP}`, `  recall 0.00, 0 of ${GOLD}`])
  })

  test("asks a unit again when its call was cut before it left a reply: after 2 such calls the third reads it", async () => {
    const { openai, seams } = standIns()
    const cut = failingWith("cancelled")
    scripting(openai, { ...deciding(NINE_OF_TEN), "webhook-retries": [cut, cut, decidingOn(NINE_OF_TEN["webhook-retries"] ?? [])] })
    const { host, stdout, stderr } = fakeHost({ OPENAI_API_KEY: MADE_UP_KEY })

    expect(await recordExtraction(host, seams)).toBe(0)

    expect(MOST_ASKS).toBe(3)
    expect(openai.extractRequests).toHaveLength(UNITS.length + 2)
    expect(linesOf(filesOf(seams, "openai").recording)).toHaveLength(UNITS.length + VERDICTS)
    expect(stdout().split("\n")[1]).toBe(`  precision 0.90, 9 of 10: extraction stays on ${openai.extractRequests[0]?.model}`)
    expect(stderr()).toBe("")
  })

  test("asks a unit 3 times at most: after 3 calls that were cut it names the unit, exits with 1 and keeps nothing", async () => {
    const { openai, seams } = standIns()
    const cut = failingWith("cancelled")
    scripting(openai, { "webhook-retries": [cut, cut, cut] })
    const { host, stdout, stderr } = fakeHost({ OPENAI_API_KEY: MADE_UP_KEY })

    expect(await recordExtraction(host, seams)).toBe(1)

    expect(openai.extractRequests).toHaveLength(UNITS.length + 2)
    expect(stderr()).toBe(`${NOT_KEPT}  not read: webhook-retries (openai call failed: cancelled)\n`)
    expect(stdout().split("\n")[0]).toBe(
      `extraction on the units of the labelled workspace, asked of openai: ${UNITS.length - 1} of ${UNITS.length} units read`
    )
    expect(stdout()).not.toContain("wrote")
    expect(keptNothing(seams)).toBe(true)
  })

  // Its failure is a line of the recording: asked again, the unit would have two, and a replay would answer both with the first.
  test("asks a unit 1 time when the provider failed its call: it names the unit and the failure, exits with 1 and keeps nothing", async () => {
    const { openai, seams } = standIns()
    // Longer than a retry waits, so the core does not try it again either.
    scripting(openai, { "webhook-retries": [failingWith("rate_limited", 30_000)] })
    const { host, stderr } = fakeHost({ OPENAI_API_KEY: MADE_UP_KEY })

    expect(await recordExtraction(host, seams)).toBe(1)

    expect(openai.extractRequests).toHaveLength(UNITS.length)
    expect(stderr()).toBe(
      `${NOT_KEPT}  not read: webhook-retries (openai call failed: rate_limited)\n  a call that failed: webhook-retries (rate_limited)\n`
    )
    expect(keptNothing(seams)).toBe(true)
  })

  test("keeps nothing of a run in which a reply gave nothing code could read, though no call failed", async () => {
    const { openai, seams } = standIns()
    scripting(openai, { design: [() => ["not a reply under the schema"]] })
    const { host, stderr } = fakeHost({ OPENAI_API_KEY: MADE_UP_KEY })

    expect(await recordExtraction(host, seams)).toBe(1)

    expect(openai.extractRequests).toHaveLength(UNITS.length)
    expect(stderr()).toBe(`${NOT_KEPT}  not read: design (unanswered: unreadable)\n`)
    expect(keptNothing(seams)).toBe(true)
  })

  test("runs its core on a data folder of its own under the temporary directory, which is gone once the run has ended, here by failing", async () => {
    const held: string[][] = []
    const { openai, seams } = standIns()
    openai.extractReplyAlways(() => {
      held.push(fs.readdirSync(temporary))
      throw new Error("made up")
    })
    const temporary = ownTemporaryDirectory()

    await expect(recordExtraction(fakeHost({ OPENAI_API_KEY: MADE_UP_KEY }).host, seams)).rejects.toThrow(
      "dev.extractUnit failed inside the core"
    )

    expect(held).toEqual([[expect.stringMatching(/^k-.{6}$/)]])
    expect(fs.readdirSync(temporary)).toEqual([])
  })

  test.each([
    ["anthropic", { ANTHROPIC_API_KEY: MADE_UP_KEY }],
    ["openai", { ANTHROPIC_API_KEY: MADE_UP_KEY, OPENAI_API_KEY: MADE_UP_KEY }]
  ] as const)("asks %s, and names both files after it, when the environment holds %o", async (provider, env) => {
    const { seams, ...standIn } = standIns()

    expect(await recordExtraction(fakeHost(env).host, seams)).toBe(0)

    const files = filesOf(seams, provider)
    expect({ openai: standIn.openai.extractRequests.length, anthropic: standIn.anthropic.extractRequests.length }).toEqual({
      openai: 0,
      anthropic: 0,
      [provider]: UNITS.length
    })
    expect([fs.readdirSync(seams.recordingDir), fs.readdirSync(seams.resultDir)]).toEqual([
      [path.basename(files.recording)],
      [path.basename(files.result)]
    ])
    expect(resultIn(files.result)).toMatchObject({ provider, model: standIn[provider].extractRequests[0]?.model })
  })

  test("dates each line in UTC whatever the zone of the Mac it runs on, so that its recording replays on a core in UTC", async () => {
    const kept = await keptRun("Pacific/Honolulu")
    const { score, perUnit } = resultIn(kept.result)

    // The kickoff, said at 09:45 UTC, is 23:45 the day before in Honolulu.
    expect(linesOf(kept.recording)).toHaveLength(UNITS.length + VERDICTS)
    expect(await replayExtraction(linesOf(kept.recording), "openai", unreachable().seams)).toEqual({ score, perUnit })
  })
})

describe("replayExtraction", () => {
  test("gives the score and the units of the run its recording was made in, and asks no provider", async () => {
    const kept = await keptRun()
    const { score, perUnit } = resultIn(kept.result)
    const { openai, anthropic, seams } = unreachable()

    const replayed = await replayExtraction(linesOf(kept.recording), "openai", seams)

    expect(replayed).toEqual({ score, perUnit })
    // No replay in which every unit came back with nothing would give these.
    expect(replayed.score).toMatchObject({ passed: 10, correct: 9 })
    expect([...openai.extractRequests, ...anthropic.extractRequests]).toEqual([])
  })

  test("stops at the first unit its recording does not answer: it names the unit, and says what a recording rests on and what to do without a key", async () => {
    const kept = await keptRun()
    // The recording without the line that answers the thread.
    const thread = UNITS.findIndex(({ id }) => id === "webhook-retries")
    const lacking = linesOf(kept.recording).filter((_call, place) => place !== thread)

    await expect(replayExtraction(lacking, "openai", unreachable().seams)).rejects.toMatchObject({
      message: [
        "the replay stopped at the unit webhook-retries:",
        "its recording holds no line for what the model is asked now, or the core failed, and the core's log says which.",
        RESTS_ON,
        WITHOUT_A_KEY
      ].join(" "),
      cause: { code: "internal", message: "dev.extractUnit failed inside the core" }
    })
  })

  test("gives the same score and units from a recording that lacks the line of a verdict: that decision goes to a topic of its own", async () => {
    const kept = await keptRun()
    const { score, perUnit } = resultIn(kept.result)
    const recording = linesOf(kept.recording)
    // The thread's reading asks the first verdict of the run, whose line follows its own.
    const verdict = UNITS.findIndex(({ id }) => id === "webhook-retries") + 1
    const { seams, log } = unreachable()

    expect(await replayExtraction(recording.toSpliced(verdict, 1), "openai", seams)).toEqual({ score, perUnit })

    expect(log.records.filter(({ event }) => event === "verdict_failed")).toHaveLength(1)
  })

  test("stops at the unit after a reading three of whose verdicts in a row its recording lacks, which leave the role's breaker open: it says so, what a recording rests on and what to do without a key", async () => {
    const kept = await keptRun()
    const recording = linesOf(kept.recording)
    // The thread's reading asks four verdicts: the three that find no line open the breaker, which turns the next unit's call away.
    const withoutVerdicts = recording.filter((call) => !call.includes("new_quote"))
    expect(recording.length - withoutVerdicts.length).toBe(VERDICTS)

    await expect(replayExtraction(withoutVerdicts, "openai", unreachable().seams)).rejects.toMatchObject({
      message: [
        "the replay stopped at the unit pull-request-merged:",
        "the role's breaker turned its call away, left open by three calls in a row before it that its recording holds no line for.",
        RESTS_ON,
        WITHOUT_A_KEY
      ].join(" "),
      cause: { code: "provider_error", message: "openai call failed: unavailable" }
    })
  })

  // Written once the owner has recorded with a key: until then the repository holds no recording, and a test that found none would pass.
  test.todo(
    "replays packages/evals/recordings/extraction-<provider>.jsonl, which the owner keeps with `pnpm eval record-extraction`, to the result kept beside it in packages/evals/results"
  )
})

describe("pnpm eval record-extraction", () => {
  // A value of blanks counts as unset, as it does for the core that the `kuroko` command line starts, and so does another provider's key.
  test("reads its key from the environment of its process: with none there it exits with 1 and says which variables to set", async () => {
    const folder = ownTempFolder()
    const [recordingDir, resultDir] = [path.join(folder, "recordings"), path.join(folder, "results")]
    const { host, stdout, stderr } = fakeHost({ OPENAI_API_KEY: " ", DEEPGRAM_API_KEY: MADE_UP_KEY })
    // Read only by a run that took a key all the same, which the stand-ins then keep from reaching a provider.
    const { clock, core } = standIns().seams

    expect(await run(["record-extraction"], host, SMALL_WORKSPACE_DIR, { recordingDir, resultDir, clock, core })).toBe(1)

    expect({ stdout: stdout(), stderr: stderr() }).toEqual({ stdout: "", stderr: NO_KEY })
    expect(fs.readdirSync(folder)).toEqual([])
  })

  // What `run` hands the command is read only by a run with a key: the stand-ins are what keeps such a run from a provider.
  test("loads the labelled world whatever workspace a test names, and keeps the recording in the one folder it names and the score in the other", async () => {
    const { seams, log } = standIns()
    const { recordingDir, resultDir, clock, core } = seams
    const { host } = fakeHost({ OPENAI_API_KEY: MADE_UP_KEY })

    expect(await run(["record-extraction"], host, SMALL_WORKSPACE_DIR, { recordingDir, resultDir, clock, core })).toBe(0)

    expect([fs.readdirSync(recordingDir), fs.readdirSync(resultDir)]).toEqual([["extraction-openai.jsonl"], ["extraction-openai.json"]])
    const loaded = log.records.filter(({ event }) => event === "sync_finished").map(({ fields }) => fields.accountId)
    expect(new Set(loaded)).toEqual(new Set(["fixture-labelled"]))
  })
})
