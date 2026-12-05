import { expect, it } from "vitest"
import { PROTOCOL_VERSION } from "../src/version"

// Version 2 had no meeting session and no meetings, and neither the speech-to-text settings nor what health says of them.
it("speaks protocol version 3", () => {
  expect(PROTOCOL_VERSION).toBe(3)
})
