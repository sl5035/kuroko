import { createHash } from "node:crypto"
import type { DoctorCheck, MethodResult } from "@kuroko/protocol"
import { describe, expect, it } from "vitest"
import {
  exportedLogs,
  exportFiles,
  type AppFacts,
  type CoreReportFile,
  type ExportedLog,
  type ExportInput
} from "../src/main/diagnostics/files"
import type { Identity } from "../src/main/diagnostics/scrub"
import { DEFAULT_SHORTCUTS, type SettingsView } from "../src/shared/types"

/** What the shell knows of itself and this Mac, made up. */
const APP: AppFacts = {
  appVersion: "0.1.0",
  packaged: true,
  electron: "44.12.1",
  chromium: "146.0.7680.80",
  node: "24.11.1",
  macos: "26.1.0",
  arch: "arm64",
  memoryBytes: 17_179_869_184,
  uptimeSeconds: 93_784
}
/** The shell's settings, made up: a microphone chosen by its id, and a shortcut whose keys another app holds. */
const SETTINGS: SettingsView = {
  audioSource: "both",
  audioDeviceId: "abc123def",
  stealth: true,
  autoLaunch: false,
  shortcuts: { ...DEFAULT_SHORTCUTS, listen: "Control+Option+L" },
  shortcutConflicts: ["listen"]
}
/** One of the shell's checks, made up. */
const CHECKS: DoctorCheck[] = [
  { id: "disk", status: "ok", code: "disk_ok", fields: { freeBytes: 120_000_000_000, neededBytes: 5_000_000_000 } }
]
/** What an export holds of a core that did not answer. */
const CORE: CoreReportFile = { answered: false, state: "restarting" }
/** What a core says of its health, made up. */
const HEALTH: MethodResult<"health"> = {
  status: "ok",
  coreVersion: "0.1.0",
  uptimeMs: 93_784_000,
  schemaVersion: 9,
  vectorSearch: true,
  eventLoopDelayMs: { p50: 0.4, p99: 7.9 },
  jobs: { pending: 0, running: 0, failed: 0 },
  sttProvider: "deepgram",
  session: "idle",
  models: { answer: true, embedding: false },
  vectors: { embedded: 0, waiting: 0 },
  backups: { newestAt: null, owed: false, failed: false, secondFolder: "none" }
}
/** What a core's report says, made up. */
const REPORT: MethodResult<"diagnostics.report"> = {
  store: { schemaVersion: 9, databaseBytes: 48_234_496, logBytes: 0, freePages: 3, rows: { chunk: 388 } },
  jobs: [],
  accounts: [],
  settings: {
    roles: { "answer.fast": null, "answer.deep": null, classify: null, extract: null },
    embedding: null,
    sttProvider: null,
    keyterms: false,
    ownTerms: 0,
    blockedTerms: 0,
    withdraw: false,
    notesLength: 0,
    endpoints: { models: ["openai"], stt: [], sources: [] }
  },
  modelCalls: [],
  speech: [],
  vectors: null,
  hosts: ["api.openai.com"],
  otherHosts: 1
}
const CREATED_AT = "2026-12-08T14:03:22.123Z"
/** A user, a Mac and an address set in place of a provider's, made up. */
const IDENTITY: Identity = { home: "/Users/canary-user", user: "canary-user", host: "canary-host.local", endpoints: ["proxy.example"] }
/** A record of the core's log, as its logger writes one and as an export holds it. */
const CORE_LINE = JSON.stringify({ t: CREATED_AT, level: "info", scope: "http", event: "request", status: 200, durationMs: 41 })
/** The core's logs as an export holds them, made up: the newest with a line, and lines left out of two. */
const LOGS: ExportedLog[] = [
  { name: "core.log", text: `${CORE_LINE}\n`, leftOut: 1 },
  { name: "core.log.1", text: "", leftOut: 0 },
  { name: "core.log.2", text: `${CORE_LINE}\n${CORE_LINE}\n`, leftOut: 2 },
  { name: "core.log.3", text: `${CORE_LINE}\n`, leftOut: 0 }
]

/** The files of an export made at CREATED_AT of the facts above, or of those the test changes, by their paths. */
function filesOf(changed: Partial<Omit<ExportInput, "createdAt">> = {}): Map<string, string> {
  return exportFiles({
    createdAt: CREATED_AT,
    identity: IDENTITY,
    app: APP,
    settings: SETTINGS,
    checks: CHECKS,
    core: CORE,
    logs: LOGS,
    ...changed
  })
}

/** A file's text, which the test needs there. */
function textOf(files: Map<string, string>, path: string): string {
  const text = files.get(path)
  if (text === undefined) throw new Error(`The export has no ${path}`)
  return text
}

/** A file as a manifest lists it: its path, its size in bytes, and the SHA-256 of those bytes in hexadecimal. */
function listed(files: Map<string, string>, path: string): { path: string; bytes: number; sha256: string } {
  const bytes = Buffer.from(textOf(files, path))
  return { path, bytes: bytes.length, sha256: createHash("sha256").update(bytes).digest("hex") }
}

describe("the files of a diagnostics export", () => {
  // Built from a list of allowed facts: a file that is not on it is something nobody decided to put in.
  it("are the README, the manifest, the app's facts, the shell's settings, its checks, the core's report and its logs, and no other", () => {
    expect([...filesOf().keys()].sort()).toEqual([
      "README.txt",
      "app.json",
      "checks.json",
      "core-report.json",
      "logs/core.log",
      "logs/core.log.1",
      "logs/core.log.2",
      "logs/core.log.3",
      "manifest.json",
      "shell-settings.json"
    ])
  })

  it("have a manifest that names its rules, when they were written and by which version, and each other file with its size and SHA-256", () => {
    const files = filesOf()

    expect(JSON.parse(textOf(files, "manifest.json"))).toEqual({
      rules: 1,
      createdAt: CREATED_AT,
      appVersion: "0.1.0",
      files: [
        listed(files, "README.txt"),
        listed(files, "app.json"),
        listed(files, "checks.json"),
        listed(files, "core-report.json"),
        listed(files, "logs/core.log"),
        listed(files, "logs/core.log.1"),
        listed(files, "logs/core.log.2"),
        listed(files, "logs/core.log.3"),
        listed(files, "shell-settings.json")
      ],
      linesLeftOut: { core: 3, shell: 0 }
    })
  })

  it("have a manifest that counts the lines left out of the core's logs and of the shell's apart", () => {
    const logs: ExportedLog[] = [...LOGS, { name: "shell.log", text: "", leftOut: 4 }, { name: "shell.log.1", text: "", leftOut: 5 }]

    expect(JSON.parse(textOf(filesOf({ logs }), "manifest.json"))).toMatchObject({ linesLeftOut: { core: 3, shell: 9 } })
  })

  it("hold each log under logs/ as it was given", () => {
    const files = filesOf()

    expect(LOGS.map(({ name }) => textOf(files, `logs/${name}`))).toEqual(LOGS.map(({ text }) => text))
  })

  // The core's answers and the shell's facts may name a folder or a host of their own accord.
  it("have every string of every JSON file scrubbed, a member's name among them", () => {
    const files = filesOf({
      app: { ...APP, appVersion: "0.1.0-canary-host" },
      settings: { ...SETTINGS, shortcuts: { ...SETTINGS.shortcuts, listen: "Canary-User" } },
      checks: [{ id: "disk", status: "warn", code: "disk_low", fields: { folder: "/Users/canary-user/Library" } }],
      core: {
        answered: true,
        health: HEALTH,
        report: { ...REPORT, store: { ...REPORT.store, rows: { "canary-user": 1 } }, hosts: ["api.openai.com", "PROXY.example"] }
      }
    })
    const json = [...files].filter(([path]) => path.endsWith(".json"))

    expect(json.map(([path]) => path).sort()).toEqual([
      "app.json",
      "checks.json",
      "core-report.json",
      "manifest.json",
      "shell-settings.json"
    ])
    for (const [, text] of json) expect(text.toLowerCase()).not.toMatch(/canary-user|canary-host|proxy\.example/)
    expect(JSON.parse(textOf(files, "checks.json"))).toEqual({
      checks: [{ id: "disk", status: "warn", code: "disk_low", fields: { folder: "~/Library" } }]
    })
    expect(JSON.parse(textOf(files, "manifest.json"))).toMatchObject({ appVersion: "0.1.0-<mac>" })
    expect(JSON.parse(textOf(files, "shell-settings.json"))).toMatchObject({ shortcuts: { listen: "<user>" } })
    expect(JSON.parse(textOf(files, "core-report.json"))).toMatchObject({
      report: { store: { rows: { "<user>": 1 } }, hosts: ["api.openai.com", "<endpoint>"] }
    })
  })

  // A size in characters would not match the file a reader holds wherever a fact holds a letter beyond ASCII.
  it("have a manifest that counts each file's size in bytes", () => {
    const files = filesOf({ app: { ...APP, macos: "26.1.0 (Bêta)" } })
    const manifest = JSON.parse(textOf(files, "manifest.json")) as { files: Array<{ path: string; bytes: number }> }

    expect(manifest.files.find(({ path }) => path === "app.json")?.bytes).toBe(textOf(files, "app.json").length + 1)
  })

  it("hold the app's facts as they were given, as JSON written out with a line break at its end", () => {
    expect(textOf(filesOf(), "app.json")).toBe(`${JSON.stringify(APP, null, 2)}\n`)
  })

  // A device's id marks this Mac's microphone wherever the zip goes: whether one was chosen is all a reader needs.
  it("hold the shell's settings with whether a microphone was chosen, and never the microphone's id", () => {
    const files = filesOf()

    expect(JSON.parse(textOf(files, "shell-settings.json"))).toEqual({
      audioSource: "both",
      microphone: "chosen",
      stealth: true,
      autoLaunch: false,
      shortcuts: { ...DEFAULT_SHORTCUTS, listen: "Control+Option+L" },
      shortcutConflicts: ["listen"]
    })
    expect([...files.values()].join("\n")).not.toContain("abc123def")
  })

  it("say the microphone is the default one when the settings name none", () => {
    const files = filesOf({ settings: { ...SETTINGS, audioDeviceId: "" } })

    expect(JSON.parse(textOf(files, "shell-settings.json"))).toMatchObject({ microphone: "default" })
  })

  it("hold the shell's checks as they were given", () => {
    expect(JSON.parse(textOf(filesOf(), "checks.json"))).toEqual({ checks: CHECKS })
  })

  it("hold what the core said of itself as it was given: here, the state of a core that did not answer", () => {
    expect(textOf(filesOf(), "core-report.json")).toBe(`${JSON.stringify({ answered: false, state: "restarting" }, null, 2)}\n`)
  })

  it("open with a README that says when they were written", () => {
    const readme = textOf(filesOf(), "README.txt")

    expect(readme).toMatch(/^Kuroko diagnostics, written 2026-12-08T14:03:22\.123Z\.\n/)
    expect(readme).toMatch(/[^\n]\n$/)
  })
})

describe("the logs of a diagnostics export", () => {
  /** A log of as many records of the core's log as the test asks for, each numbered. */
  function coreLines(count: number): string {
    return Array.from(
      { length: count },
      (_, line) => `${JSON.stringify({ t: CREATED_AT, level: "info", scope: "http", event: "request", line })}\n`
    ).join("")
  }

  it("are each of the core's logs with every record rebuilt, and each line that is none left out and counted, log by log", async () => {
    const record = JSON.stringify({
      t: CREATED_AT,
      level: "warn",
      scope: "store",
      event: "backup_file_not_removed",
      file: "/Users/canary-user/x"
    })
    const rebuilt = JSON.stringify({ t: CREATED_AT, level: "warn", scope: "store", event: "backup_file_not_removed", file: "~/x" })

    const logs = await exportedLogs(
      [
        { name: "core.log", text: `${CORE_LINE}\nnot a record of the core's\n${record}\n` },
        { name: "core.log.1", text: "" },
        // Cut short by a crash as it was written.
        { name: "core.log.2", text: `${CORE_LINE}\n{"t":"2026-12-08T14:03` }
      ],
      IDENTITY,
      async () => {}
    )

    expect(logs).toEqual([
      { name: "core.log", text: `${CORE_LINE}\n${rebuilt}\n`, leftOut: 1 },
      { name: "core.log.1", text: "", leftOut: 0 },
      { name: "core.log.2", text: `${CORE_LINE}\n`, leftOut: 1 }
    ])
  })

  // Rewriting a whole log at once held a thread for a second or more, and the shell's thread carries a meeting's audio.
  it("let the event loop turn after every 5,000 lines, counted across the logs: not after 4,999", async () => {
    let turns = 0
    const turn = async (): Promise<void> => void (turns += 1)

    await exportedLogs(
      [
        { name: "core.log", text: coreLines(2_500) },
        { name: "core.log.1", text: coreLines(2_499) }
      ],
      IDENTITY,
      turn
    )
    expect(turns).toBe(0)

    await exportedLogs(
      [
        { name: "core.log", text: coreLines(2_500) },
        { name: "core.log.1", text: coreLines(2_500) }
      ],
      IDENTITY,
      turn
    )
    expect(turns).toBe(1)
  })
})
