import type { Random } from "@kuroko/core/bench"

/** The choices a generated world makes, each drawn from the one seeded source it was given. */
export interface Draw {
  /** A whole number from `low` to `high`, both among those drawn. */
  between(low: number, high: number): number
  /** True with the chance `share`, a number from 0 to 1. */
  chance(share: number): boolean
  /** One of the items; throws when there is none. */
  pick<T>(items: readonly T[]): T
  /** The items in a drawn order. */
  shuffled<T>(items: readonly T[]): T[]
}

export function drawFrom(random: Random): Draw {
  const between = (low: number, high: number): number => {
    if (!Number.isInteger(low) || !Number.isInteger(high) || high < low) throw new Error(`there is no whole number from ${low} to ${high}`)
    return low + random.int(high - low + 1)
  }
  const pick = <T>(items: readonly T[]): T => {
    const item = items[random.int(Math.max(items.length, 1))]
    if (item === undefined) throw new Error("there is nothing to pick from")
    return item
  }
  return {
    between,
    chance: (share) => random.next() < share,
    pick,
    shuffled<T>(items: readonly T[]): T[] {
      const rest = [...items]
      const drawn: T[] = []
      while (rest.length > 0) drawn.push(...rest.splice(random.int(rest.length), 1))
      return drawn
    }
  }
}
