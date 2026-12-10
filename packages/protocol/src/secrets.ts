import * as z from "zod"
import { SOURCE_SECRET_SLOTS, type SourceSecretSlot } from "./sources"

/** The names a key can have: one for each provider a core can be handed a key for. */
export const SECRET_NAMES = ["openai.apiKey", "anthropic.apiKey", "assemblyai.apiKey", "deepgram.apiKey"] as const

export type SecretName = (typeof SECRET_NAMES)[number]

/**
 * What a key can be, however a core comes by it: 1 to 1,024 characters, not all of them white space, each of them a visible
 * character of ASCII, a space or a tab. A key is sent in a header of every request, and a header's value is written with these alone.
 */
export const SECRET_VALUE_SCHEMA = z
  .string()
  // The check ends at an empty key, and below at a blank one: the rule after each would refuse the same key over again.
  .min(1, { abort: true })
  .max(1_024)
  .regex(/\S/, { abort: true })
  // No line break is among these, and neither is what a paste brings unseen or a masked key is shown with.
  .regex(/^[\t\x20-\x7E]*$/)

// Every slot a source's secret can be held under, of whichever source, each once.
const SLOTS = [...new Set(Object.values(SOURCE_SECRET_SLOTS).flat())]

/** A slot of some source's secrets: which source takes it is for whoever knows the account to say. */
export const SOURCE_SECRET_SLOT_SCHEMA = z.enum(SLOTS)

/** The name a secret of an account's source is kept under, in the vault and in a core's memory: `source.<account>.<slot>`. */
export type SourceSecretName = `source.${string}.${SourceSecretSlot}`

/**
 * What the name of a source's secret looks like. The account is one a core connected, whose id is 26 characters of
 * Crockford's base 32 and so holds no dot; the slot is a slot of some source. No other name is a source's secret's.
 */
export const SOURCE_SECRET_NAME_PATTERN = new RegExp(`^source\\.([0-9A-HJKMNP-TV-Z]{26})\\.(${SLOTS.join("|")})$`)

export function sourceSecretName(accountId: string, slot: SourceSecretSlot): SourceSecretName {
  return `source.${accountId}.${slot}`
}

/** The account and the slot a source's secret is named after, or undefined for a name of any other form. */
export function parseSourceSecretName(name: string): { accountId: string; slot: SourceSecretSlot } | undefined {
  const [, accountId, written] = SOURCE_SECRET_NAME_PATTERN.exec(name) ?? []
  const slot = SLOTS.find((known) => known === written)
  return accountId === undefined || slot === undefined ? undefined : { accountId, slot }
}
