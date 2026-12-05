import { expect, test } from "@playwright/test"
import fs from "node:fs"
import { builtinModules } from "node:module"
import path from "node:path"

const BUILT_CORE = path.resolve(__dirname, "../out/main/core.js")
const BUILT_INTERFACE = path.resolve(__dirname, "../out/renderer")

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

test("the capture page is built beside the interface's own, with its script and the worklet that script loads", () => {
  const page = fs.readFileSync(path.join(BUILT_INTERFACE, "capture.html"), "utf8")
  const scripts = [...page.matchAll(/<script type="module" crossorigin src="\.\/(assets\/[^"]+\.js)">/g)].map(([, file]) => file)
  expect(scripts).toHaveLength(1)
  // Nothing is left in the page for its policy to refuse: the script is a file of the app.
  expect(page).not.toMatch(/<script(?![^>]*\bsrc=)/)

  const script = fs.readFileSync(path.join(BUILT_INTERFACE, scripts[0]), "utf8")
  // The script names the worklet by where it lies from the script itself, so the page finds it wherever the app is.
  const worklets = [...script.matchAll(/new URL\("([^"]+)", import\.meta\.url\)/g)].map(([, file]) => file)
  expect(worklets).toHaveLength(1)
  const worklet = fs.readFileSync(path.join(BUILT_INTERFACE, "assets", worklets[0]), "utf8")
  expect(worklet).toContain("registerProcessor(")
  // One file that loads no other: the audio thread is handed this script and nothing else.
  expect(worklet).not.toMatch(/^\s*import\b|\b(?:import|require)\s*\(/m)
})
