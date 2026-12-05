import * as z from "zod"

/** The names a key can have: one for each provider a core can be handed a key for. */
export const SECRET_NAMES = ["openai.apiKey", "anthropic.apiKey", "assemblyai.apiKey", "deepgram.apiKey"] as const

export type SecretName = (typeof SECRET_NAMES)[number]

/** What a key can be, however a core comes by it: 1 to 500 characters, none of them a line break. */
export const SECRET_VALUE_SCHEMA = z
  .string()
  .min(1)
  .max(500)
  // A dot matches every character but a line break, so a key that holds one is refused.
  .regex(/^.*$/)
