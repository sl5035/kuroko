import { parseAst } from "vite"

/** What the walk below reads of a node of parsed code. */
interface ParsedNode {
  type?: unknown
  value?: unknown
  name?: unknown
  callee?: ParsedNode
  source?: ParsedNode
  arguments?: ParsedNode[]
  expressions?: unknown[]
  quasis?: Array<{ value?: { cooked?: unknown } }>
}

/**
 * Every module the code loads by a name written out, as require() or import() is handed it. The code is parsed, not searched:
 * pdf.js writes such a call into a string for a window's worker, and unpdf shows one in a comment.
 */
export function modulesLoaded(code: string): string[] {
  const loaded: string[] = []
  const visit = (value: unknown): void => {
    if (typeof value !== "object" || value === null) return
    const node = value as ParsedNode
    const required = node.type === "CallExpression" && node.callee?.type === "Identifier" && node.callee.name === "require"
    const name = writtenOut(node.type === "ImportExpression" ? node.source : required ? node.arguments?.[0] : undefined)
    if (name !== undefined) loaded.push(name)
    for (const child of Object.values(node)) visit(child)
  }
  visit(parseAst(code))
  return loaded
}

/** What a string written out in the code says, with nothing in it worked out as the code runs; undefined for anything else. */
function writtenOut(node: ParsedNode | undefined): string | undefined {
  if (node?.type === "Literal" && typeof node.value === "string") return node.value
  const cooked = node?.quasis?.[0]?.value?.cooked
  return node?.type === "TemplateLiteral" && node.expressions?.length === 0 && typeof cooked === "string" ? cooked : undefined
}
