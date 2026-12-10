import { execFile } from "node:child_process"
import fs from "node:fs"
import path from "node:path"
import { promisify } from "node:util"
import { homePaths } from "@kuroko/core/client"
import type { MethodResult } from "@kuroko/protocol"
import { t } from "../../shared/i18n"
import type { DiagnosticsExportReply } from "../../shared/ipc"
import type { CoreState, SettingsView } from "../../shared/types"
import { shellChecks, type ShellCheckDeps } from "../doctor/shellChecks"
import { errorLabel, type Logger } from "../services/logger"
import { exportedLogs, exportFiles, linesLeftOut, unknownHosts, type AppFacts, type CoreReportFile, type ExportInput } from "./files"
import type { Identity } from "./scrub"

/** What the shell asks the core for an export, side by side: its health, its report, and the endpoints of its settings. */
export interface CoreAnswers {
  health: MethodResult<"health">
  report: MethodResult<"diagnostics.report">
  /** `endpointHosts` of the settings the core answered: used to scrub, never written. */
  endpoints: string[]
}

export interface ExporterDeps {
  /** The data folder: an export is written under its `diagnostics/`, and the core's logs are read from its `logs/`. */
  home: string
  /** The shell's log file (`logger.file`): the three its logger keeps lie beside it. */
  shellLog: string
  /** What names this Mac, its user and the chosen microphone, read afresh for each export; the endpoints come from the core. */
  identity(): Omit<Identity, "endpoints">
  now(): number
  /** Runs `fn` once after `ms` milliseconds, and returns what cancels it. */
  setTimer(fn: () => void, ms: number): () => void
  /** Lets the event loop turn once. */
  turn(): Promise<void>
  /** The facts that do not come from the core or the logs, read afresh for each export. */
  facts(): Promise<Pick<ExportInput, "app" | "settings" | "checks">>
  /** Asks the core; rejects when no core is connected. */
  askCore(): Promise<CoreAnswers>
  /** How the core is doing as the shell sees it: what an export holds of a core that did not answer. */
  coreState(): CoreState
  /** Archives a folder into a zip that keeps the folder's name. */
  archive(folder: string, zip: string): Promise<void>
  reveal(file: string): void
  logger: Pick<Logger, "info" | "warn">
}

const SCOPE = "diagnostics"
/** The name of a folder an export stages its files in: the export's time, to the second. */
const STAGED_NAME = /^kuroko-diagnostics-\d{4}-\d{2}-\d{2}T\d{2}-\d{2}-\d{2}Z$/
/** The name of the zip an export writes: its staged folder's, and `.zip`. */
const ZIP_NAME = /^kuroko-diagnostics-\d{4}-\d{2}-\d{2}T\d{2}-\d{2}-\d{2}Z\.zip$/
/** How long the core has to answer for an export: as long as a window waits for any answer of the core's. */
const REPORT_DEADLINE_MS = 15_000
/** How many zips the diagnostics folder keeps, the newest: each holds what the logs held, so older ones go rather than pile up. */
const KEPT_EXPORTS = 3

/** Writes an export and shows it in Finder: one at a time, a call meanwhile sharing the one under way. */
export function diagnosticsExporter(deps: ExporterDeps): () => Promise<DiagnosticsExportReply> {
  let running: Promise<DiagnosticsExportReply> | null = null
  return () => {
    running ??= exportOnce(deps).finally(() => {
      running = null
    })
    return running
  }
}

/** An export's `facts`, read afresh for each: of the shell's checks all but the saved keys', so that no export reads the vault. */
export function exportFacts(read: { app(): AppFacts; settings(): SettingsView; shellChecks: ShellCheckDeps }): ExporterDeps["facts"] {
  return async () => ({ app: read.app(), settings: read.settings(), checks: await shellChecks(read.shellChecks, { keys: false }) })
}

/** `archive` on `/usr/bin/ditto -c -k --keepParent --norsrc --noextattr --noqtn`, with no shell and an empty environment. */
export function dittoArchive(
  execFile: (file: string, args: readonly string[], options: { env: Record<string, string> }) => Promise<unknown>
): ExporterDeps["archive"] {
  return async (folder, zip) => {
    await execFile("/usr/bin/ditto", ["-c", "-k", "--keepParent", "--norsrc", "--noextattr", "--noqtn", folder, zip], { env: {} })
  }
}

/** The archive an export makes on this Mac: ditto run by Node, a status other than 0 failing the export. */
export const archiveWithDitto: ExporterDeps["archive"] = dittoArchive(promisify(execFile))

async function exportOnce(deps: ExporterDeps): Promise<DiagnosticsExportReply> {
  const createdAt = new Date(deps.now()).toISOString()
  const folder = path.join(deps.home, "diagnostics")
  const staged = path.join(folder, `kuroko-diagnostics-${createdAt.slice(0, 19).replaceAll(":", "-")}Z`)
  const zip = `${staged}.zip`
  let stage: "write" | "archive" = "write"
  let written: { files: number; bytes: number; coreLinesLeftOut: number; shellLinesLeftOut: number }
  try {
    const { core, endpoints } = await coreReport(deps)
    const coreLogs = logsBeside(homePaths(deps.home).coreLog)
    // The logs keep the host of an address set before the settings now, which none of Kuroko's own tables name.
    const logged = core.answered ? await unknownHosts(coreLogs, core.report.knownHosts, deps.turn) : []
    const identity = { ...deps.identity(), endpoints: endpoints === null ? null : [...endpoints, ...logged] }
    const facts = await deps.facts()
    const logs = await exportedLogs([...coreLogs, ...logsBeside(deps.shellLog)], identity, deps.turn)
    const files = exportFiles({ createdAt, identity, ...facts, core, logs })
    stageFiles(folder, staged, files)
    stage = "archive"
    await deps.archive(staged, zip)
    // ditto writes the zip as the umask has it, for every user of this Mac to read.
    fs.chmodSync(zip, 0o600)
    const leftOut = linesLeftOut(logs)
    written = { files: files.size, bytes: fs.statSync(zip).size, coreLinesLeftOut: leftOut.core, shellLinesLeftOut: leftOut.shell }
  } catch (err) {
    // A zip the archive began and did not finish is none to share.
    if (stage === "archive") fs.rmSync(zip, { force: true })
    deps.logger.warn(SCOPE, "export_failed", { stage, error: errorLabel(err) })
    return { ok: false, message: t("Kuroko couldn't write the diagnostics zip ({code}). Try again.", { code: errorLabel(err) }) }
  } finally {
    fs.rmSync(staged, { recursive: true, force: true })
  }
  pruneExports(folder, zip, deps.logger)
  deps.reveal(zip)
  deps.logger.info(SCOPE, "exported", written)
  return { ok: true, name: path.basename(zip) }
}

/**
 * The core's health and report, asked once, with the hosts its settings set in providers' stead; or the core's state, and
 * no hosts, once it refused or had not answered in time.
 */
function coreReport(deps: ExporterDeps): Promise<{ core: CoreReportFile; endpoints: string[] | null }> {
  return new Promise((resolve) => {
    // A refusal says no more than a silence: either way the export holds how the core was doing, and goes on without it.
    const unanswered = (): void => {
      cancel()
      resolve({ core: { answered: false, state: deps.coreState() }, endpoints: null })
    }
    const cancel = deps.setTimer(unanswered, REPORT_DEADLINE_MS)
    deps.askCore().then(({ health, report, endpoints }) => {
      cancel()
      resolve({ core: { answered: true, health, report }, endpoints })
    }, unanswered)
  })
}

/** A log and the three files its logger keeps beside it, those that are there, newest first, each by its name and with its text. */
function logsBeside(file: string): Array<{ name: string; text: string }> {
  const logs: Array<{ name: string; text: string }> = []
  for (const name of [file, `${file}.1`, `${file}.2`, `${file}.3`]) {
    try {
      logs.push({ name: path.basename(name), text: fs.readFileSync(name, "utf8") })
    } catch (err) {
      // A log not written yet, or not put aside that often, is not there.
      if (errorLabel(err) !== "ENOENT") throw err
    }
  }
  return logs
}

/**
 * Removes the zips of earlier exports but the newest, so that KEPT_EXPORTS are left with the one just written. That one
 * stays whatever its name: a clock set back since would name it older than the others.
 */
function pruneExports(folder: string, zip: string, logger: ExporterDeps["logger"]): void {
  try {
    const others = fs
      .readdirSync(folder, { withFileTypes: true })
      .filter((entry) => entry.isFile() && ZIP_NAME.test(entry.name) && entry.name !== path.basename(zip))
      .map((entry) => entry.name)
      .sort()
      .reverse()
    for (const name of others.slice(KEPT_EXPORTS - 1)) fs.rmSync(path.join(folder, name), { force: true })
  } catch (err) {
    // The zip just written is whole and is what was asked for: it stands, and is shown.
    logger.warn(SCOPE, "export_failed", { stage: "prune", error: errorLabel(err) })
  }
}

/** Writes an export's files into a folder of its own that only this user may open, and each file for this user alone. */
function stageFiles(folder: string, staged: string, files: Map<string, string>): void {
  fs.mkdirSync(folder, { recursive: true, mode: 0o700 })
  fs.chmodSync(folder, 0o700)
  // A run that stopped half way left its files out of any zip, and nothing else would ever remove them.
  for (const entry of fs.readdirSync(folder, { withFileTypes: true })) {
    if (entry.isDirectory() && STAGED_NAME.test(entry.name)) fs.rmSync(path.join(folder, entry.name), { recursive: true, force: true })
  }
  fs.mkdirSync(staged, { mode: 0o700 })
  for (const [file, text] of files) {
    fs.mkdirSync(path.dirname(path.join(staged, file)), { recursive: true, mode: 0o700 })
    fs.writeFileSync(path.join(staged, file), text, { mode: 0o600 })
  }
}
