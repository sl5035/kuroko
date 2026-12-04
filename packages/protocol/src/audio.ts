import { RpcError } from "./errors"

export const AUDIO_FORMAT_VERSION = 1
export const AUDIO_HEADER_BYTES = 16
export const AUDIO_SAMPLE_RATE_HZ = 16_000

/** The user's own voice. */
export const AUDIO_CHANNEL_MICROPHONE = 0
/** Everyone else in the meeting, as the Mac plays them. */
export const AUDIO_CHANNEL_SYSTEM = 1

/** The channel is the speaker, so a frame's channel says who is talking. */
export type AudioChannel = typeof AUDIO_CHANNEL_MICROPHONE | typeof AUDIO_CHANNEL_SYSTEM

/** A stretch of 16-bit mono PCM at 16 kHz from one channel. */
export interface AudioFrame {
  channel: AudioChannel
  /** Index of the frame's first sample; both channels count from one clock, so they stay aligned and a gap shows. */
  firstSample: number
  samples: Int16Array
}

const VERSION_OFFSET = 0
const CHANNEL_OFFSET = 1
const RESERVED_OFFSET = 2
const FIRST_SAMPLE_OFFSET = 8
const BYTES_PER_SAMPLE = 2
const MAX_FIRST_SAMPLE = BigInt(Number.MAX_SAFE_INTEGER)

/** Lays a frame out as it travels in a binary message: the header, then the samples, all little-endian. */
export function encodeAudioFrame(frame: AudioFrame): Uint8Array {
  const { channel, firstSample, samples } = frame
  if (channel !== AUDIO_CHANNEL_MICROPHONE && channel !== AUDIO_CHANNEL_SYSTEM) {
    throw new RpcError("invalid_params", `audio frame channel = ${channel} is not 0 (microphone) or 1 (system audio)`)
  }
  if (!Number.isSafeInteger(firstSample) || firstSample < 0) {
    throw new RpcError("invalid_params", `audio frame firstSample = ${firstSample} is not an integer in [0, ${Number.MAX_SAFE_INTEGER}]`)
  }
  const bytes = new Uint8Array(AUDIO_HEADER_BYTES + samples.length * BYTES_PER_SAMPLE)
  const view = new DataView(bytes.buffer)
  view.setUint8(VERSION_OFFSET, AUDIO_FORMAT_VERSION)
  view.setUint8(CHANNEL_OFFSET, channel)
  view.setBigUint64(FIRST_SAMPLE_OFFSET, BigInt(firstSample), true)
  samples.forEach((sample, index) => view.setInt16(AUDIO_HEADER_BYTES + index * BYTES_PER_SAMPLE, sample, true))
  return bytes
}

/** Reads a binary message as a frame, or throws RpcError `invalid_request` saying which part of it is wrong. */
export function decodeAudioFrame(bytes: Uint8Array): AudioFrame {
  if (bytes.byteLength < AUDIO_HEADER_BYTES) {
    throw invalidFrame(`audio frame of ${bytes.byteLength} bytes is shorter than its ${AUDIO_HEADER_BYTES}-byte header`)
  }
  // Every read goes through this view, so the frame may start at any offset of its buffer, odd ones included.
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength)
  const version = view.getUint8(VERSION_OFFSET)
  if (version !== AUDIO_FORMAT_VERSION) throw invalidFrame(`audio frame format version = ${version}, expected ${AUDIO_FORMAT_VERSION}`)
  const channel = view.getUint8(CHANNEL_OFFSET)
  if (channel !== AUDIO_CHANNEL_MICROPHONE && channel !== AUDIO_CHANNEL_SYSTEM) {
    throw invalidFrame(`audio frame channel = ${channel} is not 0 (microphone) or 1 (system audio)`)
  }
  for (let offset = RESERVED_OFFSET; offset < FIRST_SAMPLE_OFFSET; offset++) {
    const reserved = view.getUint8(offset)
    if (reserved !== 0) throw invalidFrame(`audio frame reserved byte ${offset} = ${reserved}, expected 0`)
  }
  const payloadBytes = bytes.byteLength - AUDIO_HEADER_BYTES
  if (payloadBytes % BYTES_PER_SAMPLE !== 0) {
    throw invalidFrame(`audio frame payload of ${payloadBytes} bytes is not a whole number of 16-bit samples`)
  }
  const firstSample = view.getBigUint64(FIRST_SAMPLE_OFFSET, true)
  if (firstSample > MAX_FIRST_SAMPLE) {
    throw invalidFrame(`audio frame first sample index = ${firstSample} is above ${Number.MAX_SAFE_INTEGER}`)
  }
  const samples = new Int16Array(payloadBytes / BYTES_PER_SAMPLE)
  for (let index = 0; index < samples.length; index++) {
    samples[index] = view.getInt16(AUDIO_HEADER_BYTES + index * BYTES_PER_SAMPLE, true)
  }
  return { channel, firstSample: Number(firstSample), samples }
}

function invalidFrame(message: string): RpcError {
  return new RpcError("invalid_request", message)
}
