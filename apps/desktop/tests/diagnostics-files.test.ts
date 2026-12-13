import { createHash } from "node:crypto"
import fs from "node:fs"
import path from "node:path"
import type { DoctorCheck, MethodResult } from "@kuroko/protocol"
import { describe, expect, it } from "vitest"
import { exportFacts } from "../src/main/diagnostics/exporter"
import {
  exportedLogs,
  exportFiles,
  unknownHosts,
  type AppFacts,
  type CoreReportFile,
  type ExportedLog,
  type ExportInput
} from "../src/main/diagnostics/files"
import { endpointHosts, type Identity } from "../src/main/diagnostics/scrub"
import { captureConsole, Logger } from "../src/main/services/logger"
import { DEFAULT_SHORTCUTS, type SettingsView } from "../src/shared/types"
import { ownTestCore } from "./ownTestCore"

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
  setupFinished: true,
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
  notes: { read: 0, waiting: 0, failing: 0, failure: null, unembedded: 0 },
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
  otherHosts: 1,
  knownHosts: ["api.anthropic.com", "api.openai.com"]
}
const CREATED_AT = "2026-12-08T14:03:22.123Z"
/** A user, a Mac, the microphone the settings above chose and an address set in place of a provider's, made up. */
const IDENTITY: Identity = {
  home: "/Users/canary-user",
  user: "canary-user",
  host: "canary-host.local",
  microphoneId: "abc123def",
  endpoints: ["proxy.example"]
}
/** A record of the core's log, as its logger writes one and as an export holds it. */
const CORE_LINE = JSON.stringify({ t: CREATED_AT, level: "info", scope: "http", event: "request", status: 200, durationMs: 41 })
/** A line of the shell's log, as its logger writes one and as an export holds it. */
const SHELL_LINE = `${CREATED_AT} INFO  [app] starting`
/** The core's logs and the shell's as an export holds them, made up: the core's newest with a line, and lines left out of two. */
const LOGS: ExportedLog[] = [
  { name: "core.log", text: `${CORE_LINE}\n`, leftOut: 1 },
  { name: "core.log.1", text: "", leftOut: 0 },
  { name: "core.log.2", text: `${CORE_LINE}\n${CORE_LINE}\n`, leftOut: 2 },
  { name: "core.log.3", text: `${CORE_LINE}\n`, leftOut: 0 },
  { name: "shell.log", text: `${SHELL_LINE}\n`, leftOut: 0 },
  { name: "shell.log.1", text: "", leftOut: 0 },
  { name: "shell.log.2", text: `${SHELL_LINE}\n${SHELL_LINE}\n`, leftOut: 0 },
  { name: "shell.log.3", text: `${SHELL_LINE}\n`, leftOut: 0 }
]
/** Every file an export may hold, by its path inside its folder. */
const EXPORTED_NAMES = [
  "README.txt",
  "app.json",
  "checks.json",
  "core-report.json",
  "logs/core.log",
  "logs/core.log.1",
  "logs/core.log.2",
  "logs/core.log.3",
  "logs/shell.log",
  "logs/shell.log.1",
  "logs/shell.log.2",
  "logs/shell.log.3",
  "manifest.json",
  "shell-settings.json"
]

/** A made-up word for each thing an export must never hold, none a word of Kuroko's; the user and the Mac are IDENTITY's. */
const PLANTED = {
  endpoint: "stintharbour",
  coreKey: "godwitsands",
  key: "dunlinmarsh",
  token: "whimbrelquay",
  microphone: "wagtailmoor",
  earlierMicrophone: "pipitridge",
  earlierEndpoint: "shearwaterspit",
  window: "kestrelfen",
  ui: "ploverbank",
  console: "sanderlingcove",
  coreTail: "turnstonebay",
  shellTail: "knotwillow",
  reading: "curlewheath",
  user: "canary-user",
  mac: "canary-host"
} as const
/** The host of the address the canary sweep sets in place of OpenAI's. */
const ENDPOINT_HOST = `${PLANTED.endpoint}.example`
/** The host of an address set in place of Anthropic's before the export, and since removed. */
const EARLIER_ENDPOINT_HOST = `${PLANTED.earlierEndpoint}.example`
// Key-shaped values are assembled here, so that no file in the repository holds anything a secret scanner would flag.
const KEY = `sk-Fixture0${PLANTED.key.repeat(2)}`
const TOKEN = `ghp_Fixt${PLANTED.token.repeat(2)}`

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

/** A log's text once its logger's stream has written `last`: the loop turns until then, and no look waits on a clock. */
async function loggedUpTo(file: string, last: string): Promise<string> {
  const text = (): string => (fs.existsSync(file) ? fs.readFileSync(file, "utf8") : "")
  while (!text().includes(last)) await new Promise((resolve) => setImmediate(resolve))
  return text()
}

/** Fails when a file is not on the closed list, or holds a planted word in any letter case, naming the word's kind and the file. */
function expectNothingPlantedIn(files: Map<string, string>): void {
  for (const [name, text] of files) {
    expect(EXPORTED_NAMES).toContain(name)
    for (const [kind, word] of Object.entries(PLANTED)) expect(text.toLowerCase(), `${name} holds the ${kind}`).not.toContain(word)
  }
}

/** A file as a manifest lists it: its path, its size in bytes, and the SHA-256 of those bytes in hexadecimal. */
function listed(files: Map<string, string>, path: string): { path: string; bytes: number; sha256: string } {
  const bytes = Buffer.from(textOf(files, path))
  return { path, bytes: bytes.length, sha256: createHash("sha256").update(bytes).digest("hex") }
}

describe("the files of a diagnostics export", () => {
  // Built from a list of allowed facts: a file that is not on it is something nobody decided to put in.
  it("are the README, the manifest, the app's facts, the shell's settings and checks, the core's report and both logs, and no other", () => {
    expect([...filesOf().keys()].sort()).toEqual(EXPORTED_NAMES)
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
        listed(files, "logs/shell.log"),
        listed(files, "logs/shell.log.1"),
        listed(files, "logs/shell.log.2"),
        listed(files, "logs/shell.log.3"),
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

  /** A log of as many lines of the shell's log as the test asks for, each numbered. */
  function shellLines(count: number): string {
    return Array.from({ length: count }, (_, line) => `${SHELL_LINE} ${line}\n`).join("")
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

  it("are each of the shell's logs with its own scopes' lines scrubbed, any other's cut to its length, and the rest left out", async () => {
    const logs = await exportedLogs(
      [
        {
          name: "shell.log",
          text: `${SHELL_LINE} in /Users/canary-user\n${CREATED_AT} WARN  [renderer:chat] said made-up words\nnot a line\n`
        },
        // Written before the shell named the microphone as chosen or not.
        { name: "shell.log.1", text: `${CREATED_AT} INFO  [settings] changed {"device":"abc123def"}\n${CREATED_AT} INFO  [app` }
      ],
      IDENTITY,
      async () => {}
    )

    expect(logs).toEqual([
      { name: "shell.log", text: `${SHELL_LINE} in ~\n${CREATED_AT} WARN  [renderer:chat] [18 characters left out]\n`, leftOut: 1 },
      { name: "shell.log.1", text: `${CREATED_AT} INFO  [settings] changed {"device":"<microphone>"}\n`, leftOut: 1 }
    ])
  })

  it("count the shell's lines with the core's between two turns of the event loop: none for 4,999, one for 5,000", async () => {
    let turns = 0
    const turn = async (): Promise<void> => void (turns += 1)

    await exportedLogs(
      [
        { name: "core.log", text: coreLines(2_500) },
        { name: "shell.log", text: shellLines(2_499) }
      ],
      IDENTITY,
      turn
    )
    expect(turns).toBe(0)

    await exportedLogs(
      [
        { name: "core.log", text: coreLines(2_500) },
        { name: "shell.log", text: shellLines(2_500) }
      ],
      IDENTITY,
      turn
    )
    expect(turns).toBe(1)
  })
})

describe("the hosts the core's logs name that are none of Kuroko's own", () => {
  /** A record of the core's log with the members the test gives. */
  function record(members: Record<string, unknown>): string {
    return JSON.stringify({ t: CREATED_AT, level: "info", scope: "http", event: "request", ...members })
  }

  it("are the hostname of each host and hosts member that Kuroko's own tables do not hold, lowercased, once, across the logs", async () => {
    const hosts = await unknownHosts(
      [
        {
          name: "core.log",
          text: [
            record({ host: "API.OpenAI.com" }),
            record({ host: "Old-Proxy.Example:8443" }),
            record({ message: "request to else.example refused" }),
            record({ host: null })
          ].join("\n")
        },
        { name: "core.log.2", text: `${record({ hosts: "old-proxy.example old-stt.example" })}\nnot a record of the core's\n` }
      ],
      ["api.openai.com"],
      async () => {}
    )

    expect(hosts).toEqual(["old-proxy.example", "old-stt.example"])
  })

  // Reading a whole log at once held a thread for a second or more, and the shell's thread carries a meeting's audio.
  it("let the event loop turn after every 5,000 lines, counted across the logs: not after 4,999", async () => {
    let turns = 0
    const turn = async (): Promise<void> => void (turns += 1)
    const lines = (count: number): string => `${record({ host: "api.openai.com" })}\n`.repeat(count)

    await unknownHosts(
      [
        { name: "core.log", text: lines(2_500) },
        { name: "core.log.1", text: lines(2_499) }
      ],
      ["api.openai.com"],
      turn
    )
    expect(turns).toBe(0)

    await unknownHosts(
      [
        { name: "core.log", text: lines(2_500) },
        { name: "core.log.1", text: lines(2_500) }
      ],
      ["api.openai.com"],
      turn
    )
    expect(turns).toBe(1)
  })
})

describe("the shell half of the canary sweep", () => {
  it("leaves nothing planted in any file of the zip, of earlier settings too, with the hosts the core set known and with none", async () => {
    const { client, home } = await ownTestCore()
    await client.call("settings.set", { changes: { "models.endpoints": { openai: `https://${ENDPOINT_HOST}/v1` } } })
    await client.call("secrets.set", { name: "openai.apiKey", value: `sk-Fixture0${PLANTED.coreKey.repeat(2)}` })
    // The core builds a client for the address, and puts its host on the allow-list, once the provider is asked for.
    await client.call("models.list", { provider: "openai" })
    const [health, report, { settings }] = await Promise.all([
      client.call("health", {}),
      client.call("diagnostics.report", {}),
      client.call("settings.get", {})
    ])

    // The core's lines as its logger writes them, where it names the address's host, an error's message, a long string and keys.
    const coreText = [
      {
        t: CREATED_AT,
        level: "info",
        scope: "models",
        event: "provider_built",
        provider: "openai",
        hosts: ENDPOINT_HOST,
        ownAddress: false
      },
      { t: CREATED_AT, level: "info", scope: "http", event: "request", host: ENDPOINT_HOST, method: "POST", status: 200, durationMs: 412 },
      // An address set before the settings the core holds now, which they no longer name.
      {
        t: CREATED_AT,
        level: "info",
        scope: "models",
        event: "provider_built",
        provider: "anthropic",
        hosts: EARLIER_ENDPOINT_HOST,
        ownAddress: false
      },
      {
        t: CREATED_AT,
        level: "warn",
        scope: "ws",
        event: "error",
        host: `${EARLIER_ENDPOINT_HOST}:8443`,
        error: "HostNotAllowedError",
        message: `request to ${EARLIER_ENDPOINT_HOST}:8443 refused: the host is not on the allow-list`
      },
      {
        t: CREATED_AT,
        level: "error",
        scope: "rpc",
        event: "handler_failed",
        method: "models.list",
        error: "RpcError",
        message: `the endpoint the settings give openai may not be used: ${ENDPOINT_HOST.toUpperCase()} is not allowed`
      },
      {
        t: CREATED_AT,
        level: "warn",
        scope: "store",
        event: "backup_file_not_removed",
        file: "/Users/canary-user/Library/Application Support/Kuroko/backups/kuroko.db",
        account: "canary-user",
        machine: "canary-host.local"
      },
      { t: CREATED_AT, level: "warn", scope: "models", event: "call_failed", error: "ProviderError", detail: `key ${KEY}, token ${TOKEN}` },
      { t: CREATED_AT, level: "error", scope: "jobs", event: "job_failed", kind: "embed", reason: `${"a".repeat(200)} ${PLANTED.coreTail}` }
    ]
      .map((record) => `${JSON.stringify(record)}\n`)
      .join("")
      // Cut short as the core stopped.
      .concat(`{"t":"2026-12-08T14:03\n`)

    // The shell's lines through its own logger, in the forms its code writes them.
    const file = path.join(home, "logs", "shell.log")
    const logger = new Logger(file, "info", false)
    logger.info("app", "starting", { version: "0.1.0", electron: "44.12.1", packaged: true })
    // As the shell wrote a change of settings before it named the microphone as chosen or not, the earlier choice first.
    logger.info("settings", "changed", { source: "both", device: PLANTED.earlierMicrophone, stealth: true })
    logger.info("settings", "changed", { source: "both", device: PLANTED.microphone, stealth: true })
    logger.warn("renderer:chat", `Uncaught Error: ${PLANTED.window}\n${CREATED_AT} INFO  [app] ${PLANTED.window} (index.js:12)`)
    logger.error("ui:settings", "diagnostics not exported", { name: "Error", message: `${PLANTED.ui} refused` })
    // What reaches the console, as the shell captures it, in a text that begins with the name of one of the shell's own scopes.
    const terminal: Pick<Console, "log" | "info" | "warn" | "error"> = { log: () => {}, info: () => {}, warn: () => {}, error: () => {} }
    captureConsole(logger, terminal)
    terminal.error(`[app] uncaught: Error: ${PLANTED.console}`)
    logger.error(
      "app",
      "start-up failed",
      new Error(`EACCES: /Users/canary-user/Library/Kuroko on canary-host.local as canary-user, key ${KEY}, token ${TOKEN}`)
    )
    logger.error("core", `start failed: KurokoError: ${"a".repeat(500)} ${PLANTED.shellTail}`)
    // The shell's facts as an export reads them: three readings of its checks fail in words of their own, logged by its logger.
    const facts = await exportFacts({
      app: () => APP,
      settings: () => ({ ...SETTINGS, audioDeviceId: PLANTED.microphone }),
      shellChecks: {
        home,
        fileVault: () => Promise.resolve("off"),
        freeBytes: () => {
          throw Object.assign(new Error(`EACCES: permission denied, statfs '/Users/canary-user/${PLANTED.reading}'`), { code: "EACCES" })
        },
        fileBytes: () => 0,
        mediaAccess: (device) => {
          if (device === "screen") throw new Error(`${PLANTED.reading} on canary-host.local`)
          return "granted"
        },
        systemAudio: () => "silent",
        keychain: {
          isAsyncEncryptionAvailable: () => Promise.resolve(true),
          encryptStringAsync: () => Promise.reject(new Error(`${PLANTED.reading} in the keychain of canary-user`)),
          decryptStringAsync: () => Promise.reject(new Error(`${PLANTED.reading} in the keychain of canary-user`))
        },
        // An export opens no saved key: a vault it read would fail the sweep.
        vault: {
          held: () => {
            throw new Error("an export listed the saved keys")
          },
          open: () => {
            throw new Error("an export opened a saved key")
          }
        },
        loginItem: () => "not-registered",
        autoLaunch: () => true,
        logger
      }
    })()
    logger.info("app", "quitting")
    const logged = await loggedUpTo(file, "[app] quitting")
    // A line of a stack the shell's logger once wrote as it came, and one cut short as the app stopped.
    const shellText = `${logged}    at quokka (/Users/canary-user/index.js:12:5)\n${CREATED_AT.slice(0, 15)}`

    /**
     * The files of an export of the two logs and of what the core answered, with the hosts it set in providers' stead and those
     * its log names that are none of Kuroko's own, as an export finds them; or none.
     */
    const exported = async (endpoints: string[] | null): Promise<Map<string, string>> => {
      const earlier = await unknownHosts([{ name: "core.log", text: coreText }], report.knownHosts, async () => {})
      const identity: Identity = {
        ...IDENTITY,
        microphoneId: PLANTED.microphone,
        endpoints: endpoints === null ? null : [...endpoints, ...earlier]
      }
      const logs = await exportedLogs(
        [
          { name: "core.log", text: coreText },
          { name: "shell.log", text: shellText }
        ],
        identity,
        async () => {}
      )
      return exportFiles({ createdAt: CREATED_AT, identity, ...facts, core: { answered: true, health, report }, logs })
    }
    const known = await exported(endpointHosts(settings))
    const unknown = await exported(null)

    // What says the sweep looked where the lines were: the core had the address's host on its allow-list, and each line was kept.
    expect({ endpoints: endpointHosts(settings), otherHosts: report.otherHosts }).toEqual({ endpoints: [ENDPOINT_HOST], otherHosts: 1 })
    expect(textOf(known, "logs/core.log")).toContain('"hosts":"<endpoint>"')
    expect(textOf(unknown, "logs/core.log")).toContain('"hosts":"[20 characters left out]"')
    for (const files of [known, unknown]) {
      expect(textOf(files, "logs/core.log").split("\n")).toHaveLength(9)
      expect(textOf(files, "logs/shell.log").split("\n")).toHaveLength(13)
      expect(textOf(files, "logs/shell.log")).toContain(
        'INFO  [settings] changed {"source":"both","device":"<microphone>","stealth":true}\n'
      )
      expect(textOf(files, "logs/shell.log")).toContain('WARN  [doctor] reading_failed {"check":"disk","error":"EACCES"}\n')
      expect(textOf(files, "logs/shell.log")).toContain('WARN  [doctor] reading_failed {"check":"screen","error":"Error"}\n')
      expect(textOf(files, "logs/shell.log")).toContain('WARN  [doctor] reading_failed {"check":"keychain","error":"Error"}\n')
      expect(JSON.parse(textOf(files, "checks.json"))).toEqual({ checks: facts.checks })
      expect(facts.checks.map(({ id, code }) => `${id} ${code}`)).toEqual([
        "filevault off",
        "disk disk_unknown",
        "microphone granted",
        "screen unknown",
        "system_audio silent",
        "keychain keychain_unavailable",
        "login_item removed"
      ])
      expect(JSON.parse(textOf(files, "manifest.json"))).toMatchObject({ linesLeftOut: { core: 1, shell: 2 } })
      expectNothingPlantedIn(files)
    }
  })
})
