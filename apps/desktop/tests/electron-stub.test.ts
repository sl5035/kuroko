import * as electron from "electron"
import { describe, expect, it } from "vitest"
import * as stub from "./electronStub"

describe("electron in tests", () => {
  // The real package would fetch Electron's binary on a machine that does not have it yet.
  it("is the stand-in, never the real package", () => {
    expect(Object.is(electron, stub)).toBe(true)
  })
})
