import path from "node:path"
import { DOCTOR_CHECK_SCHEMA, type DoctorCheck } from "@kuroko/protocol"
import { describe, expect, it, vi } from "vitest"
import { shellChecks, type ShellCheckDeps } from "../src/main/doctor/shellChecks"
import { SHELL_DOCTOR_CODES } from "../src/shared/doctor"

/** A data folder, made up: nothing is read from it, as the stand-ins below answer for the disk. */
const HOME = "/Users/made-up/Library/Application Support/Kuroko"
const DATABASE = path.join(HOME, "db", "kuroko.db")

type Device = "microphone" | "screen"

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

/**
 * The shell's checks over stand-ins for the disk and for macOS, each answering as the test says: by default a disk with
 * room and no database on it yet, and both devices allowed. Each line logged is kept.
 */
function checksOn(changed: Partial<ShellCheckDeps> = {}) {
  const logged: unknown[][] = []
  const deps: ShellCheckDeps = {
    home: HOME,
    ...disk(120_000_000_000, 0),
    ...macOSSays({ microphone: "granted", screen: "granted" }),
    logger: { warn: (...line: unknown[]) => void logged.push(["warn", ...line]) },
    ...changed
  }
  return { logged, checks: () => shellChecks(deps) }
}

/** The check of an id among those made, which the test needs there. */
function checkOf(checks: DoctorCheck[], id: string): DoctorCheck {
  const check = checks.find((made) => made.id === id)
  if (check === undefined) throw new Error(`No check has the id ${id}`)
  return check
}

describe("the shell's checks", () => {
  it("are the disk's, the microphone's and the screen's, in that order", async () => {
    expect((await checksOn().checks()).map(({ id }) => id)).toEqual(["disk", "microphone", "screen"])
  })

  // A window shows them beside the core's, and an export writes them out: each must be a check the protocol takes.
  it("are each one the protocol takes, with a code its id lists", async () => {
    const codesOf = new Map<string, readonly string[]>(Object.entries(SHELL_DOCTOR_CODES))
    const checks = [
      ...(await checksOn().checks()),
      ...(await checksOn({ ...disk(1, 0), ...macOSSays({ microphone: "denied", screen: "weird" }) }).checks())
    ]

    for (const check of checks) {
      expect(DOCTOR_CHECK_SCHEMA.parse(check)).toEqual(check)
      expect(codesOf.get(check.id)).toContain(check.code)
    }
  })

  it("log nothing while every reading answers", async () => {
    const { logged, checks } = checksOn({ ...disk(1, 0), ...macOSSays({ microphone: "denied", screen: "not-determined" }) })

    await checks()

    expect(logged).toEqual([])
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
