import path from "node:path"
import { afterEach, describe, expect, it, vi } from "vitest"
import { developmentSwitches, dropLibrarySettings, dropRuntimeSettings } from "../src/main/environment"
import { OwnKeyService, type SecretBox } from "../src/main/services/ownKey"
import { shellSource } from "./shellSource"

/** Everything the app itself can be told through its environment. */
const SWITCHED_ON = {
  KUROKO_HOME: "/tmp/kuroko-elsewhere",
  KUROKO_LOG_LEVEL: "debug",
  KUROKO_AUTOSTART: "listen",
  ELECTRON_RENDERER_URL: "http://localhost:5175"
}

afterEach(() => {
  vi.unstubAllEnvs()
})

describe("a run from the source tree", () => {
  it("takes its log level, whether to listen at start, and its development server from the environment", () => {
    expect(developmentSwitches(false, SWITCHED_ON)).toEqual({
      logLevel: "debug",
      listenAtStart: true,
      rendererUrl: "http://localhost:5175"
    })
  })

  it("has none of them when the environment names none", () => {
    expect(developmentSwitches(false, {})).toEqual({ logLevel: "info", listenAtStart: false, rendererUrl: null })
  })

  it("logs at info when the level named is not one the log has", () => {
    for (const level of ["", "verbose", "DEBUG", "constructor"]) {
      expect(developmentSwitches(false, { KUROKO_LOG_LEVEL: level }).logLevel).toBe("info")
    }
  })
})

// Whoever can set a variable for an installed app must not be able to make it listen, log more or show another page.
describe("an installed app", () => {
  it("takes none of them, whatever the environment says", () => {
    expect(developmentSwitches(true, SWITCHED_ON)).toEqual({ logLevel: "info", listenAtStart: false, rendererUrl: null })
  })
})

// No fuse covers these. Node reads its variables before any of the app's code runs, so removing one is not
// enough: the process that read it has to be replaced by one that never saw it.
describe("what the Node and Chromium inside Electron read for themselves", () => {
  const APP = "/Applications/Kuroko.app/Contents/MacOS/Kuroko"
  const OTHERS = { KUROKO_HOME: "/tmp/kuroko-elsewhere", HOME: "/Users/someone", PATH: "/usr/bin:/bin" }

  it.each([
    ["a folder to load compiled code from", { NODE_COMPILE_CACHE: "/tmp/planted" }],
    ["a proxy for every request", { NODE_USE_ENV_PROXY: "1", HTTPS_PROXY: "http://proxy.invalid:3128" }],
    ["more certificates to trust", { NODE_USE_SYSTEM_CA: "1" }],
    ["no certificate checks at all", { NODE_TLS_REJECT_UNAUTHORIZED: "0" }],
    ["a variable Node may read in a later version", { NODE_ADDED_LATER: "1" }]
  ])("%s is removed, and the app has to start again", (_what, planted) => {
    const env: NodeJS.ProcessEnv = { ...OTHERS, ...planted }
    expect(dropRuntimeSettings(env, [APP])).toBe(true)
    expect(Object.keys(env).filter((name) => name.startsWith("NODE_"))).toEqual([])
    expect(env).toMatchObject(OTHERS)
  })

  // Chromium takes its switches from the arguments: a port for its remote debugger, a program to start its processes with.
  it.each([
    ["--remote-debugging-port=9333"],
    ["--remote-debugging-pipe"],
    ["--gpu-launcher=/tmp/planted"],
    ["--utility-cmd-prefix=/tmp/planted"]
  ])("the argument %s means the app has to start again", (argument) => {
    expect(dropRuntimeSettings({ ...OTHERS }, [APP, argument])).toBe(true)
  })

  it("nothing of either leaves the app as it started", () => {
    const env: NodeJS.ProcessEnv = { ...OTHERS }
    expect(dropRuntimeSettings(env, [APP])).toBe(false)
    expect(env).toEqual(OTHERS)
  })

  // The app's Info.plist has macOS set it, and Node keeps its compile cache off for as long as it is there.
  it("the switch that turns Node's compile cache off stays, and is no reason to start again", () => {
    const env: NodeJS.ProcessEnv = { ...OTHERS, NODE_DISABLE_COMPILE_CACHE: "1" }
    expect(dropRuntimeSettings(env, [APP])).toBe(false)
    expect(env.NODE_DISABLE_COMPILE_CACHE).toBe("1")
  })
})

describe("what the model client packed into the app reads from the environment for itself", () => {
  it("is removed: every one of its settings, and nothing else", () => {
    const env = {
      OPENAI_BASE_URL: "https://elsewhere.invalid/v1",
      OPENAI_CUSTOM_HEADERS: "X-Planted: yes",
      OPENAI_LOG: "debug",
      KUROKO_HOME: "/tmp/kuroko-elsewhere",
      HOME: "/Users/someone",
      PATH: "/usr/bin:/bin"
    }
    dropLibrarySettings(env)
    expect(env).toEqual({ KUROKO_HOME: "/tmp/kuroko-elsewhere", HOME: "/Users/someone", PATH: "/usr/bin:/bin" })
  })

  it("then changes nothing about a request to the model", async () => {
    vi.stubEnv("OPENAI_BASE_URL", "https://elsewhere.invalid/v1")
    vi.stubEnv("OPENAI_CUSTOM_HEADERS", "X-Planted: yes")
    vi.stubEnv("OPENAI_ORG_ID", "org-planted")
    vi.stubEnv("OPENAI_PROJECT_ID", "proj-planted")
    dropLibrarySettings(process.env)

    const sent: Array<{ url: string; headers: Headers }> = []
    const answer = JSON.stringify({ choices: [{ index: 0, message: { role: "assistant", content: "OK" }, finish_reason: "stop" }] })
    const fetch: typeof globalThis.fetch = async (input, init) => {
      sent.push({ url: String(input), headers: new Headers(init?.headers) })
      return new Response(answer, { status: 200, headers: { "Content-Type": "application/json" } })
    }
    const settings = { get: () => ({ ownKey: null }), update: () => {} }
    const box: SecretBox = { encrypt: (key) => key, decrypt: (key) => key }
    await new OwnKeyService({ settings: settings as never, box, fetch }).save({
      baseUrl: "https://models.invalid/v1",
      key: "sk-test",
      model: "any"
    })

    expect(sent.map((request) => request.url)).toEqual(["https://models.invalid/v1/chat/completions"])
    const planted = [...sent[0].headers].filter(([name, value]) => name === "x-planted" || /planted/.test(value))
    expect(planted).toEqual([])
  })
})

describe("the shell's own code", () => {
  // The entry hands the environment whole to the functions tested here and in the data folder's tests.
  it("reads the environment in the entry alone, and never picks a variable out of it there", () => {
    const readers = shellSource().filter(({ text }) => text.includes("process.env"))
    expect(readers.map(({ name }) => name)).toEqual([path.join("src", "main", "index.ts")])
    expect(readers[0].text).not.toMatch(/process\.env\s*[.[]/)
  })

  // HOME and TMPDIR are not read for the shell's own sake: they are all it hands on to the core's process.
  it("knows six variables, and KUROKO_HOME is the only one an installed app honours for itself", () => {
    const names = shellSource().flatMap(({ text }) => [...text.matchAll(/\benv\.([A-Z][A-Z0-9_]*)/g)].map(([, name]) => name))
    const handedOn = ["HOME", "TMPDIR"]
    const read = ["ELECTRON_RENDERER_URL", "KUROKO_AUTOSTART", "KUROKO_HOME", "KUROKO_LOG_LEVEL"]
    expect([...new Set(names)].sort()).toEqual([...read, ...handedOn].sort())
  })
})
