import { seededRandom } from "@kuroko/core/bench"
import { HAND_GRADE_SEED, inOrder, shuffled } from "../scoring/handGrade"

/**
 * The strata answers are drawn from for grading by hand, by the AI grader's verdict on the answer and on the other versions'
 * answers to its question: the first two are drawn more often than their size alone would have them drawn.
 */
export const STRATA = ["incorrect", "disputed", "settled"] as const
export type Stratum = (typeof STRATA)[number]

/** What puts an answer in each stratum. */
export const STRATUM_MEANINGS: Readonly<Record<Stratum, string>> = {
  incorrect: "the AI grader called the answer incorrect",
  disputed: "the AI grader called the answer correct and the answer of another version to its question incorrect",
  settled: "the AI grader called the answer correct and the answers of every version to its question correct"
}

/** The share of a draw each stratum is given; what a stratum is too small to take goes to the others by their shares. */
export const STRATUM_SHARES: Readonly<Record<Stratum, number>> = { incorrect: 0.4, disputed: 0.3, settled: 0.3 }

/** How many answers are drawn unless told otherwise. */
export const DEFAULT_DRAW = 200
/** The seed the draw and its order are fixed by. */
export const DRAW_SEED = HAND_GRADE_SEED

/** One stratum of a draw: how many answers it holds and how many were drawn, each drawn one standing for `weight` answers. */
export interface StratumDraw {
  stratum: Stratum
  meaning: string
  share: number
  answers: number
  drawn: number
  /** The answers over those drawn; null when none was. */
  weight: number | null
}

/** An answer to draw, by what names it, in its stratum. */
export interface Drawable {
  key: string
  stratum: Stratum
}

/**
 * How many of each size to draw for `n` in all, or every one where the sizes hold fewer: the shares of `n` rounded down, then a
 * stratum at a time to the one of the largest share, and what a stratum cannot take shared out again among the others.
 */
export function allocate(sizes: readonly number[], shares: readonly number[], n: number): number[] {
  const drawn = sizes.map(() => 0)
  let left = Math.min(
    n,
    sizes.reduce((sum, size) => sum + size, 0)
  )
  while (left > 0) {
    const open = sizes.flatMap((size, index) => ((drawn[index] ?? 0) < size ? [index] : []))
    const weight = open.reduce((sum, index) => sum + (shares[index] ?? 0), 0)
    let given = 0
    for (const index of open) {
      const room = (sizes[index] ?? 0) - (drawn[index] ?? 0)
      const take = Math.min(room, Math.floor((left * (shares[index] ?? 0)) / weight))
      drawn[index] = (drawn[index] ?? 0) + take
      given += take
    }
    if (given === 0) {
      // Every share of what is left is below one answer: the largest share takes one, the first of them where two are alike.
      const largest = open.reduce((best, index) => ((shares[index] ?? 0) > (shares[best] ?? 0) ? index : best))
      drawn[largest] = (drawn[largest] ?? 0) + 1
      given = 1
    }
    left -= given
  }
  return drawn
}

/**
 * Draws `n` answers, each stratum by its share, in an order fixed by the seed whatever the order the answers come in, and mixed
 * so that where an answer stands in the draw says nothing of its stratum.
 */
export function drawStratified<T extends Drawable>(
  answers: readonly T[],
  n: number,
  seed: number = DRAW_SEED
): { drawn: T[]; strata: StratumDraw[] } {
  const random = seededRandom(seed)
  const sorted = [...answers].sort((a, b) => inOrder(a.key, b.key))
  const members = STRATA.map((stratum) => sorted.filter((answer) => answer.stratum === stratum))
  const counts = allocate(
    members.map((member) => member.length),
    STRATA.map((stratum) => STRATUM_SHARES[stratum]),
    n
  )
  const taken = members.flatMap((member, index) => shuffled(member, random).slice(0, counts[index] ?? 0))
  const strata = STRATA.map((stratum, index) => {
    const [answersIn, drawnIn] = [members[index]?.length ?? 0, counts[index] ?? 0]
    const weight = drawnIn === 0 ? null : answersIn / drawnIn
    return { stratum, meaning: STRATUM_MEANINGS[stratum], share: STRATUM_SHARES[stratum], answers: answersIn, drawn: drawnIn, weight }
  })
  return { drawn: shuffled(taken, random), strata }
}
