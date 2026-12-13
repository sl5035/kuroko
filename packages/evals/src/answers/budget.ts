import type { Excerpt } from "./evidence"
import { withLineDays, type LineDays } from "./lineDays"
import { excerptHead, excerptText } from "./prompt"

/** How many characters of excerpts a version filled to a budget is shown: about what rag-wide's block held at its median in practice. */
export const EVIDENCE_BUDGET = 12_000
/** How many hits the widest search the core answers brings: `search.query` takes no higher limit. */
export const DEEP_HITS = 50
/** How many of a question's picked chunks are opened at most: more than fit the budget, since one too long for what is left is passed over. */
export const MOST_PICKED = 100

const BETWEEN_PIECES = "\n\n".length

/**
 * The excerpts that fit a budget of characters, in their order: each next one is taken whose piece of the block, with its lines'
 * days and the blank line after it, still fits what is left.
 */
export function withinBudget(excerpts: readonly Excerpt[], days: LineDays, budget: number = EVIDENCE_BUDGET): Excerpt[] {
  const taken: Excerpt[] = []
  let left = budget
  for (const excerpt of excerpts) {
    const [dated = excerpt] = withLineDays([excerpt], days)
    const piece = `${excerptHead(dated, `E${taken.length + 1}`)}\n${excerptText(dated, true)}`
    if (piece.length + BETWEEN_PIECES > left) continue
    taken.push(excerpt)
    left -= piece.length + BETWEEN_PIECES
  }
  return taken
}
