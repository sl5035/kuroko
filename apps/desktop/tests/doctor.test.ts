import { DOCTOR_CHECK_SCHEMA, DOCTOR_CODES, type DoctorCheck } from "@kuroko/protocol"
import ts from "typescript"
import { describe, expect, it } from "vitest"
import { checkInWords, checksFailureInWords, exportInWords, sizeInWords } from "../src/renderer/lib/doctor"
import { loginItemInWords } from "../src/renderer/lib/general"
import { SHELL_DOCTOR_CODES } from "../src/shared/doctor"
import { interfaceSource, type SourceFile } from "./shellSource"

const ACCOUNT = "01JE0ACCT00000000000000001"
const OTHER_ACCOUNT = "01JE0ACCT00000000000000002"

/** A check as the core answers with it, which has to be one the protocol takes. */
function found(id: string, code: string, fields: DoctorCheck["fields"] = {}): DoctorCheck {
  return DOCTOR_CHECK_SCHEMA.parse({ id, status: "ok", code, fields })
}

/** What Diagnostics says of a check, given the accounts' labels by their ids: none, unless the test gives some. */
function said(check: DoctorCheck, accounts: ReadonlyMap<string, string> = new Map()): { label: string; sentence: string } {
  return checkInWords(check, accounts)
}

// Every field that the words of any code name, as the core gives them.
const FIELDS = {
  schemaVersion: 14,
  databaseBytes: 52_428_800,
  logBytes: 4_194_304,
  tables: 31,
  table: "chunk",
  model: "text-embedding-3-small",
  embedded: 1_200,
  waiting: 30,
  host: "api.github.com",
  macAheadMs: 61_000,
  provider: "deepgram",
  customAddress: false,
  status: 400,
  source: "github",
  missing: 2,
  until: null,
  error: "schema_drift",
  freeBytes: 120_000_000_000,
  neededBytes: 5_000_000_000,
  keys: 3,
  count: 2
}

// A check of each kind, by the id the core gives it: a kind that checks several things names the one it checked after a dot.
const ID_OF_KIND: Readonly<Record<string, string>> = {
  store: "store",
  vectors: "vectors",
  clock: "clock",
  key: "key.deepgram",
  source: `source.${ACCOUNT}`
} satisfies Record<keyof typeof DOCTOR_CODES, string>

const EVERY_CODE = Object.entries(DOCTOR_CODES).flatMap(([kind, codes]) => codes.map((code): [string, string] => [kind, code]))
// A check of the shell's has no dot in its id, which is the id the shell's own list gives it.
const EVERY_SHELL_CODE = Object.entries(SHELL_DOCTOR_CODES).flatMap(([id, codes]) => codes.map((code): [string, string] => [id, code]))

describe("what Diagnostics says a check of the core's found", () => {
  // A check is what a provider or a source answered once, and is never shown as more than that.
  it.each(EVERY_CODE)("has words for the %s check's code %s, and they never say that anything was verified", (kind, code) => {
    const { sentence } = said(found(ID_OF_KIND[kind], code, FIELDS))

    expect(sentence).not.toBe(code)
    expect(sentence).not.toMatch(/verif/i)
  })

  it("says the database's schema version and its size, and that of its log file", () => {
    expect(said(found("store", "store_ok", { schemaVersion: 14, databaseBytes: 52_428_800, logBytes: 0 }))).toEqual({
      label: "Database",
      sentence: "Schema version 14, 52 MB, with 0 MB in its log file."
    })
  })

  it("says by which model the chunks are searched by meaning, how many have vectors and how many wait for one", () => {
    expect(said(found("vectors", "vectors_ok", { model: "text-embedding-3-small", embedded: 12_345, waiting: 0 }))).toEqual({
      label: "Search by meaning",
      sentence: "On, with text-embedding-3-small: 12,345 chunks have vectors, 0 wait for one."
    })
  })

  it.each([
    [61_000, "1:01 ahead of api.github.com's. Set the date and time automatically in System Settings."],
    [-61_000, "1:01 behind api.github.com's. Set the date and time automatically in System Settings."]
  ])("says how far this Mac's clock stands from a server's, which way, and what to set: %i ms", (macAheadMs, sentence) => {
    expect(said(found("clock", "clock_off", { host: "api.github.com", macAheadMs }))).toEqual({ label: "Clock", sentence })
  })

  it("says of a clock that is far out that the times Kuroko records are wrong until it is set", () => {
    expect(said(found("clock", "clock_wrong", { host: "api.github.com", macAheadMs: -3_723_000 })).sentence).toBe(
      "1:02:03 behind api.github.com's. Set the date and time automatically in System Settings. Times Kuroko records are wrong until it is set."
    )
  })

  it("names the server a clock within a minute was held to, and says when no server's time could be", () => {
    expect(said(found("clock", "clock_ok", { host: "localhost", macAheadMs: 59_999 })).sentence).toBe("Within a minute of localhost's.")
    expect(said(found("clock", "no_server_time")).sentence).toBe(
      "No service has answered in the last hour, so the clock could not be compared."
    )
  })

  it("labels a key by its provider, and says that it took the key, or that the address set in its place took the stream", () => {
    expect(said(found("key.deepgram", "key_ok", { provider: "deepgram", customAddress: false }))).toEqual({
      label: "Deepgram",
      sentence: "Deepgram took the key."
    })
    expect(said(found("key.assemblyai", "key_ok", { provider: "assemblyai", customAddress: true }))).toEqual({
      label: "AssemblyAI",
      sentence: "The address set in place of AssemblyAI's took the stream: AssemblyAI itself was not asked."
    })
  })

  it("labels a model provider's key by its name, and says that the address set in its place listed its models", () => {
    expect(said(found("key.openai", "key_ok", { provider: "openai", customAddress: false, models: 2 }))).toEqual({
      label: "OpenAI",
      sentence: "OpenAI took the key."
    })
    expect(said(found("key.anthropic", "key_ok", { provider: "anthropic", customAddress: true, models: 2 }))).toEqual({
      label: "Anthropic",
      sentence: "The address set in place of Anthropic's listed its models: Anthropic itself was not asked."
    })
  })

  // A key that may not list the models can still answer: the words never call it refused, or wrong for certain.
  it("says of a provider that would not list its models for the key that this says nothing of whether the key answers", () => {
    expect(said(found("key.openai", "key_not_listed", { provider: "openai", customAddress: false, status: 401 }))).toEqual({
      label: "OpenAI",
      sentence:
        "OpenAI would not list its models for this key. The key may be wrong, or may lack that right, which says nothing of whether it answers."
    })
  })

  it("says that the address set for a provider cannot be used", () => {
    expect(said(found("key.anthropic", "not_configured", { provider: "anthropic", customAddress: true })).sentence).toBe(
      "The address set for Anthropic cannot be used."
    )
  })

  it("says with which status the check of a key failed, and only that it failed when the provider gave none", () => {
    expect(said(found("key.deepgram", "check_failed", { provider: "deepgram", customAddress: false, status: 400 })).sentence).toBe(
      "The check of the Deepgram key failed (400)."
    )
    expect(said(found("key.deepgram", "check_failed", { provider: "deepgram", customAddress: false })).sentence).toBe(
      "The check of the Deepgram key failed."
    )
  })

  it("labels a key of a provider it has no words for by the name the core gives that provider", () => {
    expect(said(found("key.whisperline", "key_rejected", { provider: "whisperline", customAddress: false }))).toEqual({
      label: "whisperline",
      sentence: "whisperline refused the key. Save it again under Keys."
    })
  })

  it("labels the check of an account by the account's label, and without one by the name of its source", () => {
    const accounts = new Map([[ACCOUNT, "Platform repositories"]])

    expect(said(found(`source.${ACCOUNT}`, "source_ok", { source: "github" }), accounts)).toEqual({
      label: "Platform repositories",
      sentence: "Platform repositories took the credential."
    })
    expect(said(found(`source.${OTHER_ACCOUNT}`, "key_rejected", { source: "linear" }), accounts)).toEqual({
      label: "Linear",
      sentence: "Linear refused the credential. Replace it under Sources."
    })
    // A source this build has no connector for is named as the core names it.
    expect(said(found(`source.${OTHER_ACCOUNT}`, "source_ok", { source: "jira" }), accounts).label).toBe("jira")
  })

  it("says how many permissions a source names as missing, and nothing of them when it names none", () => {
    expect(said(found(`source.${ACCOUNT}`, "key_restricted", { source: "github", missing: 0 })).sentence).toBe(
      "GitHub refuses part of what Kuroko reads with this credential."
    )
    expect(said(found(`source.${ACCOUNT}`, "key_restricted", { source: "github", missing: 2 })).sentence).toBe(
      "GitHub refuses part of what Kuroko reads with this credential. Permissions it names as missing: 2."
    )
  })

  it("says with which code the check of an account failed", () => {
    expect(said(found(`source.${ACCOUNT}`, "check_failed", { source: "linear", error: "schema_drift" })).sentence).toBe(
      "The check of Linear failed (schema_drift)."
    )
  })

  it("words the check of a folder as a folder's, and never as a credential's", () => {
    const accounts = new Map([[ACCOUNT, "Team notes"]])
    const folder = (code: string): DoctorCheck => found(`source.${ACCOUNT}`, code, { source: "localfs", missing: 1, error: "schema_drift" })
    const worded = ["source_ok", "key_restricted", "unavailable", "no_reply", "check_failed"]
    const shownByCode = ["key_rejected", "rate_limited", "no_credential", "other_identity"]

    expect(said(folder("source_ok"), accounts)).toEqual({ label: "Team notes", sentence: "Kuroko can read Team notes." })
    expect(said(folder("key_restricted"), accounts).sentence).toBe(
      "macOS does not let Kuroko read Team notes. Allow Kuroko in System Settings → Privacy & Security → Files & Folders."
    )
    expect(said(folder("unavailable"), accounts).sentence).toBe(
      "Kuroko could not find Team notes where it was added, or could not look at it."
    )
    expect(said(folder("no_reply"), accounts).sentence).toBe("The check of Team notes did not end within 10 seconds.")
    expect(said(folder("check_failed"), accounts).sentence).toBe("The check of Team notes failed (schema_drift).")
    for (const code of worded) {
      const { sentence } = said(folder(code), accounts)
      expect(sentence).not.toBe(code)
      expect(sentence).not.toMatch(/credential/i)
    }
    for (const code of shownByCode) expect(said(folder(code), accounts).sentence).toBe(code)
    expect([...worded, ...shownByCode].sort()).toEqual([...DOCTOR_CODES.source].sort())
    expect(said(found(`source.${OTHER_ACCOUNT}`, "key_restricted", { source: "github", missing: 1 }), accounts).sentence).toBe(
      "GitHub refuses part of what Kuroko reads with this credential. Permissions it names as missing: 1."
    )
  })

  // A newer core's: the protocol takes any id and any code of their forms, so that an older window can show them.
  it("shows a check it has no words for by its id and its code", () => {
    expect(said(found("backups.daily", "backup_unread", { missing: 1 }))).toEqual({ label: "backups.daily", sentence: "backup_unread" })
    expect(said(found("store.daily", "store_ok", FIELDS))).toEqual({ label: "store.daily", sentence: "store_ok" })
  })

  it("shows a code it has no words for by the code, under the label of its check", () => {
    expect(said(found("store", "store_locked"))).toEqual({ label: "Database", sentence: "store_locked" })
    expect(said(found("key.deepgram", "key_expired", { provider: "deepgram" }))).toEqual({ label: "Deepgram", sentence: "key_expired" })
  })

  it("shows a code by the code itself when the check's fields lack what its words name, or hold it as something else", () => {
    expect(said(found("store", "store_ok", { schemaVersion: 14 })).sentence).toBe("store_ok")
    expect(said(found("clock", "clock_off", { host: "api.github.com", macAheadMs: "61000" })).sentence).toBe("clock_off")
    expect(said(found(`source.${ACCOUNT}`, "check_failed", { source: "linear" })).sentence).toBe("check_failed")
  })
})

describe("what Diagnostics says a check of the shell's found", () => {
  it.each(EVERY_SHELL_CODE)("has words for the %s check's code %s, and they never say that anything was verified", (id, code) => {
    const { sentence } = said(found(id, code, FIELDS))

    expect(sentence).not.toBe(code)
    expect(sentence).not.toMatch(/verif/i)
  })

  it.each([
    ["on", "FileVault is on."],
    ["off", "FileVault is off, so what Kuroko keeps is not encrypted on disk. Turn it on in System Settings → Privacy & Security."],
    ["unknown", "Kuroko could not tell whether FileVault is on."]
  ])("says of FileVault, for the code %s, whether what Kuroko keeps is encrypted and where to turn it on", (code, sentence) => {
    expect(said(found("filevault", code))).toEqual({ label: "FileVault", sentence })
  })

  it("says how much is free on the disk that holds Kuroko's data", () => {
    expect(said(found("disk", "disk_ok", { freeBytes: 120_000_000_000, neededBytes: 5_000_000_000 }))).toEqual({
      label: "Disk",
      sentence: "120.0 GB free on the disk that holds Kuroko's data."
    })
  })

  it("says how little is free when that is too little, and how much an update's copy of the database and a backup need", () => {
    expect(said(found("disk", "disk_low", { freeBytes: 4_999_999_999, neededBytes: 6_000_000_000 })).sentence).toBe(
      "Only 4.9 GB free on the disk that holds Kuroko's data: an update's copy of the database and a backup each need about 6.0 GB in all."
    )
  })

  it("says when the disk's free space could not be read", () => {
    expect(said(found("disk", "disk_unknown"))).toEqual({ label: "Disk", sentence: "Kuroko could not read the disk's free space." })
  })

  it.each([
    ["granted", "Kuroko may use the microphone."],
    ["not_determined", "macOS has not been asked yet whether Kuroko may use the microphone. It asks at the first meeting."],
    ["denied", "macOS does not let Kuroko use the microphone. Allow Kuroko in System Settings → Privacy & Security → Microphone."],
    ["restricted", "This Mac's settings do not let Kuroko use a microphone."],
    ["unknown", "macOS did not say whether Kuroko may use the microphone."]
  ])("says of the microphone, for the code %s, what macOS lets Kuroko do and where to change it", (code, sentence) => {
    expect(said(found("microphone", code))).toEqual({ label: "Microphone", sentence })
  })

  // macOS tells an app that is running of no screen grant made since it started.
  it.each([
    ["granted", "Kuroko may capture the screen for a question about your screen."],
    [
      "not_determined",
      "macOS has not been asked yet whether Kuroko may capture the screen. It asks at the first question about your screen."
    ],
    [
      "denied",
      "macOS does not let Kuroko capture the screen for a question about your screen. Allow Kuroko in System Settings → Privacy & Security → Screen & System Audio Recording, then quit and open Kuroko again: macOS tells a running app only after a restart."
    ],
    ["restricted", "This Mac's settings do not let Kuroko capture the screen for a question about your screen."],
    ["unknown", "macOS did not say whether Kuroko may capture the screen."]
  ])("says of the screen, for the code %s, what macOS lets Kuroko do and where to change it", (code, sentence) => {
    expect(said(found("screen", code))).toEqual({ label: "Screen", sentence })
  })

  it("shows a check of the disk by its code when its fields lack the sizes its words name", () => {
    expect(said(found("disk", "disk_low", { freeBytes: 4_999_999_999 }))).toEqual({ label: "Disk", sentence: "disk_low" })
    expect(said(found("disk", "disk_ok", { freeBytes: "120000000000" })).sentence).toBe("disk_ok")
  })

  // macOS lets no app read whether it may record system audio: only what the last meeting heard of it can tell.
  it.each([
    ["heard", "The last meeting or sound check that listened to system audio since Kuroko started heard sound from it."],
    [
      "silent",
      "The last meeting or sound check that listened to system audio heard only silence from it. If sound was playing, macOS may not let Kuroko record it: check System Settings → Privacy & Security → Screen & System Audio Recording."
    ],
    ["refused", "macOS refused system audio to the last meeting or sound check."],
    ["failed", "System audio failed to open in the last meeting or sound check."],
    [
      "never",
      "Neither a meeting nor a sound check has listened to system audio since Kuroko started, and macOS does not say whether Kuroko may record it."
    ]
  ])("says of system audio, for the code %s, what the last meeting or sound check that listened to it found", (code, sentence) => {
    expect(said(found("system_audio", code))).toEqual({ label: "System audio", sentence })
  })

  it.each([
    ["keychain_ok", "The Keychain seals and opens keys."],
    ["keychain_unavailable", "The Keychain did not answer, so Kuroko can neither save nor read keys."]
  ])("says of the Keychain, for the code %s, whether keys can be saved and read", (code, sentence) => {
    expect(said(found("keychain", code))).toEqual({ label: "Keychain", sentence })
  })

  it("says that every saved key opens, and how many there are", () => {
    expect(said(found("keys", "keys_open", { keys: 3 }))).toEqual({ label: "Saved keys", sentence: "Every saved key opens: 3 in all." })
  })

  it("says that no key is saved when there is none to open", () => {
    expect(said(found("keys", "keys_open", { keys: 0 })).sentence).toBe("No key is saved.")
  })

  it.each([
    [1, "1 saved key no longer opens: save it again under Keys or Sources."],
    [2, "2 saved keys no longer open: save them again under Keys or Sources."]
  ])("says how many saved keys no longer open, %i, and where to save them again", (count, sentence) => {
    expect(said(found("keys", "keys_not_opening", { count })).sentence).toBe(sentence)
  })

  it("says when vault.json cannot be read", () => {
    expect(said(found("keys", "vault_unreadable"))).toEqual({ label: "Saved keys", sentence: "Kuroko cannot read vault.json." })
  })

  it("shows a check of the saved keys by its code when its fields lack the count its words name", () => {
    expect(said(found("keys", "keys_open")).sentence).toBe("keys_open")
    expect(said(found("keys", "keys_not_opening", { count: "2" })).sentence).toBe("keys_not_opening")
  })

  // General shows what macOS says of the login item in the same words: Diagnostics adds only what General cannot see.
  it.each([
    ["enabled", "enabled"],
    ["not_registered", "not-registered"],
    ["requires_approval", "requires-approval"],
    ["not_found", "not-found"],
    ["not_packaged", "not-packaged"]
  ] as const)("says of start at login, for the code %s, what General says when macOS says %s", (code, state) => {
    expect(said(found("login_item", code))).toEqual({ label: "Start at login", sentence: loginItemInWords(state) })
  })

  // General's switch shows what macOS says, so it is off by then: only the setting still asks for start at login.
  it("says that start at login was turned on in General but removed in System Settings, and how to ask macOS again", () => {
    expect(said(found("login_item", "removed"))).toEqual({
      label: "Start at login",
      sentence:
        "Start at login was turned on in General, but macOS does not start Kuroko: it was removed in System Settings. To start Kuroko at login, turn it on in General again."
    })
  })
})

describe("what Diagnostics says when the core's checks could not run", () => {
  it("is that the core is not running, when the shell has no core to ask", () => {
    expect(checksFailureInWords({ code: "unavailable" })).toBe("The core is not running, so its checks could not run.")
  })

  it("is the code of what went wrong otherwise", () => {
    expect(checksFailureInWords({ code: "internal" })).toBe("The core's checks could not run (internal).")
  })
})

describe("what Diagnostics says of an export", () => {
  it("is the zip's name and where it is shown, once it is written", () => {
    expect(exportInWords({ ok: true, name: "kuroko-diagnostics-2026-12-08T14-03-22Z.zip" })).toBe(
      "Written: kuroko-diagnostics-2026-12-08T14-03-22Z.zip, shown in Finder."
    )
  })

  it("is the shell's own words for why there is no zip", () => {
    const message = "Kuroko couldn't write the diagnostics zip (ENOSPC). Try again."

    expect(exportInWords({ ok: false, message })).toBe(message)
  })
})

describe("a size in words", () => {
  it.each([
    [0, "0 MB"],
    [999_999, "0 MB"],
    [1_000_000, "1 MB"],
    [999_999_999, "999 MB"],
    [1_000_000_000, "1.0 GB"],
    [1_999_999_999, "1.9 GB"],
    [2_500_000_000_000, "2,500.0 GB"]
  ])("is whole megabytes under a gigabyte and gigabytes to a tenth from there, each rounded down: %i bytes is %s", (bytes, words) => {
    expect(sizeInWords(bytes)).toBe(words)
  })
})

/**
 * How a file names the method that runs the core's checks as a value: as what `core.call` is asked to call, and in any other
 * way. A type that names it calls nothing, and a call has to be handed the name as a value.
 */
function namings({ name, text }: SourceFile): { called: number; otherwise: string[] } {
  const kind = name.endsWith(".tsx") ? ts.ScriptKind.TSX : ts.ScriptKind.TS
  const file = ts.createSourceFile(name, text, ts.ScriptTarget.Latest, true, kind)
  let called = 0
  const otherwise: string[] = []
  const visit = (node: ts.Node): void => {
    if (ts.isStringLiteralLike(node) && node.text === "doctor.run" && !ts.isLiteralTypeNode(node.parent)) {
      if (isCalledByCore(node)) called += 1
      else otherwise.push(`${name}: ${node.parent.getText(file)}`)
    }
    ts.forEachChild(node, visit)
  }
  visit(file)
  return { called, otherwise }
}

function isCalledByCore(node: ts.StringLiteralLike): boolean {
  const call = node.parent
  return ts.isCallExpression(call) && call.arguments[0] === node && call.expression.getText() === "core.call"
}

describe("what runs the core's checks", () => {
  // They send the speech-to-text key to its provider and every credential to its source. A hook calls as a section is shown
  // and again each time the core is ready, so the call is made by a press's handler and by nothing else.
  it("is a press alone: the interface names the method only as what core.call is asked to call", () => {
    const namedIn = interfaceSource().map(namings)

    expect(namedIn.flatMap(({ otherwise }) => otherwise)).toEqual([])
    expect(namedIn.reduce((calls, { called }) => calls + called, 0)).toBeGreaterThan(0)
  })

  it("would be found named in any other way", () => {
    const madeUp: SourceFile = {
      name: "src/renderer/windows/MadeUp.tsx",
      text: `const METHOD = "doctor.run"
export function MadeUp() {
  const [reply, setReply] = useState<CoreCallReply<"doctor.run"> | null>(null)
  const checks = useCoreCall("doctor.run", {})
  const query = new CoreQuery(() => api.core.call('doctor.run', {}))
  return <button onClick={() => void core.call("doctor.run", {}).then(setReply)}>{t("Run the checks")}</button>
}
`
    }

    expect(namings(madeUp)).toEqual({
      called: 1,
      otherwise: [
        `src/renderer/windows/MadeUp.tsx: METHOD = "doctor.run"`,
        `src/renderer/windows/MadeUp.tsx: useCoreCall("doctor.run", {})`,
        `src/renderer/windows/MadeUp.tsx: api.core.call('doctor.run', {})`
      ]
    })
  })
})
