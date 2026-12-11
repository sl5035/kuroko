import fs from "node:fs"
import path from "node:path"
import ts from "typescript"
import { describe, expect, test } from "vitest"

const SOURCE = path.resolve(import.meta.dirname, "../../src")

/** The relative modules a file's text loads as it loads: every import and export-from but those of types alone. */
function valueImports(sourceText: string): string[] {
  return ts.createSourceFile("module.ts", sourceText, ts.ScriptTarget.Latest).statements.flatMap((statement) => {
    const specifier = loadedBy(statement)
    return specifier !== undefined && specifier.startsWith(".") ? [specifier] : []
  })
}

function loadedBy(statement: ts.Statement): string | undefined {
  if (ts.isImportDeclaration(statement)) {
    const clause = statement.importClause
    const named = clause?.namedBindings
    if (clause?.isTypeOnly === true) return undefined
    if (clause?.name === undefined && named !== undefined && ts.isNamedImports(named) && named.elements.every((each) => each.isTypeOnly)) {
      return undefined
    }
    return ts.isStringLiteral(statement.moduleSpecifier) ? statement.moduleSpecifier.text : undefined
  }
  if (!ts.isExportDeclaration(statement) || statement.moduleSpecifier === undefined || statement.isTypeOnly) return undefined
  const named = statement.exportClause
  if (named !== undefined && ts.isNamedExports(named) && named.elements.every((each) => each.isTypeOnly)) return undefined
  return ts.isStringLiteral(statement.moduleSpecifier) ? statement.moduleSpecifier.text : undefined
}

/** Each of the core's source files, by its path from the source folder, with the files it loads a value from. */
function importGraph(): Map<string, string[]> {
  const files = fs
    .readdirSync(SOURCE, { recursive: true, withFileTypes: true })
    .filter((entry) => entry.isFile() && entry.name.endsWith(".ts"))
    .map((entry) => path.relative(SOURCE, path.join(entry.parentPath, entry.name)))
  const known = new Set(files)
  return new Map(
    files.map((file) => [
      file,
      valueImports(fs.readFileSync(path.join(SOURCE, file), "utf8")).flatMap((specifier) => {
        const target = path.join(path.dirname(file), specifier)
        return [`${target}.ts`, path.join(target, "index.ts")].filter((candidate) => known.has(candidate)).slice(0, 1)
      })
    ])
  )
}

/** Every ring a walk of the graph closes, each from the file it was entered at back to that file. */
function rings(graph: ReadonlyMap<string, readonly string[]>): string[][] {
  const found: string[][] = []
  const done = new Set<string>()
  const walk = (file: string, trail: readonly string[]): void => {
    if (trail.includes(file)) {
      found.push([...trail.slice(trail.indexOf(file)), file])
      return
    }
    if (done.has(file)) return
    for (const next of graph.get(file) ?? []) walk(next, [...trail, file])
    done.add(file)
  }
  for (const file of [...graph.keys()].sort()) walk(file, [])
  return found
}

describe("the core's source", () => {
  test("holds no ring of files that load values from each other: the one that loads second would read the other's exports unset", () => {
    const graph = importGraph()

    expect(graph.size).toBeGreaterThan(100)
    // A file the answer path loads, so the imports were read and not only the files counted.
    expect(graph.get("answer/fastPath.ts")).toContain("store/chunks.ts")
    expect(rings(graph)).toEqual([])
  })
})

describe("the reading of imports", () => {
  test("takes every import and export-from of a value, and leaves those of types alone and those of packages", () => {
    const sourceText = [
      'import { z } from "zod"',
      'import { readChunk } from "../store/chunks"',
      'import { type Clock, monotonic } from "../platform/clock"',
      'import type { Db } from "../store/database"',
      'import { type Logger } from "../platform/logger"',
      'import "./sideEffect"',
      'export { cutFromLive } from "./live"',
      'export type { ChunkRow } from "../store/chunks"',
      'export { type Excerpt } from "./evidence"',
      'export * from "./everything"'
    ].join("\n")

    expect(valueImports(sourceText)).toEqual(["../store/chunks", "../platform/clock", "./sideEffect", "./live", "./everything"])
  })

  test("finds a ring of two files and one of three, and none in a file that only loads into a ring", () => {
    const graph = new Map([
      ["a.ts", ["b.ts"]],
      ["b.ts", ["a.ts"]],
      ["c.ts", ["d.ts"]],
      ["d.ts", ["e.ts"]],
      ["e.ts", ["c.ts"]],
      ["f.ts", ["a.ts", "c.ts"]]
    ])

    expect(rings(graph)).toEqual([
      ["a.ts", "b.ts", "a.ts"],
      ["c.ts", "d.ts", "e.ts", "c.ts"]
    ])
  })
})
