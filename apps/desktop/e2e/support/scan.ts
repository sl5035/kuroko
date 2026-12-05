import fs from "node:fs"
import path from "node:path"
import { redact } from "../../src/main/services/logger"

/**
 * The files under a folder that hold a key anywhere in them, whatever kind of file they are. A key of a shape the
 * shell's logger cuts short is refused: its log could have been handed such a key and still not be found to hold it.
 */
export function filesHolding(folder: string, key: string): string[] {
  if (redact(key) !== key) throw new Error(`the shell's logger cuts ${key} short, so its log cannot be searched for it`)
  return fs.readdirSync(folder, { withFileTypes: true }).flatMap((entry): string[] => {
    const file = path.join(folder, entry.name)
    if (entry.isDirectory()) return filesHolding(file, key)
    return entry.isFile() && fs.readFileSync(file).includes(key) ? [file] : []
  })
}
