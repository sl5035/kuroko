import path from "node:path"
import { ESLint } from "eslint"
import { describe, expect, it, vi } from "vitest"

// Loading ESLint, and a TypeScript program for the typed rules, can outlast the default limit on a busy machine.
vi.setConfig({ testTimeout: 60_000 })

const ROOT = path.resolve(import.meta.dirname, "../../../..")

// A snippet at a path that does not exist has no type information, so these runs leave the two typed rules out.
const UNTYPED = new ESLint({
  cwd: ROOT,
  overrideConfig: {
    languageOptions: { parserOptions: { projectService: false } },
    rules: { "@typescript-eslint/no-floating-promises": "off", "@typescript-eslint/no-misused-promises": "off" }
  }
})
const TYPED = new ESLint({ cwd: ROOT })

interface Finding {
  rule: string | null
  message: string
}

async function lint(eslint: ESLint, file: string, code: string): Promise<Finding[]> {
  const results = await eslint.lintText(`${code}\n`, { filePath: path.join(ROOT, file) })
  expect(
    results.map((result) => result.warningCount),
    `${file} must give one result whose findings are all errors`
  ).toEqual([0])
  return results.flatMap((result) => result.messages.map(({ ruleId, message }) => ({ rule: ruleId, message })))
}

function finding(rule: string, messagePart: string): Finding {
  return { rule, message: expect.stringContaining(messagePart) }
}

describe("packages/protocol/src", () => {
  const file = "packages/protocol/src/index.ts"

  it.each(["zod", "./jsonrpc", "./methods/session"])("may import %s", async (specifier) => {
    expect(await lint(UNTYPED, file, `import "${specifier}"`)).toEqual([])
  })

  it.each([
    "node:fs",
    "ws",
    "zod/mini",
    "zod-to-json-schema",
    "@kuroko/core",
    "@kuroko/protocol",
    "../package.json",
    "../../core/src/platform/clock"
  ])("may not import %s", async (specifier) => {
    expect(await lint(UNTYPED, file, `import "${specifier}"`)).toEqual([
      finding("kuroko/package-imports", "only zod and its own source files")
    ])
  })

  it("refuses a module however the import is written, as long as its name can be read", async () => {
    const forms = ['export * from "node:fs"', 'await import("node:fs")', "await import(`node:fs`)"]

    for (const code of forms) {
      expect(await lint(UNTYPED, file, code), code).toEqual([finding("kuroko/package-imports", "only zod and its own source files")])
    }
  })

  it("leaves the package's tests free to import their tools", async () => {
    const code = 'import "vitest"\nimport "node:fs"\nimport "../src/index"'
    expect(await lint(UNTYPED, "packages/protocol/test/index.test.ts", code)).toEqual([])
  })
})

describe("packages/core/src", () => {
  const file = "packages/core/src/server/socket.ts"

  it.each([
    ["electron", "runs without Electron"],
    ["electron/main", "runs without Electron"],
    ["../../../../apps/desktop/shared/ipc", "never imports from an app"],
    ["@kuroko/evals", "never imports the evaluation code"],
    ["../../../evals/src/simulator", "never imports the evaluation code"],
    ["@kuroko/core/testing", "by relative path"]
  ])("may not import %s", async (specifier, reason) => {
    expect(await lint(UNTYPED, file, `import "${specifier}"`)).toEqual([finding("kuroko/package-imports", reason)])
  })

  it.each(["@kuroko/protocol", "zod", "sqlite-vec", "node:sqlite", "node:fs", "fs", "node:path/posix", "./rpc", "../store/index"])(
    "may import %s",
    async (specifier) => {
      expect(await lint(UNTYPED, file, `import "${specifier}"`)).toEqual([])
    }
  )

  // Installed for the desktop app or for a tool, so each of these resolves from the core although the core never asked for it.
  it.each(["got", "eventsource", "undici", "axios", "@octokit/rest", "typescript", "zod/mini", "ws/lib/websocket.js", "vitest"])(
    "may not import %s, which is not one of its libraries, from the platform folder or from anywhere else",
    async (specifier) => {
      const refusal = finding(
        "kuroko/package-imports",
        "only its own source files, Node's built-in modules and @kuroko/protocol, sqlite-vec, ws, zod, chrono-node/en, openai, @anthropic-ai/sdk, unpdf."
      )

      expect(await lint(UNTYPED, "packages/core/src/platform/http.ts", `import "${specifier}"`)).toEqual([refusal])
      expect(await lint(UNTYPED, "packages/core/src/models/openai.ts", `import "${specifier}"`)).toContainEqual(refusal)
    }
  )

  it("may import ws in the platform folder, and nowhere else", async () => {
    expect(await lint(UNTYPED, "packages/core/src/platform/websockets.ts", 'import "ws"')).toEqual([])
    expect(await lint(UNTYPED, file, 'import "ws"')).toEqual([finding("kuroko/seam-imports", "use the WebSockets seam.")])
  })

  it.each([
    ["main.ts", "../package.json"],
    ["store/database.ts", "../../package.json"]
  ])("lets %s import its own manifest as %s", async (from, specifier) => {
    expect(await lint(UNTYPED, `packages/core/src/${from}`, `import "${specifier}"`)).toEqual([])
  })

  // Each of these leaves the core's source: for its tests, another package's files, or a file beside the source.
  it.each([
    ["main.ts", "../test/server/support"],
    ["store/settings.ts", "../../test/store/support"],
    ["cli/main.ts", "../../vitest.config"],
    ["server/rpc.ts", "../../../protocol/src/index"],
    ["server/rpc.ts", "../../../protocol/test/support/transportPair"],
    ["store/database.ts", "../../src-generated/roles"],
    ["store/database.ts", "../../../../fixtures/workspace.json"],
    ["testing/core.ts", "../../test/platform/support"]
  ])("does not let %s import %s, which leaves the core's source", async (from, specifier) => {
    expect(await lint(UNTYPED, `packages/core/src/${from}`, `import "${specifier}"`)).toEqual([
      finding("kuroko/package-imports", "only its own source files")
    ])
  })
})

describe("packages/evals", () => {
  it.each(["packages/evals/src/runner.ts", "packages/evals/test/runner.test.ts"])("%s may not import from an app", async (file) => {
    const findings = await lint(UNTYPED, file, 'import "../../../apps/desktop/shared/ipc"')
    expect(findings).toEqual([finding("kuroko/package-imports", "never imports from an app")])
  })

  it("may import the core, its test doubles, what it hands a benchmark and the protocol", async () => {
    const names = ["@kuroko/core", "@kuroko/core/testing", "@kuroko/core/bench", "@kuroko/core/clock", "@kuroko/protocol", "./simulator"]
    const code = names.map((name) => `import "${name}"`).join("\n")
    expect(await lint(UNTYPED, "packages/evals/src/runner.ts", code)).toEqual([])
  })

  it.each([
    ["packages/evals/src/bench/search.ts", "../../../core/src/store/index"],
    ["packages/evals/src/bench/command.ts", "../../../core/src/cli/flags"],
    ["packages/evals/test/bench/corpus.test.ts", "../../../core/src/platform/random"],
    ["packages/evals/src/runner.ts", "../../core/package.json"],
    ["packages/evals/src/runner.ts", "../../protocol/src/index"]
  ])("%s may not reach into another package by the path %s", async (file, specifier) => {
    expect(await lint(UNTYPED, file, `import "${specifier}"`)).toEqual([
      finding("kuroko/package-imports", "imports another package by its name")
    ])
    expect(await lint(UNTYPED, file, `await import("${specifier}")`)).toEqual([finding("kuroko/package-imports", "by its name")])
  })

  it("may import its own files by any path that stays inside the package", async () => {
    const code = 'import "../cli"\nimport "./corpus"\nimport "../../test/support"'
    expect(await lint(UNTYPED, "packages/evals/src/bench/search.ts", code)).toEqual([])
  })
})

const CORE_PARTS = [
  "platform",
  "connectors",
  "store",
  "models",
  "index",
  "ledger",
  "ingest",
  "answer",
  "live",
  "server",
  "cli",
  "client",
  "bench",
  "main",
  "entry",
  "bin",
  "testing"
]

// The parts that are one file at the root of the core's source, and no folder.
const ROOT_FILES = ["bench", "main", "entry"]

function allBut(...excluded: string[]): string[] {
  return CORE_PARTS.filter((part) => !excluded.includes(part))
}

// Each file with the other parts of the core it may import; it must be refused every part not listed.
const LAYERING: [file: string, mayImport: string[]][] = [
  ["platform/clock.ts", []],
  ["connectors/slack/events.ts", ["platform"]],
  ["store/database.ts", ["platform"]],
  ["models/roles.ts", ["platform", "store"]],
  ["index/keyword.ts", ["store", "models", "platform"]],
  ["ledger/facts.ts", ["store", "models", "platform"]],
  ["ingest/pipeline.ts", ["connectors", "index", "ledger", "store", "models", "platform"]],
  ["answer/router.ts", ["index", "ledger", "models", "store", "platform"]],
  ["live/session.ts", ["answer", "models", "store", "platform"]],
  ["server/socket.ts", allBut("testing")],
  ["cli/main.ts", allBut("testing")],
  ["client/index.ts", ["platform"]],
  ["bench.ts", ["index", "ingest", "models", "store", "platform"]],
  ["main.ts", allBut("testing")],
  ["entry.ts", allBut("testing")],
  ["bin/core.ts", allBut("testing")],
  ["bin/kuroko.ts", allBut("testing")],
  ["testing/fakeClock.ts", allBut("server", "cli", "main", "entry", "bin")],
  ["testing/core.ts", allBut("server", "cli", "entry", "bin")]
]

function specifierFrom(file: string, part: string): string {
  const target = ROOT_FILES.includes(part) ? part : `${part}/thing`
  const relative = path.posix.relative(path.posix.dirname(file), target)
  return relative.startsWith(".") ? relative : `./${relative}`
}

describe("the parts of packages/core/src", () => {
  it.each(LAYERING)("%s may import only what its row allows", async (file, mayImport) => {
    const [ownPart] = file.split(/[/.]/)
    const refused = CORE_PARTS.filter((part) => part !== ownPart && !mayImport.includes(part))
    const everyPart = CORE_PARTS.map((part) => `import "${specifierFrom(file, part)}"`)
    const code = [...everyPart, 'import "@kuroko/protocol"', 'import "zod"', 'import "node:fs"'].join("\n")

    expect(refused).not.toEqual([])
    expect(await lint(UNTYPED, `packages/core/src/${file}`, code)).toEqual(
      refused.map((part) => finding("kuroko/core-layers", `'${specifierFrom(file, part)}'`))
    )
  })

  it("says what the importing part may import", async () => {
    expect(await lint(UNTYPED, "packages/core/src/store/database.ts", 'import "../models/roles"')).toEqual([
      { rule: "kuroko/core-layers", message: "'../models/roles' may not be imported here. In the core, store may import only platform." }
    ])
  })

  it.each([
    ["connectors/slack/events.ts", "../../store/database"],
    ["store/database.ts", "../../src/models/roles"],
    ["store/database.ts", "../models/roles.js"],
    ["store/database.ts", "../main.ts"],
    ["store/database.ts", ".."]
  ])("judges %s importing %s by where the path leads", async (file, specifier) => {
    expect(await lint(UNTYPED, `packages/core/src/${file}`, `import "${specifier}"`)).toEqual([
      finding("kuroko/core-layers", `'${specifier}'`)
    ])
  })

  it.each([
    ["connectors/slack/events.ts", "./store"],
    ["connectors/slack/events.ts", "../store/thing"],
    ["store/database.ts", "./models/roles"]
  ])("lets %s import %s, which stays inside its own part", async (file, specifier) => {
    expect(await lint(UNTYPED, `packages/core/src/${file}`, `import "${specifier}"`)).toEqual([])
  })

  it.each([
    'export * from "../models/roles"',
    'export { roles } from "../models/roles"',
    'await import("../models/roles")',
    "await import(`../models/roles`)",
    'import type { Role as _Role } from "../models/roles"'
  ])("refuses every form of import: %s", async (code) => {
    expect(await lint(UNTYPED, "packages/core/src/store/database.ts", code)).toEqual([finding("kuroko/core-layers", "'../models/roles'")])
  })

  it("lets a folder with no row import only itself", async () => {
    const code = 'import "./other"\nimport "../platform/clock"'
    expect(await lint(UNTYPED, "packages/core/src/misc/thing.ts", code)).toEqual([
      finding("kuroko/core-layers", "misc may import only itself")
    ])
  })
})

const CORE_SOURCE = ["packages/core/src/store/database.ts", "packages/core/src/testing/fakeClock.ts", "packages/core/src/main.ts"]
const EVALS_SOURCE = ["packages/evals/src/simulator.ts"]
const PROTOCOL_SOURCE = ["packages/protocol/src/client.ts"]
const TESTS = [
  "packages/core/test/store/database.test.ts",
  "packages/protocol/test/client.test.ts",
  "packages/evals/test/simulator.test.ts"
]
const PLATFORM = ["packages/core/src/platform/clock.ts", "packages/core/test/platform/clock.test.ts"]
// Everywhere the rule that only platform/ touches time, randomness and the network applies.
const OUTSIDE_PLATFORM = [...CORE_SOURCE, ...EVALS_SOURCE, ...PROTOCOL_SOURCE, ...TESTS]

const ZOD_ONLY = finding("kuroko/package-imports", "only zod and its own source files")

// Code that reaches time, randomness or the network without naming a module.
const SEAM_ONLY: [code: string, seam: string, rule: string][] = [
  ["Date.now()", "Clock seam", "no-restricted-properties"],
  ["export const { now } = Date", "Clock seam", "no-restricted-properties"],
  ["export const startedAt = new Date()", "Clock seam", "no-restricted-syntax"],
  ["export const startedAt = Date()", "Clock seam", "no-restricted-syntax"],
  ["performance.now()", "Clock seam", "no-restricted-globals"],
  ["export const origin = performance.timeOrigin", "Clock seam", "no-restricted-globals"],
  ["process.hrtime.bigint()", "Clock seam", "no-restricted-properties"],
  ["process.hrtime()", "Clock seam", "no-restricted-properties"],
  ["process.uptime()", "Clock seam", "no-restricted-properties"],
  ["AbortSignal.timeout(5000)", "Clock seam", "no-restricted-properties"],
  ['new Intl.DateTimeFormat("en-US", { timeZone: "UTC" })', "Clock seam", "no-restricted-properties"],
  ["export const { DateTimeFormat } = Intl", "Clock seam", "no-restricted-properties"],
  ["new Intl.NumberFormat().resolvedOptions()", "Clock seam", "no-restricted-properties"],
  ...[
    "getTimezoneOffset",
    "getFullYear",
    "getMonth",
    "getDate",
    "getDay",
    "getHours",
    "getMinutes",
    "getSeconds",
    "getMilliseconds",
    "toLocaleString",
    "toLocaleDateString",
    "toLocaleTimeString",
    "toDateString",
    "toTimeString"
  ].map((name): [string, string, string] => [`new Date(0).${name}()`, "Clock seam", "no-restricted-properties"]),
  ...["setFullYear", "setMonth", "setDate", "setHours", "setMinutes", "setSeconds", "setMilliseconds"].map(
    (name): [string, string, string] => [`new Date(0).${name}(1)`, "Clock seam", "no-restricted-properties"]
  ),
  ["export const month = new Date(2026, 9)", "Clock seam", "no-restricted-syntax"],
  ["export const day = new Date(2026, 9, 5)", "Clock seam", "no-restricted-syntax"],
  ["setTimeout(() => {}, 1)", "Clock seam", "no-restricted-globals"],
  ["setInterval(() => {}, 1)", "Clock seam", "no-restricted-globals"],
  ["setImmediate(() => {})", "Clock seam", "no-restricted-globals"],
  ["clearTimeout(undefined)", "Clock seam", "no-restricted-globals"],
  ["clearInterval(undefined)", "Clock seam", "no-restricted-globals"],
  ["clearImmediate(undefined)", "Clock seam", "no-restricted-globals"],
  ["globalThis.setTimeout(() => {}, 1)", "Clock seam", "no-restricted-globals"],
  ["global.setTimeout(() => {}, 1)", "Clock seam", "no-restricted-globals"],
  ["global.setInterval(() => {}, 1)", "Clock seam", "no-restricted-globals"],
  ["Math.random()", "Random seam", "no-restricted-properties"],
  ["crypto.randomUUID()", "Random seam", "no-restricted-properties"],
  ["crypto.getRandomValues(new Uint8Array(4))", "Random seam", "no-restricted-properties"],
  ["crypto.randomBytes(4)", "Random seam", "no-restricted-properties"],
  ["crypto.randomInt(6)", "Random seam", "no-restricted-properties"],
  ["crypto.randomFillSync(new Uint8Array(4))", "Random seam", "no-restricted-properties"],
  ['await fetch("https://example.invalid")', "Http seam", "no-restricted-globals"],
  ['await globalThis.fetch("https://example.invalid")', "Http seam", "no-restricted-globals"],
  ['await globalThis["fetch"]("https://example.invalid")', "Http seam", "no-restricted-globals"],
  ['await global.fetch("https://example.invalid")', "Http seam", "no-restricted-globals"],
  ["new XMLHttpRequest()", "Http seam", "no-restricted-globals"],
  ['new EventSource("https://example.invalid")', "Http seam", "no-restricted-globals"],
  ['new WebSocket("wss://example.invalid")', "WebSockets seam", "no-restricted-globals"],
  ['new global.WebSocket("wss://example.invalid")', "WebSockets seam", "no-restricted-globals"],
  ['fs.watch(".", () => {})', "FolderWatch seam", "no-restricted-properties"],
  ['fs.watchFile(".", () => {})', "FolderWatch seam", "no-restricted-properties"],
  ['fs.unwatchFile(".")', "FolderWatch seam", "no-restricted-properties"],
  ['fs.promises.watch(".")', "FolderWatch seam", "no-restricted-properties"]
]

// Reaching the same things through the global object, where the rules that read names would not see them.
const THROUGH_THE_GLOBAL_OBJECT = [
  "globalThis.Date.now()",
  "global.Date.now()",
  "export const startedAt = new globalThis.Date()",
  "globalThis.Math.random()",
  'globalThis["Math"].random()',
  "globalThis.process.uptime()",
  "globalThis.AbortSignal.timeout(5000)",
  "export const format = new globalThis.Intl.DateTimeFormat()",
  "export const { fetch: send } = globalThis",
  "export const everything = global",
  "export const kept: { everything?: unknown } = {}\nkept.everything = globalThis"
]

// The modules only platform/ may import, each with the words its refusal must hold.
const PLATFORM_MODULES: [specifier: string, refusal: string][] = [
  ["node:timers", "use the Clock seam."],
  ["node:timers/promises", "use the Clock seam."],
  ["node:perf_hooks", "use the Clock seam."],
  ["node:http", "use the Http seam."],
  ["node:https", "use the Http seam."],
  ["node:http2", "use the Http seam."],
  ["ws", "use the WebSockets seam."],
  ["node:net", "use the Http or WebSockets seam."],
  ["net", "use the Http or WebSockets seam."],
  ["node:dgram", "use the Http or WebSockets seam."],
  ["node:tls", "use the Http or WebSockets seam."],
  ["node:child_process", "Only platform/ may import this Node module."],
  ["child_process", "Only platform/ may import this Node module."],
  ["node:dns", "Only platform/ may import this Node module."],
  ["node:dns/promises", "Only platform/ may import this Node module."],
  ["node:cluster", "Only platform/ may import this Node module."],
  ["node:worker_threads", "Only platform/ may import this Node module."],
  ["node:inspector", "Only platform/ may import this Node module."],
  ["node:vm", "Only platform/ may import this Node module."],
  ["node:process", "Only platform/ may import this Node module."],
  ["node:console", "Only platform/ may import this Node module."],
  ["node:a-module-node-has-yet-to-add", "Only platform/ may import this Node module."]
]

// Taking a random function out of node:crypto without the name ever appearing as a property.
const CRYPTO_RANDOM_TAKEN = [
  'import { randomUUID as _randomUUID } from "node:crypto"',
  'import { getRandomValues as _getRandomValues } from "node:crypto"',
  'import { randomBytes as _randomBytes } from "crypto"',
  'import { randomFill as _randomFill } from "node:crypto"',
  'import { "randomUUID" as _makeId } from "node:crypto"',
  'export { randomUUID } from "node:crypto"',
  'export { randomInt as pick } from "node:crypto"',
  'export * from "node:crypto"'
]

// Taking a function that watches a folder out of node:fs, whose other functions every file may use, without the name ever
// appearing as a property.
const FOLDER_WATCH_TAKEN = [
  'import { watch as _watch } from "node:fs"',
  'import { watch as _watch } from "node:fs/promises"',
  'export { watchFile } from "fs"'
]

const ALLOWED_EVERYWHERE = [
  "queueMicrotask(() => {})",
  "export const epoch = new Date(0)",
  "export const parsed = Date.parse('2026-12-04T00:00:00Z')",
  "export const day = new Date(0).toISOString().slice(0, 10)",
  "export const hour = new Date(0).getUTCHours()",
  "export const midnight = Date.UTC(2026, 9, 5)",
  "export const largest = Math.max(1, 2)",
  'import { createHash as _createHash } from "node:crypto"',
  'import * as _crypto from "node:crypto"',
  'export * as hashing from "node:crypto"',
  "export const arm = (clock: { setTimeout(fn: () => void, ms: number): void }): void => clock.setTimeout(() => {}, 1)",
  'export const load = (http: { fetch(url: string): Promise<unknown> }): Promise<unknown> => http.fetch("https://example.invalid")',
  'export const load = (fetch: (url: string) => Promise<unknown>): Promise<unknown> => fetch("https://example.invalid")',
  "export type Fetch = typeof fetch",
  "export const pid = process.pid",
  "export const home = globalThis.structuredClone({})",
  'export const follow = (seam: { watchFolder(folder: string): Promise<void> }): Promise<void> => seam.watchFolder(".")'
]

describe("time, randomness and the network", () => {
  it.each(SEAM_ONLY)("%s is an error outside platform/ that names the %s", async (code, seam, rule) => {
    for (const file of OUTSIDE_PLATFORM) expect(await lint(UNTYPED, file, code), file).toEqual([finding(rule, `use the ${seam}.`)])
    for (const file of PLATFORM) expect(await lint(UNTYPED, file, code), file).toEqual([])
  })

  it.each(THROUGH_THE_GLOBAL_OBJECT)("%s is an error outside platform/: the global object hides a name the rules read", async (code) => {
    const refusal = finding("no-restricted-syntax", "Reach it by its own name, not through the global object")

    for (const file of OUTSIDE_PLATFORM) expect(await lint(UNTYPED, file, code), file).toEqual([refusal])
    for (const file of PLATFORM) expect(await lint(UNTYPED, file, code), file).toEqual([])
  })

  it.each(PLATFORM_MODULES)("%s may be imported by platform/ only", async (specifier, refusal) => {
    const forms = [
      `import "${specifier}"`,
      `export * as all from "${specifier}"`,
      `await import("${specifier}")`,
      `await import(\`${specifier}\`)`
    ]

    for (const code of forms) {
      for (const file of [...CORE_SOURCE, ...EVALS_SOURCE, ...TESTS]) {
        expect(await lint(UNTYPED, file, code), `${file}: ${code}`).toEqual([finding("kuroko/seam-imports", refusal)])
      }
      for (const file of PROTOCOL_SOURCE) expect(await lint(UNTYPED, file, code), `${file}: ${code}`).toEqual([ZOD_ONLY])
      for (const file of PLATFORM) expect(await lint(UNTYPED, file, code), `${file}: ${code}`).toEqual([])
    }
  })

  it.each(["undici", "undici/types"])(
    "%s, the HTTP client inside Node, is refused wherever no list of libraries would refuse it",
    async (specifier) => {
      for (const code of [`import "${specifier}"`, `await import("${specifier}")`]) {
        for (const file of [...EVALS_SOURCE, ...TESTS]) {
          expect(await lint(UNTYPED, file, code), file).toEqual([finding("kuroko/seam-imports", "use the Http seam.")])
        }
      }
    }
  )

  it.each(CRYPTO_RANDOM_TAKEN)("%s is an error outside platform/ that names the Random seam", async (code) => {
    const refusal = finding("no-restricted-syntax", "use the Random seam.")

    for (const file of [...CORE_SOURCE, ...EVALS_SOURCE, ...TESTS]) expect(await lint(UNTYPED, file, code), file).toEqual([refusal])
    for (const file of PROTOCOL_SOURCE) expect(await lint(UNTYPED, file, code), file).toEqual([refusal, ZOD_ONLY])
    for (const file of PLATFORM) expect(await lint(UNTYPED, file, code), file).toEqual([])
  })

  it.each(FOLDER_WATCH_TAKEN)("%s is an error outside platform/ that names the FolderWatch seam", async (code) => {
    const refusal = finding("no-restricted-syntax", "use the FolderWatch seam.")

    for (const file of [...CORE_SOURCE, ...EVALS_SOURCE, ...TESTS]) expect(await lint(UNTYPED, file, code), file).toEqual([refusal])
    for (const file of PROTOCOL_SOURCE) expect(await lint(UNTYPED, file, code), file).toEqual([refusal, ZOD_ONLY])
    for (const file of PLATFORM) expect(await lint(UNTYPED, file, code), file).toEqual([])
  })

  it("a random function taken out of a module loaded at run time is an error too", async () => {
    const code = 'export const { randomUUID } = await import("node:crypto")'

    for (const file of [...CORE_SOURCE, ...EVALS_SOURCE, ...TESTS]) {
      expect(await lint(UNTYPED, file, code), file).toEqual([finding("no-restricted-properties", "use the Random seam.")])
    }
  })

  it.each(ALLOWED_EVERYWHERE)("%s is allowed everywhere", async (code) => {
    for (const file of [...CORE_SOURCE, ...EVALS_SOURCE, ...TESTS, ...PLATFORM]) expect(await lint(UNTYPED, file, code), file).toEqual([])
  })

  it("still refuses default exports and enums where these rules apply", async () => {
    const code = "export default 1\nexport enum Colour {\n  Red\n}"
    for (const file of ["packages/core/src/store/database.ts", "packages/core/src/platform/clock.ts", "packages/protocol/src/client.ts"]) {
      expect(await lint(UNTYPED, file, code), file).toEqual([
        finding("no-restricted-syntax", "Use named exports only."),
        finding("no-restricted-syntax", "Use a string-literal union instead of an enum.")
      ])
    }
  })
})

// Each model SDK with its adapter: the one file that may import it, because it hands the SDK the Http seam's fetch.
const MODEL_SDKS: [library: string, adapter: string][] = [
  ["openai", "packages/core/src/models/openai.ts"],
  ["@anthropic-ai/sdk", "packages/core/src/models/anthropic.ts"]
]

describe("the model SDKs", () => {
  // Beside an adapter, in the folder of the seams, in the wiring and among the test doubles: none of them is the adapter.
  const OTHER_SOURCE = [
    "packages/core/src/models/run.ts",
    "packages/core/src/platform/http.ts",
    "packages/core/src/answer/engine.ts",
    "packages/core/src/main.ts",
    "packages/core/src/testing/scriptedLlm.ts"
  ]

  it.each(MODEL_SDKS)("%s may be imported by its adapter, %s", async (library, adapter) => {
    expect(await lint(UNTYPED, adapter, `import "${library}"`)).toEqual([])
    expect(await lint(UNTYPED, adapter, `import { Client as _Client, type Reply as _Reply } from "${library}"`)).toEqual([])
  })

  it.each(MODEL_SDKS)("%s may be imported by no other file of the core, the other SDK's adapter among them", async (library, adapter) => {
    const refusal = finding(
      "kuroko/package-imports",
      `Only ${adapter} may import ${library}: there the SDK is handed the Http seam's fetch.`
    )
    const otherAdapters = MODEL_SDKS.map(([, other]) => other).filter((other) => other !== adapter)

    expect(otherAdapters).not.toEqual([])
    for (const file of [...OTHER_SOURCE, ...otherAdapters]) {
      expect(await lint(UNTYPED, file, `import "${library}"`), file).toEqual([refusal])
    }
  })

  it.each(MODEL_SDKS)("%s is refused outside its adapter however the import is written", async (library, adapter) => {
    const forms = [
      `export * from "${library}"`,
      `export { Client } from "${library}"`,
      `await import("${library}")`,
      `await import(\`${library}\`)`,
      `import type { Client as _Client } from "${library}"`,
      `import "${library}/resources/replies"`
    ]

    for (const code of forms) {
      expect(await lint(UNTYPED, "packages/core/src/models/run.ts", code), code).toEqual([
        finding("kuroko/package-imports", `Only ${adapter} may import ${library}`)
      ])
    }
  })

  it.each(MODEL_SDKS)(
    "%s is its adapter's as a whole only: a file inside the SDK is not one of the core's libraries",
    async (library, adapter) => {
      expect(await lint(UNTYPED, adapter, `import "${library}/resources/replies"`)).toEqual([
        finding("kuroko/package-imports", "only its own source files, Node's built-in modules and")
      ])
    }
  )

  it.each(MODEL_SDKS)("%s may not be imported by a test or by the evaluation code either", async (library, adapter) => {
    const refusal = finding("kuroko/seam-imports", `Only ${adapter} may import ${library}`)

    for (const code of [`import "${library}"`, `await import("${library}")`, `import "${library}/resources/replies"`]) {
      for (const file of [...EVALS_SOURCE, ...TESTS]) expect(await lint(UNTYPED, file, code), `${file}: ${code}`).toEqual([refusal])
    }
  })
})

describe("the libraries that run in a worker thread", () => {
  const PDF_TEXT = "packages/core/src/connectors/localfs/pdfText.ts"

  it("may import unpdf in connectors/localfs/pdfText.ts, and in no other file of the core's source", async () => {
    const refusal = finding("kuroko/package-imports", `Only ${PDF_TEXT} may import unpdf: it runs in a worker thread.`)
    // The folder's connector, the seam that starts the thread, the wiring, an SDK's adapter and the double that runs tasks.
    const others = [
      "packages/core/src/connectors/localfs/index.ts",
      "packages/core/src/platform/workers.ts",
      "packages/core/src/main.ts",
      "packages/core/src/models/openai.ts",
      "packages/core/src/testing/inlineWorkers.ts"
    ]

    for (const code of ['import "unpdf"', 'await import("unpdf")', "await import(`unpdf`)"]) {
      expect(await lint(UNTYPED, PDF_TEXT, code), code).toEqual([])
      for (const file of others) expect(await lint(UNTYPED, file, code), `${file}: ${code}`).toEqual([refusal])
    }
  })
})

describe("loading a module the import rules cannot read", () => {
  const SOURCE = [...CORE_SOURCE, ...EVALS_SOURCE, ...PROTOCOL_SOURCE, "packages/core/src/platform/clock.ts"]
  const plainString = "Load modules with import and a plain string"

  it.each([
    'export const name = "node:fs"\nawait import(name)',
    "export const name = 'index'\nawait import(`../testing/${name}`)",
    'await import(import.meta.resolve("node:net"))',
    'await import("node:" + "net")'
  ])("%s is an error in source, where import() must name its module", async (code) => {
    for (const file of SOURCE) expect(await lint(UNTYPED, file, code), file).toEqual([finding("kuroko/static-imports", plainString)])
  })

  it("a test may work out at run time which of its own files to import", async () => {
    const code = "export const file = 'client'\nawait import(`../src/${file}`)"

    for (const file of TESTS) expect(await lint(UNTYPED, file, code), file).toEqual([])
  })

  it.each([
    ['process.getBuiltinModule("node:https")', "no-restricted-properties"],
    ["export const { getBuiltinModule } = process", "no-restricted-properties"],
    ['module.require("node:https")', "no-restricted-properties"],
    ['process.mainModule?.require("node:https")', "no-restricted-properties"],
    ['import * as modules from "./modules"\nmodules.createRequire(import.meta.url)("got")', "no-restricted-properties"],
    ['import { createRequire as _createRequire } from "./modules"', "no-restricted-syntax"],
    ['export { createRequire } from "./modules"', "no-restricted-syntax"]
  ])("%s is an error in source and in tests", async (code, rule) => {
    for (const file of [...SOURCE, ...TESTS]) expect(await lint(UNTYPED, file, code), file).toContainEqual(finding(rule, plainString))
  })

  it.each([
    ["eval(\"import('node:https')\")", "no-eval"],
    ['globalThis.eval("fetch")', "no-eval"],
    ["new Function(\"return import('node:https')\")()", "no-new-func"]
  ])("%s is an error in source and in tests: code in a string is code no rule here reads", async (code, rule) => {
    for (const file of [...SOURCE, ...TESTS, "packages/core/test/platform/clock.test.ts"]) {
      expect(
        (await lint(UNTYPED, file, code)).map((found) => found.rule),
        file
      ).toEqual([rule])
    }
  })

  it("node:module, which makes such a loader, is platform/'s only, and even there the loader may not be taken from it", async () => {
    const code = 'import { createRequire as _createRequire } from "node:module"'

    expect(await lint(UNTYPED, "packages/core/src/store/database.ts", code)).toEqual([
      finding("no-restricted-syntax", plainString),
      finding("kuroko/seam-imports", "Only platform/ may import this Node module.")
    ])
    expect(await lint(UNTYPED, "packages/core/src/platform/clock.ts", code)).toEqual([finding("no-restricted-syntax", plainString)])
  })
})

describe("the real seams", () => {
  const wiring = "Only the wiring builds the real seams and takes a data folder"
  // What the recorder makes of the real HTTP seam: each reaches the network as createHttp does, so the list holds both.
  const RECORDER_NETWORK = ["liveNetwork", "recordingHttp"]
  // What opens a session with a source on that network, and the command whose record and probe open one.
  const SESSION_OPENERS = ["openSession", "runRecorder"]
  const REAL = [
    ...["systemClock", "entropySeed", "monitorLoopDelay", "fileLogger", "createHttp", "createWebSockets", "createPlatform"],
    "tmutilTimeMachine",
    "nodeFolderWatch",
    "createWorkers",
    ...RECORDER_NETWORK,
    ...SESSION_OPENERS
  ]
  const FOLDER_AND_SOCKET = ["lockHome", "clearStaleSocket", "listenUnixSocket", "connectUnixSocket"]
  const RECORDER_LIVE = "packages/core/src/testing/recorder/live.ts"
  const RECORDER_SESSION = "packages/core/src/testing/recorder/session.ts"
  const RECORDER_TESTS = "packages/core/test/testing/recorder"
  // The recorder's files that open a session with a source, or run what does, and the words of their refusal.
  const OPENING_FILES = ["session", "record", "probe", "command"]
  const opening = "may import what opens a session with a real source"
  const LAYERS = ["store/settings.ts", "connectors/slack/client.ts", "models/roles.ts", "answer/router.ts", "live/session.ts"]
  const OTHER_WIRING = ["server/rpc.ts", "cli/flags.ts", "cli/main.ts", "entry.ts", "client/index.ts", "testing/testPlatform.ts"]

  function takes(name: string): [code: string, rule: string][] {
    return [
      [`import { ${name} as _taken } from "../platform/index"`, "no-restricted-syntax"],
      [`export { ${name} } from "../platform/index"`, "no-restricted-syntax"],
      [`import * as platform from "../platform/index"\nplatform.${name}()`, "no-restricted-properties"],
      [`export const { ${name} } = await import("../platform/index")`, "no-restricted-properties"]
    ]
  }

  it.each([...REAL, ...FOLDER_AND_SOCKET])("%s may not be taken by any part of the core that is handed its seams", async (name) => {
    for (const [code, rule] of takes(name)) {
      for (const from of [...LAYERS, ...OTHER_WIRING.filter((file) => !(name === "connectUnixSocket" && file === "client/index.ts"))]) {
        const findings = await lint(
          UNTYPED,
          `packages/core/src/${from}`,
          code.replaceAll("../platform", from.includes("/") ? "../platform" : "./platform")
        )
        expect(findings, `${from}: ${code}`).toContainEqual(finding(rule, wiring))
      }
    }
  })

  it("may all be taken by main.ts, which builds them, and inside platform/ itself", async () => {
    const names = [...REAL, ...FOLDER_AND_SOCKET].join(", ")
    const code = `import { ${names} } from "./platform/index"\nexport const made = [${names}]`

    expect(await lint(UNTYPED, "packages/core/src/main.ts", code)).toEqual([])
    expect(await lint(UNTYPED, "packages/core/src/platform/index.ts", code.replace("./platform/index", "./clock"))).toEqual([])
  })

  it("the client entry may connect to a core's socket, and take nothing else", async () => {
    const connect = 'import { connectUnixSocket } from "../platform/unixSocket"\nexport const connect = connectUnixSocket'

    expect(await lint(UNTYPED, "packages/core/src/client/index.ts", connect)).toEqual([])
    expect(await lint(UNTYPED, "packages/core/src/store/settings.ts", connect)).not.toEqual([])
  })

  it("the evaluation's command line may build the real clock, taken from the core's clock entry, and no other file of the evaluation code may", async () => {
    const clock = 'import { systemClock } from "@kuroko/core/clock"\nexport const clock = systemClock()'

    expect(await lint(UNTYPED, "packages/evals/src/cli.ts", clock)).toEqual([])
    for (const file of ["packages/evals/src/bench/command.ts", "packages/evals/src/retrieval/suite.ts", ...EVALS_SOURCE]) {
      expect(await lint(UNTYPED, file, clock), file).toEqual([finding("no-restricted-syntax", wiring)])
    }
  })

  it.each(REAL.filter((name) => name !== "systemClock" && name !== "runRecorder"))(
    "the evaluation's command line may not build %s",
    async (name) => {
      const code = `import { ${name} as _taken } from "@kuroko/core"`

      expect(await lint(UNTYPED, "packages/evals/src/cli.ts", code)).toEqual([finding("no-restricted-syntax", wiring)])
    }
  )

  it("the builder of the Http seam may be handed on by the core's bench entry and built by the evaluation's model runner, and no other seam may", async () => {
    const handsOn = 'export { createHttp } from "./platform/http"'
    const builds = 'import { createHttp } from "@kuroko/core/bench"\nexport const http = createHttp'

    expect(await lint(UNTYPED, "packages/core/src/bench.ts", handsOn)).toEqual([])
    expect(await lint(UNTYPED, "packages/evals/src/answers/models.ts", builds)).toEqual([])
    for (const file of ["packages/evals/src/answers/command.ts", "packages/evals/src/scoring/grader.ts", ...EVALS_SOURCE]) {
      expect(await lint(UNTYPED, file, builds), file).toEqual([finding("no-restricted-syntax", wiring)])
    }
    for (const name of REAL.filter((real) => real !== "createHttp")) {
      const taken = `export { ${name} } from "./platform/index"`
      expect(await lint(UNTYPED, "packages/core/src/bench.ts", taken), name).toEqual([finding("no-restricted-syntax", wiring)])
      const built = `import { ${name} as _taken } from "@kuroko/core"`
      expect(await lint(UNTYPED, "packages/evals/src/answers/models.ts", built), name).toEqual([finding("no-restricted-syntax", wiring)])
    }
  })

  it("the evaluation's command line may take the recorder's command, and no other file of the evaluation code may", async () => {
    const recorder = 'import { runRecorder } from "@kuroko/core/testing"\nexport const recorder = runRecorder'

    expect(await lint(UNTYPED, "packages/evals/src/cli.ts", recorder)).toEqual([])
    for (const file of ["packages/evals/src/bench/command.ts", "packages/evals/src/retrieval/suite.ts", ...EVALS_SOURCE]) {
      expect(await lint(UNTYPED, file, recorder), file).toEqual([finding("no-restricted-syntax", wiring)])
    }
  })

  it("the recorder's one file for the real seam may build the HTTP seam, and no other file of the test doubles may", async () => {
    // The second line uses the name: an import alone is an unused name, which is a finding of another rule.
    const http = 'import { createHttp } from "../../platform/http"\nexport const made = createHttp'

    expect(await lint(UNTYPED, RECORDER_LIVE, http)).toEqual([])
    for (const file of ["testing/recorder/tape.ts", "testing/recorder/session.ts", "testing/recorder/command.ts"]) {
      expect(await lint(UNTYPED, `packages/core/src/${file}`, http), file).toEqual([finding("no-restricted-syntax", wiring)])
    }
    const beside = http.replace("../../platform/http", "../platform/http")
    expect(await lint(UNTYPED, "packages/core/src/testing/testPlatform.ts", beside)).toEqual([finding("no-restricted-syntax", wiring)])
  })

  it("the recorder's network may be taken by the one file that opens its session, and by no other file or test", async () => {
    const network = 'import { liveNetwork, recordingHttp } from "./live"\nexport const made = [liveNetwork, recordingHttp]'
    // One finding for each of the two names.
    const twice = [finding("no-restricted-syntax", wiring), finding("no-restricted-syntax", wiring)]

    expect(await lint(UNTYPED, RECORDER_SESSION, network)).toEqual([])
    for (const file of ["tape.ts", "record.ts", "probe.ts", "command.ts"]) {
      expect(await lint(UNTYPED, `packages/core/src/testing/recorder/${file}`, network), file).toEqual(twice)
    }
    const beside = network.replace("./live", "./recorder/live")
    expect(await lint(UNTYPED, "packages/core/src/testing/testPlatform.ts", beside)).toEqual(twice)
    const fromTest = network.replace("./live", "../../../src/testing/recorder/live")
    expect(await lint(UNTYPED, "packages/core/test/testing/recorder/session.test.ts", fromTest)).toEqual(twice)
    const fromPlatformTest = network.replace("./live", "../../src/testing/recorder/live")
    expect(await lint(UNTYPED, "packages/core/test/platform/recorderLive.test.ts", fromPlatformTest)).toEqual([])
  })

  it("what opens a session with a source may be taken by the recorder's files, and handed on by the testing entry", async () => {
    const code = [
      'import { openSession } from "./session"',
      'import { runRecorder } from "./command"',
      "export const used = [openSession, runRecorder]"
    ]

    for (const file of ["record.ts", "probe.ts", "tape.ts"]) {
      expect(await lint(UNTYPED, `packages/core/src/testing/recorder/${file}`, code.join("\n")), file).toEqual([])
    }
    expect(await lint(UNTYPED, "packages/core/src/testing/index.ts", 'export { runRecorder } from "./recorder/command"')).toEqual([])
  })

  it.each(OPENING_FILES)("no other file of the test doubles may import the recorder's %s.ts", async (file) => {
    for (const other of ["testPlatform.ts", "connectorSuite.ts"]) {
      expect(await lint(UNTYPED, `packages/core/src/testing/${other}`, `import "./recorder/${file}"`), other).toEqual([
        finding("kuroko/seam-imports", opening)
      ])
    }
    expect(await lint(UNTYPED, "packages/core/src/testing/index.ts", `import "./recorder/${file}"`)).toEqual([])
  })

  it("a test outside the recorder's and platform/'s may not take the recorder's command, by name or as a member", async () => {
    const named = [
      'import { EXAMPLE_ENTRY, FakeClock, runRecorder } from "../../src/testing/index"',
      "export const used = [EXAMPLE_ENTRY, FakeClock, runRecorder]"
    ].join("\n")
    const member = 'import * as testing from "@kuroko/core/testing"\nexport const used = testing.runRecorder'

    expect(await lint(UNTYPED, "packages/core/test/ingest/recorder.test.ts", named)).toEqual([finding("no-restricted-syntax", wiring)])
    expect(await lint(UNTYPED, "packages/evals/test/cli.test.ts", member)).toEqual([finding("no-restricted-properties", wiring)])
  })

  it.each(OPENING_FILES)(
    "a test outside the recorder's and platform/'s may not import the recorder's %s.ts, however the import is written",
    async (file) => {
      const at = `../../src/testing/recorder/${file}`

      for (const code of [`import "${at}"`, `import "${at}.ts"`, `export * from "${at}.js"`, `await import("${at}")`]) {
        expect(await lint(UNTYPED, "packages/core/test/ingest/recorder.test.ts", code), code).toEqual([
          finding("kuroko/seam-imports", opening)
        ])
      }
      expect(await lint(UNTYPED, `${RECORDER_TESTS}/command.test.ts`, `import "../${at}"`)).toEqual([])
      expect(await lint(UNTYPED, "packages/core/test/platform/recorderLive.test.ts", `import "${at}"`)).toEqual([])
    }
  )

  it("a test outside them may still import the recorder's files that open no session, such as its scan", async () => {
    expect(await lint(UNTYPED, "packages/core/test/testing/recordings.test.ts", 'import "../../src/testing/recorder/scan"')).toEqual([])
  })

  it("the recorder's tests may take what opens a session with a source, as platform/'s may, and still build no real seam", async () => {
    const code = [
      'import { openSession } from "../../../src/testing/recorder/session"',
      'import { runRecorder } from "../../../src/testing/recorder/command"',
      "export const used = [openSession, runRecorder]"
    ].join("\n")

    expect(await lint(UNTYPED, `${RECORDER_TESTS}/command.test.ts`, code)).toEqual([])
    expect(await lint(UNTYPED, "packages/core/test/platform/recorderLive.test.ts", code.replaceAll("../../../src", "../../src"))).toEqual(
      []
    )
    for (const name of REAL.filter((real) => !SESSION_OPENERS.includes(real))) {
      const built = `import { ${name} as _taken } from "../../../src/platform/index"`
      expect(await lint(UNTYPED, `${RECORDER_TESTS}/command.test.ts`, built), name).toEqual([finding("no-restricted-syntax", wiring)])
    }
  })

  it.each([...REAL.filter((name) => name !== "createHttp"), ...FOLDER_AND_SOCKET])(
    "the recorder's file for the real seam may not take %s",
    async (name) => {
      const code = `import { ${name} as _taken } from "../../platform/index"`

      expect(await lint(UNTYPED, RECORDER_LIVE, code)).toEqual([finding("no-restricted-syntax", wiring)])
    }
  )

  it.each([...REAL.filter((name) => !RECORDER_NETWORK.includes(name)), ...FOLDER_AND_SOCKET])(
    "the file that opens the recorder's session may not take %s",
    async (name) => {
      const code = `import { ${name} as _taken } from "../../platform/index"`

      expect(await lint(UNTYPED, RECORDER_SESSION, code)).toEqual([finding("no-restricted-syntax", wiring)])
    }
  )

  it("both of the recorder's files are still refused the clock, the network's own name and the process's streams", async () => {
    for (const file of [RECORDER_LIVE, RECORDER_SESSION]) {
      expect(await lint(UNTYPED, file, "export const now = Date.now()"), file).toEqual([
        finding("no-restricted-properties", "use the Clock seam")
      ])
      expect(await lint(UNTYPED, file, "export const network = fetch"), file).toEqual([
        finding("no-restricted-globals", "use the Http seam")
      ])
      expect(await lint(UNTYPED, file, "process.stdout.write('')"), file).toEqual([
        finding("no-restricted-properties", "Only the command line writes")
      ])
    }
  })

  it("every part may still import the types of the seams, and what builds nothing real", async () => {
    const code = [
      'import type { Clock } from "../platform/clock"',
      'import { type Http, createAllowList } from "../platform/http"',
      'import { seededRandom, newId } from "../platform/random"',
      'import { memorySecrets } from "../platform/secrets"',
      "export const made = [createAllowList, seededRandom, newId, memorySecrets]",
      "export type Seams = [Clock, Http]"
    ].join("\n")

    for (const from of LAYERS) expect(await lint(UNTYPED, `packages/core/src/${from.replace(/\/.*\//, "/")}`, code), from).toEqual([])
  })

  it.each(REAL)("a test outside test/platform may not build %s either: it replaces seams with doubles", async (name) => {
    const code = `import { ${name} as _taken } from "../../src/platform/index"`

    for (const file of TESTS) expect(await lint(UNTYPED, file, code), file).toEqual([finding("no-restricted-syntax", wiring)])
    expect(await lint(UNTYPED, "packages/core/test/platform/clock.test.ts", code)).toEqual([])
  })

  it("a test may listen on a socket of its own and take a folder's lock", async () => {
    const names = FOLDER_AND_SOCKET.join(", ")
    const code = `import { ${names} } from "../../src/platform/index"\nexport const used = [${names}]`

    expect(await lint(UNTYPED, "packages/core/test/server/support.ts", code)).toEqual([])
  })
})

describe("what a process writes out", () => {
  const SOURCE = [
    ...CORE_SOURCE,
    ...EVALS_SOURCE,
    ...PROTOCOL_SOURCE,
    "packages/core/src/platform/logger.ts",
    "packages/core/src/cli/main.ts"
  ]

  it.each(["console.log('a line')", "console.error('a line')", "console.debug('a line')"])("%s is an error in source", async (code) => {
    for (const file of SOURCE)
      expect(await lint(UNTYPED, file, code), file).toEqual([finding("no-console", "Unexpected console statement")])
  })

  it.each(["globalThis.console.log('a line')", "global.console.log('a line')"])("%s is an error in source", async (code) => {
    for (const file of SOURCE) {
      expect(await lint(UNTYPED, file, code), file).toEqual([finding("no-restricted-syntax", "goes through the Logger seam.")])
    }
  })

  it.each(["process.stdout.write('a line')", "process.stderr.write('a line')", "export const { stdout } = process"])(
    "%s is an error in source, but not in the two files a process starts from",
    async (code) => {
      for (const file of SOURCE) {
        expect(await lint(UNTYPED, file, code), file).toEqual([finding("no-restricted-properties", "goes through the Logger seam.")])
      }
      for (const file of ["packages/core/src/bin/core.ts", "packages/core/src/bin/kuroko.ts"]) {
        expect(await lint(UNTYPED, file, code), file).toEqual([])
      }
    }
  )

  it("handing the whole process over, as the core's entry does, is not writing to its streams", async () => {
    expect(await lint(UNTYPED, "packages/core/src/entry.ts", "export const host = process")).toEqual([])
  })

  it("a test may print", async () => {
    for (const file of TESTS) expect(await lint(UNTYPED, file, "console.log('a line')\nprocess.stdout.write('a line')"), file).toEqual([])
  })
})

describe("a doc comment", () => {
  const FILES = [...CORE_SOURCE, ...PROTOCOL_SOURCE, ...TESTS, "apps/desktop/src/main/index.ts", "eslint.config.js"]
  const PARTED = finding("kuroko/doc-comments", "describes nothing")

  it.each([
    ["another doc comment", "/** What the first is. */\n/** What the second is. */\nexport const second = 2\n\nexport const first = 1"],
    ["a line comment", "/** What the first is. */\n// Why the second is what it is.\nexport const second = 2\n\nexport const first = 1"],
    ["a comment after an empty line", "/**\n * What the first is.\n */\n\n/* Why the second is what it is. */\nexport const second = 2"]
  ])("that is followed by %s is an error: what was put under it has parted it from what it describes", async (_what, code) => {
    for (const file of FILES) expect(await lint(UNTYPED, file, code), file).toEqual([PARTED])
  })

  it("may stand over what it describes, and a comment of another kind over a comment", async () => {
    const code = [
      "/** What the first is. */\nexport const first = 1",
      "// Why the second is what it is,\n// on two lines.\nexport const second = 2",
      "/* A remark. */\n/** What the third is. */\nexport const third = 3",
      'export const fourth = {\n  /** What it holds. */\n  held: 4,\n  // And why.\n  why: "so"\n}'
    ].join("\n\n")

    for (const file of FILES) expect(await lint(UNTYPED, file, code), file).toEqual([])
  })
})

// Type information needs a file TypeScript can find, so these snippets are linted in this file's place.
describe("promises in packages/", () => {
  const file = path.relative(ROOT, import.meta.filename)
  const work = "export async function work(): Promise<void> {}"

  it("refuses a promise that nothing waits for", async () => {
    expect(await lint(TYPED, file, `${work}\nwork()`)).toEqual([
      finding("@typescript-eslint/no-floating-promises", "Promises must be awaited")
    ])
  })

  it("refuses a promise where a plain value is expected", async () => {
    const findings = await lint(TYPED, file, `${work}\nexport const done = work() ? 1 : 0`)
    expect(findings).toEqual([finding("@typescript-eslint/no-misused-promises", "Expected non-Promise value")])
  })

  it("accepts a promise that is awaited or discarded with void", async () => {
    expect(await lint(TYPED, file, `${work}\nawait work()\nvoid work()`)).toEqual([])
  })
})

describe("the date library", () => {
  const DATES = "packages/core/src/ledger/dates.ts"
  const REFUSAL = finding(
    "kuroko/package-imports",
    `Only ${DATES} may import chrono-node: there it is always handed the day it counts from, so it reads no clock.`
  )

  it("may be imported as its English parser by the file that resolves dates", async () => {
    expect(await lint(UNTYPED, DATES, 'import { parse as _parse } from "chrono-node/en"')).toEqual([])
  })

  it.each([
    "packages/core/src/ledger/fold.ts",
    "packages/core/src/answer/engine.ts",
    "packages/core/src/platform/clock.ts",
    "packages/core/src/main.ts",
    // The model SDKs' adapters, whose rules come from blocks of their own.
    "packages/core/src/models/openai.ts",
    "packages/core/src/models/anthropic.ts"
  ])("may be imported by no other file of the core: %s", async (file) => {
    expect(await lint(UNTYPED, file, 'import { parse as _parse } from "chrono-node/en"')).toEqual([REFUSAL])
    expect(await lint(UNTYPED, file, 'await import("chrono-node")')).toContainEqual(REFUSAL)
  })

  it.each(["chrono-node", "chrono-node/de", "chrono-node/en/parsers"])(
    "is its English parser only: %s is refused there too",
    async (specifier) => {
      expect(await lint(UNTYPED, DATES, `import "${specifier}"`)).toEqual([
        finding("kuroko/package-imports", "only its own source files, Node's built-in modules and")
      ])
    }
  )
})
