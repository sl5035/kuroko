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

it("takes for a key 1 to 500 characters on one line, not all of them white space", () => {
  expect(
    ["k", "made up\tkey: +/=._~-", " made-up-key ", "k".repeat(500)].map((value) => SECRET_VALUE_SCHEMA.safeParse(value).success)
  ).toEqual([true, true, true, true])
  expect([7, null, undefined].map((value) => SECRET_VALUE_SCHEMA.safeParse(value).success)).toEqual([false, false, false])
})

// What is wrong with a key is said once: a later part of the rule does not find again what an earlier part has found.
it.each([
  ["an empty key", "", ["too_small"]],
  ["a key of 501 characters", "k".repeat(501), ["too_big"]],
  ["a key that is spaces alone", "          ", ["invalid_format"]],
  ["a key that is a tab and a no-break space alone", `\t${String.fromCharCode(0xa0)}`, ["invalid_format"]],
  ["a key that is line ends alone", "\r\n", ["invalid_format"]],
  ["a key with a line feed in it", "made-up\nkey", ["invalid_format"]],
  ["a key that ends in a carriage return", "made-up-key\r", ["invalid_format"]]
])("refuses %s, for one reason", (_label, value, codes) => {
  expect(SECRET_VALUE_SCHEMA.safeParse(value).error?.issues.map((issue) => issue.code)).toEqual(codes)
})
