import fs from "node:fs"
import path from "node:path"
import { fileURLToPath } from "node:url"

const APP_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..")

export interface SourceFile {
  /** Its path inside the app. */
  name: string
  text: string
}

/** The interface's folders: what the windows on screen draw, and what captures audio in a window of its own. */
const INTERFACE = [path.join("src", "renderer"), path.join("src", "capture")]

/** The code that runs in the main process and in the preload: everything under src/ but the interface. */
export function shellSource(folder = path.join(APP_ROOT, "src")): SourceFile[] {
  return fs.readdirSync(folder, { withFileTypes: true }).flatMap((entry): SourceFile[] => {
    const file = path.join(folder, entry.name)
    const name = path.relative(APP_ROOT, file)
    if (entry.isDirectory()) return INTERFACE.includes(name) ? [] : shellSource(file)
    return /\.ts$/.test(entry.name) ? [{ name, text: fs.readFileSync(file, "utf8") }] : []
  })
}

/** The code a window runs besides what it shares with the shell: everything under src/renderer and src/capture. */
export function interfaceSource(): SourceFile[] {
  return INTERFACE.flatMap((folder) => sourceUnder(path.join(APP_ROOT, folder)))
}

function sourceUnder(folder: string): SourceFile[] {
  return fs.readdirSync(folder, { withFileTypes: true }).flatMap((entry): SourceFile[] => {
    const file = path.join(folder, entry.name)
    if (entry.isDirectory()) return sourceUnder(file)
    return /\.tsx?$/.test(entry.name) ? [{ name: path.relative(APP_ROOT, file), text: fs.readFileSync(file, "utf8") }] : []
  })
}
