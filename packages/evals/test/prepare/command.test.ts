import fs from "node:fs"
import path from "node:path"
import { ProviderError } from "@kuroko/core/bench"
import { createTestPlatform, FakeClock, ScriptedLlm, type ReplyStep } from "@kuroko/core/testing"
import { describe, expect, test, vi } from "vitest"
import { z } from "zod"
import { EMBED_POLL_MS } from "../../src/answers/command"
import { run, SMALL_WORKSPACE_DIR } from "../../src/cli"
import {
  DEFAULT_PREPARE_CONCURRENCY,
  FIRST_RETRY_WAIT_MS,
  MOST_READINGS,
  parsePrepareArgs,
  runPrepare,
  type PrepareOptions
} from "../../src/prepare/command"
import { homeFiles, readPrepared, type Linking } from "../../src/prepare/homes"
import { fakeHost, ownTempFolder } from "../support"

// A run starts a whole core for each home, loads the small workspace into it and puts every unit to its extraction model.
vi.setConfig({ testTimeout: 120_000 })

type Sent = ScriptedLlm["extractRequests"][number]

// Made up, like every key in a test: it only makes the core take the stand-in for the models.
const ENV = { OPENAI_API_KEY: "made-up-key-of-the-preparation" }
// A moment after the small workspace's last, so that a load holds all of it.
const AFTER_THE_WORKSPACE = Date.parse("2026-11-07T00:00:00.000Z")
// The line of the webhook thread that settles the cap: the one decision the stand-in reads, on a question that names no topic yet.
const DECISION = "Decision: cap webhook retries at 3"
const CASSETTE_LINE = z.looseObject({ kind: z.enum(["stream", "embed"]), model: z.string() })
// Asked to wait longer than a core waits by itself, the core hands the failure straight back to the command.
const TURNED_AWAY = (): ReplyStep[] => [{ fail: new ProviderError("openai", "rate_limited", 429, 30_000) }]

/** A reply that finds the cap's decision in a unit that holds it, and nothing anywhere else. */
function decidingTheCap(request: Sent): ReplyStep[] {
  const found = new RegExp(`^\\[(\\d+)\\] [^|]* \\| [^|]* \\| .*${DECISION}`, "m").exec(request.messages[0]?.text ?? "")
  if (found?.[1] === undefined) return [JSON.stringify({ claims: [] })]
  const empty = { basis: "", person: "", date_phrase: "", date_iso: "", since_phrase: "", since_iso: "", replaces: "" }
  const claim = { line: Number(found[1]), quote: DECISION, speech_act: "decides", subject: "new", predicate: "decision", value: DECISION }
  return [JSON.stringify({ claims: [{ ...claim, new_topic: "What is the webhook retry cap?", ...empty }] })]
}

function options(given: Partial<PrepareOptions> & Pick<PrepareOptions, "homes">): PrepareOptions {
  const concurrency = DEFAULT_PREPARE_CONCURRENCY
  return { workspaces: [SMALL_WORKSPACE_DIR], linkings: ["on", "off"], concurrency, limitUsd: 5, again: false, ...given }
}

/** Runs the command on cores of test doubles, whose stand-in reads the cap's decision; `llm` scripts more before the run. */
async function prepared(given: PrepareOptions, script: (llm: ScriptedLlm) => void = () => {}) {
  const clock = new FakeClock(AFTER_THE_WORKSPACE)
  const llm = new ScriptedLlm({ clock }).extractReplyAlways(decidingTheCap)
  script(llm)
  const core = { platform: createTestPlatform({ clock }), adapters: { openai: () => llm, anthropic: () => llm } }
  const waits: number[] = []
  const pause = async (ms: number): Promise<void> => {
    waits.push(ms)
    clock.advance(0)
    await clock.turn()
  }
  const { host, stdout, stderr } = fakeHost(ENV)
  const status = await runPrepare(given, host, { clock, core, pause })
  return { status, llm, waits: waits.filter((ms) => ms !== EMBED_POLL_MS), stdout: stdout(), stderr: stderr() }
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
  test("prepares a home for each setting of linking: every unit read once, in the listing's order, and every call kept beside it", async () => {
    const homes = ownTempFolder()

    const { status, llm, stdout, stderr } = await prepared(options({ homes }))

    expect(stderr).toBe("")
    expect(status).toBe(0)
    const on = readPrepared(homeFiles(homes, "small", "on"))
    const off = readPrepared(homeFiles(homes, "small", "off"))
    expect(on).toMatchObject({ workspace: "small", linking: "on", statements: 1, stored: 1, topics: 1, unanswered: 0, skipped: 0 })
    expect(off).toMatchObject({ workspace: "small", linking: "off", statements: 1, stored: 1, topics: 1, unanswered: 0, skipped: 0 })
    expect(on?.units).toBeGreaterThan(1)
    expect(on?.read).toBe(on?.units)
    expect(on?.chunks).toBeGreaterThan(on?.units ?? 0)
    // Each home read every unit once: two homes, so twice as many readings as units.
    expect(llm.extractRequests).toHaveLength(2 * (on?.units ?? 0))
    expect(stdout).toMatch(/^small on: \d+ units \(\d+ read\), 1 statements kept, 1 topics, \d+ s, \$\d+\.\d{4}$/m)
    expect(stdout).toMatch(/^small off: \d+ units \(\d+ read\), 1 statements kept, 1 topics, \d+ s, \$\d+\.\d{4}$/m)
    expect(stdout).toMatch(/^prepared 2 of 2 homes; this run's model calls cost \$\d+\.\d{4}$/m)
    const onCalls = cassetteOf(homes, "on")
    const offCalls = cassetteOf(homes, "off")
    expect(onCalls.filter(({ kind }) => kind === "stream")).toHaveLength(on?.units ?? 0)
    expect(on?.models).toEqual([...new Set(onCalls.map(({ model }) => model))])
    expect(on?.models).toContain("gpt-6-luna")
    // Linked by meaning, the decision whose question names no topic is looked up by search, whose query is embedded; unlinked, it is not.
    expect(onCalls.filter(({ kind }) => kind === "embed").length).toBe(offCalls.filter(({ kind }) => kind === "embed").length + 1)
  })

  test("leaves a home prepared already as it is, and asks no model for it", async () => {
    const homes = ownTempFolder()
    await prepared(options({ homes, linkings: ["on"] }))
    const kept = fs.readFileSync(homeFiles(homes, "small", "on").prepared, "utf8")

    const again = await prepared(options({ homes, linkings: ["on"] }))

    expect(again.status).toBe(0)
    expect(again.llm.extractRequests).toEqual([])
    expect(again.llm.embedRequests).toEqual([])
    expect(again.stdout).toMatch(/^small on: prepared already, \d+ units/m)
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
    expect(again.llm.extractRequests).toHaveLength(readPrepared(homeFiles(homes, "small", "on"))?.units ?? -1)
    expect(fs.existsSync(path.join(homeFiles(homes, "small", "on").home, "left-behind"))).toBe(false)
    expect(fs.readFileSync(homeFiles(homes, "small", "on").cassette, "utf8")).toBe(onCassette)
    expect(fs.readFileSync(homeFiles(homes, "small", "off").prepared, "utf8")).toBe(off)
  })

  test("stops reading once the run's calls cost more than the limit, and prepares that half-prepared home again from scratch", async () => {
    const homes = ownTempFolder()
    const fresh = ownTempFolder()

    // The vectors of the load cost something already, so a limit of nothing stops the run before its first unit.
    const stopped = await prepared(options({ homes, linkings: ["on"], limitUsd: 0 }))

    expect(stopped.status).toBe(1)
    expect(stopped.llm.extractRequests).toEqual([])
    expect(stopped.stdout).toContain("small on: stopped at the limit before every unit was read, so it is prepared again from scratch\n")
    expect(stopped.stdout).toContain("stopped: this run's model calls cost more than the limit of $0\n")
    expect(fs.existsSync(homeFiles(homes, "small", "on").home)).toBe(true)
    expect(readPrepared(homeFiles(homes, "small", "on"))).toBeUndefined()

    const redone = await prepared(options({ homes, linkings: ["on"] }))
    await prepared(options({ homes: fresh, linkings: ["on"] }))

    expect(redone.status).toBe(0)
    expect(redone.stdout).toContain("small on: half-prepared, so it is prepared again from scratch\n")
    // Nothing of the stopped run is left in the cassette: it holds what a preparation from nothing holds.
    expect(cassetteOf(homes, "on")).toEqual(cassetteOf(fresh, "on"))
    expect(readPrepared(homeFiles(homes, "small", "on"))).toMatchObject({ statements: 1, topics: 1 })
  })

  test("puts a unit the provider failed to the model again after a wait that doubles, and goes on", async () => {
    const homes = ownTempFolder()

    const { status, llm, waits } = await prepared(options({ homes, linkings: ["off"] }), (scripted) => {
      scripted.extractReply(TURNED_AWAY).extractReply(TURNED_AWAY)
    })

    expect(status).toBe(0)
    expect(waits).toEqual([FIRST_RETRY_WAIT_MS, 2 * FIRST_RETRY_WAIT_MS])
    const done = readPrepared(homeFiles(homes, "small", "off"))
    expect(done?.read).toBe(done?.units)
    expect(llm.extractRequests).toHaveLength((done?.units ?? 0) + 2)
  })

  test("gives a home up once a unit has been put to the model seven times, and leaves it half-prepared", async () => {
    const homes = ownTempFolder()

    const { status, waits, stdout, stderr } = await prepared(options({ homes, linkings: ["off"] }), (scripted) => {
      scripted.extractReplyAlways(TURNED_AWAY)
    })

    expect(status).toBe(1)
    expect(MOST_READINGS).toBe(7)
    expect(waits).toEqual([1, 2, 4, 8, 16, 32].map((times) => times * FIRST_RETRY_WAIT_MS))
    expect(stderr).toMatch(/^small off: not prepared: openai call failed: \w+( \(HTTP \d+\))?\n$/)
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
    expect(llm.extractRequests).toEqual([])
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
