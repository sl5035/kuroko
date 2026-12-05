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

it("takes for a key 1 to 500 characters of those a request header carries, not all of them white space", () => {
  expect(
    ["k", "made up\tkey: +/=._~-", " made-up-key ", "k".repeat(500)].map((value) => SECRET_VALUE_SCHEMA.safeParse(value).success)
  ).toEqual([true, true, true, true])
  expect([7, null, undefined].map((value) => SECRET_VALUE_SCHEMA.safeParse(value).success)).toEqual([false, false, false])
})

// A key travels in a header of a request to its provider: a tab and the characters from a space to U+007E, and none beyond them.
it("takes a tab and the characters from a space to U+007E, and stops where those stop", () => {
  const carried = [0x09, 0x20, 0x7e].map((code) => `made-up${String.fromCharCode(code)}key`)
  const notCarried = [0x00, 0x08, 0x1b, 0x1f, 0x7f, 0x80, 0xa0, 0xe9, 0xff, 0x100, 0x200b, 0x2022, 0x2026, 0xfeff].map(
    (code) => `made-up${String.fromCharCode(code)}key`
  )

  expect(carried.map((value) => SECRET_VALUE_SCHEMA.safeParse(value).success)).toEqual(carried.map(() => true))
  expect(notCarried.map((value) => SECRET_VALUE_SCHEMA.safeParse(value).success)).toEqual(notCarried.map(() => false))
})

// A key is sent in a header of every request to its provider, and a header's value is written with these characters alone.
it("takes a key that holds every visible character of ASCII, with spaces and tabs among them", () => {
  const visible = Array.from({ length: 0x7e - 0x21 + 1 }, (_, index) => String.fromCharCode(0x21 + index)).join("")

  expect(visible).toHaveLength(94)
  expect(SECRET_VALUE_SCHEMA.safeParse(`${visible} \t${visible}`).success).toBe(true)
})

// What is wrong with a key is said once: a later part of the rule does not find again what an earlier part has found.
it.each([
  ["an empty key", "", ["too_small"]],
  ["a key of 501 characters", "k".repeat(501), ["too_big"]],
  ["a key that is spaces alone", "          ", ["invalid_format"]],
  ["a key that is a tab and a no-break space alone", `\t${String.fromCharCode(0xa0)}`, ["invalid_format"]],
  ["a key that is line ends alone", "\r\n", ["invalid_format"]],
  ["a key with a line feed in it", "made-up\nkey", ["invalid_format"]],
  ["a key that ends in a carriage return", "made-up-key\r", ["invalid_format"]],
  // What a paste through a text editor leaves in a key: the middle of it cut to one character, or a space nobody sees.
  ["a key with an ellipsis in it", `made-up${String.fromCharCode(0x2026)}key`, ["invalid_format"]],
  ["a key that ends in a zero-width space", `made-up-key${String.fromCharCode(0x200b)}`, ["invalid_format"]],
  ["a key with an escape character in it", `made-up${String.fromCharCode(0x1b)}key`, ["invalid_format"]],
  ["a key with a character beyond the sixteen-bit ones in it", "made-up\u{1F511}key", ["invalid_format"]],
  ["a key with a zero-width space in it, as a paste can leave one", `made-up${String.fromCharCode(0x200b)}key`, ["invalid_format"]],
  ["a key copied from where it is shown masked, with the ellipsis", `made-up-${String.fromCharCode(0x2026)}x9Qf`, ["invalid_format"]],
  ["a key with a no-break space in it", `made-up${String.fromCharCode(0xa0)}key`, ["invalid_format"]],
  ["a key with a letter that is not of ASCII", `made-up-cl${String.fromCharCode(0xe9)}`, ["invalid_format"]],
  ["a key with a NUL in it", `made-up${String.fromCharCode(0)}key`, ["invalid_format"]],
  ["a key that ends in a delete character", `made-up-key${String.fromCharCode(0x7f)}`, ["invalid_format"]],
  ["a key with a line feed and a zero-width space in it", `made-up\n${String.fromCharCode(0x200b)}key`, ["invalid_format"]]
])("refuses %s, for one reason", (_label, value, codes) => {
  expect(SECRET_VALUE_SCHEMA.safeParse(value).error?.issues.map((issue) => issue.code)).toEqual(codes)
})
