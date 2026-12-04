import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { onTestFinished } from "vitest"
import type { Db } from "../../src/store/database"

/** Makes a folder under the system's temporary directory and removes it when the current test finishes. */
export function tempDir(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "kuroko-store-"))
  onTestFinished(() => fs.rmSync(dir, { recursive: true, force: true }))
  return dir
}

/** Closes the database when the current test finishes. */
export function closing(db: Db): Db {
  onTestFinished(() => db.close())
  return db
}

/** Returns what the function throws, or undefined when it returns normally. */
export function thrownBy(fn: () => unknown): unknown {
  try {
    fn()
  } catch (err) {
    return err
  }
  return undefined
}

/** The permission bits as octal digits, such as "600". */
export function fileMode(file: string): string {
  return (fs.statSync(file).mode & 0o777).toString(8)
}
