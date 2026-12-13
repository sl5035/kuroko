import fs from "node:fs"
import path from "node:path"
import { ProviderError } from "@kuroko/core/bench"
import { createTestPlatform, FakeClock, ScriptedLlm, type ReplyStep } from "@kuroko/core/testing"
import { describe, expect, test, vi } from "vitest"
import { z } from "zod"
import { run, SMALL_WORKSPACE_DIR } from "../../src/cli"
import { DEFAULT_PREPARE_CONCURRENCY, MOST_STILL_POLLS, parsePrepareArgs, runPrepare, type PrepareOptions } from "../../src/prepare/command"
import { homeFiles, readPrepared, type Linking } from "../../src/prepare/homes"
import { fakeHost, ownTempFolder } from "../support"
import { CAP_SETTLED, settlingTheCap } from "./support"

// A run starts a whole core for each home, loads the small workspace into it and waits while the core reads and embeds it.
vi.setConfig({ testTimeout: 120_000 })

// Made up, like every key in a test: it only makes the core take the stand-in for the models.
const ENV = { OPENAI_API_KEY: "made-up-key-of-the-preparation" }
// A moment after the small workspace's last, so that a load holds all of it.
const AFTER_THE_WORKSPACE = Date.parse("2026-11-07T00:00:00.000Z")
const CASSETTE_LINE = z.looseObject({ kind: z.enum(["stream", "embed"]), model: z.string(), failure: z.unknown().optional() })
// Asked to wait longer than a core waits by itself, the core's runner hands the failure straight back to the reading.
const TURNED_AWAY = (): ReplyStep[] => [{ fail: new ProviderError("openai", "rate_limited", 429, 30_000) }]

function options(given: Partial<PrepareOptions> & Pick<PrepareOptions, "homes">): PrepareOptions {
  const concurrency = DEFAULT_PREPARE_CONCURRENCY
  return { workspaces: [SMALL_WORKSPACE_DIR], linkings: ["on", "off"], concurrency, limitUsd: 5, again: false, ...given }
}

/** Runs the command on cores of test doubles, whose stand-in finds the cap settled; `llm` scripts more before the run. */
async function prepared(given: PrepareOptions, script: (llm: ScriptedLlm) => void = () => {}) {
  const clock = new FakeClock(AFTER_THE_WORKSPACE)
  const llm = new ScriptedLlm({ clock }).noteReplyAlways(settlingTheCap)
  script(llm)
  const core = { platform: createTestPlatform({ clock }), adapters: { openai: () => llm, anthropic: () => llm } }
  let looks = 0
  // Each wait moves the clock as far as it lasts: a meeting's stretches are read a minute after its last line.
  const pause = async (ms: number): Promise<void> => {
    looks += 1
    clock.advance(ms)
    await clock.turn()
  }
  const { host, stdout, stderr } = fakeHost(ENV)
  const status = await runPrepare(given, host, { clock, core, pause })
  return { status, llm, looks, stdout: stdout(), stderr: stderr() }
}

/** The calls a home's cassette kept, each by its kind and model. */
function cassetteOf(homes: string, linking: Linking): z.infer<typeof CASSETTE_LINE>[] {
  const text = fs.readFileSync(homeFiles(homes, "small", linking).cassette, "utf8")
  expect(text.endsWith("\n")).toBe(true)
  return text
    .trimEnd()
    .split("\n")
    .map((line) => CASSETTE_LINE.parse(JSON.parse(line)))
}

describe("pnpm eval prepare", () => {
  test("prepares a home for each setting of linking: every chunk it reads read once and every note embedded, every call kept beside it", async () => {
    const homes = ownTempFolder()

    const { status, llm, stdout, stderr } = await prepared(options({ homes }))

    expect(stderr).toBe("")
    expect(status).toBe(0)
    const on = readPrepared(homeFiles(homes, "small", "on"))
    const off = readPrepared(homeFiles(homes, "small", "off"))
    // The cap's excerpt settles it: a sentence that gives the value, and the question it answers.
    expect(on).toMatchObject({ workspace: "small", linking: "on", unanswered: 0, notes: 2 })
    expect(off).toMatchObject({ workspace: "small", linking: "off", unanswered: 0, notes: 2 })
    expect(on?.read).toBeGreaterThan(1)
    expect(on?.chunks).toBeGreaterThan(on?.read ?? 0)
    expect(off?.read).toBe(on?.read)
    // Each home read each chunk once, and nothing else was asked of a model but vectors.
    expect(llm.noteRequests).toHaveLength(2 * (on?.read ?? 0))
    expect(llm.noteRequests.filter((request) => request.messages[0]?.text.includes("cap webhook retries at 3"))).toHaveLength(2)
    expect(llm.extractRequests).toEqual([])
    expect(llm.requests).toEqual([])
    expect(stdout).toMatch(/^small on: \d+ chunks \(\d+ read, 0 unanswered\), 2 notes, \d+ s, \$\d+\.\d{4}$/m)
    expect(stdout).toMatch(/^small off: \d+ chunks \(\d+ read, 0 unanswered\), 2 notes, \d+ s, \$\d+\.\d{4}$/m)
    expect(stdout).toMatch(/^prepared 2 of 2 homes; this run's model calls cost \$\d+\.\d{4}$/m)
    const onCalls = cassetteOf(homes, "on")
    expect(onCalls.filter(({ kind }) => kind === "stream")).toHaveLength(on?.read ?? 0)
    expect(onCalls.every(({ failure }) => failure === undefined)).toBe(true)
    expect(on?.models).toEqual([...new Set(onCalls.map(({ model }) => model))])
    expect(on?.models).toContain("gpt-6-luna")
    // The vectors of the chunks and of the notes: the cap's two sentences were embedded as well.
    const embedded = llm.embedRequests.flatMap(({ texts }) => texts)
    expect(embedded.filter((text) => text === CAP_SETTLED)).toHaveLength(2)
    expect(on?.costUsd).toBeGreaterThan(0)
  })

  test("leaves a home prepared already as it is, and asks no model for it", async () => {
    const homes = ownTempFolder()
    await prepared(options({ homes, linkings: ["on"] }))
    const kept = fs.readFileSync(homeFiles(homes, "small", "on").prepared, "utf8")

    const again = await prepared(options({ homes, linkings: ["on"] }))

    expect(again.status).toBe(0)
    expect(again.llm.noteRequests).toEqual([])
    expect(again.llm.embedRequests).toEqual([])
    expect(again.stdout).toMatch(/^small on: prepared already, \d+ chunks/m)
    expect(fs.readFileSync(homeFiles(homes, "small", "on").prepared, "utf8")).toBe(kept)
  })

  test("prepares again from scratch, when asked, the homes of the settings it is given, and leaves the others as they are", async () => {
    const homes = ownTempFolder()
    await prepared(options({ homes }))
    const off = fs.readFileSync(homeFiles(homes, "small", "off").prepared, "utf8")
    const onCassette = fs.readFileSync(homeFiles(homes, "small", "on").cassette, "utf8")
    fs.writeFileSync(path.join(homeFiles(homes, "small", "on").home, "left-behind"), "")

    const again = await prepared(options({ homes, linkings: ["on"], again: true }))

    expect(again.status).toBe(0)
    expect(again.stdout).toContain("small on: prepared already, and prepared again from scratch as asked\n")
    expect(again.llm.noteRequests).toHaveLength(readPrepared(homeFiles(homes, "small", "on"))?.read ?? -1)
    expect(fs.existsSync(path.join(homeFiles(homes, "small", "on").home, "left-behind"))).toBe(false)
    expect(fs.readFileSync(homeFiles(homes, "small", "on").cassette, "utf8")).toBe(onCassette)
    expect(fs.readFileSync(homeFiles(homes, "small", "off").prepared, "utf8")).toBe(off)
  })

  test("refuses a home whose record an earlier prepare wrote, and prepares it again from scratch when asked", async () => {
    const homes = ownTempFolder()
    await prepared(options({ homes, linkings: ["on"] }))
    const files = homeFiles(homes, "small", "on")
    const { notes: _notes, ...earlier } = z.looseObject({ notes: z.number() }).parse(JSON.parse(fs.readFileSync(files.prepared, "utf8")))
    fs.writeFileSync(files.prepared, JSON.stringify({ ...earlier, units: 3, topics: 1 }))

    const refused = await prepared(options({ homes, linkings: ["on"] }))
    const redone = await prepared(options({ homes, linkings: ["on"], again: true }))

    expect(refused.status).toBe(1)
    expect(refused.stderr).toBe(
      `small on: not prepared: ${files.prepared} is not what prepare writes now: prepare the home again with --again\n`
    )
    expect(refused.llm.noteRequests).toEqual([])
    expect(redone.status).toBe(0)
    expect(redone.stdout).toContain("small on: prepared already, and prepared again from scratch as asked\n")
    expect(readPrepared(files)).toMatchObject({ notes: 2 })
  })

  test("stops once the run's calls cost more than the limit, and prepares that half-prepared home again from scratch", async () => {
    const homes = ownTempFolder()
    const fresh = ownTempFolder()

    // The vectors and readings cost something at once, so a limit of nothing stops the run at its first look past them.
    const stopped = await prepared(options({ homes, linkings: ["on"], limitUsd: 0 }))

    expect(stopped.status).toBe(1)
    expect(stopped.stdout).toContain("small on: stopped at the limit before every chunk was read, so it is prepared again from scratch\n")
    expect(stopped.stdout).toContain("stopped: this run's model calls cost more than the limit of $0\n")
    expect(fs.existsSync(homeFiles(homes, "small", "on").home)).toBe(true)
    expect(readPrepared(homeFiles(homes, "small", "on"))).toBeUndefined()

    const redone = await prepared(options({ homes, linkings: ["on"] }))
    await prepared(options({ homes: fresh, linkings: ["on"] }))

    expect(redone.status).toBe(0)
    expect(redone.stdout).toContain("small on: half-prepared, so it is prepared again from scratch\n")
    // Nothing of the stopped run is left in the cassette: it holds what a preparation from nothing holds.
    const sorted = (calls: unknown[]): string[] => calls.map((call) => JSON.stringify(call)).sort()
    expect(sorted(cassetteOf(homes, "on"))).toEqual(sorted(cassetteOf(fresh, "on")))
    expect(readPrepared(homeFiles(homes, "small", "on"))).toMatchObject({ notes: 2 })
  })

  test("waits while the core reads again the chunks the provider turned away, and prepares the home once it has", async () => {
    const homes = ownTempFolder()

    const { status, llm } = await prepared(options({ homes, linkings: ["off"] }), (scripted) => {
      scripted.noteReply(TURNED_AWAY).noteReply(TURNED_AWAY)
    })

    expect(status).toBe(0)
    const done = readPrepared(homeFiles(homes, "small", "off"))
    expect(done).toMatchObject({ unanswered: 0, notes: 2 })
    expect(llm.noteRequests).toHaveLength((done?.read ?? 0) + 2)
    // The two that were turned away are kept too, with how they failed.
    expect(cassetteOf(homes, "off").filter(({ failure }) => failure !== undefined)).toHaveLength(2)
  })

  test("gives a home up once the core's reading has not moved for twenty minutes of looks, and leaves it half-prepared", async () => {
    const homes = ownTempFolder()

    // Every reading and every vector is turned away, so the counts the run looks at stand still from its first look on.
    const { status, looks, stdout, stderr } = await prepared(options({ homes, linkings: ["off"] }), (scripted) => {
      scripted.noteReplyAlways(TURNED_AWAY)
      for (let call = 0; call < 200; call += 1) scripted.embedReply([{ fail: new ProviderError("openai", "rate_limited", 429, 30_000) }])
    })

    expect(status).toBe(1)
    expect(MOST_STILL_POLLS).toBe(4_800)
    // A wait after each look but the last: the first look finds where the work stands, and each wait is followed by one more.
    expect(looks).toBe(MOST_STILL_POLLS)
    expect(stderr).toBe(`small off: not prepared: the core's reading and embedding did not move in ${MOST_STILL_POLLS} looks at it\n`)
    expect(stdout).toMatch(/^prepared 0 of 1 homes; this run's model calls cost \$\d+\.\d{4}\n$/)
    expect(readPrepared(homeFiles(homes, "small", "off"))).toBeUndefined()
    expect(fs.existsSync(homeFiles(homes, "small", "off").home)).toBe(true)
  })

  test("refuses a home prepared from other files of its workspace, and names what to remove", async () => {
    const homes = ownTempFolder()
    const dir = path.join(ownTempFolder(), "small")
    fs.cpSync(SMALL_WORKSPACE_DIR, dir, { recursive: true })
    await prepared(options({ homes, workspaces: [dir], linkings: ["on"] }))
    fs.appendFileSync(path.join(dir, "slack.jsonl"), "\n")

    const { status, llm, stderr } = await prepared(options({ homes, workspaces: [dir], linkings: ["on"] }))

    expect(status).toBe(1)
    expect(llm.noteRequests).toEqual([])
    expect(stderr).toBe(
      `small on: not prepared: it was prepared from other files of the workspace: remove ${homeFiles(homes, "small", "on").home} or give --again to prepare it\n`
    )
  })

  test("refuses a folder of homes so deep that a core's socket would not fit, before anything is started", async () => {
    const homes = path.join(ownTempFolder(), "a".repeat(80))

    const { status, llm, stderr } = await prepared(options({ homes }))

    expect(status).toBe(1)
    expect(stderr).toMatch(/^a core's socket in .* would take \d+ bytes, 103 at most: name a shorter --homes\n$/)
    expect(llm.embedRequests).toEqual([])
    expect(fs.existsSync(homes)).toBe(false)
  })

  test("refuses a run with no key", async () => {
    const { host, stderr } = fakeHost({})

    expect(await runPrepare(options({ homes: ownTempFolder() }), host, { clock: new FakeClock(AFTER_THE_WORKSPACE) })).toBe(1)

    expect(stderr()).toBe("no key to prepare with: set OPENAI_API_KEY\n")
  })
})

describe("the arguments of prepare", () => {
  const needed = ["--workspace", "one", "--homes", "homes", "--limit-usd", "2"]

  test("are read with both settings of linking and four homes at a time unless they say otherwise", () => {
    expect(parsePrepareArgs(needed)).toEqual({
      workspaces: ["one"],
      homes: "homes",
      linkings: ["on", "off"],
      concurrency: 4,
      limitUsd: 2,
      again: false
    })
    expect(parsePrepareArgs([...needed, "--workspace", "two", "--linking", "off", "--concurrency", "2", "--again"])).toEqual({
      workspaces: ["one", "two"],
      homes: "homes",
      linkings: ["off"],
      concurrency: 2,
      limitUsd: 2,
      again: true
    })
    expect(parsePrepareArgs([...needed, "--linking", "on"])).toMatchObject({ linkings: ["on"] })
    expect(parsePrepareArgs([...needed, "--linking", "both"])).toMatchObject({ linkings: ["on", "off"] })
  })

  test.each([
    [["--homes", "homes", "--limit-usd", "2"]],
    [["--workspace", "one", "--limit-usd", "2"]],
    [["--workspace", "one", "--homes", "homes"]],
    [["--workspace", "one", "--homes", "", "--limit-usd", "2"]],
    [[...needed, "--linking", "sometimes"]],
    [[...needed, "--linking", "constructor"]],
    [[...needed, "--concurrency", "0"]],
    [[...needed, "--again=yes"]],
    [["--workspace", "one", "--homes", "homes", "--limit-usd", "two"]],
    [[...needed, "extra"]]
  ])("%j are not understood", (args) => {
    expect(parsePrepareArgs(args)).toBeUndefined()
  })

  test("the command line answers arguments it does not understand with its usage, and starts nothing", async () => {
    const { host, stdout, stderr } = fakeHost(ENV)

    expect(await run(["prepare", "--workspace", SMALL_WORKSPACE_DIR, "--homes", ownTempFolder()], host)).toBe(2)

    expect(stdout()).toBe("")
    expect(stderr()).toContain("prepare --workspace <dir> [--workspace <dir> …] --homes <dir> [--linking on|off|both]")
  })
})
