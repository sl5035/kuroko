import ts from "typescript"
import { describe, expect, it } from "vitest"
import { interfaceSource, type SourceFile } from "./shellSource"

/** The attributes whose text a user reads or hears: a name, a tip, a field's hint, a picture's words. */
const READ_ATTRIBUTES = new Set(["aria-label", "title", "placeholder", "label", "alt"])
const LETTER = /\p{L}/u

/** The text of a string written as it is, when it holds a letter; else null. */
function lettered(node: ts.Node | undefined): string | null {
  if (node === undefined || !(ts.isStringLiteral(node) || ts.isNoSubstitutionTemplateLiteral(node))) return null
  return LETTER.test(node.text) ? node.text : null
}

/**
 * The texts a component writes as they are, each by its file: JSX text with a letter, a string given to an attribute a user
 * reads, and a string written in braces as a child.
 */
function writtenTexts({ name, text }: SourceFile): string[] {
  const file = ts.createSourceFile(name, text, ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX)
  const found: string[] = []
  const visit = (node: ts.Node): void => {
    let written: string | null = null
    if (ts.isJsxText(node)) written = LETTER.test(node.text) ? node.text.trim() : null
    else if (ts.isJsxAttribute(node) && READ_ATTRIBUTES.has(node.name.getText(file)) && node.initializer) {
      written = lettered(ts.isJsxExpression(node.initializer) ? node.initializer.expression : node.initializer)
    } else if (ts.isJsxExpression(node) && (ts.isJsxElement(node.parent) || ts.isJsxFragment(node.parent))) {
      written = lettered(node.expression)
    }
    if (written !== null) found.push(`${name}: ${written}`)
    ts.forEachChild(node, visit)
  }
  visit(file)
  return found
}

describe("the text a window shows", () => {
  // A sentence written straight into a component is in no list a translation can replace, and no test of words reads it.
  it("is all passed to t(): no component writes a text a user reads as it is", () => {
    const components = interfaceSource().filter(({ name }) => name.endsWith(".tsx"))
    expect(components.length).toBeGreaterThan(0)
    expect(components.flatMap(writtenTexts)).toEqual([])
  })

  it("is read in each form a component could write it in as it is, and not where it goes through t()", () => {
    const madeUp: SourceFile = {
      name: "src/renderer/windows/MadeUp.tsx",
      text: `export function MadeUp() {
  return (
    <div>
      <p>Hello</p>
      <i title="Plain" />
      <input placeholder={"Typed"} />
      <b>{"Braced"}</b>
      <p>{t("Fine")}</p>{" "}
    </div>
  )
}
`
    }
    expect(writtenTexts(madeUp)).toEqual([
      "src/renderer/windows/MadeUp.tsx: Hello",
      "src/renderer/windows/MadeUp.tsx: Plain",
      "src/renderer/windows/MadeUp.tsx: Typed",
      "src/renderer/windows/MadeUp.tsx: Braced"
    ])
  })
})
