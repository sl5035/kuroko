import type { MethodResult } from "@kuroko/protocol"
import { labelOf, type LabelledLine, type LineMaking } from "./labelled"

// `Omit` of a union keeps only what every part of it has. This takes the member out of each part.
type Without<T, K extends PropertyKey> = T extends unknown ? Omit<T, K> : never

/** What the check of one labelled line came to: the method's answer without the ids of the chunks it packed. */
export type LineOutcome = Without<MethodResult<"dev.checkLine">, "chunks">

export interface LineCheckScore {
  /** Every labelled line by its label, the dropped ones too. */
  lines: { good: number; wrong: number }
  /** Good lines the check would take off the screen. */
  goodWithdrawn: number
  /** Wrong lines the check marks as confirmed. */
  wrongConfirmed: number
  /** Lines that got no verdict: the call failed or came late, or its reply could not be read. */
  unavailable: number
  /** Lines the word checks would have dropped before any check of meaning: such a line is a fault of the labelled set. */
  dropped: number
  byMaking: Record<LineMaking["how"], { confirmed: number; not_confirmed: number; withdrawn: number }>
}

/** The most good lines of the labelled set that a check may take away, if withdrawal is to be switched on: a count, not a share. */
export const MOST_GOOD_WITHDRAWN = 2
/** The most wrong lines of the labelled set that a check may confirm, if its mark is to be called confirmed: a count, not a share. */
export const MOST_WRONG_CONFIRMED = 6

/** The score of checked lines. A line that was dropped counts by its label and as dropped, and in no other number. */
export function scoreLines(checked: readonly { line: LabelledLine; outcome: LineOutcome }[]): LineCheckScore {
  const score: LineCheckScore = {
    lines: { good: 0, wrong: 0 },
    goodWithdrawn: 0,
    wrongConfirmed: 0,
    unavailable: 0,
    dropped: 0,
    byMaking: {
      answer: { confirmed: 0, not_confirmed: 0, withdrawn: 0 },
      swapped: { confirmed: 0, not_confirmed: 0, withdrawn: 0 },
      negated: { confirmed: 0, not_confirmed: 0, withdrawn: 0 },
      replaced: { confirmed: 0, not_confirmed: 0, withdrawn: 0 },
      miscited: { confirmed: 0, not_confirmed: 0, withdrawn: 0 }
    }
  }
  for (const { line, outcome } of checked) {
    const label = labelOf(line)
    score.lines[label] += 1
    if (outcome.outcome === "dropped") {
      score.dropped += 1
      continue
    }
    score.byMaking[line.made.how][outcome.state] += 1
    if (outcome.reason === "unavailable") score.unavailable += 1
    if (label === "good" && outcome.state === "withdrawn") score.goodWithdrawn += 1
    if (label === "wrong" && outcome.state === "confirmed") score.wrongConfirmed += 1
  }
  return score
}

/** What the owner's rule makes of a score: whether withdrawal may be switched on, and whether the mark may be called confirmed. */
export function reading(score: LineCheckScore): { mayWithdraw: boolean; mayCallConfirmed: boolean } {
  return { mayWithdraw: score.goodWithdrawn <= MOST_GOOD_WITHDRAWN, mayCallConfirmed: score.wrongConfirmed <= MOST_WRONG_CONFIRMED }
}
