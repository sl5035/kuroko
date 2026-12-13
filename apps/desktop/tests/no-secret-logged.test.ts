import ts from "typescript"
import { describe, expect, it } from "vitest"
import type { InvokeChannel } from "../src/shared/ipc"
import { interfaceSource, type SourceFile } from "./shellSource"

/** The requests on which a window hands the shell a secret. */
const SECRET_CHANNELS: InvokeChannel[] = ["vault:set", "sources:connect", "sources:replace-credential", "google:connect"]

/** Whether a secret is typed into a field of the file's, or handed to the shell from it. */
function holdsSecret({ text }: SourceFile): boolean {
  const asked = [...text.matchAll(/\binvoke\(\s*"([^"]+)"/g)].map(([, channel]) => channel)
  return text.includes('type="password"') || SECRET_CHANNELS.some((channel) => asked.includes(channel))
}

/**
 * The calls in a file that reach the shell's log with anything but words written out, each as the file has it. A window
 * reaches the log through `log`, through the request that lies under it, and through its console.
 */
function linesWithData({ name, text }: SourceFile): string[] {
  const file = ts.createSourceFile(name, text, ts.ScriptTarget.Latest)
  const found: string[] = []
  const visit = (node: ts.Node): void => {
    if (ts.isCallExpression(node)) {
      const callee = node.expression.getText(file)
      const [first] = node.arguments
      const requested = first !== undefined && ts.isStringLiteral(first) && first.text === "app:log"
      const words = callee === "log" && node.arguments.length === 3 && node.arguments.every(ts.isStringLiteral)
      if ((callee === "log" || requested || /\bconsole\./.test(callee)) && !words) found.push(node.getText(file))
    }
    ts.forEachChild(node, visit)
  }
  visit(file)
  return found
}

// The shell writes a window's line into its log with whatever the line brings, and cuts short only what is shaped like
// a model's key. So where a secret is typed or sent, a line is a level, a scope and a message, each written out.
describe("a file of the interface in which a secret is typed or sent", () => {
  const files = interfaceSource().filter(holdsSecret)

  it("is the form of a key, in Settings or in the setup guide, the forms of a source's credential, or the form of Google's client", () => {
    const names = files.map(({ name }) => name).sort()

    expect(names).toEqual([
      "src/renderer/windows/SettingsKeys.tsx",
      "src/renderer/windows/SettingsSourceCredential.tsx",
      "src/renderer/windows/SettingsSourceGoogle.tsx",
      "src/renderer/windows/SetupKeys.tsx"
    ])
  })

  it("logs a level, a scope and a message, each written out, and nothing of what it holds", () => {
    expect(files.flatMap(linesWithData)).toEqual([])
  })

  it.each([
    ["what was typed", 'log("error", "settings", "source request not carried", { secrets })'],
    ["what the request failed with", 'log("error", "settings", "source request not carried", plainError(err))'],
    ["words put together from what was typed", 'log("error", "settings", `not carried: ${secrets.token}`)'],
    [
      "what was typed, on the request under `log`",
      'api.invoke("app:log", { level: "error", scope: "settings", message: "", data: secrets })'
    ],
    ["what was typed, on the window's console", "console.error(secrets.token)"]
  ])("would be found to log %s", (_what, line) => {
    expect(linesWithData({ name: "Form.tsx", text: line })).toEqual([line])
  })

  it("would pass with a line of words alone", () => {
    expect(linesWithData({ name: "Form.tsx", text: 'log("error", "settings", "source request not carried")' })).toEqual([])
  })
})
