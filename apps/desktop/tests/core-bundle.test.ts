import fs from "node:fs"
import { builtinModules } from "node:module"
import path from "node:path"
import { fileURLToPath } from "node:url"
import { beforeAll, describe, expect, it } from "vitest"
import { bundleCoreProcess, coreProcessPlugin, type CoreBundle } from "../coreBundle"
import { CORE_PROCESS_FILE } from "../src/main/supervisor/coreProcess"

const APP_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..")
const REPO_ROOT = path.resolve(APP_ROOT, "../..")

// The build writes this bundle as out/main/core.js, and that file is what the packaged app starts its core from.
describe("the core's process as the app's build bundles it", () => {
  let bundle: CoreBundle
  /** The files the bundler says it made the bundle from, as paths inside the repository. */
  let files: string[]

  beforeAll(async () => {
    bundle = await bundleCoreProcess(APP_ROOT, "node24")
    files = bundle.modules.map((file) => path.relative(REPO_ROOT, file))
  })

  // The bundler also lists what it made up in place of a file, such as a stand-in for a library that is not installed.
  it("lists the files it was made from, and nothing that is not a file", () => {
    expect(bundle.modules.filter((file) => !path.isAbsolute(file) || !fs.existsSync(file))).toEqual([])
  })

  it("is made from the core's process file, the core behind it and the protocol", () => {
    expect(files).toContain("packages/core/src/bin/core.ts")
    expect(files).toContain("packages/core/src/main.ts")
    expect(files).toContain("packages/protocol/src/methods.ts")
  })

  // The files listed above show the list is a real one, so a list without the doubles is a bundle without them.
  it("holds none of the core's test doubles, and nothing else written for tests", () => {
    expect(files.filter((file) => file.startsWith("packages/core/src/testing/"))).toEqual([])
    expect(files.filter((file) => /(^|\/)(tests?|testing)\/|\.test\.|(^|\/)vitest(\/|$)/.test(file))).toEqual([])
  })

  it("holds nothing of the shell, the interface or Electron", () => {
    expect(files.filter((file) => file.startsWith("apps/") || /(^|\/)node_modules\/electron(\/|$)/.test(file))).toEqual([])
  })

  it("is one script that loads nothing but Node's own modules", () => {
    const loaded = [...bundle.code.matchAll(/\b(?:require|import)\(\s*["'`]([^"'`]+)["'`]\s*\)/g)].map(([, name]) => name)
    expect(loaded).toContain("node:sqlite")
    expect([...new Set(loaded)].filter((name) => !name.startsWith("node:") && !builtinModules.includes(name))).toEqual([])
  })

  it("goes into the shell's build under the name the shell starts the core from, with its files watched for changes", async () => {
    const emitted: unknown[] = []
    const watched: string[] = []
    const context = { emitFile: (file: unknown) => emitted.push(file), addWatchFile: (file: string) => watched.push(file) }
    const plugin = coreProcessPlugin()
    /** Calls a hook of the plugin as the build would. */
    const call = (hook: unknown, ...args: unknown[]): unknown => (hook as (...args: unknown[]) => unknown).call(context, ...args)

    call(plugin.configResolved, { root: APP_ROOT, build: { target: "node24" } })
    await call(plugin.buildStart)

    expect(CORE_PROCESS_FILE).toBe("core.js")
    // A chunk, which every build writes; a build for Node writes its assets only when it is told to.
    expect(emitted).toEqual([{ type: "prebuilt-chunk", fileName: CORE_PROCESS_FILE, code: bundle.code }])
    expect(watched).toEqual(bundle.modules)
  })
})
