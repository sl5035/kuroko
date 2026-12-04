import fs from "node:fs"
import path from "node:path"
import { fileURLToPath } from "node:url"
import { afterEach, describe, expect, it, vi } from "vitest"
import { developmentSwitches, dropLibrarySettings } from "../src/main/environment"
import { OwnKeyService, PLAIN_BOX } from "../src/main/services/ownKey"

const APP_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..")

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

describe("what libraries packed into the app read from the environment for themselves", () => {
  it("is removed: the model client's settings, and the switch that stops certificate checks", () => {
    const env = {
      OPENAI_BASE_URL: "https://elsewhere.invalid/v1",
      OPENAI_CUSTOM_HEADERS: "X-Planted: yes",
      OPENAI_LOG: "debug",
      NODE_TLS_REJECT_UNAUTHORIZED: "0",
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
    await new OwnKeyService({ settings: settings as never, box: PLAIN_BOX, fetch }).save({
      baseUrl: "https://models.invalid/v1",
      key: "sk-test",
      model: "any"
    })

    expect(sent.map((request) => request.url)).toEqual(["https://models.invalid/v1/chat/completions"])
    const planted = [...sent[0].headers].filter(([name, value]) => name === "x-planted" || /planted/.test(value))
    expect(planted).toEqual([])
  })
})

interface SourceFile {
  name: string
  text: string
}

/** The code that runs in the main process and in the preload. */
function shellSource(folder = path.join(APP_ROOT, "src")): SourceFile[] {
  return fs.readdirSync(folder, { withFileTypes: true }).flatMap((entry): SourceFile[] => {
    const file = path.join(folder, entry.name)
    const name = path.relative(APP_ROOT, file)
    if (entry.isDirectory()) return name === path.join("src", "renderer") ? [] : shellSource(file)
    return /\.ts$/.test(entry.name) ? [{ name, text: fs.readFileSync(file, "utf8") }] : []
  })
}

describe("the shell's own code", () => {
  // The entry hands the environment whole to the functions tested here and in the data folder's tests.
  it("reads the environment in the entry alone, and never picks a variable out of it there", () => {
    const readers = shellSource().filter(({ text }) => text.includes("process.env"))
    expect(readers.map(({ name }) => name)).toEqual([path.join("src", "main", "index.ts")])
    expect(readers[0].text).not.toMatch(/process\.env\s*[.[]/)
  })

  it("knows four variables, and KUROKO_HOME is the only one an installed app honours", () => {
    const names = shellSource().flatMap(({ text }) => [...text.matchAll(/\benv\.([A-Z][A-Z0-9_]*)/g)].map(([, name]) => name))
    expect([...new Set(names)].sort()).toEqual(["ELECTRON_RENDERER_URL", "KUROKO_AUTOSTART", "KUROKO_HOME", "KUROKO_LOG_LEVEL"])
  })
})
