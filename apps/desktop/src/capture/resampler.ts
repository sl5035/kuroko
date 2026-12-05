import type { AUDIO_SAMPLE_RATE_HZ } from "@kuroko/protocol"

/** The rate every sample leaves at, which the compiler holds to the protocol's. */
export const OUTPUT_RATE_HZ: typeof AUDIO_SAMPLE_RATE_HZ = 16_000

/** How far below its own level anything above the kept band comes out, in decibels. */
const STOPBAND_DB = 80
/** The band between what is kept whole and what is removed, as a part of half the lower of the two rates. */
const TRANSITION = 0.25
const FULL_SCALE = 32_768

interface Filter {
  /** How many places between two input samples an output sample can fall on. */
  phases: number
  /** How far one output sample lies from the next, in those places. */
  step: number
  taps: number
  /** For each phase in turn, the weight of each of the `taps` input samples under the filter. */
  weights: Float64Array
}

/**
 * Turns audio at a device's rate into 16-bit samples at 16 kHz. A tone up to 7 kHz comes out as the same tone to
 * within 0.02% of full scale, about 20 samples late; one from 9 kHz up, which would fold down, comes out 80 dB lower.
 */
export class Resampler {
  private readonly filter: Filter
  // The input the next sample still needs. It begins as silence, so the first samples fade in and none is held back.
  private held: Float64Array
  /** Which of the places between two input samples the next sample falls on. */
  private phase = 0

  constructor(inputRateHz: number) {
    this.filter = design(inputRateHz)
    this.held = new Float64Array(this.filter.taps - 1)
  }

  /** What one more block yields. Its edges leave no mark: the samples are the same however the audio is cut into blocks. */
  push(block: ArrayLike<number>): Int16Array {
    const { phases, step, taps, weights } = this.filter
    const input = new Float64Array(this.held.length + block.length)
    input.set(this.held)
    input.set(block, this.held.length)
    // The last place a sample may fall on while the filter still lies wholly on the input there is.
    const last = (input.length - taps + 1) * phases - 1
    const count = last >= this.phase ? Math.floor((last - this.phase) / step) + 1 : 0
    const samples = new Int16Array(count)
    for (let index = 0; index < count; index++) {
      const place = this.phase + index * step
      const from = Math.floor(place / phases)
      const weightsFrom = (place % phases) * taps
      let sum = 0
      for (let tap = 0; tap < taps; tap++) sum += input[from + tap] * weights[weightsFrom + tap]
      // Past full scale a sample stays at full scale: stored as it is, it would wrap round to the other sign.
      samples[index] = Math.max(-FULL_SCALE, Math.min(FULL_SCALE - 1, Math.round(sum * FULL_SCALE)))
    }
    // The filter is far longer than the step from one sample to the next, so the next one begins inside this input.
    const next = this.phase + count * step
    this.held = input.slice(Math.floor(next / phases))
    this.phase = next % phases
    return samples
  }
}

/** A low-pass filter at half the lower rate, as a sinc under a Kaiser window, cut into one set of weights per phase. */
function design(inputRateHz: number): Filter {
  const shared = greatestCommonDivisor(inputRateHz, OUTPUT_RATE_HZ)
  const phases = OUTPUT_RATE_HZ / shared
  const step = inputRateHz / shared
  // In cycles per input sample: the band's edge, and the width the window has to bring the filter down in.
  const edge = Math.min(inputRateHz, OUTPUT_RATE_HZ) / (2 * inputRateHz)
  const width = 2 * Math.PI * edge * TRANSITION
  // An odd number, so that a sample lies under the filter's middle.
  const taps = 2 * Math.ceil((STOPBAND_DB - 7.95) / (2.285 * width) / 2) + 1
  const shape = 0.1102 * (STOPBAND_DB - 8.7)
  const middle = (taps - 1) / 2
  const weights = new Float64Array(phases * taps)
  for (let phase = 0; phase < phases; phase++) {
    let sum = 0
    for (let tap = 0; tap < taps; tap++) {
      const distance = tap - middle - phase / phases
      const weight = sinc(2 * edge * distance) * kaiser(distance / (middle + 1), shape)
      weights[phase * taps + tap] = weight
      sum += weight
    }
    // Every phase passes a steady level unchanged: left as they are, the phases would differ and add a faint tone.
    for (let tap = 0; tap < taps; tap++) weights[phase * taps + tap] /= sum
  }
  return { phases, step, taps, weights }
}

function sinc(x: number): number {
  return x === 0 ? 1 : Math.sin(Math.PI * x) / (Math.PI * x)
}

/** The Kaiser window at `x`, which runs from -1 to 1. */
function kaiser(x: number, shape: number): number {
  return bessel(shape * Math.sqrt(1 - x * x)) / bessel(shape)
}

/** The modified Bessel function of the first kind and order zero, by its series. */
function bessel(x: number): number {
  let sum = 1
  let term = 1
  for (let index = 1; term > sum * 1e-12; index++) {
    term *= (x / (2 * index)) ** 2
    sum += term
  }
  return sum
}

function greatestCommonDivisor(a: number, b: number): number {
  return b === 0 ? a : greatestCommonDivisor(b, a % b)
}
