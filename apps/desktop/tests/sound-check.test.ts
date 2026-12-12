import { AUDIO_CHANNEL_MICROPHONE, AUDIO_CHANNEL_SYSTEM, type AudioChannel } from "@kuroko/protocol"
import { describe, expect, it } from "vitest"
import type { CaptureManagerStatus, CaptureOptions } from "../src/main/capture/manager"
import { SOUND_CHECK_DONE_MS, SOUND_CHECK_MS, soundChecker } from "../src/main/setup/soundCheck"
import type { CaptureStage } from "../src/shared/capture"
import type { SoundCheckSource, SoundCheckState } from "../src/shared/setup"
import { manualTimers } from "./manualTimers"

/** A frame is 20 ms at 16 kHz. */
const FRAME = 320
/** A sample of speech heard low, far above digital silence. */
const SOUND = 300
const NOT_OPEN: SoundCheckSource = { stage: "idle", failure: null, level: 0, heard: false, silent: false }
const OPENING: SoundCheckSource = { ...NOT_OPEN, stage: "opening" }

/**
 * A sound check on a stand-in for its capture, which the test speaks for as the manager does: a start says that it is
 * starting, a stop that it stopped before it returns, and the test says what the page says in between and passes frames on.
 */
function checking() {
  const timers = manualTimers()
  const listeners: Array<(status: CaptureManagerStatus) => void> = []
  const say = (status: CaptureManagerStatus): void => {
    for (const listener of listeners) listener(status)
  }
  const capture = {
    started: [] as CaptureOptions[],
    stops: 0,
    start(options: CaptureOptions): void {
      capture.started.push(options)
      say({ status: "starting" })
    },
    stop(): void {
      capture.stops += 1
      say({ status: "stopped", reason: "asked" })
    },
    onStatus: (listener: (status: CaptureManagerStatus) => void) => void listeners.push(listener)
  }
  const told: SoundCheckState[] = []
  const logged: unknown[][] = []
  const meetingListeners: Array<(status: CaptureManagerStatus) => void> = []
  const around = { meeting: "idle" as CaptureStage, deviceId: "" }
  const check = soundChecker({
    capture,
    meeting: { state: () => ({ stage: around.meeting }), onStatus: (listener) => void meetingListeners.push(listener) },
    deviceId: () => around.deviceId,
    setTimer: timers.setTimer,
    tell: (state) => told.push(state),
    logger: { info: (...line: unknown[]) => void logged.push(line) }
  })
  let firstSample = 0
  return {
    check,
    capture,
    say,
    told,
    logged,
    timers,
    around,
    /** Speaks for the meeting's capture, which is another than the check's. */
    meetingSays(status: CaptureManagerStatus): void {
      for (const listener of meetingListeners) listener(status)
    },
    /** Passes on `count` frames of a channel, each sample of which is `sample`. */
    frames(channel: AudioChannel, sample: number, count = 1): void {
      for (let made = 0; made < count; made++) {
        check.hear({ channel, firstSample, samples: new Int16Array(FRAME).fill(sample) })
        firstSample += FRAME
      }
    },
    /** A check that runs with both sources open. */
    open(): void {
      check.start()
      say({ status: "opened", source: "microphone" })
      say({ status: "opened", source: "system" })
      say({ status: "started" })
    }
  }
}

describe("a sound check that is asked for", () => {
  it("opens the microphone that was picked and this Mac's audio, and says that both are opening", () => {
    const { check, capture, told, around } = checking()
    around.deviceId = "usb-microphone"

    expect(check.start()).toEqual({ ok: true })

    expect(capture.started).toEqual([{ source: "both", deviceId: "usb-microphone" }])
    expect(told).toEqual([{ running: true, microphone: OPENING, system: OPENING }])
  })

  // The audio is the meeting's then: a second capture would open the microphone under it.
  it.each(["starting", "running", "restarting"] as const)("is refused while a meeting's capture is %s, and opens nothing", (stage) => {
    const { check, capture, told, timers, around } = checking()
    around.meeting = stage

    expect(check.start()).toEqual({ ok: false, reason: "meeting" })

    expect(capture.started).toEqual([])
    expect(told).toEqual([])
    expect(timers.pending()).toBe(0)
    expect(check.state().running).toBe(false)
  })

  it("is answered as done while one runs, which goes on as it was", () => {
    const { check, capture, timers } = checking()
    check.start()

    expect(check.start()).toEqual({ ok: true })

    expect(capture.started).toHaveLength(1)
    expect(timers.pending()).toBe(1)
  })
})

describe("what a sound check says of a source", () => {
  it("is that it is open once the capture says it opened", () => {
    const { check, say, told } = checking()
    check.start()

    say({ status: "opened", source: "microphone" })

    expect(told.at(-1)).toEqual({ running: true, microphone: { ...OPENING, stage: "open" }, system: OPENING })
  })

  it("is that it failed and why, when the capture could not open it", () => {
    const { check, say, told } = checking()
    check.start()

    say({ status: "failed", source: "system", code: "denied", reopening: false })

    expect(told.at(-1)?.system).toEqual({ ...NOT_OPEN, stage: "failed", failure: "denied" })
  })

  // A sample is a magnitude of 32,768 at the most, and digital silence a root mean square under 3.2768 of that.
  it.each([
    ["at the last value under the limit of digital silence", 3, false],
    ["at the first value over it", 4, true]
  ])("is whether it had sound: a frame %s", (_where, sample, heard) => {
    const { check, frames, open } = checking()
    open()

    frames(AUDIO_CHANNEL_MICROPHONE, sample)

    expect(check.state().microphone.heard).toBe(heard)
    expect(check.state().system.heard).toBe(false)
  })

  it("is how loud it is, from nothing for silence to one for full scale, on a scale of 60 dB", () => {
    const { frames, open, told } = checking()
    open()
    // Told at every tenth frame: the loudest frame since the last tenth is the level.
    const levelOf = (sample: number): number => {
      frames(AUDIO_CHANNEL_SYSTEM, sample, 10)
      return told.at(-1)?.system.level ?? Number.NaN
    }

    expect(levelOf(0)).toBe(0)
    expect(levelOf(32)).toBe(0)
    expect(levelOf(33)).toBeGreaterThan(0)
    // 1,036 is 30 dB under full scale, which is half of the scale.
    expect(levelOf(1036)).toBeCloseTo(0.5, 3)
    expect(levelOf(32_767)).toBeCloseTo(1, 4)
  })

  it("is told at a source's first sound, and otherwise at every tenth frame, not at each", () => {
    const { frames, open, told } = checking()
    open()
    const before = told.length

    frames(AUDIO_CHANNEL_MICROPHONE, SOUND)
    expect(told).toHaveLength(before + 1)
    frames(AUDIO_CHANNEL_MICROPHONE, SOUND, 8)
    expect(told).toHaveLength(before + 1)
    frames(AUDIO_CHANNEL_MICROPHONE, SOUND)
    expect(told).toHaveLength(before + 2)
  })

  it("is the loudest of the frames since it was last told, each source by its own channel", () => {
    const { frames, open, told } = checking()
    open()
    // The microphone's first sound is told of at once, which begins the count of ten anew for neither source.
    frames(AUDIO_CHANNEL_MICROPHONE, SOUND)
    frames(AUDIO_CHANNEL_MICROPHONE, 0, 3)
    frames(AUDIO_CHANNEL_MICROPHONE, 1036)
    frames(AUDIO_CHANNEL_MICROPHONE, 0, 4)

    frames(AUDIO_CHANNEL_SYSTEM, 0)

    expect(told.at(-1)?.microphone.level).toBeCloseTo(0.5, 3)
    expect(told.at(-1)?.system.level).toBe(0)
  })

  // The page says so after ten seconds of nothing but digital silence: what macOS gives an app it has not allowed.
  it("is that it sends only silence once the page says so, until it has sound", () => {
    const { check, say, frames, open } = checking()
    open()

    say({ status: "silent", source: "system" })
    expect(check.state().system).toMatchObject({ silent: true, heard: false })

    frames(AUDIO_CHANNEL_SYSTEM, SOUND)
    expect(check.state().system).toMatchObject({ silent: false, heard: true })
  })

  it("is not that it sends only silence when the page says so of a source that was heard before", () => {
    const { check, say, frames, open } = checking()
    open()
    frames(AUDIO_CHANNEL_MICROPHONE, SOUND)

    say({ status: "silent", source: "microphone" })

    expect(check.state().microphone).toMatchObject({ silent: false, heard: true })
  })
})

describe("a sound check that runs", () => {
  it("ends by itself a moment after it has heard both sources, so that its last levels are seen", () => {
    const { check, capture, frames, open, timers } = checking()
    open()
    frames(AUDIO_CHANNEL_MICROPHONE, SOUND)
    frames(AUDIO_CHANNEL_SYSTEM, SOUND)

    timers.advance(SOUND_CHECK_DONE_MS - 1)
    expect([check.state().running, capture.stops]).toEqual([true, 0])
    timers.advance(1)

    expect([check.state().running, capture.stops]).toEqual([false, 1])
    expect(timers.pending()).toBe(0)
  })

  it("goes on while one source has not been heard, and ends after a minute at the latest", () => {
    const { check, capture, frames, open, timers } = checking()
    open()
    frames(AUDIO_CHANNEL_MICROPHONE, SOUND)

    timers.advance(SOUND_CHECK_MS - 1)
    expect([check.state().running, capture.stops]).toEqual([true, 0])
    timers.advance(1)

    expect([check.state().running, capture.stops]).toEqual([false, 1])
  })

  // Nothing is left to find: the source that could not be opened will not be heard.
  it("ends a moment after the one source that opened was heard, when the other could not be opened", () => {
    const { check, capture, say, frames, timers } = checking()
    check.start()
    say({ status: "opened", source: "microphone" })
    say({ status: "failed", source: "system", code: "no_audio", reopening: false })
    say({ status: "started" })
    expect(timers.pending()).toBe(1)

    frames(AUDIO_CHANNEL_MICROPHONE, SOUND)
    timers.advance(SOUND_CHECK_DONE_MS)

    expect([check.state().running, capture.stops]).toEqual([false, 1])
  })

  it("ends when it is stopped, and with it both of its timers", () => {
    const { check, capture, frames, open, timers } = checking()
    open()
    frames(AUDIO_CHANNEL_MICROPHONE, SOUND)
    frames(AUDIO_CHANNEL_SYSTEM, SOUND)
    expect(timers.pending()).toBe(2)

    check.stop()

    expect([check.state().running, capture.stops]).toEqual([false, 1])
    expect(timers.pending()).toBe(0)
  })

  // A page that could open neither source says that its capture stopped, and so does a window that kept failing.
  it("ends when its capture ends by itself", () => {
    const { check, say, timers } = checking()
    check.start()
    say({ status: "failed", source: "microphone", code: "denied", reopening: false })
    say({ status: "failed", source: "system", code: "denied", reopening: false })

    say({ status: "stopped", reason: "no_source" })

    expect(check.state()).toEqual({
      running: false,
      microphone: { ...NOT_OPEN, stage: "failed", failure: "denied" },
      system: { ...NOT_OPEN, stage: "failed", failure: "denied" }
    })
    expect(timers.pending()).toBe(0)
  })

  it("is not stopped again when it is stopped while none runs", () => {
    const { check, capture } = checking()

    check.stop()

    expect(capture.stops).toBe(0)
  })

  // The audio is the meeting's from then on: the check lets go of the microphone as the meeting's capture begins.
  it("ends as a meeting's capture starts, and with it both of its timers", () => {
    const { check, capture, meetingSays, open, timers } = checking()
    open()

    meetingSays({ status: "starting" })

    expect([check.state().running, capture.stops]).toEqual([false, 1])
    expect(timers.pending()).toBe(0)
  })

  it("goes on through whatever else a meeting's capture says", () => {
    const { check, capture, meetingSays, open } = checking()
    open()

    meetingSays({ status: "opened", source: "microphone" })
    meetingSays({ status: "started" })
    meetingSays({ status: "stopped", reason: "asked" })

    expect([check.state().running, capture.stops]).toEqual([true, 0])
  })

  it("has nothing to stop when a meeting's capture starts while none runs", () => {
    const { capture, meetingSays, told } = checking()

    meetingSays({ status: "starting" })

    expect(capture.stops).toBe(0)
    expect(told).toEqual([])
  })
})

describe("a sound check that has ended", () => {
  it("keeps whether each source was heard, shows no level, and says that nothing is open", () => {
    const { check, frames, open, told } = checking()
    open()
    frames(AUDIO_CHANNEL_MICROPHONE, SOUND, 10)

    check.stop()

    const ended = { running: false, microphone: { ...NOT_OPEN, heard: true }, system: NOT_OPEN }
    expect(check.state()).toEqual(ended)
    expect(told.at(-1)).toEqual(ended)
  })

  it("takes no frame that was still on its way", () => {
    const { check, frames, open, told } = checking()
    open()
    check.stop()
    const before = told.length

    frames(AUDIO_CHANNEL_SYSTEM, SOUND, 20)

    expect(check.state().system.heard).toBe(false)
    expect(told).toHaveLength(before)
  })

  it("is followed by a check that starts afresh: what the one before heard is not carried over", () => {
    const { check, frames, open } = checking()
    open()
    frames(AUDIO_CHANNEL_MICROPHONE, SOUND)
    frames(AUDIO_CHANNEL_SYSTEM, SOUND)
    check.stop()

    check.start()

    expect(check.state()).toEqual({ running: true, microphone: OPENING, system: OPENING })
  })

  // What it heard is measured and dropped: the log has that each source was heard or why it failed, and no level.
  it("logs whether each source was heard and why one failed, once, and nothing of the sound", () => {
    const { check, say, frames, logged } = checking()
    check.start()
    say({ status: "opened", source: "microphone" })
    say({ status: "failed", source: "system", code: "denied", reopening: false })
    frames(AUDIO_CHANNEL_MICROPHONE, SOUND, 25)

    check.stop()

    expect(logged).toEqual([
      ["setup", "sound_check", { microphoneHeard: true, systemHeard: false, microphoneFailure: null, systemFailure: "denied" }]
    ])
  })
})
