import { format } from "node:util"
import type { AudioFrame } from "@kuroko/protocol"
import { describe, expect, it, onTestFinished, vi } from "vitest"
import {
  serveCapture,
  type CaptureAudio,
  type CaptureDevices,
  type CapturePort,
  type CaptureStream,
  type CaptureTap,
  type CaptureTrack,
  type MicrophoneConstraints
} from "../src/capture/capture"
import type { AudioDevice } from "../src/capture/devices"
import type { TapBlock } from "../src/capture/tap"
import { captureMessage } from "../src/main/capture/messages"
import { captureNotice } from "../src/main/meeting/notices"
import { NO_NOTICES, noticeLine, noticesReducer } from "../src/renderer/lib/meetingNotices"
import type { CaptureMessage, CaptureStatus, MicrophonesMessage } from "../src/shared/capture"

// Labels as Chromium reports them on macOS: the connection type in brackets, and a "Default - " entry.
const builtIn: AudioDevice = { kind: "audioinput", deviceId: "mac", groupId: "g-mac", label: "MacBook Pro Microphone (Built-in)" }
const airPods: AudioDevice = { kind: "audioinput", deviceId: "pods", groupId: "g-pods", label: "AirPods (Bluetooth)" }
const usb: AudioDevice = { kind: "audioinput", deviceId: "usb", groupId: "g-usb", label: "Yeti Stereo Microphone (046d:0ab1)" }
const defaultOf = (device: AudioDevice): AudioDevice => ({ ...device, deviceId: "default", label: `Default - ${device.label}` })
/** The built-in microphone as a list names it, the default. */
const builtInListed = { id: "mac", name: "MacBook Pro Microphone", transport: "built-in", isDefault: true } as const

/** What Chromium throws when a device cannot be opened: the name says why. */
function refusal(name: string): Error {
  return Object.assign(new Error(`${name} from the stand-in devices`), { name })
}

class FakeTrack implements CaptureTrack {
  readyState = "live"
  private readonly ended: Array<() => void> = []

  constructor(
    readonly kind: "audio" | "video",
    private readonly groupId: string
  ) {}

  getSettings(): { groupId: string } {
    return { groupId: this.groupId }
  }

  // Like a real track, one that its page stops tells no listener that it ended.
  stop(): void {
    this.readyState = "ended"
  }

  addEventListener(_type: "ended", listener: () => void): void {
    this.ended.push(listener)
  }

  /** The device went away. */
  end(): void {
    this.readyState = "ended"
    for (const listener of this.ended) listener()
  }
}

class FakeStream implements CaptureStream {
  /** How loud its tone is; 0 is the digital silence of a device that sends nothing. */
  level = 0.1
  /** Whether the audio thread hears nothing of it at all, not even silence. */
  stalled = false

  constructor(readonly tracks: FakeTrack[]) {}

  get audio(): FakeTrack {
    return this.getAudioTracks()[0]
  }

  getAudioTracks(): FakeTrack[] {
    return this.tracks.filter((track) => track.kind === "audio")
  }

  getVideoTracks(): FakeTrack[] {
    return this.tracks.filter((track) => track.kind === "video")
  }

  getTracks(): FakeTrack[] {
    return this.tracks
  }
}

/**
 * The stand-in devices. System audio is answered at once and a microphone only after the devices were listed, so of
 * two sources that are opened side by side system audio is the first to say what became of it.
 */
class FakeDevices implements CaptureDevices<FakeStream> {
  list: AudioDevice[] = [defaultOf(builtIn), builtIn]
  /** What the next opens of each kind are answered with, in turn, in place of a stream: a refusal, or a wait. */
  microphoneAnswers: Array<Error | object | Promise<void>> = []
  systemAnswers: Array<Error | "no audio"> = []
  /** The list as it reads once a microphone was opened: until then Chromium hides the labels. */
  listOncePermitted: AudioDevice[] | null = null
  /** What the next listings are answered with, in turn, in place of the list. */
  listRefusals: Error[] = []
  /** How loud the streams opened from now on are. */
  level = 0.1
  readonly asked: MicrophoneConstraints[] = []
  readonly microphones: FakeStream[] = []
  readonly systems: FakeStream[] = []
  readonly listeners = new Set<() => void>()

  enumerateDevices(): Promise<AudioDevice[]> {
    const refusal = this.listRefusals.shift()
    return refusal === undefined ? Promise.resolve(this.list) : Promise.reject(refusal)
  }

  async getUserMedia(constraints: MicrophoneConstraints): Promise<FakeStream> {
    this.asked.push(constraints)
    const answer = this.microphoneAnswers.shift()
    if (answer instanceof Promise) await answer
    else if (answer !== undefined) throw answer
    this.list = this.listOncePermitted ?? this.list
    const id = constraints.audio.deviceId?.exact ?? "default"
    const stream = this.stream([new FakeTrack("audio", this.list.find((device) => device.deviceId === id)?.groupId ?? "")])
    this.microphones.push(stream)
    return stream
  }

  getDisplayMedia(): Promise<FakeStream> {
    const answer = this.systemAnswers.shift()
    if (answer instanceof Error) return Promise.reject(answer)
    const video = new FakeTrack("video", "")
    const stream = this.stream(answer === "no audio" ? [video] : [new FakeTrack("audio", ""), video])
    this.systems.push(stream)
    return Promise.resolve(stream)
  }

  addEventListener(_type: "devicechange", listener: () => void): void {
    this.listeners.add(listener)
  }

  removeEventListener(_type: "devicechange", listener: () => void): void {
    this.listeners.delete(listener)
  }

  /** A device was plugged in or taken away. */
  change(list: AudioDevice[]): void {
    this.list = list
    for (const listener of this.listeners) listener()
  }

  private stream(tracks: FakeTrack[]): FakeStream {
    const stream = new FakeStream(tracks)
    stream.level = this.level
    return stream
  }
}

class FakeTap implements CaptureTap<FakeStream> {
  stream: FakeStream | null = null

  constructor(readonly onBlock: (block: TapBlock) => void) {}

  connect(stream: FakeStream): void {
    this.stream = stream
  }
}

const RATE_HZ = 48_000
const BLOCK_FRAMES = 128

/** The audio thread: its clock moves on a block at a time, and each tap hands on what its stream sends meanwhile. */
class FakeAudio implements CaptureAudio<FakeStream> {
  readonly sampleRate = RATE_HZ
  readonly taps: FakeTap[] = []
  closed = false
  private frame = 0

  tap(onBlock: (block: TapBlock) => void): FakeTap {
    const tap = new FakeTap(onBlock)
    this.taps.push(tap)
    return tap
  }

  close(): Promise<void> {
    this.closed = true
    return Promise.resolve()
  }

  /** Lets `ms` pass on the audio clock. As in Chromium, a stream whose track has ended still sends blocks, of silence. */
  run(ms: number): void {
    for (let blocks = Math.round((ms * RATE_HZ) / 1000 / BLOCK_FRAMES); blocks > 0; blocks--) {
      for (const tap of this.taps) {
        const stream = tap.stream
        if (!stream || stream.stalled) continue
        const level = stream.audio.readyState === "live" ? stream.level : 0
        const tone = (index: number): number => level * Math.sin((2 * Math.PI * 440 * (this.frame + index)) / RATE_HZ)
        tap.onBlock(Float64Array.from({ length: 1 + BLOCK_FRAMES }, (_, index) => (index === 0 ? this.frame : tone(index - 1))))
      }
      this.frame += BLOCK_FRAMES
    }
  }
}

class FakePort implements CapturePort {
  readonly messages: Array<CaptureMessage | MicrophonesMessage> = []

  postMessage(message: CaptureMessage | MicrophonesMessage): void {
    this.messages.push(message)
  }

  get statuses(): CaptureStatus[] {
    return this.messages.filter((message) => "status" in message)
  }

  get lists(): MicrophonesMessage[] {
    return this.messages.filter((message) => "microphones" in message)
  }

  frames(channel: number): AudioFrame[] {
    return this.messages.filter((message) => "samples" in message).filter((frame) => frame.channel === channel)
  }
}

/** Timers that run when a test moves the time on, and never by themselves. */
class Timers {
  private waiting: Array<{ at: number; fn: () => void }> = []
  private now = 0

  readonly set = (fn: () => void, ms: number): (() => void) => {
    const timer = { at: this.now + ms, fn }
    this.waiting.push(timer)
    return () => {
      this.waiting = this.waiting.filter((other) => other !== timer)
    }
  }

  advance(ms: number): void {
    this.now += ms
    const due = this.waiting.filter((timer) => timer.at <= this.now)
    this.waiting = this.waiting.filter((timer) => timer.at > this.now)
    for (const timer of due) timer.fn()
  }
}

/** Lets every promise that can settle do so. */
function settled(): Promise<void> {
  return new Promise((resolve) => setImmediate(resolve))
}

function page() {
  const devices = new FakeDevices()
  const port = new FakePort()
  const timers = new Timers()
  const audios: FakeAudio[] = []
  let audioFails = false
  const send = serveCapture(port, {
    devices,
    openAudio: () => {
      if (audioFails) return Promise.reject(new Error("the stand-in audio thread does not open"))
      audios.push(new FakeAudio())
      return Promise.resolve(audios[audios.length - 1])
    },
    setTimer: timers.set
  })
  return {
    devices,
    port,
    timers,
    audios,
    send,
    failAudio: () => {
      audioFails = true
    },
    /** Starts a capture and waits for it to run. The audio thread it opened is the last of `audios`. */
    async start(source: "microphone" | "system" | "both", deviceId = ""): Promise<FakeAudio> {
      send({ type: "start", source, deviceId })
      await settled()
      return audios[audios.length - 1]
    }
  }
}

const firstSamples = (frames: AudioFrame[]): number[] => frames.map((frame) => frame.firstSample)
/** Every 320th number from `from`, `count` of them: where frames lie that follow one another without a gap. */
const inStep = (from: number, count: number): number[] => Array.from({ length: count }, (_, index) => from + index * 320)

/** The one line a window shows of the meeting once the shell has read these statuses and told the windows of each. */
function lineShown(statuses: CaptureStatus[]): string | null {
  return noticeLine(
    statuses.reduce((said, status) => {
      const read = captureMessage(status)
      const notice = read !== null && "status" in read && read.status !== "stopped" ? captureNotice(read) : null
      return notice === null ? said : noticesReducer(said, { type: "shell", notice })
    }, NO_NOTICES)
  )
}

describe("starting a capture", () => {
  it("opens both sources, says so, and sends each as frames of its own channel on the one clock", async () => {
    const { port, devices, start } = page()
    const audio = await start("both")
    expect(port.statuses).toEqual([
      { status: "opened", source: "system" },
      { status: "opened", source: "microphone" },
      { status: "started" }
    ])
    audio.run(1000)
    // The channel is the speaker: 0 is the microphone, the user, and 1 is system audio, everyone else.
    expect(audio.taps.map((tap) => tap.stream)).toEqual([devices.systems[0], devices.microphones[0]])
    expect(firstSamples(port.frames(0))).toEqual(inStep(0, 50))
    expect(firstSamples(port.frames(1))).toEqual(inStep(0, 50))
    expect(port.messages).toHaveLength(3 + 100)
  })

  it("sends frames of exactly 320 samples, which hold the sound", async () => {
    const { port, start } = page()
    const audio = await start("microphone")
    audio.run(1000)
    const frames = port.frames(0)
    expect(frames.every((frame) => frame.samples.length === 320)).toBe(true)
    // A tone at a tenth of full scale went in.
    const peak = Math.max(...frames.slice(1).flatMap((frame) => [...frame.samples]))
    expect(peak).toBeGreaterThan(3_200)
    expect(peak).toBeLessThan(3_300)
  })

  // Echo cancellation, noise suppression and automatic gain each blur words for a speech model.
  it("opens the microphone raw, with one channel", async () => {
    const { devices, start } = page()
    await start("microphone")
    expect(devices.asked).toEqual([
      { audio: { channelCount: 1, echoCancellation: false, noiseSuppression: false, autoGainControl: false } }
    ])
  })

  it("opens the microphone alone when that is the setting", async () => {
    const { port, devices, start } = page()
    const audio = await start("microphone")
    audio.run(1000)
    expect(port.statuses).toEqual([{ status: "opened", source: "microphone" }, { status: "started" }])
    expect(devices.systems).toEqual([])
    expect(port.frames(0)).toHaveLength(50)
    expect(port.frames(1)).toEqual([])
  })

  it("opens system audio alone when that is the setting, and lets go of the picture the request brings along", async () => {
    const { port, devices, start } = page()
    const audio = await start("system")
    audio.run(1000)
    expect(port.statuses).toEqual([{ status: "opened", source: "system" }, { status: "started" }])
    expect(devices.asked).toEqual([])
    expect(devices.systems[0].getVideoTracks().map((track) => track.readyState)).toEqual(["ended"])
    expect(devices.systems[0].audio.readyState).toBe("live")
    expect(port.frames(0)).toEqual([])
    expect(port.frames(1)).toHaveLength(50)
  })

  it("runs on the microphone when system audio does not open, and says why it did not", async () => {
    const { port, devices, start } = page()
    devices.systemAnswers = [refusal("NotAllowedError")]
    const audio = await start("both")
    audio.run(1000)
    expect(port.statuses).toEqual([
      { status: "failed", source: "system", code: "denied", reopening: false },
      { status: "opened", source: "microphone" },
      { status: "started" }
    ])
    expect(port.frames(0)).toHaveLength(50)
    expect(port.frames(1)).toEqual([])
  })

  it("runs on system audio when the microphone does not open", async () => {
    const { port, devices, start } = page()
    devices.microphoneAnswers = [refusal("NotFoundError")]
    const audio = await start("both", "unplugged")
    audio.run(1000)
    expect(port.statuses).toEqual([
      { status: "opened", source: "system" },
      { status: "failed", source: "microphone", code: "not_found", reopening: false },
      { status: "started" }
    ])
    expect(port.frames(0)).toEqual([])
    expect(port.frames(1)).toHaveLength(50)
  })

  it("answers with stopped when nothing opens, and opens no audio thread", async () => {
    const { port, devices, audios, start } = page()
    devices.microphoneAnswers = [refusal("NotAllowedError")]
    devices.systemAnswers = [refusal("NotAllowedError")]
    await start("both")
    expect(port.statuses).toEqual([
      { status: "failed", source: "system", code: "denied", reopening: false },
      { status: "failed", source: "microphone", code: "denied", reopening: false },
      { status: "stopped" }
    ])
    expect(audios).toEqual([])
  })

  it.each([
    ["NotAllowedError", "denied"],
    ["NotFoundError", "not_found"],
    ["OverconstrainedError", "not_found"],
    ["NotReadableError", "unreadable"],
    ["AbortError", "failed"]
  ])("says %s as the code %s", async (name, code) => {
    const { port, devices, start } = page()
    devices.microphoneAnswers = [refusal(name)]
    await start("microphone")
    expect(port.statuses).toEqual([{ status: "failed", source: "microphone", code, reopening: false }, { status: "stopped" }])
  })

  // Chromium has thrown an OverconstrainedError that was no Error, and an open can fail with anything.
  it("reads the name of what was thrown even when that is no Error, and takes anything else for a failure", async () => {
    const { port, devices, start } = page()
    devices.microphoneAnswers = [{ name: "OverconstrainedError", constraint: "deviceId" }, { reason: "unknown" }]
    await start("microphone")
    await start("microphone")
    expect(port.statuses.filter((status) => status.status === "failed").map((status) => status.code)).toEqual(["not_found", "failed"])
  })

  it("takes system audio that comes without sound for a failure, and lets go of what did come", async () => {
    const { port, devices, start } = page()
    devices.systemAnswers = ["no audio"]
    await start("system")
    expect(port.statuses).toEqual([{ status: "failed", source: "system", code: "no_audio", reopening: false }, { status: "stopped" }])
    expect(devices.systems[0].getTracks().map((track) => track.readyState)).toEqual(["ended"])
  })

  it("gives up every source it opened when the audio thread does not open", async () => {
    const { port, devices, failAudio, start } = page()
    failAudio()
    await start("both")
    expect(port.statuses).toEqual([
      { status: "opened", source: "system" },
      { status: "opened", source: "microphone" },
      { status: "failed", source: "system", code: "failed", reopening: false },
      { status: "failed", source: "microphone", code: "failed", reopening: false },
      { status: "stopped" }
    ])
    expect([...devices.microphones, ...devices.systems].flatMap((stream) => stream.getTracks()).map((track) => track.readyState)).toEqual([
      "ended",
      "ended",
      "ended"
    ])
  })
})

// macOS may be asking the user, or have no input to give: behind a locked screen an open is never answered.
describe("a source that is slow to open", () => {
  it("holds back no other: the capture starts on the one that opened, and the slow one joins it on the same clock", async () => {
    const { port, devices, audios, start } = page()
    let open = (): void => {}
    devices.microphoneAnswers = [new Promise<void>((resolve) => (open = resolve))]

    const audio = await start("both")
    expect(port.statuses).toEqual([{ status: "opened", source: "system" }, { status: "started" }])
    audio.run(1000)
    expect(port.frames(0)).toEqual([])
    expect(firstSamples(port.frames(1))).toEqual(inStep(0, 50))

    open()
    await settled()
    expect(port.statuses.at(-1)).toEqual({ status: "opened", source: "microphone" })
    audio.run(1000)
    expect(firstSamples(port.frames(0))).toEqual(inStep(16_000, 50))
    expect(firstSamples(port.frames(1))).toEqual(inStep(0, 100))
    expect(audios).toHaveLength(1)
  })

  it("is said to be waited for when it has not opened within 5 seconds, and to have opened when it then does", async () => {
    const { port, devices, timers, send } = page()
    let open = (): void => {}
    devices.microphoneAnswers = [new Promise<void>((resolve) => (open = resolve))]
    send({ type: "start", source: "microphone", deviceId: "" })
    await settled()

    timers.advance(4_999)
    expect(port.statuses).toEqual([])
    timers.advance(1)
    expect(port.statuses).toEqual([{ status: "waiting", source: "microphone" }])

    open()
    await settled()
    expect(port.statuses).toEqual([
      { status: "waiting", source: "microphone" },
      { status: "opened", source: "microphone" },
      { status: "started" }
    ])
  })

  it("is not said to be waited for once it has opened, or has failed", async () => {
    const { port, devices, timers, start } = page()
    devices.systemAnswers = [refusal("NotAllowedError")]
    await start("both")
    const said = port.statuses.length

    timers.advance(60_000)

    expect(port.statuses).toHaveLength(said)
  })

  it("is said to have failed when it does, after the capture began to run on the other, which goes on", async () => {
    const { port, devices, start } = page()
    let refuse = (): void => {}
    devices.microphoneAnswers = [new Promise<void>((_, reject) => (refuse = () => reject(refusal("NotAllowedError"))))]
    const audio = await start("both")

    refuse()
    await settled()

    expect(port.statuses).toEqual([
      { status: "opened", source: "system" },
      { status: "started" },
      { status: "failed", source: "microphone", code: "denied", reopening: false }
    ])
    audio.run(1000)
    expect(port.frames(1)).toHaveLength(50)
  })

  // The dead-microphone watchdog hears nothing of a microphone while another is opened in its place.
  it("is said to be waited for as well when it is being opened again", async () => {
    const { port, devices, timers, start } = page()
    await start("microphone")
    devices.microphoneAnswers = [new Promise<void>(() => {})]
    devices.microphones[0].audio.end()
    await settled()

    timers.advance(4_999)
    expect(port.statuses.at(-1)).toEqual({ status: "started" })
    timers.advance(1)

    expect(port.statuses.at(-1)).toEqual({ status: "waiting", source: "microphone" })
  })

  it("does not keep the capture from ending when the audio thread does not open", async () => {
    const { port, devices, failAudio, start } = page()
    devices.microphoneAnswers = [new Promise<void>(() => {})]
    failAudio()

    await start("both")

    expect(port.statuses).toEqual([
      { status: "opened", source: "system" },
      { status: "failed", source: "system", code: "failed", reopening: false },
      { status: "stopped" }
    ])
    expect(devices.systems[0].getTracks().every((track) => track.readyState === "ended")).toBe(true)
  })
})

describe("which microphone a capture opens", () => {
  it("is the built-in one when the default is a Bluetooth headset", async () => {
    const { devices, start } = page()
    devices.list = [defaultOf(airPods), builtIn, airPods]
    await start("microphone")
    expect(devices.asked.map((constraints) => constraints.audio.deviceId)).toEqual([{ exact: "mac" }])
  })

  it("is the Bluetooth headset when that is the one picked", async () => {
    const { devices, start } = page()
    devices.list = [defaultOf(builtIn), builtIn, airPods]
    await start("microphone", "pods")
    expect(devices.asked.map((constraints) => constraints.audio.deviceId)).toEqual([{ exact: "pods" }])
  })

  // Before the first permission Chromium hides every label, and a Bluetooth default is known by its label.
  it("is opened again as the built-in one when the labels first show that the default is Bluetooth", async () => {
    const { devices, port, start } = page()
    devices.listOncePermitted = [defaultOf(airPods), builtIn, airPods]
    devices.list = devices.listOncePermitted.map((device) => ({ ...device, label: "" }))
    await start("microphone")
    expect(devices.asked.map((constraints) => constraints.audio.deviceId)).toEqual([undefined, { exact: "mac" }])
    expect(devices.microphones.map((stream) => stream.audio.readyState)).toEqual(["ended", "live"])
    expect(port.statuses).toEqual([{ status: "opened", source: "microphone" }, { status: "started" }])
  })
})

describe("a source whose device changes", () => {
  it("is swapped in place a second after the devices last changed, without a break in its frames", async () => {
    const { devices, port, timers, start } = page()
    devices.list = [defaultOf(usb), builtIn, usb]
    const audio = await start("microphone")
    audio.run(1000)
    devices.change([defaultOf(builtIn), builtIn])
    timers.advance(500)
    // Bluetooth arrives in steps: each change starts the wait again.
    devices.change([defaultOf(builtIn), builtIn])
    timers.advance(999)
    await settled()
    expect(devices.microphones).toHaveLength(1)
    timers.advance(1)
    await settled()
    audio.run(1000)
    expect(devices.microphones.map((stream) => stream.audio.readyState)).toEqual(["ended", "live"])
    expect(audio.taps).toHaveLength(1)
    expect(audio.taps[0].stream).toBe(devices.microphones[1])
    expect(port.statuses.at(-1)).toEqual({ status: "swapped", source: "microphone", fellBack: false })
    // The old microphone was heard until the new one took its place.
    expect(firstSamples(port.frames(0))).toEqual(inStep(0, 100))
  })

  it("stays as it is when the devices change and the microphone that is open is still the one to use", async () => {
    const { devices, timers, start } = page()
    await start("microphone")
    devices.change([defaultOf(builtIn), builtIn, usb])
    timers.advance(1000)
    await settled()
    expect(devices.microphones).toHaveLength(1)
  })

  // The audio thread heard nothing of the source for a while. The clock ran on, so its later frames lie where they were heard.
  it("keeps the clock when it is opened again: the gap shows in its frames, and the other source has none", async () => {
    const { devices, port, start } = page()
    let reopen = (): void => {}
    const audio = await start("both")
    audio.run(1000)
    devices.microphoneAnswers = [new Promise<void>((resolve) => (reopen = resolve))]
    devices.microphones[0].stalled = true
    devices.microphones[0].audio.end()
    await settled()
    audio.run(2000)
    expect(port.frames(0)).toHaveLength(50)
    reopen()
    await settled()
    audio.run(1000)
    expect(port.statuses.at(-1)).toEqual({ status: "swapped", source: "microphone", fellBack: false })
    expect(firstSamples(port.frames(0))).toEqual([...inStep(0, 50), ...inStep(48_000, 50)])
    expect(firstSamples(port.frames(1))).toEqual(inStep(0, 200))
  })

  // What Chromium does with a track that ended: its frames go on, and hold nothing.
  it("is sent on as silence while its device is gone, and is not taken for a dead microphone meanwhile", async () => {
    const { devices, port, start } = page()
    let reopen = (): void => {}
    const audio = await start("microphone")
    audio.run(1000)
    devices.microphoneAnswers = [new Promise<void>((resolve) => (reopen = resolve))]
    devices.microphones[0].audio.end()
    await settled()
    audio.run(5000)
    reopen()
    await settled()
    audio.run(1000)
    expect(firstSamples(port.frames(0))).toEqual(inStep(0, 350))
    expect(
      new Set(
        port
          .frames(0)
          .slice(55, 295)
          .flatMap((frame) => [...frame.samples])
      )
    ).toEqual(new Set([0]))
    // Five seconds of silence while another microphone was being opened asked for no second one and raised no alarm.
    expect(devices.asked).toHaveLength(2)
    expect(port.statuses.map((status) => status.status)).toEqual(["opened", "started", "swapped"])
  })

  it("opens system audio again when its track ends", async () => {
    const { devices, port, start } = page()
    const audio = await start("system")
    devices.systems[0].audio.end()
    await settled()
    audio.run(1000)
    expect(devices.systems).toHaveLength(2)
    expect(port.statuses.at(-1)).toEqual({ status: "swapped", source: "system", fellBack: false })
    expect(port.frames(1)).toHaveLength(50)
  })

  it("falls back to the default microphone when the one picked is gone, and says so", async () => {
    const { devices, port, start } = page()
    devices.list = [defaultOf(builtIn), builtIn, usb]
    await start("microphone", "usb")
    devices.microphoneAnswers = [refusal("NotFoundError")]
    devices.microphones[0].audio.end()
    await settled()
    expect(devices.asked.map((constraints) => constraints.audio.deviceId)).toEqual([{ exact: "usb" }, { exact: "usb" }, undefined])
    expect(port.statuses.at(-1)).toEqual({ status: "swapped", source: "microphone", fellBack: true })
  })

  it("says that a source failed when it cannot be opened again, and goes on with the other", async () => {
    const { devices, port, start } = page()
    const audio = await start("both")
    devices.microphoneAnswers = [refusal("NotReadableError")]
    devices.microphones[0].audio.end()
    await settled()
    audio.run(1000)
    expect(port.statuses.at(-1)).toEqual({ status: "failed", source: "microphone", code: "unreadable", reopening: true })
    expect(port.frames(1)).toHaveLength(50)
  })

  // What kept a source from opening the first time, a permission above all, did not keep one that was open.
  it("says of system audio that it was open, when its track ends and it cannot be opened again", async () => {
    const { devices, port, start } = page()
    const audio = await start("both")
    devices.systemAnswers = [refusal("NotAllowedError")]
    devices.systems[0].audio.end()
    await settled()
    audio.run(1000)
    expect(port.statuses.at(-1)).toEqual({ status: "failed", source: "system", code: "denied", reopening: true })
    expect(port.frames(0)).toHaveLength(50)
  })

  // The track that ended goes on sending silence, which is said of it after ten seconds as of any source.
  it("leaves the windows saying that system audio was lost, also once what is left of it is said to be silent", async () => {
    const { devices, port, start } = page()
    const audio = await start("both")
    devices.systemAnswers = [refusal("NotAllowedError")]
    devices.systems[0].audio.end()
    await settled()
    expect(lineShown(port.statuses)).toMatch(/^System audio was lost, .* Pause and resume to open it again\.$/)
    audio.run(10_100)
    expect(port.statuses.at(-1)).toEqual({ status: "silent", source: "system" })
    expect(lineShown(port.statuses)).toMatch(/^System audio was lost,/)
  })

  it("leaves the windows saying that system audio was lost when it had been said to be silent before", async () => {
    const { devices, port, start } = page()
    const audio = await start("both")
    devices.systems[0].level = 0
    audio.run(10_100)
    expect(lineShown(port.statuses)).toMatch(/^No sound is coming from this Mac's audio\./)
    devices.systemAnswers = [refusal("NotReadableError")]
    devices.systems[0].audio.end()
    await settled()
    audio.run(20_000)
    expect(lineShown(port.statuses)).toMatch(/^System audio was lost,/)
  })

  it("leaves the windows saying that the microphone could not be opened, also once the watchdog has taken it for dead", async () => {
    const { devices, port, start } = page()
    const audio = await start("both")
    devices.microphoneAnswers = [refusal("NotFoundError"), refusal("NotFoundError")]
    devices.microphones[0].audio.end()
    await settled()
    audio.run(2_100)
    await settled()
    audio.run(2_100)
    expect(port.statuses.slice(-3)).toEqual([
      { status: "failed", source: "microphone", code: "not_found", reopening: true },
      { status: "failed", source: "microphone", code: "not_found", reopening: true },
      { status: "silent", source: "microphone" }
    ])
    expect(lineShown(port.statuses)).toMatch(/^The microphone could not be opened\. .* pause and resume to try again\.$/)
  })

  it("tries a lost microphone again when the devices change", async () => {
    const { devices, port, timers, start } = page()
    await start("microphone")
    devices.microphoneAnswers = [refusal("NotFoundError")]
    devices.microphones[0].audio.end()
    await settled()
    devices.change([defaultOf(usb), builtIn, usb])
    timers.advance(1000)
    await settled()
    expect(port.statuses.slice(-2)).toEqual([
      { status: "failed", source: "microphone", code: "not_found", reopening: true },
      { status: "swapped", source: "microphone", fellBack: false }
    ])
  })
})

describe("a source that sends only silence", () => {
  it("is opened again after 2 s when it is the microphone, then said to be silent, and said to be heard again", async () => {
    const { devices, port, start } = page()
    devices.level = 0
    const audio = await start("microphone")
    audio.run(1900)
    await settled()
    expect(devices.microphones).toHaveLength(1)
    audio.run(200)
    await settled()
    expect(devices.microphones).toHaveLength(2)
    expect(port.statuses.at(-1)).toEqual({ status: "swapped", source: "microphone", fellBack: false })
    audio.run(2100)
    expect(port.statuses.at(-1)).toEqual({ status: "silent", source: "microphone" })
    devices.microphones[1].level = 0.1
    audio.run(100)
    expect(port.statuses.at(-1)).toEqual({ status: "heard", source: "microphone" })
  })

  it("is said to be silent after ten seconds when it is system audio, and to be heard when sound is back", async () => {
    const { devices, port, start } = page()
    const audio = await start("both")
    devices.systems[0].level = 0
    audio.run(9_900)
    expect(port.statuses.at(-1)).toEqual({ status: "started" })
    audio.run(200)
    expect(port.statuses.at(-1)).toEqual({ status: "silent", source: "system" })
    audio.run(20_000)
    expect(port.statuses.at(-1)).toEqual({ status: "silent", source: "system" })
    devices.systems[0].level = 0.1
    audio.run(100)
    expect(port.statuses.at(-1)).toEqual({ status: "heard", source: "system" })
    // Silence is sent on like any sound: both channels kept their frames throughout.
    expect(firstSamples(port.frames(1))).toEqual(firstSamples(port.frames(0)))
  })
})

describe("stopping a capture", () => {
  it("lets go of every track, closes the audio thread, and then says that it stopped", async () => {
    const { devices, port, timers, send, start } = page()
    const audio = await start("both")
    audio.run(1000)
    // A swap first, so that a stream which was replaced is among those to let go of.
    devices.microphones[0].audio.end()
    await settled()
    devices.change([defaultOf(builtIn), builtIn])
    send({ type: "stop" })
    await settled()
    const tracks = [...devices.microphones, ...devices.systems].flatMap((stream) => stream.getTracks())
    expect(tracks).toHaveLength(4)
    expect(tracks.every((track) => track.readyState === "ended")).toBe(true)
    expect(audio.closed).toBe(true)
    expect(port.statuses.at(-1)).toEqual({ status: "stopped" })
    expect(devices.listeners.size).toBe(0)
    // Nothing follows: the check that waited for the devices to settle is called off, and a late block is dropped.
    const sent = port.messages.length
    timers.advance(1000)
    await settled()
    for (const tap of audio.taps) tap.onBlock(new Float64Array(1 + BLOCK_FRAMES * 100).fill(0.5))
    expect(devices.microphones).toHaveLength(2)
    expect(port.messages).toHaveLength(sent)
  })

  it("waits for a start that still opens its devices, and then stops what it started", async () => {
    const { devices, port, audios, send } = page()
    let open = (): void => {}
    devices.microphoneAnswers = [new Promise<void>((resolve) => (open = resolve))]
    send({ type: "start", source: "microphone", deviceId: "" })
    send({ type: "stop" })
    await settled()
    expect(port.statuses).toEqual([])
    open()
    await settled()
    expect(port.statuses).toEqual([{ status: "opened", source: "microphone" }, { status: "started" }, { status: "stopped" }])
    expect(devices.microphones[0].audio.readyState).toBe("ended")
    expect(audios[0].closed).toBe(true)
  })

  it("lets go of a microphone that opens only after the stop", async () => {
    const { devices, send, start } = page()
    let reopen = (): void => {}
    await start("microphone")
    devices.microphoneAnswers = [new Promise<void>((resolve) => (reopen = resolve))]
    devices.microphones[0].audio.end()
    await settled()
    send({ type: "stop" })
    await settled()
    reopen()
    await settled()
    expect(devices.microphones.map((stream) => stream.audio.readyState)).toEqual(["ended", "ended"])
  })

  it("lets go of a source that opens only after the stop, and says nothing of it", async () => {
    const { devices, port, timers, send, start } = page()
    let open = (): void => {}
    devices.microphoneAnswers = [new Promise<void>((resolve) => (open = resolve))]
    await start("both")
    send({ type: "stop" })
    await settled()
    expect(port.statuses.at(-1)).toEqual({ status: "stopped" })
    const said = port.statuses.length

    timers.advance(5_000)
    open()
    await settled()

    expect(port.statuses).toHaveLength(said)
    expect(devices.microphones[0].audio.readyState).toBe("ended")
  })

  it("answers a stop with stopped when nothing runs", async () => {
    const { port, send } = page()
    send({ type: "stop" })
    await settled()
    expect(port.statuses).toEqual([{ status: "stopped" }])
  })

  it("puts a new capture in the place of the one that runs when it is asked to start again", async () => {
    const { devices, port, audios, start } = page()
    await start("microphone")
    const second = await start("system")
    second.run(1000)
    expect(devices.microphones[0].audio.readyState).toBe("ended")
    expect(audios.map((audio) => audio.closed)).toEqual([true, false])
    expect(port.statuses).toEqual([
      { status: "opened", source: "microphone" },
      { status: "started" },
      { status: "opened", source: "system" },
      { status: "started" }
    ])
    expect(port.frames(0)).toEqual([])
    expect(port.frames(1)).toHaveLength(50)
  })
})

describe("listing the microphones", () => {
  it("posts the microphones the page can name, on a page with no capture, and asks for no stream", async () => {
    const { devices, port, send } = page()
    devices.list = [defaultOf(builtIn), builtIn, airPods, usb]
    send({ type: "list" })
    await settled()
    expect(port.messages).toEqual([
      {
        microphones: [
          builtInListed,
          { id: "pods", name: "AirPods", transport: "bluetooth", isDefault: false },
          { id: "usb", name: "Yeti Stereo Microphone (046d:0ab1)", transport: "other", isDefault: false }
        ],
        namesHidden: false
      }
    ])
    expect(devices.asked).toEqual([])
    expect(devices.systems).toEqual([])
  })

  it("writes no microphone's name on its console, whose lines the shell copies into its log file", async () => {
    onTestFinished(() => void vi.restoreAllMocks())
    const written: string[] = []
    for (const level of ["debug", "info", "log", "warn", "error"] as const) {
      vi.spyOn(console, level).mockImplementation((first?: unknown, ...rest: unknown[]) => {
        written.push(format(first, ...rest))
      })
    }
    const { devices, port, send } = page()
    devices.list = [defaultOf(builtIn), builtIn, airPods, usb]

    send({ type: "list" })
    await settled()

    const names = port.lists.flatMap(({ microphones }) => microphones.map(({ name }) => name))
    expect(names).toEqual(["MacBook Pro Microphone", "AirPods", "Yeti Stereo Microphone (046d:0ab1)"])
    expect(written.filter((line) => names.some((name) => line.includes(name)))).toEqual([])
  })

  // Opening a microphone would show the names, and drop what the user hears to phone quality on a Bluetooth headset.
  it("posts no microphone it cannot name while the names are hidden, says so, and opens nothing to show them", async () => {
    const { devices, port, send } = page()
    const named = [defaultOf(airPods), builtIn, airPods]
    devices.list = named.map((device) => ({ ...device, label: "" }))
    devices.listOncePermitted = named
    send({ type: "list" })
    await settled()
    expect(port.messages).toEqual([{ microphones: [], namesHidden: true }])
    expect(devices.asked).toEqual([])
    expect(devices.systems).toEqual([])
  })

  it("posts no microphone, with no name hidden, on a Mac with no audio input", async () => {
    const { devices, port, send } = page()
    devices.list = [{ kind: "audiooutput", deviceId: "speakers", groupId: "g-mac", label: "MacBook Pro Speakers (Built-in)" }]
    send({ type: "list" })
    await settled()
    expect(port.messages).toEqual([{ microphones: [], namesHidden: false }])
  })

  it("leaves a capture that runs as it is: it says nothing of it, stops no track, and the frames go on", async () => {
    const { devices, port, send, start } = page()
    const audio = await start("both")
    audio.run(1000)
    const said = port.statuses
    send({ type: "list" })
    await settled()
    audio.run(1000)
    expect(port.lists).toEqual([{ microphones: [builtInListed], namesHidden: false }])
    expect(port.statuses).toEqual(said)
    expect([...devices.microphones, ...devices.systems].map((stream) => stream.audio.readyState)).toEqual(["live", "live"])
    expect(audio.closed).toBe(false)
    expect(port.frames(0)).toHaveLength(100)
    expect(port.frames(1)).toHaveLength(100)
  })

  it("waits behind a start that came first, and hands the capture on to a stop that comes after", async () => {
    const { devices, port, audios, send } = page()
    let open = (): void => {}
    devices.microphoneAnswers = [new Promise<void>((resolve) => (open = resolve))]
    send({ type: "start", source: "microphone", deviceId: "" })
    send({ type: "list" })
    send({ type: "stop" })
    await settled()
    expect(port.messages).toEqual([])
    open()
    await settled()
    expect(port.messages).toEqual([
      { status: "opened", source: "microphone" },
      { status: "started" },
      { microphones: [builtInListed], namesHidden: false },
      { status: "stopped" }
    ])
    expect(devices.microphones[0].audio.readyState).toBe("ended")
    expect(audios[0].closed).toBe(true)
  })

  // The shell waits for a list only so long, which ends a listing that posts nothing.
  it("posts nothing when the devices cannot be listed, and serves the next command as before", async () => {
    const { devices, port, send, start } = page()
    devices.listRefusals = [new Error("the stand-in devices are not listed")]
    send({ type: "list" })
    await settled()
    expect(port.messages).toEqual([])
    send({ type: "list" })
    await start("microphone")
    expect(port.messages).toEqual([
      { microphones: [builtInListed], namesHidden: false },
      { status: "opened", source: "microphone" },
      { status: "started" }
    ])
  })
})

describe("what the port brings", () => {
  it.each([
    [null],
    ["start"],
    [{}],
    [{ type: "pause" }],
    [{ type: "lists" }],
    [{ type: "start", source: "loud", deviceId: "" }],
    [{ type: "start", source: "both" }]
  ])("is refused when it is no command: %j", (message) => {
    const { send, port } = page()
    expect(() => send(message)).toThrow(/a capture command is/)
    expect(port.messages).toEqual([])
  })

  it("is taken when it asks for the list of microphones, and a refusal names that command with the others", async () => {
    const { send, port } = page()
    expect(() => send({ type: "list" })).not.toThrow()
    await settled()
    expect(port.lists).toHaveLength(1)
    expect(() => send({ type: "lists" })).toThrow(
      'a capture command is { type: "stop" }, { type: "list" } or { type: "start", source, deviceId }, and this message is none of them'
    )
  })
})
