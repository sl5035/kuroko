import { t } from "@shared/i18n"
import { counted } from "./diagnostics"

/** The most characters the notes may have: the limit of the protocol's setting, which a test holds this to. */
export const NOTES_LIMIT = 4_000

/** How long the notes are against the most they may be, in words. */
export function notesLengthInWords(text: string): string {
  return t("{count} of {limit} characters", { count: counted(text.length), limit: counted(NOTES_LIMIT) })
}

/** Why notes that are too long were not saved and what to do, or null for notes that fit. */
export function notesTooLongInWords(text: string): string | null {
  const over = text.length - NOTES_LIMIT
  if (over <= 0) return null
  return over === 1
    ? t("These notes are 1 character too long to save. Shorten them.")
    : t("These notes are {over} characters too long to save. Shorten them.", { over: counted(over) })
}
