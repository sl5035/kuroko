import { describe, expect, it } from "vitest"
import {
  AUDIO_CHANNEL_MICROPHONE,
  AUDIO_CHANNEL_SYSTEM,
  AUDIO_FORMAT_VERSION,
  AUDIO_HEADER_BYTES,
  AUDIO_SAMPLE_RATE_HZ,
  type AudioFrame,
  decodeAudioFrame,
  encodeAudioFrame
} from "../src/audio"
import { thrownRpcError } from "./support/rpcErrors"

const FRAME: AudioFrame = { channel: AUDIO_CHANNEL_SYSTEM, firstSample: 258, samples: Int16Array.of(1, -2, 32767, -32768) }

// Version 1, channel 1, six reserved zeros, then the first sample index 258 as eight little-endian bytes.
const FRAME_HEADER = [1, 1, 0, 0, 0, 0, 0, 0, 2, 1, 0, 0, 0, 0, 0, 0]
// The samples 1, -2, 32767 and -32768, each as two little-endian bytes.
const FRAME_PAYLOAD = [0x01, 0x00, 0xfe, 0xff, 0xff, 0x7f, 0x00, 0x80]

// A frame as plain JavaScript could build it, where no compiler checks the channel.
function unchecked(frame: { channel: number; firstSample: number; samples: Int16Array }): AudioFrame {
  return frame as AudioFrame
}

// The header of an empty microphone frame at sample 0, with some of its bytes replaced.
function headerWith(changes: Record<number, number>): Uint8Array {
  const bytes = new Uint8Array(AUDIO_HEADER_BYTES)
  bytes[0] = AUDIO_FORMAT_VERSION
  for (const [offset, value] of Object.entries(changes)) bytes[Number(offset)] = value
  return bytes
}

describe("the audio format", () => {
  it("is version 1: a 16-byte header before 16 kHz samples, with channel 0 for the microphone and 1 for system audio", () => {
    expect(AUDIO_FORMAT_VERSION).toBe(1)
    expect(AUDIO_HEADER_BYTES).toBe(16)
    expect(AUDIO_SAMPLE_RATE_HZ).toBe(16000)
    expect(AUDIO_CHANNEL_MICROPHONE).toBe(0)
    expect(AUDIO_CHANNEL_SYSTEM).toBe(1)
  })
})

describe("encodeAudioFrame", () => {
  it("writes the header, then each sample in little-endian order", () => {
    const bytes = encodeAudioFrame(FRAME)

    expect(bytes).toBeInstanceOf(Uint8Array)
    expect([...bytes]).toEqual([...FRAME_HEADER, ...FRAME_PAYLOAD])
  })

  it("writes the microphone as channel 0", () => {
    expect(encodeAudioFrame({ ...FRAME, channel: AUDIO_CHANNEL_MICROPHONE })[1]).toBe(0)
  })

  it("writes a first sample index that needs more than 32 bits", () => {
    const bytes = encodeAudioFrame({ ...FRAME, firstSample: 2 ** 32 + 5 })

    expect([...bytes.subarray(8, 16)]).toEqual([5, 0, 0, 0, 1, 0, 0, 0])
  })

  it("writes a frame with no samples as a header alone", () => {
    expect(encodeAudioFrame({ ...FRAME, samples: new Int16Array(0) })).toHaveLength(AUDIO_HEADER_BYTES)
  })

  it("writes only its own samples when they are a view into a longer recording", () => {
    const recording = Int16Array.of(7, 7, 7, 1, -2, 7)

    const bytes = encodeAudioFrame({ ...FRAME, samples: recording.subarray(3, 5) })

    expect([...bytes.subarray(AUDIO_HEADER_BYTES)]).toEqual([0x01, 0x00, 0xfe, 0xff])
  })

  it.each([-1, 1.5, Number.NaN, Number.POSITIVE_INFINITY, 2 ** 53])("refuses the first sample index %d", (firstSample) => {
    const error = thrownRpcError(() => encodeAudioFrame({ ...FRAME, firstSample }))

    expect(error.code).toBe("invalid_params")
    expect(error.message).toBe(`audio frame firstSample = ${firstSample} is not an integer in [0, 9007199254740991]`)
  })

  it.each([2, -1, 0.5])("refuses channel %d", (channel) => {
    const error = thrownRpcError(() => encodeAudioFrame(unchecked({ ...FRAME, channel })))

    expect(error.code).toBe("invalid_params")
    expect(error.message).toBe(`audio frame channel = ${channel} is not 0 (microphone) or 1 (system audio)`)
  })
})

describe("decodeAudioFrame", () => {
  it("reads the header and the little-endian samples", () => {
    expect(decodeAudioFrame(Uint8Array.from([...FRAME_HEADER, ...FRAME_PAYLOAD]))).toStrictEqual(FRAME)
  })

  it.each([
    ["a microphone frame", { channel: 0, firstSample: 0, samples: Int16Array.of(5, -5) }],
    ["a system audio frame", { channel: 1, firstSample: 16000, samples: Int16Array.of(5, -5) }],
    ["the loudest and the quietest samples", { channel: 0, firstSample: 1, samples: Int16Array.of(32767, -32768, 0, -1) }],
    ["a frame with no samples", { channel: 1, firstSample: 320, samples: new Int16Array(0) }],
    [
      "a twenty-millisecond frame",
      { channel: 0, firstSample: 640, samples: Int16Array.from({ length: 320 }, (_, index) => index * 100 - 16000) }
    ],
    ["a first sample index past 32 bits", { channel: 1, firstSample: 2 ** 32 + 5, samples: Int16Array.of(1) }],
    ["the largest first sample index", { channel: 0, firstSample: Number.MAX_SAFE_INTEGER, samples: Int16Array.of(1) }]
  ] satisfies [string, AudioFrame][])("reads back %s unchanged", (_label, frame) => {
    expect(decodeAudioFrame(encodeAudioFrame(frame))).toStrictEqual(frame)
  })

  it.each([1, 3, 7])("reads a frame that starts %d bytes into its buffer", (offset) => {
    const encoded = encodeAudioFrame(FRAME)
    const buffer = new Uint8Array(offset + encoded.length + 1).fill(0xaa)
    buffer.set(encoded, offset)
    const view = new Uint8Array(buffer.buffer, offset, encoded.length)

    expect(view.byteOffset % 2).toBe(1)
    expect(decodeAudioFrame(view)).toStrictEqual(FRAME)
  })

  it("reads a frame handed over as a Node Buffer", () => {
    expect(decodeAudioFrame(Buffer.from(encodeAudioFrame(FRAME)))).toStrictEqual(FRAME)
  })

  it("copies the samples, so reusing the message's buffer leaves the frame alone", () => {
    const bytes = encodeAudioFrame(FRAME)

    const frame = decodeAudioFrame(bytes)
    bytes.fill(0x55)

    expect(frame).toStrictEqual(FRAME)
  })

  it.each([0, 1, 15])("refuses a message of %d bytes, which cannot hold the header", (length) => {
    const error = thrownRpcError(() => decodeAudioFrame(headerWith({}).subarray(0, length)))

    expect(error.code).toBe("invalid_request")
    expect(error.message).toBe(`audio frame of ${length} bytes is shorter than its 16-byte header`)
  })

  it.each([0, 2, 255])("refuses format version %d", (version) => {
    const error = thrownRpcError(() => decodeAudioFrame(headerWith({ 0: version })))

    expect(error.code).toBe("invalid_request")
    expect(error.message).toBe(`audio frame format version = ${version}, expected 1`)
  })

  it.each([2, 255])("refuses channel %d", (channel) => {
    const error = thrownRpcError(() => decodeAudioFrame(headerWith({ 1: channel })))

    expect(error.code).toBe("invalid_request")
    expect(error.message).toBe(`audio frame channel = ${channel} is not 0 (microphone) or 1 (system audio)`)
  })

  it.each([2, 3, 4, 5, 6, 7])("refuses a frame whose reserved byte %d is not zero", (offset) => {
    const error = thrownRpcError(() => decodeAudioFrame(headerWith({ [offset]: 9 })))

    expect(error.code).toBe("invalid_request")
    expect(error.message).toBe(`audio frame reserved byte ${offset} = 9, expected 0`)
  })

  it.each([1, 3, 641])("refuses a payload of %d bytes, which ends inside a sample", (payloadBytes) => {
    const bytes = new Uint8Array(AUDIO_HEADER_BYTES + payloadBytes)
    bytes.set(headerWith({}))

    const error = thrownRpcError(() => decodeAudioFrame(bytes))

    expect(error.code).toBe("invalid_request")
    expect(error.message).toBe(`audio frame payload of ${payloadBytes} bytes is not a whole number of 16-bit samples`)
  })

  it("reads a first sample index of exactly Number.MAX_SAFE_INTEGER", () => {
    const bytes = headerWith({ 8: 0xff, 9: 0xff, 10: 0xff, 11: 0xff, 12: 0xff, 13: 0xff, 14: 0x1f })

    expect(decodeAudioFrame(bytes).firstSample).toBe(Number.MAX_SAFE_INTEGER)
  })

  it.each([
    ["one past Number.MAX_SAFE_INTEGER", { 14: 0x20 }, "9007199254740992"],
    ["the largest 64-bit value", { 8: 0xff, 9: 0xff, 10: 0xff, 11: 0xff, 12: 0xff, 13: 0xff, 14: 0xff, 15: 0xff }, "18446744073709551615"]
  ])("refuses a first sample index of %s", (_label, changes, index) => {
    const error = thrownRpcError(() => decodeAudioFrame(headerWith(changes)))

    expect(error.code).toBe("invalid_request")
    expect(error.message).toBe(`audio frame first sample index = ${index} is above 9007199254740991`)
  })
})
