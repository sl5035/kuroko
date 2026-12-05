import * as z from "zod"

/** The names a key can have: one for each provider a core can be handed a key for. */
export const SECRET_NAMES = ["openai.apiKey", "anthropic.apiKey", "assemblyai.apiKey", "deepgram.apiKey"] as const

export type SecretName = (typeof SECRET_NAMES)[number]

/**
 * What a key can be, however a core comes by it: 1 to 500 characters, not all of them white space, each of them a visible
 * character of ASCII, a space or a tab. A key is sent in a header of every request, and a header's value is written with these alone.
 */
export const SECRET_VALUE_SCHEMA = z
  .string()
  // The check ends at an empty key, and below at a blank one: the rule after each would refuse the same key over again.
  .min(1, { abort: true })
  .max(500)
  .regex(/\S/, { abort: true })
  // No line break is among these, and neither is what a paste brings unseen or a masked key is shown with.
  .regex(/^[\t\x20-\x7E]*$/)
