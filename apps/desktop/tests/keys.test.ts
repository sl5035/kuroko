import { SECRET_NAMES } from "@kuroko/protocol"
import { describe, expect, it } from "vitest"
import { KEY_KINDS, typedKey } from "../src/renderer/lib/keys"

describe("the keys the settings window lists", () => {
  it("are one for each name the protocol has, in the protocol's order", () => {
    expect(KEY_KINDS.map(({ name }) => name)).toEqual(SECRET_NAMES)
  })

  it("each say whose the key is and what Kuroko uses it for", () => {
    expect(KEY_KINDS.map(({ provider, use }) => `${provider}: ${use}`)).toEqual([
      "OpenAI: Answers, and search by meaning",
      "Anthropic: Answers",
      "AssemblyAI: Speech-to-text",
      "Deepgram: Speech-to-text"
    ])
  })
})

describe("a key as it was typed", () => {
  it("loses the blanks and the line break a paste brings around it, and nothing of its own", () => {
    expect(typedKey("  sk-made-up key\twith blanks inside \n")).toBe("sk-made-up key\twith blanks inside")
    expect(typedKey(" \n\t")).toBe("")
  })
})
