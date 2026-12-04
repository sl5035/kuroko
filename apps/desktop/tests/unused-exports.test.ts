import ts from "typescript"
import { describe, expect, it } from "vitest"
import { interfaceSource, shellSource } from "./shellSource"

/** Every identifier in a file, wherever it stands. A word in a string or a comment is not one. */
function identifiers(file: ts.SourceFile): string[] {
  const found: string[] = []
  const visit = (node: ts.Node): void => {
    if (ts.isIdentifier(node)) found.push(node.text)
    ts.forEachChild(node, visit)
  }
  visit(file)
  return found
}

/** The names a file exports where it declares them. */
function exported(file: ts.SourceFile): string[] {
  return file.statements.flatMap((statement): string[] => {
    if (!ts.canHaveModifiers(statement) || !ts.getModifiers(statement)?.some((m) => m.kind === ts.SyntaxKind.ExportKeyword)) return []
    if (ts.isVariableStatement(statement)) {
      return statement.declarationList.declarations.flatMap((declaration) =>
        ts.isIdentifier(declaration.name) ? [declaration.name.text] : []
      )
    }
    const named =
      ts.isFunctionDeclaration(statement) ||
      ts.isClassDeclaration(statement) ||
      ts.isInterfaceDeclaration(statement) ||
      ts.isTypeAliasDeclaration(statement)
    return named && statement.name ? [statement.name.text] : []
  })
}

// The interface's library has this hook before any window calls the core. The first window to use it makes the
// test below fail until this line goes, so the list cannot outlive its reason.
const AWAITING_A_WINDOW = ["src/renderer/lib/core.ts: useCoreCall"]

describe("what the app's source exports", () => {
  // Tests alone do not count as a use: code that only they reach is not part of the app.
  it("is all used by the app: no export is named only where it is declared", () => {
    const files = [...shellSource(), ...interfaceSource()].map(({ name, text }) => ts.createSourceFile(name, text, ts.ScriptTarget.Latest))
    const uses = new Map<string, number>()
    for (const file of files) for (const id of identifiers(file)) uses.set(id, (uses.get(id) ?? 0) + 1)
    const unused = files.flatMap((file) =>
      exported(file)
        .filter((id) => uses.get(id) === 1)
        .map((id) => `${file.fileName}: ${id}`)
    )
    expect(unused).toEqual(AWAITING_A_WINDOW)
  })
})
