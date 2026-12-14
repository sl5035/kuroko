import { createHash } from "node:crypto"
import fs from "node:fs"
import path from "node:path"
import { withCore } from "@kuroko/core"
import { CATALOG, costOf, ProviderError } from "@kuroko/core/bench"
import { confirming, createTestPlatform, FakeClock, ScriptedLlm, type ReplyStep } from "@kuroko/core/testing"
import { describe, expect, test, vi } from "vitest"
import { z } from "zod"
import { DEFAULT_CONCURRENCY, DEFAULT_LIMIT_USD, parseAnswersArgs, runAnswers, type AnswersOptions } from "../../src/answers/command"
import { ANSWER_LINE_SCHEMA, VERSION_NAMES, type AnswerLine, type VersionName } from "../../src/answers/line"
import { EVERY_KIND_PROMPT_HASH } from "../../src/answers/everyKindHash"
import { PROMPT_HASH, TODAY_MARK } from "../../src/answers/prompt"
import { run, SMALL_WORKSPACE_DIR } from "../../src/cli"
import { DEFAULT_PREPARE_CONCURRENCY, runPrepare } from "../../src/prepare/command"
import { homeFiles } from "../../src/prepare/homes"
import { settlingTheCap } from "../prepare/support"
import { both, fakeHost, only, ownTempFolder } from "../support"
import { answerReply, isCheck, MadeUpRunner, messageOf, SUPPORTED_REPLY, type Call, type MadeUpReply } from "./support"

// A run starts a whole core for a workspace and loads the workspace into it: seconds on a busy machine.
vi.setConfig({ testTimeout: 120_000 })

// Made up, like every key in a test: it only makes the core take the stand-in for the embedding model.
const ENV = { OPENAI_API_KEY: "made-up-key-of-the-answers" }
// A moment after the small workspace's last, so that a load holds all of it.
const AFTER_THE_WORKSPACE = Date.parse("2026-11-07T00:00:00.000Z")
const FAST = CATALOG.openai.roles["answer.fast"].model
const DEEP = CATALOG.openai.roles["answer.deep"].model
const SMALL = CATALOG.openai.roles.classify.model
// The design document's cap on webhook retries, which a later decision in a thread replaced.
const DESIGN_CAP = "Webhook retries are capped at 5"
const NO_USAGE = { inputTokens: 0, outputTokens: 0, cachedInputTokens: 0, cacheWriteTokens: 0 }
// One dollar by the price list: a hundred thousand tokens written by the fast model.
const ONE_DOLLAR = { outputTokens: 100_000 }
const EVERY_ANSWER_AND_CHECK = (call: Call): MadeUpReply => ({
  text: isCheck(call) ? SUPPORTED_REPLY : answerReply("Somebody.", ["E1", "T1"])
})

/** The options of a run that keeps its answers, as the command line would read them. */
function options(given: Partial<AnswersOptions> & Pick<AnswersOptions, "workspaces" | "versions">): AnswersOptions {
  return {
    out: undefined,
    limitUsd: DEFAULT_LIMIT_USD,
    concurrency: DEFAULT_CONCURRENCY,
    question: undefined,
    homes: undefined,
    picks: undefined,
    primary: false,
    ...given
  }
}

/**
 * Runs the command on a core of test doubles of its own, with a made-up runner that answers as given, on a Mac in `zone`; `script`
 * writes the replies of the core's own model, which answers agent and product.
 */
async function ran(
  given: AnswersOptions,
  reply: (call: Call, number: number) => MadeUpReply,
  {
    startAt = AFTER_THE_WORKSPACE,
    zone = "UTC",
    script = () => {}
  }: { startAt?: number; zone?: string; script?: (llm: ScriptedLlm) => void } = {}
) {
  const clock = new FakeClock(startAt, zone)
  const llm = new ScriptedLlm({ clock })
  script(llm)
  const runner = new MadeUpRunner(reply, clock)
  const core = { platform: createTestPlatform({ clock }), adapters: { openai: () => llm, anthropic: () => llm } }
  const letWorkGoOn = async (): Promise<void> => {
    clock.advance(0)
    await clock.turn()
  }
  const { host, stdout, stderr } = fakeHost(ENV)
  const status = await runAnswers(given, host, { clock, core, runner, letWorkGoOn })
  return { status, calls: runner.calls, stdout: stdout(), stderr: stderr(), llm }
}

/** A copy of the small workspace under another name, with the questions given in place of its own. */
function ownWorkspace(
  name: string,
  questions: { id: string; kind: string; basis?: string | null; question: string; labels?: { primary: boolean } }[]
): string {
  const dir = path.join(ownTempFolder(), name)
  fs.cpSync(SMALL_WORKSPACE_DIR, dir, { recursive: true })
  const workspace: unknown = JSON.parse(fs.readFileSync(path.join(dir, "workspace.json"), "utf8"))
  fs.writeFileSync(path.join(dir, "workspace.json"), JSON.stringify({ ...(workspace as object), name }))
  fs.writeFileSync(path.join(dir, "questions.json"), JSON.stringify(questions))
  return dir
}

/** Adds issues to a workspace folder, each a copy of the first version of ENG-102 under a key and with a text of its own. */
function addIssues(dir: string, texts: Record<string, string>): void {
  const file = path.join(dir, "linear.jsonl")
  const lines = fs.readFileSync(file, "utf8").split("\n")
  const at = lines.findIndex((line) => line.includes('"objectId":"issue:ENG-102"'))
  const model = z.looseObject({ payload: z.looseObject({}) }).parse(JSON.parse(lines[at] ?? ""))
  const added = Object.entries(texts).map(([key, text]) => {
    const payload = { ...model.payload, key, title: `Chore ${key}`, text, url: `https://linear.example/issue/${key}` }
    return JSON.stringify({ ...model, objectId: `issue:${key}`, payload })
  })
  fs.writeFileSync(file, lines.toSpliced(at + 1, 0, ...added).join("\n"))
}

function linesOf(file: string): AnswerLine[] {
  const lines = fs.readFileSync(file, "utf8").split("\n")
  expect(lines.at(-1)).toBe("")
  return lines.slice(0, -1).map((line) => ANSWER_LINE_SCHEMA.parse(JSON.parse(line)))
}

function keysOf(lines: readonly AnswerLine[]): string[] {
  return lines.map(({ workspace, questionId, version }) => `${workspace} ${questionId} ${version}`).sort()
}

/** The question a call puts or checks, read from the last lines of its message. */
function questionOf(call: Call): string {
  return /\n\nQuestion: (.*)/.exec(messageOf(call))?.[1] ?? ""
}

const FOUR_QUESTIONS = [
  { id: "status", kind: "changed", basis: "tracker", question: "What is the status of ENG-101?" },
  { id: "first-owner", kind: "history", basis: "tracker", question: "Who owned ENG-101 before its owner of today?" },
  { id: "retries", kind: "changed", basis: "conversation", question: "What is the cap on webhook retries?" },
  { id: "budget", kind: "unanswerable", basis: null, question: "What is the budget for the billing migration?" }
]

describe("pnpm eval answers", () => {
  test("puts every question of a workspace to each version and writes a line of the agreed shape for each, with what was used beside them", async () => {
    const out = path.join(ownTempFolder(), "runs", "answers.jsonl")
    const versions: VersionName[] = ["rag", "timeline"]

    const { status, calls, stdout, stderr } = await ran(
      options({ workspaces: [SMALL_WORKSPACE_DIR], versions, out }),
      EVERY_ANSWER_AND_CHECK
    )

    expect(stderr).toBe("")
    expect(status).toBe(0)
    const lines = linesOf(out)
    const questions = JSON.parse(fs.readFileSync(path.join(SMALL_WORKSPACE_DIR, "questions.json"), "utf8")) as { id: string }[]
    expect(keysOf(lines)).toEqual(questions.flatMap(({ id }) => versions.map((version) => `small ${id} ${version}`)).sort())
    for (const line of lines)
      expect(line).toMatchObject({ workspace: "small", model: FAST, answer: "Somebody.", notRecorded: false, error: null })
    expect(stdout).toContain(`wrote 24 lines to ${out}; their calls cost $0.0000\n0 answers were there already, and 0 are still to ask\n`)
    // An answer and its check for timeline, an answer alone for rag.
    expect(calls).toHaveLength(36)
    const meta: unknown = JSON.parse(fs.readFileSync(`${out}.meta.json`, "utf8"))
    expect(meta).toEqual({
      provider: "openai",
      models: {
        answer: FAST,
        answerEffort: "low",
        small: SMALL,
        smallEffort: "none",
        checkEffort: "low",
        embedding: "text-embedding-3-small"
      },
      topHits: 8,
      mostTrackerItems: 5,
      itemsInPlay: "among the hits, or mentioned by key in the question or a hit",
      promptHash: PROMPT_HASH,
      everyKindPromptHash: EVERY_KIND_PROMPT_HASH,
      budget: { characters: 12_000, deepHits: 50, mostPicked: 100 },
      commit: expect.toSatisfy((commit: unknown) => commit === null || (typeof commit === "string" && /^[0-9a-f]{40}$/.test(commit)))
    })
  })

  test("a question that names an issue by its key is shown that issue's history in a timeline version, and cites it by its label", async () => {
    const out = path.join(ownTempFolder(), "answers.jsonl")
    const dir = ownWorkspace("named", FOUR_QUESTIONS.slice(0, 1))

    const { calls } = await ran(
      options({ workspaces: [dir], versions: ["rag", "rag-history", "timeline-nocheck", "timeline-nodates"], out }),
      EVERY_ANSWER_AND_CHECK
    )

    const [rag, written, timeline, undated] = calls.filter((call) => !isCheck(call)).map(messageOf) as [string, string, string, string]
    const excerpts = rag.slice(0, rag.indexOf("</evidence>"))
    expect(excerpts.match(/^\[E\d\] source: .* \| date: \d{4}-\d{2}-\d{2} \d{2}:\d{2}$/gm)).toHaveLength(8)
    expect(rag).not.toContain("tracker history")
    expect(timeline.startsWith(excerpts)).toBe(true)
    expect(timeline).toContain(
      "[T1] tracker history of ENG-101 | issue | source: linear\nowner:\n- Maya Okafor, from 2026-10-01 until 2026-10-10"
    )
    expect(timeline).toContain(`- In Review, from 2026-11-03, ${TODAY_MARK}`)
    expect(undated).toContain(
      "[T1] tracker history of ENG-101 | issue | source: linear\nowner:\n- Maya Okafor\n- Theo Brandt\nstatus:\n- In Progress"
    )
    expect(undated).not.toContain(TODAY_MARK)
    // The issue's own chunk as the core writes it: its line of fields, then the record of its changes.
    const fields = "Status: In Review · Assignee: Theo Brandt · Due date: 2026-11-21"
    const changes = [
      "History:",
      "2026-10-10: assignee Maya Okafor → Theo Brandt",
      "2026-10-12: status Todo → In Progress",
      "2026-11-03: status In Progress → In Review",
      "2026-11-05: due date 2026-11-14 → 2026-11-21"
    ]
    expect(written).toContain(`${fields}\n${changes.join("\n")}\n\n[E2] `)
    expect(written).not.toContain("tracker history")
    for (const shown of [rag, timeline, undated]) {
      expect(shown).toContain(`${fields}\n\n[E2] `)
      expect(shown).not.toContain("History:")
      expect(shown).not.toContain("→")
    }
    const found: unknown = JSON.parse(fs.readFileSync(`${out}.evidence.jsonl`, "utf8"))
    expect(found).toMatchObject({ workspace: "named", questionId: "status", searches: 1 })
    expect(found).toHaveProperty("trackerItems.0", { source: "linear", objectId: "issue:ENG-101" })
    expect(found).toHaveProperty("excerpts.0", { source: "linear", objectIds: ["issue:ENG-101"], ts: "2026-11-05T09:10:00.000Z" })
    expect(found).toHaveProperty("excerpts.length", 8)
    const cited = Object.fromEntries(linesOf(out).map(({ version, citations }) => [version, citations]))
    // E1 is the issue's own chunk, which the search puts first for a question that names its key.
    expect(cited["rag"]).toEqual([{ source: "linear", objectId: "issue:ENG-101" }])
    expect(cited["timeline-nocheck"]).toEqual([{ source: "linear", objectId: "issue:ENG-101" }])
    expect(calls.map(messageOf).every((message) => message.startsWith("Today's date: 2026-11-06\n\n<evidence>\n[E1] "))).toBe(true)
  })

  test("the histories of five items are read at most: the hits' own objects first, then the items their texts name, in that order", async () => {
    const out = path.join(ownTempFolder(), "answers.jsonl")
    const others = ["WEB-2", "API-3", "DOC-4", "QA-5", "IOS-6"]
    const dir = ownWorkspace("capped", [{ id: "blocked", kind: "unchanged", question: "What is OPS-1 waiting for?" }])
    addIssues(dir, {
      "OPS-1": `Waits for ${others.join(", ")} and, after those, for ENG-102.`,
      ...Object.fromEntries(others.map((key) => [key, "Unrelated chores."]))
    })

    const { calls } = await ran(options({ workspaces: [dir], versions: ["timeline-nocheck"], out }), EVERY_ANSWER_AND_CHECK)

    const found = z
      .object({
        excerpts: z.array(z.object({ objectIds: z.array(z.string()) })),
        trackerItems: z.array(z.object({ objectId: z.string() }))
      })
      .parse(JSON.parse(fs.readFileSync(`${out}.evidence.jsonl`, "utf8")))
    const amongHits = [...new Set(found.excerpts.flatMap(({ objectIds }) => objectIds).filter((id) => /^(issue|pull_request):/.test(id)))]
    const named = others.map((key) => `issue:${key}`).filter((objectId) => !amongHits.includes(objectId))
    // The question names OPS-1, so its chunk is the first hit; were five items among the hits, none would be left to be named.
    expect(amongHits[0]).toBe("issue:OPS-1")
    expect(amongHits.length).toBeLessThan(5)
    expect(found.trackerItems.map(({ objectId }) => objectId)).toEqual([...amongHits, ...named].slice(0, 5))
    expect(found.trackerItems).toHaveLength(5)
    expect(found.trackerItems.map(({ objectId }) => objectId)).not.toContain("issue:ENG-102")
    const message = messageOf(only(calls))
    expect(message.match(/^\[T\d\] tracker history of /gm)).toHaveLength(5)
    expect(message).toContain("[T1] tracker history of OPS-1 | issue | source: linear")
  })

  test("an issue that only the text of a hit mentions by its key has its history read too, after the items among the hits", async () => {
    const out = path.join(ownTempFolder(), "answers.jsonl")
    const dir = ownWorkspace("mentioned", [
      { id: "owner", kind: "changed", basis: "tracker", question: "Who owns the billing migration now?" }
    ])

    const { calls } = await ran(options({ workspaces: [dir], versions: ["rag", "timeline-nocheck"], out }), EVERY_ANSWER_AND_CHECK)

    const [rag, timeline] = both(calls.map(messageOf))
    expect(rag).toContain("tracked in ENG-101")
    expect(rag).not.toContain("tracker history")
    expect(rag).not.toContain("Assignee: Theo Brandt")
    expect(timeline).toContain(
      `[T1] tracker history of ENG-101 | issue | source: linear\nowner:\n- Maya Okafor, from 2026-10-01 until 2026-10-10\n- Theo Brandt, from 2026-10-10, ${TODAY_MARK}`
    )
    const found = z
      .object({ excerpts: z.array(z.object({ objectIds: z.array(z.string()) })), trackerItems: z.array(z.unknown()) })
      .parse(JSON.parse(fs.readFileSync(`${out}.evidence.jsonl`, "utf8")))
    expect(found.excerpts.flatMap(({ objectIds }) => objectIds)).not.toContain("issue:ENG-101")
    expect(found.trackerItems).toEqual([{ source: "linear", objectId: "issue:ENG-101" }])
    // The made-up reply names E1 and T1: the history's label stands for the issue it is of.
    expect(only(linesOf(out).filter(({ version }) => version === "timeline-nocheck")).citations).toContainEqual({
      source: "linear",
      objectId: "issue:ENG-101"
    })
  })

  test("goes on from an existing file: what it holds an answer of is not asked again, and a line with an error is asked again and replaced", async () => {
    const out = path.join(ownTempFolder(), "answers.jsonl")
    const given = options({ workspaces: [ownWorkspace("resumed", FOUR_QUESTIONS)], versions: ["rag", "rag-recheck"], out })
    const failingOne = (call: Call): MadeUpReply => {
      const down = questionOf(call) === "What is the cap on webhook retries?" && isCheck(call)
      return down ? { fail: new ProviderError("openai", "unavailable", 503) } : EVERY_ANSWER_AND_CHECK(call)
    }

    const first = await ran(given, failingOne)

    expect(first.status).toBe(1)
    expect(first.stdout).toContain("wrote 8 lines to")
    expect(first.stdout).toContain("8 lines to " + out + ", 1 of them with an error")
    expect(first.stdout).toContain("0 answers were there already, and 1 are still to ask\n")
    expect(only(linesOf(out).filter(({ error }) => error !== null))).toMatchObject({
      questionId: "retries",
      version: "rag-recheck",
      error: "provider_error"
    })

    const second = await ran(given, EVERY_ANSWER_AND_CHECK)

    expect(second.status).toBe(0)
    // The one answer that had failed, and its check.
    expect(second.calls.map(questionOf)).toEqual(["What is the cap on webhook retries?", "What is the cap on webhook retries?"])
    expect(second.stdout).toContain("7 answers were there already, and 0 are still to ask\n")
    const lines = linesOf(out)
    expect(keysOf(lines)).toEqual(FOUR_QUESTIONS.flatMap(({ id }) => [`resumed ${id} rag`, `resumed ${id} rag-recheck`]).sort())
    expect(lines.every(({ error }) => error === null)).toBe(true)

    const third = await ran(given, () => {
      throw new Error("a run that has nothing left to ask asked a model")
    })

    expect(third.status).toBe(0)
    expect(third.stdout).toContain("wrote 0 lines to")
    expect(linesOf(out)).toEqual(lines)
  })

  test("goes on from a file whose last line a stopped run left cut: the line is taken out and its answer asked for again", async () => {
    const out = path.join(ownTempFolder(), "answers.jsonl")
    const given = options({ workspaces: [ownWorkspace("cut", FOUR_QUESTIONS.slice(0, 2))], versions: ["rag"], out })
    await ran(given, EVERY_ANSWER_AND_CHECK)
    const [first, second] = both(fs.readFileSync(out, "utf8").trimEnd().split("\n"))
    fs.writeFileSync(out, `${first}\n${second.slice(0, second.length / 2)}`)

    const { status, calls } = await ran(given, EVERY_ANSWER_AND_CHECK)

    expect(status).toBe(0)
    expect(calls).toHaveLength(1)
    expect(fs.readFileSync(out, "utf8").startsWith(`${first}\n{`)).toBe(true)
    expect(keysOf(linesOf(out))).toHaveLength(2)
  })

  test("a later run with more versions keeps the answers of the first and asks only what is new", async () => {
    const out = path.join(ownTempFolder(), "answers.jsonl")
    const dir = ownWorkspace("widened", FOUR_QUESTIONS.slice(0, 2))
    await ran(options({ workspaces: [dir], versions: ["rag"], out }), EVERY_ANSWER_AND_CHECK)

    const { status, calls } = await ran(options({ workspaces: [dir], versions: ["rag", "timeline-nocheck"], out }), EVERY_ANSWER_AND_CHECK)

    expect(status).toBe(0)
    expect(calls).toHaveLength(2)
    expect(keysOf(linesOf(out))).toEqual([
      "widened first-owner rag",
      "widened first-owner timeline-nocheck",
      "widened status rag",
      "widened status timeline-nocheck"
    ])
  })

  test("stops once what it wrote costs more than the limit, and not at the limit itself", async () => {
    const dir = ownWorkspace("limited", FOUR_QUESTIONS)
    const costly = (): MadeUpReply => ({ text: answerReply("Somebody."), usage: ONE_DOLLAR })
    const atTheLimit = path.join(ownTempFolder(), "at.jsonl")
    const pastTheLimit = path.join(ownTempFolder(), "past.jsonl")

    const at = await ran(options({ workspaces: [dir], versions: ["rag"], out: atTheLimit, limitUsd: 2, concurrency: 1 }), costly)
    const past = await ran(options({ workspaces: [dir], versions: ["rag"], out: pastTheLimit, limitUsd: 1.999, concurrency: 1 }), costly)

    expect(linesOf(atTheLimit).map(({ costUsd }) => costUsd)).toEqual([1, 1, 1])
    expect(at.status).toBe(1)
    expect(at.stdout).toContain("their calls cost $3.0000\n0 answers were there already, and 1 are still to ask\n")
    expect(at.stdout).toContain("stopped: what this run wrote cost more than the limit of $2\n")
    expect(linesOf(pastTheLimit).map(({ costUsd }) => costUsd)).toEqual([1, 1])
    expect(past.status).toBe(1)
    expect(past.stdout).toContain("0 answers were there already, and 2 are still to ask\n")
  })

  test("refuses to go on in a file whose answers were made before mentioned items were read", async () => {
    const out = path.join(ownTempFolder(), "answers.jsonl")
    const given = options({ workspaces: [ownWorkspace("earlier", FOUR_QUESTIONS.slice(0, 1))], versions: ["rag"], out })
    await ran(given, EVERY_ANSWER_AND_CHECK)
    const { itemsInPlay: _itemsInPlay, ...earlier } = z.looseObject({}).parse(JSON.parse(fs.readFileSync(`${out}.meta.json`, "utf8")))
    fs.writeFileSync(`${out}.meta.json`, JSON.stringify(earlier))

    const { status, calls } = await ran({ ...given, versions: ["rag", "timeline"] }, EVERY_ANSWER_AND_CHECK)

    expect(status).toBe(1)
    expect(calls).toEqual([])
  })

  test("refuses to go on in a file whose answers were made with another prompt", async () => {
    const out = path.join(ownTempFolder(), "answers.jsonl")
    const given = options({ workspaces: [ownWorkspace("mixed", FOUR_QUESTIONS.slice(0, 1))], versions: ["rag"], out })
    await ran(given, EVERY_ANSWER_AND_CHECK)
    const before = fs.readFileSync(out, "utf8")
    const meta = JSON.parse(fs.readFileSync(`${out}.meta.json`, "utf8")) as Record<string, unknown>
    fs.writeFileSync(`${out}.meta.json`, JSON.stringify({ ...meta, promptHash: "another" }))

    const { status, calls, stderr } = await ran({ ...given, versions: ["rag", "timeline"] }, EVERY_ANSWER_AND_CHECK)

    expect(status).toBe(1)
    expect(calls).toEqual([])
    expect(stderr).toBe(
      `${out} holds answers made with another prompt, other models or another search, as ${out}.meta.json says: name another file\n`
    )
    expect(fs.readFileSync(out, "utf8")).toBe(before)
  })

  test("refuses two workspaces of one name, a run with no key, and a workspace whose events run past now", async () => {
    const out = path.join(ownTempFolder(), "answers.jsonl")
    const dir = ownWorkspace("twice", FOUR_QUESTIONS.slice(0, 1))
    const twice = await ran(options({ workspaces: [dir, dir], versions: ["rag"], out }), EVERY_ANSWER_AND_CHECK)
    const { host, stderr } = fakeHost({})
    const keyless = await runAnswers(options({ workspaces: [dir], versions: ["rag"], out }), host, { clock: new FakeClock() })
    const early = ran(options({ workspaces: [dir], versions: ["rag"], out }), EVERY_ANSWER_AND_CHECK, {
      startAt: Date.parse("2026-10-20T00:00:00.000Z")
    })

    expect(twice.status).toBe(1)
    expect(twice.stderr).toBe("two of the workspaces are named twice: an answer is kept under its workspace's name\n")
    expect(keyless).toBe(1)
    expect(stderr()).toBe("no key to answer with: set OPENAI_API_KEY\n")
    await expect(early).rejects.toThrow(/^the run on the workspace twice stopped: \d+ events are dated after now and were not loaded$/)
    expect(fs.existsSync(out)).toBe(false)
  })

  test("with --question, prints one question's answers under each other with their time and sources, and keeps nothing", async () => {
    const folder = ownTempFolder()
    const dir = ownWorkspace("shown", FOUR_QUESTIONS)
    const timed = (call: Call): MadeUpReply => ({ ...EVERY_ANSWER_AND_CHECK(call), ms: isCheck(call) ? 300 : 1_200 })

    const byId = await ran(options({ workspaces: [dir], versions: ["rag", "timeline"], question: "status" }), timed)
    const byText = await ran(options({ workspaces: [dir], versions: ["rag"], question: "Who reviewed the ledger write path?" }), timed)

    expect(byId.status).toBe(0)
    const [question, search, blank, rag, timeline, ...rest] = byId.stdout.split("\n")
    expect(question).toBe("Question: What is the status of ENG-101?")
    expect(search).toMatch(/^search: 8 excerpts in \d+ ms; tracker histories: ENG-101(, [A-Z#0-9-]+)*$/)
    expect(blank).toBe("")
    expect(rag).toBe("rag       1200 ms  Somebody.  linear issue:ENG-101")
    expect(timeline).toBe("timeline  1500 ms  Somebody.  linear issue:ENG-101")
    expect(rest).toEqual([""])
    expect(byText.stdout.split("\n")[0]).toBe("Question: Who reviewed the ledger write path?")
    expect(byText.calls.map(questionOf)).toEqual(["Who reviewed the ledger write path?"])
    expect(fs.readdirSync(folder)).toEqual([])
  })

  test("shows each later version what it is to be shown: the hits' days, a wider search, its statements, or everything", async () => {
    const out = path.join(ownTempFolder(), "answers.jsonl")
    const dir = ownWorkspace("later", FOUR_QUESTIONS.slice(2, 3))
    const versions: VersionName[] = ["rag-lines", "rag-wide", "same-layout", "read-all"]

    const { status, calls, stderr } = await ran(options({ workspaces: [dir], versions, out }), EVERY_ANSWER_AND_CHECK)

    expect(stderr).toBe("")
    expect(status).toBe(0)
    // What read-all is shown goes as the context the provider caches, before its message.
    const [lines, wide, layout, everything] = calls.map((call) => `${call.request.cachedContext ?? ""}${messageOf(call)}`) as [
      string,
      string,
      string,
      string
    ]
    const labels = (message: string): number => message.match(/^\[E\d+\] /gm)?.length ?? 0
    expect(labels(lines)).toBe(8)
    expect(labels(wide)).toBeGreaterThan(8)
    expect(layout.startsWith(lines.slice(0, lines.indexOf("</evidence>")))).toBe(true)
    expect(everything).toContain("[W1] ")
    expect(labels(everything)).toBe(0)
    const timed = Object.fromEntries(linesOf(out).map(({ version, retrievalMs }) => [version, retrievalMs]))
    expect(timed["read-all"]).toBe(0)
    const found = z
      .looseObject({ wide: z.object({ first: z.array(z.unknown()), later: z.array(z.unknown()) }) })
      .parse(JSON.parse(fs.readFileSync(`${out}.evidence.jsonl`, "utf8")))
    expect(found.wide.first.length).toBeGreaterThan(8)
    expect(found).not.toHaveProperty("packs")
  })

  test("answers on the home prepare made of each workspace, and says in the meta file what that home's preparation came to", async () => {
    const homes = ownTempFolder()
    const out = path.join(ownTempFolder(), "answers.jsonl")
    const dir = ownWorkspace("ready", FOUR_QUESTIONS.slice(2, 3))
    await preparedHomes(dir, homes)
    const versions: VersionName[] = ["rag-history", "timeline-tracker"]

    const { status, calls, stderr } = await ran(options({ workspaces: [dir], versions, out, homes }), EVERY_ANSWER_AND_CHECK)

    expect(stderr).toBe("")
    expect(status).toBe(0)
    // An answer and its check for rag-history, an answer alone for timeline-tracker.
    expect(calls).toHaveLength(3)
    expect(keysOf(linesOf(out))).toEqual(["ready retries rag-history", "ready retries timeline-tracker"])
    const found = z.looseObject({}).parse(JSON.parse(fs.readFileSync(`${out}.evidence.jsonl`, "utf8")))
    expect(Object.keys(found)).not.toContain("packs")
    expect(Object.keys(found)).not.toContain("sameHits")
    const meta = z.looseObject({ homes: z.unknown() }).parse(JSON.parse(fs.readFileSync(`${out}.meta.json`, "utf8")))
    const prepared = fs.readFileSync(homeFiles(homes, "ready").prepared)
    expect(meta.homes).toEqual({ dir: homes, prepared: { ready: createHash("sha256").update(prepared).digest("hex") } })
  })

  test("refuses homes not prepared, before it starts a core", async () => {
    const out = path.join(ownTempFolder(), "answers.jsonl")
    const dir = ownWorkspace("unprepared", FOUR_QUESTIONS.slice(2, 3))
    const homes = ownTempFolder()

    const unprepared = await ran(options({ workspaces: [dir], versions: ["rag-history"], out, homes }), EVERY_ANSWER_AND_CHECK)

    expect(unprepared.status).toBe(1)
    expect(unprepared.stderr).toBe(`${homeFiles(homes, "unprepared").home} is not prepared: prepare it first\n`)
    expect(unprepared.calls).toEqual([])
    expect(fs.existsSync(out)).toBe(false)
    expect(fs.readdirSync(homes)).toEqual([])
  })

  test("refuses a workspace whose folder of homes holds only homes of an older layout, saying so, before it starts a core", async () => {
    const out = path.join(ownTempFolder(), "answers.jsonl")
    const dir = ownWorkspace("older", FOUR_QUESTIONS.slice(2, 3))
    const homes = ownTempFolder()
    const folder = path.dirname(homeFiles(homes, "older").home)
    fs.mkdirSync(path.join(folder, "off"), { recursive: true })
    fs.writeFileSync(path.join(folder, "off.prepared.json"), "{}")

    const older = await ran(options({ workspaces: [dir], versions: ["rag-history"], out, homes }), EVERY_ANSWER_AND_CHECK)

    expect(older.status).toBe(1)
    expect(older.stderr).toBe(
      `${folder} holds homes of an older layout (off.prepared.json), which nothing reads now: remove them, or give prepare --again to prepare a home beside them\n`
    )
    expect(older.calls).toEqual([])
    expect(fs.existsSync(out)).toBe(false)
    expect(fs.readdirSync(folder).sort()).toEqual(["off", "off.prepared.json"])
  })

  test("refuses a home whose record of its preparation is not what prepare writes now, saying so, before it starts a core", async () => {
    const out = path.join(ownTempFolder(), "answers.jsonl")
    const dir = ownWorkspace("shaped", FOUR_QUESTIONS.slice(2, 3))
    const homes = ownTempFolder()
    const files = homeFiles(homes, "shaped")
    fs.mkdirSync(files.home, { recursive: true })
    fs.writeFileSync(files.prepared, JSON.stringify({ workspace: "shaped", units: 3 }))

    const shaped = await ran(options({ workspaces: [dir], versions: ["rag-history"], out, homes }), EVERY_ANSWER_AND_CHECK)

    expect(shaped.status).toBe(1)
    expect(shaped.stderr).toBe(`${files.prepared} is not what prepare writes now: prepare the home again with --again\n`)
    expect(shaped.calls).toEqual([])
    expect(fs.existsSync(out)).toBe(false)
  })

  test("fills rag-deep from the widest search and decision-index from the chunks its picks file names, in their order", async () => {
    const homes = ownTempFolder()
    const out = path.join(ownTempFolder(), "answers.jsonl")
    const dir = ownWorkspace("picked", FOUR_QUESTIONS.slice(2, 3))
    await preparedHomes(dir, homes)
    const chunks = (await chunksOn(homes, "picked", "webhook retries")).toReversed()
    expect(chunks.length).toBeGreaterThan(1)
    const picks = path.join(ownTempFolder(), "picks.jsonl")
    const versions: VersionName[] = ["rag-deep", "decision-index"]
    const given = options({ workspaces: [dir], versions, out, homes, picks })

    // A file that names no chunks for the question stops the run before anything is asked.
    fs.writeFileSync(picks, `${JSON.stringify({ workspace: "picked", questionId: "budget", chunkIds: [] })}\n`)
    await expect(ran(given, EVERY_ANSWER_AND_CHECK)).rejects.toThrow(
      "the run on the workspace picked stopped: the picks file names no chunks for the question"
    )
    fs.rmSync(`${out}.meta.json`)
    const named = `${JSON.stringify({ workspace: "picked", questionId: "retries", chunkIds: chunks.map(({ chunkId }) => chunkId) })}\n`
    fs.writeFileSync(picks, named)
    const { status, calls, stderr } = await ran(given, EVERY_ANSWER_AND_CHECK)

    expect(stderr).toBe("")
    expect(status).toBe(0)
    const [deep, picked] = calls.map(messageOf) as [string, string]
    const labels = (message: string): number => message.match(/^\[E\d+\] /gm)?.length ?? 0
    expect(labels(deep)).toBeGreaterThan(8)
    expect(labels(picked)).toBe(chunks.length)
    const shown = z.array(z.looseObject({ chunkId: z.string(), objectIds: z.array(z.string()) }))
    const found = z
      .looseObject({ deep: z.looseObject({ shown }), picked: z.looseObject({ shown }) })
      .parse(JSON.parse(fs.readFileSync(`${out}.evidence.jsonl`, "utf8")))
    expect(found.deep.shown).toHaveLength(labels(deep))
    expect(found.picked.shown.map(({ chunkId, objectIds }) => ({ chunkId, objectIds }))).toEqual(
      chunks.map(({ chunkId, objectIds }) => ({ chunkId, objectIds }))
    )
    const meta = z.looseObject({ picks: z.string() }).parse(JSON.parse(fs.readFileSync(`${out}.meta.json`, "utf8")))
    expect(meta.picks).toBe(createHash("sha256").update(named).digest("hex"))
  })

  test("refuses decision-index without prepared homes or without a picks file, before it starts a core", async () => {
    const out = path.join(ownTempFolder(), "answers.jsonl")
    const dir = ownWorkspace("unpicked", FOUR_QUESTIONS.slice(2, 3))
    const refusal =
      "decision-index is shown the chunks a picks file names by their ids in the homes prepare made: give --homes and --picks\n"

    const homeless = await ran(
      options({ workspaces: [dir], versions: ["decision-index"], out, picks: "picks.jsonl" }),
      EVERY_ANSWER_AND_CHECK
    )
    const pickless = await ran(
      options({ workspaces: [dir], versions: ["decision-index"], out, homes: ownTempFolder() }),
      EVERY_ANSWER_AND_CHECK
    )

    expect([homeless.status, pickless.status]).toEqual([1, 1])
    expect([homeless.stderr, pickless.stderr]).toEqual([refusal, refusal])
    expect([...homeless.calls, ...pickless.calls]).toEqual([])
    expect(fs.existsSync(out)).toBe(false)
  })

  test("with --primary, puts only the questions whose labels mark them primary, and a later run without it asks the rest", async () => {
    const out = path.join(ownTempFolder(), "answers.jsonl")
    const [retries, budget] = FOUR_QUESTIONS.slice(2) as [(typeof FOUR_QUESTIONS)[number], (typeof FOUR_QUESTIONS)[number]]
    const dir = ownWorkspace("primary", [
      { ...retries, labels: { primary: true } },
      { ...budget, labels: { primary: false } }
    ])

    const first = await ran(options({ workspaces: [dir], versions: ["rag"], out, primary: true }), EVERY_ANSWER_AND_CHECK)

    expect(first.status).toBe(0)
    expect(keysOf(linesOf(out))).toEqual(["primary retries rag"])
    expect(first.stdout).toContain("0 answers were there already, and 0 are still to ask\n")

    const second = await ran(options({ workspaces: [dir], versions: ["rag"], out }), EVERY_ANSWER_AND_CHECK)

    expect(second.status).toBe(0)
    expect(keysOf(linesOf(out))).toEqual(["primary budget rag", "primary retries rag"])
    expect(second.stdout).toContain("1 answers were there already, and 0 are still to ask\n")
  })

  test("refuses agent and product without prepared homes, before it starts a core", async () => {
    const out = path.join(ownTempFolder(), "answers.jsonl")
    const dir = ownWorkspace("coreless", FOUR_QUESTIONS.slice(2, 3))

    const agent = await ran(options({ workspaces: [dir], versions: ["rag", "agent"], out }), EVERY_ANSWER_AND_CHECK)
    const product = await ran(options({ workspaces: [dir], versions: ["product"], out }), EVERY_ANSWER_AND_CHECK)

    expect(agent.status).toBe(1)
    expect(agent.stderr).toBe("agent is answered by a core on the homes prepare made: give --homes\n")
    expect(product.stderr).toBe("product is answered by a core on the homes prepare made: give --homes\n")
    expect([...agent.calls, ...product.calls, ...agent.llm.requests, ...product.llm.requests]).toEqual([])
    expect(fs.existsSync(out)).toBe(false)
  })
})

describe("pnpm eval answers with the versions a core answers by itself", () => {
  test("agent is the core's deeper search on the prepared home, offered search and read, and shown no mark of the timeline", async () => {
    const homes = ownTempFolder()
    const out = path.join(ownTempFolder(), "answers.jsonl")
    const dir = ownWorkspace("sought", FOUR_QUESTIONS.slice(2, 3))
    await preparedHomes(dir, homes)
    const first = { inputTokens: 700, outputTokens: 30 }
    const last = { inputTokens: 1_100, outputTokens: 12 }
    const script = (llm: ScriptedLlm): void => {
      llm.reply([searching("webhook retries cap"), { end: first }])
      // Cites the first chat excerpt the search brought.
      llm.reply((request) => [
        `Webhook retries are capped [E${/^\[E(\d+)\] source: slack/m.exec(resultsIn(request))?.[1]}]\n`,
        { end: last }
      ])
      llm.checkReplyAlways(confirming)
    }

    const { status, calls, stderr, llm } = await ran(
      options({ workspaces: [dir], versions: ["agent"], out, homes }),
      EVERY_ANSWER_AND_CHECK,
      {
        script
      }
    )

    expect(stderr).toBe("")
    expect(status).toBe(0)
    expect(calls).toEqual([])
    const offered = llm.requests.filter(({ tools }) => tools !== undefined)
    expect(offered.map(({ tools }) => tools?.map(({ name }) => name))).toEqual([
      ["search", "read"],
      ["search", "read"]
    ])
    // The design document states a cap that the thread's decision replaced: it is shown as it is written, with no mark.
    const shown = resultsIn(offered[1])
    expect(shown).toContain(DESIGN_CAP)
    expect(shown).not.toContain("superseded")
    const line = only(linesOf(out))
    expect(line).toMatchObject({
      workspace: "sought",
      questionId: "retries",
      version: "agent",
      model: DEEP,
      answer: "Webhook retries are capped",
      notRecorded: false,
      draft: null,
      retrievalMs: 0,
      ms: 0,
      outputTokens: 42,
      error: null
    })
    expect(line).not.toHaveProperty("fromRecord")
    expect(line.citations.length).toBeGreaterThan(0)
    expect(line.citations.every(({ source, objectId }) => source === "slack" && objectId.startsWith("message:"))).toBe(true)
    // Beside the two turns, the embedding of the search's words and the check of the line.
    expect(line.inputTokens).toBeGreaterThan(1_800)
    const turnsCost = [first, last].map((usage) => costOf("openai", DEEP, { ...NO_USAGE, ...usage }) ?? Number.NaN)
    expect(line.costUsd).toBeGreaterThanOrEqual(turnsCost.reduce((sum, cost) => sum + cost, 0))
    expect(fs.readFileSync(`${out}.evidence.jsonl`, "utf8")).not.toBe("")
  })

  test("dates the core's today in UTC whatever the zone of the Mac it runs on, as the home's lines are dated", async () => {
    const homes = ownTempFolder()
    const out = path.join(ownTempFolder(), "answers.jsonl")
    const dir = ownWorkspace("zoned", FOUR_QUESTIONS.slice(3))
    await preparedHomes(dir, homes)
    const script = (llm: ScriptedLlm): void => void llm.reply(["NOT_RECORDED\n"])

    // The run starts at midnight UTC, which is 14:00 the day before in Honolulu.
    const { status, llm } = await ran(options({ workspaces: [dir], versions: ["agent"], out, homes }), EVERY_ANSWER_AND_CHECK, {
      zone: "Pacific/Honolulu",
      script
    })

    expect(status).toBe(0)
    expect(llm.requests.map(({ messages }) => messages[0]?.text.split("\n")[0])).toEqual(["Today's date: 2026-11-07"])
    expect(only(linesOf(out))).toMatchObject({ version: "agent", notRecorded: true, error: null })
  })

  test("product is the core's own answer to the question typed: one composed from the record asks no model, one the model says is not recorded", async () => {
    const homes = ownTempFolder()
    const out = path.join(ownTempFolder(), "answers.jsonl")
    const dir = ownWorkspace(
      "typed",
      [FOUR_QUESTIONS[0], FOUR_QUESTIONS[3]].filter((question) => question !== undefined)
    )
    await preparedHomes(dir, homes)
    const used = { inputTokens: 640, outputTokens: 3 }
    const script = (llm: ScriptedLlm): void => void llm.reply(["NOT_RECORDED\n", { end: used }])

    const { status, calls, stderr, stdout, llm } = await ran(
      options({ workspaces: [dir], versions: ["product"], out, homes }),
      EVERY_ANSWER_AND_CHECK,
      { script }
    )

    expect(stderr).toBe("")
    expect(status).toBe(0)
    expect(calls).toEqual([])
    expect(llm.requests.map(({ tools }) => tools)).toEqual([undefined])
    const byId = Object.fromEntries(linesOf(out).map((line) => [line.questionId, line]))
    expect(byId["status"]).toMatchObject({
      version: "product",
      model: "",
      answer: expect.stringContaining("In Review"),
      notRecorded: false,
      citations: [{ source: "linear", objectId: "issue:ENG-101" }],
      draft: null,
      inputTokens: 0,
      outputTokens: 0,
      costUsd: 0,
      error: null,
      fromRecord: true
    })
    expect(byId["budget"]).toMatchObject({
      version: "product",
      model: FAST,
      answer: "",
      notRecorded: true,
      citations: [],
      ...used,
      costUsd: costOf("openai", FAST, { ...NO_USAGE, ...used }),
      error: null,
      fromRecord: false
    })
    expect(stdout).toContain("typed budget product: not recorded (0 ms)\n")
  })

  test("a product answer whose deeper search the core held back is written with an error, to be asked again", async () => {
    const homes = ownTempFolder()
    const out = path.join(ownTempFolder(), "answers.jsonl")
    const dir = ownWorkspace("held", FOUR_QUESTIONS.slice(2, 3))
    await preparedHomes(dir, homes)
    // With no money for the work nobody asked for, the deeper search the fast path calls for does not start.
    await withCore({ home: homeFiles(homes, "held").home, client: "test", platform: createTestPlatform() }, (client) =>
      client.call("settings.set", { changes: { "cost.dailyCapUsd": 0 } })
    )
    const script = (llm: ScriptedLlm): void => void llm.reply(["NEEDS_DEEP\n"])

    const { status, stdout, llm } = await ran(options({ workspaces: [dir], versions: ["product"], out, homes }), EVERY_ANSWER_AND_CHECK, {
      script
    })

    expect(status).toBe(1)
    expect(llm.requests.map(({ tools }) => tools)).toEqual([undefined])
    expect(only(linesOf(out))).toMatchObject({ version: "product", answer: "", notRecorded: false, error: "held_back", fromRecord: false })
    expect(stdout).toContain("held retries product: error: held_back (0 ms)\n")
    expect(stdout).toContain("0 answers were there already, and 1 are still to ask\n")
  })
})

/** A search the deeper search's model asks for, of these words in every source and on every day. */
function searching(query: string): ReplyStep {
  return { call: { id: "call-1", name: "search", input: { query, sources: null, since: null, until: null } } }
}

/** Every text the rounds a turn of a deeper search went back to its model with returned, one after another. */
function resultsIn(request: ScriptedLlm["requests"][number] | undefined): string {
  return (request?.toolRounds ?? []).flatMap(({ results }) => results.map(({ text }) => text)).join("\n")
}

/** A reading for search that finds the cap settled in the design document and in the thread's decision, and nothing anywhere else. */
function settlingBothCaps(request: ScriptedLlm["noteRequests"][number]): ReplyStep[] {
  if (!(request.messages[0]?.text ?? "").includes(DESIGN_CAP)) return settlingTheCap(request)
  const statements = [{ says: `${DESIGN_CAP}.`, answers: "How many times is a failed webhook retried?" }]
  return [JSON.stringify({ statements }), { end: { inputTokens: 900, outputTokens: 30 } }]
}

/** The chunks a search on a workspace's prepared home brings, best first, each with the objects it was cut from. */
async function chunksOn(homes: string, workspace: string, query: string): Promise<{ chunkId: string; objectIds: string[] }[]> {
  const home = homeFiles(homes, workspace).home
  return withCore({ home, client: "test", platform: createTestPlatform() }, async (client) => {
    const { hits } = await client.call("search.query", { query, limit: 5 })
    const chunks: { chunkId: string; objectIds: string[] }[] = []
    for (const { chunkId } of hits) {
      const { spans } = await client.call("search.open", { chunkId })
      chunks.push({ chunkId, objectIds: [...new Set(spans.map((span) => span.objectId))] })
    }
    return chunks
  })
}

/**
 * Prepares the home of a workspace folder on a core of test doubles. The folder's name is short: the socket of its home's core, in the
 * system's temporary folder, must fit in 103 bytes.
 */
async function preparedHomes(dir: string, homes: string): Promise<void> {
  const clock = new FakeClock(AFTER_THE_WORKSPACE)
  // The reading for search finds each cap the workspace states, as a real model would, so that an answer's search ranks their chunks up.
  const llm = new ScriptedLlm({ clock }).noteReplyAlways(settlingBothCaps)
  const core = { platform: createTestPlatform({ clock }), adapters: { openai: () => llm, anthropic: () => llm } }
  // A meeting's stretches are read a minute after its last line, so each wait moves the clock as far as it lasts.
  const pause = async (ms: number): Promise<void> => {
    clock.advance(ms)
    await clock.turn()
  }
  const { host } = fakeHost(ENV)
  const prepare = { workspaces: [dir], homes, concurrency: DEFAULT_PREPARE_CONCURRENCY, limitUsd: 5 }
  expect(await runPrepare({ ...prepare, again: false }, host, { clock, core, pause })).toBe(0)
}

describe("the arguments of answers", () => {
  const needed = ["--workspace", "one", "--versions", "rag,timeline", "--out", "answers.jsonl"]

  test("are read with a limit of five dollars and four questions at a time unless they say otherwise", () => {
    expect(DEFAULT_LIMIT_USD).toBe(5)
    expect(DEFAULT_CONCURRENCY).toBe(4)
    expect(parseAnswersArgs(needed)).toEqual({
      workspaces: ["one"],
      versions: ["rag", "timeline"],
      out: "answers.jsonl",
      limitUsd: 5,
      concurrency: 4,
      question: undefined,
      homes: undefined,
      picks: undefined,
      primary: false
    })
    expect(parseAnswersArgs([...needed, "--homes", "homes", "--picks", "picks.jsonl", "--primary"])).toMatchObject({
      homes: "homes",
      picks: "picks.jsonl",
      primary: true
    })
    expect(parseAnswersArgs([...needed, "--workspace", "two", "--limit-usd", "0.5", "--concurrency", "2"])).toMatchObject({
      workspaces: ["one", "two"],
      limitUsd: 0.5,
      concurrency: 2
    })
    expect(parseAnswersArgs(["--workspace", "one", "--versions", VERSION_NAMES.join(","), "--question", "owner"])).toMatchObject({
      versions: VERSION_NAMES,
      out: undefined,
      question: "owner"
    })
  })

  test.each([
    [["--versions", "rag", "--out", "answers.jsonl"]],
    [["--workspace", "one", "--out", "answers.jsonl"]],
    [["--workspace", "one", "--versions", "rag"]],
    [["--workspace", "one", "--versions", "rag,rag", "--out", "answers.jsonl"]],
    [["--workspace", "one", "--versions", "rag,graph", "--out", "answers.jsonl"]],
    [["--workspace", "one", "--versions", "rag,timeline-full", "--out", "answers.jsonl"]],
    [["--workspace", "one", "--versions", "wide-full", "--out", "answers.jsonl"]],
    [["--workspace", "one", "--versions", "", "--out", "answers.jsonl"]],
    [[...needed, "--limit-usd", "-1"]],
    [[...needed, "--limit-usd", "five"]],
    [[...needed, "--concurrency", "0"]],
    [[...needed, "--concurrency", "1.5"]],
    [[...needed, "--seed", "1"]],
    [[...needed, "extra"]],
    [["--workspace", "one", "--workspace", "two", "--versions", "rag", "--question", "owner"]],
    [["--workspace", "one", "--versions", "rag", "--question", ""]],
    [["--workspace", "one", "--versions", "rag", "--question", "owner", "--primary"]],
    [[...needed, "--picks", ""]],
    [[...needed, "--primary", "yes"]]
  ])("%j are not understood", (args) => {
    expect(parseAnswersArgs(args)).toBeUndefined()
  })

  test("the command line answers arguments it does not understand with its usage, and asks nothing", async () => {
    const { host, stdout, stderr } = fakeHost(ENV)

    expect(await run(["answers", "--workspace", SMALL_WORKSPACE_DIR, "--versions", "graph", "--out", "answers.jsonl"], host)).toBe(2)

    expect(stdout()).toBe("")
    expect(stderr()).toContain(
      "answers --workspace <dir> [--workspace <dir> …] --versions <a,b,…> --out <file> [--limit-usd <n>] [--concurrency <n>]"
    )
  })
})
