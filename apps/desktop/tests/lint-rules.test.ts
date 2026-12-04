import path from "node:path"
import { fileURLToPath } from "node:url"
import { ESLint } from "eslint"
import { describe, expect, it } from "vitest"

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../..")
/** The workspace's own lint, with the configuration `pnpm lint` uses. */
const eslint = new ESLint({ cwd: REPO_ROOT })
const BOUNDARY_RULES = ["no-restricted-imports", "no-restricted-syntax", "@typescript-eslint/ban-ts-comment"]

/** The lines the lint refuses, by one of the rules above, when `lines` is the content of a file of the app. */
async function refused(file: string, lines: string[]): Promise<string[]> {
  const [result] = await eslint.lintText(`${lines.join("\n")}\n`, { filePath: path.join(REPO_ROOT, "apps/desktop", file) })
  const unreadable = result.messages.find((message) => message.fatal)
  if (unreadable) throw new Error(`The lint could not read the planted code: ${unreadable.message}`)
  const found = result.messages.filter((message) => BOUNDARY_RULES.includes(message.ruleId ?? ""))
  return [...new Set(found.map((message) => lines[message.line - 1]))]
}

/** The core by its package's name, whichever of its files is asked for, and by paths that lead into its folder. */
const CORE_IN_ANY_FORM = [
  `import { startCore } from "@kuroko/core"`,
  `void import("@kuroko/core")`,
  `import { connectCore } from "@kuroko/core/client"`,
  `void import("@kuroko/core/client")`,
  `void import("@kuroko/core/process")`,
  `void import("@kuroko/core/testing")`,
  `void import("../../../../packages/core/src/main")`,
  `void import("../../node_modules/@kuroko/core/src/main")`
]

// The lint is what keeps a window's code from Electron, Node, the shell and the core. A path is refused the same
// way whether an import statement names it or an import() expression does.
describe("what the lint refuses the interface to import", () => {
  const CROSSING = [
    `import { safeStorage } from "electron"`,
    `void import("electron")`,
    `void import("node:fs")`,
    `void import("fs")`,
    `import { dataPaths } from "../../main/paths"`,
    `void import("../../main/paths")`,
    `void import("../../preload")`,
    ...CORE_IN_ANY_FORM
  ]
  const OWN = [
    `void import("./levels")`,
    `void import("@shared/types")`,
    `void import("electron-store")`,
    `void import("some-library/packages/part")`,
    `import type { MethodName } from "@kuroko/protocol"`,
    `void import("@kuroko/protocol")`
  ]

  it("is Electron, Node, the shell's code and the core, in a statement or in an import()", async () => {
    expect(await refused("src/renderer/lib/utils.ts", [...OWN, ...CROSSING])).toEqual(CROSSING)
  })

  it("is any import() whose path is not written out, since it cannot be checked", async () => {
    const lines = ["const name = String(Date.now())", "void import(name)", "void import(`./${name}`)"]
    expect(await refused("src/renderer/lib/utils.ts", lines)).toEqual(lines.slice(1))
  })

  // The rule that refuses these import() expressions is also the one that refuses an enum.
  it("and an enum is still refused there", async () => {
    expect(await refused("src/renderer/lib/utils.ts", ["export enum Planted {", "  One", "}"])).toEqual(["export enum Planted {"])
  })
})

describe("what the lint refuses the shell to import", () => {
  const CROSSING = [`import { cn } from "../renderer/lib/utils"`, `void import("../renderer/lib/utils")`, `void import("@/lib/utils")`]
  const OWN = [`void import("./paths")`, `void import("electron")`, `void import("node:fs")`]

  it.each(["src/main/tray.ts", "src/preload/index.ts"])("is the interface's code, in a statement or in an import() (%s)", async (file) => {
    expect(await refused(file, [...OWN, ...CROSSING])).toEqual(CROSSING)
  })

  // The core is another process: the shell speaks the protocol with it over the socket that one file connects to.
  it.each(["src/main/supervisor/index.ts", "src/preload/index.ts"])(
    "is everything of the core but the file that connects to its socket (%s)",
    async (file) => {
      const reaching = [
        `import type { Client } from "@kuroko/protocol"`,
        `void import("@kuroko/protocol")`,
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
      `void import("../renderer/lib/utils")`
    ]
    expect(await refused("src/shared/ipc.ts", [`void import("./types")`, ...crossing])).toEqual(crossing)
  })

  // A window runs this code too, and a window reaches the core only through the shell.
  it("is the core in any form, while the protocol's contract is its to import", async () => {
    const own = [`import type { MethodName } from "@kuroko/protocol"`, `void import("@kuroko/protocol")`]
    expect(await refused("src/shared/ipc.ts", [...own, ...CORE_IN_ANY_FORM])).toEqual(CORE_IN_ANY_FORM)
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
