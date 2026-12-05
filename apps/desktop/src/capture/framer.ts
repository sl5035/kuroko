/** A frame is 20 ms of audio at 16 kHz. */
export const FRAME_SAMPLES = 320

/** How far a channel may stray from the clock before it is set right: 5 ms, so two channels stay well within a frame. */
const SLACK_SAMPLES = FRAME_SAMPLES / 4

export interface Frame {
  /** Where the frame's first sample lies on the capture clock, in samples. */
  firstSample: number
  samples: Int16Array
}

/**
 * Cuts one channel's samples into frames, each placed on the clock all channels share. A channel counts its own
 * samples only while they keep to that clock: after a break its frames carry the clock's time, and a gap shows.
 */
export class Framer {
  private samples = new Int16Array(FRAME_SAMPLES)
  private filled = 0
  /** Where the frame being filled begins on the clock; null until the first sample comes. */
  private firstSample: number | null = null

  /** Takes samples the clock places at `at`, which is where their first one lies, and hands on the frames they complete. */
  push(block: Int16Array, at: number): Frame[] {
    let firstSample = this.firstSample
    let from = 0
    if (firstSample === null || at - (firstSample + this.filled) > SLACK_SAMPLES) {
      // The source was away. What it had begun is let go, and it carries on where the clock has got to.
      firstSample = Math.round(at)
      this.filled = 0
    } else if (firstSample + this.filled - at > SLACK_SAMPLES) {
      // The source ran ahead of the clock: what it brings for a time that is already filled is let go.
      from = Math.min(block.length, Math.round(firstSample + this.filled - at))
    }
    return this.fill(block, from, firstSample)
  }

  private fill(block: Int16Array, from: number, firstSample: number): Frame[] {
    const frames: Frame[] = []
    while (from < block.length) {
      const taken = Math.min(FRAME_SAMPLES - this.filled, block.length - from)
      this.samples.set(block.subarray(from, from + taken), this.filled)
      this.filled += taken
      from += taken
      if (this.filled < FRAME_SAMPLES) break
      // The frame leaves with these samples, so the next one is filled into samples of its own.
      frames.push({ firstSample, samples: this.samples })
      firstSample += FRAME_SAMPLES
      this.samples = new Int16Array(FRAME_SAMPLES)
      this.filled = 0
    }
    this.firstSample = firstSample
    return frames
  }
}
