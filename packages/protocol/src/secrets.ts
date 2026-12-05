import * as z from "zod"

/** The names a key can have: one for each provider a core can be handed a key for. */
export const SECRET_NAMES = ["openai.apiKey", "anthropic.apiKey", "assemblyai.apiKey", "deepgram.apiKey"] as const

export type SecretName = (typeof SECRET_NAMES)[number]

/** What a key can be, however a core comes by it: 1 to 500 characters with no line break, not all of them white space. */
export const SECRET_VALUE_SCHEMA = z
  .string()
  // The check ends at an empty key, and below at a blank one: the rule after each would refuse the same key over again.
  .min(1, { abort: true })
  .max(500)
  .regex(/\S/, { abort: true })
  // A dot matches every character but a line break, so a key that holds one is refused.
  .regex(/^.*$/)
