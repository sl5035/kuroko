import type { AUDIO_CHANNEL_MICROPHONE, AUDIO_CHANNEL_SYSTEM } from "@kuroko/protocol"
import type { CaptureCommand, CaptureFailure, CaptureMessage, CaptureSource, CaptureStatus } from "@shared/capture"
import { isAudioSource, type AudioSource } from "@shared/types"
import { labelsHidden, microphoneFor, recheckAfterPermission, shouldReplaceMicrophone, type AudioDevice } from "./devices"
import { Framer } from "./framer"
import { OUTPUT_RATE_HZ, Resampler } from "./resampler"
import { MicWatchdog, SilenceWatch } from "./silence"
import { SwapGate } from "./swap-gate"
import { TAP_SAMPLES_FROM, type TapBlock } from "./tap"

/** A track of a stream, as far as capture uses one. */
export interface CaptureTrack {
  readonly readyState: string
  getSettings(): { groupId?: string }
  stop(): void
  addEventListener(type: "ended", listener: () => void): void
}

export interface CaptureStream {
  getAudioTracks(): CaptureTrack[]
  getVideoTracks(): CaptureTrack[]
  getTracks(): CaptureTrack[]
}

/** What the microphone is asked for with. */
export interface MicrophoneConstraints {
  audio: { deviceId?: { exact: string } } & typeof RAW
}

/** The browser's media devices, as far as capture uses them. */
export interface CaptureDevices<Stream extends CaptureStream> {
  enumerateDevices(): Promise<AudioDevice[]>
  getUserMedia(constraints: MicrophoneConstraints): Promise<Stream>
  getDisplayMedia(constraints: { audio: boolean; video: boolean }): Promise<Stream>
  addEventListener(type: "devicechange", listener: () => void): void
  removeEventListener(type: "devicechange", listener: () => void): void
}

/** One source's way through the audio thread: what is connected to it comes back block by block. */
export interface CaptureTap<Stream extends CaptureStream> {
  /** Connects a stream, in the place of the one that was connected before. */
  connect(stream: Stream): void
}

/** The audio clock and its thread. It has no way to an output device, so no change of one can stall it. */
export interface CaptureAudio<Stream extends CaptureStream> {
  /** The rate of the clock, and of the samples in every block. */
  readonly sampleRate: number
  tap(onBlock: (block: TapBlock) => void): CaptureTap<Stream>
  close(): Promise<void>
}

/** Where frames and statuses go: the port a capture page is given, whose other end the shell holds. */
export interface CapturePort {
  postMessage(message: CaptureMessage): void
}

export interface CaptureDeps<Stream extends CaptureStream> {
  devices: CaptureDevices<Stream>
  openAudio(): Promise<CaptureAudio<Stream>>
  /** Runs `fn` once after `ms` milliseconds, and returns what cancels it. */
  setTimer(fn: () => void, ms: number): () => void
}

// The microphone as it is. Echo cancellation, noise suppression and automatic gain each blur words for a speech
// model, and an echo is dealt with later, in the text.
const RAW = { channelCount: 1, echoCancellation: false, noiseSuppression: false, autoGainControl: false }

/** The channel is the speaker: the numbers are the protocol's, which the compiler holds them to. */
const CHANNELS: { microphone: typeof AUDIO_CHANNEL_MICROPHONE; system: typeof AUDIO_CHANNEL_SYSTEM } = { microphone: 0, system: 1 }
const SOURCES: Record<AudioSource, CaptureSource[]> = { microphone: ["microphone"], system: ["system"], both: ["microphone", "system"] }
/** Bluetooth arrives in steps: how long to wait after the last device change before checking the microphone. */
const DEVICE_SETTLE_MS = 1000

/** System audio was asked for and the answer held no sound. */
class NoAudioError extends Error {
  override readonly name = "NoAudioError"
}

interface Lane<Stream extends CaptureStream> {
  stream: Stream
  tap: CaptureTap<Stream>
  resampler: Resampler
  framer: Framer
}

/**
 * Serves a capture page's port: the function it returns takes each message the port brings. A start is answered
 * with `started` or `stopped` and a stop with `stopped`, in the order they came: a stop waits for a start to end.
 */
export function serveCapture<Stream extends CaptureStream>(port: CapturePort, deps: CaptureDeps<Stream>): (data: unknown) => void {
  let running: Promise<Capture<Stream> | null> = Promise.resolve(null)
  return (data) => {
    const command = commandOf(data)
    running = running.then(async (capture) => {
      await capture?.stop()
      const next = command.type === "start" ? await startCapture(command, port, deps) : null
      port.postMessage({ status: next ? "started" : "stopped" })
      return next
    })
  }
}

/** Reads what the port brought as a command. Only the shell holds the port's other end, so anything else is a mistake there. */
function commandOf(data: unknown): CaptureCommand {
  if (typeof data === "object" && data !== null && "type" in data) {
    if (data.type === "stop") return { type: "stop" }
    const start = data.type === "start" && "source" in data && "deviceId" in data
    if (start && isAudioSource(data.source) && typeof data.deviceId === "string") {
      return { type: "start", source: data.source, deviceId: data.deviceId }
    }
  }
  throw new Error(`a capture command is { type: "stop" } or { type: "start", source, deviceId }, and this message is neither`)
}

/** Opens what the command asks for and starts on whatever opened; null when nothing did, with each failure said. */
async function startCapture<Stream extends CaptureStream>(
  command: Extract<CaptureCommand, { type: "start" }>,
  port: CapturePort,
  deps: CaptureDeps<Stream>
): Promise<Capture<Stream> | null> {
  const opened = new Map<CaptureSource, Stream>()
  for (const source of SOURCES[command.source]) {
    try {
      opened.set(source, await open(deps.devices, source, command.deviceId))
      port.postMessage({ status: "opened", source })
    } catch (err) {
      port.postMessage({ status: "failed", source, code: failureOf(err) })
    }
  }
  if (opened.size === 0) return null
  let audio: CaptureAudio<Stream>
  try {
    audio = await deps.openAudio()
  } catch {
    // Without the audio thread no source can be heard, so each one that opened has failed after all.
    for (const [source, stream] of opened) {
      stopTracks(stream)
      port.postMessage({ status: "failed", source, code: "failed" })
    }
    return null
  }
  const capture = new Capture(command.deviceId, audio, port, deps)
  for (const [source, stream] of opened) capture.attach(source, stream)
  return capture
}

/** A capture that runs: each source it has goes through the audio thread, the resampler and the framer to the port. */
class Capture<Stream extends CaptureStream> {
  private readonly lanes = new Map<CaptureSource, Lane<Stream>>()
  private readonly gates: Record<CaptureSource, SwapGate> = { microphone: new SwapGate(), system: new SwapGate() }
  private readonly microphoneWatch = new MicWatchdog({
    reopen: () => void this.replace("microphone"),
    dead: () => this.post({ status: "silent", source: "microphone" }),
    recovered: () => this.post({ status: "heard", source: "microphone" })
  })
  private readonly systemWatch = new SilenceWatch({
    silent: () => this.post({ status: "silent", source: "system" }),
    heard: () => this.post({ status: "heard", source: "system" })
  })
  private cancelSettle: (() => void) | null = null
  private stopped = false

  constructor(
    private readonly deviceId: string,
    private readonly audio: CaptureAudio<Stream>,
    private readonly port: CapturePort,
    private readonly deps: CaptureDeps<Stream>
  ) {
    deps.devices.addEventListener("devicechange", this.onDeviceChange)
  }

  /** Gives a source a stream: its first, or one in the place of the stream it had, which is let go. */
  attach(source: CaptureSource, stream: Stream): void {
    const lane = this.lanes.get(source)
    if (lane) {
      stopTracks(lane.stream)
      lane.stream = stream
      lane.tap.connect(stream)
    } else {
      const tap = this.audio.tap((block) => this.hear(source, block))
      tap.connect(stream)
      this.lanes.set(source, { stream, tap, resampler: new Resampler(this.audio.sampleRate), framer: new Framer() })
    }
    // Stopping a track never ends it in this sense; only a lost device or a withdrawn permission does.
    stream.getAudioTracks()[0]?.addEventListener("ended", () => void this.replace(source))
  }

  /** Lets go of every device and of the audio thread. */
  async stop(): Promise<void> {
    this.stopped = true
    this.cancelSettle?.()
    this.deps.devices.removeEventListener("devicechange", this.onDeviceChange)
    for (const lane of this.lanes.values()) stopTracks(lane.stream)
    await this.audio.close()
  }

  private post(status: CaptureStatus): void {
    this.port.postMessage(status)
  }

  private hear(source: CaptureSource, block: TapBlock): void {
    const lane = this.lanes.get(source)
    if (this.stopped || !lane) return
    const samples = block.subarray(TAP_SAMPLES_FROM)
    const ms = (samples.length / this.audio.sampleRate) * 1000
    if (source === "system") this.systemWatch.feed(samples, ms)
    // While another microphone is being opened, what this one sends says nothing about the one to come.
    else if (!this.gates.microphone.swapping) this.microphoneWatch.feed(samples, ms)
    // Both channels are placed by the one clock of the audio thread, so they stay in step and a break shows.
    const at = (block[0] * OUTPUT_RATE_HZ) / this.audio.sampleRate
    // A frame is copied into its message, not handed over with its buffer: the shell reads a message that comes
    // with a transferred buffer as null, and a frame is 640 bytes.
    for (const frame of lane.framer.push(lane.resampler.push(samples), at)) this.port.postMessage({ channel: CHANNELS[source], ...frame })
  }

  // A microphone that should change (another default, or a Bluetooth default) is swapped once the devices settle.
  private readonly onDeviceChange = (): void => {
    this.cancelSettle?.()
    this.cancelSettle = this.deps.setTimer(() => void this.checkMicrophone(), DEVICE_SETTLE_MS)
  }

  private async checkMicrophone(): Promise<void> {
    const track = this.lanes.get("microphone")?.stream.getAudioTracks()[0]
    if (this.stopped || !track) return
    const wanted = microphoneFor(this.deviceId, await this.deps.devices.enumerateDevices())
    const open = { readyState: track.readyState, groupId: track.getSettings().groupId }
    if (shouldReplaceMicrophone(open, wanted)) await this.replace("microphone")
  }

  private replace(source: CaptureSource): Promise<void> {
    if (this.stopped) return Promise.resolve()
    return this.gates[source].run(
      () => this.swap(source),
      () => this.recheck(source)
    )
  }

  private async recheck(source: CaptureSource): Promise<void> {
    if (source === "microphone") return this.checkMicrophone()
    const track = this.lanes.get("system")?.stream.getAudioTracks()[0]
    if (track && track.readyState !== "live") await this.replace("system")
  }

  /** Opens the source again and puts the new stream in the old one's place, which the source keeps until then. */
  private async swap(source: CaptureSource): Promise<void> {
    let reopened: { stream: Stream; fellBack: boolean }
    try {
      reopened = await reopen(this.deps.devices, source, this.deviceId)
    } catch (err) {
      this.post({ status: "failed", source, code: failureOf(err) })
      return
    }
    if (this.stopped) {
      stopTracks(reopened.stream)
      return
    }
    this.attach(source, reopened.stream)
    this.post({ status: "swapped", source, fellBack: reopened.fellBack })
  }
}

function open<Stream extends CaptureStream>(devices: CaptureDevices<Stream>, source: CaptureSource, deviceId: string): Promise<Stream> {
  return source === "system" ? openSystem(devices) : openMicrophone(devices, deviceId)
}

/** Opens a source that was open before. A microphone that was picked and is gone gives way to the default one. */
async function reopen<Stream extends CaptureStream>(
  devices: CaptureDevices<Stream>,
  source: CaptureSource,
  deviceId: string
): Promise<{ stream: Stream; fellBack: boolean }> {
  if (source === "system" || !deviceId) return { stream: await open(devices, source, deviceId), fellBack: false }
  try {
    return { stream: await openMicrophone(devices, deviceId), fellBack: false }
  } catch {
    // Why the picked one did not open matters no more once the default one does; if that fails too, its error is the answer.
    return { stream: await openMicrophone(devices, ""), fellBack: true }
  }
}

/** The microphone `microphoneFor` chooses: the one picked, else the default, never a Bluetooth headset's by default. */
async function openMicrophone<Stream extends CaptureStream>(devices: CaptureDevices<Stream>, chosen: string): Promise<Stream> {
  const before = await devices.enumerateDevices()
  const stream = await rawMicrophone(devices, microphoneFor(chosen, before).deviceId)
  const track = stream.getAudioTracks()[0]
  if (!track || !labelsHidden(before)) return stream
  // Labels show only once a microphone is open, and a Bluetooth default is known by its label.
  const after = await devices.enumerateDevices()
  const better = recheckAfterPermission(chosen, before, after, { readyState: track.readyState, groupId: track.getSettings().groupId })
  if (!better) return stream
  stopTracks(stream)
  return rawMicrophone(devices, better.deviceId)
}

function rawMicrophone<Stream extends CaptureStream>(devices: CaptureDevices<Stream>, deviceId: string): Promise<Stream> {
  return devices.getUserMedia({ audio: { ...(deviceId ? { deviceId: { exact: deviceId } } : {}), ...RAW } })
}

/** What the Mac plays, which the shell answers a display-media request with. */
async function openSystem<Stream extends CaptureStream>(devices: CaptureDevices<Stream>): Promise<Stream> {
  const stream = await devices.getDisplayMedia({ audio: true, video: true })
  // The request brings a video track along, which nothing here uses.
  for (const track of stream.getVideoTracks()) track.stop()
  if (stream.getAudioTracks().length > 0) return stream
  stopTracks(stream)
  throw new NoAudioError("the display-media request was answered without an audio track")
}

function stopTracks(stream: CaptureStream): void {
  for (const track of stream.getTracks()) track.stop()
}

/** Why a source did not open, as a code. Chromium says why in the name of what it throws, which is not always an Error. */
function failureOf(err: unknown): CaptureFailure {
  const name = typeof err === "object" && err !== null && "name" in err ? err.name : ""
  if (name === "NotAllowedError") return "denied"
  // The id asked for names no device: a microphone picked earlier is unplugged.
  if (name === "NotFoundError" || name === "OverconstrainedError") return "not_found"
  if (name === "NotReadableError") return "unreadable"
  return name === "NoAudioError" ? "no_audio" : "failed"
}
