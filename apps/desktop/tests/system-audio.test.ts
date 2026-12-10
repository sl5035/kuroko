import { AUDIO_CHANNEL_MICROPHONE, AUDIO_CHANNEL_SYSTEM, type AudioChannel, type AudioFrame } from "@kuroko/protocol"
import { describe, expect, it } from "vitest"
import type { CaptureManagerStatus } from "../src/main/capture/manager"
import { passFrameOn, systemAudioTracker, type SystemAudioHeard } from "../src/main/capture/systemAudio"
import type { CaptureSource } from "../src/shared/capture"

/** A frame is 20 ms at 16 kHz. */
const FRAME = 320
/** Ten seconds of frames: the page says a source is silent once it has sent nothing but digital silence for that long. */
const TEN_SECONDS = 500
/** A sample of a call heard low, far above digital silence. */
const SOUND = 300
const SILENCE = 0

/**
 * A tracker on a stand-in for the capture, which the test speaks for as the manager does: it tells each status, and passes on
 * frames of either channel, every sample of a frame the same.
 */
function tracked() {
  const listeners: Array<(status: CaptureManagerStatus) => void> = []
  const tracker = systemAudioTracker({ onStatus: (listener) => void listeners.push(listener) })
  let firstSample = 0
  const say = (status: CaptureManagerStatus): void => {
    for (const listener of listeners) listener(status)
  }
  return {
    say,
    heard: () => tracker.heard(),
    /** A capture of these sources starts: each opens, and the page says the capture runs. */
    start(sources: CaptureSource[]): void {
      say({ status: "starting" })
      for (const source of sources) say({ status: "opened", source })
      say({ status: "started" })
    },
    /** Passes on `count` frames of a channel, each sample of which is `sample`. */
    frames(channel: AudioChannel, sample: number, count = 1): void {
      for (let made = 0; made < count; made++) {
        tracker.frame({ channel, firstSample, samples: new Int16Array(FRAME).fill(sample) })
        firstSample += FRAME
      }
    },
    stop: () => say({ status: "stopped", reason: "asked" })
  }
}

describe("what the shell says the last capture heard of system audio", () => {
  it("is that none listened to it, before any capture", () => {
    expect(tracked().heard()).toBe("never")
  })

  // The page says a source is silent only after ten seconds of digital silence, and heard only once it has said silent.
  it("is sound, of a call heard from its start, of which the page says nothing", () => {
    const capture = tracked()
    capture.start(["microphone", "system"])
    capture.frames(AUDIO_CHANNEL_SYSTEM, SOUND, TEN_SECONDS)
    capture.stop()

    expect(capture.heard()).toBe("heard")
  })

  it("is sound, of a call that the page last called silent once it had been quiet for ten seconds", () => {
    const capture = tracked()
    capture.start(["microphone", "system"])
    capture.frames(AUDIO_CHANNEL_SYSTEM, SOUND)
    capture.frames(AUDIO_CHANNEL_SYSTEM, SILENCE, TEN_SECONDS)
    capture.say({ status: "silent", source: "system" })
    capture.stop()

    expect(capture.heard()).toBe("heard")
  })

  it("is sound, of a call that was quiet for two seconds before anyone spoke, of which the page says nothing", () => {
    const capture = tracked()
    capture.start(["microphone", "system"])
    capture.frames(AUDIO_CHANNEL_SYSTEM, SILENCE, 100)
    capture.frames(AUDIO_CHANNEL_SYSTEM, SOUND)

    expect(capture.heard()).toBe("heard")
  })

  it("is sound, of a call that the page called silent for its first ten seconds and heard after them", () => {
    const capture = tracked()
    capture.start(["microphone", "system"])
    capture.frames(AUDIO_CHANNEL_SYSTEM, SILENCE, TEN_SECONDS)
    capture.say({ status: "silent", source: "system" })
    capture.frames(AUDIO_CHANNEL_SYSTEM, SOUND)
    capture.say({ status: "heard", source: "system" })
    capture.frames(AUDIO_CHANNEL_SYSTEM, SILENCE, TEN_SECONDS)

    expect(capture.heard()).toBe("heard")
  })

  it("is silence, of system audio whose every frame was digital silence", () => {
    const capture = tracked()
    capture.start(["microphone", "system"])
    capture.frames(AUDIO_CHANNEL_SYSTEM, SILENCE, TEN_SECONDS)
    capture.say({ status: "silent", source: "system" })
    capture.stop()

    expect(capture.heard()).toBe("silent")
  })

  // The page's own test of digital silence: a root mean square under SILENCE_RMS of full scale, 3.2768 of a 16-bit sample's 32,768.
  it.each([
    [3, "silent"],
    [4, "heard"]
  ])("holds frames whose samples are all %i to the page's test of digital silence: %s", (sample, heard) => {
    const capture = tracked()
    capture.start(["system"])
    capture.frames(AUDIO_CHANNEL_SYSTEM, sample, TEN_SECONDS)

    expect(capture.heard()).toBe(heard)
  })

  it("is that none listened to it, of a capture whose microphone alone passed on frames, with sound", () => {
    const capture = tracked()
    capture.start(["microphone"])
    capture.frames(AUDIO_CHANNEL_MICROPHONE, SOUND, TEN_SECONDS)
    capture.stop()

    expect(capture.heard()).toBe("never")
  })

  it("stays what the last capture of system audio heard through a later capture of the microphone alone", () => {
    const capture = tracked()
    capture.start(["microphone", "system"])
    capture.frames(AUDIO_CHANNEL_SYSTEM, SOUND)
    capture.stop()
    capture.start(["microphone"])
    capture.frames(AUDIO_CHANNEL_MICROPHONE, SILENCE, TEN_SECONDS)
    capture.stop()

    expect(capture.heard()).toBe("heard")
  })

  it("is a new capture's own once it passes on a frame of system audio: silence, after a capture that heard sound", () => {
    const capture = tracked()
    capture.start(["microphone", "system"])
    capture.frames(AUDIO_CHANNEL_SYSTEM, SOUND)
    capture.stop()
    capture.start(["microphone", "system"])
    expect(capture.heard()).toBe("heard")

    capture.frames(AUDIO_CHANNEL_SYSTEM, SILENCE)

    expect(capture.heard()).toBe("silent")
  })

  it("stays the capture's own through a window made again, whose frames carry on the capture's", () => {
    const capture = tracked()
    capture.start(["system"])
    capture.frames(AUDIO_CHANNEL_SYSTEM, SOUND)
    capture.say({ status: "restarting", reason: "not_answering" })
    capture.say({ status: "opened", source: "system" })
    capture.say({ status: "started" })
    capture.frames(AUDIO_CHANNEL_SYSTEM, SILENCE, TEN_SECONDS)

    expect(capture.heard()).toBe("heard")
  })

  it.each([
    ["denied", "refused"],
    ["no_audio", "silent"],
    ["not_found", "failed"],
    ["unreadable", "failed"],
    ["failed", "failed"]
  ] as const)("is, of system audio that could not be opened with the failure %s, %s", (code, heard) => {
    const capture = tracked()
    capture.say({ status: "starting" })
    capture.say({ status: "opened", source: "microphone" })
    capture.say({ status: "failed", source: "system", code, reopening: false })
    capture.say({ status: "started" })

    expect(capture.heard()).toBe(heard)
  })

  it("is that none listened to it, of a capture whose microphone alone failed", () => {
    const capture = tracked()
    capture.say({ status: "starting" })
    capture.say({ status: "failed", source: "microphone", code: "denied", reopening: false })
    capture.say({ status: "stopped", reason: "no_source" })

    expect(capture.heard()).toBe("never")
  })

  // A window made again opens each source again, and a source that had run says so when that fails.
  it.each([
    [SOUND, "heard"],
    [SILENCE, "failed"]
  ])("is, of system audio whose samples were all %i before it failed to open again, %s", (sample, heard) => {
    const capture = tracked()
    capture.start(["system"])
    capture.frames(AUDIO_CHANNEL_SYSTEM, sample, TEN_SECONDS)
    capture.say({ status: "restarting", reason: "renderer_gone" })
    capture.say({ status: "failed", source: "system", code: "not_found", reopening: true })

    expect(capture.heard()).toBe(heard)
  })
})

describe("a frame the capture passes on", () => {
  it("goes to the meeting first, and then to the tracker, which hears the sound of system audio in it", () => {
    const tracker = systemAudioTracker({ onStatus: () => {} })
    const frame: AudioFrame = { channel: AUDIO_CHANNEL_SYSTEM, firstSample: 0, samples: new Int16Array(FRAME).fill(SOUND) }
    // What the tracker said as the meeting took the frame: "heard" would mean the tracker had looked at it first.
    const meetingHeard: Array<[AudioFrame, SystemAudioHeard]> = []

    passFrameOn(frame, { hear: (taken) => void meetingHeard.push([taken, tracker.heard()]) }, tracker)

    expect(meetingHeard).toEqual([[frame, "never"]])
    expect(tracker.heard()).toBe("heard")
  })
})
