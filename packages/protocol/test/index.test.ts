import path from "node:path"
import { pathToFileURL } from "node:url"
import { expect, it } from "vitest"
import * as index from "../src/index"
import { sourceFiles } from "./support/sourceFiles"

it("re-exports everything the package's modules export", async () => {
  const modules = sourceFiles().filter((file) => path.basename(file) !== "index.ts")
  const exported = new Set<string>()
  for (const file of modules) {
    const module: Record<string, unknown> = await import(pathToFileURL(file).href)
    for (const name of Object.keys(module)) exported.add(name)
  }

  expect(modules.length).toBeGreaterThan(0)
  expect(Object.keys(index).sort()).toEqual([...exported].sort())
})
