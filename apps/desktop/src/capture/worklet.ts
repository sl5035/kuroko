import { TAP_PROCESSOR, TAP_SAMPLES_FROM, type TapBlock } from "./tap"

// The audio thread's own globals, which TypeScript's libraries do not describe. Of the port, what is used here:
// this file is also checked with its test, where a window's types are not.
declare const currentFrame: number
declare class AudioWorkletProcessor {
  readonly port: { postMessage(block: TapBlock, transfer: ArrayBuffer[]): void }
}
declare function registerProcessor(name: string, processor: new () => AudioWorkletProcessor): void

/**
 * Hands each block of its input on to the page, with the frame of the audio clock the block starts at. Everything
 * else happens on the page: the audio thread must never wait, so it is asked for no more than a copy.
 */
class Tap extends AudioWorkletProcessor {
  // Used again for every block, so that a block costs the one buffer it leaves in.
  private readonly transfer: ArrayBuffer[] = []

  process(inputs: Float32Array[][]): boolean {
    // An input that nothing is connected to has no channel: there is nothing to hand on while a source is away.
    const samples: Float32Array | undefined = inputs[0]?.[0]
    if (samples) {
      const block = new Float64Array(TAP_SAMPLES_FROM + samples.length)
      block[0] = currentFrame
      block.set(samples, TAP_SAMPLES_FROM)
      this.transfer[0] = block.buffer
      this.port.postMessage(block, this.transfer)
    }
    // A processor that says it is done is never run again, and a source that is swapped connects to this one again.
    return true
  }
}

registerProcessor(TAP_PROCESSOR, Tap)
