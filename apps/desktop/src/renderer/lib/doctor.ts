import type { DoctorCheck, DoctorCodes, Settings } from "@kuroko/protocol"
import type { ShellDoctorCodes } from "@shared/doctor"
import { t } from "@shared/i18n"
import type { CoreFailure, DiagnosticsExportReply } from "@shared/ipc"
import { counted } from "./diagnostics"
import { loginItemInWords } from "./general"
import { isFolderSource, sourceKind } from "./sources"
import { durationInDigits } from "./usage"

type Fields = DoctorCheck["fields"]

/** A code's sentence, made of the check's fields and the name of what it checked; null when the fields lack what it names. */
type Words = (fields: Fields, name: string) => string | null

/** A provider of language models, as the settings name it. */
type ModelProviderName = NonNullable<Settings["models.embedding"]>["provider"]
/** A speech-to-text provider, as the setting names it. */
type SttProviderName = NonNullable<Settings["stt.provider"]>

const MEGABYTE = 1_000_000
const GIGABYTE = 1_000_000_000

// A line for each provider whose key the core tries, which the compiler asks for: a window takes no list from the protocol's code.
const MODEL_PROVIDER_WORDS: Record<ModelProviderName, string> = {
  openai: t("OpenAI"),
  anthropic: t("Anthropic")
}
const SPEECH_PROVIDER_WORDS: Record<SttProviderName, string> = {
  assemblyai: t("AssemblyAI"),
  deepgram: t("Deepgram")
}

function isModelProviderName(name: string | null): name is ModelProviderName {
  return name !== null && Object.hasOwn(MODEL_PROVIDER_WORDS, name)
}

function isSttProviderName(name: string): name is SttProviderName {
  return Object.hasOwn(SPEECH_PROVIDER_WORDS, name)
}

/** A provider whose key the core tries, in words, or by the core's name for one this window has no words for. */
function providerInWords(name: string): string {
  if (isModelProviderName(name)) return MODEL_PROVIDER_WORDS[name]
  return isSttProviderName(name) ? SPEECH_PROVIDER_WORDS[name] : name
}

// A check's fields are open in the protocol, so each is read as the type its words need, or not at all.
function textIn(fields: Fields, name: string): string | null {
  const value = fields[name]
  return typeof value === "string" ? value : null
}

function numberIn(fields: Fields, name: string): number | null {
  const value = fields[name]
  return typeof value === "number" ? value : null
}

/** A size on disk in words: whole megabytes under a gigabyte, and gigabytes to a tenth from there, each rounded down. */
export function sizeInWords(bytes: number): string {
  if (bytes < GIGABYTE) return t("{count} MB", { count: Math.floor(bytes / MEGABYTE) })
  const gigabytes = Math.floor(bytes / (GIGABYTE / 10)) / 10
  return t("{count} GB", { count: gigabytes.toLocaleString("en-US", { minimumFractionDigits: 1, maximumFractionDigits: 1 }) })
}

const STORE_WORDS: Record<DoctorCodes["store"], Words> = {
  store_ok: (fields) => {
    const version = numberIn(fields, "schemaVersion")
    const size = numberIn(fields, "databaseBytes")
    const log = numberIn(fields, "logBytes")
    if (version === null || size === null || log === null) return null
    return t("Schema version {version}, {size}, with {log} in its log file.", { version, size: sizeInWords(size), log: sizeInWords(log) })
  },
  store_checked: () => t("SQLite's own check found every table sound."),
  store_damaged: (fields) => {
    const table = textIn(fields, "table")
    if (table === null) return null
    return t("SQLite's own check found damage in the table {table}. Quit Kuroko and keep its data folder as it is.", { table })
  },
  meeting_live: () => t("Not checked while a meeting is in session.")
}

const VECTORS_WORDS: Record<DoctorCodes["vectors"], Words> = {
  vectors_ok: (fields) => {
    const model = textIn(fields, "model")
    const embedded = numberIn(fields, "embedded")
    const waiting = numberIn(fields, "waiting")
    if (model === null || embedded === null || waiting === null) return null
    return t("On, with {model}: {embedded} chunks have vectors, {waiting} wait for one.", {
      model,
      embedded: counted(embedded),
      waiting: counted(waiting)
    })
  },
  vectors_off: () => t("Off: the database's vector extension did not load, so Kuroko searches by keywords alone."),
  no_embedding_model: () => t("Off: no model that makes vectors has a key, so Kuroko searches by keywords alone.")
}

/** How far this Mac's clock stands from a server's and which way, then what to do about it; null when the fields do not say. */
function clockApartInWords(fields: Fields): string | null {
  const host = textIn(fields, "host")
  const macAheadMs = numberIn(fields, "macAheadMs")
  if (host === null || macAheadMs === null) return null
  const apart = { amount: durationInDigits(Math.abs(macAheadMs)), host }
  const where = macAheadMs < 0 ? t("{amount} behind {host}'s.", apart) : t("{amount} ahead of {host}'s.", apart)
  return `${where} ${t("Set the date and time automatically in System Settings.")}`
}

const CLOCK_WORDS: Record<DoctorCodes["clock"], Words> = {
  clock_ok: (fields) => {
    const host = textIn(fields, "host")
    return host === null ? null : t("Within a minute of {host}'s.", { host })
  },
  clock_off: clockApartInWords,
  clock_wrong: (fields) => {
    const apart = clockApartInWords(fields)
    return apart === null ? null : `${apart} ${t("Times Kuroko records are wrong until it is set.")}`
  },
  no_server_time: () => t("No service has answered in the last hour, so the clock could not be compared.")
}

const KEY_WORDS: Record<DoctorCodes["key"], Words> = {
  key_ok: (fields, provider) => {
    if (fields.customAddress !== true) return t("{provider} took the key.", { provider })
    // A model provider's key is tried by asking for its list of models, a speech-to-text provider's by opening a stream.
    return isModelProviderName(textIn(fields, "provider"))
      ? t("The address set in place of {provider}'s listed its models: {provider} itself was not asked.", { provider })
      : t("The address set in place of {provider}'s took the stream: {provider} itself was not asked.", { provider })
  },
  key_rejected: (_fields, provider) => t("{provider} refused the key. Save it again under Keys.", { provider }),
  key_restricted: (_fields, provider) => t("{provider} knows the key, which may not do what Kuroko needs.", { provider }),
  key_not_listed: (_fields, provider) =>
    t(
      "{provider} would not list its models for this key. The key may be wrong, or may lack that right, which says nothing of whether it answers.",
      { provider }
    ),
  rate_limited: (_fields, provider) => t("{provider} asked Kuroko to wait, so the key could not be checked.", { provider }),
  no_reply: (_fields, provider) => t("The check of the {provider} key did not end within 10 seconds.", { provider }),
  unavailable: (_fields, provider) => t("{provider} could not be reached, or answered with an error of its own.", { provider }),
  not_configured: (_fields, provider) => t("The address set for {provider} cannot be used.", { provider }),
  // The status is the provider's, or the code it closed the stream with; a refusal that came with neither has none.
  check_failed: (fields, provider) => {
    const status = numberIn(fields, "status")
    return status === null
      ? t("The check of the {provider} key failed.", { provider })
      : t("The check of the {provider} key failed ({status}).", { provider, status })
  },
  meeting_live: () => t("Not checked while a meeting is in session: the meeting's own stream would say.")
}

const SOURCE_WORDS: Record<DoctorCodes["source"], Words> = {
  source_ok: (_fields, label) => t("{label} took the credential.", { label }),
  key_rejected: (_fields, label) => t("{label} refused the credential. Replace it under Sources.", { label }),
  key_restricted: (fields, label) => {
    const refuses = t("{label} refuses part of what Kuroko reads with this credential.", { label })
    // How many, and never which: their names are the source's own words.
    const missing = numberIn(fields, "missing") ?? 0
    return missing > 0 ? `${refuses} ${t("Permissions it names as missing: {missing}.", { missing: counted(missing) })}` : refuses
  },
  rate_limited: (_fields, label) => t("{label} asked Kuroko to wait, so the credential could not be checked.", { label }),
  no_reply: (_fields, label) => t("The check of {label} did not end within 10 seconds.", { label }),
  unavailable: (_fields, label) => t("{label} could not be reached, or answered with an error of its own.", { label }),
  no_credential: () => t("Kuroko holds no credential for this account."),
  other_identity: () => t("The credential now acts as someone else than when the account was connected."),
  check_failed: (fields, label) => {
    const error = textIn(fields, "error")
    return error === null ? null : t("The check of {label} failed ({error}).", { label, error })
  }
}

// A folder holds no credential and asks no service, so it inherits none of a source's words: a code it never gives shows as itself.
const FOLDER_WORDS: Pick<
  Record<DoctorCodes["source"], Words>,
  "source_ok" | "key_restricted" | "unavailable" | "no_reply" | "check_failed"
> = {
  source_ok: (_fields, label) => t("Kuroko can read {label}.", { label }),
  key_restricted: (_fields, label) =>
    t("macOS does not let Kuroko read {label}. Allow Kuroko in System Settings → Privacy & Security → Files & Folders.", { label }),
  unavailable: (_fields, label) => t("Kuroko could not find {label} where it was added, or could not look at it.", { label }),
  no_reply: SOURCE_WORDS.no_reply,
  check_failed: SOURCE_WORDS.check_failed
}

const FILE_VAULT_WORDS: Record<ShellDoctorCodes["filevault"], Words> = {
  on: () => t("FileVault is on."),
  off: () => t("FileVault is off, so what Kuroko keeps is not encrypted on disk. Turn it on in System Settings → Privacy & Security."),
  unknown: () => t("Kuroko could not tell whether FileVault is on.")
}

const DISK_WORDS: Record<ShellDoctorCodes["disk"], Words> = {
  disk_ok: (fields) => {
    const free = numberIn(fields, "freeBytes")
    return free === null ? null : t("{free} free on the disk that holds Kuroko's data.", { free: sizeInWords(free) })
  },
  disk_low: (fields) => {
    const free = numberIn(fields, "freeBytes")
    const needed = numberIn(fields, "neededBytes")
    if (free === null || needed === null) return null
    return t(
      "Only {free} free on the disk that holds Kuroko's data: an update's copy of the database and a backup each need about {needed} in all.",
      { free: sizeInWords(free), needed: sizeInWords(needed) }
    )
  },
  disk_unknown: () => t("Kuroko could not read the disk's free space.")
}

const MICROPHONE_WORDS: Record<ShellDoctorCodes["microphone"], Words> = {
  granted: () => t("Kuroko may use the microphone."),
  not_determined: () => t("macOS has not been asked yet whether Kuroko may use the microphone. It asks at the first meeting."),
  denied: () => t("macOS does not let Kuroko use the microphone. Allow Kuroko in System Settings → Privacy & Security → Microphone."),
  restricted: () => t("This Mac's settings do not let Kuroko use a microphone."),
  unknown: () => t("macOS did not say whether Kuroko may use the microphone.")
}

// macOS asks at the first capture of the screen, and tells an app that is running of no grant made since it started.
const SCREEN_WORDS: Record<ShellDoctorCodes["screen"], Words> = {
  granted: () => t("Kuroko may capture the screen for a question about your screen."),
  not_determined: () =>
    t("macOS has not been asked yet whether Kuroko may capture the screen. It asks at the first question about your screen."),
  denied: () =>
    t(
      "macOS does not let Kuroko capture the screen for a question about your screen. Allow Kuroko in System Settings → Privacy & Security → Screen & System Audio Recording, then quit and open Kuroko again: macOS tells a running app only after a restart."
    ),
  restricted: () => t("This Mac's settings do not let Kuroko capture the screen for a question about your screen."),
  unknown: () => t("macOS did not say whether Kuroko may capture the screen.")
}

// macOS lets no app read whether it may record system audio: only what the last meeting, or the setup guide's sound check, heard of it can tell.
const SYSTEM_AUDIO_WORDS: Record<ShellDoctorCodes["system_audio"], Words> = {
  heard: () => t("The last meeting or sound check that listened to system audio since Kuroko started heard sound from it."),
  silent: () =>
    t(
      "The last meeting or sound check that listened to system audio heard only silence from it. If sound was playing, macOS may not let Kuroko record it: check System Settings → Privacy & Security → Screen & System Audio Recording."
    ),
  refused: () => t("macOS refused system audio to the last meeting or sound check."),
  failed: () => t("System audio failed to open in the last meeting or sound check."),
  never: () =>
    t(
      "Neither a meeting nor a sound check has listened to system audio since Kuroko started, and macOS does not say whether Kuroko may record it."
    )
}

const KEYCHAIN_WORDS: Record<ShellDoctorCodes["keychain"], Words> = {
  keychain_ok: () => t("The Keychain seals and opens keys."),
  keychain_unavailable: () => t("The Keychain did not answer, so Kuroko can neither save nor read keys.")
}

const KEYS_WORDS: Record<ShellDoctorCodes["keys"], Words> = {
  keys_open: (fields) => {
    const keys = numberIn(fields, "keys")
    if (keys === null) return null
    return keys === 0 ? t("No key is saved.") : t("Every saved key opens: {keys} in all.", { keys: counted(keys) })
  },
  keys_not_opening: (fields) => {
    const count = numberIn(fields, "count")
    if (count === null) return null
    return count === 1
      ? t("1 saved key no longer opens: save it again under Keys or Sources.")
      : t("{count} saved keys no longer open: save them again under Keys or Sources.", { count: counted(count) })
  },
  vault_unreadable: () => t("Kuroko cannot read vault.json.")
}

// General shows macOS's answer in these words; only a removal of the item General asked for is something it cannot see.
const LOGIN_ITEM_WORDS: Record<ShellDoctorCodes["login_item"], Words> = {
  enabled: () => loginItemInWords("enabled"),
  not_registered: () => loginItemInWords("not-registered"),
  removed: () =>
    t(
      "Start at login was turned on in General, but macOS does not start Kuroko: it was removed in System Settings. To start Kuroko at login, turn it on in General again."
    ),
  requires_approval: () => loginItemInWords("requires-approval"),
  not_found: () => loginItemInWords("not-found"),
  not_packaged: () => loginItemInWords("not-packaged")
}

/** The name of the source a check's fields name: as its maker writes it, or as the core names a source this build lacks. */
function sourceNameIn(fields: Fields): string | null {
  const source = textIn(fields, "source")
  return source === null ? null : (sourceKind(source)?.name ?? source)
}

/** What a check is labelled by and the words of its kind's codes, by the check's id; null for a check this window has none for. */
function knownCheck(
  { id, fields }: DoctorCheck,
  accounts: ReadonlyMap<string, string>
): { label: string; words: Readonly<Record<string, Words>> } | null {
  if (id === "store") return { label: t("Database"), words: STORE_WORDS }
  if (id === "vectors") return { label: t("Search by meaning"), words: VECTORS_WORDS }
  if (id === "clock") return { label: t("Clock"), words: CLOCK_WORDS }
  if (id === "filevault") return { label: t("FileVault"), words: FILE_VAULT_WORDS }
  if (id === "disk") return { label: t("Disk"), words: DISK_WORDS }
  if (id === "microphone") return { label: t("Microphone"), words: MICROPHONE_WORDS }
  if (id === "screen") return { label: t("Screen"), words: SCREEN_WORDS }
  if (id === "system_audio") return { label: t("System audio"), words: SYSTEM_AUDIO_WORDS }
  if (id === "keychain") return { label: t("Keychain"), words: KEYCHAIN_WORDS }
  if (id === "keys") return { label: t("Saved keys"), words: KEYS_WORDS }
  if (id === "login_item") return { label: t("Start at login"), words: LOGIN_ITEM_WORDS }
  // A kind that checks several things names the one it checked after a dot: a provider, or an account by its id.
  const keyed = /^([a-z_]+)\.(.+)$/.exec(id)
  if (keyed === null) return null
  const [, kind, checked] = keyed
  if (kind === "key") return { label: providerInWords(checked), words: KEY_WORDS }
  if (kind === "source") {
    const words = isFolderSource(textIn(fields, "source") ?? "") ? FOLDER_WORDS : SOURCE_WORDS
    return { label: accounts.get(checked) ?? sourceNameIn(fields) ?? id, words }
  }
  return null
}

/**
 * A check of the core's or the shell's as Diagnostics lists it, with an account labelled as `accounts` labels its id. A check
 * this window has no words for is shown by its id, and a code it has none for, or whose fields lack what they name, by the code.
 */
export function checkInWords(check: DoctorCheck, accounts: ReadonlyMap<string, string>): { label: string; sentence: string } {
  const known = knownCheck(check, accounts)
  if (known === null) return { label: check.id, sentence: check.code }
  const words = Object.hasOwn(known.words, check.code) ? known.words[check.code] : undefined
  return { label: known.label, sentence: words?.(check.fields, known.label) ?? check.code }
}

/** Why the core's checks could not run, in words. */
export function checksFailureInWords(error: CoreFailure): string {
  if (error.code === "unavailable") return t("The core is not running, so its checks could not run.")
  return t("The core's checks could not run ({code}).", { code: error.code })
}

/** What came of a diagnostics export, in words: the zip that was written, or the shell's own words for why none was. */
export function exportInWords(reply: DiagnosticsExportReply): string {
  return reply.ok ? t("Written: {name}, shown in Finder.", { name: reply.name }) : reply.message
}
