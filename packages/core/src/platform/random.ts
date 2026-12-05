import { randomInt } from "node:crypto"
import type { Clock } from "./clock"
import { KurokoError } from "./errors"

/** The only source of randomness in the core; the same seed always gives the same sequence. */
export interface Random {
  readonly seed: number
  /** A uniform number in [0, 1). */
  next(): number
  /** A uniform integer in [0, maxExclusive). */
  int(maxExclusive: number): number
  bytes(length: number): Uint8Array
}

const UINT32_RANGE = 0x1_0000_0000
const CROCKFORD_BASE32 = "0123456789ABCDEFGHJKMNPQRSTVWXYZ"
const ID_TIME_DIGITS = 10
const ID_RANDOM_DIGITS = 16

/** A seed from the operating system's entropy, for a run nobody chose a seed for; log it so the run can be repeated. */
export function entropySeed(): number {
  return randomInt(UINT32_RANGE)
}

/** A repeatable random source; the seed is an integer in [0, 2^32). */
export function seededRandom(seed: number): Random {
  if (!Number.isInteger(seed) || seed < 0 || seed >= UINT32_RANGE) {
    throw new KurokoError(`seed = ${seed} is not an integer in [0, ${UINT32_RANGE - 1}]`)
  }
  let state = seed
  // Mulberry32: a 32-bit generator with a period of 2^32, small enough to check by eye. Not for secrets.
  const next = (): number => {
    state = (state + 0x6d2b79f5) | 0
    let mixed = Math.imul(state ^ (state >>> 15), state | 1)
    mixed ^= mixed + Math.imul(mixed ^ (mixed >>> 7), mixed | 61)
    return ((mixed ^ (mixed >>> 14)) >>> 0) / UINT32_RANGE
  }
  const int = (maxExclusive: number): number => {
    if (!Number.isInteger(maxExclusive) || maxExclusive < 1 || maxExclusive > UINT32_RANGE) {
      throw new KurokoError(`maxExclusive = ${maxExclusive} is not an integer in [1, ${UINT32_RANGE}]`)
    }
    return Math.floor(next() * maxExclusive)
  }
  return {
    seed,
    next,
    int,
    bytes(length) {
      const bytes = new Uint8Array(length)
      for (let i = 0; i < length; i++) bytes[i] = int(256)
      return bytes
    }
  }
}

/** A 26-character identifier in the ULID layout: 48 bits of milliseconds, then 80 random bits, so identifiers sort by creation time. */
export function newId(clock: Clock, random: Random): string {
  const digits: string[] = []
  let time = Math.floor(clock.now())
  for (let i = 0; i < ID_TIME_DIGITS; i++) {
    digits.unshift(CROCKFORD_BASE32.charAt(time % 32))
    time = Math.floor(time / 32)
  }
  for (let i = 0; i < ID_RANDOM_DIGITS; i++) digits.push(CROCKFORD_BASE32.charAt(random.int(32)))
  return digits.join("")
}
