import { METHODS, SECRET_NAMES, SOURCE_NAMES, SOURCE_SECRET_SLOTS } from "@kuroko/protocol"
import { describe, expect, test } from "vitest"
import { memorySecrets, SECRET_VARIABLES, secretsFromEnv, sourceSecretFromEnv, sourceSecretVariable } from "../../src/platform/secrets"

describe("memorySecrets", () => {
  test("starts empty unless given values", () => {
    const secrets = memorySecrets()

    expect(secrets.names()).toEqual([])
    expect(secrets.has("openai.apiKey")).toBe(false)
    expect(secrets.get("openai.apiKey")).toBeUndefined()
  })

  test("holds what it was given and what is set later", () => {
    const secrets = memorySecrets({ "openai.apiKey": "first" })
    secrets.set("slack.token", "second")

    expect(secrets.get("openai.apiKey")).toBe("first")
    expect(secrets.get("slack.token")).toBe("second")
    expect(secrets.has("slack.token")).toBe(true)
    expect(secrets.names()).toEqual(["openai.apiKey", "slack.token"])
  })

  test("setting a name again replaces its value", () => {
    const secrets = memorySecrets({ "openai.apiKey": "first" })
    secrets.set("openai.apiKey", "replaced")

    expect(secrets.get("openai.apiKey")).toBe("replaced")
    expect(secrets.names()).toEqual(["openai.apiKey"])
  })

  test("setting null forgets the name", () => {
    const secrets = memorySecrets({ "openai.apiKey": "first", "slack.token": "second" })
    secrets.set("openai.apiKey", null)
    secrets.set("never.there", null)

    expect(secrets.has("openai.apiKey")).toBe(false)
    expect(secrets.get("openai.apiKey")).toBeUndefined()
    expect(secrets.names()).toEqual(["slack.token"])
  })

  test("does not share state with the object it was given, or with another store", () => {
    const initial = { "openai.apiKey": "first" }
    const secrets = memorySecrets(initial)
    secrets.set("openai.apiKey", "changed")
    secrets.set("slack.token", "second")

    expect(initial).toEqual({ "openai.apiKey": "first" })
    expect(memorySecrets().names()).toEqual([])
  })
})

describe("secretsFromEnv", () => {
  test("names each key the way the protocol does", () => {
    const env = { OPENAI_API_KEY: "o", ANTHROPIC_API_KEY: "a", ASSEMBLYAI_API_KEY: "s", DEEPGRAM_API_KEY: "d" }

    expect(secretsFromEnv(env)).toEqual({
      "openai.apiKey": "o",
      "anthropic.apiKey": "a",
      "assemblyai.apiKey": "s",
      "deepgram.apiKey": "d"
    })
  })

  test("ignores variables that are empty, missing or not the keys' own", () => {
    const env = {
      OPENAI_API_KEY: "",
      ANTHROPIC_API_KEY: undefined,
      DEEPGRAM_API_KEY: "d",
      PATH: "/usr/bin",
      GEMINI_API_KEY: "not read",
      VOYAGE_API_KEY: "not read",
      "deepgram.apiKey": "not read"
    }

    expect(secretsFromEnv(env)).toEqual({ "deepgram.apiKey": "d" })
    expect(secretsFromEnv({})).toEqual({})
  })

  test("its result fills a store", () => {
    const secrets = memorySecrets(secretsFromEnv({ ASSEMBLYAI_API_KEY: "s" }))

    expect(secrets.names()).toEqual(["assemblyai.apiKey"])
  })

  // A file of variables whose lines end as another system ends them leaves a carriage return on every value it sets.
  test("takes a key without the white space around it, and with the spaces and tabs that lie inside it", () => {
    const env = {
      OPENAI_API_KEY: "made-up-quoll-key\r",
      ANTHROPIC_API_KEY: "  made-up-numbat-key\t",
      ASSEMBLYAI_API_KEY: "\uFEFFmade-up-wombat-key\r\n",
      DEEPGRAM_API_KEY: "made up\tkey"
    }

    expect(secretsFromEnv(env)).toEqual({
      "openai.apiKey": "made-up-quoll-key",
      "anthropic.apiKey": "made-up-numbat-key",
      "assemblyai.apiKey": "made-up-wombat-key",
      "deepgram.apiKey": "made up\tkey"
    })
  })

  test.each([
    ["a space", " "],
    ["spaces and tabs", " \t  \t"],
    ["a carriage return", "\r"],
    ["a line feed", "\n"],
    ["line ends and spaces", " \r\n \r\n"]
  ])("counts a variable that holds nothing but %s as unset", (_label, blank) => {
    expect(secretsFromEnv({ OPENAI_API_KEY: blank, DEEPGRAM_API_KEY: "d" })).toEqual({ "deepgram.apiKey": "d" })
  })

  test.each([
    ["a line feed inside it", "made-up\nkey"],
    ["a carriage return inside it", "made-up\rkey"],
    ["a line separator inside it", `made-up${String.fromCharCode(0x2028)}key`],
    ["an ellipsis inside it", `made-up${String.fromCharCode(0x2026)}key`],
    ["a zero-width space at its end", `made-up-key${String.fromCharCode(0x200b)}`],
    ["an escape character inside it", `made-up${String.fromCharCode(0x1b)}key`],
    ["a zero-width space inside it", `made-up${String.fromCharCode(0x200b)}key`],
    ["the ellipsis of a masked key inside it", `made-up-${String.fromCharCode(0x2026)}x9Qf`],
    ["a no-break space inside it", `made-up${String.fromCharCode(0xa0)}key`],
    ["a NUL inside it", `made-up${String.fromCharCode(0)}key`],
    ["1,025 characters", "k".repeat(1_025)],
    ["1,500 characters", "k".repeat(1_500)]
  ])("takes no key from a variable with %s, which is not what a key can be", (_label, value) => {
    expect(secretsFromEnv({ OPENAI_API_KEY: value, DEEPGRAM_API_KEY: "d" })).toEqual({ "deepgram.apiKey": "d" })
  })

  test("takes a key of 1,024 characters, and one that is 1,024 once the white space around it is dropped", () => {
    const longest = "k".repeat(1_024)

    expect(secretsFromEnv({ OPENAI_API_KEY: longest, ANTHROPIC_API_KEY: ` ${longest}\r\n` })).toEqual({
      "openai.apiKey": longest,
      "anthropic.apiKey": longest
    })
  })

  // A core must not hold from its environment what it would refuse over its socket.
  test("takes nothing that secrets.set would refuse", () => {
    const ellipsis = String.fromCharCode(0x2026)
    const values = [
      "made-up-key",
      "made-up-key\r",
      " ",
      "\r",
      "\n",
      "",
      "made-up\nkey",
      "k".repeat(1_024),
      "k".repeat(1_025),
      " \t ",
      ellipsis
    ]
    const taken = values.flatMap((value) => Object.values(secretsFromEnv({ OPENAI_API_KEY: value })))

    expect(taken).toEqual(["made-up-key", "made-up-key", "k".repeat(1_024)])
    for (const value of taken) expect(METHODS["secrets.set"].params.safeParse({ name: "openai.apiKey", value }).success).toBe(true)
  })
})

describe("the table of the keys' variables", () => {
  // A name without a variable could never be set without the app; a variable without a name would fill a key nothing asks for.
  test("pairs every name a key can have with a variable, and holds no other name", () => {
    expect(Object.keys(SECRET_VARIABLES)).toEqual([...SECRET_NAMES])
  })

  test("gives each name a variable of its own, written the way such variables are", () => {
    const variables = Object.values(SECRET_VARIABLES)

    expect(new Set(variables).size).toBe(variables.length)
    for (const variable of variables) expect(variable).toMatch(/^[A-Z]+_API_KEY$/)
  })

  test("is the whole of what a core reads its keys from", () => {
    const everyVariable = Object.fromEntries(Object.values(SECRET_VARIABLES).map((variable) => [variable, `key of ${variable}`]))

    expect(secretsFromEnv(everyVariable)).toEqual(
      Object.fromEntries(SECRET_NAMES.map((name) => [name, `key of ${SECRET_VARIABLES[name]}`]))
    )
  })
})

describe("the variable a source's secret is read from", () => {
  test("is named after the source and the slot, in capitals, with an underscore before each capital letter of the slot", () => {
    expect(sourceSecretVariable("fixture", "token")).toBe("KUROKO_SOURCE_FIXTURE_TOKEN")
    expect(sourceSecretVariable("linear", "apiKey")).toBe("KUROKO_SOURCE_LINEAR_API_KEY")
    expect(sourceSecretVariable("github", "token")).toBe("KUROKO_SOURCE_GITHUB_TOKEN")
    expect(sourceSecretVariable("quollbase", "appUserToken")).toBe("KUROKO_SOURCE_QUOLLBASE_APP_USER_TOKEN")
  })

  // Two sources may keep a slot of one name: a variable of both would hand one vendor's credential to an account of the other.
  test("is each slot's own, whichever source keeps it, and neither a key's variable nor another of Kuroko's", () => {
    const variables = SOURCE_NAMES.flatMap((source) => SOURCE_SECRET_SLOTS[source].map((slot) => sourceSecretVariable(source, slot)))

    expect(new Set(variables).size).toBe(variables.length)
    for (const variable of variables) expect(variable).toMatch(/^KUROKO_SOURCE_[A-Z]+(_[A-Z]+)+$/)
    expect(variables.filter((variable) => Object.values(SECRET_VARIABLES).includes(variable))).toEqual([])
  })

  // A file of variables whose lines end as another system ends them leaves a carriage return on every value it sets.
  test("holds a secret that is taken without the white space around it", () => {
    expect(sourceSecretFromEnv({ KUROKO_SOURCE_FIXTURE_TOKEN: " tok-a\r" }, "fixture", "token")).toBe("tok-a")
    expect(sourceSecretFromEnv({ KUROKO_SOURCE_LINEAR_API_KEY: "\tmade-up quoll-token\r\n" }, "linear", "apiKey")).toBe(
      "made-up quoll-token"
    )
  })

  test.each([
    ["is missing", {}],
    ["is set to nothing", { KUROKO_SOURCE_FIXTURE_TOKEN: undefined }],
    ["is empty", { KUROKO_SOURCE_FIXTURE_TOKEN: "" }],
    ["holds nothing but spaces and line ends", { KUROKO_SOURCE_FIXTURE_TOKEN: " \t\r\n" }],
    ["holds a line feed inside its value", { KUROKO_SOURCE_FIXTURE_TOKEN: "made-up\ntoken" }],
    ["holds an escape character", { KUROKO_SOURCE_FIXTURE_TOKEN: `made-up${String.fromCharCode(0x1b)}token` }],
    ["holds 1,025 characters", { KUROKO_SOURCE_FIXTURE_TOKEN: "k".repeat(1_025) }]
  ])("counts a variable that %s as unset", (_label, env) => {
    expect(sourceSecretFromEnv(env, "fixture", "token")).toBeUndefined()
  })

  test("holds a secret of 1,024 characters, and one that is 1,024 once the white space around it is dropped", () => {
    const longest = "k".repeat(1_024)

    expect(sourceSecretFromEnv({ KUROKO_SOURCE_FIXTURE_TOKEN: longest }, "fixture", "token")).toBe(longest)
    expect(sourceSecretFromEnv({ KUROKO_SOURCE_FIXTURE_TOKEN: ` ${longest}\r\n` }, "fixture", "token")).toBe(longest)
  })

  test("is read for its own source and slot alone: not another source's, a key's or the slot's bare name", () => {
    const env = {
      KUROKO_SOURCE_GITHUB_TOKEN: "tok-a",
      KUROKO_SOURCE_FIXTURE_API_KEY: "tok-b",
      KUROKO_SOURCE_TOKEN: "tok-c",
      KUROKO_FIXTURE_TOKEN: "tok-d",
      OPENAI_API_KEY: "tok-e",
      token: "tok-f",
      "source.fixture.token": "tok-g"
    }

    expect(sourceSecretFromEnv(env, "fixture", "token")).toBeUndefined()
    expect(sourceSecretFromEnv(env, "github", "token")).toBe("tok-a")
  })

  // A command must not hand a core from its environment what the core would refuse over its socket.
  test("holds nothing that sources.setSecret would refuse", () => {
    const ellipsis = String.fromCharCode(0x2026)
    const values = ["tok-a", "tok-a\r", " ", "\r", "\n", "", "made-up\ntoken", "k".repeat(1_024), "k".repeat(1_025), " \t ", ellipsis]
    const taken = values.flatMap((value) => sourceSecretFromEnv({ KUROKO_SOURCE_FIXTURE_TOKEN: value }, "fixture", "token") ?? [])

    expect(taken).toEqual(["tok-a", "tok-a", "k".repeat(1_024)])
    for (const value of taken) {
      expect(METHODS["sources.setSecret"].params.safeParse({ accountId: "acct-own", slot: "token", value }).success).toBe(true)
    }
  })

  test("is read by no core at its start: the keys' variables are all a core takes from its environment", () => {
    expect(secretsFromEnv({ KUROKO_SOURCE_FIXTURE_TOKEN: "made-up-quoll-token", DEEPGRAM_API_KEY: "d" })).toEqual({
      "deepgram.apiKey": "d"
    })
  })
})
