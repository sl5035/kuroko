import { execFile, execFileSync } from "node:child_process"
import fs from "node:fs"
import path from "node:path"
import { promisify } from "node:util"
import type { DoctorCheck, MethodResult } from "@kuroko/protocol"
import { describe, expect, it, vi } from "vitest"
import { diagnosticsExporter, dittoArchive, exportFacts, type ExporterDeps } from "../src/main/diagnostics/exporter"
import type { AppFacts } from "../src/main/diagnostics/files"
import type { ShellCheckDeps } from "../src/main/doctor/shellChecks"
import { DEFAULT_SETTINGS, type CoreState, type SettingsView } from "../src/shared/types"
import { manualTimers } from "./manualTimers"
import { ownTempHome } from "./ownTestCore"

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
/** The shell's settings as it shows them, with no shortcut taken by another app. */
const SETTINGS: SettingsView = { ...DEFAULT_SETTINGS, shortcutConflicts: [] }
/** What the core says of its health, made up. */
const HEALTH: MethodResult<"health"> = {
  status: "ok",
  coreVersion: "0.1.0",
  uptimeMs: 93_784_000,
  schemaVersion: 9,
  vectorSearch: true,
  eventLoopDelayMs: { p50: 0.4, p99: 7.9 },
  jobs: { pending: 2, running: 0, failed: 1 },
  sttProvider: "deepgram",
  session: "idle",
  models: { answer: true, embedding: true },
  vectors: { embedded: 388, waiting: 2 },
  notes: { read: 380, waiting: 8, failing: 0, failure: null, unembedded: 3 },
  backups: { newestAt: null, owed: false, failed: false, secondFolder: "none" }
}
/** What the core's report says, made up. */
const REPORT: MethodResult<"diagnostics.report"> = {
  store: { schemaVersion: 9, databaseBytes: 48_234_496, logBytes: 4_128_272, freePages: 3, rows: { chunk: 388, event: 410 } },
  jobs: [{ kind: "sync", status: "failed", count: 1, oldestRunAt: null, errors: { auth_failed: 1 } }],
  accounts: [],
  settings: {
    roles: {
      "answer.fast": { provider: "openai", model: "made-up-wombat-2", effort: "low" },
      "answer.deep": null,
      classify: null,
      extract: null
    },
    embedding: { provider: "openai", model: "made-up-numbat-embedding", dimensions: 512 },
    sttProvider: "deepgram",
    keyterms: false,
    ownTerms: 0,
    blockedTerms: 0,
    withdraw: false,
    notesLength: 0,
    endpoints: { models: [], stt: [], sources: [] }
  },
  modelCalls: [],
  speech: [],
  vectors: { model: "made-up-numbat-embedding", dimensions: 512, embedded: 388, waiting: 2 },
  hosts: ["api.deepgram.com", "api.openai.com"],
  otherHosts: 0,
  knownHosts: ["api.anthropic.com", "api.deepgram.com", "api.openai.com"]
}
/** 14:03:22.123 on 8 December 2026, UTC: an export made then is named to the second. */
const NOW = Date.UTC(2026, 11, 8, 14, 3, 22, 123)
const NAME = "kuroko-diagnostics-2026-12-08T14-03-22Z"
/** What the stand-in for ditto writes as the zip. */
const ZIP_TEXT = "made-up zip"
/** The zips of four earlier exports, oldest first. */
const EARLIER_ZIPS = [
  "kuroko-diagnostics-2026-12-04T09-00-00Z.zip",
  "kuroko-diagnostics-2026-12-05T09-00-00Z.zip",
  "kuroko-diagnostics-2026-12-06T09-00-00Z.zip",
  "kuroko-diagnostics-2026-12-07T09-00-00Z.zip"
]

/** A file's or a folder's permissions, as `ls -l` shows them in digits. */
function modeOf(file: string): number {
  return fs.statSync(file).mode & 0o777
}

/**
 * What an archive was handed: the folder with its permissions, those of its folder of logs if it had one, and each of its
 * files, as they were then, and the zip's path.
 */
interface Archived {
  folder: string
  zip: string
  folderMode: number
  logsMode: number | null
  files: Array<{ name: string; mode: number; text: string }>
}

/** The files under a folder, by their path inside it, each with its permissions and its text. */
function filesIn(folder: string, inside = ""): Archived["files"] {
  return fs
    .readdirSync(path.join(folder, inside), { withFileTypes: true })
    .sort((one, other) => (one.name < other.name ? -1 : 1))
    .flatMap((entry) => {
      const name = path.join(inside, entry.name)
      const file = path.join(folder, name)
      return entry.isDirectory() ? filesIn(folder, name) : [{ name, mode: modeOf(file), text: fs.readFileSync(file, "utf8") }]
    })
}

/** The text of a file an archive was handed. */
function fileIn(archived: Archived, name: string): string {
  const file = archived.files.find((handed) => handed.name === name)
  if (file === undefined) throw new Error(`The archive was handed no ${name}`)
  return file.text
}

/** One turn of the event loop: what a timer that ran has set off is over by then, where no core is asked. */
function turn(): Promise<void> {
  return new Promise((resolve) => setImmediate(resolve))
}

/** Zips as earlier exports left them in a diagnostics folder, made at the times their names say. */
function zipsMadeBefore(folder: string, names: string[]): void {
  fs.mkdirSync(folder, { recursive: true })
  for (const name of names) fs.writeFileSync(path.join(folder, name), ZIP_TEXT, { mode: 0o600 })
}

/** A line of the core's log as its logger writes one, made at the time of the export: a record of a request, unless the test says. */
function coreLine(members: Record<string, unknown> = {}): string {
  return JSON.stringify({ t: "2026-12-08T14:03:22.123Z", level: "info", scope: "http", event: "request", status: 200, ...members })
}

/** A line of the shell's log as its logger writes one, made at the time of the export. */
function shellLine(scope: string, rest: string, level = "INFO "): string {
  return `2026-12-08T14:03:22.123Z ${level} [${scope}] ${rest}`
}

/**
 * What the shell's checks read, each answering at once: FileVault on, a disk with room, both devices allowed, sound heard, a
 * Keychain that cannot seal, the vault the test gives, and a login item macOS starts.
 */
function shellReadings(vault: ShellCheckDeps["vault"]): ShellCheckDeps {
  return {
    home: "/Users/canary-user/Library/Application Support/Kuroko",
    fileVault: () => Promise.resolve("on"),
    freeBytes: () => 120_000_000_000,
    fileBytes: () => 0,
    mediaAccess: () => "granted",
    systemAudio: () => "heard",
    keychain: {
      isAsyncEncryptionAvailable: () => Promise.resolve(false),
      encryptStringAsync: () => Promise.reject(new Error("the Keychain sealed nothing")),
      decryptStringAsync: () => Promise.reject(new Error("the Keychain opened nothing"))
    },
    vault,
    loginItem: () => "enabled",
    autoLaunch: () => true,
    logger: { warn: () => {} }
  }
}

/** An error as Node's file system gives one: its code is what Kuroko names it by. */
function failure(code: string): Error {
  return Object.assign(new Error(`${code}: made-up failure of a quokka-word file`), { code })
}

/**
 * An exporter on a data folder of the test's own, with a core that answers at once and an archive that keeps what it was
 * handed and writes the zip as ditto does, for every user of the Mac to read, which the export then makes the user's alone.
 */
function exporterOn(overrides: Partial<ExporterDeps> = {}) {
  const { home, paths } = ownTempHome()
  const shellLog = path.join(paths.logsDir, "shell.log")
  const clock = { now: NOW }
  const timers = manualTimers()
  const archived: Archived[] = []
  const logged: unknown[][] = []
  const deps: ExporterDeps = {
    home,
    shellLog,
    now: () => clock.now,
    setTimer: timers.setTimer,
    identity: () => ({ home: "/Users/canary-user", user: "canary-user", host: "canary-host.local", microphoneId: "abc123def" }),
    turn,
    facts: async () => ({ app: APP, settings: SETTINGS, checks: [] }),
    askCore: async () => ({ health: HEALTH, report: REPORT, endpoints: ["proxy.example"] }),
    coreState: () => "ready",
    archive: async (folder, zip) => {
      const logs = path.join(folder, "logs")
      archived.push({
        folder,
        zip,
        folderMode: modeOf(folder),
        logsMode: fs.existsSync(logs) ? modeOf(logs) : null,
        files: filesIn(folder)
      })
      fs.writeFileSync(zip, ZIP_TEXT)
      fs.chmodSync(zip, 0o644)
    },
    reveal: vi.fn(),
    logger: {
      info: (...line: unknown[]) => void logged.push(["info", ...line]),
      warn: (...line: unknown[]) => void logged.push(["warn", ...line])
    },
    ...overrides
  }
  const folder = path.join(home, "diagnostics")
  return { folder, coreLog: paths.coreLog, shellLog, clock, timers, archived, logged, deps, exportDiagnostics: diagnosticsExporter(deps) }
}

describe("a diagnostics export", () => {
  it("is a zip in the data folder's diagnostics folder, named for the second it was made in, and shown in Finder", async () => {
    const { folder, archived, deps, exportDiagnostics } = exporterOn()

    expect(await exportDiagnostics()).toEqual({ ok: true, name: `${NAME}.zip` })

    expect(archived.map((handed) => [handed.folder, handed.zip])).toEqual([[path.join(folder, NAME), path.join(folder, `${NAME}.zip`)]])
    expect(fs.readFileSync(path.join(folder, `${NAME}.zip`), "utf8")).toBe(ZIP_TEXT)
    expect(deps.reveal).toHaveBeenCalledExactlyOnceWith(path.join(folder, `${NAME}.zip`))
  })

  // Its files hold what the logs held: no other user of this Mac may read them while they are staged, or in the zip.
  it("is staged in a folder only this user may open, each file of which only this user may read", async () => {
    const { folder, archived, exportDiagnostics } = exporterOn()

    await exportDiagnostics()

    expect(modeOf(folder)).toBe(0o700)
    expect(archived[0].folderMode).toBe(0o700)
    expect(archived[0].files.map(({ name, mode }) => [name, mode])).toEqual([
      ["README.txt", 0o600],
      ["app.json", 0o600],
      ["checks.json", 0o600],
      ["core-report.json", 0o600],
      ["manifest.json", 0o600],
      ["shell-settings.json", 0o600]
    ])
  })

  it("is made this user's alone in a diagnostics folder that was there with wider permissions", async () => {
    const { folder, exportDiagnostics } = exporterOn()
    fs.mkdirSync(folder, { mode: 0o755 })
    fs.chmodSync(folder, 0o755)

    await exportDiagnostics()

    expect(modeOf(folder)).toBe(0o700)
  })

  it("holds the facts read for it, and the time it was made in", async () => {
    const { archived, exportDiagnostics } = exporterOn()

    await exportDiagnostics()

    const [readme, app] = archived[0].files
    expect(JSON.parse(app.text)).toEqual(APP)
    expect(readme.text).toContain("2026-12-08T14:03:22.123Z")
  })

  // Opening a saved key may seal it again, which writes vault.json: an export reads the shell's facts and changes none.
  it("holds the shell's checks but the saved keys', and neither lists nor opens a saved key", async () => {
    const vault = {
      held: vi.fn((): string[] | null => {
        throw new Error("an export listed the saved keys")
      }),
      open: vi.fn((): Promise<string | null> => {
        throw new Error("an export opened a saved key")
      })
    }
    const { archived, exportDiagnostics } = exporterOn({
      facts: exportFacts({ app: () => APP, settings: () => SETTINGS, shellChecks: shellReadings(vault) })
    })

    expect(await exportDiagnostics()).toEqual({ ok: true, name: `${NAME}.zip` })

    const { checks } = JSON.parse(fileIn(archived[0], "checks.json")) as { checks: DoctorCheck[] }
    expect(checks.map(({ id, code }) => `${id} ${code}`)).toEqual([
      "filevault on",
      "disk disk_ok",
      "microphone granted",
      "screen granted",
      "system_audio heard",
      "keychain keychain_unavailable",
      "login_item enabled"
    ])
    expect(JSON.parse(fileIn(archived[0], "app.json"))).toEqual(APP)
    expect(vault.held).not.toHaveBeenCalled()
    expect(vault.open).not.toHaveBeenCalled()
  })

  it("holds the core's health and its report as the core answered them, asked of it once", async () => {
    const askCore = vi.fn(async () => ({ health: HEALTH, report: REPORT, endpoints: [] }))
    const { archived, timers, exportDiagnostics } = exporterOn({ askCore })

    await exportDiagnostics()

    expect(JSON.parse(fileIn(archived[0], "core-report.json"))).toEqual({ answered: true, health: HEALTH, report: REPORT })
    expect(askCore).toHaveBeenCalledOnce()
    expect(timers.pending()).toBe(0)
  })

  // As long as a window waits for any answer of the core's: a core that is suspended or stuck answers nothing.
  it("holds the core's state in place of its answers once the core has not answered in 15,000 ms: not at 14,999", async () => {
    const core: { state: CoreState } = { state: "ready" }
    const { folder, timers, archived, exportDiagnostics } = exporterOn({
      askCore: () => new Promise(() => {}),
      coreState: () => core.state
    })
    let reply: unknown
    void exportDiagnostics().then((answered) => (reply = answered))

    timers.advance(14_999)
    await turn()
    expect(reply).toBeUndefined()
    // Nothing is staged while the core is waited on.
    expect(fs.existsSync(folder)).toBe(false)

    core.state = "restarting"
    timers.advance(1)
    await turn()
    expect(reply).toEqual({ ok: true, name: `${NAME}.zip` })
    expect(JSON.parse(fileIn(archived[0], "core-report.json"))).toEqual({ answered: false, state: "restarting" })
  })

  it("holds the core's state at once when the core refuses, or none is connected to ask", async () => {
    const { timers, archived, exportDiagnostics } = exporterOn({
      askCore: () => Promise.reject(new Error("no core is connected")),
      coreState: () => "failed"
    })

    expect(await exportDiagnostics()).toEqual({ ok: true, name: `${NAME}.zip` })

    expect(JSON.parse(fileIn(archived[0], "core-report.json"))).toEqual({ answered: false, state: "failed" })
    expect(timers.pending()).toBe(0)
  })

  it("leaves no staged folder once its zip is written, and the zip readable by this user alone", async () => {
    const { folder, exportDiagnostics } = exporterOn()

    await exportDiagnostics()

    expect(fs.readdirSync(folder)).toEqual([`${NAME}.zip`])
    expect(modeOf(path.join(folder, `${NAME}.zip`))).toBe(0o600)
  })

  // A run that stopped half way, the app quitting or the Mac losing power, left its files out of any zip.
  it("removes a folder an earlier export left staged, and leaves whatever else the diagnostics folder holds", async () => {
    const { folder, exportDiagnostics } = exporterOn()
    const left = path.join(folder, "kuroko-diagnostics-2026-12-07T09-00-00Z")
    fs.mkdirSync(path.join(left, "logs"), { recursive: true })
    fs.writeFileSync(path.join(left, "logs", "core.log"), "a line of a quokka-word log\n")
    fs.mkdirSync(path.join(folder, "kept"))
    fs.writeFileSync(path.join(folder, "kuroko-diagnostics-notes.txt"), "made up\n")

    await exportDiagnostics()

    expect(fs.readdirSync(folder).sort()).toEqual(["kept", `${NAME}.zip`, "kuroko-diagnostics-notes.txt"])
  })

  // Each zip holds what the logs held: older ones go rather than pile up.
  it("keeps the three newest zips, the one just written among them, and removes the older ones and nothing else", async () => {
    const { folder, exportDiagnostics } = exporterOn()
    zipsMadeBefore(folder, EARLIER_ZIPS)
    fs.writeFileSync(path.join(folder, "kuroko-diagnostics-sent-to-support.zip"), "made up\n")

    await exportDiagnostics()

    expect(fs.readdirSync(folder).sort()).toEqual([
      "kuroko-diagnostics-2026-12-06T09-00-00Z.zip",
      "kuroko-diagnostics-2026-12-07T09-00-00Z.zip",
      `${NAME}.zip`,
      "kuroko-diagnostics-sent-to-support.zip"
    ])
  })

  // A clock set back since the older ones were written names the new zip as older than they are.
  it("keeps the zip just written whatever its name, and the two newest of the others", async () => {
    const { folder, deps, exportDiagnostics } = exporterOn()
    zipsMadeBefore(folder, [
      "kuroko-diagnostics-2027-01-01T09-00-00Z.zip",
      "kuroko-diagnostics-2027-01-02T09-00-00Z.zip",
      "kuroko-diagnostics-2027-01-03T09-00-00Z.zip",
      "kuroko-diagnostics-2027-01-04T09-00-00Z.zip"
    ])

    await exportDiagnostics()

    expect(fs.readdirSync(folder).sort()).toEqual([
      `${NAME}.zip`,
      "kuroko-diagnostics-2027-01-03T09-00-00Z.zip",
      "kuroko-diagnostics-2027-01-04T09-00-00Z.zip"
    ])
    expect(deps.reveal).toHaveBeenCalledExactlyOnceWith(path.join(folder, `${NAME}.zip`))
  })

  it("is written once for two presses at once, and both are answered with its zip", async () => {
    const { archived, exportDiagnostics } = exporterOn()

    const replies = await Promise.all([exportDiagnostics(), exportDiagnostics()])

    expect(replies).toEqual([
      { ok: true, name: `${NAME}.zip` },
      { ok: true, name: `${NAME}.zip` }
    ])
    expect(archived).toHaveLength(1)
  })

  it("is written again for a press after the last one has ended", async () => {
    const { folder, clock, exportDiagnostics } = exporterOn()

    await exportDiagnostics()
    clock.now = NOW + 1_000
    expect(await exportDiagnostics()).toEqual({ ok: true, name: "kuroko-diagnostics-2026-12-08T14-03-23Z.zip" })

    expect(fs.readdirSync(folder).sort()).toEqual([`${NAME}.zip`, "kuroko-diagnostics-2026-12-08T14-03-23Z.zip"])
  })

  it("logs how many files the zip holds, its size and how many lines it left out of each kind of log, and nothing else", async () => {
    const { logged, exportDiagnostics } = exporterOn()

    await exportDiagnostics()

    expect(logged).toEqual([
      ["info", "diagnostics", "exported", { files: 6, bytes: ZIP_TEXT.length, coreLinesLeftOut: 0, shellLinesLeftOut: 0 }]
    ])
  })

  it("logs how many lines of the core's logs were none of its records, across the logs", async () => {
    const { coreLog, logged, exportDiagnostics } = exporterOn()
    fs.writeFileSync(coreLog, `${coreLine()}\nnot a record of the core's\n`)
    fs.writeFileSync(`${coreLog}.1`, `{"t":\n${coreLine()}\n{"t":\n`)

    await exportDiagnostics()

    expect(logged).toEqual([
      ["info", "diagnostics", "exported", { files: 8, bytes: ZIP_TEXT.length, coreLinesLeftOut: 3, shellLinesLeftOut: 0 }]
    ])
  })
})

describe("the core's logs in a diagnostics export", () => {
  it("are the core's log and the shell's, each with the three before it that are there, in a folder only this user may open", async () => {
    const { coreLog, shellLog, archived, exportDiagnostics } = exporterOn()
    for (const file of [coreLog, `${coreLog}.1`, `${coreLog}.3`, `${coreLog}.4`]) fs.writeFileSync(file, `${coreLine()}\n`)
    for (const file of [shellLog, `${shellLog}.2`, `${shellLog}.4`]) fs.writeFileSync(file, `${shellLine("app", "starting")}\n`)

    await exportDiagnostics()

    expect(archived[0].logsMode).toBe(0o700)
    expect(archived[0].files.filter(({ name }) => name.startsWith("logs")).map(({ name, mode }) => [name, mode])).toEqual([
      ["logs/core.log", 0o600],
      ["logs/core.log.1", 0o600],
      ["logs/core.log.3", 0o600],
      ["logs/shell.log", 0o600],
      ["logs/shell.log.2", 0o600]
    ])
  })

  it("hold each record rebuilt, and none of the lines that are no record", async () => {
    const { coreLog, archived, exportDiagnostics } = exporterOn()
    fs.writeFileSync(coreLog, `${coreLine({ said: { made: "up" } })}\nnot a record of the core's\n`)

    await exportDiagnostics()

    expect(fileIn(archived[0], "logs/core.log")).toBe(`${coreLine()}\n`)
  })

  it("say ~, <user> and <mac> in place of the home folder, the user and the Mac the shell read for this export", async () => {
    const identity = vi.fn(() => ({ home: "/Users/canary-user", user: "canary-user", host: "canary-host.local", microphoneId: null }))
    const { coreLog, archived, exportDiagnostics } = exporterOn({ identity })
    fs.writeFileSync(coreLog, `${coreLine({ file: "/Users/canary-user/x", account: "canary-user", machine: "canary-host.local" })}\n`)

    await exportDiagnostics()

    expect(fileIn(archived[0], "logs/core.log")).toBe(`${coreLine({ file: "~/x", account: "<user>", machine: "<mac>" })}\n`)
    expect(identity).toHaveBeenCalledOnce()
  })

  it("say <endpoint> for the host of each address the core's settings set in a provider's stead", async () => {
    const { coreLog, archived, exportDiagnostics } = exporterOn()
    fs.writeFileSync(coreLog, `${coreLine({ host: "proxy.example:8443" })}\n`)

    await exportDiagnostics()

    expect(fileIn(archived[0], "logs/core.log")).toBe(`${coreLine({ host: "<endpoint>:8443" })}\n`)
  })

  // The core's logs keep a host after the setting that named it is gone, so any host but Kuroko's own may be one the user set.
  it("say <endpoint> for each host that none of Kuroko's own tables hold, wherever the logs name it, and keep Kuroko's own", async () => {
    const { coreLog, shellLog, archived, exportDiagnostics } = exporterOn()
    fs.writeFileSync(`${coreLog}.2`, `${coreLine({ host: "Old-Proxy.Example:8443" })}\n`)
    const refused = (host: string): string =>
      coreLine({ level: "error", scope: "rpc", event: "handler_failed", message: `request to ${host}:8443 refused` })
    fs.writeFileSync(coreLog, `${coreLine({ host: "api.openai.com" })}\n${refused("old-proxy.example")}\n`)
    fs.writeFileSync(shellLog, `${shellLine("core", "start failed: old-proxy.example")}\n`)

    await exportDiagnostics()

    expect(fileIn(archived[0], "logs/core.log.2")).toBe(`${coreLine({ host: "<endpoint>:8443" })}\n`)
    expect(fileIn(archived[0], "logs/core.log")).toBe(`${coreLine({ host: "api.openai.com" })}\n${refused("<endpoint>")}\n`)
    expect(fileIn(archived[0], "logs/shell.log")).toBe(`${shellLine("core", "start failed: <endpoint>")}\n`)
  })

  // The core names an address set in a provider's stead in these, and it alone could have said which addresses are set.
  it("keep only the length of a host, the hosts and a message once the core has not answered", async () => {
    const { coreLog, archived, exportDiagnostics } = exporterOn({ askCore: () => Promise.reject(new Error("no core is connected")) })
    fs.writeFileSync(coreLog, `${coreLine({ host: "proxy.example:8443", hosts: "proxy.example", message: "proxy.example" })}\n`)

    await exportDiagnostics()

    expect(fileIn(archived[0], "logs/core.log")).toBe(
      `${coreLine({ host: "[18 characters left out]", hosts: "[13 characters left out]", message: "[13 characters left out]" })}\n`
    )
  })
})

describe("the shell's logs in a diagnostics export", () => {
  it("hold the shell's own scopes' lines scrubbed, only the length of any other scope's, and no line not of the log's form", async () => {
    const { shellLog, archived, exportDiagnostics } = exporterOn()
    const lines = [
      shellLine("app", "starting in /Users/canary-user on canary-host.local"),
      shellLine("renderer:chat", "Uncaught Error: a quokka-word (index.js:12)", "WARN "),
      "    at quokka (/Users/canary-user/index.js:12:5)"
    ]
    fs.writeFileSync(shellLog, `${lines.join("\n")}\n`)
    // Written before the shell named the microphone as chosen or not.
    fs.writeFileSync(`${shellLog}.1`, `${shellLine("settings", 'changed {"source":"both","device":"abc123def","stealth":true}')}\n`)

    await exportDiagnostics()

    expect(fileIn(archived[0], "logs/shell.log")).toBe(
      `${shellLine("app", "starting in ~ on <mac>")}\n${shellLine("renderer:chat", "[43 characters left out]", "WARN ")}\n`
    )
    expect(fileIn(archived[0], "logs/shell.log.1")).toBe(
      `${shellLine("settings", 'changed {"source":"both","device":"<microphone>","stealth":true}')}\n`
    )
  })

  it("logs how many lines of the shell's logs were not of its form, across the logs, apart from the core's", async () => {
    const { coreLog, shellLog, logged, exportDiagnostics } = exporterOn()
    fs.writeFileSync(coreLog, "not a record of the core's\n")
    fs.writeFileSync(shellLog, `${shellLine("app", "starting")}\n    at quokka (index.js:12:5)\n`)
    fs.writeFileSync(`${shellLog}.3`, "    at quokka (index.js:12:5)\n2026-12-08T14:0")

    await exportDiagnostics()

    expect(logged).toEqual([
      ["info", "diagnostics", "exported", { files: 9, bytes: ZIP_TEXT.length, coreLinesLeftOut: 1, shellLinesLeftOut: 3 }]
    ])
  })
})

describe("a diagnostics export that fails", () => {
  it("is said to the window with the archive's code when the archive fails, and leaves no staged folder", async () => {
    const { folder, deps, logged, exportDiagnostics } = exporterOn({ archive: () => Promise.reject(failure("ENOSPC")) })

    expect(await exportDiagnostics()).toEqual({ ok: false, message: "Kuroko couldn't write the diagnostics zip (ENOSPC). Try again." })

    expect(fs.readdirSync(folder)).toEqual([])
    expect(deps.reveal).not.toHaveBeenCalled()
    expect(logged).toEqual([["warn", "diagnostics", "export_failed", { stage: "archive", error: "ENOSPC" }]])
  })

  // ditto names its failure by its exit status alone, which is no code of Node's.
  it("is said with the error's name when the error has no code", async () => {
    const { exportDiagnostics } = exporterOn({ archive: () => Promise.reject(Object.assign(new Error("Command failed"), { code: 1 })) })

    expect(await exportDiagnostics()).toEqual({ ok: false, message: "Kuroko couldn't write the diagnostics zip (Error). Try again." })
  })

  // A zip cut short by a full disk is none to share: only a zip that was shown in Finder stays.
  it("leaves no zip that the archive began and did not finish", async () => {
    const { folder, exportDiagnostics } = exporterOn({
      archive: async (_folder, zip) => {
        fs.writeFileSync(zip, "made-up zip cut sh")
        throw failure("ENOSPC")
      }
    })

    await exportDiagnostics()

    expect(fs.readdirSync(folder)).toEqual([])
  })

  it("removes none of the zips before it when the archive fails", async () => {
    const { folder, exportDiagnostics } = exporterOn({ archive: () => Promise.reject(failure("ENOSPC")) })
    zipsMadeBefore(folder, EARLIER_ZIPS)

    await exportDiagnostics()

    expect(fs.readdirSync(folder).sort()).toEqual(EARLIER_ZIPS)
  })

  // Only the removal of older zips failed: the one just written is whole, and is what the user asked for.
  it("stands, is shown in Finder and is answered with when the zips before it cannot be removed, and the log says so", async () => {
    const { folder, deps, logged, exportDiagnostics } = exporterOn({
      // The diagnostics folder can no longer be listed once the zip is in it.
      archive: async (_folder, zip) => {
        fs.writeFileSync(zip, ZIP_TEXT)
        fs.chmodSync(path.dirname(zip), 0o300)
      }
    })
    zipsMadeBefore(folder, EARLIER_ZIPS)

    let reply: unknown
    try {
      reply = await exportDiagnostics()
    } finally {
      fs.chmodSync(folder, 0o700)
    }

    expect(reply).toEqual({ ok: true, name: `${NAME}.zip` })
    expect(fs.readdirSync(folder).sort()).toEqual([...EARLIER_ZIPS, `${NAME}.zip`])
    expect(deps.reveal).toHaveBeenCalledExactlyOnceWith(path.join(folder, `${NAME}.zip`))
    expect(logged).toEqual([
      ["warn", "diagnostics", "export_failed", { stage: "prune", error: "EACCES" }],
      ["info", "diagnostics", "exported", { files: 6, bytes: ZIP_TEXT.length, coreLinesLeftOut: 0, shellLinesLeftOut: 0 }]
    ])
  })

  it("is said to the window with the file system's code when its files cannot be staged, and nothing is archived", async () => {
    const { folder, archived, deps, logged, exportDiagnostics } = exporterOn()
    fs.writeFileSync(folder, "a file where the diagnostics folder would be\n")

    expect(await exportDiagnostics()).toEqual({ ok: false, message: "Kuroko couldn't write the diagnostics zip (EEXIST). Try again." })

    expect(archived).toEqual([])
    expect(deps.reveal).not.toHaveBeenCalled()
    expect(logged).toEqual([["warn", "diagnostics", "export_failed", { stage: "write", error: "EEXIST" }]])
  })
})

describe("ditto as the archive of an export", () => {
  it("is run by its path with no shell and an empty environment, keeping the folder's name and nothing macOS keeps beside a file", async () => {
    const calls: unknown[][] = []
    const archive = dittoArchive(async (...call) => void calls.push(call))

    await archive("/made/up/kuroko-diagnostics-2026-12-08T14-03-22Z", "/made/up/kuroko-diagnostics-2026-12-08T14-03-22Z.zip")

    expect(calls).toEqual([
      [
        "/usr/bin/ditto",
        [
          "-c",
          "-k",
          "--keepParent",
          "--norsrc",
          "--noextattr",
          "--noqtn",
          "/made/up/kuroko-diagnostics-2026-12-08T14-03-22Z",
          "/made/up/kuroko-diagnostics-2026-12-08T14-03-22Z.zip"
        ],
        { env: {} }
      ]
    ])
  })

  // Measured on 2026-12-08: without its flags, ditto writes a file beside each one in the zip, of the file's extended
  // attributes, the quarantine of a downloaded file among them.
  it.runIf(process.platform === "darwin")(
    "makes a zip of the folder under its own name, with its files and nothing beside them",
    async () => {
      const { home } = ownTempHome()
      const folder = path.join(home, NAME)
      fs.mkdirSync(folder)
      fs.writeFileSync(path.join(folder, "README.txt"), "made up\n")
      fs.writeFileSync(path.join(folder, "app.json"), "{}\n")
      execFileSync("/usr/bin/xattr", ["-w", "com.apple.quarantine", "0081;00000000;Made up;", path.join(folder, "app.json")])

      await dittoArchive(promisify(execFile))(folder, `${folder}.zip`)

      const entries = execFileSync("/usr/bin/zipinfo", ["-1", `${folder}.zip`], { encoding: "utf8" })
        .split("\n")
        .filter(Boolean)
      expect(entries.sort()).toEqual([`${NAME}/`, `${NAME}/README.txt`, `${NAME}/app.json`])
    }
  )
})
