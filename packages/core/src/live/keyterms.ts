import { foldName } from "../store/aliases"
import type { SttProviderName } from "./stt/types"

/**
 * Says what a stream at a provider is to listen for now: the terms in the order they matter, no more than that provider is
 * sent, and none while the user has key terms switched off.
 */
export type KeytermSource = (provider: SttProviderName) => string[]

/** The most key terms a stream at each provider is sent: Deepgram's own advice is 20 to 50, and AssemblyAI refuses more than 100. */
export const KEYTERM_LIMITS: Readonly<Record<SttProviderName, number>> = { assemblyai: 100, deepgram: 50 }

// AssemblyAI ignores a term of more than 50 characters and takes six words in one at the most; Deepgram is held to the same.
const SHORTEST_KEYTERM = 2
const LONGEST_KEYTERM = 50
const MOST_WORDS = 6
// Two or three letters stand in many names by chance: a blocked term that short stops a term only where it is a word of its own.
const SHORTEST_BLOCKED_INSIDE = 4

/** What a list of key terms is held to. */
export interface KeytermRules {
  /** How many terms the list may hold. */
  limit: number
  /** Names and words that are never sent, alone or inside a longer term. */
  blocked: readonly string[]
}

/**
 * Chooses the key terms from groups of candidates, the group that matters most first, until the list is full: a group is
 * asked for only while there is room. A candidate is left out when it is shorter than 2 characters, longer than 50 or of more
 * than six words, when a term chosen before it is the same name, or when it holds a blocked one.
 */
export function chooseKeyterms(groups: readonly (() => readonly string[])[], { limit, blocked }: KeytermRules): string[] {
  const banned = blocked.map(foldName).filter((folded) => folded !== "")
  const taken = new Set<string>()
  const chosen: string[] = []
  for (const group of groups) {
    if (chosen.length >= limit) break
    for (const candidate of group()) {
      const term = candidate.trim().replace(/\s+/g, " ")
      const folded = foldName(term)
      if (!fits(term) || folded === "" || taken.has(folded) || banned.some((ban) => holds(folded, ban))) continue
      taken.add(folded)
      chosen.push(term)
      if (chosen.length >= limit) break
    }
  }
  return chosen
}

function fits(term: string): boolean {
  return term.length >= SHORTEST_KEYTERM && term.length <= LONGEST_KEYTERM && term.split(" ").length <= MOST_WORDS
}

// A blocked name is looked for by its letters and digits alone, so that no spelling of its spaces, hyphens and capitals hides it.
function lettersOf(folded: string): string {
  return folded.replaceAll(" ", "")
}

// Whether a folded name holds a folded blocked one: its letters in a row anywhere, or as whole words when it is a short one.
function holds(folded: string, ban: string): boolean {
  const letters = lettersOf(ban)
  return letters.length < SHORTEST_BLOCKED_INSIDE ? ` ${folded} `.includes(` ${ban} `) : lettersOf(folded).includes(letters)
}
