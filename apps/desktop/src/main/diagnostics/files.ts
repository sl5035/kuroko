import { createHash } from "node:crypto"
import type { DoctorCheck, MethodResult } from "@kuroko/protocol"
import { t } from "../../shared/i18n"
import type { CoreState, SettingsView } from "../../shared/types"
import { exportedCoreLine, exportedShellLine, loggedHosts, scrub, type Identity } from "./scrub"

/** The version of the rules of what an export may hold, which its manifest names: a change to them raises it. */
const RULES = 1
/** How many lines of the logs are rewritten between two turns of the event loop: all at once held a thread for a second or more. */
const LINES_PER_TURN = 5_000

/** What the shell knows of itself and this Mac, as `app.json` holds it. */
export interface AppFacts {
  appVersion: string
  packaged: boolean
  electron: string
  chromium: string
  node: string
  /** macOS's version, as `process.getSystemVersion()` gives it. */
  macos: string
  arch: string
  memoryBytes: number
  /** How long this Mac has been up, as `os.uptime()` gives it. */
  uptimeSeconds: number
}

/** What an export holds of the core: its health and its report, or the state of a core that did not answer. */
export type CoreReportFile =
  { answered: true; health: MethodResult<"health">; report: MethodResult<"diagnostics.report"> } | { answered: false; state: CoreState }

/** A log as an export holds it: each line rewritten by its log's rule, and how many lines were left out. */
export interface ExportedLog {
  /** core.log, core.log.1 … core.log.3, shell.log, shell.log.1 … shell.log.3. */
  name: string
  text: string
  leftOut: number
}

export interface ExportInput {
  createdAt: string
  identity: Identity
  app: AppFacts
  settings: SettingsView
  checks: DoctorCheck[]
  core: CoreReportFile
  logs: ExportedLog[]
}

/** The shell's settings as `shell-settings.json` holds them: whether a microphone was chosen, and never which. */
interface ShellSettingsFile extends Pick<SettingsView, "audioSource" | "stealth" | "autoLaunch" | "shortcuts" | "shortcutConflicts"> {
  microphone: "default" | "chosen"
}

/** The files of an export by their path inside its folder: built from a list of allowed facts, every string scrubbed. */
export function exportFiles(input: ExportInput): Map<string, string> {
  const { createdAt, identity, app, logs } = input
  const files = new Map([
    ["README.txt", readme(createdAt)],
    ["app.json", json(app, identity)],
    ["shell-settings.json", json(shellSettings(input.settings), identity)],
    ["checks.json", json({ checks: input.checks }, identity)],
    ["core-report.json", json(input.core, identity)],
    ...logs.map(({ name, text }): [string, string] => [`logs/${name}`, text])
  ])
  // In the order of their paths, so that two exports list their files alike.
  const listed = [...files]
    .sort(([one], [other]) => (one < other ? -1 : 1))
    .map(([path, text]) => ({ path, bytes: Buffer.byteLength(text), sha256: createHash("sha256").update(text).digest("hex") }))
  const manifest = { rules: RULES, createdAt, appVersion: app.appVersion, files: listed, linesLeftOut: linesLeftOut(logs) }
  files.set("manifest.json", json(manifest, identity))
  return files
}

/** How many lines an export left out of the core's logs, and of the shell's. */
export function linesLeftOut(logs: readonly ExportedLog[]): { core: number; shell: number } {
  const of = (log: string): number => logs.filter(({ name }) => name.startsWith(log)).reduce((lines, { leftOut }) => lines + leftOut, 0)
  return { core: of("core.log"), shell: of("shell.log") }
}

/**
 * Rewrites each log line by line, a core log's by `exportedCoreLine` and the shell's by `exportedShellLine`, and lets the
 * event loop turn after every 5,000 lines, counted across the logs, so that an export never holds the shell for long.
 */
export async function exportedLogs(
  logs: ReadonlyArray<{ name: string; text: string }>,
  identity: Identity,
  turn: () => Promise<void>
): Promise<ExportedLog[]> {
  const exported: ExportedLog[] = []
  let read = 0
  for (const { name, text } of logs) {
    const exportedLine = name.startsWith("shell.log") ? exportedShellLine : exportedCoreLine
    const kept: string[] = []
    let leftOut = 0
    for (const line of linesOf(text)) {
      const rewritten = exportedLine(line, identity)
      if (rewritten === null) leftOut += 1
      else kept.push(`${rewritten}\n`)
      read += 1
      if (read % LINES_PER_TURN === 0) await turn()
    }
    exported.push({ name, text: kept.join(""), leftOut })
  }
  return exported
}

/**
 * The hostnames the core's logs name in a `host` or `hosts` member that are none of `knownHosts`, Kuroko's own: an address
 * set in a provider's stead, now or before. The event loop turns after every 5,000 lines, as in `exportedLogs`.
 */
export async function unknownHosts(
  logs: ReadonlyArray<{ name: string; text: string }>,
  knownHosts: readonly string[],
  turn: () => Promise<void>
): Promise<string[]> {
  const known = new Set(knownHosts.map((host) => host.toLowerCase()))
  const found = new Set<string>()
  let read = 0
  for (const { text } of logs) {
    for (const line of linesOf(text)) {
      for (const host of loggedHosts(line)) if (!known.has(host)) found.add(host)
      read += 1
      if (read % LINES_PER_TURN === 0) await turn()
    }
  }
  return [...found]
}

/** A log's lines: the break that ends the last one starts none. */
function linesOf(text: string): string[] {
  const lines = text.split("\n")
  if (lines.at(-1) === "") lines.pop()
  return lines
}

// A device's id marks this Mac's microphone wherever the zip goes.
function shellSettings(settings: SettingsView): ShellSettingsFile {
  return {
    audioSource: settings.audioSource,
    microphone: settings.audioDeviceId === "" ? "default" : "chosen",
    stealth: settings.stealth,
    autoLaunch: settings.autoLaunch,
    shortcuts: settings.shortcuts,
    shortcutConflicts: settings.shortcutConflicts
  }
}

// One text, so that a translation replaces it whole.
function readme(createdAt: string): string {
  return `${t(
    "Kuroko diagnostics, written {createdAt}.\n\nThis zip holds what Kuroko could say of itself and of this Mac when you asked for it: versions, settings, counts, sizes and codes, and its two logs with keys, names and long texts taken out. It is for finding out what went wrong. Kuroko wrote it into its own data folder, and sends it nowhere.\n\nIt holds no meeting, transcript, question, answer, note, source text or key. Names are replaced: ~ stands for your home folder, <user> for your user name, <mac> for this Mac's name, <microphone> for a microphone you chose, and <endpoint> for a host that is none of Kuroko's own, such as an address you set in place of a provider's.\n\nEvery file in it is text, and manifest.json lists the others, each with its size and SHA-256. Read them before you share this zip with anyone.",
    { createdAt }
  )}\n`
}

// The core's answers and the shell's facts may name a folder or a host of their own accord, even in a member's name.
function json(value: unknown, identity: Identity): string {
  return `${JSON.stringify(scrubbed(value, identity), null, 2)}\n`
}

/** A value with every string in it scrubbed, the names of its members among them. */
function scrubbed(value: unknown, identity: Identity): unknown {
  if (typeof value === "string") return scrub(value, identity)
  if (Array.isArray(value)) return value.map((item) => scrubbed(item, identity))
  if (typeof value !== "object" || value === null) return value
  // Made in one step, not member by member: a member named __proto__ assigned to an object is lost.
  return Object.fromEntries(Object.entries(value).map(([name, item]) => [scrub(name, identity), scrubbed(item, identity)]))
}
