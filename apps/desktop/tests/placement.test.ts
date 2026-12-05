import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { describe, expect, it } from "vitest"
import { PlacementStore } from "../src/main/windows/placement"

function tempFile(): string {
  return path.join(fs.mkdtempSync(path.join(os.tmpdir(), "kuroko-placement-")), "window-position.json")
}

describe("toolbar placement file", () => {
  it("round-trips a position, readable only by the user", () => {
    const file = tempFile()
    const store = new PlacementStore(file)
    expect(store.load()).toBeNull()
    store.save({ x: 2400.4, y: -120 })
    expect(new PlacementStore(file).load()).toEqual({ x: 2400, y: -120 })
    expect(fs.statSync(file).mode & 0o777).toBe(0o600)
  })

  it("ignores a damaged or nonsensical file", () => {
    const file = tempFile()
    for (const content of ["{not json", "null", '{"x":"10","y":20}', '{"x":1e9,"y":0}']) {
      fs.writeFileSync(file, content)
      expect(new PlacementStore(file).load()).toBeNull()
    }
  })
})
