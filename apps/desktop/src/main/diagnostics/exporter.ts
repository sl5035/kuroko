import { execFile } from "node:child_process"
import fs from "node:fs"
import path from "node:path"
import { promisify } from "node:util"
import { t } from "../../shared/i18n"
import type { DiagnosticsExportReply } from "../../shared/ipc"
import { errorLabel, type Logger } from "../services/logger"
import { exportFiles, type ExportInput } from "./files"

export interface ExporterDeps {
  /** The data folder: an export is written under its `diagnostics/`. */
  home: string
  now(): number
  /** The facts that do not come from the core or the logs, read afresh for each export. */
  facts(): Promise<Pick<ExportInput, "app">>
  /** Archives a folder into a zip that keeps the folder's name. */
  archive(folder: string, zip: string): Promise<void>
  reveal(file: string): void
  logger: Pick<Logger, "info" | "warn">
}

const SCOPE = "diagnostics"
/** The name of a folder an export stages its files in: the export's time, to the second. */
const STAGED_NAME = /^kuroko-diagnostics-\d{4}-\d{2}-\d{2}T\d{2}-\d{2}-\d{2}Z$/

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
  let written: { files: number; bytes: number }
  try {
    const files = exportFiles({ createdAt, ...(await deps.facts()) })
    stageFiles(folder, staged, files)
    stage = "archive"
    await deps.archive(staged, zip)
    // ditto writes the zip as the umask has it, for every user of this Mac to read.
    fs.chmodSync(zip, 0o600)
    written = { files: files.size, bytes: fs.statSync(zip).size }
  } catch (err) {
    // A zip the archive began and did not finish is none to share.
    if (stage === "archive") fs.rmSync(zip, { force: true })
    deps.logger.warn(SCOPE, "export_failed", { stage, error: errorLabel(err) })
    return { ok: false, message: t("Kuroko couldn't write the diagnostics zip ({code}). Try again.", { code: errorLabel(err) }) }
  } finally {
    fs.rmSync(staged, { recursive: true, force: true })
  }
  deps.reveal(zip)
  deps.logger.info(SCOPE, "exported", written)
  return { ok: true, name: path.basename(zip) }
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
  for (const [file, text] of files) fs.writeFileSync(path.join(staged, file), text, { mode: 0o600 })
}
