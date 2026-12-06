import { expect, expectTypeOf, it } from "vitest"
import { METHODS } from "../src/methods"
import {
  parseSourceSecretName,
  SECRET_NAMES,
  SECRET_VALUE_SCHEMA,
  SOURCE_SECRET_NAME_PATTERN,
  SOURCE_SECRET_SLOT_SCHEMA,
  sourceSecretName,
  type SecretName,
  type SourceSecretName
} from "../src/secrets"
import { SOURCE_SECRET_SLOTS, type SourceSecretSlot } from "../src/sources"

// An account's id as a core draws one: 26 characters of Crockford's base 32.
const ID = "01JE0ACCT00000000000000001"
// Every slot of every source, each once.
const SLOTS = [...new Set(Object.values(SOURCE_SECRET_SLOTS).flat())]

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

it("names a source's secret after its account and its slot, and reads both back", () => {
  expect(ID).toHaveLength(26)
  expect(sourceSecretName(ID, "token")).toBe("source.01JE0ACCT00000000000000001.token")
  expect(SLOTS.map((slot) => sourceSecretName(ID, slot))).toEqual(SLOTS.map((slot) => `source.${ID}.${slot}`))
  expect(SLOTS.map((slot) => parseSourceSecretName(sourceSecretName(ID, slot)))).toEqual(SLOTS.map((slot) => ({ accountId: ID, slot })))
})

// A key's name is never taken for a source's secret's, nor the other way round: the compiler keeps the two apart.
it("gives the name a type of its own", () => {
  expectTypeOf(sourceSecretName(ID, "token")).toEqualTypeOf<SourceSecretName>()
  expectTypeOf<SourceSecretName>().toEqualTypeOf<`source.${string}.${SourceSecretSlot}`>()
  expectTypeOf<SourceSecretName>().not.toExtend<SecretName>()
  expectTypeOf<Extract<SecretName, SourceSecretName>>().toEqualTypeOf<never>()
})

it("takes an account id of 26 characters, not 25 and not 27", () => {
  const names = [25, 26, 27].map((length) => `source.${"7".repeat(length)}.token`)

  expect(names.map((name) => SOURCE_SECRET_NAME_PATTERN.test(name))).toEqual([false, true, false])
  expect(names.map((name) => parseSourceSecretName(name)?.accountId.length)).toEqual([undefined, 26, undefined])
})

it.each([
  ["in lower case", ID.toLowerCase()],
  // The four letters Crockford's base 32 leaves out.
  ["written with an I", `${ID.slice(0, 25)}I`],
  ["written with an L", `${ID.slice(0, 25)}L`],
  ["written with an O", `${ID.slice(0, 25)}O`],
  ["written with a U", `${ID.slice(0, 25)}U`],
  ["26 characters with a dot inside", `${ID.slice(0, 12)}.${ID.slice(13)}`],
  ["the id of the account of kept meetings", "meetings"],
  ["the id of the account of a loaded workspace", "fixture-small"],
  ["empty", ""]
])("takes no account id that is %s", (_label, accountId) => {
  expect(SOURCE_SECRET_NAME_PATTERN.test(`source.${accountId}.token`)).toBe(false)
  expect(parseSourceSecretName(`source.${accountId}.token`)).toBeUndefined()
})

it.each([
  // No source keeps a secret under `apiKey` yet: the day one does, this case takes another slot that no source has.
  ["a slot no source has", `source.${ID}.apiKey`],
  ["no slot", `source.${ID}`],
  ["an empty slot", `source.${ID}.`],
  ["text after the slot", `source.${ID}.token.more`],
  ["a line break after the name", `source.${ID}.token\n`],
  ["a word before source", `my.source.${ID}.token`],
  ["source in capitals", `SOURCE.${ID}.token`]
])("is not the name of a source's secret: %s", (_label, name) => {
  expect(SOURCE_SECRET_NAME_PATTERN.test(name)).toBe(false)
  expect(parseSourceSecretName(name)).toBeUndefined()
})

// The pattern is a value others test names with: one that kept its place between two questions would answer every second one wrongly.
it("answers the same for a name however often it is asked", () => {
  const name = sourceSecretName(ID, "token")

  expect([1, 2, 3].map(() => SOURCE_SECRET_NAME_PATTERN.test(name))).toEqual([true, true, true])
  expect([1, 2, 3].map(() => parseSourceSecretName(name))).toEqual([1, 2, 3].map(() => ({ accountId: ID, slot: "token" })))
})

it("builds its slots from the list of sources, each once", () => {
  const [, alternatives] = /\(([^()]*)\)\$$/.exec(SOURCE_SECRET_NAME_PATTERN.source) ?? []

  expect(SLOTS.length).toBeGreaterThan(0)
  expect(alternatives?.split("|")).toEqual(SLOTS)
})

it("is none of the names a key has", () => {
  expect(SECRET_NAMES.filter((name) => SOURCE_SECRET_NAME_PATTERN.test(name))).toEqual([])
  expect(SECRET_NAMES.map((name) => parseSourceSecretName(name))).toEqual(SECRET_NAMES.map(() => undefined))
})

// The two methods a key goes through know the names of keys alone: a source's secret is never handed over or reported as a key.
it("leaves secrets.set and secrets.status refusing a source's secret", () => {
  const name = sourceSecretName(ID, "token")
  const { params } = METHODS["secrets.set"]
  const { result } = METHODS["secrets.status"]

  expect(params.safeParse({ name: "openai.apiKey", value: "k" }).success).toBe(true)
  expect(params.safeParse({ name, value: "k" }).success).toBe(false)
  expect(result.safeParse({ secrets: [{ name: "openai.apiKey", set: true }] }).success).toBe(true)
  expect(result.safeParse({ secrets: [{ name, set: true }] }).success).toBe(false)
})

it("takes a slot some source has and no other", () => {
  expect(SLOTS.map((slot) => SOURCE_SECRET_SLOT_SCHEMA.parse(slot))).toEqual(SLOTS)
  expect(["Token", "token ", "", 7, null, undefined].filter((value) => SOURCE_SECRET_SLOT_SCHEMA.safeParse(value).success)).toEqual([])
  expectTypeOf(SOURCE_SECRET_SLOT_SCHEMA.parse("token")).toEqualTypeOf<SourceSecretSlot>()
})
