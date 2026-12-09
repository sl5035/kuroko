import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { describe, expect, expectTypeOf, onTestFinished, test } from "vitest"
import { connectCore } from "../../src/client/index"
import { CONNECTORS, type ConnectorRegistry } from "../../src/connectors/registry"
import type { StartCoreOptions } from "../../src/main"
import { KurokoError } from "../../src/platform/errors"
import { HomeInUseError, lockHome } from "../../src/platform/homeLock"
import { homePaths } from "../../src/platform/paths"
import { memorySecrets, type Secrets } from "../../src/platform/secrets"
import {
  FakeClock,
  fakeLoopDelay,
  MemoryLogger,
  ScriptedLlm,
  ScriptedSource,
  ScriptedStt,
  startTestCore,
  tempHome,
  type TempHome,
  type TestCoreOptions
} from "../../src/testing/index"
import { stoppedAfterTest } from "../platform/support"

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
    const testCore = await stoppedAfterTest(startTestCore())

    expect(path.dirname(testCore.home)).toBe(TEMPORARY_ROOT)
    expect(testCore.core.paths).toEqual(homePaths(testCore.home))
    expect(await testCore.client.call("health", {})).toMatchObject({ status: "ok", uptimeMs: 0 })
    expect(testCore.platform.logger.records.map((record) => `${record.scope}/${record.event}`)).toContain("core/ready")
  })

  test("runs the core on doubles: its own, and the ones the test brings", async () => {
    const loopDelay = fakeLoopDelay()
    const logger = new MemoryLogger()
    const testCore = await stoppedAfterTest(startTestCore({ loopDelay, logger }))
    loopDelay.set({ p50: 2, p99: 31.5 })
    testCore.platform.clock.advance(1_500)

    expect(testCore.platform.clock).toBeInstanceOf(FakeClock)
    expect(testCore.platform.logger).toBe(logger)
    expect(await testCore.client.call("health", {})).toMatchObject({ uptimeMs: 1_500, eventLoopDelayMs: { p50: 2, p99: 31.5 } })
  })

  test("gives the core a scripted stand-in for each model provider, which the core takes for the provider once it holds its key", async () => {
    const testCore = await startTestCore({ secrets: memorySecrets({ "anthropic.apiKey": "made-up-anthropic-key" }) })
    onTestFinished(() => testCore.stop())
    const { openai, anthropic } = testCore.providers

    expect([openai, anthropic].map((provider) => [provider instanceof ScriptedLlm, provider.name])).toEqual([
      [true, "openai"],
      [true, "anthropic"]
    ])
    expect(await testCore.client.call("health", {})).toMatchObject({ models: { answer: true, embedding: false } })
    await testCore.client.call("secrets.set", { name: "openai.apiKey", value: "made-up-openai-key" })
    expect(await testCore.client.call("health", {})).toMatchObject({ models: { answer: true, embedding: true } })
    // Whatever key the core holds, nothing of a test core reaches a provider: no request was recorded for it to play back.
    expect(testCore.platform.http.requests).toEqual([])
  })

  test("starts the core without the vector extension when the test asks for that", async () => {
    const plain = await startTestCore()
    onTestFinished(() => plain.stop())
    const without = await startTestCore({ vecExtensionPath: null })
    onTestFinished(() => without.stop())

    expect(await plain.client.call("health", {})).toMatchObject({ status: "ok", vectorSearch: true })
    expect(await without.client.call("health", {})).toMatchObject({ status: "degraded", vectorSearch: false })
  })

  test("serves the development methods only when the test asks for them, as a core does", async () => {
    const plain = await stoppedAfterTest(startTestCore())
    const forDevelopment = await stoppedAfterTest(startTestCore({ devMethods: true }))
    const nowhere = { path: path.join(plain.home, "no-workspace") }

    // No folder is there, which only a core that serves the method gets as far as finding out.
    await expect(plain.client.call("dev.seed", nowhere)).rejects.toMatchObject({ code: "method_not_found" })
    await expect(forDevelopment.client.call("dev.seed", nowhere)).rejects.toMatchObject({ code: "not_found" })
  })

  test("hands the seams the test brings to the platform, beside what it is told of the core itself", async () => {
    const logger = new MemoryLogger()
    const testCore = await stoppedAfterTest(startTestCore({ devMethods: true, logger, clock: new FakeClock(1_700_000_000_000) }))

    expect(testCore.platform.logger).toBe(logger)
    expect(testCore.platform.clock.now()).toBe(1_700_000_000_000)
  })

  test("hands a session the speech-to-text provider the test brings, whichever provider the core's keys come to, and reaches no host", async () => {
    const stt = new ScriptedStt()
    const testCore = await stoppedAfterTest(startTestCore({ stt, secrets: memorySecrets({ "deepgram.apiKey": "made-up-quoll-key" }) }))

    await testCore.client.call("session.start", { source: "audio" })
    testCore.client.sendAudio({ channel: 0, firstSample: 0, samples: new Int16Array(320).fill(7) })
    // The core serves a connection in order, so by this answer it has taken the frame.
    await testCore.client.call("session.get", {})

    expect(stt.streams.map((stream) => [...new Set(stream.samples)])).toEqual([[7]])
    expect(stt.streams.map((stream) => stream.samples.length)).toEqual([320])
    expect(testCore.platform.allowList.hosts()).toEqual([])
    expect(testCore.platform.sockets.sockets).toEqual([])
  })

  test("gives the core no provider with the one the test brings: without a key a session that takes audio is refused, as outside a test", async () => {
    const stt = new ScriptedStt()
    const testCore = await stoppedAfterTest(startTestCore({ stt }))

    await expect(testCore.client.call("session.start", { source: "audio" })).rejects.toMatchObject({ code: "not_configured" })

    expect(stt.streams).toEqual([])
  })

  test("leaves the real providers in place when the test brings none: a session then opens its stream on the scripted sockets", async () => {
    const testCore = await stoppedAfterTest(startTestCore({ secrets: memorySecrets({ "assemblyai.apiKey": "made-up-quoll-key" }) }))

    await testCore.client.call("session.start", { source: "audio" })
    testCore.client.sendAudio({ channel: 1, firstSample: 0, samples: new Int16Array(320) })
    await testCore.client.call("session.get", {})

    expect(testCore.platform.allowList.hosts()).toEqual(["streaming.assemblyai.com"])
    expect(testCore.platform.sockets.sockets.map((socket) => new URL(socket.url).host)).toEqual(["streaming.assemblyai.com"])
    testCore.platform.logger.assertNoContent(["quoll"])
  })

  test("takes a registry of connectors, as startCore does", () => {
    expectTypeOf<TestCoreOptions["connectors"]>().toEqualTypeOf<ConnectorRegistry | undefined>()
    expectTypeOf<StartCoreOptions["connectors"]>().toEqualTypeOf<ConnectorRegistry | undefined>()
  })

  test("starts and serves a core that was handed a scripted source in the fixture's place, and builds no connector to start", async () => {
    const source = new ScriptedSource()
    const connectors = { ...CONNECTORS, fixture: source.entry }

    const testCore = await stoppedAfterTest(startTestCore({ devMethods: true, connectors }))

    expect(await testCore.client.call("sources.list", {})).toEqual({ accounts: [] })
    expect([source.calls, source.builds]).toEqual([[], []])
  })

  test("runs the core on the temporary folder the test brings, when it brings one", async () => {
    const { temp } = countedHome()
    fs.writeFileSync(path.join(temp.home, "left-by-the-test"), "kept")

    const testCore = await stoppedAfterTest(startTestCore({}, temp))

    expect(testCore.home).toBe(temp.home)
    expect(fs.existsSync(testCore.core.socketPath)).toBe(true)
    expect(fs.readdirSync(temp.home).sort()).toEqual(["backups", "db", "left-by-the-test", "logs", "run"])
  })

  test("stop closes the client, stops the core and removes the folder with everything in it", async () => {
    const { temp, removals } = countedHome()
    const testCore = await stoppedAfterTest(startTestCore({}, temp))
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
    const first = await stoppedAfterTest(startTestCore())
    const second = await stoppedAfterTest(startTestCore())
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
