import { seededRandom } from "@kuroko/core/bench"
import { describe, expect, test } from "vitest"
import {
  agreementOf,
  bootstrapDifference,
  BOOTSTRAP_RESAMPLES,
  holm,
  mcnemarExact,
  mean,
  percentile,
  weightedAgreementOf,
  wilsonInterval
} from "../../src/scoring/stats"
import { scriptedRandom } from "./support"

describe("the Wilson interval", () => {
  // With z = 1.959964 and 8 of 10: the centre is (0.8 + z²/20) / (1 + z²/10) = 0.716740, and the half-width
  // z / (1 + z²/10) × √(0.8 × 0.2 / 10 + z²/400) = 0.226577.
  test("of 8 out of 10 runs from 0.4902 to 0.9433", () => {
    const interval = wilsonInterval(8, 10)

    expect(interval?.low).toBeCloseTo(0.490163, 5)
    expect(interval?.high).toBeCloseTo(0.943317, 5)
  })

  // With p = 0.5 the centre stays at 0.5: the half-width is z / (1 + z²/2) × √(0.125 + z²/16) = 0.405469.
  test("of 1 out of 2 runs from 0.0945 to 0.9055", () => {
    const interval = wilsonInterval(1, 2)

    expect(interval?.low).toBeCloseTo(0.094531, 5)
    expect(interval?.high).toBeCloseTo(0.905469, 5)
  })

  // With no success the interval starts at 0 and ends at z² / (n + z²) = 3.841459 / 13.841459.
  test("of none out of 10 starts at 0, and of all 10 ends at 1", () => {
    expect(wilsonInterval(0, 10)?.low).toBe(0)
    expect(wilsonInterval(0, 10)?.high).toBeCloseTo(0.277533, 5)
    expect(wilsonInterval(10, 10)?.low).toBeCloseTo(0.722467, 5)
    expect(wilsonInterval(10, 10)?.high).toBe(1)
  })

  test("is none when nothing was counted", () => {
    expect(wilsonInterval(0, 0)).toBeNull()
  })
})

describe("the exact McNemar p-value", () => {
  // Twelve discordant pairs: P(X ≤ 2) = (1 + 12 + 66) / 4096, and twice that is 0.0386.
  test("of 10 and 2 discordant pairs is 0.0386, whichever side has the 10", () => {
    expect(mcnemarExact(10, 2)).toBeCloseTo(158 / 4096, 12)
    expect(mcnemarExact(10, 2)).toBeCloseTo(0.0386, 4)
    expect(mcnemarExact(2, 10)).toBeCloseTo(158 / 4096, 12)
  })

  test("is 1 when there are no discordant pairs", () => {
    expect(mcnemarExact(0, 0)).toBe(1)
  })

  // P(X ≤ 5) of ten is 638 / 1024: twice that is more than 1.
  test("is 1 for 5 and 5", () => {
    expect(mcnemarExact(5, 5)).toBe(1)
  })

  test("is 2 × 0.5⁵ for 5 and none, and 1 for a single pair", () => {
    expect(mcnemarExact(5, 0)).toBeCloseTo(0.0625, 12)
    expect(mcnemarExact(0, 1)).toBe(1)
  })

  test("stays a number for more pairs than a power of a half can hold", () => {
    expect(mcnemarExact(0, 2_000)).toBe(0)
    expect(mcnemarExact(1_500, 1_500)).toBe(1)
  })
})

describe("a percentile", () => {
  test("is none of no values, and the one value of one", () => {
    expect(percentile([], 0.5)).toBeNull()
    expect(percentile([7], 0)).toBe(7)
    expect(percentile([7], 0.95)).toBe(7)
    expect(percentile([7], 1)).toBe(7)
  })

  test("is the least value at 0 and the greatest at 1, whatever the order they come in", () => {
    expect(percentile([4, 1, 3, 2], 0)).toBe(1)
    expect(percentile([4, 1, 3, 2], 1)).toBe(4)
  })

  // Of four values the 95th percentile has the rank 3 × 0.95 = 2.85: 85 hundredths of the way from the third to the fourth.
  test("lies between the two nearest values in proportion", () => {
    expect(percentile([1, 2, 3, 4], 0.5)).toBe(2.5)
    expect(percentile([1, 2, 3, 4], 0.95)).toBeCloseTo(3.85, 12)
    expect(percentile([10, 20, 30], 0.5)).toBe(20)
  })

  test("at 0.95 of twenty-one values is the twentieth", () => {
    const values = Array.from({ length: 21 }, (_, index) => index * 100)

    expect(percentile(values, 0.95)).toBe(1_900)
  })
})

describe("a mean", () => {
  test("is none of no values", () => {
    expect(mean([])).toBeNull()
    expect(mean([1, 2, 6])).toBe(3)
  })
})

/** So many pairs of each cell of two graders' table. */
function pairs(bothCorrect: number, firstOnly: number, secondOnly: number, bothIncorrect: number): [boolean, boolean][] {
  const of = (count: number, pair: [boolean, boolean]): [boolean, boolean][] => Array.from({ length: count }, () => pair)
  return [
    ...of(bothCorrect, [true, true]),
    ...of(firstOnly, [true, false]),
    ...of(secondOnly, [false, true]),
    ...of(bothIncorrect, [false, false])
  ]
}

describe("the agreement of two graders", () => {
  // They agree on 35 of 50. The first calls 25 correct and the second 30, so chance alone would have them agree on
  // 0.5 × 0.6 + 0.5 × 0.4 = 0.5, and kappa is (0.7 − 0.5) / (1 − 0.5).
  test("over 20, 5, 10 and 15 answers is 0.7, with a kappa of 0.4", () => {
    const agreement = agreementOf(pairs(20, 5, 10, 15))

    expect(agreement.n).toBe(50)
    expect(agreement.agree).toBeCloseTo(0.7, 12)
    expect(agreement.kappa).toBeCloseTo(0.4, 12)
    expect(agreement.cells).toEqual({ bothCorrect: 20, firstOnly: 5, secondOnly: 10, bothIncorrect: 15 })
  })

  test("has a kappa of 1 when they agree on answers of both kinds, and of -1 when they never agree", () => {
    expect(agreementOf(pairs(3, 0, 0, 3))).toMatchObject({ agree: 1, kappa: 1 })
    expect(agreementOf(pairs(0, 4, 4, 0))).toMatchObject({ agree: 0, kappa: -1 })
  })

  test("has no kappa when chance alone would have them agree on everything", () => {
    expect(agreementOf(pairs(6, 0, 0, 0))).toMatchObject({ n: 6, agree: 1, kappa: null })
  })

  test("is nothing over no answers", () => {
    expect(agreementOf([])).toEqual({
      n: 0,
      agree: null,
      kappa: null,
      cells: { bothCorrect: 0, firstOnly: 0, secondOnly: 0, bothIncorrect: 0 }
    })
  })
})

describe("the weighted agreement of two graders", () => {
  // Five answers: two both call correct, each worth 2, one each calls correct alone, worth 1, and one both call incorrect,
  // worth 4. Of the weight of 10 they agree on 8; each calls 5 correct, so chance would have them agree on 0.5, and kappa
  // is (0.8 − 0.5) / (1 − 0.5).
  const PAIRS = [
    { first: true, second: true, weight: 2 },
    { first: true, second: true, weight: 2 },
    { first: true, second: false, weight: 1 },
    { first: false, second: true, weight: 1 },
    { first: false, second: false, weight: 4 }
  ]

  test("reads the cells, the share that agree and kappa from the weights, and counts the answers", () => {
    const agreement = weightedAgreementOf(PAIRS)

    expect(agreement.n).toBe(5)
    expect(agreement.cells).toEqual({ bothCorrect: 4, firstOnly: 1, secondOnly: 1, bothIncorrect: 4 })
    expect(agreement.agree).toBeCloseTo(0.8, 12)
    expect(agreement.kappa).toBeCloseTo(0.6, 12)
  })

  // Counted alike, they agree on 3 of 5; each calls 3 correct, so chance gives 0.36 + 0.16 = 0.52, and kappa is 0.08 / 0.48.
  test("is the agreement as counted when every answer weighs 1", () => {
    const counted = weightedAgreementOf(PAIRS.map((pair) => ({ ...pair, weight: 1 })))

    expect(counted).toEqual(agreementOf(PAIRS.map(({ first, second }) => [first, second])))
    expect(counted.agree).toBeCloseTo(0.6, 12)
    expect(counted.kappa).toBeCloseTo(1 / 6, 12)
  })

  test("is nothing when every answer weighs nothing", () => {
    expect(weightedAgreementOf([{ first: true, second: false, weight: 0 }])).toMatchObject({ n: 1, agree: null, kappa: null })
  })
})

describe("Holm's correction", () => {
  // Sorted, 0.005 × 4 = 0.02, 0.01 × 3 = 0.03, 0.03 × 2 = 0.06, and 0.04 × 1 = 0.04, which is raised to the 0.06 before it.
  test("multiplies the k-th smallest of m p-values by m − k + 1, never below one before it, in the order they came", () => {
    const corrected = holm([0.01, 0.04, 0.03, 0.005])

    expect(corrected.map((p) => Number(p.toFixed(12)))).toEqual([0.03, 0.06, 0.06, 0.02])
  })

  test("goes no higher than 1", () => {
    expect(holm([0.6, 0.7])).toEqual([1, 1])
  })

  test("multiplies two alike by 2 each", () => {
    expect(holm([0.02, 0.02])).toEqual([0.04, 0.04])
  })

  test("leaves a single p-value as it is, and has nothing to correct of none", () => {
    expect(holm([0.2])).toEqual([0.2])
    expect(holm([])).toEqual([])
  })
})

describe("the paired bootstrap", () => {
  const RIGHT_FIRST = { first: 1, second: 0, n: 1 }
  const RIGHT_SECOND = { first: 0, second: 1, n: 1 }

  // The four resamples differ by (2 − 0) / 2, (1 − 1) / 2, (0 − 2) / 2 and (1 − 1) / 2. Of -1, 0, 0 and 1 the 2.5th
  // percentile has the rank 3 × 0.025 = 0.075, and the 97.5th the rank 2.925.
  test("runs between the 2.5th and the 97.5th percentile of the resamples' differences", () => {
    const random = scriptedRandom([0, 0, 0, 1, 1, 1, 1, 0])

    const interval = bootstrapDifference([RIGHT_FIRST, RIGHT_SECOND], random, 4)

    expect(interval?.low).toBeCloseTo(-0.925, 12)
    expect(interval?.high).toBeCloseTo(0.925, 12)
  })

  // A unit that holds several pairs is drawn whole: the three resamples differ by (6 − 2) / 8, (0 − 4) / 4 and (3 − 3) / 6.
  test("pools the pairs of the units it drew", () => {
    const units = [
      { first: 3, second: 1, n: 4 },
      { first: 0, second: 2, n: 2 }
    ]

    const interval = bootstrapDifference(units, scriptedRandom([0, 0, 1, 1, 0, 1]), 3)

    expect(interval?.low).toBeCloseTo(-0.95, 12)
    expect(interval?.high).toBeCloseTo(0.475, 12)
  })

  test("draws as many units as there are, 10,000 times", () => {
    const random = scriptedRandom()

    bootstrapDifference([RIGHT_FIRST, RIGHT_SECOND, RIGHT_FIRST], random)

    expect(BOOTSTRAP_RESAMPLES).toBe(10_000)
    expect(random.draws()).toBe(30_000)
  })

  test("is the same for the same seed, and another for another", () => {
    const units = [RIGHT_FIRST, RIGHT_FIRST, RIGHT_SECOND, { first: 1, second: 1, n: 1 }, { first: 0, second: 0, n: 1 }]

    const interval = bootstrapDifference(units, seededRandom(7), 200)

    expect(bootstrapDifference(units, seededRandom(7), 200)).toEqual(interval)
    expect(bootstrapDifference(units, seededRandom(8), 200)).not.toEqual(interval)
  })

  test("is a single point when every unit differs alike, and none when there are no units", () => {
    expect(bootstrapDifference([RIGHT_FIRST, RIGHT_FIRST, RIGHT_FIRST], seededRandom(1))).toEqual({ low: 1, high: 1 })
    expect(bootstrapDifference([], seededRandom(1))).toBeNull()
  })
})
