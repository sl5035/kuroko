import { describe, expect, expectTypeOf, it } from "vitest"
import {
  isSettingKey,
  type SettingChanges,
  SETTING_CHANGES_SCHEMA,
  SETTING_KEY_SCHEMA,
  SETTING_KEYS,
  type SettingKey,
  SETTINGS,
  type Settings,
  SETTINGS_SCHEMA,
  STT_PROVIDER_NAME_SCHEMA,
  WINDOW_SETTING_CHANGES_SCHEMA,
  WINDOW_SETTING_KEYS,
  type WindowSettingKey
} from "../src/settings"

const DEFAULTS = Object.fromEntries(SETTING_KEYS.map((key) => [key, SETTINGS[key].default]))

describe("the settings table", () => {
  it("lists the product settings the core owns", () => {
    expect(SETTING_KEYS).toEqual(["answer.notes", "stt.provider", "stt.endpoints"])
  })

  // The addresses decide where a meeting's audio is sent, so they are the shell's and the command line's to set.
  it("lets a window change the notes for answers and the speech-to-text provider, and not where audio is sent", () => {
    expect(WINDOW_SETTING_KEYS).toEqual(["answer.notes", "stt.provider"])
    expect(SETTING_KEYS.filter((key) => SETTINGS[key].window)).toEqual(["answer.notes", "stt.provider"])
    expect(SETTINGS["stt.endpoints"].window).toBe(false)
  })

  it.each(SETTING_KEYS)("gives %s a default that its own schema takes as it is", (key) => {
    expect(SETTINGS[key].schema.parse(SETTINGS[key].default)).toStrictEqual(SETTINGS[key].default)
  })

  it("has the notes for answers start empty, and takes any text of up to 4,000 characters for them", () => {
    const { schema } = SETTINGS["answer.notes"]
    const notes = "I lead the billing team.\nAsk me about the migration: “ledger” is our word for the new service."

    expect(SETTINGS["answer.notes"].default).toBe("")
    expect(schema.parse(notes)).toBe(notes)
    expect(schema.parse("n".repeat(4_000))).toHaveLength(4_000)
  })

  it.each([
    ["notes of 4,001 characters", "n".repeat(4_001)],
    ["notes that are a number", 7],
    ["notes that are a list of lines", ["I lead the billing team."]],
    ["no notes", null]
  ])("refuses %s", (_label, value) => {
    expect(SETTINGS["answer.notes"].schema.safeParse(value).success).toBe(false)
  })

  it("names the two speech-to-text providers", () => {
    expect(STT_PROVIDER_NAME_SCHEMA.options).toEqual(["assemblyai", "deepgram"])
  })

  it("has no speech-to-text provider chosen at first, which leaves the choice to the keys, and takes either provider by name", () => {
    const { schema } = SETTINGS["stt.provider"]

    expect(SETTINGS["stt.provider"].default).toBeNull()
    expect([null, "assemblyai", "deepgram"].map((value) => schema.parse(value))).toEqual([null, "assemblyai", "deepgram"])
  })

  it.each([
    ["a provider there is no client for", "whisper"],
    ["a provider's name in other letter case", "Deepgram"],
    ["an empty name", ""],
    ["a list of providers", ["assemblyai", "deepgram"]],
    ["no value at all", undefined]
  ])("refuses %s as the speech-to-text provider", (_label, value) => {
    expect(SETTINGS["stt.provider"].schema.safeParse(value).success).toBe(false)
  })

  it("has every provider at its own address at first, and takes another address for either or for both", () => {
    const { schema } = SETTINGS["stt.endpoints"]
    const both = { assemblyai: "wss://stt.example.test/v3/ws", deepgram: "wss://proxy.example.test:8443/v1/listen?team=made-up" }

    expect(SETTINGS["stt.endpoints"].default).toEqual({})
    expect(schema.parse({})).toStrictEqual({})
    expect(schema.parse(both)).toStrictEqual(both)
    expect(schema.parse({ deepgram: both.deepgram })).toStrictEqual({ deepgram: both.deepgram })
    expect(schema.safeParse({ deepgram: `wss://stt.example.test/${"p".repeat(477)}` }).success).toBe(true)
  })

  it.each(["ws://localhost:8765/v3/ws", "ws://127.0.0.1:8765", "ws://[::1]:8765/v1/listen", "ws://localhost"])(
    "takes %s: an address that is not encrypted is one on this Mac",
    (address) => {
      expect(SETTINGS["stt.endpoints"].schema.parse({ assemblyai: address })).toStrictEqual({ assemblyai: address })
    }
  )

  it.each([
    ["an address that is not encrypted on another host", { deepgram: "ws://stt.example.test/v1/listen" }],
    ["a host that only begins like this Mac's name", { deepgram: "ws://localhost.example.test/v1/listen" }],
    ["an https address, which is no socket's", { deepgram: "https://stt.example.test/v1/listen" }],
    ["an http address on this Mac, which is no socket's either", { deepgram: "http://localhost:8765" }],
    ["an address with a user name and a password in it", { deepgram: "wss://made-up-user:made-up-key@stt.example.test" }],
    ["an address with a user name alone in it", { deepgram: "wss://made-up-key@stt.example.test" }],
    // A socket's address has no fragment, and no socket can be opened at one that has.
    ["an address with a fragment", { deepgram: "wss://stt.example.test/v1/listen#made-up" }],
    ["an address with a fragment after its query", { deepgram: "wss://stt.example.test/v1/listen?team=made-up#fragment" }],
    ["an address on this Mac with a fragment", { deepgram: "ws://localhost:8765/#made-up" }],
    ["an address that ends in an empty fragment", { deepgram: "wss://stt.example.test/v1/listen#" }],
    ["a host with no scheme", { deepgram: "stt.example.test/v1/listen" }],
    ["an empty address", { deepgram: "" }],
    ["an address of 501 characters", { deepgram: `wss://stt.example.test/${"p".repeat(478)}` }],
    ["null in place of an address", { deepgram: null }],
    ["an address for a provider there is no client for", { whisper: "wss://stt.example.test" }],
    ["one address for every provider", "wss://stt.example.test"],
    ["no value at all", undefined]
  ])("refuses %s", (_label, value) => {
    expect(SETTINGS["stt.endpoints"].schema.safeParse(value).success).toBe(false)
  })

  it.each(SETTING_KEYS)("isSettingKey and the key schema know %s", (key) => {
    expect(isSettingKey(key)).toBe(true)
    expect(SETTING_KEY_SCHEMA.parse(key)).toBe(key)
  })

  it.each([
    "",
    "answer",
    "notes",
    "Answer.Notes",
    "answer.notes ",
    "stt",
    "stt.endpoints.deepgram",
    "toString",
    "constructor",
    "__proto__"
  ])("isSettingKey and the key schema do not know %j", (key) => {
    expect(isSettingKey(key)).toBe(false)
    expect(SETTING_KEY_SCHEMA.safeParse(key).success).toBe(false)
  })
})

describe("the schema of every setting with its value", () => {
  it("takes the defaults, which are every setting", () => {
    expect(SETTINGS_SCHEMA.parse(DEFAULTS)).toStrictEqual(DEFAULTS)
    expect(Object.keys(SETTINGS_SCHEMA.shape)).toEqual([...SETTING_KEYS])
  })

  it.each([
    ["a setting left out", {}],
    ["a setting no table has", { ...DEFAULTS, "answer.mood": "cheerful" }],
    ["a value that does not fit its setting", { ...DEFAULTS, "answer.notes": 7 }],
    ["a list", [DEFAULTS]],
    ["nothing", undefined]
  ])("refuses %s", (_label, value) => {
    expect(SETTINGS_SCHEMA.safeParse(value).success).toBe(false)
  })
})

describe.each([
  ["any setting", SETTING_CHANGES_SCHEMA, SETTING_KEYS],
  ["the settings a window may change", WINDOW_SETTING_CHANGES_SCHEMA, WINDOW_SETTING_KEYS]
])("the schema of changes to %s", (_label, schema, keys) => {
  it("takes a new value for each of its settings, for all of them at once, and for none", () => {
    for (const key of keys) expect(schema.parse({ [key]: SETTINGS[key].default })).toStrictEqual({ [key]: SETTINGS[key].default })
    const all = Object.fromEntries(keys.map((key) => [key, SETTINGS[key].default]))

    expect(schema.parse(all)).toStrictEqual(all)
    expect(schema.parse({})).toStrictEqual({})
    expect(Object.keys(schema.shape)).toEqual([...keys])
  })

  it.each([
    ["a setting no table has", { "answer.mood": "cheerful" }],
    ["a value that does not fit its setting", { "answer.notes": "n".repeat(4_001) }],
    ["a value of another type than its setting's", { "answer.notes": true }],
    ["null, which is no value and no way to put a setting back", { "answer.notes": null }],
    ["a list", [{ "answer.notes": "" }]],
    ["nothing", undefined]
  ])("refuses %s", (_label, value) => {
    expect(schema.safeParse(value).success).toBe(false)
  })
})

describe("the two schemas of changes", () => {
  it("part over where audio is sent: any client but a window may change it", () => {
    const change = { "stt.endpoints": { deepgram: "ws://localhost:8765" } }

    expect(SETTING_CHANGES_SCHEMA.parse(change)).toStrictEqual(change)
    expect(WINDOW_SETTING_CHANGES_SCHEMA.safeParse(change).success).toBe(false)
    expect(WINDOW_SETTING_CHANGES_SCHEMA.safeParse({ "stt.provider": "deepgram", ...change }).success).toBe(false)
  })

  it("both take null for the speech-to-text provider, which is a value of that setting: the choice is left to the keys again", () => {
    for (const schema of [SETTING_CHANGES_SCHEMA, WINDOW_SETTING_CHANGES_SCHEMA]) {
      expect(schema.parse({ "stt.provider": null })).toStrictEqual({ "stt.provider": null })
    }
  })
})

it("gives the settings, the changes to them and their keys their types", () => {
  type Endpoints = { assemblyai?: string | undefined; deepgram?: string | undefined }

  expectTypeOf<SettingKey>().toEqualTypeOf<"answer.notes" | "stt.provider" | "stt.endpoints">()
  expectTypeOf<WindowSettingKey>().toEqualTypeOf<"answer.notes" | "stt.provider">()
  expectTypeOf<Settings>().toEqualTypeOf<{
    "answer.notes": string
    "stt.provider": "assemblyai" | "deepgram" | null
    "stt.endpoints": Endpoints
  }>()
  expectTypeOf<SettingChanges>().toEqualTypeOf<{
    "answer.notes"?: string
    "stt.provider"?: "assemblyai" | "deepgram" | null
    "stt.endpoints"?: Endpoints
  }>()
})
