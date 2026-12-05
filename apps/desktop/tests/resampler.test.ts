import { describe, expect, it } from "vitest"
import { Resampler } from "../src/capture/resampler"

const FULL_SCALE = 32_768
/** What "the same tone" allows: 0.02% of full scale, the rounding to 16 bits included. */
const TOLERANCE = 0.0002 * FULL_SCALE
/** The rates an audio device on a Mac usually runs at. */
const RATES = [44_100, 48_000]
/** The first samples fade in from the silence before the audio began, so what a test measures starts after them. */
const SETTLED = 100

function tone(rateHz: number, hz: number, seconds: number, level: number): Float64Array {
  return Float64Array.from({ length: Math.round(rateHz * seconds) }, (_, index) => level * Math.sin((2 * Math.PI * hz * index) / rateHz))
}

/** The tone of `hz` at 16 kHz that lies closest to the samples: its level, how late it is, and how far any sample is from it. */
function closestTone(samples: Int16Array, hz: number): { level: number; lateSamples: number; worst: number } {
  const turn = (2 * Math.PI * hz) / 16_000
  let [ss, sc, cc, ys, yc] = [0, 0, 0, 0, 0]
  for (let index = SETTLED; index < samples.length; index++) {
    const [sin, cos] = [Math.sin(turn * index), Math.cos(turn * index)]
    ss += sin * sin
    sc += sin * cos
    cc += cos * cos
    ys += samples[index] * sin
    yc += samples[index] * cos
  }
  const inSine = (ys * cc - yc * sc) / (ss * cc - sc * sc)
  const inCosine = (yc * ss - ys * sc) / (ss * cc - sc * sc)
  let worst = 0
  for (let index = SETTLED; index < samples.length; index++) {
    worst = Math.max(worst, Math.abs(samples[index] - inSine * Math.sin(turn * index) - inCosine * Math.cos(turn * index)))
  }
  return { level: Math.hypot(inSine, inCosine), lateSamples: -Math.atan2(inCosine, inSine) / turn, worst }
}

/** The same numbers on every run: a few tones that share no period, and noise from a generator with a fixed seed. */
function speechLike(rateHz: number, length: number): Float64Array {
  let seed = 12_345
  return Float64Array.from({ length }, (_, index) => {
    seed = (seed * 1_103_515_245 + 12_345) % 2_147_483_648
    const noise = seed / 2_147_483_648 - 0.5
    return 0.3 * Math.sin((2 * Math.PI * 317 * index) / rateHz) + 0.2 * Math.sin((2 * Math.PI * 2_903 * index) / rateHz) + 0.2 * noise
  })
}

function inBlocks(resampler: Resampler, audio: Float64Array, sizes: number[]): number[] {
  const samples: number[] = []
  for (let from = 0, turn = 0; from < audio.length; turn++) {
    const size = sizes[turn % sizes.length]
    samples.push(...resampler.push(audio.subarray(from, from + size)))
    from += size
  }
  return samples
}

describe.each(RATES)("resampling from %i Hz to 16 kHz", (rateHz) => {
  it.each([100, 440, 1_000, 3_000, 6_000, 7_000])("gives a tone of %i Hz back as the same tone", (hz) => {
    const heard = closestTone(new Resampler(rateHz).push(tone(rateHz, hz, 1, 0.9)), hz)
    expect(Math.abs(heard.level - 0.9 * FULL_SCALE)).toBeLessThanOrEqual(TOLERANCE)
    expect(heard.worst).toBeLessThanOrEqual(TOLERANCE)
  })

  // One period of 100 Hz is 160 samples, so how late the tone is can be read from it without doubt.
  it("is about 20 samples late, which is the filter's length", () => {
    const { lateSamples } = closestTone(new Resampler(rateHz).push(tone(rateHz, 100, 1, 0.9)), 100)
    expect(lateSamples).toBeGreaterThan(20)
    expect(lateSamples).toBeLessThan(21)
  })

  // At 16 kHz a tone of 9 kHz is the same samples as one of 7 kHz: unfiltered, it would be heard as that.
  it.each([9_000, 12_000, 15_000])("removes a tone of %i Hz, which would fold down into the speech", (hz) => {
    const samples = [...new Resampler(rateHz).push(tone(rateHz, hz, 1, 0.9)).subarray(SETTLED)]
    // 80 dB below the tone is 3 of 32,768.
    expect(Math.max(...samples.map((sample) => Math.abs(sample)))).toBeLessThanOrEqual(3)
  })

  it("yields a second of samples for a second of audio", () => {
    const resampler = new Resampler(rateHz)
    expect(inBlocks(resampler, new Float64Array(rateHz), [128])).toHaveLength(16_000)
  })

  // A filter that began anew with each block would click at every edge: here not one sample differs.
  it("yields the same samples however the audio is cut into blocks", () => {
    const audio = speechLike(rateHz, rateHz)
    const whole = [...new Resampler(rateHz).push(audio)]
    expect(inBlocks(new Resampler(rateHz), audio, [128])).toEqual(whole)
    expect(inBlocks(new Resampler(rateHz), audio, [1, 7, 441, 1_000, 3, 4_096, 127])).toEqual(whole)
  })

  it("takes a block that is empty, and one too short to yield a sample", () => {
    const resampler = new Resampler(rateHz)
    expect(resampler.push(new Float64Array(0))).toHaveLength(0)
    expect(inBlocks(resampler, speechLike(rateHz, 2_000), [1])).toEqual([...new Resampler(rateHz).push(speechLike(rateHz, 2_000))])
  })

  it("holds a level beyond full scale at full scale", () => {
    const loud = new Resampler(rateHz).push(new Float64Array(rateHz / 10).fill(2)).subarray(SETTLED)
    expect(new Set(loud)).toEqual(new Set([32_767]))
    const loudBelow = new Resampler(rateHz).push(new Float64Array(rateHz / 10).fill(-2)).subarray(SETTLED)
    expect(new Set(loudBelow)).toEqual(new Set([-32_768]))
  })

  // Wrapped, a sample just past full scale becomes one at the far end of the other sign: a leap of about 65,536.
  it("never wraps a tone that is too loud round to the other sign", () => {
    // As plain numbers: a leap that large does not fit into the 16 bits a sample has.
    const samples = [...new Resampler(rateHz).push(tone(rateHz, 1_000, 1, 1.5)).subarray(SETTLED)]
    expect(Math.max(...samples)).toBe(32_767)
    expect(Math.min(...samples)).toBe(-32_768)
    const leaps = samples.slice(1).map((sample, index) => Math.abs(sample - samples[index]))
    // Between two samples a tone of 1 kHz at this level moves by 19,302 at the most.
    expect(Math.max(...leaps)).toBeLessThan(20_000)
  })
})
