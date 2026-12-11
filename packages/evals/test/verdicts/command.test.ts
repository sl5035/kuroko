import fs from "node:fs"
import path from "node:path"
import { ProviderError } from "@kuroko/core/bench"
import { createTestPlatform, FakeClock, ScriptedLlm, type ReplyStep } from "@kuroko/core/testing"
import type { DecisionVerdict } from "@kuroko/protocol"
import { describe, expect, test } from "vitest"
import { run, SMALL_WORKSPACE_DIR } from "../../src/cli"
import { MOST_ASKS } from "../../src/lines/command"
import { recordVerdicts, replayVerdicts, type VerdictResult, type VerdictSeams } from "../../src/verdicts/command"
import { LABELLED_PAIRS, type LabelledPair } from "../../src/verdicts/pairs"
import { scoreVerdicts } from "../../src/verdicts/score"
import { fakeHost, ownTempFolder, plainLists } from "../support"

type Provider = VerdictResult["provider"]
type Folders = Pick<VerdictSeams, "recordingDir" | "resultDir">
/** What gives each pair the verdict its scripted reply says. */
type Judge = (pair: LabelledPair) => DecisionVerdict

// Made up, like every key in a test: it only makes the core take the stand-in for the model that gives the verdict.
const MADE_UP_KEY = "made-up-key-of-the-verdict"
const NO_KEY = "no key to judge the pairs of decisions with: set OPENAI_API_KEY or ANTHROPIC_API_KEY\n"
const NOT_KEPT = "nothing was kept: a recording is kept only when every pair was judged and no call failed\n"
const MOVES = "the verdict moves to the deep model, answer.deep"
const RESTS_ON = [
  "A recording rests on the verdict's instructions and schema, its cap of output tokens and its effort, the catalog's model for the role,",
  "how a side of a pair is written, and the pairs."
].join(" ")
const WITHOUT_A_KEY = [
  "Without a key, remove the recording and its result in the same change",
  "and ask the owner to record again with `pnpm eval record-verdicts`. Never edit a recording."
].join(" ")
const PAIRS = LABELLED_PAIRS.length
const SUPERSEDING = LABELLED_PAIRS.filter(({ gold }) => gold === "supersedes")
const CONFLICTING = LABELLED_PAIRS.filter(({ gold }) => gold === "conflicts")
// The pair whose calls a test makes fail, come late or go unread.
const TROUBLED = "release-train-moved"
const CUT: ReplyStep[] = [{ fail: new ProviderError("openai", "cancelled") }]
const AS_GOLD: Judge = (pair) => pair.gold

/** Supersedes for the pairs given, and compatible for every other. */
function superseding(pairs: readonly LabelledPair[]): Judge {
  return (pair) => (pairs.includes(pair) ? "supersedes" : "compatible")
}

/** A reply that gives a pair a verdict and quotes each of its lines whole, so that both quotes stand. */
function judging(pair: LabelledPair, verdict: DecisionVerdict): ReplyStep[] {
  const { older, newer } = pair.params
  return [JSON.stringify({ new_quote: newer.line, old_quote: older.line, basis: "Made up for the test.", verdict })]
}

/**
 * Scripts the reply to each call a stand-in is asked for the labelled pairs, in their order: those `byPair` names get its replies, one
 * for each call, and every other pair one reply with the verdict `judge` gives it.
 */
function scripting(standIn: ScriptedLlm, judge: Judge, byPair: Record<string, ReplyStep[][]> = {}): void {
  for (const pair of LABELLED_PAIRS) for (const reply of byPair[pair.id] ?? [judging(pair, judge(pair))]) standIn.verdictReply(reply)
}

/** What a test runs the command with in place of the providers: a stand-in for each, and two folders that do not exist yet. */
function standIns() {
  const clock = new FakeClock()
  const [openai, anthropic] = [new ScriptedLlm({ clock, name: "openai" }), new ScriptedLlm({ clock, name: "anthropic" })]
  const folder = ownTempFolder()
  const platform = createTestPlatform({ clock })
  const seams: VerdictSeams = {
    recordingDir: path.join(folder, "recordings"),
    resultDir: path.join(folder, "results"),
    core: { platform, adapters: { openai: () => openai, anthropic: () => anthropic } }
  }
  return { openai, anthropic, seams, log: platform.logger }
}

/** Stand-ins that fail any call made to them: a replay reaches no provider. */
function unreachable() {
  const made = standIns()
  for (const standIn of [made.openai, made.anthropic]) {
    standIn.verdictReplyAlways(() => {
      throw new Error("a stand-in that was to be asked nothing was asked for a verdict")
    })
  }
  return made
}

/** Where a run keeps its two files for a provider. */
function filesOf({ recordingDir, resultDir }: Folders, provider: Provider): { recording: string; result: string } {
  return { recording: path.join(recordingDir, `verdict-${provider}.jsonl`), result: path.join(resultDir, `verdict-${provider}.json`) }
}

/** The lines of a recording, in its order. */
function linesOf(file: string): string[] {
  return fs
    .readFileSync(file, "utf8")
    .split("\n")
    .filter((line) => line !== "")
}

function resultIn(file: string): VerdictResult {
  return JSON.parse(fs.readFileSync(file, "utf8")) as VerdictResult
}

/** Whether neither of a run's two folders was made. */
function keptNothing({ recordingDir, resultDir }: Folders): boolean {
  return !fs.existsSync(recordingDir) && !fs.existsSync(resultDir)
}

/** Records a run that is kept, in which 19 of the 20 pairs given supersedes are right, and resolves to the two files it kept. */
async function keptRun(): Promise<{ recording: string; result: string }> {
  const { openai, seams } = standIns()
  scripting(openai, superseding([...SUPERSEDING.slice(0, 19), ...CONFLICTING.slice(0, 1)]))
  expect(await recordVerdicts(fakeHost({ OPENAI_API_KEY: MADE_UP_KEY }).host, seams)).toBe(0)
  return filesOf(seams, "openai")
}

describe("recordVerdicts", () => {
  test("with no key in the environment says which two variables to set and exits with 1: no core is started and no folder made", async () => {
    const { openai, anthropic, seams, log } = standIns()
    const { host, stdout, stderr } = fakeHost()

    expect(await recordVerdicts(host, seams)).toBe(1)

    expect({ stdout: stdout(), stderr: stderr() }).toEqual({ stdout: "", stderr: NO_KEY })
    expect([...openai.verdictRequests, ...anthropic.verdictRequests]).toEqual([])
    expect(keptNothing(seams)).toBe(true)
    // A core that starts says so in its log.
    expect(log.records).toEqual([])
  })

  test("puts each labelled pair to the verdict once, in the pairs' order, and keeps the replies and their score in two files", async () => {
    const { openai, anthropic, seams, log } = standIns()
    scripting(openai, AS_GOLD)
    const { host, stdout, stderr } = fakeHost({ OPENAI_API_KEY: MADE_UP_KEY })

    expect(await recordVerdicts(host, seams)).toBe(0)

    const files = filesOf(seams, "openai")
    const recording = linesOf(files.recording).map((line) => JSON.parse(line) as Record<string, unknown>)
    const written = fs.readFileSync(files.result, "utf8")
    const result = JSON.parse(written) as VerdictResult
    const model = openai.verdictRequests[0]?.model
    const sent = openai.verdictRequests.map((request) => request.messages[0]?.text)
    // Each request puts its pair's older line before the newer, which ends the material.
    expect(sent).toEqual(LABELLED_PAIRS.map(({ params }) => expect.stringContaining(`${params.older.line}\nNEW, written on`)))
    expect(sent).toEqual(LABELLED_PAIRS.map(({ params }) => expect.stringContaining(`${params.newer.line}\n</material>`)))
    expect([...openai.requests, ...openai.extractRequests, ...anthropic.requests, ...anthropic.verdictRequests]).toEqual([])
    // One core, without search by meaning: it embeds nothing, so the only calls there are to record are the verdicts.
    expect(log.records.filter(({ event }) => event === "ready").map(({ fields }) => fields.vectorSearch)).toEqual([false])
    expect([...openai.embedRequests, ...anthropic.embedRequests]).toEqual([])
    expect(recording.map((call) => [call.kind, call.model, "failure" in call])).toEqual(
      Array.from({ length: PAIRS }, () => ["stream", model, false])
    )
    const judged = LABELLED_PAIRS.map((pair) => ({ pair, outcome: { outcome: "judged" as const, verdict: pair.gold, quotesFound: true } }))
    expect(result).toEqual({
      suite: "verdict",
      provider: "openai",
      model,
      score: scoreVerdicts(judged),
      perPair: judged.map(({ pair, outcome }) => ({ id: pair.id, outcome }))
    })
    expect(result.score).toMatchObject({
      pairs: PAIRS,
      judged: PAIRS,
      supersedes: SUPERSEDING.length,
      correct: SUPERSEDING.length,
      gold: SUPERSEDING.length,
      precision: 1,
      recall: 1
    })
    expect(written).toBe(`${JSON.stringify(result, null, 2)}\n`)
    expect(plainLists(result, "result")).toEqual([])
    const gold = SUPERSEDING.length
    expect(stdout().split("\n")).toEqual([
      `the verdict between two decisions on the pairs written by hand, asked of openai: ${PAIRS} of ${PAIRS} pairs judged`,
      `  precision 1.00, ${gold} of ${gold}: the verdict stays on ${model}`,
      `  recall 1.00, ${gold} of ${gold}`,
      `wrote ${files.recording}`,
      `wrote ${files.result}`,
      ""
    ])
    expect(stderr()).toBe("")
  })

  test("says that the verdict stays on its model at a precision of 0.95, 19 of 20 kept as superseding", async () => {
    const { openai, seams } = standIns()
    scripting(openai, superseding([...SUPERSEDING.slice(0, 19), ...CONFLICTING.slice(0, 1)]))
    const { host, stdout, stderr } = fakeHost({ OPENAI_API_KEY: MADE_UP_KEY })

    expect(await recordVerdicts(host, seams)).toBe(0)

    expect(stdout().split("\n").slice(1, 3)).toEqual([
      `  precision 0.95, 19 of 20: the verdict stays on ${openai.verdictRequests[0]?.model}`,
      expect.stringMatching(/^ {2}recall 0\.\d\d, 19 of \d+$/)
    ])
    expect(resultIn(filesOf(seams, "openai").result).score).toMatchObject({ supersedes: 20, correct: 19, precision: 0.95 })
    expect(stderr()).toBe("")
  })

  test("says that the verdict moves to the deep model at a precision of 18 of 19, cut to 0.94, and keeps the run all the same", async () => {
    const { openai, seams } = standIns()
    scripting(openai, superseding([...SUPERSEDING.slice(0, 18), ...CONFLICTING.slice(0, 1)]))
    const { host, stdout, stderr } = fakeHost({ OPENAI_API_KEY: MADE_UP_KEY })

    expect(await recordVerdicts(host, seams)).toBe(0)

    expect(stdout().split("\n")[1]).toBe(`  precision 0.94, 18 of 19, below 0.95: ${MOVES}`)
    expect(resultIn(filesOf(seams, "openai").result).score).toMatchObject({ supersedes: 19, correct: 18 })
    expect(linesOf(filesOf(seams, "openai").recording)).toHaveLength(PAIRS)
    expect(stderr()).toBe("")
  })

  test("says that the verdict moves to the deep model when no pair was kept as superseding, here as no quote stood", async () => {
    const { openai, seams } = standIns()
    const { host, stdout, stderr } = fakeHost({ OPENAI_API_KEY: MADE_UP_KEY })

    // Unscripted, the stand-in answers compatible with empty quotes.
    expect(await recordVerdicts(host, seams)).toBe(0)

    expect(openai.verdictRequests).toHaveLength(PAIRS)
    expect(stdout().split("\n").slice(1, 3)).toEqual([
      `  precision none, no pair was kept as superseding: ${MOVES}`,
      `  recall 0.00, 0 of ${SUPERSEDING.length}`
    ])
    expect(resultIn(filesOf(seams, "openai").result).perPair[0]).toEqual({
      id: LABELLED_PAIRS[0]?.id,
      outcome: { outcome: "judged", verdict: "compatible", quotesFound: false }
    })
    expect(stderr()).toBe("")
  })

  test("asks a pair again when its call was cut before it left a reply: after 2 such calls the third judges it", async () => {
    const { openai, seams } = standIns()
    const troubled = LABELLED_PAIRS.find(({ id }) => id === TROUBLED)
    if (troubled === undefined) throw new Error(`no labelled pair is ${TROUBLED}`)
    scripting(openai, AS_GOLD, { [TROUBLED]: [CUT, CUT, judging(troubled, troubled.gold)] })
    const { host, stdout, stderr } = fakeHost({ OPENAI_API_KEY: MADE_UP_KEY })

    expect(await recordVerdicts(host, seams)).toBe(0)

    expect(MOST_ASKS).toBe(3)
    expect(openai.verdictRequests).toHaveLength(PAIRS + 2)
    expect(linesOf(filesOf(seams, "openai").recording)).toHaveLength(PAIRS)
    expect(resultIn(filesOf(seams, "openai").result).perPair.find(({ id }) => id === TROUBLED)?.outcome).toEqual({
      outcome: "judged",
      verdict: troubled.gold,
      quotesFound: true
    })
    expect(stdout().split("\n")[0]).toBe(
      `the verdict between two decisions on the pairs written by hand, asked of openai: ${PAIRS} of ${PAIRS} pairs judged`
    )
    expect(stderr()).toBe("")
  })

  test("asks a pair 3 times at most: after 3 calls that were cut it names the pair, exits with 1 and keeps nothing", async () => {
    const { openai, seams } = standIns()
    scripting(openai, AS_GOLD, { [TROUBLED]: [CUT, CUT, CUT] })
    const { host, stdout, stderr } = fakeHost({ OPENAI_API_KEY: MADE_UP_KEY })

    expect(await recordVerdicts(host, seams)).toBe(1)

    expect(openai.verdictRequests).toHaveLength(PAIRS + 2)
    expect(stderr()).toBe(`${NOT_KEPT}  not judged: ${TROUBLED} (openai call failed: cancelled)\n`)
    expect(stdout().split("\n")[0]).toBe(
      `the verdict between two decisions on the pairs written by hand, asked of openai: ${PAIRS - 1} of ${PAIRS} pairs judged`
    )
    expect(stdout()).not.toContain("wrote")
    expect(keptNothing(seams)).toBe(true)
  })

  // Its failure is a line of the recording: asked again, the pair would have two, and a replay would answer both with the first.
  test("asks a pair 1 time when the provider failed its call: it names the pair and the failure, exits with 1 and keeps nothing", async () => {
    const { openai, seams } = standIns()
    // Longer than a retry waits, so the core does not try it again either.
    scripting(openai, AS_GOLD, { [TROUBLED]: [[{ fail: new ProviderError("openai", "rate_limited", undefined, 30_000) }]] })
    const { host, stderr } = fakeHost({ OPENAI_API_KEY: MADE_UP_KEY })

    expect(await recordVerdicts(host, seams)).toBe(1)

    expect(openai.verdictRequests).toHaveLength(PAIRS)
    expect(stderr()).toBe(
      `${NOT_KEPT}  not judged: ${TROUBLED} (openai call failed: rate_limited)\n  a call that failed: ${TROUBLED} (rate_limited)\n`
    )
    expect(keptNothing(seams)).toBe(true)
  })

  test("keeps nothing of a run in which the provider refused a pair: the pair went unanswered, and its call failed", async () => {
    const { openai, seams } = standIns()
    scripting(openai, AS_GOLD, { [TROUBLED]: [[{ fail: new ProviderError("openai", "refused", 400) }]] })
    const { host, stderr } = fakeHost({ OPENAI_API_KEY: MADE_UP_KEY })

    expect(await recordVerdicts(host, seams)).toBe(1)

    expect(openai.verdictRequests).toHaveLength(PAIRS)
    expect(stderr()).toBe(`${NOT_KEPT}  not judged: ${TROUBLED} (unanswered: refused)\n  a call that failed: ${TROUBLED} (refused)\n`)
    expect(keptNothing(seams)).toBe(true)
  })

  test("keeps nothing of a run in which a reply gave nothing code could read, though no call failed", async () => {
    const { openai, seams } = standIns()
    scripting(openai, AS_GOLD, { [TROUBLED]: [["not a reply under the schema"]] })
    const { host, stderr } = fakeHost({ OPENAI_API_KEY: MADE_UP_KEY })

    expect(await recordVerdicts(host, seams)).toBe(1)

    expect(openai.verdictRequests).toHaveLength(PAIRS)
    expect(stderr()).toBe(`${NOT_KEPT}  not judged: ${TROUBLED} (unanswered: unreadable)\n`)
    expect(keptNothing(seams)).toBe(true)
  })

  test("stops at a refusal that is the core's own and not a provider's, and keeps nothing", async () => {
    const { openai, seams } = standIns()
    openai.verdictReplyAlways(() => {
      throw new Error("made up")
    })

    await expect(recordVerdicts(fakeHost({ OPENAI_API_KEY: MADE_UP_KEY }).host, seams)).rejects.toMatchObject({
      code: "internal",
      message: "dev.judgeDecisions failed inside the core"
    })

    expect(openai.verdictRequests).toHaveLength(1)
    expect(keptNothing(seams)).toBe(true)
  })

  test.each([
    ["anthropic", { ANTHROPIC_API_KEY: MADE_UP_KEY }],
    ["openai", { ANTHROPIC_API_KEY: MADE_UP_KEY, OPENAI_API_KEY: MADE_UP_KEY }]
  ] as const)("asks %s, and names both files after it, when the environment holds %o", async (provider, env) => {
    const { seams, ...standIn } = standIns()

    expect(await recordVerdicts(fakeHost(env).host, seams)).toBe(0)

    const files = filesOf(seams, provider)
    expect({ openai: standIn.openai.verdictRequests.length, anthropic: standIn.anthropic.verdictRequests.length }).toEqual({
      openai: 0,
      anthropic: 0,
      [provider]: PAIRS
    })
    expect([fs.readdirSync(seams.recordingDir), fs.readdirSync(seams.resultDir)]).toEqual([
      [path.basename(files.recording)],
      [path.basename(files.result)]
    ])
    expect(resultIn(files.result)).toMatchObject({ provider, model: standIn[provider].verdictRequests[0]?.model })
  })
})

describe("replayVerdicts", () => {
  test("gives the score and the pairs of the run its recording was made in, and asks no provider", async () => {
    const kept = await keptRun()
    const { score, perPair } = resultIn(kept.result)
    const { openai, anthropic, seams } = unreachable()

    const replayed = await replayVerdicts(linesOf(kept.recording), "openai", seams)

    expect(replayed).toEqual({ score, perPair })
    // No replay in which every pair came back compatible would give these.
    expect(replayed.score).toMatchObject({ supersedes: 20, correct: 19 })
    expect([...openai.verdictRequests, ...anthropic.verdictRequests]).toEqual([])
  })

  test("stops at the first pair its recording does not answer: it names the pair, and says what a recording rests on and what to do without a key", async () => {
    const kept = await keptRun()
    // The recording holds a line for each pair, in the pairs' order: here without the one that answers the troubled pair.
    const troubled = LABELLED_PAIRS.findIndex(({ id }) => id === TROUBLED)
    const lacking = linesOf(kept.recording).filter((_call, place) => place !== troubled)

    await expect(replayVerdicts(lacking, "openai", unreachable().seams)).rejects.toMatchObject({
      message: [
        `the replay stopped at the pair ${TROUBLED}:`,
        "its recording holds no line for what the model is asked now, or the core failed, and the core's log says which.",
        RESTS_ON,
        WITHOUT_A_KEY
      ].join(" "),
      cause: { code: "internal", message: "dev.judgeDecisions failed inside the core" }
    })
  })

  // Written once the owner has recorded with a key: until then the repository holds no recording, and a test that found none would pass.
  test.todo(
    "replays the owner's recording of the verdict on the pairs (packages/evals/recordings/verdict-<provider>.jsonl), once the owner has made one"
  )
})

describe("pnpm eval record-verdicts", () => {
  // A value of blanks counts as unset, as it does for the core that the `kuroko` command line starts, and so does another provider's key.
  test("reads its key from the environment of its process: with none there it exits with 1 and says which variables to set", async () => {
    const folder = ownTempFolder()
    const [recordingDir, resultDir] = [path.join(folder, "recordings"), path.join(folder, "results")]
    const { host, stdout, stderr } = fakeHost({ OPENAI_API_KEY: " ", DEEPGRAM_API_KEY: MADE_UP_KEY })
    // Read only by a run that took a key all the same, which the stand-ins then keep from reaching a provider.
    const { core } = standIns().seams

    expect(await run(["record-verdicts"], host, SMALL_WORKSPACE_DIR, { recordingDir, resultDir, core })).toBe(1)

    expect({ stdout: stdout(), stderr: stderr() }).toEqual({ stdout: "", stderr: NO_KEY })
    expect(fs.readdirSync(folder)).toEqual([])
  })

  // What `run` hands the command is read only by a run with a key: the stand-ins are what keeps such a run from a provider.
  test("loads no workspace, and keeps the recording in the one folder it names and the score in the other", async () => {
    const { seams, log } = standIns()
    const { recordingDir, resultDir, core } = seams
    const { host } = fakeHost({ OPENAI_API_KEY: MADE_UP_KEY })

    expect(await run(["record-verdicts"], host, SMALL_WORKSPACE_DIR, { recordingDir, resultDir, core })).toBe(0)

    expect([fs.readdirSync(recordingDir), fs.readdirSync(resultDir)]).toEqual([["verdict-openai.jsonl"], ["verdict-openai.json"]])
    expect(log.records.filter(({ event }) => event === "sync_finished")).toEqual([])
  })
})
