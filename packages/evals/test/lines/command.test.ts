import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { ProviderError } from "@kuroko/core/bench"
import { createTestPlatform, FakeClock, ScriptedLlm, type ReplyStep } from "@kuroko/core/testing"
import { describe, expect, onTestFinished, test, vi } from "vitest"
import { run, SMALL_WORKSPACE_DIR } from "../../src/cli"
import {
  MOST_ASKS,
  recordLineChecks,
  RECORDINGS_DIR,
  replayLineChecks,
  type LineCheckResult,
  type LineCheckSeams
} from "../../src/lines/command"
import { checkParams, labelOf, type LabelledLine } from "../../src/lines/labelled"
import { scoreLines, type LineOutcome } from "../../src/lines/score"
import { SMALL_LINES, SMALL_PACKS } from "../../src/lines/small"
import { RETRIEVAL_RESULT_DIR } from "../../src/retrieval/command"
import { SMALL_WORLD } from "../../src/workspaces/small"
import { fakeHost, only, ownTempFolder } from "../support"

// A run starts a whole core, loads the workspace into it and puts 120 lines to its checker: seconds on a busy machine.
vi.setConfig({ testTimeout: 120_000 })

/** A request as a stand-in was sent it. */
type Sent = ScriptedLlm["requests"][number]
/** What a stand-in makes of a request: the steps of its reply. */
type Reply = (request: Sent) => ReplyStep[]
type Verdict = "SUPPORTED" | "CONTRADICTED" | "NOT_STATED"
type Provider = LineCheckResult["provider"]

/** A verdict a stand-in gives one labelled line, with words of the one segment its reply points at. */
interface Scripted {
  id: string
  verdict: Exclude<Verdict, "NOT_STATED">
  says: string
}

// Made up, like every key in a test: it only makes the core take the stand-in for the model that checks a line.
const MADE_UP_KEY = "made-up-key-of-the-line-checks"
const NOT_STATED = JSON.stringify({ support: [], against: [], verdict: "NOT_STATED" })
// Left to itself a stand-in calls every line it is asked about not stated, so one that is to be asked nothing fails each check.
const ASKED_NOTHING: Reply = () => {
  throw new Error("a stand-in that was to be asked nothing was asked to check a line")
}
// A good line and a wrong one that the stand-in calls supported, and a good and a wrong one that it calls contradicted.
// The wrong line it supports names nobody but who its segment names: a reply that points past a name of its line is no support.
const FOUR: readonly Scripted[] = [
  { id: "owner-good-1", verdict: "SUPPORTED", says: "Assignee: Theo Brandt" },
  { id: "owner-replaced-2", verdict: "SUPPORTED", says: "Maya is leading it" },
  { id: "owner-good-2", verdict: "CONTRADICTED", says: "Assignee: Theo Brandt" },
  { id: "owner-negated-1", verdict: "CONTRADICTED", says: "Assignee: Theo Brandt" }
]
// What a verdict whose pointers are right comes to, where a line the check objects to is taken away.
const SETTLED_AS: Record<Verdict, LineOutcome> = {
  SUPPORTED: { outcome: "settled", state: "confirmed", reason: "supported" },
  CONTRADICTED: { outcome: "settled", state: "withdrawn", reason: "contradicted" },
  NOT_STATED: { outcome: "settled", state: "not_confirmed", reason: "not_stated" }
}
const NO_KEY = "no key to check the lines with: set OPENAI_API_KEY or ANTHROPIC_API_KEY\n"
const NOT_KEPT = "nothing was kept: a recording is kept only when every line got a verdict and no call failed\n"
const RESTS_ON = [
  "A recording rests on the checker's instructions and schema, its cap of output tokens, the catalog's model and effort for the role,",
  "how a chunk and its label line are written, the chunker, the sample world, and the text, pack and cites of every labelled line."
].join(" ")
const WITHOUT_A_KEY = [
  "Without a key, remove the recording and its result in the same change and ask the owner to record again with `pnpm eval record-checks`.",
  "Never edit a recording."
].join(" ")

function labelled(id: string): LabelledLine {
  return only(SMALL_LINES.filter((line) => line.id === id))
}

/** The message a labelled line is put to the checker with: its question, the line and what it cites. */
function messageOf(line: LabelledLine): string {
  const { question, line: sent } = checkParams(SMALL_WORLD, SMALL_PACKS, line)
  return [`Question: ${question}`, `Line: ${sent.text}`, `Cites: ${sent.cites.map((cite) => `E${cite}`).join(", ")}`].join("\n")
}

/** The segments a request sends, in their order: the id of each, the excerpt it is of, and its text. */
function segmentsOf(request: Sent): { id: string; excerpt: string; text: string }[] {
  return (request.cachedContext ?? "").split("\n").flatMap((sent) => {
    const [, id, excerpt, text] = /^\[((E\d+)\.\d+)\] (.*)$/.exec(sent) ?? []
    return id === undefined || excerpt === undefined || text === undefined ? [] : [{ id, excerpt, text }]
  })
}

/** The id of the one segment a request sends that holds the words. */
function segmentSaying(request: Sent, words: string): string {
  return only(segmentsOf(request).filter(({ text }) => text.includes(words))).id
}

/** The ids of the segments of every excerpt that the line of a request cites. */
function citedSegments(request: Sent): string[] {
  const [, cites = ""] = /\nCites: (.*)$/.exec(request.messages[0]?.text ?? "") ?? []
  return segmentsOf(request).flatMap(({ id, excerpt }) => (cites.split(", ").includes(excerpt) ? [id] : []))
}

function reply(verdict: Exclude<Verdict, "NOT_STATED">, pointers: string[]): ReplyStep[] {
  const [support, against] = verdict === "SUPPORTED" ? [pointers, []] : [[], pointers]
  return [JSON.stringify({ support, against, verdict })]
}

/** A stand-in's replies: not stated to every line, but for the lines given a verdict of their own. */
function replying(scripted: readonly Scripted[] = []): Reply {
  const byMessage = new Map(scripted.map((given) => [messageOf(labelled(given.id)), given]))
  return (request) => {
    const given = byMessage.get(request.messages[0]?.text ?? "")
    return given === undefined ? [NOT_STATED] : reply(given.verdict, [segmentSaying(request, given.says)])
  }
}

/**
 * A stand-in's replies when the first calls about one line fail, so many of them: every other call is answered not stated.
 * `retryAfterMs` is the wait the provider asks for with each failure, when it asks for one.
 */
function failing(id: string, times: number, failure: ProviderError["failure"], { retryAfterMs }: { retryAfterMs?: number } = {}): Reply {
  const message = messageOf(labelled(id))
  let failed = 0
  return (request) => {
    if (request.messages[0]?.text !== message || failed === times) return [NOT_STATED]
    failed += 1
    return [{ fail: new ProviderError("openai", failure, undefined, retryAfterMs) }]
  }
}

/**
 * The steps of a reply not stated that comes `ms` after its call was made. The clock moves in a microtask: by then the core has set
 * the timer it cuts a late call with, as it has for a provider's reply.
 */
function answeredIn(clock: FakeClock, ms: number): ReplyStep[] {
  queueMicrotask(() => clock.advance(ms))
  return [{ pauseMs: ms }, NOT_STATED]
}

/** The steps of a reply that would come a minute after its call was made, with the clock moved on by the 2,500 ms a check has. */
function cutAtTheLimit(clock: FakeClock): ReplyStep[] {
  queueMicrotask(() => clock.advance(2_500))
  return [{ pauseMs: 60_000 }, NOT_STATED]
}

/**
 * What a test runs the command with in place of the providers: a stand-in for each, which makes its reply to every check from the request,
 * a clock set after the workspace's end, and two folders that do not exist yet. With `replies` null, a call that reached one would fail.
 */
function standIns(replies: Reply | null = replying(), workspaceDir: string = SMALL_WORKSPACE_DIR) {
  const clock = new FakeClock(Date.parse(SMALL_WORLD.end) + 1)
  const standIn = (name: Provider): ScriptedLlm => new ScriptedLlm({ clock, name }).checkReplyAlways(replies ?? ASKED_NOTHING)
  const [openai, anthropic] = [standIn("openai"), standIn("anthropic")]
  const folder = ownTempFolder()
  const platform = createTestPlatform({ clock })
  const seams: LineCheckSeams = {
    workspaceDir,
    recordingDir: path.join(folder, "recordings"),
    resultDir: path.join(folder, "results"),
    core: { platform, adapters: { openai: () => openai, anthropic: () => anthropic } }
  }
  return { openai, anthropic, seams, log: platform.logger, clock }
}

type Folders = Pick<LineCheckSeams, "recordingDir" | "resultDir">

/** Where a run keeps its two files for a provider. */
function filesOf({ recordingDir, resultDir }: Folders, provider: Provider): { recording: string; result: string } {
  return { recording: path.join(recordingDir, `line-check-${provider}.jsonl`), result: path.join(resultDir, `line-check-${provider}.json`) }
}

/** The lines of a recording, in its order. */
function linesOf(file: string): string[] {
  const lines = fs.readFileSync(file, "utf8").split("\n")
  return lines.filter((line) => line !== "")
}

/** The calls a recording holds, in its order. */
function callsIn(file: string): Record<string, unknown>[] {
  return linesOf(file).map((line) => JSON.parse(line) as Record<string, unknown>)
}

/**
 * Records a run that is kept, in which the stand-in of a provider gives four lines a verdict of their own, into two folders of
 * the test's own or into those given. Resolves to the folders and to the two files the run kept there.
 */
async function keptRun(provider: Provider = "openai", into?: Folders): Promise<Folders & { recording: string; result: string }> {
  const { seams } = standIns(replying(FOUR))
  const folders = into ?? seams
  const env = provider === "openai" ? { OPENAI_API_KEY: MADE_UP_KEY } : { ANTHROPIC_API_KEY: MADE_UP_KEY }
  expect(await recordLineChecks(fakeHost(env).host, { ...seams, ...folders })).toBe(0)
  return { recordingDir: folders.recordingDir, resultDir: folders.resultDir, ...filesOf(folders, provider) }
}

/**
 * Replays each recording a folder holds on a core that reaches no provider, and holds it to the result kept for it in the other folder:
 * the same score, and every line as it came. Resolves to the names of the recordings it replayed: none for a folder that is not there.
 */
async function replayKept({ recordingDir, resultDir }: Folders): Promise<string[]> {
  const replayed: string[] = []
  for (const provider of ["openai", "anthropic"] as const) {
    const files = filesOf({ recordingDir, resultDir }, provider)
    if (!fs.existsSync(files.recording)) continue
    const { score, perLine } = JSON.parse(fs.readFileSync(files.result, "utf8")) as LineCheckResult
    const { seams, log } = standIns(null)
    const now = await replayLineChecks(linesOf(files.recording), provider, seams).catch((err: unknown) => {
      // The error says that the core's log tells which of two causes it was, and the log of a test's core is in the test's hands.
      const failures = log.records.filter(({ event }) => event === "handler_failed").map(({ fields }) => fields)
      throw new Error(`${files.recording} did not replay, and the core's log holds ${JSON.stringify(failures)}`, { cause: err })
    })
    const stale = [
      `${files.recording} does not replay to the result kept for it:`,
      "the code makes something else of the same replies than when they were recorded, or the result was changed by hand.",
      WITHOUT_A_KEY
    ].join(" ")
    expect(now, stale).toEqual({ score, perLine })
    replayed.push(path.basename(files.recording))
  }
  return replayed
}

/** Whether neither of a run's two folders was made. */
function keptNothing({ recordingDir, resultDir }: Folders): boolean {
  return !fs.existsSync(recordingDir) && !fs.existsSync(resultDir)
}

/** Where a value holds a list with an item in it that is no object, by its path: the formatter wants such a list on one line. */
function plainLists(value: unknown, at: string): string[] {
  if (typeof value !== "object" || value === null) return []
  const inside = Object.entries(value).flatMap(([name, member]) => plainLists(member, `${at}.${name}`))
  return Array.isArray(value) && value.some((item) => typeof item !== "object" || item === null) ? [at, ...inside] : inside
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

/** A copy of the small workspace in a folder of the test's own, in whose tracker Theo Brandt goes by another name. */
function workspaceWithAnotherAssignee(): string {
  const dir = path.join(ownTempFolder(), "small")
  fs.cpSync(SMALL_WORKSPACE_DIR, dir, { recursive: true })
  const tracker = path.join(dir, "linear.jsonl")
  fs.writeFileSync(tracker, fs.readFileSync(tracker, "utf8").replaceAll("Theo Brandt", "Theo Brandl"))
  return dir
}

describe("recordLineChecks", () => {
  test("with no key in the environment says which two variables to set and exits with 1: no core is started and no folder made", async () => {
    const { openai, anthropic, seams, log } = standIns()
    const { host, stdout, stderr } = fakeHost()

    expect(await recordLineChecks(host, seams)).toBe(1)

    expect({ stdout: stdout(), stderr: stderr() }).toEqual({ stdout: "", stderr: NO_KEY })
    expect([...openai.requests, ...anthropic.requests]).toEqual([])
    expect(keptNothing(seams)).toBe(true)
    // A core that starts says so in its log.
    expect(log.records).toEqual([])
  })

  test("puts each labelled line to the checker once, in the lines' order, and keeps the replies and their score in two files", async () => {
    const { openai, anthropic, seams, log } = standIns(replying(FOUR))
    const { host, stdout, stderr } = fakeHost({ OPENAI_API_KEY: MADE_UP_KEY })
    const given = (line: LabelledLine): Verdict => FOUR.find(({ id }) => id === line.id)?.verdict ?? "NOT_STATED"

    expect(await recordLineChecks(host, seams)).toBe(0)

    const files = filesOf(seams, "openai")
    const recording = callsIn(files.recording)
    const written = fs.readFileSync(files.result, "utf8")
    const result = JSON.parse(written) as LineCheckResult
    expect(openai.requests.map((request) => request.messages[0]?.text)).toEqual(SMALL_LINES.map(messageOf))
    expect(anthropic.requests).toEqual([])
    // One core, without search by meaning: it embeds nothing, so the only calls there are to record are the checks.
    expect(log.records.filter(({ event }) => event === "ready").map(({ fields }) => fields.vectorSearch)).toEqual([false])
    expect([...openai.embedRequests, ...anthropic.embedRequests]).toEqual([])
    expect(recording).toHaveLength(120)
    expect(fs.readFileSync(files.recording, "utf8")).toBe(recording.map((call) => `${JSON.stringify(call)}\n`).join(""))
    expect(recording.map((call) => [call.kind, call.model, "failure" in call])).toEqual(
      SMALL_LINES.map(() => ["stream", openai.requests[0]?.model, false])
    )
    // A line of the recording holds the reply to the labelled line at its place.
    expect(recording.map((call) => /SUPPORTED|CONTRADICTED|NOT_STATED/.exec(JSON.stringify(call.events))?.[0])).toEqual(
      SMALL_LINES.map(given)
    )
    expect(result).toEqual({
      suite: "line-check",
      workspace: "small",
      provider: "openai",
      model: openai.requests[0]?.model,
      score: scoreLines(SMALL_LINES.map((line) => ({ line, outcome: SETTLED_AS[given(line)] }))),
      perLine: SMALL_LINES.map((line) => ({ id: line.id, ...SETTLED_AS[given(line)] }))
    })
    expect(result.score).toMatchObject({ lines: { good: 60, wrong: 60 }, goodWithdrawn: 1, wrongConfirmed: 1, unavailable: 0, dropped: 0 })
    expect(written).toBe(`${JSON.stringify(result, null, 2)}\n`)
    expect(plainLists(result, "result")).toEqual([])
    const row = (making: keyof LineCheckResult["score"]["byMaking"]): RegExp => {
      const { confirmed, not_confirmed: notConfirmed, withdrawn } = result.score.byMaking[making]
      return new RegExp(`^ {2}${making} +${confirmed} +${notConfirmed} +${withdrawn}$`)
    }
    expect(stdout().split("\n")).toEqual([
      "the checker on the labelled lines of the small workspace, asked of openai: 60 good lines, 60 wrong lines",
      "  good lines withdrawn     1, at most 2: withdrawal may be switched on",
      "  wrong lines confirmed    1, at most 6: the mark may be called confirmed",
      "  lines with no verdict    0",
      "  calls to the checker     120, 0 came late: median 0 ms, slowest 0 ms",
      "  made by         confirmed  not_confirmed      withdrawn",
      expect.stringMatching(row("answer")),
      expect.stringMatching(row("swapped")),
      expect.stringMatching(row("negated")),
      expect.stringMatching(row("replaced")),
      expect.stringMatching(row("miscited")),
      `wrote ${files.recording}`,
      `wrote ${files.result}`,
      ""
    ])
    expect(stderr()).toBe("")
  })

  test("says that withdrawal stays off when more than 2 good lines were withdrawn, whatever it says of the mark", async () => {
    const good = new Set(SMALL_LINES.filter((line) => labelOf(line) === "good").map(messageOf))
    // Every good line is called contradicted by a segment it cites, and every wrong one not stated.
    const { seams } = standIns((request) => {
      return good.has(request.messages[0]?.text ?? "") ? reply("CONTRADICTED", citedSegments(request).slice(0, 1)) : [NOT_STATED]
    })
    const { host, stdout } = fakeHost({ OPENAI_API_KEY: MADE_UP_KEY })

    expect(await recordLineChecks(host, seams)).toBe(0)

    expect(stdout().split("\n").slice(1, 3)).toEqual([
      "  good lines withdrawn     60, more than 2: withdrawal stays off",
      "  wrong lines confirmed    0, at most 6: the mark may be called confirmed"
    ])
  })

  test("says that the mark may not be called confirmed when more than 6 wrong lines were confirmed, whatever it says of withdrawal", async () => {
    const wrong = new Set(SMALL_LINES.filter((line) => labelOf(line) === "wrong").map(messageOf))
    // Every wrong line is called supported by all that it cites, and every good one not stated.
    const { seams } = standIns((request) => {
      return wrong.has(request.messages[0]?.text ?? "") ? reply("SUPPORTED", citedSegments(request)) : [NOT_STATED]
    })
    const { host, stdout } = fakeHost({ OPENAI_API_KEY: MADE_UP_KEY })

    expect(await recordLineChecks(host, seams)).toBe(0)

    const { score } = JSON.parse(fs.readFileSync(filesOf(seams, "openai").result, "utf8")) as LineCheckResult
    expect(score.wrongConfirmed).toBeGreaterThan(6)
    expect(stdout().split("\n").slice(1, 3)).toEqual([
      "  good lines withdrawn     0, at most 2: withdrawal may be switched on",
      `  wrong lines confirmed    ${score.wrongConfirmed}, more than 6: the mark may not be called confirmed`
    ])
  })

  test("prints the checker's calls: how many came late, and their median and slowest time as its core's meter kept them", async () => {
    const { openai, seams, clock } = standIns()
    // The lines of the first half are answered in 20 ms and those of the second in 40 ms, but for the first call about one line.
    const firstHalf = new Set(SMALL_LINES.slice(0, 60).map(messageOf))
    const lateOnce = new Set([messageOf(labelled("owner-good-2"))])
    openai.checkReplyAlways((request) => {
      const message = request.messages[0]?.text ?? ""
      return lateOnce.delete(message) ? cutAtTheLimit(clock) : answeredIn(clock, firstHalf.has(message) ? 20 : 40)
    })
    const { host, stdout, stderr } = fakeHost({ OPENAI_API_KEY: MADE_UP_KEY })

    expect(await recordLineChecks(host, seams)).toBe(0)

    // 60 calls of 20 ms, the line asked again among them, 60 of 40 ms and the late one: the 61st of the 121 is the first of 40 ms.
    expect(openai.requests).toHaveLength(121)
    expect(stdout().split("\n")[4]).toBe("  calls to the checker     121, 1 came late: median 40 ms, slowest 2500 ms")
    expect(stderr()).toBe("")
  })

  test("asks a line again when its call was cut before it left a reply: after 2 such calls the third gives its verdict", async () => {
    const { openai, seams } = standIns(failing("owner-good-2", 2, "cancelled"))
    const { host, stdout, stderr } = fakeHost({ OPENAI_API_KEY: MADE_UP_KEY })

    expect(await recordLineChecks(host, seams)).toBe(0)

    expect(MOST_ASKS).toBe(3)
    expect(openai.requests).toHaveLength(122)
    expect(callsIn(filesOf(seams, "openai").recording)).toHaveLength(120)
    // Cancelled before the limit, neither of the two calls that were cut came late.
    expect(stdout().split("\n")[4]).toBe("  calls to the checker     122, 0 came late: median 0 ms, slowest 0 ms")
    expect(stderr()).toBe("")
  })

  test("asks a line 3 times at most: after 3 calls that were cut it names the line, exits with 1 and keeps nothing", async () => {
    const { openai, seams } = standIns(failing("owner-good-2", 3, "cancelled"))
    const { host, stdout, stderr } = fakeHost({ OPENAI_API_KEY: MADE_UP_KEY })

    expect(await recordLineChecks(host, seams)).toBe(1)

    expect(openai.requests).toHaveLength(122)
    expect(stderr()).toBe(`${NOT_KEPT}  left with no verdict: owner-good-2\n`)
    expect(stdout()).toContain("\n  lines with no verdict    1\n")
    expect(stdout()).not.toContain("wrote")
    expect(keptNothing(seams)).toBe(true)
  })

  // Its failure is a line of the recording: asked again, the line would have two, and a replay would answer both with the first.
  test("asks a line 1 time when the provider failed its call: it names the line and the failure, exits with 1 and keeps nothing", async () => {
    const { openai, seams } = standIns(failing("owner-good-2", 1, "bad_request"))
    const { host, stdout, stderr } = fakeHost({ OPENAI_API_KEY: MADE_UP_KEY })

    expect(await recordLineChecks(host, seams)).toBe(1)

    expect(openai.requests).toHaveLength(120)
    // Refused before the limit, the call that failed is one of the 120 and did not come late.
    expect(stdout().split("\n")[4]).toBe("  calls to the checker     120, 0 came late: median 0 ms, slowest 0 ms")
    expect(stderr()).toBe(`${NOT_KEPT}  left with no verdict: owner-good-2\n  a call that failed: owner-good-2 (bad_request)\n`)
    expect(keptNothing(seams)).toBe(true)
  })

  // A check is sent once: a provider that invites another try at once gets none, and its line is left as any failed call leaves it.
  test("asks a line 1 time also when the provider limits its call and asks for no wait: it names the line and the failure, exits with 1 and keeps nothing", async () => {
    const { openai, seams } = standIns(failing("owner-good-2", 1, "rate_limited", { retryAfterMs: 0 }))
    const { host, stderr } = fakeHost({ OPENAI_API_KEY: MADE_UP_KEY })

    expect(await recordLineChecks(host, seams)).toBe(1)

    expect(openai.requests).toHaveLength(120)
    expect(stderr()).toBe(`${NOT_KEPT}  left with no verdict: owner-good-2\n  a call that failed: owner-good-2 (rate_limited)\n`)
    expect(keptNothing(seams)).toBe(true)
  })

  test("keeps nothing of a run in which the checks made in code dropped a line, about which no model was asked", async () => {
    const { openai, seams } = standIns(replying(), workspaceWithAnotherAssignee())
    const { host, stdout, stderr } = fakeHost({ OPENAI_API_KEY: MADE_UP_KEY })

    expect(await recordLineChecks(host, seams)).toBe(1)

    // The lines that name him and cite for it the ticket, or a message that does not write his name out.
    const dropped = ["good-1", "good-2", "good-3", "good-4", "good-5", "good-6", "negated-1"].map((line) => `owner-${line}`)
    expect(stderr()).toBe(`${NOT_KEPT}  dropped by the checks made in code: ${dropped.join(", ")}\n`)
    expect(openai.requests).toHaveLength(120 - dropped.length)
    expect(stdout()).toContain("\n  lines with no verdict    7\n")
    expect(keptNothing(seams)).toBe(true)
  })

  test("runs its core on a data folder of its own under the temporary directory, which is gone once the run has ended, here by failing", async () => {
    const held: string[][] = []
    const { seams } = standIns(() => {
      held.push(fs.readdirSync(temporary))
      throw new Error("made up")
    })
    const temporary = ownTemporaryDirectory()

    await expect(recordLineChecks(fakeHost({ OPENAI_API_KEY: MADE_UP_KEY }).host, seams)).rejects.toThrow(
      "dev.checkLine failed inside the core"
    )

    expect(held).toEqual([[expect.stringMatching(/^k-.{6}$/)]])
    expect(fs.readdirSync(temporary)).toEqual([])
  })

  test.each([
    ["anthropic", { ANTHROPIC_API_KEY: MADE_UP_KEY }],
    ["openai", { ANTHROPIC_API_KEY: MADE_UP_KEY, OPENAI_API_KEY: MADE_UP_KEY }]
  ] as const)("asks %s, and names both files after it, when the environment holds %o", async (provider, env) => {
    const { seams, ...standIn } = standIns()

    expect(await recordLineChecks(fakeHost(env).host, seams)).toBe(0)

    const files = filesOf(seams, provider)
    const result = JSON.parse(fs.readFileSync(files.result, "utf8")) as LineCheckResult
    expect({ openai: standIn.openai.requests.length, anthropic: standIn.anthropic.requests.length }).toEqual({
      openai: 0,
      anthropic: 0,
      [provider]: 120
    })
    expect([fs.readdirSync(seams.recordingDir), fs.readdirSync(seams.resultDir)]).toEqual([
      [path.basename(files.recording)],
      [path.basename(files.result)]
    ])
    expect(result).toMatchObject({ provider, model: standIn[provider].requests[0]?.model })
  })
})

describe("replayLineChecks", () => {
  test("gives the score and the lines of the run its recording was made in, and asks no provider", async () => {
    const kept = await keptRun()
    const { score, perLine } = JSON.parse(fs.readFileSync(kept.result, "utf8")) as LineCheckResult
    const { openai, anthropic, seams } = standIns(null)

    const replayed = await replayLineChecks(linesOf(kept.recording), "openai", seams)

    expect(replayed).toEqual({ score, perLine })
    // No replay in which every line came back alike would give these two.
    expect(replayed.score).toMatchObject({ goodWithdrawn: 1, wrongConfirmed: 1 })
    expect([...openai.requests, ...anthropic.requests]).toEqual([])
  })

  test("stops at the first line its recording does not answer: it names the line, and says what a recording rests on and what to do without a key", async () => {
    const kept = await keptRun()
    // The recording without its third line, which answers the third labelled line.
    const lacking = linesOf(kept.recording).filter((_call, place) => place !== 2)

    await expect(replayLineChecks(lacking, "openai", standIns(null).seams)).rejects.toMatchObject({
      message: [
        "the replay stopped at the line owner-good-3:",
        "its recording holds no line for what the checker is asked now, or the core failed, and the core's log says which.",
        RESTS_ON,
        WITHOUT_A_KEY
      ].join(" "),
      cause: { code: "internal", message: "dev.checkLine failed inside the core" }
    })
  })

  test("lets a refusal of the core through as it came: only a failure inside the core is told as a recording that does not answer", async () => {
    // A copy of the workspace without its tracker: no chunk holds the ticket, which the pack of the first line names first.
    const workspace = path.join(ownTempFolder(), "small")
    fs.cpSync(SMALL_WORKSPACE_DIR, workspace, { recursive: true })
    fs.rmSync(path.join(workspace, "linear.jsonl"))

    await expect(replayLineChecks([], "openai", standIns(null, workspace).seams)).rejects.toMatchObject({
      code: "not_found",
      message: "dev.checkLine was given a pack whose entry 1 names no chunk"
    })
  })
})

describe("a kept recording of the checker", () => {
  test("replays to the score and the lines of the result kept for it, whichever provider it was made with", async () => {
    const kept = await keptRun("openai")
    await keptRun("anthropic", kept)

    expect(await replayKept(kept)).toEqual(["line-check-openai.jsonl", "line-check-anthropic.jsonl"])
  })

  test("is held to its result: with the kept count of wrong lines confirmed changed by hand, it no longer replays to it", async () => {
    const kept = await keptRun()
    const result = JSON.parse(fs.readFileSync(kept.result, "utf8")) as LineCheckResult
    result.score.wrongConfirmed += 1
    fs.writeFileSync(kept.result, `${JSON.stringify(result, null, 2)}\n`)

    await expect(replayKept(kept)).rejects.toThrow(`${kept.recording} does not replay to the result kept for it`)
  })

  test("that lacks a line does not replay, and the failure holds what the core's log says of it", async () => {
    const kept = await keptRun()
    fs.writeFileSync(kept.recording, linesOf(kept.recording).slice(1).join("\n"))

    await expect(replayKept(kept)).rejects.toMatchObject({
      message: expect.stringMatching(
        / did not replay, and the core's log holds .*"error":"CassetteError","message":"the cassette has no unused line /
      ),
      cause: { message: expect.stringContaining("the replay stopped at the line owner-good-1: ") }
    })
  })

  test("is looked for in a folder that need not be there: such a folder holds none", async () => {
    const folder = ownTempFolder()

    expect(await replayKept({ recordingDir: path.join(folder, "recordings"), resultDir: path.join(folder, "results") })).toEqual([])
  })

  // None is kept until the owner has made the first with a key. Whatever is kept from then on is replayed here as it is.
  test("in the repository replays to the result kept beside the retrieval suite's, and no recording there is left out", async () => {
    const kept = fs.existsSync(RECORDINGS_DIR) ? fs.readdirSync(RECORDINGS_DIR).filter((name) => name.endsWith(".jsonl")) : []

    const replayed = await replayKept({ recordingDir: RECORDINGS_DIR, resultDir: RETRIEVAL_RESULT_DIR })

    expect(replayed.sort()).toEqual(kept.sort())
  })
})

describe("pnpm eval record-checks", () => {
  test("keeps its recordings in packages/evals/recordings", () => {
    expect(RECORDINGS_DIR).toBe(path.resolve(import.meta.dirname, "../../recordings"))
  })

  // A value of blanks counts as unset, as it does for the core that the `kuroko` command line starts, and so does another provider's key.
  test("reads its key from the environment of its process: with none there it exits with 1 and says which variables to set", async () => {
    const folder = ownTempFolder()
    const [recordingDir, resultDir] = [path.join(folder, "recordings"), path.join(folder, "results")]
    const { host, stdout, stderr } = fakeHost({ OPENAI_API_KEY: " ", DEEPGRAM_API_KEY: MADE_UP_KEY })

    expect(await run(["record-checks"], host, SMALL_WORKSPACE_DIR, { recordingDir, resultDir })).toBe(1)

    expect({ stdout: stdout(), stderr: stderr() }).toEqual({ stdout: "", stderr: NO_KEY })
    expect(fs.readdirSync(folder)).toEqual([])
  })

  // What `run` hands the command is read only by a run with a key: the stand-ins are what keeps such a run from a provider.
  test("loads the workspace a test names, and keeps the recording in the one folder it names and the score in the other", async () => {
    // A copy under another name: an account is named after its folder, and a load says in the core's log which account it filled.
    const workspace = path.join(ownTempFolder(), "another")
    fs.cpSync(SMALL_WORKSPACE_DIR, workspace, { recursive: true })
    const { seams, log } = standIns(replying(), workspace)
    const { recordingDir, resultDir, core } = seams
    const { host } = fakeHost({ OPENAI_API_KEY: MADE_UP_KEY })

    expect(await run(["record-checks"], host, workspace, { recordingDir, resultDir, core })).toBe(0)

    expect([fs.readdirSync(recordingDir), fs.readdirSync(resultDir)]).toEqual([["line-check-openai.jsonl"], ["line-check-openai.json"]])
    const loaded = log.records.filter(({ event }) => event === "sync_finished").map(({ fields }) => fields.accountId)
    expect(new Set(loaded)).toEqual(new Set(["fixture-another"]))
  })
})
