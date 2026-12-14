import { seededRandom } from "@kuroko/core/bench"
import { describe, expect, test } from "vitest"
import { drawFrom } from "../../src/generate/draw"

describe("what a world draws", () => {
  test("is the same for the same seed, and another for another", () => {
    const drawn = (seed: number): number[] => {
      const draw = drawFrom(seededRandom(seed))
      return Array.from({ length: 20 }, () => draw.between(0, 1_000))
    }

    expect(drawn(3)).toEqual(drawn(3))
    expect(drawn(3)).not.toEqual(drawn(4))
  })

  test("is a whole number between two numbers, both of them among those drawn", () => {
    const draw = drawFrom(seededRandom(1))
    const drawn = new Set(Array.from({ length: 200 }, () => draw.between(2, 4)))

    expect([...drawn].sort()).toEqual([2, 3, 4])
    expect(draw.between(5, 5)).toBe(5)
    expect(() => draw.between(5, 4)).toThrow("there is no whole number from 5 to 4")
  })

  test("is one of the items it is given, and nothing when there are none", () => {
    const draw = drawFrom(seededRandom(1))

    expect(new Set(Array.from({ length: 100 }, () => draw.pick(["a", "b", "c"])))).toEqual(new Set(["a", "b", "c"]))
    expect(() => draw.pick([])).toThrow("there is nothing to pick from")
  })

  test("is every item once, in an order of its own, with the list it was given left as it was", () => {
    const draw = drawFrom(seededRandom(1))
    const items = [1, 2, 3, 4, 5, 6, 7, 8]
    const orders = Array.from({ length: 20 }, () => draw.shuffled(items))

    expect(orders.map((order) => [...order].sort())).toEqual(orders.map(() => items))
    expect(new Set(orders.map((order) => order.join(""))).size).toBeGreaterThan(10)
    expect(items).toEqual([1, 2, 3, 4, 5, 6, 7, 8])
  })

  test("is true as often as the share it is asked with, never for none and always for all", () => {
    const draw = drawFrom(seededRandom(1))
    const share = Array.from({ length: 2_000 }, () => draw.chance(0.3)).filter(Boolean).length / 2_000

    expect(share).toBeGreaterThan(0.25)
    expect(share).toBeLessThan(0.35)
    expect([draw.chance(0), draw.chance(1)]).toEqual([false, true])
  })
})
