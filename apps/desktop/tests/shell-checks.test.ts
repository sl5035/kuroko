import path from "node:path"
import { DOCTOR_CHECK_SCHEMA, type DoctorCheck } from "@kuroko/protocol"
import { describe, expect, it, vi } from "vitest"
import { pressedShellChecks, shellChecks, type ShellCheckDeps } from "../src/main/doctor/shellChecks"
import type { FileVaultState } from "../src/main/sources/fileVault"
import type { KeychainStorage } from "../src/main/vault/secretBox"
import type { VaultName } from "../src/main/vault/vault"
import { SHELL_DOCTOR_CODES } from "../src/shared/doctor"
import type { LoginItemState } from "../src/shared/types"

/** A data folder, made up: nothing is read from it, as the stand-ins below answer for the disk. */
const HOME = "/Users/made-up/Library/Application Support/Kuroko"
const DATABASE = path.join(HOME, "db", "kuroko.db")

type Device = "microphone" | "screen"

/** The name of the secret of an account as the vault holds it, the account's id ending in `n`. */
function secretOf(n: number, slot: "token" | "apiKey"): string {
  return `source.01JE0ACCT0000000000000000${n}.${slot}`
}

const OPENAI = "openai.apiKey"
const DEEPGRAM = "deepgram.apiKey"
const GITHUB = secretOf(1, "token")

/** An error as Node gives one of a file, with its code. */
function failure(code: string): Error {
  return Object.assign(new Error(`${code}: made-up failure of a quokka-word folder`), { code })
}

/** A disk with `free` bytes free, that holds a database of `database` bytes and beside it a log of `log` bytes. */
function disk(free: number, database: number, log = 0): Pick<ShellCheckDeps, "freeBytes" | "fileBytes"> {
  const sizes = new Map([
    [DATABASE, database],
    [`${DATABASE}-wal`, log]
  ])
  return { freeBytes: () => free, fileBytes: (file) => sizes.get(file) ?? 0 }
}

/** macOS's answer for each device, as the test gives them. */
function macOSSays(answers: Record<Device, string>): Pick<ShellCheckDeps, "mediaAccess"> {
  return { mediaAccess: (device) => answers[device] }
}

/** Stands in for Electron's safeStorage: it seals a text by turning it round, and opens what it sealed. */
function keychain(changed: Partial<KeychainStorage> = {}): KeychainStorage {
  return {
    isAsyncEncryptionAvailable: () => Promise.resolve(true),
    encryptStringAsync: (plain) => Promise.resolve(Buffer.from([...plain].reverse().join(""))),
    decryptStringAsync: (sealed) => Promise.resolve({ result: [...sealed.toString()].reverse().join(""), shouldReEncrypt: false }),
    ...changed
  }
}

/** A vault that holds keys under these names, in this order, or that cannot be read: each key opens but those of `closed`. */
function vaultHolding(held: string[] | null, closed: readonly string[] = []): ShellCheckDeps["vault"] {
  return { held: () => held, open: (name) => Promise.resolve(closed.includes(name) ? null : "made-up key") }
}

/** FileVault as fdesetup's check says it is, and the login item as macOS says it is beside what General last asked for. */
function macOSKeeps(fileVault: FileVaultState, loginItem: LoginItemState, autoLaunch: boolean) {
  return { fileVault: () => Promise.resolve(fileVault), loginItem: () => loginItem, autoLaunch: () => autoLaunch }
}

/**
 * The shell's checks over stand-ins that answer as the test says: by default FileVault on, a disk with room and no database on
 * it yet, both devices allowed, system audio heard, a Keychain that seals and opens, two saved keys that open, and a login item
 * macOS starts as it was asked to. Each line logged is kept.
 */
function checksOn(changed: Partial<ShellCheckDeps> = {}) {
  const logged: unknown[][] = []
  const deps: ShellCheckDeps = {
    home: HOME,
    ...disk(120_000_000_000, 0),
    ...macOSSays({ microphone: "granted", screen: "granted" }),
    systemAudio: () => "heard",
    keychain: keychain(),
    vault: vaultHolding([OPENAI, GITHUB]),
    ...macOSKeeps("on", "enabled", true),
    logger: { warn: (...line: unknown[]) => void logged.push(["warn", ...line]) },
    ...changed
  }
  return { logged, deps, checks: (options = { keys: true }) => shellChecks(deps, options) }
}

/** The id of every check of the shell's, in the order they are made. */
const EVERY_ID = ["filevault", "disk", "microphone", "screen", "system_audio", "keychain", "keys", "login_item"]

/** The check of an id among those made, which the test needs there. */
function checkOf(checks: DoctorCheck[], id: string): DoctorCheck {
  const check = checks.find((made) => made.id === id)
  if (check === undefined) throw new Error(`No check has the id ${id}`)
  return check
}

describe("the shell's checks", () => {
  it("are FileVault's, the disk's, the devices', system audio's, the Keychain's, the saved keys' and start at login's, in that order", async () => {
    expect((await checksOn().checks()).map(({ id }) => id)).toEqual(EVERY_ID)
  })

  it("are every one on a press in Diagnostics, the saved keys' among them", async () => {
    const checks = await pressedShellChecks(checksOn().deps)()

    expect(checks.map(({ id }) => id)).toEqual(EVERY_ID)
    expect(checkOf(checks, "keys")).toMatchObject({ code: "keys_open", fields: { keys: 2 } })
  })

  // A window shows them beside the core's, and an export writes them out: each must be a check the protocol takes.
  it("are each one the protocol takes, with a code its id lists", async () => {
    const codesOf = new Map<string, readonly string[]>(Object.entries(SHELL_DOCTOR_CODES))
    const checks = [
      ...(await checksOn().checks()),
      ...(await checksOn({
        ...disk(1, 0),
        ...macOSSays({ microphone: "denied", screen: "weird" }),
        systemAudio: () => "refused",
        keychain: keychain({ isAsyncEncryptionAvailable: () => Promise.resolve(false) }),
        vault: vaultHolding([OPENAI, GITHUB], [GITHUB]),
        ...macOSKeeps("off", "not-registered", true)
      }).checks()),
      ...(await checksOn({ vault: vaultHolding(null), ...macOSKeeps("unknown", "not-packaged", false) }).checks())
    ]

    for (const check of checks) {
      expect(DOCTOR_CHECK_SCHEMA.parse(check)).toEqual(check)
      expect(codesOf.get(check.id)).toContain(check.code)
    }
  })

  it("log nothing while every reading answers", async () => {
    const { logged, checks } = checksOn({
      ...disk(1, 0),
      ...macOSSays({ microphone: "denied", screen: "not-determined" }),
      systemAudio: () => "never",
      keychain: keychain({ isAsyncEncryptionAvailable: () => Promise.resolve(false) }),
      vault: vaultHolding([OPENAI, GITHUB], [GITHUB]),
      ...macOSKeeps("unknown", "not-registered", true)
    })

    await checks()

    expect(logged).toEqual([])
  })
})

describe("the FileVault check", () => {
  // Off, what Kuroko keeps of a source lies unencrypted on disk; not known, fdesetup's answer said nothing of it.
  it.each([
    ["ok", "on"],
    ["warn", "off"],
    ["unknown", "unknown"]
  ] as const)("has the status %s when fdesetup's check says FileVault is %s", async (status, state) => {
    const checks = await checksOn(macOSKeeps(state, "enabled", true)).checks()

    expect(checkOf(checks, "filevault")).toEqual({ id: "filevault", status, code: state, fields: {} })
  })

  it("asks fdesetup's check once for each run, an export's too", async () => {
    const fileVault = vi.fn(() => Promise.resolve<FileVaultState>("on"))
    const { checks } = checksOn({ fileVault })

    await checks()
    await checks({ keys: false })

    expect(fileVault).toHaveBeenCalledTimes(2)
  })
})

describe("the disk check", () => {
  it.each([
    [4_999_999_999, "warn", "disk_low"],
    [5_000_000_000, "ok", "disk_ok"]
  ])("asks for 5,000,000,000 bytes free beside a database of 1,000,000,000: %i free is %s", async (free, status, code) => {
    const checks = await checksOn(disk(free, 1_000_000_000)).checks()

    expect(checkOf(checks, "disk")).toEqual({ id: "disk", status, code, fields: { freeBytes: free, neededBytes: 5_000_000_000 } })
  })

  // An update's copy of the database and a backup each take about as much again as the database.
  it.each([
    [5_999_999_999, "warn", "disk_low"],
    [6_000_000_000, "ok", "disk_ok"]
  ])("asks for twice a database of 3,000,000,000 bytes free: %i free is %s", async (free, status, code) => {
    const checks = await checksOn(disk(free, 3_000_000_000)).checks()

    expect(checkOf(checks, "disk")).toEqual({ id: "disk", status, code, fields: { freeBytes: free, neededBytes: 6_000_000_000 } })
  })

  it("counts the log beside the database as part of it", async () => {
    const checks = await checksOn(disk(5_999_999_999, 2_000_000_000, 1_000_000_000)).checks()

    expect(checkOf(checks, "disk")).toMatchObject({ code: "disk_low", fields: { neededBytes: 6_000_000_000 } })
  })

  it("asks how much is free on the disk of the data folder, and the sizes of the database and of its log there", async () => {
    const freeBytes = vi.fn((_folder: string) => 120_000_000_000)
    const fileBytes = vi.fn((_file: string) => 0)

    await checksOn({ freeBytes, fileBytes }).checks()

    expect(freeBytes.mock.calls).toEqual([[HOME]])
    expect(fileBytes.mock.calls.map(([file]) => file).sort()).toEqual([DATABASE, `${DATABASE}-wal`])
  })

  it("is not known when the free space could not be read, which is logged by the error's code and never its message", async () => {
    const { logged, checks } = checksOn({
      freeBytes: () => {
        throw failure("EACCES")
      }
    })

    expect(checkOf(await checks(), "disk")).toEqual({ id: "disk", status: "unknown", code: "disk_unknown", fields: {} })
    expect(logged).toEqual([["warn", "doctor", "reading_failed", { check: "disk", error: "EACCES" }]])
  })

  it("is not known when the database's size could not be read", async () => {
    const { logged, checks } = checksOn({
      fileBytes: () => {
        throw failure("EPERM")
      }
    })

    expect(checkOf(await checks(), "disk")).toEqual({ id: "disk", status: "unknown", code: "disk_unknown", fields: {} })
    expect(logged).toEqual([["warn", "doctor", "reading_failed", { check: "disk", error: "EPERM" }]])
  })
})

describe("the checks of the microphone and the screen", () => {
  // A meeting cannot do without the microphone, and only a question about the screen needs the screen.
  it.each([
    ["microphone", "granted", "ok", "granted"],
    ["microphone", "not-determined", "warn", "not_determined"],
    ["microphone", "denied", "fail", "denied"],
    ["microphone", "restricted", "fail", "restricted"],
    ["microphone", "unknown", "unknown", "unknown"],
    ["microphone", "weird", "unknown", "unknown"],
    ["screen", "granted", "ok", "granted"],
    ["screen", "not-determined", "warn", "not_determined"],
    ["screen", "denied", "warn", "denied"],
    ["screen", "restricted", "warn", "restricted"],
    ["screen", "unknown", "unknown", "unknown"],
    ["screen", "weird", "unknown", "unknown"]
  ] as const)("say of the %s, which macOS answers %s for, %s with the code %s", async (device, answer, status, code) => {
    const other = device === "microphone" ? "screen" : "microphone"
    const answers: Record<Device, string> = { microphone: "granted", screen: "granted", [device]: answer }

    const checks = await checksOn(macOSSays(answers)).checks()

    expect(checkOf(checks, device)).toEqual({ id: device, status, code, fields: {} })
    expect(checkOf(checks, other)).toEqual({ id: other, status: "ok", code: "granted", fields: {} })
  })

  it("ask macOS of each device by the name Electron takes for it", async () => {
    const mediaAccess = vi.fn((_device: Device) => "granted")

    await checksOn({ mediaAccess }).checks()

    expect(mediaAccess.mock.calls).toEqual([["microphone"], ["screen"]])
  })

  it("say a device is not known when macOS's answer could not be read, which is logged by the error's name alone", async () => {
    const { logged, checks } = checksOn({
      mediaAccess: (device) => {
        if (device === "screen") throw new TypeError("made-up failure of a quokka-word device")
        return "granted"
      }
    })
    const made = await checks()

    expect(checkOf(made, "screen")).toEqual({ id: "screen", status: "unknown", code: "unknown", fields: {} })
    expect(checkOf(made, "microphone")).toEqual({ id: "microphone", status: "ok", code: "granted", fields: {} })
    expect(logged).toEqual([["warn", "doctor", "reading_failed", { check: "screen", error: "TypeError" }]])
  })
})

describe("the check of system audio", () => {
  // Only what the last capture heard can tell: macOS lets no app read whether it may record system audio.
  it.each([
    ["ok", "heard"],
    ["warn", "silent"],
    ["fail", "refused"],
    ["warn", "failed"],
    ["unknown", "never"]
  ] as const)("has the status %s when what the last capture heard of system audio is %s", async (status, heard) => {
    const checks = await checksOn({ systemAudio: () => heard }).checks()

    expect(checkOf(checks, "system_audio")).toEqual({ id: "system_audio", status, code: heard, fields: {} })
  })
})

describe("the Keychain check", () => {
  it("says the Keychain seals and opens keys when a text it sealed opens as it was", async () => {
    expect(checkOf(await checksOn().checks(), "keychain")).toEqual({ id: "keychain", status: "ok", code: "keychain_ok", fields: {} })
  })

  it("seals a text of its own and no key, and opens what it sealed", async () => {
    const storage = keychain()
    const encryptStringAsync = vi.fn(storage.encryptStringAsync)
    const decryptStringAsync = vi.fn(storage.decryptStringAsync)

    await checksOn({ keychain: { ...storage, encryptStringAsync, decryptStringAsync } }).checks()

    expect(encryptStringAsync.mock.calls).toEqual([["kuroko-keychain-probe"]])
    expect(decryptStringAsync.mock.calls).toEqual([[Buffer.from("eborp-niahcyek-okoruk")]])
  })

  it("says the Keychain is unavailable when macOS says it cannot seal, which is no failed reading", async () => {
    const encryptStringAsync = vi.fn((plain: string) => Promise.resolve(Buffer.from(plain)))
    const { logged, checks } = checksOn({
      keychain: keychain({ isAsyncEncryptionAvailable: () => Promise.resolve(false), encryptStringAsync })
    })

    expect(checkOf(await checks(), "keychain")).toEqual({ id: "keychain", status: "fail", code: "keychain_unavailable", fields: {} })
    expect(encryptStringAsync).not.toHaveBeenCalled()
    expect(logged).toEqual([])
  })

  it("says the Keychain is unavailable when what it sealed opens to another text", async () => {
    const { logged, checks } = checksOn({
      keychain: keychain({ decryptStringAsync: () => Promise.resolve({ result: "another text", shouldReEncrypt: false }) })
    })

    expect(checkOf(await checks(), "keychain")).toEqual({ id: "keychain", status: "fail", code: "keychain_unavailable", fields: {} })
    expect(logged).toEqual([])
  })

  // The box the vault seals keys with puts an error of its own in place of the Keychain's when a text does not open.
  it.each([
    [
      "asking whether it can seal",
      { isAsyncEncryptionAvailable: () => Promise.reject(new TypeError("quokka-word keychain")) },
      "TypeError"
    ],
    ["sealing", { encryptStringAsync: () => Promise.reject(failure("ERR_SEALING")) }, "ERR_SEALING"],
    ["opening", { decryptStringAsync: () => Promise.reject(failure("ERR_OPENING")) }, "Error"]
  ])("says the Keychain is unavailable when it fails at %s, logged by the error's code or name alone", async (_step, changed, error) => {
    const { logged, checks } = checksOn({ keychain: keychain(changed) })

    expect(checkOf(await checks(), "keychain")).toEqual({ id: "keychain", status: "fail", code: "keychain_unavailable", fields: {} })
    expect(logged).toEqual([["warn", "doctor", "reading_failed", { check: "keychain", error }]])
  })
})

describe("the check of the saved keys", () => {
  it("says every saved key opens, and how many there are", async () => {
    const checks = await checksOn({ vault: vaultHolding([OPENAI, GITHUB, DEEPGRAM]) }).checks()

    expect(checkOf(checks, "keys")).toEqual({ id: "keys", status: "ok", code: "keys_open", fields: { keys: 3 } })
  })

  it("says how many saved keys no longer open, and carries that count alone", async () => {
    const checks = await checksOn({ vault: vaultHolding([OPENAI, GITHUB, DEEPGRAM], [DEEPGRAM, OPENAI]) }).checks()

    expect(checkOf(checks, "keys")).toEqual({ id: "keys", status: "warn", code: "keys_not_opening", fields: { count: 2 } })
  })

  // A later build may save a key under a name this one cannot read: the vault keeps it as it was written.
  it("opens each key the vault holds under a name this build reads, and counts only those", async () => {
    const open = vi.fn((_name: VaultName) => Promise.resolve<string | null>("made-up key"))

    const checks = await checksOn({ vault: { held: () => [OPENAI, "mistral.apiKey", GITHUB], open } }).checks()

    expect(open.mock.calls).toEqual([[OPENAI], [GITHUB]])
    expect(checkOf(checks, "keys")).toEqual({ id: "keys", status: "ok", code: "keys_open", fields: { keys: 2 } })
  })

  it("says vault.json cannot be read when the vault cannot read it, and opens nothing", async () => {
    const open = vi.fn((_name: VaultName) => Promise.resolve<string | null>("made-up key"))

    const checks = await checksOn({ vault: { held: () => null, open } }).checks()

    expect(checkOf(checks, "keys")).toEqual({ id: "keys", status: "warn", code: "vault_unreadable", fields: {} })
    expect(open).not.toHaveBeenCalled()
  })

  // Opening a key can seal it again, which writes vault.json: an export reads nothing of the vault.
  it("is left out of an export's checks, which neither list nor open the saved keys", async () => {
    const held = vi.fn((): string[] | null => [OPENAI])
    const open = vi.fn((_name: VaultName) => Promise.resolve<string | null>("made-up key"))

    const checks = await checksOn({ vault: { held, open } }).checks({ keys: false })

    expect(checks.map(({ id }) => id)).toEqual(EVERY_ID.filter((id) => id !== "keys"))
    expect(held).not.toHaveBeenCalled()
    expect(open).not.toHaveBeenCalled()
  })
})

describe("the check of start at login", () => {
  // Only a switch that is on in General and an item macOS no longer has say that it was removed in System Settings.
  it.each([
    ["enabled", "on", "ok", "enabled"],
    ["enabled", "off", "ok", "enabled"],
    ["not-registered", "on", "warn", "removed"],
    ["not-registered", "off", "ok", "not_registered"],
    ["requires-approval", "on", "warn", "requires_approval"],
    ["requires-approval", "off", "warn", "requires_approval"],
    ["not-found", "on", "warn", "not_found"],
    ["not-found", "off", "warn", "not_found"],
    ["not-packaged", "on", "unknown", "not_packaged"],
    ["not-packaged", "off", "unknown", "not_packaged"]
  ] as const)(
    "says of a login item macOS says is %s, with General's switch %s, %s with the code %s",
    async (state, flipped, status, code) => {
      const checks = await checksOn(macOSKeeps("on", state, flipped === "on")).checks()

      expect(checkOf(checks, "login_item")).toEqual({ id: "login_item", status, code, fields: {} })
    }
  )
})
