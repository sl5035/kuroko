import { SECRET_NAMES, type SecretName } from "@kuroko/protocol"
import { describe, expect, it } from "vitest"
import { heldKeys, holdsKeyFor, KEY_GROUPS, typedKey } from "../src/renderer/lib/keys"

/** What the core answers when it holds a key under each of these names and under no other. */
function statusWith(...held: SecretName[]) {
  return { secrets: SECRET_NAMES.map((name) => ({ name, set: held.includes(name) })) }
}

describe("the keys the settings window lists", () => {
  it("are one for each name the protocol has, in the protocol's order", () => {
    expect(KEY_GROUPS.flatMap(({ kinds }) => kinds.map(({ name }) => name))).toEqual(SECRET_NAMES)
  })

  it("are grouped by what a key is for: the models that answer first, then speech-to-text", () => {
    expect(
      KEY_GROUPS.map(({ purpose, label, kinds }) => `${purpose} as ${label}: ${kinds.map(({ provider }) => provider).join(", ")}`)
    ).toEqual(["answers as Answers: OpenAI, Anthropic", "speech as Speech-to-text: AssemblyAI, Deepgram"])
  })

  it("say of each group what Kuroko needs its keys for", () => {
    expect(KEY_GROUPS.map(({ about }) => about)).toEqual([
      "Kuroko needs one of these keys to answer, except a plain question about one issue, which it answers from the record. Search by meaning needs OpenAI's.",
      "Kuroko needs one of these keys to listen to a meeting."
    ])
  })

  it("say under each provider what to switch on there, or that nothing has to be", () => {
    const data = new Map(KEY_GROUPS.flatMap(({ kinds }) => kinds.map((kind) => [kind.name, kind.data])))

    expect(data.get("assemblyai.apiKey")).toMatch(/^Opt out of model training in your AssemblyAI account/)
    for (const name of ["openai.apiKey", "anthropic.apiKey", "deepgram.apiKey"] as const) {
      expect(data.get(name)).toMatch(/^Nothing to switch on: /)
    }
  })
})

describe("the keys the core says it holds", () => {
  it("are not known until the core has said", () => {
    expect(heldKeys(null)).toBeNull()
    expect(holdsKeyFor("answers", null)).toBeNull()
    expect(holdsKeyFor("speech", null)).toBeNull()
  })

  it("are the names it says a key is set under, and no other", () => {
    expect([...(heldKeys(statusWith()) ?? ["not said"])]).toEqual([])
    expect([...(heldKeys(statusWith("deepgram.apiKey", "openai.apiKey")) ?? [])]).toEqual(["openai.apiKey", "deepgram.apiKey"])
  })

  it.each<[SecretName]>([["openai.apiKey"], ["anthropic.apiKey"]])("serve answers once %s is among them", (name) => {
    expect(holdsKeyFor("answers", heldKeys(statusWith(name)))).toBe(true)
    expect(holdsKeyFor("speech", heldKeys(statusWith(name)))).toBe(false)
  })

  it.each<[SecretName]>([["assemblyai.apiKey"], ["deepgram.apiKey"]])("serve speech-to-text once %s is among them", (name) => {
    expect(holdsKeyFor("speech", heldKeys(statusWith(name)))).toBe(true)
    expect(holdsKeyFor("answers", heldKeys(statusWith(name)))).toBe(false)
  })

  it("serve nothing when none is set", () => {
    expect(holdsKeyFor("answers", heldKeys(statusWith()))).toBe(false)
    expect(holdsKeyFor("speech", heldKeys(statusWith()))).toBe(false)
  })
})

describe("a key as it was typed", () => {
  it("loses the blanks and the line break a paste brings around it, and nothing of its own", () => {
    expect(typedKey("  sk-made-up key\twith blanks inside \n")).toBe("sk-made-up key\twith blanks inside")
    expect(typedKey(" \n\t")).toBe("")
  })
})
