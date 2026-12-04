import { describe, expect, test } from "vitest"
import { KurokoError } from "../../src/platform/errors"
import { entropySeed, newId, seededRandom } from "../../src/platform/random"
import { FakeClock } from "../../src/testing/index"

const CROCKFORD_ID = /^[0-9A-HJKMNP-TV-Z]{26}$/

function draws(seed: number, count: number): number[] {
  const random = seededRandom(seed)
  return Array.from({ length: count }, () => random.next())
}

describe("seededRandom", () => {
  test("the same seed gives the same sequence", () => {
    expect(draws(42, 50)).toEqual(draws(42, 50))
  })

  test("different seeds give different sequences", () => {
    expect(draws(1, 5)).not.toEqual(draws(2, 5))
  })

  // Saved evaluation runs are repeated from their seed, so the sequence a seed gives must never change.
  test("seed 1 starts with the values it has always started with", () => {
    expect(draws(1, 4)).toEqual([0.6270739405881613, 0.002735721180215478, 0.5274470399599522, 0.9810509674716741])
    expect(draws(0, 2)).toEqual([0.26642920868471265, 0.0003297457005828619])
    expect(draws(4294967295, 2)).toEqual([0.8964226141106337, 0.189478256739676])
  })

  test("reports the seed it was given", () => {
    expect(seededRandom(123456789).seed).toBe(123456789)
  })

  test("next stays in [0, 1)", () => {
    for (const value of draws(7, 10_000)) {
      expect(value).toBeGreaterThanOrEqual(0)
      expect(value).toBeLessThan(1)
    }
  })

  test("int stays in [0, maxExclusive) and reaches every value", () => {
    const random = seededRandom(7)
    const seen = new Set(Array.from({ length: 1_000 }, () => random.int(6)))

    expect([...seen].sort()).toEqual([0, 1, 2, 3, 4, 5])
    expect(random.int(1)).toBe(0)
  })

  test("int draws from the same sequence as next", () => {
    const viaInt = seededRandom(3)
    const viaNext = seededRandom(3)

    expect(viaInt.int(1000)).toBe(Math.floor(viaNext.next() * 1000))
  })

  test("bytes gives the asked number of bytes, the same for the same seed", () => {
    const bytes = seededRandom(9).bytes(64)

    expect(bytes).toBeInstanceOf(Uint8Array)
    expect(bytes).toHaveLength(64)
    expect(new Set(bytes).size).toBeGreaterThan(16)
    expect(seededRandom(9).bytes(64)).toEqual(bytes)
    expect(seededRandom(9).bytes(0)).toHaveLength(0)
  })

  test.each([-1, 1.5, 4294967296, Number.NaN, Number.POSITIVE_INFINITY])("refuses the seed %s", (seed) => {
    expect(() => seededRandom(seed)).toThrow(KurokoError)
    expect(() => seededRandom(seed)).toThrow(`seed = ${seed} is not an integer in [0, 4294967295]`)
  })

  test.each([0, -3, 2.5, 4294967297, Number.NaN])("int refuses the bound %s", (maxExclusive) => {
    expect(() => seededRandom(1).int(maxExclusive)).toThrow(`maxExclusive = ${maxExclusive} is not an integer in [1, 4294967296]`)
  })
})

describe("entropySeed", () => {
  test("is a seed seededRandom accepts", () => {
    const seed = entropySeed()

    expect(Number.isInteger(seed)).toBe(true)
    expect(seed).toBeGreaterThanOrEqual(0)
    expect(seed).toBeLessThan(2 ** 32)
    expect(seededRandom(seed).seed).toBe(seed)
  })
})

describe("newId", () => {
  test("is 26 characters of Crockford base32", () => {
    expect(newId(new FakeClock(), seededRandom(1))).toMatch(CROCKFORD_ID)
  })

  test("starts with the time, as the ULID layout encodes it", () => {
    const id = newId(new FakeClock(1469918176385), seededRandom(1))

    expect(id.slice(0, 10)).toBe("01ARYZ6S41")
  })

  test("the same time and seed give the same identifier", () => {
    expect(newId(new FakeClock(), seededRandom(5))).toBe(newId(new FakeClock(), seededRandom(5)))
  })

  test("identifiers made in the same millisecond differ in their random part only", () => {
    const clock = new FakeClock()
    const random = seededRandom(5)
    const first = newId(clock, random)
    const second = newId(clock, random)

    expect(second.slice(0, 10)).toBe(first.slice(0, 10))
    expect(second.slice(10)).not.toBe(first.slice(10))
  })

  test("an identifier made later sorts after one made earlier", () => {
    const clock = new FakeClock()
    const random = seededRandom(5)
    const ids = [newId(clock, random)]
    for (const step of [1, 31, 1_000, 86_400_000, 40 * 365 * 86_400_000]) {
      clock.advance(step)
      ids.push(newId(clock, random))
    }

    expect([...ids].sort()).toEqual(ids)
    expect(new Set(ids).size).toBe(ids.length)
  })

  test("a clock that reports a fraction of a millisecond still gives a valid identifier", () => {
    expect(newId(new FakeClock(1469918176385.75), seededRandom(1))).toMatch(/^01ARYZ6S41/)
  })
})
