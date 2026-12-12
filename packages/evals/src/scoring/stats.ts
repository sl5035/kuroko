import type { Random } from "@kuroko/core/bench"

/** The two ends of an interval around a share or a difference of shares. */
export interface Interval {
  low: number
  high: number
}

/** How two graders of the same answers agree, each grade being correct or not. */
export interface Agreement {
  n: number
  /** The share of the answers both graded alike; null when there are none. */
  agree: number | null
  /** Cohen's kappa; null when there are no answers, or when chance alone would have the two agree on every one. */
  kappa: number | null
  cells: { bothCorrect: number; firstOnly: number; secondOnly: number; bothIncorrect: number }
}

/** What one unit of a paired resample holds: how many of its pairs each side got right, and how many pairs it has. */
export interface PairedUnit {
  first: number
  second: number
  n: number
}

/** How often a paired bootstrap draws its units again. */
export const BOOTSTRAP_RESAMPLES = 10_000

// The point of the normal distribution that leaves 2.5% above it.
const Z_95 = 1.959963984540054
// The power of two a running sum is brought down by, well inside what a number can hold.
const SCALE_STEP = 512
const LOWER_END = 0.025
const UPPER_END = 0.975

/** The Wilson score interval at 95% of `successes` out of `n`; null when nothing was counted. */
export function wilsonInterval(successes: number, n: number): Interval | null {
  if (n === 0) return null
  const share = successes / n
  const z2 = Z_95 ** 2
  const scale = 1 + z2 / n
  const centre = (share + z2 / (2 * n)) / scale
  const half = (Z_95 / scale) * Math.sqrt((share * (1 - share)) / n + z2 / (4 * n * n))
  // With no success the interval starts at 0 exactly, and with nothing else it ends at 1: the arithmetic lands a hair beside them.
  return { low: successes === 0 ? 0 : centre - half, high: successes === n ? 1 : centre + half }
}

/**
 * The exact two-sided McNemar p-value of the two counts of discordant pairs: a binomial test of the smaller count against
 * an even split, and 1 when there are no discordant pairs.
 */
export function mcnemarExact(firstOnly: number, secondOnly: number): number {
  const pairs = firstOnly + secondOnly
  // Twice the binomial coefficients up to the smaller count, over 2 to the pairs: kept as a number times a power of two,
  // which is exact for few pairs and neither overflows nor vanishes for many.
  let term = 1
  let tail = 1
  let exponent = 1 - pairs
  for (let k = 1; k <= Math.min(firstOnly, secondOnly); k += 1) {
    term = (term * (pairs - k + 1)) / k
    tail += term
    if (tail < 2 ** SCALE_STEP) continue
    term /= 2 ** SCALE_STEP
    tail /= 2 ** SCALE_STEP
    exponent += SCALE_STEP
  }
  for (; exponent < -SCALE_STEP; exponent += SCALE_STEP) tail /= 2 ** SCALE_STEP
  return Math.min(1, tail * 2 ** exponent)
}

/** The value the share `p` of the values lies at or below, taken between the two nearest in proportion; null for no values. */
export function percentile(values: readonly number[], p: number): number | null {
  const sorted = [...values].sort((a, b) => a - b)
  const rank = (sorted.length - 1) * p
  const below = sorted[Math.floor(rank)]
  const above = sorted[Math.ceil(rank)]
  if (below === undefined || above === undefined) return null
  return below + (above - below) * (rank - Math.floor(rank))
}

/** The mean of the values; null when there are none. */
export function mean(values: readonly number[]): number | null {
  return values.length === 0 ? null : values.reduce((sum, value) => sum + value, 0) / values.length
}

/** How two graders agree over the answers both graded: each pair says whether the first and the second called one answer correct. */
export function agreementOf(pairs: readonly (readonly [first: boolean, second: boolean])[]): Agreement {
  return weightedAgreementOf(pairs.map(([first, second]) => ({ first, second, weight: 1 })))
}

/**
 * How two graders agree when each answer both graded stands for `weight` answers: the cells hold the weights, and the share
 * that agree and kappa are read from them; `n` still counts the answers.
 */
export function weightedAgreementOf(pairs: readonly { first: boolean; second: boolean; weight: number }[]): Agreement {
  const sum = (first: boolean, second: boolean): number =>
    pairs.reduce((total, pair) => (pair.first === first && pair.second === second ? total + pair.weight : total), 0)
  const cells = {
    bothCorrect: sum(true, true),
    firstOnly: sum(true, false),
    secondOnly: sum(false, true),
    bothIncorrect: sum(false, false)
  }
  const n = pairs.length
  const total = cells.bothCorrect + cells.firstOnly + cells.secondOnly + cells.bothIncorrect
  if (n === 0 || total === 0) return { n, agree: null, kappa: null, cells }
  const agree = (cells.bothCorrect + cells.bothIncorrect) / total
  const firstCorrect = (cells.bothCorrect + cells.firstOnly) / total
  const secondCorrect = (cells.bothCorrect + cells.secondOnly) / total
  const byChance = firstCorrect * secondCorrect + (1 - firstCorrect) * (1 - secondCorrect)
  return { n, agree, kappa: byChance === 1 ? null : (agree - byChance) / (1 - byChance), cells }
}

/**
 * The p-values corrected by Holm's step-down method, in the order they were given: the k-th smallest is multiplied by the number
 * of p-values less k plus one, no corrected value is below one of a smaller p-value, and none is above 1.
 */
export function holm(pValues: readonly number[]): number[] {
  const order = pValues.map((p, index) => ({ p, index })).sort((a, b) => a.p - b.p || a.index - b.index)
  const corrected = pValues.map(() => 1)
  let highest = 0
  for (const [rank, { p, index }] of order.entries()) {
    highest = Math.max(highest, Math.min(1, (pValues.length - rank) * p))
    corrected[index] = highest
  }
  return corrected
}

/**
 * The 95% interval of the difference in accuracy between the two sides of paired answers, from a paired bootstrap that draws
 * the units again with replacement: the 2.5th and 97.5th percentiles of the differences. Null when there are no units.
 */
export function bootstrapDifference(
  units: readonly PairedUnit[],
  random: Random,
  resamples: number = BOOTSTRAP_RESAMPLES
): Interval | null {
  if (units.length === 0) return null
  const differences: number[] = []
  for (let resample = 0; resample < resamples; resample += 1) {
    let first = 0
    let second = 0
    let n = 0
    for (let draw = 0; draw < units.length; draw += 1) {
      const unit = units[random.int(units.length)]
      if (unit === undefined) continue
      first += unit.first
      second += unit.second
      n += unit.n
    }
    differences.push((first - second) / n)
  }
  const low = percentile(differences, LOWER_END)
  const high = percentile(differences, UPPER_END)
  return low === null || high === null ? null : { low, high }
}
