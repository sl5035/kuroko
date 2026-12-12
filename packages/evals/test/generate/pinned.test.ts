import { createHash } from "node:crypto"
import { expect, test } from "vitest"
import { generateWorld } from "../../src/generate/world"
import { workspaceFiles } from "../../src/workspaces/emit"

// What the one-project generator wrote for this seed when it was brought in; sets already made depend on it staying so.
const PINNED = { seed: 101, sha256: "8659c4396bef642e1d295fa3dd9ac507c4c13c5616f69cdbfb07228d17c50a40" }

test("the one-project generator still writes the same files for a seed", () => {
  const files = workspaceFiles(generateWorld(PINNED.seed))
  const hash = createHash("sha256")
  for (const name of Object.keys(files).sort()) hash.update(`${name}\n${files[name] ?? ""}\n`)
  expect(hash.digest("hex")).toBe(PINNED.sha256)
})
