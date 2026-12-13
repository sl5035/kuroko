import fs from "node:fs"
import path from "node:path"
import { ProviderError } from "@kuroko/core/bench"
import { createTestPlatform, FakeClock, recordedNotes, ScriptedLlm, startTestCore } from "@kuroko/core/testing"
import { describe, expect, test, vi } from "vitest"
import { z } from "zod"
import { run, SMALL_WORKSPACE_DIR } from "../../src/cli"
import { NOTES_RECORDING, parseRecordNotesArgs, recordNotes, type RecordNotesSeams } from "../../src/notes/command"
import { fakeHost, ownTempFolder } from "../support"
import { CAP_SETTLED, settlingTheCap } from "../prepare/support"

// A run starts a whole core, loads the small workspace into it and waits while the core reads it, a meeting's stretches a minute late.
vi.setConfig({ testTimeout: 120_000 })

// Made up, like every key in a test: it only makes the core take the stand-in for the models.
const ENV = { OPENAI_API_KEY: "made-up-key-of-the-notes" }
// A moment after the small workspace's last, so that a load holds all of it.
const AFTER_THE_WORKSPACE = Date.parse("2026-11-07T00:00:00.000Z")
const LINE_SCHEMA = z.looseObject({
  kind: z.string(),
  model: z.string(),
  failure: z.unknown().optional(),
  events: z.array(z.looseObject({ type: z.string(), text: z.string().optional() }))
})
// Each look at the core moves the clock this far: as far as the command waits between two looks.
const STEP_MS = 250

/** Runs the command on a core of test doubles whose stand-in finds the cap settled; `script` scripts more before the run. */
async function recorded(limitUsd: number, script: (llm: ScriptedLlm) => void = () => {}) {
  const clock = new FakeClock(AFTER_THE_WORKSPACE)
  const llm = new ScriptedLlm({ clock, name: "openai" }).noteReplyAlways(settlingTheCap)
  script(llm)
  const seams: RecordNotesSeams = {
    workspaceDir: SMALL_WORKSPACE_DIR,
    recordingFile: path.join(ownTempFolder(), "notes", "small.jsonl"),
    clock,
    core: { platform: createTestPlatform({ clock }), adapters: { openai: () => llm, anthropic: () => llm } },
    async pause(ms) {
      clock.advance(ms)
      await clock.turn()
    }
  }
  const { host, stdout, stderr } = fakeHost(ENV)
  const status = await recordNotes({ limitUsd }, host, seams)
  return { status, llm, file: seams.recordingFile, stdout: stdout(), stderr: stderr() }
}

function linesOf(file: string): string[] {
  return fs.readFileSync(file, "utf8").trimEnd().split("\n")
}

describe("pnpm eval record-notes", () => {
  test("has a core read every chunk it reads of the small workspace once, and keeps each call with its model and raw reply", async () => {
    const { status, llm, file, stdout, stderr } = await recorded(1)

    expect(stderr).toBe("")
    expect(status).toBe(0)
    const calls = linesOf(file).map((line) => LINE_SCHEMA.parse(JSON.parse(line)))
    expect(calls.length).toBeGreaterThan(1)
    expect(calls).toHaveLength(llm.noteRequests.length)
    expect(calls.every(({ kind, model, failure }) => kind === "stream" && model === "gpt-6-luna" && failure === undefined)).toBe(true)
    expect(calls.filter(({ events }) => events.some(({ text }) => text?.includes(CAP_SETTLED) === true))).toHaveLength(1)
    // No vector extension: nothing is embedded, and nothing but readings is asked.
    expect(llm.embedRequests).toEqual([])
    expect(llm.extractRequests).toEqual([])
    expect(llm.requests).toEqual([])
    const [counts, cost, wrote, rest] = stdout.split("\n")
    expect(counts).toBe(`${calls.length} chunks read, 0 unanswered, 2 notes, in ${calls.length} calls`)
    expect(cost).toMatch(/^the calls cost \$\d+\.\d{4}$/)
    expect([wrote, rest]).toEqual([`wrote ${file}`, ""])
  })

  test("keeps nothing when a call failed, since a replay would answer it otherwise than it ran", async () => {
    const { status, file, stderr } = await recorded(1, (llm) => llm.noteReply([{ fail: new ProviderError("openai", "unavailable", 503) }]))

    expect(status).toBe(1)
    expect(stderr).toBe("nothing was kept: a call failed, and a replay would answer it otherwise than it ran\n")
    expect(fs.existsSync(file)).toBe(false)
  })

  test("keeps nothing once the calls cost more than the limit", async () => {
    const { status, file, stderr } = await recorded(0)

    expect(status).toBe(1)
    expect(stderr).toBe("nothing was kept: the calls cost more than the limit of $0\n")
    expect(fs.existsSync(file)).toBe(false)
  })

  test("refuses a run with no key", async () => {
    const { host, stderr } = fakeHost({})
    const clock = new FakeClock(AFTER_THE_WORKSPACE)

    const status = await recordNotes({ limitUsd: 1 }, host, { workspaceDir: SMALL_WORKSPACE_DIR, recordingFile: "unused", clock })

    expect(status).toBe(1)
    expect(stderr()).toBe("no key to read the notes with: set OPENAI_API_KEY\n")
  })

  test("the kept recording answers every reading of the small workspace, each from its own reply, with no provider reached", async () => {
    const lines = linesOf(NOTES_RECORDING)
    const clock = new FakeClock(AFTER_THE_WORKSPACE)
    const testCore = await startTestCore({ devMethods: true, clock, readLoadedWorkspaces: true })
    try {
      testCore.providers.openai.noteReplyAlways(recordedNotes(lines))
      await testCore.client.call("secrets.set", { name: "openai.apiKey", value: ENV.OPENAI_API_KEY })
      await testCore.client.call("dev.seed", { path: SMALL_WORKSPACE_DIR })
      // A meeting's stretches are read a minute after its last line; a reply the recording lacks would leave its chunk waiting.
      for (let looks = 0; looks < 400 && (await testCore.client.call("health", {})).notes.waiting > 0; looks += 1) {
        clock.advance(STEP_MS)
        await clock.turn()
      }

      const { notes } = await testCore.client.call("health", {})
      expect(notes.waiting).toBe(0)
      expect(notes.read).toBeGreaterThan(1)
      expect(testCore.providers.openai.noteRequests).toHaveLength(lines.length)
    } finally {
      await testCore.stop()
    }
  })
})

describe("the arguments of record-notes", () => {
  test("are read with the limit they give", () => {
    expect(parseRecordNotesArgs(["--limit-usd", "0.5"])).toEqual({ limitUsd: 0.5 })
  })

  test.each([[[]], [["--limit-usd", "half"]], [["--limit-usd"]], [["--limit-usd", "1", "extra"]], [["--limit-usd", "1", "--again"]]])(
    "%j are not understood",
    (args) => {
      expect(parseRecordNotesArgs(args)).toBeUndefined()
    }
  )

  test("the command line answers arguments it does not understand with its usage, and starts nothing", async () => {
    const { host, stdout, stderr } = fakeHost(ENV)

    expect(await run(["record-notes"], host)).toBe(2)

    expect(stdout()).toBe("")
    expect(stderr()).toContain("record-notes --limit-usd <n>")
  })
})
