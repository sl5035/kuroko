import path from "node:path"
import ts from "typescript"
import { describe, expect, it } from "vitest"
import { interfaceSource, shellSource, type SourceFile } from "./shellSource"

/** What the app's aliases stand for, inside the app. */
const ALIASES: ReadonlyArray<[prefix: string, folder: string]> = [
  ["@shared/", "src/shared/"],
  ["@/", "src/renderer/"]
]
/** The folders of the app that hold its tests: the scripted providers of the end-to-end tests are in one. */
const TEST_FOLDERS = /^(e2e|tests)(\/|$)/

/** Every module a file names: in an import or an export, in an import() expression or type, and in a require(). */
function modulesNamed({ name, text }: SourceFile): string[] {
  const found: string[] = []
  const visit = (node: ts.Node): void => {
    if (
      (ts.isImportDeclaration(node) || ts.isExportDeclaration(node)) &&
      node.moduleSpecifier &&
      ts.isStringLiteralLike(node.moduleSpecifier)
    ) {
      found.push(node.moduleSpecifier.text)
    } else if (ts.isCallExpression(node)) {
      const loads =
        node.expression.kind === ts.SyntaxKind.ImportKeyword || (ts.isIdentifier(node.expression) && node.expression.text === "require")
      const [first] = node.arguments
      if (loads && first !== undefined && ts.isStringLiteralLike(first)) found.push(first.text)
    } else if (ts.isImportTypeNode(node) && ts.isLiteralTypeNode(node.argument) && ts.isStringLiteralLike(node.argument.literal)) {
      found.push(node.argument.literal.text)
    }
    ts.forEachChild(node, visit)
  }
  visit(ts.createSourceFile(name, text, ts.ScriptTarget.Latest))
  return found
}

/** Where in the app a module that a file names lies, or null for a package. */
function placeOf(file: string, module: string): string | null {
  const alias = ALIASES.find(([prefix]) => module.startsWith(prefix))
  if (alias) return path.posix.normalize(`${alias[1]}${module.slice(alias[0].length)}`)
  return module.startsWith(".") ? path.posix.normalize(path.posix.join(path.posix.dirname(file), module)) : null
}

/** The modules a file names that lie in one of the app's test folders. */
function testCodeNamed(file: SourceFile): string[] {
  return modulesNamed(file).filter((module) => TEST_FOLDERS.test(placeOf(file.name, module) ?? ""))
}

// Nothing the app runs may load code of its tests: the scripted providers would ship with it, and their servers.
describe("the app's source", () => {
  it("would be caught naming a test's code, however it named it", () => {
    const reaching = [
      `import { scriptedSttServer } from "../../../e2e/support/sttServer"`,
      `import { scriptedModelServer } from "../../../e2e/support/modelServer"`,
      `import type { ScriptedSttServer } from "../../../e2e/support/sttServer"`,
      `export * from "../../../e2e/support"`,
      `void import("../../../e2e/support/sttServer")`,
      `type Server = import("../../../e2e/support/sttServer").ScriptedSttServer`,
      `const support = require("../../../e2e/support/sttServer")`,
      `import { test } from "@shared/../../e2e/support"`,
      `import { ManualTimers } from "@/../../tests/manualTimers"`
    ]
    const staying = [
      `import { t } from "@shared/i18n"`,
      `import fs from "node:fs"`,
      `import { captureNotice } from "./notices"`,
      `void import("ws")`
    ]
    for (const line of reaching) expect(testCodeNamed({ name: "src/main/meeting/controller.ts", text: line }), line).toHaveLength(1)
    for (const line of staying) expect(testCodeNamed({ name: "src/main/meeting/controller.ts", text: line }), line).toEqual([])
    expect(
      testCodeNamed({ name: "src/renderer/windows/PanelWindow.tsx", text: `import { stt } from "../../../e2e/support/sttServer"` })
    ).toHaveLength(1)
  })

  it("names no code of the end-to-end tests or of the unit tests", () => {
    const files = [...shellSource(), ...interfaceSource()]
    expect(files.length).toBeGreaterThan(50)
    expect(files.flatMap((file) => testCodeNamed(file).map((module) => `${file.name}: ${module}`))).toEqual([])
  })
})
