import { describe, expect, test } from "vitest"
import { createAllowList, HostNotAllowedError } from "../../src/platform/http"
import { seededRandom } from "../../src/platform/random"
import { memorySecrets } from "../../src/platform/secrets"
import {
  createTestPlatform,
  FakeClock,
  fakeLoopDelay,
  InlineWorkers,
  MemoryLogger,
  MemoryTimeMachine,
  RecordedHttp,
  ScriptedFolderWatch,
  ScriptedSockets,
  UnrecordedRequestError
} from "../../src/testing/index"

describe("createTestPlatform", () => {
  test("builds a platform of doubles that touches nothing real", async () => {
    const platform = createTestPlatform()

    expect(platform.clock).toBeInstanceOf(FakeClock)
    expect(new Date(platform.clock.now()).toISOString()).toBe("2025-01-01T00:00:00.000Z")
    expect(platform.logger).toBeInstanceOf(MemoryLogger)
    expect(platform.logger.records).toEqual([])
    expect(platform.allowList.hosts()).toEqual([])
    expect(platform.http).toBeInstanceOf(RecordedHttp)
    await expect(platform.http.fetch("https://api.example.com/v1")).rejects.toThrow(HostNotAllowedError)
    expect(platform.sockets).toBeInstanceOf(ScriptedSockets)
    expect(() => platform.sockets.connect("wss://stream.example.com/v1")).toThrow(HostNotAllowedError)
    expect(platform.secrets.names()).toEqual([])
    expect([platform.loopDelay.p50(), platform.loopDelay.p99()]).toEqual([0, 0])
    expect(platform.timeMachine).toBeInstanceOf(MemoryTimeMachine)
    expect(platform.timeMachine.calls).toEqual([])
    expect(platform.folderWatch).toBeInstanceOf(ScriptedFolderWatch)
    expect(platform.folderWatch.watching()).toEqual([])
    expect(platform.workers).toBeInstanceOf(InlineWorkers)
    expect(platform.workers.runs).toEqual([])
  })

  test("its network doubles refuse what the real seams would, by the platform's own allow-list and into its own log", async () => {
    const url = "http://unlisted.example.invalid/v1/items"
    const platform = createTestPlatform({ recordings: [{ request: { method: "GET", url }, response: { status: 200, body: "recorded" } }] })

    await expect(platform.http.fetch(url)).rejects.toThrow(HostNotAllowedError)
    expect(() => platform.sockets.connect("ws://someone:hunter22@unlisted.example.invalid/stream")).toThrow(HostNotAllowedError)

    expect(platform.logger.records).toEqual([
      { level: "warn", scope: "http", event: "refused", fields: { host: "unlisted.example.invalid" } },
      { level: "warn", scope: "ws", event: "refused", fields: { host: "unlisted.example.invalid" } }
    ])
    expect(platform.http.requests).toEqual([])
    expect(platform.sockets.sockets).toEqual([])
  })

  test("its network doubles answer a host once the platform's allow-list holds it", async () => {
    const url = "https://api.example.com/v1/items"
    const platform = createTestPlatform({ recordings: [{ request: { method: "GET", url }, response: { status: 200, body: "recorded" } }] })
    platform.allowList.allow("api.example.com")
    platform.allowList.allow("stream.example.com")

    expect(await (await platform.http.fetch(url)).text()).toBe("recorded")
    expect(platform.sockets.connect("wss://stream.example.com/v1")).toBe(platform.sockets.last())
    await expect(platform.http.fetch(`${url}?page=2`)).rejects.toThrow(UnrecordedRequestError)
    platform.http.assertAllUsed()
  })

  test("its HTTP double hands the stand-in a test names what no recording answers, once the platform's allow-list holds the host", async () => {
    const url = "https://api.example.com/v1/items"
    const platform = createTestPlatform({
      recordings: [{ request: { method: "GET", url }, response: { status: 200, body: "recorded" } }],
      standIn: ({ method }) => ({ status: 200, body: `stood in for a ${method}` })
    })

    await expect(platform.http.fetch(url)).rejects.toThrow(HostNotAllowedError)
    platform.allowList.allow("api.example.com")

    expect(await (await platform.http.fetch(url)).text()).toBe("recorded")
    expect(await (await platform.http.fetch(url)).text()).toBe("stood in for a GET")
  })

  test("its random source is seeded with 1, so every run draws the same values", () => {
    const { random } = createTestPlatform()
    const expected = seededRandom(1)

    expect(random.seed).toBe(1)
    expect([random.next(), random.next()]).toEqual([expected.next(), expected.next()])
  })

  test("each platform has its own doubles", async () => {
    const first = createTestPlatform()
    const second = createTestPlatform()
    first.clock.advance(1_000)
    first.logger.info("a", "b")
    first.allowList.allow("api.example.com")
    first.secrets.set("openai.apiKey", "made-up")
    first.random.next()
    await first.timeMachine.exclude(["/made-up/db"])

    expect(second.clock.monotonic()).toBe(0)
    expect(second.logger.records).toEqual([])
    expect(second.allowList.hosts()).toEqual([])
    expect(second.secrets.names()).toEqual([])
    expect(second.random.next()).toBe(seededRandom(1).next())
    expect(second.timeMachine.calls).toEqual([])
    expect(second.folderWatch).not.toBe(first.folderWatch)
    expect(second.workers).not.toBe(first.workers)
  })

  test("uses each seam the test supplies in place of its own, and builds its network doubles on them", async () => {
    const overrides = {
      clock: new FakeClock(1_700_000_000_000),
      random: seededRandom(99),
      logger: new MemoryLogger(),
      allowList: createAllowList(["api.example.com"]),
      secrets: memorySecrets({ "openai.apiKey": "made-up" }),
      loopDelay: fakeLoopDelay(),
      timeMachine: new MemoryTimeMachine(),
      folderWatch: new ScriptedFolderWatch(),
      workers: new InlineWorkers()
    }
    const url = "https://api.example.com/v1/items"
    const recordings = [{ request: { method: "GET", url }, response: { status: 429, headers: { "retry-after": "30" } } }]

    const platform = createTestPlatform({ ...overrides, recordings })

    for (const name of [
      "clock",
      "random",
      "logger",
      "allowList",
      "secrets",
      "loopDelay",
      "timeMachine",
      "folderWatch",
      "workers"
    ] as const) {
      expect(platform[name]).toBe(overrides[name])
    }
    expect((await platform.http.fetch(url)).status).toBe(429)
    expect(platform.http.rateLimit("api.example.com").retryAt).toBe(1_700_000_030_000)
    expect(() => platform.sockets.connect("wss://unlisted.example.invalid/")).toThrow(HostNotAllowedError)
    expect(overrides.logger.records).toEqual([
      { level: "warn", scope: "ws", event: "refused", fields: { host: "unlisted.example.invalid" } }
    ])
  })

  test("keeps its own double for a seam the test leaves out or passes as undefined", () => {
    const platform = createTestPlatform({
      secrets: memorySecrets({ "slack.token": "made-up" }),
      clock: undefined,
      recordings: undefined,
      timeMachine: undefined
    })

    expect(platform.secrets.names()).toEqual(["slack.token"])
    expect(platform.clock).toBeInstanceOf(FakeClock)
    expect(platform.http).toBeInstanceOf(RecordedHttp)
    expect(platform.timeMachine).toBeInstanceOf(MemoryTimeMachine)
  })
})
