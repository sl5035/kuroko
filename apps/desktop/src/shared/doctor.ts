/** The codes each of the shell's checks answers with, by the check's id: a window has words for every one. */
export const SHELL_DOCTOR_CODES = {
  filevault: ["on", "off", "unknown"],
  disk: ["disk_ok", "disk_low", "disk_unknown"],
  microphone: ["granted", "not_determined", "denied", "restricted", "unknown"],
  screen: ["granted", "not_determined", "denied", "restricted", "unknown"],
  system_audio: ["heard", "silent", "refused", "failed", "never"],
  keychain: ["keychain_ok", "keychain_unavailable"],
  keys: ["keys_open", "keys_not_opening", "vault_unreadable"],
  login_item: ["enabled", "not_registered", "removed", "requires_approval", "not_found", "not_packaged"]
} as const

/** The codes of each of the shell's checks, as types: the typecheck asks a table of words keyed by them for every code. */
export type ShellDoctorCodes = { [Id in keyof typeof SHELL_DOCTOR_CODES]: (typeof SHELL_DOCTOR_CODES)[Id][number] }
