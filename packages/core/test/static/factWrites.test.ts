import fs from "node:fs"
import path from "node:path"
import { expect, test } from "vitest"

const SOURCE = path.resolve(import.meta.dirname, "../../src")
// A REPLACE deletes the row in its way and stores the new one in its place, and the table's rule on updates never sees it.
// The writer's tests show a REPLACE in its own two inserts only: this test reads every file, for a statement written anywhere else.
const REPLACES = /\bREPLACE\s+INTO\s+fact(_claim)?\b/i

/** The core's source files that hold a match of the pattern, by their paths from the source folder. */
function holding(files: readonly string[], pattern: RegExp): string[] {
  return files.filter((file) => pattern.test(fs.readFileSync(file, "utf8"))).map((file) => path.relative(SOURCE, file))
}

test("no statement in the core replaces a row of the facts or of their evidence: a version is retracted, never rewritten", () => {
  const files = fs
    .readdirSync(SOURCE, { recursive: true, withFileTypes: true })
    .filter((entry) => entry.isFile() && entry.name.endsWith(".ts"))
    .map((entry) => path.join(entry.parentPath, entry.name))

  expect(files.length).toBeGreaterThan(100)
  expect(holding(files, REPLACES)).toEqual([])
  // The writer's own statements are among what was read, so the files were searched and not only counted.
  expect(holding(files, /\bINSERT\s+INTO\s+fact(_claim)?\b/i)).toContain("store/facts.ts")
  expect(REPLACES.test("INSERT OR REPLACE INTO fact (episode_id, subject_id) VALUES (?, ?)")).toBe(true)
  expect(REPLACES.test("REPLACE INTO fact_claim (fact_id, claim_id, role) VALUES (?, ?, ?)")).toBe(true)
  // The one statement of that kind the core holds is the newest version of an object, which is another table's.
  expect(REPLACES.test("INSERT OR REPLACE INTO object_head (account_id, source, object_id) VALUES (?, ?, ?)")).toBe(false)
})
