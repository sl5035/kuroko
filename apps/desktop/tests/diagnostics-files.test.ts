import { createHash } from "node:crypto"
import type { DoctorCheck } from "@kuroko/protocol"
import { describe, expect, it } from "vitest"
import { exportFiles, type AppFacts, type CoreReportFile, type ExportInput } from "../src/main/diagnostics/files"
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
const CREATED_AT = "2026-12-08T14:03:22.123Z"

/** The files of an export made at CREATED_AT of the facts above, or of those the test changes, by their paths. */
function filesOf(changed: Partial<Omit<ExportInput, "createdAt">> = {}): Map<string, string> {
  return exportFiles({ createdAt: CREATED_AT, app: APP, settings: SETTINGS, checks: CHECKS, core: CORE, ...changed })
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
  it("are the README, the manifest, the app's facts, the shell's settings, its checks and the core's report, and no other", () => {
    expect([...filesOf().keys()].sort()).toEqual([
      "README.txt",
      "app.json",
      "checks.json",
      "core-report.json",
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
        listed(files, "shell-settings.json")
      ]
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
