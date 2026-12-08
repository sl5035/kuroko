import { createHash } from "node:crypto"
import type { DoctorCheck, MethodResult } from "@kuroko/protocol"
import { t } from "../../shared/i18n"
import type { CoreState, SettingsView } from "../../shared/types"

/** The version of the rules of what an export may hold, which its manifest names: a change to them raises it. */
const RULES = 1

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

export interface ExportInput {
  createdAt: string
  app: AppFacts
  settings: SettingsView
  checks: DoctorCheck[]
  core: CoreReportFile
}

/** The shell's settings as `shell-settings.json` holds them: whether a microphone was chosen, and never which. */
interface ShellSettingsFile extends Pick<SettingsView, "audioSource" | "stealth" | "autoLaunch" | "shortcuts" | "shortcutConflicts"> {
  microphone: "default" | "chosen"
}

/** The files of an export by their path inside its folder: built from a list of allowed facts. */
export function exportFiles(input: ExportInput): Map<string, string> {
  const files = new Map([
    ["README.txt", readme(input.createdAt)],
    ["app.json", json(input.app)],
    ["shell-settings.json", json(shellSettings(input.settings))],
    ["checks.json", json({ checks: input.checks })],
    ["core-report.json", json(input.core)]
  ])
  // In the order of their paths, so that two exports list their files alike.
  const listed = [...files]
    .sort(([one], [other]) => (one < other ? -1 : 1))
    .map(([path, text]) => ({ path, bytes: Buffer.byteLength(text), sha256: createHash("sha256").update(text).digest("hex") }))
  files.set("manifest.json", json({ rules: RULES, createdAt: input.createdAt, appVersion: input.app.appVersion, files: listed }))
  return files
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
    "Kuroko diagnostics, written {createdAt}.\n\nThis zip holds what Kuroko could say of itself and of this Mac when you asked for it: versions, settings, counts, sizes and codes, and its two logs with keys, names and long texts taken out. It is for finding out what went wrong. Kuroko wrote it into its own data folder, and sends it nowhere.\n\nIt holds no meeting, transcript, question, answer, note, source text or key. Names are replaced: ~ stands for your home folder, <user> for your user name, <mac> for this Mac's name, <microphone> for the microphone you chose, and <endpoint> for an address you set in place of a provider's.\n\nEvery file in it is text, and manifest.json lists the others, each with its size and SHA-256. Read them before you share this zip with anyone.",
    { createdAt }
  )}\n`
}

function json(value: unknown): string {
  return `${JSON.stringify(value, null, 2)}\n`
}
