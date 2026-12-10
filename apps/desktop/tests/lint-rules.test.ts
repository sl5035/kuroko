import path from "node:path"
import { fileURLToPath } from "node:url"
import { ESLint } from "eslint"
import { describe, expect, it, vi } from "vitest"

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../..")
/** The workspace's own lint, with the configuration `pnpm lint` uses. */
const eslint = new ESLint({ cwd: REPO_ROOT })
// The lint reads the project's types before its first answer, which on a busy machine outlasts a test's usual time.
vi.setConfig({ testTimeout: 30_000 })
const BOUNDARY_RULES = [
  "no-restricted-imports",
  "no-restricted-syntax",
  "no-restricted-globals",
  "no-restricted-properties",
  "@typescript-eslint/ban-ts-comment"
]

/** The lines the lint refuses, by one of the rules given, when `lines` is the content of a file of the app. */
async function refused(file: string, lines: string[], rules = BOUNDARY_RULES): Promise<string[]> {
  const [result] = await eslint.lintText(`${lines.join("\n")}\n`, { filePath: path.join(REPO_ROOT, "apps/desktop", file) })
  const unreadable = result.messages.find((message) => message.fatal)
  if (unreadable) throw new Error(`The lint could not read the planted code: ${unreadable.message}`)
  const found = result.messages.filter((message) => rules.includes(message.ruleId ?? ""))
  return [...new Set(found.map((message) => lines[message.line - 1]))]
}

/**
 * The core by its package's name, whichever of its files is asked for, and by paths that lead into its folder:
 * relative ones, and ones that climb out of the folder an alias of the app's stands for.
 */
const CORE_IN_ANY_FORM = [
  `import { startCore } from "@kuroko/core"`,
  `void import("@kuroko/core")`,
  `import { connectCore } from "@kuroko/core/client"`,
  `void import("@kuroko/core/client")`,
  `void import("@kuroko/core/process")`,
  `void import("@kuroko/core/testing")`,
  `void import("../../../../packages/core/src/main")`,
  `void import("../../node_modules/@kuroko/core/src/main")`,
  `import { startCore as byAlias } from "@shared/../../../../packages/core/src/main"`,
  `void import("@shared/../../../../packages/core/src/main")`,
  `void import("@shared/../../../../packages/core/src/testing/index")`,
  `void import("@/../../../../packages/core/src/client/index")`
]

/** The protocol's code, in every form that loads it. Only `import type` and `export type` load none of it. */
const PROTOCOL_CODE = [
  `import { METHODS } from "@kuroko/protocol"`,
  `import { type EventName } from "@kuroko/protocol"`,
  `import "@kuroko/protocol"`,
  `export { createClient } from "@kuroko/protocol"`,
  `export * from "@kuroko/protocol"`,
  `void import("@kuroko/protocol")`
]
const PROTOCOL_TYPES = [`import type { MethodName } from "@kuroko/protocol"`, `export type { ErrorCode } from "@kuroko/protocol"`]

// The lint is what keeps a window's code from Electron, Node, the shell and the core. A path is refused the same
// way whether an import statement names it or an import() expression does. The interface is two folders: what the
// windows on screen draw, and what captures audio in a window of its own.
describe.each(["src/renderer/lib/utils.ts", "src/capture/page.ts"])("what the lint refuses the interface to import (%s)", (file) => {
  const CROSSING = [
    `import { safeStorage } from "electron"`,
    `void import("electron")`,
    `void import("node:fs")`,
    `void import("fs")`,
    `import { dataPaths } from "../../main/paths"`,
    `void import("../../main/paths")`,
    `void import("../../preload")`,
    // The same folder by a way round, and from an alias.
    `void import("../../../../desktop/src/main/paths")`,
    `void import("@shared/../main/paths")`,
    ...CORE_IN_ANY_FORM
  ]
  const OWN = [
    `void import("./levels")`,
    `void import("@shared/types")`,
    `void import("electron-store")`,
    `void import("some-library/packages/part")`,
    // Each of the interface's two folders is the other's to import.
    `void import("../../capture/devices")`,
    `void import("../renderer/lib/utils")`
  ]

  // The schemas and the client are code, and with them a window's script would carry the whole contract and its library.
  it("is the protocol's code, while the protocol's types are its to import", async () => {
    expect(await refused(file, [...PROTOCOL_TYPES, ...PROTOCOL_CODE])).toEqual(PROTOCOL_CODE)
  })

  it("is any import() whose path is not written out, since it cannot be checked", async () => {
    const lines = ["const name = String(Date.now())", "void import(name)", "void import(`./${name}`)"]
    expect(await refused(file, lines)).toEqual(lines.slice(1))
  })

  // The rule that refuses these import() expressions is also the one that refuses an enum.
  it("and an enum is still refused there", async () => {
    expect(await refused(file, ["export enum Planted {", "  One", "}"])).toEqual(["export enum Planted {"])
  })

  // The last content a file is given: from src/capture two of these paths reach the core for real, by its folder and
  // by its package, and TypeScript's service then fails on whatever the same file is given next.
  it("is Electron, Node, the shell's code and the core, in a statement or in an import()", async () => {
    expect(await refused(file, [...OWN, ...CROSSING])).toEqual(CROSSING)
  })
})

// The worklet is checked against a window's types like the rest of the interface, and runs where no window is:
// a name it takes from one typechecks, and fails on the audio thread when the capture starts.
describe("what the lint refuses the audio worklet to name", () => {
  const OF_A_WINDOW = [`window.postMessage("block")`, "void document.title", "setTimeout(() => {}, 20)", "void navigator.mediaDevices"]
  const OF_THE_AUDIO_THREAD = ["registerProcessor(String(currentFrame + currentTime * sampleRate), AudioWorkletProcessor)"]

  it("is every global of a window, while the audio thread's own are its to use", async () => {
    expect(await refused("src/capture/worklet.ts", [...OF_THE_AUDIO_THREAD, ...OF_A_WINDOW], ["no-undef"])).toEqual(OF_A_WINDOW)
  })

  // Elsewhere TypeScript knows which names exist, and the lint leaves them to it.
  it.each(["src/capture/capture.ts", "src/renderer/lib/utils.ts"])(
    "and no other file of the interface is held to that (%s)",
    async (file) => {
      expect(await refused(file, [...OF_THE_AUDIO_THREAD, ...OF_A_WINDOW], ["no-undef"])).toEqual([])
    }
  )

  it("and it is refused what the rest of the interface is refused to import", async () => {
    const crossing = [`void import("node:fs")`, `void import("electron")`, `void import("../main/paths")`, `void import("@kuroko/core")`]
    expect(await refused("src/capture/worklet.ts", [`void import("./tap")`, ...crossing])).toEqual(crossing)
  })
})

describe("what the lint refuses the shell to import", () => {
  const CROSSING = [
    `import { cn } from "../renderer/lib/utils"`,
    `void import("../renderer/lib/utils")`,
    `void import("@/lib/utils")`,
    // The same folder by a way round, and from an alias.
    `void import("../../desktop/src/renderer/lib/utils")`,
    `void import("@shared/../renderer/lib/utils")`,
    // The interface's other folder, the same ways.
    `import { serveCapture } from "../capture/capture"`,
    `void import("../../capture/devices")`,
    `void import("../../desktop/src/capture/devices")`,
    `void import("@shared/../capture/devices")`
  ]
  // The last two are the shell's own file that grabs the screen, which is named as the interface's folder is.
  const OWN = [
    `void import("./paths")`,
    `void import("electron")`,
    `import * as electron from "electron"`,
    "void electron.app.getName()",
    `void import("node:fs")`,
    `void import("./services/capture")`,
    `void import("../services/capture")`
  ]

  it.each(["src/main/tray.ts", "src/preload/index.ts"])("is the interface's code, in a statement or in an import() (%s)", async (file) => {
    expect(await refused(file, [...OWN, ...CROSSING])).toEqual(CROSSING)
  })

  // The shell has a folder named capture of its own, src/main/capture. A file in a folder beside it names a file
  // of it outright, and every other way into a folder of that name is still the interface's.
  it.each(["src/main/bridge/index.ts", "src/main/capture/window.ts"])(
    "is not the shell's own capture folder, named outright from a folder of the shell (%s)",
    async (file) => {
      const own = [`import type { CaptureManager } from "../capture/manager"`, `void import("../capture/window")`]
      const crossing = [
        `import { serveCapture } from "../../capture/capture"`,
        `void import("../../capture/devices")`,
        `void import("../capture/../../capture/devices")`,
        `void import("../capture/nested/devices")`,
        `void import("../../desktop/src/capture/devices")`,
        `void import("@shared/../capture/devices")`,
        `void import("../../renderer/lib/utils")`,
        `void import("@/lib/utils")`
      ]
      expect(await refused(file, [...OWN, ...own, ...crossing])).toEqual(crossing)
    }
  )

  // The shell sends one request, the sign-in's to Google, and opens one listener, for Google's answer; the programs it runs
  // through Node tell whether FileVault is on and write a diagnostics zip. Each is one file's alone, in every form the lint reads.
  const BY_FETCH = [`void fetch("https://example.test")`, `void globalThis.fetch("https://example.test")`]
  const BY_HTTP = [`import { createServer } from "node:http"`, `void import("http")`]
  const BY_CHILD_PROCESS = [`import { execFile } from "node:child_process"`, `void import("child_process")`]
  const BY_NO_FILE = [
    `import { request } from "node:https"`,
    `void import("https")`,
    `void import("node:http2")`,
    `import { connect } from "net"`,
    `void import("node:net")`,
    `void import("node:tls")`,
    `void import("tls")`,
    `void import("node:dgram")`,
    `void import("dgram")`,
    `import { lookup } from "node:dns"`,
    `void import("dns/promises")`,
    // What loads a module by a string that no import names.
    `import { createRequire } from "node:module"`,
    `void process.getBuiltinModule("node:https")`,
    `void module.require("node:https")`,
    `void process.mainModule?.require("node:https")`,
    `import { net } from "electron"`,
    `import { app, net as electronNet } from "electron"`,
    `export { net } from "electron"`,
    // Electron's client read from the module, however the module was taken.
    `void electron.net.fetch("https://example.test")`,
    `const { net: client } = electron`,
    `void import("electron").then(({ net }) => net.isOnline())`,
    `void new WebSocket("wss://example.test")`,
    `void new global.EventSource("https://example.test")`,
    `void new XMLHttpRequest()`
  ]
  const WAYS_OUT = [...BY_FETCH, ...BY_HTTP, ...BY_CHILD_PROCESS, ...BY_NO_FILE]

  it.each(["src/main/tray.ts", "src/preload/index.ts", "src/main/bridge/index.ts"])(
    "is Node's ways to the network or to another program, Electron's client and the network's globals, in any other file of the shell (%s)",
    async (file) => {
      expect(await refused(file, [...OWN, ...WAYS_OUT])).toEqual(WAYS_OUT)
    }
  )

  it.each([
    ["src/main/google/oauth.ts", BY_FETCH],
    ["src/main/google/loopback.ts", BY_HTTP],
    ["src/main/sources/fileVault.ts", BY_CHILD_PROCESS],
    ["src/main/diagnostics/exporter.ts", BY_CHILD_PROCESS]
  ])("is every way out but the one the file is for (%s)", async (file, own) => {
    const others = WAYS_OUT.filter((line) => !own.includes(line))
    expect(await refused(file, [...own, ...others])).toEqual(others)
  })

  // A block of the lint that sets a rule again replaces what an earlier one set for the same files.
  it.each(["src/main/google/oauth.ts", "src/main/google/loopback.ts", "src/main/sources/fileVault.ts", "src/main/diagnostics/exporter.ts"])(
    "and in a file that is allowed a way out, everything the rest of the shell is refused (%s)",
    async (file) => {
      const own = [`import type { CaptureManager } from "../capture/manager"`, `void import("electron")`, `void import("node:fs")`]
      const crossing = [
        `void import("../../renderer/lib/utils")`,
        `void import("@/lib/utils")`,
        `void import("../../capture/devices")`,
        // A path that reaches the core for real, from these files, leaves TypeScript's service failing on what it is given later.
        `void import("@kuroko/core/src/main")`,
        "void import(String(Date.now()))",
        "export enum Planted { One }"
      ]
      expect(await refused(file, [...own, ...crossing])).toEqual(crossing)
    }
  )

  // The core is another process: the shell speaks the protocol with it over the socket that one file connects to.
  it.each(["src/main/supervisor/index.ts", "src/preload/index.ts"])(
    "is everything of the core but the file that connects to its socket (%s)",
    async (file) => {
      const reaching = [
        ...PROTOCOL_TYPES,
        ...PROTOCOL_CODE,
        `import { connectCore } from "@kuroko/core/client"`,
        `void import("@kuroko/core/client")`
      ]
      const inside = CORE_IN_ANY_FORM.filter((line) => !reaching.includes(line))
      expect(inside).toHaveLength(CORE_IN_ANY_FORM.length - 2)
      expect(await refused(file, [...reaching, ...inside, `void import("@kuroko/core/client/index")`])).toEqual([
        ...inside,
        `void import("@kuroko/core/client/index")`
      ])
    }
  )
})

describe("what the lint refuses the code both sides share to import", () => {
  it("is everything either side is refused", async () => {
    const crossing = [
      `void import("electron")`,
      `void import("node:fs")`,
      `void import("../main/paths")`,
      `void import("../renderer/lib/utils")`,
      `void import("../capture/devices")`,
      `void import("../../../desktop/src/main/paths")`,
      `void import("../../src/renderer/lib/utils")`,
      `void import("../../src/capture/devices")`
    ]
    expect(await refused("src/shared/ipc.ts", [`void import("./types")`, ...crossing])).toEqual(crossing)
  })

  // A window runs this code too, and a window reaches the core only through the shell.
  it("is the core in any form and the protocol's code, while the protocol's types are its to import", async () => {
    const crossing = [...CORE_IN_ANY_FORM, ...PROTOCOL_CODE]
    expect(await refused("src/shared/ipc.ts", [...PROTOCOL_TYPES, ...crossing])).toEqual(crossing)
  })
})

// A test that sleeps or polls is slow when all is well, and fails on a busy machine when nothing is broken.
describe("what the lint refuses a test of the app", () => {
  const WAITS_ON_REAL_TIME = [
    "await expect.poll(() => 1).toBe(1)",
    "await vi.waitFor(() => {})",
    "await vi.waitUntil(() => true)",
    "await new Promise((resolve) => setTimeout(resolve, 60))",
    "setInterval(() => {}, 60)"
  ]
  const WAITS_ON_THE_CODE = ["await new Promise((resolve) => setImmediate(resolve))", "vi.advanceTimersByTime(60)"]

  it("is a wait on real time, while a turn of the event loop and a clock the test moves are its to use", async () => {
    expect(await refused("tests/settings.test.ts", [...WAITS_ON_THE_CODE, ...WAITS_ON_REAL_TIME])).toEqual(WAITS_ON_REAL_TIME)
  })

  // A test of the whole app starts the real app, which runs on the real clock: there is nothing else to wait on.
  it("and a test of the whole app is not held to that", async () => {
    expect(await refused("e2e/capture.spec.ts", WAITS_ON_REAL_TIME)).toEqual([])
  })

  // A core a test starts by itself runs on when the test fails before the line that stops it, and one whose stop is
  // arranged once it has started runs on when the test's time is up during the start. Its folder stays with it.
  it("is a core or a data folder of its own making: the file that arranges the end of both is the only one to make them", async () => {
    const MAKES_ITS_OWN = [
      `import { startTestCore } from "@kuroko/core/testing"`,
      `import { ScriptedStt, tempHome as folder } from "@kuroko/core/testing"`,
      `import * as testing from "@kuroko/core/testing"`
    ]
    const HAS_THEM_ENDED = [
      `import { ScriptedStt, type TempHome, type TestCore } from "@kuroko/core/testing"`,
      `import { ownTempHome, ownTestCore } from "./ownTestCore"`
    ]

    expect(await refused("tests/settings.test.ts", [...HAS_THEM_ENDED, ...MAKES_ITS_OWN])).toEqual(MAKES_ITS_OWN)
    expect(await refused("tests/ownTestCore.ts", MAKES_ITS_OWN)).toEqual([])
  })
})

describe("what the lint refuses anywhere", () => {
  // Each silences the typecheck for the line after it, so a type error under one passes `pnpm check`.
  it("is a comment that switches the typecheck off for a line, with or without a reason given", async () => {
    const lines = [
      "// @ts-expect-error the types are wrong here, trust me",
      `export const first: number = "one"`,
      "// @ts-ignore",
      `export const second: number = "two"`
    ]
    expect(await refused("src/main/tray.ts", lines)).toEqual([lines[0], lines[2]])
  })
})
