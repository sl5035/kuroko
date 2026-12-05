import { expect, expectTypeOf, it } from "vitest"
import { SECRET_NAMES, type SecretName } from "../src/secrets"

it("names the keys a core can be handed: two for answers and two for speech", () => {
  expect(SECRET_NAMES).toEqual(["openai.apiKey", "anthropic.apiKey", "assemblyai.apiKey", "deepgram.apiKey"])
  expectTypeOf<SecretName>().toEqualTypeOf<"openai.apiKey" | "anthropic.apiKey" | "assemblyai.apiKey" | "deepgram.apiKey">()
})

it("names each key once", () => {
  expect(new Set(SECRET_NAMES).size).toBe(SECRET_NAMES.length)
})
