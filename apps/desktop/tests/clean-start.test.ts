import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { afterEach, describe, expect, it, vi } from "vitest"

// Electron's app, reduced to a record of what the entry asks of it, in order. It refuses the single-instance
// lock, so an entry that gets as far as asking for it stops there instead of starting the whole app.
const fake = vi.hoisted(() => ({ packaged: true, calls: [] as unknown[][] }))
vi.mock("electron", () => ({
  app: new Proxy(
    {},
    {
      get: (_app, name) =>
        name === "isPackaged"
          ? fake.packaged
          : (...args: unknown[]) => {
              fake.calls.push([name, ...args])
            }
    }
  )
}))

const APP = "/Applications/Kuroko.app/Contents/MacOS/Kuroko"
const ARGV = process.argv
// The test runner sets variables of Node's in its own environment, which the entry would take for planted ones.
const RUNNER_VARIABLES = Object.entries(process.env).filter(([name]) => name.startsWith("NODE_"))
const dirs: string[] = []

afterEach(() => {
  process.argv = ARGV
  vi.unstubAllEnvs()
  for (const [name, value] of RUNNER_VARIABLES) process.env[name] = value
  for (const d of dirs.splice(0)) fs.rmSync(d, { recursive: true, force: true })
})

/** Runs the app's entry as a process started with these arguments and variables, and returns what it asked of Electron. */
async function start(argv: string[], env: Record<string, string>, packaged = true): Promise<string[]> {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "kuroko-start-"))
  dirs.push(home)
  for (const [name] of RUNNER_VARIABLES) vi.stubEnv(name, undefined)
  for (const [name, value] of Object.entries({ KUROKO_HOME: home, ...env })) vi.stubEnv(name, value)
  process.argv = argv
  fake.packaged = packaged
  fake.calls.length = 0
  vi.resetModules()
  await import("../src/main/index")
  return fake.calls.map(([name, ...args]) => `${String(name)}(${args.map((arg) => JSON.stringify(arg)).join(", ")})`)
}

/** The same program with no arguments at all, then an end to this process. */
const AGAIN = [`relaunch(${JSON.stringify({ execPath: process.execPath, args: [] })})`, "exit(0)"]

describe("an installed app that Node or Chromium was told something", () => {
  // Chromium would open a debugger on this port once the entry returned, for anyone on this Mac to drive the windows.
  it("starts again with no argument, and does nothing else first", async () => {
    expect(await start([APP, "--remote-debugging-port=9333"], {})).toEqual(AGAIN)
  })

  it("starts again without the variable, which the new process then cannot inherit", async () => {
    const env = { NODE_USE_ENV_PROXY: "1", HTTPS_PROXY: "http://proxy.invalid:3128", NODE_COMPILE_CACHE: "/tmp/planted" }
    expect(await start([APP], env)).toEqual(AGAIN)
    expect(process.env.NODE_USE_ENV_PROXY).toBeUndefined()
    expect(process.env.NODE_COMPILE_CACHE).toBeUndefined()
  })
})

describe("an installed app that was told nothing", () => {
  it("opens its data folder and asks to be the one instance, as before", async () => {
    const asked = await start([APP], { NODE_DISABLE_COMPILE_CACHE: "1" })
    expect(asked.map((call) => call.replace(/\(.*/, ""))).toEqual(["getPath", "setPath", "setPath", "requestSingleInstanceLock", "quit"])
    expect(process.env.NODE_DISABLE_COMPILE_CACHE).toBe("1")
  })
})

describe("a run from the source tree", () => {
  // Its tools start Electron with arguments, and with variables of Node's for a debugger.
  it("is left as it was started", async () => {
    const asked = await start(["electron", ".", "--inspect=5858"], { NODE_OPTIONS: "--enable-source-maps" }, false)
    expect(asked).not.toContain(AGAIN[0])
    expect(asked).not.toContain(AGAIN[1])
    expect(process.env.NODE_OPTIONS).toBe("--enable-source-maps")
  })
})
