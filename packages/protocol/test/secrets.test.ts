import { expect, expectTypeOf, it } from "vitest"
import { METHODS } from "../src/methods"
import { SECRET_NAMES, SECRET_VALUE_SCHEMA, type SecretName } from "../src/secrets"

it("names the keys a core can be handed: two for answers and two for speech", () => {
  expect(SECRET_NAMES).toEqual(["openai.apiKey", "anthropic.apiKey", "assemblyai.apiKey", "deepgram.apiKey"])
  expectTypeOf<SecretName>().toEqualTypeOf<"openai.apiKey" | "anthropic.apiKey" | "assemblyai.apiKey" | "deepgram.apiKey">()
})

it("names each key once", () => {
  expect(new Set(SECRET_NAMES).size).toBe(SECRET_NAMES.length)
})

// A core comes by a key over its socket or from its environment, and holds the key to the same rule either way.
it("gives the rule for a key as the very schema secrets.set holds its key to", () => {
  expect(METHODS["secrets.set"].params.shape.value.unwrap()).toBe(SECRET_VALUE_SCHEMA)
})

it("takes for a key 1 to 500 characters on one line", () => {
  expect(["k", "made up\tkey: +/=._~-", "k".repeat(500)].map((value) => SECRET_VALUE_SCHEMA.safeParse(value).success)).toEqual([
    true,
    true,
    true
  ])
  expect(
    ["", "k".repeat(501), "made-up\nkey", "made-up-key\r", 7, null].map((value) => SECRET_VALUE_SCHEMA.safeParse(value).success)
  ).toEqual(Array<boolean>(6).fill(false))
})
