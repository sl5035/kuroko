import { expect, it } from "vitest"
import { PROTOCOL_VERSION } from "../src/version"

it("speaks protocol version 1", () => {
  expect(PROTOCOL_VERSION).toBe(1)
})
