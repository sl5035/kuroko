import { homePaths } from "@kuroko/core/client"
import type { DoctorCheck } from "@kuroko/protocol"
import type { ShellDoctorCodes } from "../../shared/doctor"
import { errorLabel, type Logger } from "../services/logger"

export interface ShellCheckDeps {
  /** The data folder. */
  home: string
  /** The bytes free to this user on the disk that holds a folder: `fs.statfsSync(folder)`, `bavail × bsize`. */
  freeBytes(folder: string): number
  /** A file's size in bytes; 0 for one that is not there. */
  fileBytes(file: string): number
  /** What macOS says of the app's use of a device: `systemPreferences.getMediaAccessStatus`. */
  mediaAccess(device: "microphone" | "screen"): string
  logger: Pick<Logger, "warn">
}

type AccessCode = ShellDoctorCodes["microphone" | "screen"]

const SCOPE = "doctor"
/** The least room the disk check asks for beside the data, however small the database. */
const LEAST_FREE_BYTES = 5_000_000_000
/** What each of macOS's answers comes to: a meeting needs the microphone, and only a question about the screen needs the screen. */
const ACCESS_STATUSES: Readonly<Record<"microphone" | "screen", Readonly<Record<AccessCode, DoctorCheck["status"]>>>> = {
  microphone: { granted: "ok", not_determined: "warn", denied: "fail", restricted: "fail", unknown: "unknown" },
  screen: { granted: "ok", not_determined: "warn", denied: "warn", restricted: "warn", unknown: "unknown" }
}

/** The checks only the shell can make, none of which asks any host: the disk's, the microphone's and the screen's. */
export async function shellChecks(deps: ShellCheckDeps): Promise<DoctorCheck[]> {
  return [diskCheck(deps), deviceCheck(deps, "microphone"), deviceCheck(deps, "screen")]
}

/**
 * Whether the disk of the data folder has room for an update's copy of the database and for a backup, each about as large as
 * the database with its log: twice that, and never less than LEAST_FREE_BYTES.
 */
function diskCheck({ home, freeBytes, fileBytes, logger }: ShellCheckDeps): DoctorCheck {
  const { dbFile } = homePaths(home)
  const read = (): { free: number; database: number } => ({
    free: freeBytes(home),
    database: fileBytes(dbFile) + fileBytes(`${dbFile}-wal`)
  })
  const sizes = reading(logger, "disk", read, null)
  if (sizes === null) return shellCheck("disk", "unknown", "disk_unknown")
  const fields = { freeBytes: sizes.free, neededBytes: Math.max(LEAST_FREE_BYTES, 2 * sizes.database) }
  return sizes.free < fields.neededBytes ? shellCheck("disk", "warn", "disk_low", fields) : shellCheck("disk", "ok", "disk_ok", fields)
}

/** What macOS says now of the app's use of a device: a grant of the screen made since the app started shows only after a restart. */
function deviceCheck({ mediaAccess, logger }: ShellCheckDeps, device: "microphone" | "screen"): DoctorCheck {
  const code = reading(logger, device, () => accessCode(mediaAccess(device)), "unknown")
  return shellCheck(device, ACCESS_STATUSES[device][code], code)
}

/** The code for one of macOS's answers, as Electron words them: an answer it adds later is `unknown`. */
function accessCode(answer: string): AccessCode {
  switch (answer) {
    case "granted":
    case "denied":
    case "restricted":
    case "unknown":
      return answer
    case "not-determined":
      return "not_determined"
    default:
      return "unknown"
  }
}

/** What `read` gives, or `failed` once it threw, logged by the check's id and the error's code: its message may name a path. */
function reading<T>(logger: ShellCheckDeps["logger"], check: string, read: () => T, failed: T): T {
  try {
    return read()
  } catch (err) {
    logger.warn(SCOPE, "reading_failed", { check, error: errorLabel(err) })
    return failed
  }
}

/** A check of one of the shell's ids, with a code the typecheck holds to that id's list. */
function shellCheck<Id extends keyof ShellDoctorCodes>(
  id: Id,
  status: DoctorCheck["status"],
  code: ShellDoctorCodes[Id],
  fields: DoctorCheck["fields"] = {}
): DoctorCheck {
  return { id, status, code, fields }
}
