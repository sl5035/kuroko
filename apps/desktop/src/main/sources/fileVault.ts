import { execFile } from "node:child_process"
import type { SourceName } from "@kuroko/protocol"
import { t } from "../../shared/i18n"

/** What `fdesetup isactive` says of FileVault: "unknown" for anything but its two plain answers, a failure of the command included. */
export type FileVaultState = "on" | "off" | "unknown"

/** What a program wrote to its standard output and the status it exited with; rejects when it could not start or outlasted `limitMs`. */
export type RunProgram = (file: string, args: readonly string[], limitMs: number) => Promise<{ status: number; stdout: string }>

/** The sources whose content Kuroko should keep only on a disk FileVault encrypts. */
export const ENCRYPTED_DISK_SOURCES: readonly SourceName[] = ["slack", "google"]

const FDESETUP = "/usr/bin/fdesetup"
/** How long fdesetup has to answer before FileVault's state counts as not known. */
const FILE_VAULT_LIMIT_MS = 5_000
// The statuses its manual gives `isactive`: 0 with "true" while FileVault is on, 1 with "false" while it is off.
const ON = 0
const OFF = 1

/** Asks macOS whether FileVault is on, which needs no administrator: by fdesetup's status and its one word, never by an English line. */
export async function fileVaultState(run: RunProgram): Promise<FileVaultState> {
  let answer: { status: number; stdout: string }
  try {
    answer = await run(FDESETUP, ["isactive"], FILE_VAULT_LIMIT_MS)
  } catch {
    // A command that could not start, or did not answer in time, said nothing of FileVault: that is what "unknown" is.
    return "unknown"
  }
  const said = answer.stdout.trim()
  if (answer.status === ON && said === "true") return "on"
  if (answer.status === OFF && said === "false") return "off"
  return "unknown"
}

/** Runs a program with no shell, and answers with what it wrote and its status, a status other than 0 included. */
export const runProgram: RunProgram = (file, args, limitMs) =>
  new Promise((resolve, reject) => {
    execFile(file, args, { timeout: limitMs, encoding: "utf8" }, (err, stdout) => {
      if (err === null) resolve({ status: 0, stdout })
      // Only a program that ended by itself gave a status: one stopped at the limit or by a signal, or never started, gave none.
      else if (typeof err.code === "number" && err.killed !== true) resolve({ status: err.code, stdout })
      else reject(err)
    })
  })

/** What the form says of an account that was made while FileVault was off, or not known to be on. */
export function fileVaultNotice(state: "off" | "unknown"): string {
  return state === "off"
    ? t(
        "FileVault is off, so what Kuroko reads from this source is kept unencrypted on this Mac. Turn FileVault on in System Settings → Privacy & Security."
      )
    : t(
        "Kuroko could not tell whether FileVault is on, so what it reads from this source may be kept unencrypted on this Mac. FileVault is in System Settings → Privacy & Security."
      )
}
