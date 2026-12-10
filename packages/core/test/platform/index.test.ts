import fs from "node:fs"
import path from "node:path"
import { describe, expect, onTestFinished, test } from "vitest"
import { createAllowList, HostNotAllowedError } from "../../src/platform/http"
import { createPlatform } from "../../src/platform/index"
import type { LogLevel } from "../../src/platform/logger"
import type { LoopDelay } from "../../src/platform/loopDelay"
import { seededRandom } from "../../src/platform/random"
import { WORKER_DATA, type WorkerLimits, type WorkerOutcome } from "../../src/platform/workers"
import { createTestPlatform, FakeClock, MemoryLogger } from "../../src/testing/index"
import { logRecords, ownTempHome, unusedLoopbackHost } from "./support"

const ISO_TIME = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/
const WORKER_LIMITS: WorkerLimits = { timeMs: 30_000, heapMb: 32, memoryBytes: 1_073_741_824 }

// These tests drive the real network seams, so an address either ends in .invalid, a name that never resolves,
// or is a loopback port on which nothing listens.

/** The real platform on a data folder of the test's own; closing it twice is harmless, so the test may close it too. */
function platformOnTempHome(logLevel?: LogLevel) {
  const { paths } = ownTempHome()
  const platform = createPlatform({ paths, logLevel })
  onTestFinished(() => platform.close())
  return { paths, platform }
}

describe("createPlatform", () => {
  test("starts with no host allowed and no secret held, so nothing can be contacted", async () => {
    const { platform } = platformOnTempHome()

    expect(platform.allowList.hosts()).toEqual([])
    expect(platform.secrets.names()).toEqual([])
    await expect(platform.http.fetch("https://api.example.invalid/v1")).rejects.toThrow(HostNotAllowedError)
    expect(() => platform.sockets.connect("wss://stream.example.invalid/v1")).toThrow(HostNotAllowedError)
  })

  test("the allow-list it hands out is the one both network seams consult", async () => {
    const { platform } = platformOnTempHome()
    const host = await unusedLoopbackHost()
    platform.allowList.allow(host)

    // Nothing listens there, so each attempt fails to connect: proof that the check let it through.
    await expect(platform.http.fetch(`http://${host}/`)).rejects.toThrow("fetch failed")
    const socket = platform.sockets.connect(`ws://${host}/`)
    await expect(new Promise((resolve) => socket.onClose(resolve))).resolves.toBe(1006)
  })

  test("logs its random seed at start, and the seed repeats the sequence", async () => {
    const { paths, platform } = platformOnTempHome()
    const drawn = [platform.random.next(), platform.random.next(), platform.random.next()]
    await platform.close()

    const again = seededRandom(platform.random.seed)
    expect([again.next(), again.next(), again.next()]).toEqual(drawn)
    expect(logRecords(paths.coreLog)).toEqual([
      { t: expect.stringMatching(ISO_TIME), level: "info", scope: "platform", event: "random_seeded", seed: platform.random.seed }
    ])
  })

  test("seeds each platform afresh", () => {
    const seeds = [
      platformOnTempHome().platform.random.seed,
      platformOnTempHome().platform.random.seed,
      platformOnTempHome().platform.random.seed
    ]

    expect(new Set(seeds).size).toBeGreaterThan(1)
  })

  test("its seams log to the core log in the data folder", async () => {
    const { paths, platform } = platformOnTempHome()
    await expect(platform.http.fetch("https://api.example.invalid/v1/secret-path")).rejects.toThrow(HostNotAllowedError)
    await platform.close()

    expect(logRecords(paths.coreLog)).toEqual([
      expect.objectContaining({ event: "random_seeded" }),
      { t: expect.stringMatching(ISO_TIME), level: "warn", scope: "http", event: "refused", host: "api.example.invalid" }
    ])
  })

  test("its log leaves out the secrets it holds, also one that arrives after the log was opened", async () => {
    const { paths, platform } = platformOnTempHome()
    // Bare hexadecimal, as two providers issue it: no pattern could tell it from a hash, so only its value gives it away.
    const key = "fedcba9876543210".repeat(2) + "01234567"
    platform.secrets.set("deepgram.apiKey", key)
    platform.logger.warn("stt", "connect_failed", { url: `wss://stream.example.invalid/v1/listen?token=${key}` })
    await platform.close()

    expect(fs.readFileSync(paths.coreLog, "utf8")).not.toContain(key)
    expect(logRecords(paths.coreLog)).toContainEqual(
      expect.objectContaining({ event: "connect_failed", url: "wss://stream.example.invalid/v1/listen?token=[deepgram.apiKey]" })
    )
  })

  test("writes info and above unless given a level", async () => {
    const events = async (logLevel?: LogLevel): Promise<unknown[]> => {
      const { paths, platform } = platformOnTempHome(logLevel)
      platform.logger.debug("test", "detail")
      platform.logger.error("test", "failure")
      await platform.close()
      return logRecords(paths.coreLog).map((record) =>
        typeof record === "object" && record !== null && "event" in record ? record.event : undefined
      )
    }

    expect(await events()).toEqual(["random_seeded", "failure"])
    expect(await events("debug")).toEqual(["random_seeded", "detail", "failure"])
    expect(await events("error")).toEqual(["failure"])
  })

  test("its clock and loop-delay monitor report numbers", () => {
    const { platform } = platformOnTempHome()

    expect(platform.clock.now()).toBeGreaterThan(Date.UTC(2025, 0, 1))
    expect([platform.loopDelay.p50(), platform.loopDelay.p99()]).toEqual([0, 0])
  })

  test("close can be called twice", async () => {
    const { platform } = platformOnTempHome()

    await platform.close()
    await expect(platform.close()).resolves.toBeUndefined()
  })

  test("uses a seam it is handed, and wires the real seams it builds beside it to that one", async () => {
    const { paths } = ownTempHome()
    const logger = new MemoryLogger()
    const allowList = createAllowList()
    const platform = createPlatform({ paths, overrides: { logger, allowList } })
    onTestFinished(() => platform.close())
    const host = await unusedLoopbackHost()
    allowList.allow(host)

    // Nothing listens there, so the attempt fails to connect: proof that the real seam consulted the list it was handed.
    await expect(platform.http.fetch(`http://${host}/`)).rejects.toThrow("fetch failed")
    await expect(platform.http.fetch("https://api.example.invalid/v1")).rejects.toThrow(HostNotAllowedError)
    expect(() => platform.sockets.connect("wss://stream.example.invalid/v1")).toThrow(HostNotAllowedError)

    expect(platform.logger).toBe(logger)
    expect(platform.allowList).toBe(allowList)
    expect(logger.records).toEqual([
      { level: "info", scope: "platform", event: "random_seeded", fields: { seed: platform.random.seed } },
      { level: "warn", scope: "http", event: "refused", fields: { host: "api.example.invalid" } },
      { level: "warn", scope: "ws", event: "refused", fields: { host: "stream.example.invalid" } }
    ])
    expect(fs.existsSync(paths.coreLog)).toBe(false)
  })

  test("builds nothing of its own when every seam is handed in", () => {
    const { paths } = ownTempHome()
    const overrides = createTestPlatform()

    const platform = createPlatform({ paths, overrides })

    const seams = [
      "clock",
      "random",
      "logger",
      "allowList",
      "http",
      "sockets",
      "secrets",
      "loopDelay",
      "timeMachine",
      "folderWatch",
      "workers"
    ] as const
    for (const name of seams) {
      expect(platform[name]).toBe(overrides[name])
    }
    expect(overrides.logger.records).toEqual([{ level: "info", scope: "platform", event: "random_seeded", fields: { seed: 1 } }])
    expect(fs.existsSync(paths.coreLog)).toBe(false)
  })

  test("builds the real seam for one that is passed as undefined", async () => {
    const { paths } = ownTempHome()
    const platform = createPlatform({ paths, overrides: { logger: undefined } })
    await platform.close()

    expect(logRecords(paths.coreLog)).toEqual([expect.objectContaining({ event: "random_seeded" })])
  })

  test("close stops the loop-delay monitor it was handed", async () => {
    const { paths } = ownTempHome()
    let stops = 0
    const loopDelay: LoopDelay = { p50: () => 0, p99: () => 0, reset: () => {}, stop: () => void (stops += 1) }
    const platform = createPlatform({ paths, overrides: { loopDelay } })

    await platform.close()

    expect(stops).toBe(1)
  })

  test("runs no task in a thread when it is given no script", async () => {
    const { platform } = platformOnTempHome()

    expect(await platform.workers.run("echo", new Uint8Array([3]), WORKER_LIMITS, new AbortController().signal)).toEqual({
      ok: false,
      reason: "unavailable"
    })
  })

  test("closes the workers with the platform", async () => {
    const { home, paths } = ownTempHome()
    // JavaScript, which a thread runs as it is: it answers every task with what the seam started its thread with.
    const script = path.join(home, "answers.mjs")
    fs.writeFileSync(
      script,
      'import { parentPort, workerData } from "node:worker_threads"\nparentPort.on("message", () => parentPort.postMessage({ ok: true, value: workerData }))\n'
    )
    const platform = createPlatform({ paths, overrides: { clock: new FakeClock(), logger: new MemoryLogger() }, workerScript: script })
    onTestFinished(() => platform.close())
    const ask = (): Promise<WorkerOutcome> => platform.workers.run("echo", new Uint8Array([3]), WORKER_LIMITS, new AbortController().signal)

    expect(await ask()).toEqual({ ok: true, value: WORKER_DATA })
    await platform.close()

    expect(await ask()).toEqual({ ok: false, reason: "unavailable" })
  })
})
