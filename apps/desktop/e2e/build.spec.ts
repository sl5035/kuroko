import { expect, test } from "@playwright/test"
import fs from "node:fs"
import { builtinModules } from "node:module"
import path from "node:path"

const BUILT_CORE = path.resolve(__dirname, "../out/main/core.js")

// `pnpm e2e` builds the app before it runs these tests, so out/ holds the very files the app under test starts from.
test("the core's process is built into one file beside the shell's, with none of the core's test doubles in it", () => {
  const built = fs.readFileSync(BUILT_CORE, "utf8")
  // The bundler marks where each source file begins, with the file's path from the app's folder.
  const sources = [...built.matchAll(/^\/\/#region (.+)$/gm)].map(([, file]) => file)
  const loaded = [...built.matchAll(/\b(?:require|import)\(\s*["'`]([^"'`]+)["'`]\s*\)/g)].map(([, name]) => name)

  expect(sources).toContain("../../packages/core/src/bin/core.ts")
  expect(sources).toContain("../../packages/core/src/main.ts")
  expect(sources.filter((file) => file.includes("/core/src/testing/"))).toEqual([])
  // One file: it loads Node's own modules and nothing else, neither a library nor another file of the build.
  expect(loaded).toContain("node:sqlite")
  expect([...new Set(loaded)].filter((name) => !name.startsWith("node:") && !builtinModules.includes(name))).toEqual([])
})
