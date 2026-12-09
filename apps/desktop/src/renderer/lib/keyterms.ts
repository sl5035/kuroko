import type { MethodParams } from "@kuroko/protocol"
import { t } from "@shared/i18n"
import { counted } from "./diagnostics"

/** The most terms a list may hold, and what one term is held to: the limits of the protocol's settings, which a test holds these to. */
export const MOST_TERMS = 100
export const SHORTEST_TERM = 2
export const LONGEST_TERM = 50
export const MOST_WORDS = 6

/** The terms typed into a field, one to a line: each with no space around it and one between its words, and no empty line. */
export function termsTyped(text: string): string[] {
  return text
    .split("\n")
    .map((line) => line.trim().replace(/\s+/g, " "))
    .filter((line) => line !== "")
}

/** A list of terms as a field shows it: one to a line. */
export function termsAsText(terms: readonly string[]): string {
  return terms.join("\n")
}

/** Why a list of terms cannot be saved and what to do about it, or null for a list that can. */
export function termsProblemInWords(terms: readonly string[]): string | null {
  const over = terms.length - MOST_TERMS
  if (over === 1) return t("This list is 1 term too long to save: it holds 100 at the most. Take one out.")
  if (over > 1) return t("This list is {over} terms too long to save: it holds 100 at the most. Shorten it.", { over: counted(over) })
  const short = terms.find((term) => term.length < SHORTEST_TERM)
  if (short !== undefined) {
    return t("“{term}” is too short to save: a term has at least 2 characters. Lengthen it or take it out.", { term: short })
  }
  const long = terms.find((term) => term.length > LONGEST_TERM)
  if (long !== undefined) {
    return t("“{start}…” is too long to save: a term has at most 50 characters. Shorten it.", { start: long.slice(0, 20) })
  }
  const wordy = terms.find((term) => term.split(" ").length > MOST_WORDS)
  if (wordy !== undefined) return t("“{term}” has too many words to save: a term has at most six. Shorten it.", { term: wordy })
  return null
}

/** The two lists as their fields hold them. */
export interface TypedTerms {
  own: string[]
  blocked: string[]
}

/**
 * What flipping the switch sends the core. Switched on while a list is typed and not saved, it takes both lists along in the
 * one call: a name just typed into Never send is then not sent meanwhile.
 */
export function switchChanges(on: boolean, unsaved: TypedTerms | null): MethodParams<"settings.update">["changes"] {
  if (!on || unsaved === null) return { "stt.keyterms": on }
  return { "stt.keyterms": true, "stt.ownTerms": unsaved.own, "stt.blockedTerms": unsaved.blocked }
}
