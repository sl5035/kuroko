import fs from "node:fs"
import { describe, expect, onTestFinished, test } from "vitest"
import type { TestCore } from "../../src/testing/index"
import { ownTestCore } from "./support"

describe("ownTestCore", () => {
  // A test whose time runs out while its core starts ends as this one does: with the start still going on.
  test("stops the core and removes its folder when its test finishes while the core is still starting", () => {
    const starting: Promise<TestCore>[] = []
    // Registered first, so that it runs last: after everything the helper has registered for the end of the test.
    onTestFinished(async () => {
      for (const testCore of await Promise.all(starting)) {
        await expect(testCore.client.call("health", {})).rejects.toMatchObject({ code: "unavailable" })
        expect(fs.existsSync(testCore.home)).toBe(false)
      }
    })

    starting.push(ownTestCore())
  })
})
