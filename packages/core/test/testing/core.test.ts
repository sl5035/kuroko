import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { describe, expect, onTestFinished, test } from "vitest"
import { connectCore } from "../../src/client/index"
import { KurokoError } from "../../src/platform/errors"
import { HomeInUseError, lockHome } from "../../src/platform/homeLock"
import { homePaths } from "../../src/platform/paths"
import { memorySecrets, type Secrets } from "../../src/platform/secrets"
import { FakeClock, fakeLoopDelay, MemoryLogger, startTestCore, tempHome, type TempHome } from "../../src/testing/index"

const TEMPORARY_ROOT = fs.realpathSync(os.tmpdir())

/** A temporary home that counts how often it was asked to remove itself. */
function countedHome(): { temp: TempHome; removals(): number } {
  const temp = tempHome()
  onTestFinished(() => temp.remove())
  let removals = 0
  const remove = (): void => {
    removals += 1
    temp.remove()
  }
  return { temp: { ...temp, remove }, removals: () => removals }
}

/** Secrets that cannot be listed, which a core finds out as the last step of starting: after its socket is listening. */
function unlistableSecrets(): Secrets {
  const names = (): never => {
    throw new KurokoError("the secrets could not be listed")
  }
  return { ...memorySecrets(), names }
}

describe("startTestCore", () => {
  test("starts a core on a temporary folder of its own and hands back a client that has said hello", async () => {
    const testCore = await startTestCore()
    onTestFinished(() => testCore.stop())

    expect(path.dirname(testCore.home)).toBe(TEMPORARY_ROOT)
    expect(testCore.core.paths).toEqual(homePaths(testCore.home))
    expect(await testCore.client.call("health", {})).toMatchObject({ status: "ok", uptimeMs: 0 })
    expect(testCore.platform.logger.records.map((record) => `${record.scope}/${record.event}`)).toContain("core/ready")
  })

  test("runs the core on doubles: its own, and the ones the test brings", async () => {
    const loopDelay = fakeLoopDelay()
    const logger = new MemoryLogger()
    const testCore = await startTestCore({ loopDelay, logger })
    onTestFinished(() => testCore.stop())
    loopDelay.set({ p50: 2, p99: 31.5 })
    testCore.platform.clock.advance(1_500)

    expect(testCore.platform.clock).toBeInstanceOf(FakeClock)
    expect(testCore.platform.logger).toBe(logger)
    expect(await testCore.client.call("health", {})).toMatchObject({ uptimeMs: 1_500, eventLoopDelayMs: { p50: 2, p99: 31.5 } })
  })

  test("serves the development methods only when the test asks for them, as a core does", async () => {
    const plain = await startTestCore()
    onTestFinished(() => plain.stop())
    const forDevelopment = await startTestCore({ devMethods: true })
    onTestFinished(() => forDevelopment.stop())
    const nowhere = { path: path.join(plain.home, "no-workspace") }

    // No folder is there, which only a core that serves the method gets as far as finding out.
    await expect(plain.client.call("dev.seed", nowhere)).rejects.toMatchObject({ code: "method_not_found" })
    await expect(forDevelopment.client.call("dev.seed", nowhere)).rejects.toMatchObject({ code: "not_found" })
  })

  test("hands the seams the test brings to the platform, beside what it is told of the core itself", async () => {
    const logger = new MemoryLogger()
    const testCore = await startTestCore({ devMethods: true, logger, clock: new FakeClock(1_700_000_000_000) })
    onTestFinished(() => testCore.stop())

    expect(testCore.platform.logger).toBe(logger)
    expect(testCore.platform.clock.now()).toBe(1_700_000_000_000)
  })

  test("runs the core on the temporary folder the test brings, when it brings one", async () => {
    const { temp } = countedHome()
    fs.writeFileSync(path.join(temp.home, "left-by-the-test"), "kept")

    const testCore = await startTestCore({}, temp)
    onTestFinished(() => testCore.stop())

    expect(testCore.home).toBe(temp.home)
    expect(fs.existsSync(testCore.core.socketPath)).toBe(true)
    expect(fs.readdirSync(temp.home).sort()).toEqual(["backups", "db", "left-by-the-test", "logs", "run"])
  })

  test("stop closes the client, stops the core and removes the folder with everything in it", async () => {
    const { temp, removals } = countedHome()
    const testCore = await startTestCore({}, temp)
    const { socketPath } = testCore.core

    await testCore.stop()

    await expect(testCore.core.stopped).resolves.toBeUndefined()
    await expect(testCore.client.closed).resolves.toBeUndefined()
    await expect(testCore.client.call("health", {})).rejects.toMatchObject({ code: "unavailable" })
    await expect(connectCore({ socketPath, client: "zebra-client" })).rejects.toMatchObject({ code: "ENOENT" })
    expect(testCore.platform.logger.records.map((record) => record.event)).toContain("stopped")
    expect([fs.existsSync(temp.home), removals()]).toEqual([false, 1])
  })

  test("stop can be called again, and after the test stopped the core itself", async () => {
    const first = await startTestCore()
    const second = await startTestCore()
    await second.core.stop()

    await first.stop()
    await expect(first.stop()).resolves.toBeUndefined()
    await expect(second.stop()).resolves.toBeUndefined()

    expect([fs.existsSync(first.home), fs.existsSync(second.home)]).toEqual([false, false])
  })

  test("a start that fails removes the folder and leaves no core behind on it", async () => {
    const { temp, removals } = countedHome()
    let stops = 0
    const loopDelay = { ...fakeLoopDelay(), stop: () => void (stops += 1) }

    await expect(startTestCore({ loopDelay, secrets: unlistableSecrets() }, temp)).rejects.toThrow("the secrets could not be listed")

    // The core closed what it had opened, the last of it being the loop-delay monitor, before the folder went.
    expect([stops, removals(), fs.existsSync(temp.home)]).toEqual([1, 1, false])
  })

  test("refuses a folder outside the temporary directory, before anything in it is touched and without removing it", async () => {
    const notTemporary = path.join(path.parse(TEMPORARY_ROOT).root, "kuroko-not-a-temporary-folder", "home")
    let removals = 0
    const temp: TempHome = { home: notTemporary, paths: homePaths(notTemporary), remove: () => void (removals += 1) }

    await expect(startTestCore({}, temp)).rejects.toThrow(`${notTemporary} is not inside the temporary directory ${TEMPORARY_ROOT}`)

    expect([removals, fs.existsSync(path.dirname(notTemporary))]).toEqual([0, false])
  })

  test("refuses a folder a core is already running on, and does not remove what is that core's", async () => {
    const { temp, removals } = countedHome()
    const held = lockHome(temp.paths)
    onTestFinished(() => held.release())

    await expect(startTestCore({}, temp)).rejects.toThrow(HomeInUseError)

    expect([removals(), fs.existsSync(temp.home), fs.existsSync(temp.paths.dbFile)]).toEqual([0, true, false])
  })
})
