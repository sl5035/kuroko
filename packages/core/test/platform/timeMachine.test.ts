import { execFile, execFileSync } from "node:child_process"
import path from "node:path"
import { describe, expect, test } from "vitest"
import { KurokoError } from "../../src/platform/errors"
import { inertTimeMachine, TimeMachineError, tmutilTimeMachine } from "../../src/platform/timeMachine"
import { FakeClock } from "../../src/testing/index"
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

/** Whether a process runs whose arguments hold `folder`, as `pgrep` finds it: tmutil, while it is at work on that folder. */
function running(folder: string): Promise<boolean> {
  return new Promise((resolve) => {
    execFile("/usr/bin/pgrep", ["-f", folder], (err) => resolve(err === null))
  })
}

/** A call's outcome as `failureOf` gives it, and whether it has settled yet. */
function watched(promise: Promise<unknown>): { outcome: Promise<unknown>; settled(): boolean } {
  let settled = false
  const outcome = failureOf(promise).finally(() => {
    settled = true
  })
  return { outcome, settled: () => settled }
}

describe("tmutilTimeMachine", () => {
  test.skipIf(NOT_MACOS)("sets the exclusion that stays with each folder", SLOW, async () => {
    const { paths } = ownTempHome()
    const folders = [paths.dbDir, paths.backupsDir]

    await tmutilTimeMachine(new FakeClock()).exclude(folders)

    for (const folder of folders) expect(exclusionOf(folder), folder).toContain("com.apple.backupd")
  })

  test.skipIf(NOT_MACOS)("resolves when asked again for a folder that has it", SLOW, async () => {
    const folder = ownTempHome().paths.dbDir
    const timeMachine = tmutilTimeMachine(new FakeClock())
    await timeMachine.exclude([folder])

    await expect(timeMachine.exclude([folder])).resolves.toBeUndefined()
    expect(exclusionOf(folder)).toContain("com.apple.backupd")
  })

  test.skipIf(NOT_MACOS)("rejects for a folder that is not there with code 22, and names no folder", async () => {
    const missing = path.join(ownTempHome().home, "missing")

    const failure = await failureOf(tmutilTimeMachine(new FakeClock()).exclude([missing]))

    expect(failure).toBeInstanceOf(TimeMachineError)
    expect(failure).toBeInstanceOf(KurokoError)
    expect(failure).toMatchObject({ message: "tmutil addexclusion exited with 22" })
    expect(failure).not.toHaveProperty("cause")
  })

  // Each ends tmutil within a moment of its start, long before its wait for Spotlight would have ended.
  test.skipIf(NOT_MACOS).each([1, 2])(
    "ends tmutil once it has run 20,000 ms on the clock for each of %i folders, and not a millisecond sooner",
    SLOW,
    async (count) => {
      const clock = new FakeClock()
      const { paths } = ownTempHome()
      const folders = [paths.dbDir, paths.backupsDir].slice(0, count)
      const excluding = watched(tmutilTimeMachine(clock).exclude(folders))

      clock.advance(20_000 * count - 1)
      expect(await running(paths.dbDir)).toBe(true)
      expect(excluding.settled()).toBe(false)
      clock.advance(1)

      expect(await excluding.outcome).toMatchObject({ name: "TimeMachineError", message: "tmutil addexclusion was ended by SIGTERM" })
      expect(await running(paths.dbDir)).toBe(false)
    }
  )

  test.skipIf(NOT_MACOS)("ends tmutil once the caller's signal aborts, and rejects with the signal's reason", SLOW, async () => {
    const folder = ownTempHome().paths.dbDir
    const stop = new AbortController()
    const excluding = watched(tmutilTimeMachine(new FakeClock()).exclude([folder], stop.signal))
    expect(await running(folder)).toBe(true)
    const reason = new Error("made-up stop")

    stop.abort(reason)

    expect(await excluding.outcome).toBe(reason)
    expect(await running(folder)).toBe(false)
  })

  test("rejects with the reason of a signal that aborted before it was asked", async () => {
    const stop = new AbortController()
    const reason = new Error("made-up stop")
    stop.abort(reason)

    await expect(tmutilTimeMachine(new FakeClock()).exclude([ownTempHome().paths.dbDir], stop.signal)).rejects.toBe(reason)
  })

  test("runs nothing for no folder", async () => {
    // tmutil asked for no folder exits 64, and where there is none it cannot start: either would reject.
    await expect(tmutilTimeMachine(new FakeClock()).exclude([])).resolves.toBeUndefined()
  })
})

describe("inertTimeMachine", () => {
  test("resolves for any folder, one that is not there too, which tmutil would refuse", async () => {
    const missing = path.join(ownTempHome().home, "missing")

    await expect(inertTimeMachine().exclude([missing])).resolves.toBeUndefined()
  })
})
