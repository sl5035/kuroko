import type { SecretName } from "@kuroko/protocol"
import { t } from "@shared/i18n"

/** One key a user can save: the name the core knows it by, whose it is, and what Kuroko uses it for. */
export interface KeyKind {
  name: SecretName
  provider: string
  use: string
}

// A line for each name the protocol has, which the compiler asks for: a window takes no list from the protocol's code.
const WORDS: Record<SecretName, Omit<KeyKind, "name">> = {
  "openai.apiKey": { provider: t("OpenAI"), use: t("Answers, and search by meaning") },
  "anthropic.apiKey": { provider: t("Anthropic"), use: t("Answers") },
  "assemblyai.apiKey": { provider: t("AssemblyAI"), use: t("Speech-to-text") },
  "deepgram.apiKey": { provider: t("Deepgram"), use: t("Speech-to-text") }
}

/** The keys a user can save, in the order the settings window lists them. */
export const KEY_KINDS: KeyKind[] = Object.entries(WORDS).map(([name, words]) => ({ name: name as SecretName, ...words }))

/** A key as it was typed or pasted, without the blanks and line breaks a paste brings around it. */
export function typedKey(text: string): string {
  return text.trim()
}
