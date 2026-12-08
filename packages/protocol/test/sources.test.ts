import { expect, expectTypeOf, it } from "vitest"
import {
  DEVELOPMENT_SOURCE_NAMES,
  isSourceName,
  SOURCE_NAME_SCHEMA,
  SOURCE_NAMES,
  SOURCE_SECRET_SLOTS,
  type SourceName,
  type SourceSecretSlot
} from "../src/sources"

it("names the sources a connector exists for", () => {
  expect(SOURCE_NAMES).toEqual(["fixture", "linear", "github", "slack", "google", "notion", "localfs"])
  expectTypeOf<SourceName>().toEqualTypeOf<"fixture" | "linear" | "github" | "slack" | "google" | "notion" | "localfs">()
})

// A source's name and a slot are joined into longer names by a dot or a colon: neither holds one, so those read back without doubt.
it("names each source once, in lower-case letters and digits", () => {
  expect(new Set(SOURCE_NAMES).size).toBe(SOURCE_NAMES.length)
  expect(SOURCE_NAMES.filter((name) => !/^[a-z][a-z0-9]{0,31}$/.test(name))).toEqual([])
})

it("gives every source its slots and no other name", () => {
  expect(Object.keys(SOURCE_SECRET_SLOTS)).toEqual(SOURCE_NAMES)
  expect(SOURCE_SECRET_SLOTS.fixture).toEqual(["token"])
  expect(SOURCE_SECRET_SLOTS.linear).toEqual(["apiKey"])
  expect(SOURCE_SECRET_SLOTS.github).toEqual(["token"])
  expect(SOURCE_SECRET_SLOTS.slack).toEqual(["userToken"])
  expect(SOURCE_SECRET_SLOTS.google).toEqual(["clientId", "clientSecret", "refreshToken"])
  expect(SOURCE_SECRET_SLOTS.notion).toEqual(["token"])
  // A folder on this Mac is read with no credential.
  expect(SOURCE_SECRET_SLOTS.localfs).toEqual([])
  expectTypeOf<SourceSecretSlot<"fixture">>().toEqualTypeOf<"token">()
  expectTypeOf<SourceSecretSlot<"linear">>().toEqualTypeOf<"apiKey">()
  expectTypeOf<SourceSecretSlot<"github">>().toEqualTypeOf<"token">()
  expectTypeOf<SourceSecretSlot<"slack">>().toEqualTypeOf<"userToken">()
  expectTypeOf<SourceSecretSlot<"google">>().toEqualTypeOf<"clientId" | "clientSecret" | "refreshToken">()
  expectTypeOf<SourceSecretSlot<"notion">>().toEqualTypeOf<"token">()
  expectTypeOf<SourceSecretSlot<"localfs">>().toEqualTypeOf<never>()
})

it.each(SOURCE_NAMES)("names each slot of %s once, in letters and digits after a lower-case letter", (source) => {
  const slots: readonly string[] = SOURCE_SECRET_SLOTS[source]

  expect(new Set(slots).size).toBe(slots.length)
  expect(slots.filter((slot) => !/^[a-z][A-Za-z0-9]{0,31}$/.test(slot))).toEqual([])
})

it("takes the name of a source, and refuses any other value", () => {
  const others = ["Fixture", "fixture ", "", "jira", 7, null, undefined]

  expect(SOURCE_NAME_SCHEMA.parse("fixture")).toBe("fixture")
  expect(others.filter((value) => SOURCE_NAME_SCHEMA.safeParse(value).success)).toEqual([])
})

// A name can be a client's own text, and a name every object answers to is no source's.
it("isSourceName knows the name of a source and no other text", () => {
  expect(isSourceName("fixture")).toBe(true)
  expect(isSourceName("linear")).toBe(true)
  expect(isSourceName("github")).toBe(true)
  expect(isSourceName("slack")).toBe(true)
  expect(isSourceName("google")).toBe(true)
  expect(isSourceName("notion")).toBe(true)
  expect(isSourceName("localfs")).toBe(true)
  expect(["constructor", "toString", "__proto__", "hasOwnProperty", "", "Fixture"].filter(isSourceName)).toEqual([])
})

it("names the sources that connect only in development, each of them a source and none twice", () => {
  expect(DEVELOPMENT_SOURCE_NAMES).toEqual(["fixture"])
  expect(DEVELOPMENT_SOURCE_NAMES.filter((name) => !SOURCE_NAMES.includes(name))).toEqual([])
  expect(new Set(DEVELOPMENT_SOURCE_NAMES).size).toBe(DEVELOPMENT_SOURCE_NAMES.length)
})
