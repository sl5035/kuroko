import { describe, expect, it } from "vitest"
import { FRAME_SAMPLES, Framer, type Frame } from "../src/capture/framer"

/** Samples that say where they lie in their source: the first holds `from`, the next one more, as far as 16 bits go. */
function counted(from: number, length: number): Int16Array {
  return Int16Array.from({ length }, (_, index) => (from + index) % 30_000)
}

/** Feeds a framer one unbroken source in blocks of the sizes given, on a clock that the source keeps to exactly. */
function inBlocks(framer: Framer, startsAt: number, sizes: number[]): Frame[] {
  const frames: Frame[] = []
  let fed = 0
  for (const size of sizes) {
    frames.push(...framer.push(counted(fed, size), startsAt + fed))
    fed += size
  }
  return frames
}

const firstSamples = (frames: Frame[]): number[] => frames.map((frame) => frame.firstSample)

describe("cutting a channel into frames", () => {
  it("hands on frames of exactly 320 samples, each 320 after the one before", () => {
    const frames = inBlocks(new Framer(), 0, Array<number>(100).fill(43))
    expect(frames).toHaveLength(Math.floor(4_300 / 320))
    expect(frames.every((frame) => frame.samples.length === 320)).toBe(true)
    expect(firstSamples(frames)).toEqual(frames.map((_, index) => index * 320))
  })

  it("begins where the clock stands when the channel's first samples come", () => {
    expect(firstSamples(inBlocks(new Framer(), 4_800, [320, 320]))).toEqual([4_800, 5_120])
  })

  it("loses and repeats no sample, whatever the size of the blocks", () => {
    const sizes = [1, 7, 319, 320, 321, 1_000, 43, 2, 640, 5]
    const frames = inBlocks(new Framer(), 0, sizes)
    const total = sizes.reduce((sum, size) => sum + size, 0)
    expect(firstSamples(frames)).toEqual(Array.from({ length: Math.floor(total / 320) }, (_, index) => index * 320))
    expect(frames.flatMap((frame) => [...frame.samples])).toEqual([...counted(0, frames.length * 320)])
  })

  it("gives every frame samples of its own, so that filling the next writes over none that was handed on", () => {
    const [first, second] = inBlocks(new Framer(), 0, [640])
    expect(first.samples.buffer).not.toBe(second.samples.buffer)
    expect(first.samples.buffer.byteLength).toBe(FRAME_SAMPLES * 2)
  })

  // The clock ran on while the source was away, so what comes after carries its true time and the gap shows.
  it("keeps the clock through a pause: the frames after it lie where the clock has got to", () => {
    const framer = new Framer()
    const before = inBlocks(framer, 0, [320, 320, 100])
    const after = framer.push(counted(5_000, 640), 740 + 32_000)
    expect(firstSamples(before)).toEqual([0, 320])
    expect(firstSamples(after)).toEqual([32_740, 33_060])
    // What the source had begun before the pause is not joined to what it says after it.
    expect(after[0].samples[0]).toBe(5_000)
  })

  it("takes samples up to 80 late for the next in line, and sets the clock right from 81", () => {
    const onTime = new Framer()
    onTime.push(counted(0, 320), 0)
    expect(firstSamples(onTime.push(counted(320, 320), 320 + 80))).toEqual([320])
    const late = new Framer()
    late.push(counted(0, 320), 0)
    expect(firstSamples(late.push(counted(320, 320), 320 + 81))).toEqual([401])
  })

  it("takes samples up to 80 early for the next in line, and from 81 lets go of what the clock has no room for", () => {
    const onTime = new Framer()
    onTime.push(counted(0, 320), 0)
    const kept = onTime.push(counted(320, 320), 320 - 80)
    expect(firstSamples(kept)).toEqual([320])
    expect(kept[0].samples[0]).toBe(320)
    const early = new Framer()
    early.push(counted(0, 320), 0)
    const cut = early.push(counted(320, 320 + 81), 320 - 81)
    expect(firstSamples(cut)).toEqual([320])
    expect(cut[0].samples[0]).toBe(320 + 81)
  })

  it("never goes back: a block that lies wholly in time already filled is let go", () => {
    const framer = new Framer()
    framer.push(counted(0, 640), 0)
    expect(framer.push(counted(640, 100), 300)).toEqual([])
    expect(firstSamples(framer.push(counted(740, 320), 640))).toEqual([640])
  })
})

/** Ten minutes of the audio thread's blocks: 128 frames at 48 kHz each, which is 42 and two thirds samples at 16 kHz. */
const TICKS = (600 * 48_000) / 128
const TICK_SAMPLES = 128 / 3

/**
 * A channel whose device runs at `rate` times what it should: each tick it brings that much more or less than the
 * clock moved on by. Every sample holds the number of its tick, so a frame says when each of its samples was heard.
 */
function drifting(rate: number): { framer: Framer; frames: Frame[]; fed: number; tick(tick: number): void } {
  const channel = {
    framer: new Framer(),
    frames: [] as Frame[],
    fed: 0,
    tick(tick: number): void {
      const due = Math.floor((tick + 1) * TICK_SAMPLES * rate) - channel.fed
      channel.fed += due
      channel.frames.push(...channel.framer.push(new Int16Array(due).fill(tick % 30_000), tick * TICK_SAMPLES))
    }
  }
  return channel
}

/** For each tick, where on the clock a channel's frames place the first sample heard at it. */
function placeOfTick(frames: Frame[]): Map<number, number> {
  const places = new Map<number, number>()
  let tick = 0
  for (const frame of frames) {
    frame.samples.forEach((held, offset) => {
      // Ticks only go up, so the next one that ends in what the sample holds is the sample's.
      while (tick % 30_000 !== held) tick += 1
      if (!places.has(tick)) places.set(tick, frame.firstSample + offset)
    })
  }
  return places
}

describe("two channels on one clock", () => {
  it("stay within a frame of each other for ten minutes while one device runs fast and the other slow", () => {
    const [fast, slow] = [drifting(1.0005), drifting(0.9995)]
    for (let tick = 0; tick < TICKS; tick++) {
      fast.tick(tick)
      slow.tick(tick)
    }
    // Counted each for itself, the two would be thirty frames apart by now.
    expect(fast.fed - slow.fed).toBeGreaterThan(29 * FRAME_SAMPLES)

    const [fastPlaces, slowPlaces] = [placeOfTick(fast.frames), placeOfTick(slow.frames)]
    let apart = 0
    let both = 0
    for (const [tick, place] of fastPlaces) {
      const other = slowPlaces.get(tick)
      if (other === undefined) continue
      both += 1
      apart = Math.max(apart, Math.abs(place - other))
      // And each is where the clock was at that tick, to within the 5 ms a channel may stray and the block it came in.
      expect(Math.abs(place - tick * TICK_SAMPLES)).toBeLessThanOrEqual(80 + 43)
    }
    expect(apart).toBeLessThanOrEqual(FRAME_SAMPLES)
    // Nearly every instant was heard on both: what a channel lets go of to keep to the clock is little.
    expect(both).toBeGreaterThan(0.98 * TICKS)
  })
})
