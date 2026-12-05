import { expect, it } from "vitest"
import { PROTOCOL_VERSION } from "../src/version"

// Version 1 had no process id in what a core answers to hello, and neither the settings' methods nor the keys'. Version 2 had no meeting
// session, meetings, answers or usage, nor their settings or what health says of them, and its search said only that vector search was off.
it("speaks protocol version 3", () => {
  expect(PROTOCOL_VERSION).toBe(3)
})
