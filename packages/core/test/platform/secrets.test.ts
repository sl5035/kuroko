import { describe, expect, test } from "vitest"
import { memorySecrets, secretsFromEnv } from "../../src/platform/secrets"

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
  test("names each provider's key the way the core does", () => {
    const env = {
      OPENAI_API_KEY: "o",
      ANTHROPIC_API_KEY: "a",
      GEMINI_API_KEY: "g",
      VOYAGE_API_KEY: "v",
      ASSEMBLYAI_API_KEY: "s",
      DEEPGRAM_API_KEY: "d"
    }

    expect(secretsFromEnv(env)).toEqual({
      "openai.apiKey": "o",
      "anthropic.apiKey": "a",
      "google.apiKey": "g",
      "voyage.apiKey": "v",
      "assemblyai.apiKey": "s",
      "deepgram.apiKey": "d"
    })
  })

  test("ignores variables that are empty, missing or not provider keys", () => {
    const env = { OPENAI_API_KEY: "", ANTHROPIC_API_KEY: undefined, DEEPGRAM_API_KEY: "d", PATH: "/usr/bin", GOOGLE_API_KEY: "not read" }

    expect(secretsFromEnv(env)).toEqual({ "deepgram.apiKey": "d" })
    expect(secretsFromEnv({})).toEqual({})
  })

  test("its result fills a store", () => {
    const secrets = memorySecrets(secretsFromEnv({ VOYAGE_API_KEY: "v" }))

    expect(secrets.names()).toEqual(["voyage.apiKey"])
  })
})
