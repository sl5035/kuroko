import { foldName, type NameMatch } from "../../store/aliases"
import { MOST_JUDGED_WORDS } from "./rules"

/** What the store makes of a name: everything it names, as the store's one lookup of names gives it. The wiring hands it in. */
export type NameLookup = (name: string) => readonly NameMatch[]

/** The most words of a line looked up together as one name. */
export const MOST_NAME_WORDS = 4

// Speech-to-text writes a key spelled out as single capitals: "E N G 142" is "ENG 142" before it is folded.
const SPELLED_OUT = /(?<![\p{L}\p{N}])[A-Z](?: [A-Z])+(?![\p{L}\p{N}])/gu

/**
 * The known things a line names, each once, in the order the line first names them: every run of one to four of its last 60
 * words, as names are folded, is looked up, and a run counts only when it names one thing alone.
 */
export function namesIn(text: string, lookUp: NameLookup): NameMatch[] {
  const words = foldName(text.replace(SPELLED_OUT, (letters) => letters.replaceAll(" ", "")))
    .split(" ")
    .filter((word) => word !== "")
    .slice(-MOST_JUDGED_WORDS)
  // Runs go by where they start and then by length, and a key set again keeps its first place in a map: so things come in
  // the order the line first names them.
  const runs = words.flatMap((_word, start) => {
    const longest = words.slice(start, start + MOST_NAME_WORDS)
    return longest.map((_last, index) => longest.slice(0, index + 1).join(" "))
  })
  const found = new Map<string, NameMatch>()
  for (const run of runs) {
    const matches = lookUp(run)
    const only = matches.length === 1 ? matches[0] : undefined
    if (only !== undefined) found.set(keyOf(only), only)
  }
  return [...found.values()]
}

function keyOf(match: NameMatch): string {
  return match.kind === "person" ? `person ${match.principalId}` : `entity ${match.entityId}`
}
