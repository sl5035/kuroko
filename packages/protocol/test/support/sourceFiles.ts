import fs from "node:fs"
import path from "node:path"
import { fileURLToPath } from "node:url"

export const SOURCE_DIR = fileURLToPath(new URL("../../src", import.meta.url))

/** The absolute path of every TypeScript file the package ships. */
export function sourceFiles(): string[] {
  return fs
    .readdirSync(SOURCE_DIR, { recursive: true, encoding: "utf8" })
    .filter((name) => name.endsWith(".ts"))
    .map((name) => path.join(SOURCE_DIR, name))
    .sort()
}
