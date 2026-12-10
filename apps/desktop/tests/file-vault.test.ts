import { describe, expect, it } from "vitest"
import { fileVaultNotice, fileVaultState, runProgram, type RunProgram } from "../src/main/sources/fileVault"

/** Stands in for the program a check runs: it keeps what each run was asked, and answers each with `answer`, or rejects with it. */
function scriptedRun(answer: { status: number; stdout: string } | Error) {
  const runs: Parameters<RunProgram>[] = []
  const run: RunProgram = (...asked) => {
    runs.push(asked)
    return answer instanceof Error ? Promise.reject(answer) : Promise.resolve(answer)
  }
  return { run, runs }
}

/** Node itself as the program a run starts, made to run `script`: nothing of the Mac is asked. */
function node(script: string): [string, string[]] {
  return [process.execPath, ["-e", script]]
}

describe("whether FileVault is on, as the shell asks macOS", () => {
  it("is asked of /usr/bin/fdesetup isactive, which needs no administrator, with 5,000 ms to answer", async () => {
    const { run, runs } = scriptedRun({ status: 0, stdout: "true\n" })

    await fileVaultState(run)

    expect(runs).toStrictEqual([["/usr/bin/fdesetup", ["isactive"], 5_000]])
  })

  it("is on only where fdesetup says true and exits with 0, and off only where it says false and exits with 1", async () => {
    expect(await fileVaultState(scriptedRun({ status: 0, stdout: "true\n" }).run)).toBe("on")
    expect(await fileVaultState(scriptedRun({ status: 1, stdout: "false\n" }).run)).toBe("off")
  })

  // Its manual gives the status 2 to "FileVault appears to be On but Busy": a disk being encrypted or decrypted is not known to be on.
  it.each([
    ["it is on but busy", { status: 2, stdout: "true\n" }],
    ["true with the status it gives while FileVault is off", { status: 1, stdout: "true\n" }],
    ["false with the status it gives while FileVault is on", { status: 0, stdout: "false\n" }],
    ["nothing", { status: 0, stdout: "" }],
    ["true and more", { status: 0, stdout: "true\nmade-up words of a later macOS\n" }],
    ["True", { status: 0, stdout: "True\n" }],
    ["that it could not tell who asked", { status: 11, stdout: "" }]
  ])("is not known where fdesetup says %s", async (_said, answer) => {
    expect(await fileVaultState(scriptedRun(answer).run)).toBe("unknown")
  })

  it("is not known where fdesetup could not be started, or did not answer in time", async () => {
    const missing = Object.assign(new Error("spawn /usr/bin/fdesetup ENOENT"), { code: "ENOENT" })
    const late = Object.assign(new Error("made-up words of a run stopped at its limit"), { killed: true, signal: "SIGTERM" })

    expect(await fileVaultState(scriptedRun(missing).run)).toBe("unknown")
    expect(await fileVaultState(scriptedRun(late).run)).toBe("unknown")
  })
})

describe("what the shell says of an account made while FileVault is not known to be on", () => {
  it("says that FileVault is off, or that Kuroko could not tell whether it is on, each in words of its own", () => {
    expect(fileVaultNotice("off")).toBe(
      "FileVault is off, so what Kuroko reads from this source is kept unencrypted on this Mac. Turn FileVault on in System Settings → Privacy & Security."
    )
    expect(fileVaultNotice("unknown")).toBe(
      "Kuroko could not tell whether FileVault is on, so what it reads from this source may be kept unencrypted on this Mac. FileVault is in System Settings → Privacy & Security."
    )
  })
})

// The real run, with Node standing in for fdesetup: what it does with a status other than 0 is what tells FileVault off from not known.
describe("a program the shell runs", () => {
  it("is answered with what it wrote and the status it exited with, 0 or another", async () => {
    expect(await runProgram(...node("process.stdout.write('true\\n')"), 20_000)).toStrictEqual({ status: 0, stdout: "true\n" })
    expect(await runProgram(...node("process.stdout.write('false\\n'); process.exitCode = 1"), 20_000)).toStrictEqual({
      status: 1,
      stdout: "false\n"
    })
  })

  it("rejects where it cannot be started, and where a signal ended it before it exited", async () => {
    await expect(runProgram("/made-up/folder/of/no/program", ["isactive"], 20_000)).rejects.toMatchObject({ code: "ENOENT" })
    await expect(runProgram(...node("process.kill(process.pid, 'SIGKILL')"), 20_000)).rejects.toMatchObject({ signal: "SIGKILL" })
  })
})
