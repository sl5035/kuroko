import { expect, it } from "vitest"
import { PROTOCOL_VERSION } from "../src/version"

// Version 1 had no process id in what a core answers to hello, and neither the settings' methods nor the keys'.
it("speaks protocol version 2", () => {
  expect(PROTOCOL_VERSION).toBe(2)
})
