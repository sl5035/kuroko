import { execFileSync } from "node:child_process"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { fileURLToPath } from "node:url"
import { describe, expect, it, onTestFinished } from "vitest"

const APP_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..")
/** The list inside the app's folder, where scripts/i18n.mjs writes it. */
const LIST = path.join("src", "shared", "i18n", "locales", "en.json")

function listIn(appFolder: string): unknown {
  return JSON.parse(fs.readFileSync(path.join(appFolder, LIST), "utf8"))
}

// The tests that hold a text to the list read the file, which the script writes only when someone runs it: a list left
// from before a change would still hold a text that the source no longer passes to t() as it is written.
describe("the list the interface keeps for translation", () => {
  it("is the one scripts/i18n.mjs writes from the source as it is now", () => {
    const scratch = fs.mkdtempSync(path.join(os.tmpdir(), "kuroko-list-"))
    onTestFinished(() => fs.rmSync(scratch, { recursive: true, force: true }))
    // The script writes the list into the source it reads, so it runs on a copy, which holds no list until it writes one.
    fs.cpSync(path.join(APP_ROOT, "src"), path.join(scratch, "src"), { recursive: true })
    fs.cpSync(path.join(APP_ROOT, "scripts"), path.join(scratch, "scripts"), { recursive: true })
    fs.rmSync(path.join(scratch, LIST))
    execFileSync(process.execPath, [path.join(scratch, "scripts", "i18n.mjs"), "extract"])

    expect(listIn(APP_ROOT)).toEqual(listIn(scratch))
  })
})
