import { homePaths } from "@kuroko/core/client"
import { SECRET_NAMES, type DoctorCheck } from "@kuroko/protocol"
import type { ShellDoctorCodes } from "../../shared/doctor"
import type { LoginItemState } from "../../shared/types"
import type { SystemAudioHeard } from "../capture/systemAudio"
import { errorLabel, type Logger } from "../services/logger"
import type { FileVaultState } from "../sources/fileVault"
import { keychainBox, type KeychainStorage } from "../vault/secretBox"
import { isSourceSecret, type Vault, type VaultName } from "../vault/vault"

export interface ShellCheckDeps {
  /** The data folder. */
  home: string
  /** The bytes free to this user on the disk that holds a folder: `fs.statfsSync(folder)`, `bavail × bsize`. */
  freeBytes(folder: string): number
  /** A file's size in bytes; 0 for one that is not there. */
  fileBytes(file: string): number
  /** What macOS says of the app's use of a device: `systemPreferences.getMediaAccessStatus`. */
  mediaAccess(device: "microphone" | "screen"): string
  /** What the last capture that took in system audio observed of it. */
  systemAudio(): SystemAudioHeard
  /** Electron's safeStorage, which the vault seals keys with. */
  keychain: KeychainStorage
  vault: Pick<Vault, "held" | "open">
  /** Whether FileVault is on, by the one check that asks fdesetup. */
  fileVault(): Promise<FileVaultState>
  /** What macOS says now of the app's login item. */
  loginItem(): LoginItemState
  /** Whether the user last asked for start at login: the shell setting `autoLaunch`. */
  autoLaunch(): boolean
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
/** Only a refusal stands until the user undoes it in System Settings: silence may have been a quiet call, and a failure may pass. */
const SYSTEM_AUDIO_STATUSES: Readonly<Record<SystemAudioHeard, DoctorCheck["status"]>> = {
  heard: "ok",
  silent: "warn",
  refused: "fail",
  failed: "warn",
  never: "unknown"
}
/** What the Keychain check seals and opens again: a text of its own, never a key. */
const KEYCHAIN_PROBE = "kuroko-keychain-probe"
/** Off, what Kuroko keeps of the sources lies unencrypted on disk; not known, fdesetup's answer said nothing either way. */
const FILE_VAULT_STATUSES: Readonly<Record<FileVaultState, DoctorCheck["status"]>> = { on: "ok", off: "warn", unknown: "unknown" }
/** A login item macOS waits on or lost needs the user in System Settings; a run from the source tree never asks macOS. */
const LOGIN_ITEM_CHECKS: Readonly<Record<LoginItemState, { status: DoctorCheck["status"]; code: ShellDoctorCodes["login_item"] }>> = {
  enabled: { status: "ok", code: "enabled" },
  "not-registered": { status: "ok", code: "not_registered" },
  "requires-approval": { status: "warn", code: "requires_approval" },
  "not-found": { status: "warn", code: "not_found" },
  "not-packaged": { status: "unknown", code: "not_packaged" }
}

/**
 * The checks only the shell can make, none of which asks any host, in the order below. `keys: false` leaves out the one
 * check that opens the saved keys, so that nothing else reads the vault: an export's.
 */
export async function shellChecks(deps: ShellCheckDeps, options: { keys: boolean }): Promise<DoctorCheck[]> {
  const checks = [
    await fileVaultCheck(deps),
    diskCheck(deps),
    deviceCheck(deps, "microphone"),
    deviceCheck(deps, "screen"),
    systemAudioCheck(deps),
    await keychainCheck(deps)
  ]
  const keys = options.keys ? [await keysCheck(deps)] : []
  return [...checks, ...keys, loginItemCheck(deps)]
}

/** The shell's checks as Diagnostics makes them on a press: every one, the saved keys' among them. */
export function pressedShellChecks(deps: ShellCheckDeps): () => Promise<DoctorCheck[]> {
  return () => shellChecks(deps, { keys: true })
}

/** Whether FileVault is on, asked as a source's account asks it: its check says "unknown" for any failure of fdesetup. */
async function fileVaultCheck({ fileVault }: ShellCheckDeps): Promise<DoctorCheck> {
  const state = await fileVault()
  return shellCheck("filevault", FILE_VAULT_STATUSES[state], state)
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

/** What the last capture that took in system audio observed of it, since macOS lets no app read whether it may record it. */
function systemAudioCheck({ systemAudio }: ShellCheckDeps): DoctorCheck {
  const heard = systemAudio()
  return shellCheck("system_audio", SYSTEM_AUDIO_STATUSES[heard], heard)
}

/** Whether the Keychain seals a text and opens it again as it was, through the box the vault seals keys with. */
async function keychainCheck({ keychain, logger }: ShellCheckDeps): Promise<DoctorCheck> {
  const sealsAndOpens = async (): Promise<boolean> => {
    if (!(await keychain.isAsyncEncryptionAvailable())) return false
    const box = keychainBox(keychain)
    return (await box.decrypt(await box.encrypt(KEYCHAIN_PROBE))).plain === KEYCHAIN_PROBE
  }
  return (await awaitedReading(logger, "keychain", sealsAndOpens, false))
    ? shellCheck("keychain", "ok", "keychain_ok")
    : shellCheck("keychain", "fail", "keychain_unavailable")
}

/**
 * Whether each key the vault holds under a name this build reads still opens: one sealed before the Keychain lost its own
 * key no longer does. Opening a key may seal it again, which writes vault.json.
 */
async function keysCheck({ vault }: ShellCheckDeps): Promise<DoctorCheck> {
  const held = vault.held()
  if (held === null) return shellCheck("keys", "warn", "vault_unreadable")
  const names = held.filter(isVaultName)
  const opened = await Promise.all(names.map((name) => vault.open(name)))
  const closed = names.filter((_name, index) => opened[index] === null)
  if (closed.length === 0) return shellCheck("keys", "ok", "keys_open", { keys: names.length })
  return shellCheck("keys", "warn", "keys_not_opening", { count: closed.length })
}

/**
 * What macOS says of the login item, and whether it lost the one General's switch last asked for: macOS is asked only at a
 * flip, so an item removed in System Settings stays removed while the setting still asks for it.
 */
function loginItemCheck({ loginItem, autoLaunch }: ShellCheckDeps): DoctorCheck {
  const state = loginItem()
  if (state === "not-registered" && autoLaunch()) return shellCheck("login_item", "warn", "removed")
  const { status, code } = LOGIN_ITEM_CHECKS[state]
  return shellCheck("login_item", status, code)
}

/** Whether a name the vault holds is one this build keeps a key under: a later build's is left as it was written. */
function isVaultName(name: string): name is VaultName {
  return isSourceSecret(name) || SECRET_NAMES.some((secret) => secret === name)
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

/** As `reading`, of a reading that is awaited. */
async function awaitedReading<T>(logger: ShellCheckDeps["logger"], check: string, read: () => Promise<T>, failed: T): Promise<T> {
  try {
    return await read()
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
