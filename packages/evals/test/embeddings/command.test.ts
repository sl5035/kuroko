import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import {
  createTestPlatform,
  FakeClock,
  ProviderError,
  ScriptedLlm,
  startTestCore,
  type TestCore,
  type TestPlatform
} from "@kuroko/core/testing"
import { describe, expect, onTestFinished, test, vi } from "vitest"
import { type EvalHost, run, type RunSeams, SMALL_WORKSPACE_DIR } from "../../src/cli"
import {
  COLD_GAP_MS,
  DEFAULT_COLD_CALLS,
  DEFAULT_WARM_CALLS,
  ownTimingCore,
  parseEmbeddingTimesArgs,
  QUESTIONS,
  runEmbeddingTimes,
  TIME_EMBEDDINGS,
  type TimingCore
} from "../../src/embeddings/command"
import { fakeHost, ownTempFolder } from "../support"

const MODEL = "text-embedding-3-small"
const KEY = "made-up-openai-key"
const NO_KEY = "set OPENAI_API_KEY to the key to time the model on\n"
const RATE_LIMITED = "the call failed: rate_limited: openai call failed: rate_limited (HTTP 429)\n"
const TEMPORARY_ROOT = fs.realpathSync(os.tmpdir())

/** Has what a test starts stopped when the test finishes, also when it is still starting then. */
function stoppedAfterTest<Started extends { stop(): Promise<void> }>(starting: Promise<Started>): Promise<Started> {
  onTestFinished(() =>
    starting.then(
      (started) => started.stop(),
      // A start that failed left nothing to stop, and whoever awaits it hears of the failure.
      () => {}
    )
  )
  return starting
}

/** A whole test core that serves the development methods, as the command's own does, stopped when the test finishes. */
function ownTestCore(): Promise<TestCore> {
  return stoppedAfterTest(startTestCore({ devMethods: true }))
}

/** A host whose environment holds a key, and that keeps what the command writes. */
function keyedHost(key = KEY) {
  const fake = fakeHost()
  return { ...fake, host: { ...fake.host, env: { OPENAI_API_KEY: key } } }
}

/** The test's core, lent to the command as its own: the command's starts and stops are counted, and the test stops the core. */
function lentCore(testCore: TestCore): { seams: RunSeams; counted: { starts: number; stops: number } } {
  const counted = { starts: 0, stops: 0 }
  const lent: TimingCore = {
    client: testCore.client,
    stop() {
      counted.stops += 1
      return Promise.resolve()
    }
  }
  const timingCore = (): Promise<TimingCore> => {
    counted.starts += 1
    return Promise.resolve(lent)
  }
  return { seams: { clock: testCore.platform.clock, timingCore }, counted }
}

/** Seams on which the command is to start no core: a start is counted, and fails. */
function noCore(): { seams: RunSeams; starts(): number } {
  let starts = 0
  const timingCore = (): Promise<TimingCore> => {
    starts += 1
    return Promise.reject(new Error("the command started a core it was to start none of"))
  }
  return { seams: { clock: new FakeClock(), timingCore }, starts: () => starts }
}

/** Runs `pnpm eval time-embeddings` with the arguments, on the seams the test hands it, which never reach a provider. */
function timeEmbeddings(args: string[], host: EvalHost, seams: RunSeams): Promise<number> {
  return run([TIME_EMBEDDINGS, ...args], host, SMALL_WORKSPACE_DIR, seams)
}

/** Gives the command and the core their turns with no time passing: each turn ends with an answer of the core. */
async function settled({ client, platform }: TestCore, turns = 4): Promise<void> {
  for (let turn = 0; turn < turns; turn++) {
    platform.clock.advance(0)
    await client.call("health", {})
  }
}

/** Gives them their turns until `done` says so: a wait that never ends fails the test in words. */
async function until(testCore: TestCore, done: () => boolean | Promise<boolean>): Promise<void> {
  for (let turns = 0; turns < 500; turns++) {
    if (await done()) return
    await settled(testCore, 1)
  }
  throw new Error("what the test waits for did not come about")
}

/** Waits, with no time passing, until the command has handed its core the key and the model and waits to make its first call. */
async function setUp(testCore: TestCore): Promise<void> {
  await until(testCore, async () => (await testCore.client.call("settings.get", {})).settings["models.embedding"] !== null)
  await settled(testCore)
}

describe("pnpm eval time-embeddings", () => {
  test("prints the model the core answered with, and of each phase the median, the 95th percentile and the slowest time", async () => {
    const testCore = await ownTestCore()
    const { clock } = testCore.platform
    const { openai } = testCore.providers
    // Two cold calls, the opening call that neither phase counts, and three warm calls.
    for (const pauseMs of [600, 900, 50, 100, 200, 300]) openai.embedReply([{ pauseMs }])
    const { host, stdout, stderr } = keyedHost()
    const { seams, counted } = lentCore(testCore)

    const exit = timeEmbeddings([MODEL, "--cold", "2", "--warm", "3"], host, seams)
    await setUp(testCore)
    for (const [call, pauseMs] of [600, 900].entries()) {
      await settled(testCore)
      clock.advance(COLD_GAP_MS)
      await until(testCore, () => openai.embedRequests.length === call + 1)
      clock.advance(pauseMs)
    }
    for (const [call, pauseMs] of [50, 100, 200, 300].entries()) {
      await until(testCore, () => openai.embedRequests.length === call + 3)
      clock.advance(pauseMs)
    }

    expect(await exit).toBe(0)
    expect({ stdout: stdout(), stderr: stderr() }).toEqual({
      stdout: [
        "text-embedding-3-small at 512 dimensions, 10 made-up questions; no reply is kept",
        "  cold, 25 s apart       2 calls   median 600.00 ms   95th percentile 900.00 ms   slowest 900.00 ms",
        "  warm, back to back     3 calls   median 200.00 ms   95th percentile 300.00 ms   slowest 300.00 ms",
        ""
      ].join("\n"),
      stderr: ""
    })
    expect(openai.embedRequests).toHaveLength(6)
    expect(counted).toEqual({ starts: 1, stops: 1 })
  })

  test("tells the 95th percentile from the slowest in a phase of twenty calls: of 20 down to 1 ms, 19 ms and 20 ms", async () => {
    const testCore = await ownTestCore()
    const { clock } = testCore.platform
    const { openai } = testCore.providers
    // By nearest rank, the 95th percentile of fewer than twenty times is the slowest. The opening call is answered at once.
    const pauses = Array.from({ length: 20 }, (_, call) => 20 - call)
    openai.embedReply([])
    for (const pauseMs of pauses) openai.embedReply([{ pauseMs }])
    const { host, stdout } = keyedHost()

    const exit = timeEmbeddings([MODEL, "--cold", "0", "--warm", "20"], host, lentCore(testCore).seams)
    for (const [call, pauseMs] of pauses.entries()) {
      await until(testCore, () => openai.embedRequests.length === call + 2)
      clock.advance(pauseMs)
    }

    expect(await exit).toBe(0)
    expect(stdout().split("\n")[2]).toBe("  warm, back to back    20 calls   median 10.00 ms   95th percentile 19.00 ms   slowest 20.00 ms")
  })

  test("makes each cold call, asking the questions in turn, once 25,000 ms have passed with no request: from the setting up, and from the last call's answer", async () => {
    const testCore = await ownTestCore()
    const { clock } = testCore.platform
    const { openai } = testCore.providers
    openai.embedReply([{ pauseMs: 600 }])

    const exit = timeEmbeddings([MODEL, "--cold", "2", "--warm", "1"], keyedHost().host, lentCore(testCore).seams)
    await setUp(testCore)
    clock.advance(24_999)
    await settled(testCore)
    const beforeTheFirst = openai.embedRequests.length
    clock.advance(1)
    await until(testCore, () => openai.embedRequests.length === 1)
    // The first call takes 600 ms, and the wait for the second runs from its answer.
    clock.advance(600)
    await settled(testCore)
    clock.advance(24_999)
    await settled(testCore)
    const beforeTheSecond = openai.embedRequests.length
    clock.advance(1)

    // The second cold call, then the opening call and the warm one, back to back.
    expect(await exit).toBe(0)
    expect([beforeTheFirst, beforeTheSecond, openai.embedRequests.length]).toEqual([0, 1, 4])
    // Each phase asks from the first question on: the cold calls the first two, the opening call and the warm one the first.
    expect(openai.embedRequests.map(({ texts }) => texts)).toEqual([[QUESTIONS[0]], [QUESTIONS[1]], [QUESTIONS[0]], [QUESTIONS[0]]])
  })

  test("asks the ten made-up questions in turn, as questions, from the first again after the tenth, and prints none of them", async () => {
    const testCore = await ownTestCore()
    const { host, stdout, stderr } = keyedHost()

    expect(await timeEmbeddings([MODEL, "--cold", "0", "--warm", "12"], host, lentCore(testCore).seams)).toBe(0)

    const asked = testCore.providers.openai.embedRequests.map(({ texts, purpose }) => ({ texts, purpose }))
    const [opening, ...warm] = asked
    expect(opening).toEqual({ texts: [QUESTIONS[0]], purpose: "query" })
    expect(warm).toEqual([...QUESTIONS, ...QUESTIONS.slice(0, 2)].map((question) => ({ texts: [question], purpose: "query" })))
    expect(warm[10]).toEqual(warm[0])
    expect(new Set(QUESTIONS).size).toBe(10)
    expect(stdout().split("\n").slice(1)).toEqual([
      "  cold, 25 s apart       0 calls",
      "  warm, back to back    12 calls   median 0.00 ms   95th percentile 0.00 ms   slowest 0.00 ms",
      ""
    ])
    for (const said of [...QUESTIONS, KEY]) expect(`${stdout()}${stderr()}`).not.toContain(said)
  })

  test("hands its core the key without the white space around it, and the model it names at 512 dimensions", async () => {
    const testCore = await ownTestCore()
    const { host, stdout } = keyedHost(`  ${KEY}\r\n`)

    expect(await timeEmbeddings(["text-embedding-3-large", "--cold", "0", "--warm", "1"], host, lentCore(testCore).seams)).toBe(0)

    const { settings } = await testCore.client.call("settings.get", {})
    expect(settings["models.embedding"]).toEqual({ provider: "openai", model: "text-embedding-3-large", dimensions: 512 })
    expect(testCore.platform.secrets.get("openai.apiKey")).toBe(KEY)
    expect(testCore.providers.openai.embedRequests.map(({ model, dimensions }) => `${model} at ${dimensions}`)).toEqual([
      "text-embedding-3-large at 512",
      "text-embedding-3-large at 512"
    ])
    expect(stdout().split("\n")[0]).toBe("text-embedding-3-large at 512 dimensions, 10 made-up questions; no reply is kept")
  })

  test("names the length of the vectors the core answered with, and not the 512 it asked for", async () => {
    const testCore = await ownTestCore()
    const { openai } = testCore.providers
    // The opening call, then the one warm call.
    openai.embedReply([{ dimensions: 256 }]).embedReply([{ dimensions: 256 }])
    const { host, stdout } = keyedHost()

    expect(await timeEmbeddings([MODEL, "--cold", "0", "--warm", "1"], host, lentCore(testCore).seams)).toBe(0)

    expect(openai.embedRequests.map(({ dimensions }) => dimensions)).toEqual([512, 512])
    expect(stdout().split("\n")[0]).toBe("text-embedding-3-small at 256 dimensions, 10 made-up questions; no reply is kept")
  })

  test("ends at once when its core refuses a call, in the core's code and words, and stops the core", async () => {
    const testCore = await ownTestCore()
    const { clock } = testCore.platform
    const { openai } = testCore.providers
    openai.embedReply([{ fail: new ProviderError("openai", "rate_limited", 429) }])
    const { host, stdout, stderr } = keyedHost()
    const { seams, counted } = lentCore(testCore)

    const exit = timeEmbeddings([MODEL, "--cold", "2", "--warm", "3"], host, seams)
    await setUp(testCore)
    clock.advance(COLD_GAP_MS)

    expect(await exit).toBe(1)
    // Past the second cold call's wait: a run that went on would have made that call by now.
    clock.advance(COLD_GAP_MS)
    await settled(testCore)
    expect(openai.embedRequests).toHaveLength(1)
    expect({ stdout: stdout(), stderr: stderr() }).toEqual({ stdout: "", stderr: RATE_LIMITED })
    expect(counted).toEqual({ starts: 1, stops: 1 })
  })

  test("ends when its core refuses the key, in words that hold none of it, and stops the core", async () => {
    const testCore = await ownTestCore()
    const { host, stdout, stderr } = keyedHost(`${KEY}\nanother-line`)
    const { seams, counted } = lentCore(testCore)

    expect(await timeEmbeddings([MODEL], host, seams)).toBe(1)

    expect({ stdout: stdout(), stderr: stderr() }).toEqual({
      stdout: "",
      stderr: "the core refused the setting: secrets.set params are invalid: value: invalid_format\n"
    })
    expect(counted).toEqual({ starts: 1, stops: 1 })
    expect(testCore.providers.openai.embedRequests).toEqual([])
  })

  test.each<[string, EvalHost["env"]]>([
    ["no environment", undefined],
    ["no such variable", {}],
    ["an empty variable", { OPENAI_API_KEY: "" }],
    ["white space alone", { OPENAI_API_KEY: " \t\r\n" }]
  ])("with %s for the key, says to set OPENAI_API_KEY, exits with 2 and starts no core", async (_, env) => {
    const { host, stdout, stderr } = fakeHost()
    const { seams, starts } = noCore()

    expect(await timeEmbeddings([MODEL], { ...host, env }, seams)).toBe(2)

    expect({ stdout: stdout(), stderr: stderr(), starts: starts() }).toEqual({ stdout: "", stderr: NO_KEY, starts: 0 })
  })

  test.each([[[]], [["--cold", "2"]], [[MODEL, MODEL]], [[MODEL, "--hot", "1"]], [[MODEL, "--warm", "501"]]])(
    "does not understand %j: prints the usage, exits with 2 and starts no core, though a key is set",
    async (args) => {
      const { host, stdout, stderr } = keyedHost()
      const { seams, starts } = noCore()

      expect(await timeEmbeddings(args, host, seams)).toBe(2)

      expect(stderr()).toMatch(/^usage: pnpm eval <command>\n/)
      expect(stderr()).toContain("\n  time-embeddings <model> [--cold <n>] [--warm <n>]\n")
      expect({ stdout: stdout(), starts: starts() }).toEqual({ stdout: "", starts: 0 })
    }
  )
})

describe("parseEmbeddingTimesArgs", () => {
  test("takes the model alone, with 20 cold calls and 50 warm ones", () => {
    expect([DEFAULT_COLD_CALLS, DEFAULT_WARM_CALLS]).toEqual([20, 50])
    expect(parseEmbeddingTimesArgs([MODEL])).toEqual({ model: MODEL, cold: 20, warm: 50 })
  })

  test.each<[string[], { model: string; cold: number; warm: number }]>([
    [[MODEL, "--cold", "0"], { model: MODEL, cold: 0, warm: 50 }],
    [[MODEL, "--cold", "100"], { model: MODEL, cold: 100, warm: 50 }],
    [[MODEL, "--warm", "1"], { model: MODEL, cold: 20, warm: 1 }],
    [[MODEL, "--warm", "500"], { model: MODEL, cold: 20, warm: 500 }],
    [["--warm=3", MODEL, "--cold", "2"], { model: MODEL, cold: 2, warm: 3 }],
    [["m".repeat(100)], { model: "m".repeat(100), cold: 20, warm: 50 }],
    [["org/model:v1"], { model: "org/model:v1", cold: 20, warm: 50 }]
  ])("takes %j", (args, options) => {
    expect(parseEmbeddingTimesArgs(args)).toEqual(options)
  })

  test.each([
    [[]],
    [[MODEL, MODEL]],
    [[MODEL, "--hot", "1"]],
    [[MODEL, "--cold"]],
    [[MODEL, "--cold", "101"]],
    [[MODEL, "--cold", "-1"]],
    [[MODEL, "--cold=-1"]],
    [[MODEL, "--warm", "0"]],
    [[MODEL, "--warm", "501"]],
    [[MODEL, "--warm", "05"]],
    [[MODEL, "--warm", "2.5"]],
    [[MODEL, "--warm", "many"]],
    [["m".repeat(101)]],
    // A model's name begins with a letter or a digit and holds no white space, by the setting's own rule.
    [["--", "-x"]],
    [["text embedding"]]
  ])("does not understand %j", (args) => {
    expect(parseEmbeddingTimesArgs(args)).toBeUndefined()
  })
})

describe("ownTimingCore", () => {
  /** The doubles a test hands the command's own core: the test platform, and a scripted stand-in for each model provider. */
  function doubles() {
    const platform = createTestPlatform()
    const providers = {
      openai: new ScriptedLlm({ clock: platform.clock, name: "openai" }),
      anthropic: new ScriptedLlm({ clock: platform.clock, name: "anthropic" })
    }
    return { platform, providers, adapters: { openai: () => providers.openai, anthropic: () => providers.anthropic } }
  }

  /** How often the core on that platform logged its stop: one that is only let go of keeps its socket serving, and logs none. */
  function stopsLogged(platform: TestPlatform): number {
    return platform.logger.records.filter(({ scope, event }) => scope === "core" && event === "stopped").length
  }

  test("starts a core that serves the development methods on a new folder in the temporary one, and at its stop stops the core and removes the folder", async () => {
    const { platform, adapters } = doubles()
    const timing = await stoppedAfterTest(ownTimingCore({ platform, adapters }))

    expect([path.dirname(timing.home), path.basename(timing.home)]).toEqual([TEMPORARY_ROOT, expect.stringMatching(/^kk-time-/)])
    await timing.client.call("secrets.set", { name: "openai.apiKey", value: KEY })
    expect(await timing.client.call("dev.embedQuestion", { text: "How many quolls were counted?" })).toEqual({
      model: MODEL,
      dimensions: 512,
      ms: 0
    })
    const stopsBefore = stopsLogged(platform)

    await timing.stop()

    expect([stopsBefore, stopsLogged(platform), fs.existsSync(timing.home)]).toEqual([0, 1, false])
  })

  test("is stopped, and its folder removed, by a run that a refused call ends", async () => {
    const { platform, providers, adapters } = doubles()
    providers.openai.embedReply([{ fail: new ProviderError("openai", "rate_limited", 429) }])
    const timing = await stoppedAfterTest(ownTimingCore({ platform, adapters }))
    const { host, stderr } = keyedHost()

    const status = await runEmbeddingTimes({ model: MODEL, cold: 0, warm: 1 }, host, {
      clock: platform.clock,
      startCore: () => Promise.resolve(timing)
    })

    expect([status, stderr(), stopsLogged(platform), fs.existsSync(timing.home)]).toEqual([1, RATE_LIMITED, 1, false])
    await expect(timing.client.call("health", {})).rejects.toMatchObject({ code: "unavailable" })
  })

  test("removes its folder, and rethrows, when its core fails to start", async () => {
    const { platform, adapters } = doubles()
    // A temporary folder of the test's own, so long that the socket's path under it is past the 103 bytes a socket's may have.
    const temporary = path.join(ownTempFolder(), "a-folder-of-this-test-s-own-whose-name-is-too-long-for-a-socket-under-it")
    fs.mkdirSync(temporary)
    onTestFinished(() => {
      vi.unstubAllEnvs()
    })
    vi.stubEnv("TMPDIR", temporary)

    await expect(ownTimingCore({ platform, adapters })).rejects.toMatchObject({ name: "SocketPathTooLongError" })

    expect(fs.readdirSync(temporary)).toEqual([])
  })
})
