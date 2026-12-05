import fs from "node:fs"
import path from "node:path"
import ts from "typescript"
import { describe, expect, it } from "vitest"
import { SOURCE_DIR, sourceFiles } from "./support/sourceFiles"

// Every module a source text names in an import, an export-from, an import() or a require().
function importSpecifiers(sourceText: string): string[] {
  return ts.preProcessFile(sourceText, true, true).importedFiles.map((imported) => imported.fileName)
}

// The package may import zod and its own source files, so that it also loads in a browser window.
function isAllowed(specifier: string, importingFile: string): boolean {
  if (specifier === "zod") return true
  if (!specifier.startsWith("./") && !specifier.startsWith("../")) return false
  return path.resolve(path.dirname(importingFile), specifier).startsWith(`${SOURCE_DIR}${path.sep}`)
}

describe("the import check", () => {
  it("sees every form an import can take", () => {
    const sourceText = [
      'import fs from "node:fs"',
      'import type { WebSocket } from "ws"',
      'import { type Clock, startCore } from "@kuroko/core"',
      'import "electron"',
      'export * from "./errors"',
      'export { z } from "zod"',
      'const lazy = await import("../../core/src/main")',
      'const os = require("node:os")'
    ].join("\n")

    expect(importSpecifiers(sourceText)).toEqual([
      "node:fs",
      "ws",
      "@kuroko/core",
      "electron",
      "./errors",
      "zod",
      "../../core/src/main",
      "node:os"
    ])
  })

  it("allows zod and the package's own source files, and nothing else", () => {
    const importingFile = path.join(SOURCE_DIR, "client.ts")
    const verdicts = [
      "zod",
      "./errors",
      "../src/errors",
      "node:fs",
      "fs",
      "ws",
      "electron",
      "zod/mini",
      "@kuroko/core",
      "../../core/src/main"
    ].map((specifier) => [specifier, isAllowed(specifier, importingFile)])

    expect(verdicts).toEqual([
      ["zod", true],
      ["./errors", true],
      ["../src/errors", true],
      ["node:fs", false],
      ["fs", false],
      ["ws", false],
      ["electron", false],
      ["zod/mini", false],
      ["@kuroko/core", false],
      ["../../core/src/main", false]
    ])
  })
})

describe("the protocol package's source", () => {
  it("imports only zod and its own files", () => {
    const files = sourceFiles()
    const offences = files.flatMap((file) =>
      importSpecifiers(fs.readFileSync(file, "utf8"))
        .filter((specifier) => !isAllowed(specifier, file))
        .map((specifier) => `${path.relative(SOURCE_DIR, file)} imports ${specifier}`)
    )

    expect(files.map((file) => path.relative(SOURCE_DIR, file))).toContain("index.ts")
    expect(offences).toEqual([])
  })
})
