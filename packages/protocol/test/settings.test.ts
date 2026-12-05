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
  WINDOW_SETTING_CHANGES_SCHEMA,
  WINDOW_SETTING_KEYS,
  type WindowSettingKey
} from "../src/settings"

const DEFAULTS = Object.fromEntries(SETTING_KEYS.map((key) => [key, SETTINGS[key].default]))

describe("the settings table", () => {
  it("lists the product settings the core owns", () => {
    expect(SETTING_KEYS).toEqual(["answer.notes"])
  })

  it("lets a window change the notes for answers, and nothing else", () => {
    expect(WINDOW_SETTING_KEYS).toEqual(["answer.notes"])
    expect(SETTING_KEYS.filter((key) => SETTINGS[key].window)).toEqual(["answer.notes"])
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

  it.each(SETTING_KEYS)("isSettingKey and the key schema know %s", (key) => {
    expect(isSettingKey(key)).toBe(true)
    expect(SETTING_KEY_SCHEMA.parse(key)).toBe(key)
  })

  it.each(["", "answer", "notes", "Answer.Notes", "answer.notes ", "toString", "constructor", "__proto__"])(
    "isSettingKey and the key schema do not know %j",
    (key) => {
      expect(isSettingKey(key)).toBe(false)
      expect(SETTING_KEY_SCHEMA.safeParse(key).success).toBe(false)
    }
  )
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

it("gives the settings, the changes to them and their keys their types", () => {
  expectTypeOf<SettingKey>().toEqualTypeOf<"answer.notes">()
  expectTypeOf<WindowSettingKey>().toEqualTypeOf<"answer.notes">()
  expectTypeOf<Settings>().toEqualTypeOf<{ "answer.notes": string }>()
  expectTypeOf<SettingChanges>().toEqualTypeOf<{ "answer.notes"?: string }>()
})
