import { execFileSync } from "node:child_process"
import path from "node:path"
import { describe, expect, test } from "vitest"
import { KurokoError } from "../../src/platform/errors"
import { inertTimeMachine, TimeMachineError, tmutilTimeMachine } from "../../src/platform/timeMachine"
import { ownTempHome } from "./support"

// After it sets each folder's exclusion, tmutil waits about 10 s for Spotlight, which indexes no temporary folder.
const SLOW = { timeout: 60_000 }
const NOT_MACOS = process.platform !== "darwin"

/**
 * The exclusion as `xattr` prints it, a binary property list; throws for a folder without one. `tmutil isexcluded` cannot
 * tell, since it says that every temporary folder is excluded.
 */
function exclusionOf(folder: string): string {
  return execFileSync("/usr/bin/xattr", ["-p", "com.apple.metadata:com_apple_backup_excludeItem", folder], { encoding: "latin1" })
}

/** What a call rejects with, or undefined when it resolves. */
function failureOf(promise: Promise<unknown>): Promise<unknown> {
  return promise.then(
    () => undefined,
    (err: unknown) => err
  )
}

describe("tmutilTimeMachine", () => {
  test.skipIf(NOT_MACOS)("sets the exclusion that stays with each folder", SLOW, async () => {
    const { paths } = ownTempHome()
    const folders = [paths.dbDir, paths.backupsDir]

    await tmutilTimeMachine().exclude(folders)

    for (const folder of folders) expect(exclusionOf(folder), folder).toContain("com.apple.backupd")
  })

  test.skipIf(NOT_MACOS)("resolves when asked again for a folder that has it", SLOW, async () => {
    const folder = ownTempHome().paths.dbDir
    const timeMachine = tmutilTimeMachine()
    await timeMachine.exclude([folder])

    await expect(timeMachine.exclude([folder])).resolves.toBeUndefined()
    expect(exclusionOf(folder)).toContain("com.apple.backupd")
  })

  test.skipIf(NOT_MACOS)("rejects for a folder that is not there with code 22, and names no folder", async () => {
    const missing = path.join(ownTempHome().home, "missing")

    const failure = await failureOf(tmutilTimeMachine().exclude([missing]))

    expect(failure).toBeInstanceOf(TimeMachineError)
    expect(failure).toBeInstanceOf(KurokoError)
    expect(failure).toMatchObject({ message: "tmutil addexclusion exited with 22" })
    expect(failure).not.toHaveProperty("cause")
  })

  test("runs nothing for no folder", async () => {
    // tmutil asked for no folder exits 64, and where there is none it cannot start: either would reject.
    await expect(tmutilTimeMachine().exclude([])).resolves.toBeUndefined()
  })
})

describe("inertTimeMachine", () => {
  test("resolves for any folder, one that is not there too, which tmutil would refuse", async () => {
    const missing = path.join(ownTempHome().home, "missing")

    await expect(inertTimeMachine().exclude([missing])).resolves.toBeUndefined()
  })
})
