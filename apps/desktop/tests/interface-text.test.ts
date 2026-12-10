import { spawnSync } from "node:child_process"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { fileURLToPath } from "node:url"
import ts from "typescript"
import { describe, expect, it, onTestFinished } from "vitest"
import { interfaceSource, type SourceFile } from "./shellSource"

const I18N_SCRIPT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../scripts/i18n.mjs")

/** The attributes whose text a user reads or hears: a name, a tip, a field's hint, a picture's words. */
const READ_ATTRIBUTES = new Set(["aria-label", "title", "placeholder", "label", "alt"])
const LETTER = /\p{L}/u
// Each gives one of its two sides as its value.
const LOGICAL_OPERATORS = new Set([ts.SyntaxKind.AmpersandAmpersandToken, ts.SyntaxKind.BarBarToken, ts.SyntaxKind.QuestionQuestionToken])

/** The strings with a letter, written as they are, that an expression can give as its value. */
function lettered(node: ts.Node | undefined): string[] {
  if (node === undefined) return []
  if (ts.isStringLiteral(node) || ts.isNoSubstitutionTemplateLiteral(node)) return LETTER.test(node.text) ? [node.text] : []
  if (ts.isParenthesizedExpression(node)) return lettered(node.expression)
  if (ts.isTemplateExpression(node)) {
    return [node.head, ...node.templateSpans.map(({ literal }) => literal)].flatMap(({ text }) => (LETTER.test(text) ? [text.trim()] : []))
  }
  if (ts.isConditionalExpression(node)) return [...lettered(node.whenTrue), ...lettered(node.whenFalse)]
  if (ts.isBinaryExpression(node) && LOGICAL_OPERATORS.has(node.operatorToken.kind)) {
    return [...lettered(node.left), ...lettered(node.right)]
  }
  return []
}

/**
 * The texts a component writes as they are, each by its file: JSX text with a letter, a string given to an attribute a user
 * reads, and a string written in braces as a child.
 */
function writtenTexts({ name, text }: SourceFile): string[] {
  const file = ts.createSourceFile(name, text, ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX)
  const found: string[] = []
  const visit = (node: ts.Node): void => {
    let written: string[] = []
    if (ts.isJsxText(node)) written = LETTER.test(node.text) ? [node.text.trim()] : []
    else if (ts.isJsxAttribute(node) && READ_ATTRIBUTES.has(node.name.getText(file)) && node.initializer) {
      written = lettered(ts.isJsxExpression(node.initializer) ? node.initializer.expression : node.initializer)
    } else if (ts.isJsxExpression(node) && (ts.isJsxElement(node.parent) || ts.isJsxFragment(node.parent))) {
      written = lettered(node.expression)
    }
    found.push(...written.map((text) => `${name}: ${text}`))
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
      <p>{shown ? "Either" : (other && "Or")}</p>
      <p>{named ?? "Unnamed"}</p>
      <p>{\`\${count} found\`}</p>{\`\${count}%\`}
      <i title={open ? "Close" : t("Open")} />
      <p>{t("Fine")}</p>{" "}
      <p>{asking ? t("Asking") : count > 1 && t("Many")}</p>
    </div>
  )
}
`
    }
    expect(writtenTexts(madeUp)).toEqual([
      "src/renderer/windows/MadeUp.tsx: Hello",
      "src/renderer/windows/MadeUp.tsx: Plain",
      "src/renderer/windows/MadeUp.tsx: Typed",
      "src/renderer/windows/MadeUp.tsx: Braced",
      "src/renderer/windows/MadeUp.tsx: Either",
      "src/renderer/windows/MadeUp.tsx: Or",
      "src/renderer/windows/MadeUp.tsx: Unnamed",
      "src/renderer/windows/MadeUp.tsx: found",
      "src/renderer/windows/MadeUp.tsx: Close"
    ])
  })
})

/** What the script's check of en.json prints on stderr and exits with, run as a process of its own. */
function i18nCheck(script: string): { status: number | null; stderr: string } {
  const { status, stderr } = spawnSync(process.execPath, [script, "check"], { encoding: "utf8" })
  return { status, stderr }
}

describe("the list the interface keeps for translation", () => {
  // The tests of each helper's words read en.json, so a text that lost its t() would pass them until the list was written again.
  it("is what the extract script writes from the source as it is", () => {
    expect(i18nCheck(I18N_SCRIPT)).toEqual({ status: 0, stderr: "" })
  })

  it("is found out of date by the script's check, which names a text it lacks and one it holds that no t() passes", () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "kuroko-i18n-"))
    onTestFinished(() => fs.rmSync(root, { recursive: true, force: true }))
    const files = {
      "scripts/i18n.mjs": fs.readFileSync(I18N_SCRIPT, "utf8"),
      "src/shared/types.ts": "",
      "src/renderer/MadeUp.tsx": `export const MadeUp = () => <p>{t("Passed")}</p>\n`,
      "src/shared/i18n/locales/en.json": `${JSON.stringify(["Not passed"], null, 1)}\n`
    }
    for (const [name, text] of Object.entries(files)) {
      fs.mkdirSync(path.dirname(path.join(root, name)), { recursive: true })
      fs.writeFileSync(path.join(root, name), text)
    }

    expect(i18nCheck(path.join(root, "scripts/i18n.mjs"))).toEqual({
      status: 1,
      stderr: `en.json is not what extract writes: it lacks ["Passed"], and holds ["Not passed"] that no t() passes\n`
    })
  })
})
