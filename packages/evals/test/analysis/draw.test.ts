import { describe, expect, test } from "vitest"
import { allocate, DEFAULT_DRAW, drawStratified, STRATA, STRATUM_SHARES, type Drawable, type Stratum } from "../../src/analysis/draw"

const SHARES = STRATA.map((stratum) => STRATUM_SHARES[stratum])

/** So many answers in each stratum, named `<stratum>-<n>`. */
function population(sizes: Record<Stratum, number>): Drawable[] {
  return STRATA.flatMap((stratum) => Array.from({ length: sizes[stratum] }, (_, index) => ({ key: `${stratum}-${index}`, stratum })))
}

function countsOf(drawn: readonly Drawable[]): Record<Stratum, number> {
  return Object.fromEntries(STRATA.map((stratum) => [stratum, drawn.filter((one) => one.stratum === stratum).length])) as Record<
    Stratum,
    number
  >
}

describe("the shares of a draw", () => {
  test("are 40% of the answers graded incorrect, and 30% each of the disputed and the settled", () => {
    expect(STRATUM_SHARES).toEqual({ incorrect: 0.4, disputed: 0.3, settled: 0.3 })
    expect(DEFAULT_DRAW).toBe(200)
  })

  test("of 200 from strata that can take them are 80, 60 and 60", () => {
    expect(allocate([133, 322, 1190], SHARES, 200)).toEqual([80, 60, 60])
  })

  // 7 × 0.4 = 2.8 and 7 × 0.3 = 2.1 round down to 2, 2 and 2; of the one left, the largest share takes it.
  test("round down, and give what is left to the largest share", () => {
    expect(allocate([100, 100, 100], SHARES, 7)).toEqual([3, 2, 2])
  })

  // The first takes its 50 of the 80 it was given, and the 30 left are shared out 15 and 15.
  test("give what a stratum is too small to take to the others by their shares", () => {
    expect(allocate([50, 300, 1000], SHARES, 200)).toEqual([50, 75, 75])
  })

  // 11 × 0.4 = 4.4 is more than the 1 there is; 11 × 0.3 = 3.3 each, so 3 and 3, and the 4 left are 2 and 2.
  test("share out again until the count is reached", () => {
    expect(allocate([1, 100, 100], SHARES, 11)).toEqual([1, 5, 5])
  })

  test("are every answer where the strata hold fewer than asked for, and nothing of an empty stratum", () => {
    expect(allocate([5, 2, 1], SHARES, 200)).toEqual([5, 2, 1])
    expect(allocate([0, 100, 100], SHARES, 10)).toEqual([0, 5, 5])
    expect(allocate([0, 0, 0], SHARES, 10)).toEqual([0, 0, 0])
  })
})

describe("a stratified draw", () => {
  const SIZES = { incorrect: 133, disputed: 322, settled: 1190 }

  test("takes from each stratum as many as its share gives it, and says each stratum's size, draw and weight", () => {
    const { drawn, strata } = drawStratified(population(SIZES), 200, 1)

    expect(countsOf(drawn)).toEqual({ incorrect: 80, disputed: 60, settled: 60 })
    expect(strata.map(({ stratum, answers, drawn: taken, weight }) => ({ stratum, answers, taken, weight }))).toEqual([
      { stratum: "incorrect", answers: 133, taken: 80, weight: 133 / 80 },
      { stratum: "disputed", answers: 322, taken: 60, weight: 322 / 60 },
      { stratum: "settled", answers: 1190, taken: 60, weight: 1190 / 60 }
    ])
  })

  test("draws each answer once, of those it was given", () => {
    const answers = population(SIZES)
    const { drawn } = drawStratified(answers, 200, 1)

    expect(new Set(drawn.map(({ key }) => key)).size).toBe(200)
    expect(drawn.every((one) => answers.includes(one))).toBe(true)
  })

  test("is the same for the same seed, whatever the order the answers come in, and another for another seed", () => {
    const answers = population(SIZES)
    const keys = (seed: number, given: readonly Drawable[]): string[] => drawStratified(given, 200, seed).drawn.map(({ key }) => key)

    expect(keys(1, answers.toReversed())).toEqual(keys(1, answers))
    expect(keys(2, answers)).not.toEqual(keys(1, answers))
  })

  test("mixes the strata, so that where an answer stands says nothing of its stratum", () => {
    const { drawn } = drawStratified(population(SIZES), 200, 1)
    const firstHalf = countsOf(drawn.slice(0, 100))

    expect(Object.values(firstHalf).every((count) => count > 0)).toBe(true)
    expect(drawn.map(({ stratum }) => stratum)).not.toEqual(drawn.map(({ stratum }) => stratum).sort())
  })

  test("gives a stratum that nothing was drawn from no weight", () => {
    const { strata } = drawStratified(population({ incorrect: 3, disputed: 0, settled: 4 }), 5, 1)

    expect(strata.map(({ drawn: taken, weight }) => [taken, weight])).toEqual([
      [3, 1],
      [0, null],
      [2, 2]
    ])
  })
})
