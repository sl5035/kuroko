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
import { SOURCE_NAMES, type SourceName } from "../src/sources"

const DEFAULTS = Object.fromEntries(SETTING_KEYS.map((key) => [key, SETTINGS[key].default]))

const NO_ROLE_SET = { "answer.fast": null, "answer.deep": null, classify: null, extract: null }
const WOMBAT = { provider: "openai", model: "made-up-wombat-2", effort: "low" }

describe("the settings table", () => {
  it("lists the product settings the core owns", () => {
    expect(SETTING_KEYS).toEqual([
      "answer.notes",
      "answer.withdraw",
      "stt.provider",
      "stt.endpoints",
      "stt.keyterms",
      "stt.ownTerms",
      "stt.blockedTerms",
      "meeting.brief",
      "meeting.cue",
      "models.roles",
      "models.embedding",
      "models.endpoints",
      "sources.endpoints",
      "sources.code",
      "meeting.suggestions",
      "cost.dailyCapUsd",
      "backups.secondFolder"
    ])
  })

  // The addresses decide where a meeting's audio is sent, so they are the shell's and the command line's to set.
  it("lets a window change the notes for answers, the speech-to-text provider, the key terms, a meeting's brief and cue, which models are used, whether code is read and whether questions are noticed, and nothing else", () => {
    const changeable = [
      "answer.notes",
      "stt.provider",
      "stt.keyterms",
      "stt.ownTerms",
      "stt.blockedTerms",
      "meeting.brief",
      "meeting.cue",
      "models.roles",
      "models.embedding",
      "sources.code",
      "meeting.suggestions"
    ]

    expect(WINDOW_SETTING_KEYS).toEqual(changeable)
    expect(SETTING_KEYS.filter((key) => SETTINGS[key].window)).toEqual(changeable)
    expect(SETTINGS["stt.endpoints"].window).toBe(false)
  })

  // Where a provider's requests go decides who reads the prompts, so that is not a window's to change.
  it("keeps the providers' endpoints from every window", () => {
    expect(SETTINGS["models.endpoints"].window).toBe(false)
    expect(WINDOW_SETTING_CHANGES_SCHEMA.safeParse({ "models.endpoints": {} }).success).toBe(false)
    expect(SETTING_CHANGES_SCHEMA.safeParse({ "models.endpoints": {} }).success).toBe(true)
  })

  // It decides what a second model's opinion may take off the screen, so it is the command line's to turn on.
  it("keeps the setting that lets a checked line be withdrawn from every window", () => {
    expect(SETTINGS["answer.withdraw"].window).toBe(false)
    expect(WINDOW_SETTING_KEYS).not.toContain("answer.withdraw")
    expect(WINDOW_SETTING_CHANGES_SCHEMA.safeParse({ "answer.withdraw": true }).success).toBe(false)
    expect(SETTING_CHANGES_SCHEMA.parse({ "answer.withdraw": true })).toStrictEqual({ "answer.withdraw": true })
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

  it("has the withdrawing of a checked line switched off at first, and takes on and off for it", () => {
    const { schema } = SETTINGS["answer.withdraw"]

    expect(SETTINGS["answer.withdraw"].default).toBe(false)
    expect([true, false].map((value) => schema.parse(value))).toEqual([true, false])
  })

  it.each([
    ["the word for on", "true"],
    ["a number", 1],
    ["no value", null]
  ])("refuses %s as the setting that lets a checked line be withdrawn", (_label, value) => {
    expect(SETTINGS["answer.withdraw"].schema.safeParse(value).success).toBe(false)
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

  it("has key terms switched off at first, with no term of the user's own and none blocked", () => {
    expect(SETTINGS["stt.keyterms"].default).toBe(false)
    expect(SETTINGS["stt.ownTerms"].default).toEqual([])
    expect(SETTINGS["stt.blockedTerms"].default).toEqual([])
  })

  it("takes true and false for the switch of key terms", () => {
    const { schema } = SETTINGS["stt.keyterms"]

    expect([true, false].map((value) => schema.parse(value))).toEqual([true, false])
  })

  it.each([
    ["the word for on", "true"],
    ["a number", 1],
    ["null", null],
    ["no value at all", undefined]
  ])("refuses %s as the switch of key terms", (_label, value) => {
    expect(SETTINGS["stt.keyterms"].schema.safeParse(value).success).toBe(false)
  })

  it("lets a window change all three settings of key terms", () => {
    const changes = { "stt.keyterms": true, "stt.ownTerms": ["Tallybrook"], "stt.blockedTerms": ["Project Quoll"] }

    expect(WINDOW_SETTING_CHANGES_SCHEMA.parse(changes)).toStrictEqual(changes)
  })

  // Either switch has the calendar read, so nothing is asked of Google until the user turns one on.
  it("has a meeting's brief and its cue switched off at first", () => {
    expect(SETTINGS["meeting.brief"].default).toBe(false)
    expect(SETTINGS["meeting.cue"].default).toBe(false)
  })

  it.each(["meeting.brief", "meeting.cue"] as const)("takes true and false for the switch %s", (key) => {
    const { schema } = SETTINGS[key]

    expect([true, false].map((value) => schema.parse(value))).toEqual([true, false])
  })

  it.each([
    ["the word for on", "true"],
    ["a number", 1],
    ["null", null],
    ["no value at all", undefined]
  ])("refuses %s as the switch of a meeting's brief and as that of its cue", (_label, value) => {
    expect(SETTINGS["meeting.brief"].schema.safeParse(value).success).toBe(false)
    expect(SETTINGS["meeting.cue"].schema.safeParse(value).success).toBe(false)
  })

  it("lets a window switch a meeting's brief and its cue, each alone and both at once", () => {
    const changes = { "meeting.brief": true, "meeting.cue": false }

    expect(WINDOW_SETTING_CHANGES_SCHEMA.parse({ "meeting.brief": true })).toStrictEqual({ "meeting.brief": true })
    expect(WINDOW_SETTING_CHANGES_SCHEMA.parse({ "meeting.cue": true })).toStrictEqual({ "meeting.cue": true })
    expect(WINDOW_SETTING_CHANGES_SCHEMA.parse(changes)).toStrictEqual(changes)
  })

  // Its excerpts go to the answer models, so no code is read until the user turns it on.
  it("has the reading of code switched off at first, and lets a window switch it", () => {
    const { schema } = SETTINGS["sources.code"]

    expect(SETTINGS["sources.code"].default).toBe(false)
    expect([true, false].map((value) => schema.parse(value))).toEqual([true, false])
    expect(schema.safeParse("true").success).toBe(false)
    expect(WINDOW_SETTING_CHANGES_SCHEMA.parse({ "sources.code": true })).toStrictEqual({ "sources.code": true })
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
    "models",
    "models.keys",
    "toString",
    "constructor",
    "__proto__"
  ])("isSettingKey and the key schema do not know %j", (key) => {
    expect(isSettingKey(key)).toBe(false)
    expect(SETTING_KEY_SCHEMA.safeParse(key).success).toBe(false)
  })
})

describe.each(["stt.ownTerms", "stt.blockedTerms"] as const)("a list of key terms, %s,", (key) => {
  const { schema } = SETTINGS[key]
  const listOf = (count: number): string[] => Array.from({ length: count }, (_term, index) => `made-up term ${index + 1}`)

  it("takes a term of 2 characters and one of 50, and refuses one of 1 and one of 51", () => {
    const terms = ["QA", "q".repeat(50)]

    expect(schema.parse(terms)).toStrictEqual(terms)
    expect(schema.safeParse(["Q"]).success).toBe(false)
    expect(schema.safeParse(["q".repeat(51)]).success).toBe(false)
  })

  // The character is one code point and two UTF-16 units, so these terms are 2, 50 and 51 units long and 1, 49 and 50 code points.
  it("counts a term's length in UTF-16 units, as the window and the choice of terms count it", () => {
    const beyondTheBasicPlane = "\u{20BB7}"
    const terms = [beyondTheBasicPlane, `${"q".repeat(48)}${beyondTheBasicPlane}`]

    expect(schema.parse(terms)).toStrictEqual(terms)
    expect(schema.safeParse([`${"q".repeat(49)}${beyondTheBasicPlane}`]).success).toBe(false)
  })

  // The seven words are 33 characters, so it is their number that refuses the term and not its length.
  it("takes a term of six words and refuses one of seven", () => {
    expect(schema.parse(["one two three four five six"])).toStrictEqual(["one two three four five six"])
    expect(schema.safeParse(["one two three four five six seven"]).success).toBe(false)
  })

  it("takes names as they are written, and the same one twice", () => {
    const terms = ["Tallybrook", "Maya Okafor", "ledger-service", "Inès Calder", "#214", "Tallybrook"]

    expect(schema.parse(terms)).toStrictEqual(terms)
  })

  it.each([
    ["a term with a space before it", [" Tallybrook"]],
    ["a term with a space after it", ["Tallybrook "]],
    ["a term with two spaces between its words", ["Maya  Okafor"]],
    ["a term of two spaces and nothing else", ["  "]],
    ["a term with a tab in it", ["Maya\tOkafor"]],
    ["a term with a line break in it", ["Maya\nOkafor"]],
    ["a term that ends in a line break", ["Tallybrook\n"]],
    ["a term with a no-break space between its words", ["Maya\u00a0Okafor"]],
    ["an empty term", [""]],
    ["a term that is a number", [42]],
    ["null in place of a term", [null]],
    ["one term in place of a list", "Tallybrook"],
    ["null in place of a list", null],
    ["no value at all", undefined]
  ])("refuses %s", (_label, value) => {
    expect(schema.safeParse(value).success).toBe(false)
  })

  it("takes a list of 100 terms and refuses one of 101, and takes the empty list", () => {
    expect(schema.parse(listOf(100))).toHaveLength(100)
    expect(schema.safeParse(listOf(101)).success).toBe(false)
    expect(schema.parse([])).toStrictEqual([])
  })
})

describe("the models that serve the roles", () => {
  const { schema } = SETTINGS["models.roles"]

  it("start as the core's own choice for every role a language model has", () => {
    expect(SETTINGS["models.roles"].default).toEqual(NO_ROLE_SET)
    expect(Object.keys(schema.shape)).toEqual(["answer.fast", "answer.deep", "classify", "extract"])
  })

  it("take a provider, a model and an effort for a role, and null for a role that is left to the core", () => {
    const roles = { ...NO_ROLE_SET, "answer.fast": WOMBAT, extract: { provider: "anthropic", model: "made-up-quoll-1", effort: "none" } }

    expect(schema.parse(roles)).toStrictEqual(roles)
  })

  it.each(["openai", "anthropic"])("take the provider %s", (provider) => {
    expect(schema.safeParse({ ...NO_ROLE_SET, classify: { ...WOMBAT, provider } }).success).toBe(true)
  })

  it.each(["none", "low", "medium", "high"])("take the effort %s", (effort) => {
    expect(schema.safeParse({ ...NO_ROLE_SET, classify: { ...WOMBAT, effort } }).success).toBe(true)
  })

  it.each(["made-up-wombat-2", "made-up.wombat.2.5", "ft:made-up-wombat:acme::a1B2", "accounts/acme/models/wombat_v2", "w"])(
    "take the model name %s",
    (model) => {
      expect(schema.safeParse({ ...NO_ROLE_SET, classify: { ...WOMBAT, model } }).success).toBe(true)
    }
  )

  it.each([
    ["no name", ""],
    ["a name with a space in it", "made-up wombat"],
    ["a name that ends in a line break", "made-up-wombat-2\n"],
    ["a name that starts with a dash", "-made-up-wombat"],
    ["a name with a sign no provider writes in one", "made-up-wombat@acme"],
    ["a name of 101 characters", "w".repeat(101)],
    ["a name that is a number", 2]
  ])("refuse a model with %s", (_label, model) => {
    expect(schema.safeParse({ ...NO_ROLE_SET, classify: { ...WOMBAT, model } }).success).toBe(false)
    expect(schema.safeParse({ ...NO_ROLE_SET, classify: { ...WOMBAT, model: "w".repeat(100) } }).success).toBe(true)
  })

  it.each([
    ["a role left out", { "answer.fast": null, "answer.deep": null, classify: null }],
    ["a role no language model has", { ...NO_ROLE_SET, embed: WOMBAT }],
    ["a role that is not there to set", { ...NO_ROLE_SET, summarise: null }],
    ["a provider no core has a key for", { ...NO_ROLE_SET, classify: { ...WOMBAT, provider: "made-up-provider" } }],
    ["an effort no model is asked for", { ...NO_ROLE_SET, classify: { ...WOMBAT, effort: "maximum" } }],
    ["a role with no effort", { ...NO_ROLE_SET, classify: { provider: "openai", model: "made-up-wombat-2" } }],
    ["a role with no provider", { ...NO_ROLE_SET, classify: { model: "made-up-wombat-2", effort: "low" } }],
    ["a role given as a model's name alone", { ...NO_ROLE_SET, classify: "made-up-wombat-2" }],
    ["a role with an endpoint of its own", { ...NO_ROLE_SET, classify: { ...WOMBAT, endpoint: "https://models.example.test" } }],
    ["no roles at all", null]
  ])("refuse %s", (_label, value) => {
    expect(schema.safeParse(value).success).toBe(false)
  })
})

describe("the embedding model", () => {
  const { schema } = SETTINGS["models.embedding"]
  const NUMBAT = { provider: "openai", model: "made-up-numbat-embedding", dimensions: 512 }

  it("starts as the core's own choice, and takes a provider, a model and the length of a vector", () => {
    expect(SETTINGS["models.embedding"].default).toBeNull()
    expect(schema.parse(NUMBAT)).toStrictEqual(NUMBAT)
    expect(schema.parse(null)).toBeNull()
  })

  it("takes a vector of 1 to 4,096 numbers", () => {
    expect([1, 256, 1_536, 4_096].map((dimensions) => schema.safeParse({ ...NUMBAT, dimensions }).success)).toEqual([
      true,
      true,
      true,
      true
    ])
    expect([0, -512, 4_097, 512.5, "512", null].map((dimensions) => schema.safeParse({ ...NUMBAT, dimensions }).success)).toEqual([
      false,
      false,
      false,
      false,
      false,
      false
    ])
  })

  it.each([
    ["a provider no core has a key for", { ...NUMBAT, provider: "made-up-provider" }],
    ["a model's name with a space in it", { ...NUMBAT, model: "made-up numbat" }],
    ["no length for a vector", { provider: "openai", model: "made-up-numbat-embedding" }],
    ["an effort, which no embedding has", { ...NUMBAT, effort: "low" }],
    ["a model's name alone", "made-up-numbat-embedding"],
    ["nothing", undefined]
  ])("refuses %s", (_label, value) => {
    expect(schema.safeParse(value).success).toBe(false)
  })
})

describe("the providers' endpoints", () => {
  const { schema } = SETTINGS["models.endpoints"]

  it("start with none, so that each provider is reached at its own address", () => {
    expect(SETTINGS["models.endpoints"].default).toEqual({})
    expect(Object.keys(schema.shape)).toEqual(["openai", "anthropic"])
  })

  it("take an address for one provider, for both and for neither", () => {
    const both = { openai: "https://models.example.test/v1", anthropic: "http://localhost:8787" }

    expect(schema.parse(both)).toStrictEqual(both)
    expect(schema.parse({ anthropic: both.anthropic })).toStrictEqual({ anthropic: both.anthropic })
    expect(schema.parse({})).toStrictEqual({})
  })

  it.each([
    "https://models.example.test",
    "https://models.example.test:8443/proxy/v1",
    "http://localhost:8787/v1",
    "http://LOCALHOST:8787",
    "http://127.0.0.1:8787/v1",
    "http://[::1]:8787"
  ])("take the address %s", (address) => {
    expect(schema.safeParse({ openai: address }).success).toBe(true)
  })

  // A prompt sent over plain http to another machine could be read on the way: the core sends none, so it stores no such address.
  it.each([
    "http://models.example.test/v1",
    "http://192.168.1.20:8787/v1",
    "http://localhost.example.test:8787",
    "http://0.0.0.0:8787",
    "http://[::ffff:127.0.0.1]:8787"
  ])("refuse the address %s, which is plain http and not this Mac's own", (address) => {
    expect(schema.safeParse({ openai: address }).success).toBe(false)
  })

  it.each([
    ["an address that is not a URL", "models.example.test"],
    ["an address with no host", "https://"],
    ["an address of another scheme", "ftp://models.example.test"],
    ["a socket's address", "wss://models.example.test"],
    ["a file", "file:///tmp/models"],
    ["an address of 501 characters", `https://models.example.test/${"p".repeat(473)}`],
    ["an address that is a number", 8787],
    ["no address in the place of one", null]
  ])("refuse %s", (_label, address) => {
    expect(schema.safeParse({ openai: address }).success).toBe(false)
  })

  // Every client may read the settings, a window too, so a key must not be storable as part of one.
  it.each([
    "https://made-up-user:made-up-key@models.example.test",
    "https://made-up-key@models.example.test/v1",
    "http://:made-up-key@localhost:8787"
  ])("refuse the address %s, which carries a username or a password", (address) => {
    expect(schema.safeParse({ anthropic: address }).success).toBe(false)
  })

  it("refuse a provider no core has a key for", () => {
    expect(schema.safeParse({ "made-up-provider": "https://models.example.test" }).success).toBe(false)
  })
})

describe("the sources' endpoints", () => {
  const { schema } = SETTINGS["sources.endpoints"]

  it("start with none, so that each source is reached at its own address, and have a place for every source the protocol names and for no other", () => {
    expect(SETTINGS["sources.endpoints"].default).toEqual({})
    expect(schema.keyType.options).toEqual(SOURCE_NAMES)
    expect(schema.safeParse({ "made-up-source": "http://localhost:4010" }).success).toBe(false)
  })

  // Where a source's requests go decides who is handed its credential, so that is not a window's to change.
  it("are kept from every window", () => {
    expect(SETTINGS["sources.endpoints"].window).toBe(false)
    expect(WINDOW_SETTING_CHANGES_SCHEMA.safeParse({ "sources.endpoints": {} }).success).toBe(false)
    expect(SETTING_CHANGES_SCHEMA.safeParse({ "sources.endpoints": {} }).success).toBe(true)
  })

  it.each([
    "http://localhost:4010",
    "http://127.0.0.1:4010/graphql",
    "http://[::1]:4010",
    "https://localhost:4443/v1",
    "http://LOCALHOST:4010",
    "http://localhost"
  ])("take %s, which is on this Mac", (address) => {
    expect(schema.parse({ fixture: address })).toStrictEqual({ fixture: address })
  })

  // A source's credential goes with its requests, so an address on another machine is refused though it is encrypted.
  it.each([
    "https://api.example.test",
    "http://192.168.1.20:4010",
    "https://192.168.1.20:4443",
    "http://localhost.example.test:4010",
    "https://localhost.example.test:4443",
    "http://0.0.0.0:4010",
    "https://0.0.0.0:4443",
    "http://[::ffff:127.0.0.1]:4010",
    "https://[::ffff:127.0.0.1]:4443"
  ])("refuse %s, which is not this Mac's own", (address) => {
    expect(schema.safeParse({ fixture: address }).success).toBe(false)
  })

  // The rule is one of this Mac's three names, whole, and it judges by the names alone: what ends, begins or holds one
  // may be another machine's. Each is written with https, so that nothing but that rule refuses it.
  it.each([
    "https://notlocalhost:4443",
    "https://stand-in.localhost:4443",
    "https://localhost.:4443",
    "https://127.0.0.1.example.test:4443",
    "https://127.0.0.2:4443",
    "https://[::1:2]:4443",
    "https://[::]:4443"
  ])("refuse %s, which only looks like one of this Mac's three names", (address) => {
    expect(schema.safeParse({ fixture: address }).success).toBe(false)
  })

  it.each([
    ["an address on this Mac with a user name and a password in it", { fixture: "http://made-up-user:made-up-key@localhost:4010" }],
    ["a socket's address", { fixture: "ws://localhost:4010" }],
    ["a host with no scheme", { fixture: "localhost:4010" }],
    ["an empty address", { fixture: "" }],
    ["null in place of an address", { fixture: null }],
    ["one address in the place of the whole setting", "http://localhost:4010"]
  ])("refuse %s", (_label, value) => {
    expect(schema.safeParse(value).success).toBe(false)
  })

  it("take an address of 500 characters and refuse one of 501", () => {
    expect(schema.safeParse({ fixture: `http://localhost:4010/${"p".repeat(478)}` }).success).toBe(true)
    expect(schema.safeParse({ fixture: `http://localhost:4010/${"p".repeat(479)}` }).success).toBe(false)
  })
})

describe("the switch for noticing questions in a meeting", () => {
  const { schema } = SETTINGS["meeting.suggestions"]

  it("starts off, until the user turns it on", () => {
    expect(SETTINGS["meeting.suggestions"].default).toBe("off")
  })

  it("takes off and chips", () => {
    expect(["off", "chips"].map((value) => schema.parse(value))).toEqual(["off", "chips"])
  })

  it.each([
    ["a level it does not have", "auto"],
    ["true, as if it were a switch of on and off", true],
    ["chips in other letter case", "Chips"],
    ["null", null],
    ["no value at all", undefined]
  ])("refuses %s", (_label, value) => {
    expect(schema.safeParse(value).success).toBe(false)
  })

  it("lets a window change it", () => {
    expect(WINDOW_SETTING_CHANGES_SCHEMA.parse({ "meeting.suggestions": "chips" })).toStrictEqual({ "meeting.suggestions": "chips" })
  })
})

describe("the cap on what Kuroko spends by itself in any 24 hours", () => {
  const { schema } = SETTINGS["cost.dailyCapUsd"]

  it("is five dollars until it is changed", () => {
    expect(SETTINGS["cost.dailyCapUsd"].default).toBe(5)
  })

  // It decides what Kuroko spends and sends without being asked, so it is the command line's to change.
  it("is kept from every window", () => {
    expect(SETTINGS["cost.dailyCapUsd"].window).toBe(false)
    expect(WINDOW_SETTING_KEYS).not.toContain("cost.dailyCapUsd")
    expect(WINDOW_SETTING_CHANGES_SCHEMA.safeParse({ "cost.dailyCapUsd": 10 }).success).toBe(false)
    expect(SETTING_CHANGES_SCHEMA.parse({ "cost.dailyCapUsd": 10 })).toStrictEqual({ "cost.dailyCapUsd": 10 })
  })

  it("takes nothing, which pauses all such work, five dollars and a thousand", () => {
    expect([0, 5, 1_000].map((dollars) => schema.parse(dollars))).toEqual([0, 5, 1_000])
  })

  it.each([
    ["a cap below nothing", -0.01],
    ["a cap above a thousand dollars", 1_000.01],
    ["no cap at all", null],
    ["an amount written as text", "5"],
    ["an endless amount", Infinity],
    ["a number that is no number", NaN]
  ])("refuses %s", (_label, value) => {
    expect(schema.safeParse(value).success).toBe(false)
  })
})

describe("the second folder for the backups", () => {
  const { schema } = SETTINGS["backups.secondFolder"]

  it("starts with none named, and takes a folder named by its whole path, of 2 to 1,000 characters", () => {
    const folders = ["/a", "/Volumes/Made-up Disk #2/Kuroko 100% ?", `/Volumes/${"d".repeat(991)}`]

    expect(SETTINGS["backups.secondFolder"].default).toBeNull()
    expect(schema.parse(null)).toBeNull()
    expect(folders.map((folder) => schema.parse(folder))).toEqual(folders)
    expect(folders.map((folder) => folder.length)).toEqual([2, 38, 1_000])
  })

  // It decides where a copy of everything the core keeps is written, so that is not a window's to change.
  it("is kept from every window", () => {
    const change = { "backups.secondFolder": "/Volumes/Made-up Disk" }

    expect(SETTINGS["backups.secondFolder"].window).toBe(false)
    expect(WINDOW_SETTING_CHANGES_SCHEMA.safeParse(change).success).toBe(false)
    expect(SETTING_CHANGES_SCHEMA.parse(change)).toStrictEqual(change)
  })

  it.each([
    ["a folder of 1,001 characters", `/Volumes/${"d".repeat(992)}`],
    ["a folder named from wherever the core runs", "Volumes/Made-up Disk"],
    ["a folder under the home folder written with a tilde", "~/Kuroko"],
    ["an empty name", ""],
    ["the top of the disk, a name of 1 character", "/"],
    ["a name with a NUL in it", "/Volumes/Made-up\0Disk"],
    ["a list of folders", ["/Volumes/Made-up Disk"]],
    ["nothing", undefined]
  ])("refuses %s", (_label, value) => {
    expect(schema.safeParse(value).success).toBe(false)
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
  type Provider = "openai" | "anthropic"
  type RoleModel = { provider: Provider; model: string; effort: "none" | "low" | "medium" | "high" } | null
  interface Expected {
    "answer.notes": string
    "answer.withdraw": boolean
    "stt.provider": "assemblyai" | "deepgram" | null
    "stt.endpoints": { assemblyai?: string | undefined; deepgram?: string | undefined }
    "stt.keyterms": boolean
    "stt.ownTerms": string[]
    "stt.blockedTerms": string[]
    "meeting.brief": boolean
    "meeting.cue": boolean
    "models.roles": { "answer.fast": RoleModel; "answer.deep": RoleModel; classify: RoleModel; extract: RoleModel }
    "models.embedding": { provider: Provider; model: string; dimensions: number } | null
    "models.endpoints": { openai?: string; anthropic?: string }
    "sources.endpoints": Partial<Record<SourceName, string>>
    "sources.code": boolean
    "meeting.suggestions": "off" | "chips"
    "cost.dailyCapUsd": number
    "backups.secondFolder": string | null
  }

  expectTypeOf<SettingKey>().toEqualTypeOf<keyof Expected>()
  expectTypeOf<WindowSettingKey>().toEqualTypeOf<
    | "answer.notes"
    | "stt.provider"
    | "stt.keyterms"
    | "stt.ownTerms"
    | "stt.blockedTerms"
    | "meeting.brief"
    | "meeting.cue"
    | "models.roles"
    | "models.embedding"
    | "sources.code"
    | "meeting.suggestions"
  >()
  expectTypeOf<Settings>().toEqualTypeOf<Expected>()
  expectTypeOf<SettingChanges>().toEqualTypeOf<Partial<Expected>>()
})
