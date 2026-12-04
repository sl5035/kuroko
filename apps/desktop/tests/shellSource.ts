import fs from "node:fs"
import path from "node:path"
import { fileURLToPath } from "node:url"

const APP_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..")

export interface SourceFile {
  /** Its path inside the app. */
  name: string
  text: string
}

/** The code that runs in the main process and in the preload: everything under src/ but the interface. */
export function shellSource(folder = path.join(APP_ROOT, "src")): SourceFile[] {
  return fs.readdirSync(folder, { withFileTypes: true }).flatMap((entry): SourceFile[] => {
    const file = path.join(folder, entry.name)
    const name = path.relative(APP_ROOT, file)
    if (entry.isDirectory()) return name === path.join("src", "renderer") ? [] : shellSource(file)
    return /\.ts$/.test(entry.name) ? [{ name, text: fs.readFileSync(file, "utf8") }] : []
  })
}
