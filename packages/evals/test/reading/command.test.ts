import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { homePaths, readDecisionClaims } from "@kuroko/core/bench"
import { createTestPlatform, FakeClock, ScriptedLlm, type ReplyStep } from "@kuroko/core/testing"
import { describe, expect, onTestFinished, test, vi } from "vitest"
import { run, SMALL_WORKSPACE_DIR } from "../../src/cli"
import { headingOf } from "../../src/generate/team/tell"
import { generateTeamWorkspace } from "../../src/generate/team/workspace"
import { runPrepare } from "../../src/prepare/command"
import { homeFiles, workspaceHash, type Linking, type Prepared } from "../../src/prepare/homes"
import { parseReadingArgs } from "../../src/reading/command"
import { pooledScore, scoreReading } from "../../src/reading/score"
import { readingTruth, type TrueLookAlike, type TrueStatement } from "../../src/reading/truth"
import { emitWorkspace, workspaceFiles } from "../../src/workspaces/emit"
import { readForFacts } from "../prepare/support"
import { fakeHost, ownTempFolder } from "../support"

// The last test prepares two homes of a whole team workspace, each on a core of its own that reads every unit.
vi.setConfig({ testTimeout: 120_000 })

const SEED = 1001
const TEAM = generateTeamWorkspace(SEED, "practice", 0)
const TRUTH = readingTruth(TEAM)
const EMITTED = emitWorkspace(TEAM.world)
// Made up, like every key in a test: it only makes the core take the stand-in for the models.
const ENV = { OPENAI_API_KEY: "made-up-key-of-the-reading" }

/** The workspace's files in a folder of the test's own named after it, as `generate team` writes them. */
function writtenWorkspace(): string {
  const dir = path.join(ownTempFolder(), `team-${SEED}`)
  fs.mkdirSync(dir, { recursive: true })
  for (const [name, text] of Object.entries(workspaceFiles(TEAM.world))) fs.writeFileSync(path.join(dir, name), text)
  return dir
}

/** A folder of homes as short as the system's temporary one allows, removed when the test finishes: a core's socket lies in each home. */
function shortTempFolder(): string {
  const folder = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), "r-"))
  onTestFinished(() => fs.rmSync(folder, { recursive: true, force: true }))
  return folder
}

/** What a home's preparation came to, as `prepare` keeps it beside the home, from the files given by their hash. */
function keptPrepared(homes: string, linking: Linking, hash: string): void {
  const prepared: Prepared = {
    workspace: `team-${SEED}`,
    linking,
    workspaceHash: hash,
    chunks: 1,
    read: 1,
    unanswered: 0,
    notes: 0,
    seconds: 1,
    costUsd: null,
    models: [],
    commit: null
  }
  const files = homeFiles(homes, `team-${SEED}`, linking)
  fs.mkdirSync(path.dirname(files.prepared), { recursive: true })
  fs.writeFileSync(files.prepared, `${JSON.stringify(prepared)}\n`)
}

/** The text of the message, the meeting's line or the paragraph of the document's last version that a line of the truth went to. */
function lineOf(told: TrueStatement | TrueLookAlike): string {
  const events = [...EMITTED.events.slack, ...EMITTED.events.meeting, ...EMITTED.events.gdrive].filter(
    ({ objectId }) => objectId === told.object.objectId
  )
  const text = events.at(-1)?.payload
  if (text === undefined || text === null || !("text" in text)) throw new Error(`no text of ${told.object.objectId}`)
  if (!("place" in told) || told.place !== "document") return text.text
  const decision = TEAM.plans.flatMap((plan) => plan.decisions).find(({ key }) => key === told.decision)
  const heading = `## ${headingOf(decision?.topic.name ?? "")}\n\n`
  const section = text.text.slice(text.text.indexOf(heading) + heading.length)
  return section.split("\n\n")[0] ?? ""
}

describe("the arguments of pnpm eval reading", () => {
  test.each([
    [["--workspace", "a", "--homes", "h", "--out", "o"], { workspaces: ["a"], homes: "h", out: "o" }],
    [["--workspace", "a", "--workspace", "b", "--out", "o", "--homes", "h"], { workspaces: ["a", "b"], homes: "h", out: "o" }]
  ])("%j are read", (argv, options) => {
    expect(parseReadingArgs(argv)).toEqual(options)
  })

  test.each([
    [[]],
    [["--homes", "h", "--out", "o"]],
    [["--workspace", "a", "--out", "o"]],
    [["--workspace", "a", "--homes", "h"]],
    [["--workspace", "a", "--homes", "", "--out", "o"]],
    [["--workspace", "a", "--homes", "h", "--out", ""]],
    [["--workspace", "a", "--homes", "h", "--out", "o", "extra"]],
    [["--workspace", "a", "--homes", "h", "--out", "o", "--linking", "on"]]
  ])("%j are not understood", (argv) => {
    expect(parseReadingArgs(argv)).toBeUndefined()
  })
})

describe("pnpm eval reading refuses before it reads anything", () => {
  test("a workspace that is no team workspace of a set's seed", async () => {
    const out = path.join(ownTempFolder(), "reading")
    const { host, stdout, stderr } = fakeHost()

    expect(await run(["reading", "--workspace", SMALL_WORKSPACE_DIR, "--homes", ownTempFolder(), "--out", out], host)).toBe(1)

    expect(stderr()).toBe(`${SMALL_WORKSPACE_DIR} holds small, which is no team workspace of a seed of a set\n`)
    expect(stdout()).toBe("")
    expect(fs.readdirSync(path.dirname(out))).toEqual([])
  })

  test.each([
    ["a stream that differs", (dir: string) => fs.appendFileSync(path.join(dir, "slack.jsonl"), "\n")],
    ["a stream the generator does not write", (dir: string) => fs.writeFileSync(path.join(dir, "notion.jsonl"), "")]
  ])("a team workspace with %s", async (_, change) => {
    const dir = writtenWorkspace()
    change(dir)
    const homes = ownTempFolder()
    for (const linking of ["on", "off"] as const) keptPrepared(homes, linking, workspaceHash(dir))
    const { host, stderr } = fakeHost()

    expect(await run(["reading", "--workspace", dir, "--homes", homes, "--out", path.join(homes, "reading")], host)).toBe(1)

    expect(stderr()).toBe(`${dir} holds other files than the generator writes for team-${SEED} at any level of chatter\n`)
    expect(fs.existsSync(path.join(homes, "reading.json"))).toBe(false)
  })

  test("a home that is not prepared, and one prepared from other files, naming each", async () => {
    const dir = writtenWorkspace()
    const homes = ownTempFolder()
    keptPrepared(homes, "on", "a-hash-of-other-files")
    const { host, stderr } = fakeHost()

    expect(await run(["reading", "--workspace", dir, "--homes", homes, "--out", path.join(homes, "reading")], host)).toBe(1)

    expect(stderr()).toBe(
      [
        `${homeFiles(homes, `team-${SEED}`, "on").home} was prepared from other files than ${dir}`,
        `${homeFiles(homes, `team-${SEED}`, "off").home} is not prepared`,
        ""
      ].join("\n")
    )
    keptPrepared(homes, "on", workspaceHash(dir))
    const again = fakeHost()
    expect(await run(["reading", "--workspace", dir, "--homes", homes, "--out", path.join(homes, "reading")], again.host)).toBe(1)
    expect(again.stderr()).toBe(`${homeFiles(homes, `team-${SEED}`, "off").home} is not prepared\n`)
    expect(fs.existsSync(path.join(homes, "reading.json"))).toBe(false)
  })
})

describe("pnpm eval reading on homes prepare made", () => {
  test("measures each home's claims against the generator's truth, writes the result and its tables, and prints the tables", async () => {
    const dir = writtenWorkspace()
    const homes = shortTempFolder()
    // Read as decisions: a first statement in chat, an echo or other look-alike line, and a decision's section of the document.
    const first = TRUTH.statements.find(({ place, wording }) => place === "chat" && wording === "first")
    const written = TRUTH.statements.find(
      ({ place, inLastVersion, decision }) => place === "document" && inLastVersion && decision !== first?.decision
    )
    const later = TRUTH.lookAlikes.find(({ place }) => place === "chat")
    if (first === undefined || written === undefined || later === undefined) throw new Error("the workspace lacks a line the test reads")
    const read = [
      { words: lineOf(first), act: "decides", question: "how was this settled" },
      { words: lineOf(written), act: "states", question: "what was agreed here" },
      { words: lineOf(later), act: "states", question: "what holds for it now" }
    ]
    const clock = new FakeClock(Date.parse(TEAM.world.end) + 86_400_000)
    const llm = new ScriptedLlm({ clock }).extractReplyAlways((request) => decisionsOf(request, read))
    const core = { platform: createTestPlatform({ clock }), adapters: { openai: () => llm, anthropic: () => llm } }
    // A meeting's stretches are read a minute after its last line, so each wait moves the clock as far as it lasts.
    const pause = async (ms: number): Promise<void> => {
      clock.advance(ms)
      await clock.turn()
    }
    const options = { workspaces: [dir], homes, linkings: ["on", "off"] as Linking[], concurrency: 2, limitUsd: 5, again: false }
    const preparing = fakeHost(ENV)
    const prepared = await runPrepare(options, preparing.host, { clock, core, pause })
    expect({ prepared, stderr: preparing.stderr() }).toEqual({ prepared: 0, stderr: "" })
    await readForFacts(homes, `team-${SEED}`, options.linkings, core)
    const out = path.join(ownTempFolder(), "results", "practice")
    const { host, stdout, stderr } = fakeHost()

    expect(await run(["reading", "--workspace", dir, "--homes", homes, "--out", out], host)).toBe(0)

    expect(stderr()).toBe("")
    const result: unknown = JSON.parse(fs.readFileSync(`${out}.json`, "utf8"))
    const scoreOf = (linking: Linking) =>
      scoreReading(TRUTH, readDecisionClaims(homePaths(homeFiles(homes, `team-${SEED}`, linking).home).dbFile))
    const [on, off] = [scoreOf("on"), scoreOf("off")]
    expect(result).toMatchObject({
      workspaces: [{ workspace: `team-${SEED}`, seed: SEED, set: "practice", chatter: 0, homes: { on, off } }],
      pooled: JSON.parse(JSON.stringify({ on: pooledScore([on]), off: pooledScore([off]) }))
    })
    for (const score of [on, off]) {
      expect(score.claims).toBe(3)
      expect(score.statements.all).toEqual({
        hits: 2,
        n: TRUTH.statements.filter(({ inLastVersion }) => inLastVersion).length,
        share: expect.any(Number)
      })
      expect([score.statements.byPlace.chat.hits, score.statements.byPlace.document.hits, score.statements.byWording.first.hits]).toEqual([
        1,
        1,
        written.wording === "first" ? 2 : 1
      ])
      expect(score.lookAlikes.all).toEqual({
        lines: { hits: 1, n: TRUTH.lookAlikes.length, share: 1 / TRUTH.lookAlikes.length },
        speechActs: { states: 1 }
      })
      expect(score.linking).toMatchObject({ claims: 2, topicsPerDecision: { "1": 2 }, decisionsPerTopic: { "1": 2 } })
      expect(score.otherClaims).toBe(0)
    }
    const tables = fs.readFileSync(`${out}.md`, "utf8")
    expect(stdout()).toBe(tables)
    expect(tables).toContain(`| team-${SEED} | on | ${on.statements.all.share?.toFixed(2)} (2/${on.statements.all.n}) |`)
    expect(tables).toContain(`| pooled | off | ${off.statements.all.share?.toFixed(2)} (2/${off.statements.all.n}; `)
    const replaced = TRUTH.statements.filter(({ inLastVersion }) => !inLastVersion).length
    expect(tables).toContain(`left out: ${replaced} of the ${TRUTH.statements.length} statements told, pooled.\n`)
  })
})

/** A reply of the extraction model that reads each of the lines given as a decision where the unit holds it, and nothing else. */
function decisionsOf(
  request: ScriptedLlm["extractRequests"][number],
  read: readonly { words: string; act: string; question: string }[]
): ReplyStep[] {
  const text = request.messages[0]?.text ?? ""
  const empty = { basis: "", person: "", date_phrase: "", date_iso: "", since_phrase: "", since_iso: "", replaces: "" }
  const claims = read.flatMap(({ words, act, question }) => {
    const found = new RegExp(`^\\[(\\d+)\\] [^|]* \\| [^|]* \\| ${escaped(words.replace(/\s+/g, " ").trim())}$`, "m").exec(text)
    if (found?.[1] === undefined) return []
    return [
      {
        line: Number(found[1]),
        quote: words,
        speech_act: act,
        subject: "new",
        new_topic: question,
        predicate: "decision",
        value: words,
        ...empty
      }
    ]
  })
  return [JSON.stringify({ claims })]
}

function escaped(text: string): string {
  return text.replaceAll(/[.*+?^${}()|[\]\\]/g, "\\$&")
}
