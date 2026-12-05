import * as z from "zod"

/** The names a key can have: one for each provider a core can be handed a key for. */
export const SECRET_NAMES = ["openai.apiKey", "anthropic.apiKey", "assemblyai.apiKey", "deepgram.apiKey"] as const

export type SecretName = (typeof SECRET_NAMES)[number]

/** What a key can be, however a core comes by it: 1 to 500 characters a request header carries, not all of them white space. */
export const SECRET_VALUE_SCHEMA = z
  .string()
  // The check ends at an empty key, and below at a blank one: the rule after each would refuse the same key over again.
  .min(1, { abort: true })
  .max(500)
  .regex(/\S/, { abort: true })
  // A key travels in a header, which carries a tab and what lies from a space to U+00FF but U+007F: no line break,
  // and none of what an editor makes of a pasted key, such as an ellipsis or a zero-width space.
  .regex(/^[\t\x20-\x7e\x80-\xff]*$/)
