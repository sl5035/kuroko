import type { AudioSource } from "@shared/types"
import { t } from "@shared/i18n"
import { api, log } from "./api"
import { labelsHidden, microphoneFor, recheckAfterPermission, shouldReplaceMicrophone } from "./devices"
import { SourceNotices } from "./notices"
import { MicWatchdog } from "./silence"
import { SwapGate } from "./swap-gate"

export interface AudioLevels {
  /** 0..1 RMS of the microphone input, null when not captured. */
  microphone: number | null
  /** 0..1 RMS of the system-audio input, null when not captured. */
  system: number | null
}

export interface AudioCapture {
  stop(): void
  /** Non-fatal problems, e.g. system audio unavailable while the mic still works. */
  warnings: string[]
}

export interface AudioInputDevice {
  id: string
  label: string
  /** PulseAudio / PipeWire "Monitor of …" sources carry system audio on Linux. */
  isMonitor: boolean
}

const SAMPLE_RATE = 16000
const BUFFER_SIZE = 4096
const BUFFER_MS = (BUFFER_SIZE / SAMPLE_RATE) * 1000
const LEVEL_INTERVAL_MS = 120
/** Bluetooth arrives in steps: how long to wait after the last device change before checking the mic. */
const DEVICE_SETTLE_MS = 1000

type SourceKind = "microphone" | "system"

/**
 * Capture audio and deliver 16 kHz stereo PCM16 chunks, interleaved: left = microphone
 * (you), right = system audio (them). Keeping the two apart lets on-device transcription
 * label who said what; cloud transcription mixes them back down in the main process.
 *
 * "microphone": the default or chosen input device (also how BlackHole on macOS
 *               and "Monitor of …" devices on Linux are used).
 * "system":     what the user hears. Windows: Chromium loopback. macOS 13+: CoreAudio
 *               tap through the same API. Falls back to the legacy desktop constraint.
 * "both":       the two, one per channel. A source that is not captured stays silent.
 */
export async function startAudioCapture(
  source: AudioSource,
  deviceId: string,
  onChunk: (pcm16: ArrayBuffer) => void,
  onLevels?: (levels: AudioLevels) => void,
  onNotice?: (message: string | null) => void
): Promise<AudioCapture> {
  const warnings: string[] = []
  const opened: Partial<Record<SourceKind, MediaStream>> = {}

  if (source === "microphone" || source === "both") {
    try {
      opened.microphone = await openMicrophone(deviceId)
    } catch (err) {
      if (source === "microphone") throw err
      warnings.push((err as Error).message)
    }
  }
  if (source === "system" || source === "both") {
    try {
      opened.system = await openSystem()
    } catch (err) {
      if (source === "system" || !opened.microphone) throw err
      warnings.push((err as Error).message)
    }
  }
  const kinds = (["microphone", "system"] as const).filter((kind) => opened[kind])
  if (kinds.length === 0) throw new Error("No audio source could be opened")
  log("info", "audio", "capture started", {
    requested: source,
    opened: kinds,
    tracks: kinds.map((kind) => ({ kind, label: opened[kind]?.getAudioTracks()[0]?.label ?? "?" })),
    warnings
  })

  const context = new AudioContext({ sampleRate: SAMPLE_RATE })
  // Two inputs, one per speaker side, sample-aligned by the merger.
  const merger = context.createChannelMerger(2)
  const processor = context.createScriptProcessor(BUFFER_SIZE, 2, 1)
  merger.connect(processor)
  // Keeps the processor alive without producing audible output.
  const sink = context.createGain()
  sink.gain.value = 0

  // Either source can be swapped while the other keeps recording; its analyser stays, so the meter does too.
  const inputs: Partial<Record<SourceKind, { stream: MediaStream; node: MediaStreamAudioSourceNode }>> = {}
  const analysers: Partial<Record<SourceKind, AnalyserNode>> = {}
  const gates: Record<SourceKind, SwapGate> = { microphone: new SwapGate(), system: new SwapGate() }
  const notices = new SourceNotices((message) => onNotice?.(message))
  let stopped = false

  const attach = (kind: SourceKind, stream: MediaStream) => {
    const node = context.createMediaStreamSource(stream)
    const analyser = analysers[kind] ?? context.createAnalyser()
    analyser.fftSize = 512
    analysers[kind] = analyser
    // Merger inputs are mono: a stereo loopback stream is downmixed into its channel.
    node.connect(merger, 0, kind === "microphone" ? 0 : 1)
    node.connect(analyser)
    inputs[kind] = { stream, node }
    // stop() never fires "ended"; only a lost device or a revoked permission does.
    stream.getAudioTracks()[0]?.addEventListener("ended", () => void replace(kind))
  }
  const detach = (kind: SourceKind) => {
    const input = inputs[kind]
    if (!input) return
    input.node.disconnect()
    input.stream.getTracks().forEach((track) => track.stop())
    delete inputs[kind]
  }
  const replace = (kind: SourceKind) => (stopped ? Promise.resolve() : gates[kind].run(() => swap(kind), () => recheck(kind)))
  const recheck = async (kind: SourceKind) => {
    if (kind === "microphone") return checkMicrophone()
    const track = inputs.system?.stream.getAudioTracks()[0]
    if (track && track.readyState !== "live") await replace("system")
  }
  const swap = async (kind: SourceKind) => {
    try {
      let notice: string | null = null
      const stream =
        kind === "system"
          ? await openSystem()
          : await openMicrophone(deviceId).catch((err: Error) => {
              if (!deviceId) throw err
              notice = t("The microphone you picked is gone, so Kuroko is using the default one.")
              return openMicrophone("")
            })
      if (stopped) {
        stream.getTracks().forEach((track) => track.stop())
        return
      }
      detach(kind)
      attach(kind, stream)
      log("info", "audio", "source reopened", { kind, label: stream.getAudioTracks()[0]?.label ?? "?" })
      notices.set(kind, notice)
    } catch (err) {
      log("warn", "audio", "could not reopen a source", { kind, message: (err as Error).message })
      notices.set(kind, kind === "microphone" ? t("Lost the microphone. Pick another one in the source menu.") : t("Lost system audio. Stop and start listening again."))
    }
  }
  for (const kind of kinds) {
    const stream = opened[kind]
    if (stream) attach(kind, stream)
  }

  // A mic that should change (another default, or a Bluetooth default) is swapped once devices settle.
  let settleTimer: ReturnType<typeof setTimeout> | null = null
  const checkMicrophone = async () => {
    const track = inputs.microphone?.stream.getAudioTracks()[0]
    if (stopped || !track) return
    const wanted = microphoneFor(deviceId, await navigator.mediaDevices.enumerateDevices())
    if (shouldReplaceMicrophone({ readyState: track.readyState, groupId: track.getSettings().groupId }, wanted)) await replace("microphone")
  }
  const onDeviceChange = () => {
    if (settleTimer) clearTimeout(settleTimer)
    settleTimer = setTimeout(() => void checkMicrophone(), DEVICE_SETTLE_MS)
  }
  navigator.mediaDevices.addEventListener("devicechange", onDeviceChange)

  const watchdog = new MicWatchdog({
    reopen: () => {
      log("warn", "audio", "mic sent only digital silence, reopening it")
      void replace("microphone")
    },
    dead: () => notices.set("microphone", t("The microphone isn't sending any sound. Check that it isn't muted, or pick another one in the source menu.")),
    recovered: () => notices.set("microphone", null)
  })

  const toInt16 = (v: number) => {
    const s = Math.max(-1, Math.min(1, v))
    return s < 0 ? s * 0x8000 : s * 0x7fff
  }
  processor.onaudioprocess = (event) => {
    const mic = event.inputBuffer.getChannelData(0)
    const sys = event.inputBuffer.numberOfChannels > 1 ? event.inputBuffer.getChannelData(1) : null
    if (inputs.microphone && !gates.microphone.swapping) watchdog.feed(mic, BUFFER_MS)
    const pcm = new Int16Array(mic.length * 2)
    for (let i = 0; i < mic.length; i++) {
      pcm[2 * i] = toInt16(mic[i])
      pcm[2 * i + 1] = sys ? toInt16(sys[i]) : 0
    }
    onChunk(pcm.buffer)
  }
  processor.connect(sink)
  sink.connect(context.destination)

  let levelTimer: ReturnType<typeof setInterval> | null = null
  if (onLevels) {
    const buffer = new Float32Array(512)
    const rms = (analyser?: AnalyserNode): number | null => {
      if (!analyser) return null
      analyser.getFloatTimeDomainData(buffer)
      let sum = 0
      for (let i = 0; i < buffer.length; i++) sum += buffer[i] * buffer[i]
      return Math.min(1, Math.sqrt(sum / buffer.length) * 4)
    }
    levelTimer = setInterval(() => onLevels({ microphone: rms(analysers.microphone), system: rms(analysers.system) }), LEVEL_INTERVAL_MS)
  }

  return {
    warnings,
    stop() {
      stopped = true
      log("info", "audio", "capture stopped", { requested: source })
      if (settleTimer) clearTimeout(settleTimer)
      navigator.mediaDevices.removeEventListener("devicechange", onDeviceChange)
      if (levelTimer) clearInterval(levelTimer)
      processor.onaudioprocess = null
      processor.disconnect()
      merger.disconnect()
      sink.disconnect()
      detach("microphone")
      detach("system")
      Object.values(analysers).forEach((analyser) => analyser.disconnect())
      void context.close()
    }
  }
}

/** The mic as chosen by microphoneFor: the one picked, else the default, never a Bluetooth headset's by default. */
async function openMicrophone(chosen: string): Promise<MediaStream> {
  const before = await navigator.mediaDevices.enumerateDevices()
  const mic = microphoneFor(chosen, before)
  if (mic.deviceId !== chosen) log("info", "audio", "default mic is Bluetooth, using the built-in mic instead")
  const stream = await getMicrophoneStream(mic.deviceId)
  const track = stream.getAudioTracks()[0]
  if (!track || !labelsHidden(before)) return stream
  const after = await navigator.mediaDevices.enumerateDevices()
  const better = recheckAfterPermission(chosen, before, after, { readyState: track.readyState, groupId: track.getSettings().groupId })
  if (!better) return stream
  log("info", "audio", "default mic is Bluetooth, using the built-in mic instead")
  stream.getTracks().forEach((t) => t.stop())
  return getMicrophoneStream(better.deviceId)
}

async function openSystem(): Promise<MediaStream> {
  const stream = await getSystemStream()
  // Display-media requests carry a video track we never use.
  stream.getVideoTracks().forEach((track) => track.stop())
  return stream
}

/** Input devices with readable labels. Asks for mic permission once so labels are populated. */
export async function listAudioInputs(): Promise<AudioInputDevice[]> {
  let devices = await navigator.mediaDevices.enumerateDevices()
  if (devices.some((d) => d.kind === "audioinput" && !d.label)) {
    try {
      const probe = await navigator.mediaDevices.getUserMedia({ audio: true })
      probe.getTracks().forEach((t) => t.stop())
      devices = await navigator.mediaDevices.enumerateDevices()
    } catch {
      /* permission denied: labels stay empty, ids still work */
    }
  }
  return devices
    .filter((d) => d.kind === "audioinput" && d.deviceId !== "default" && d.deviceId !== "communications")
    .map((d, i) => ({
      id: d.deviceId,
      label: d.label || `Microphone ${i + 1}`,
      isMonitor: /monitor of|blackhole|loopback|stereo mix|what u hear/i.test(d.label)
    }))
}

async function getMicrophoneStream(deviceId: string): Promise<MediaStream> {
  try {
    return await navigator.mediaDevices.getUserMedia({
      audio: {
        ...(deviceId ? { deviceId: { exact: deviceId } } : {}),
        channelCount: 1,
        echoCancellation: true,
        noiseSuppression: true,
        autoGainControl: true
      }
    })
  } catch (err) {
    const name = (err as Error).name
    if (name === "NotAllowedError") throw new Error(permissionHint())
    if (name === "NotFoundError" || name === "OverconstrainedError") throw new Error("The selected microphone was not found. Pick another one in Settings.")
    throw new Error(`Microphone error: ${(err as Error).message}`)
  }
}

async function getSystemStream(): Promise<MediaStream> {
  // Modern path: the main process answers this request with loopback audio (video is our own frame).
  try {
    const stream = await navigator.mediaDevices.getDisplayMedia({ audio: true, video: true })
    if (stream.getAudioTracks().length > 0) return stream
    stream.getTracks().forEach((t) => t.stop())
  } catch (err) {
    log("warn", "audio", "getDisplayMedia system audio failed, trying legacy path", (err as Error).message)
  }
  // Legacy Chromium constraint (Windows, and macOS with the older permission model).
  try {
    const constraints = {
      audio: { mandatory: { chromeMediaSource: "desktop" } },
      video: { mandatory: { chromeMediaSource: "desktop", maxWidth: 1, maxHeight: 1, maxFrameRate: 1 } }
    } as unknown as MediaStreamConstraints
    const stream = await navigator.mediaDevices.getUserMedia(constraints)
    if (stream.getAudioTracks().length > 0) return stream
    stream.getTracks().forEach((t) => t.stop())
  } catch (err) {
    log("warn", "audio", "legacy desktop audio failed", (err as Error).message)
  }
  throw new Error(systemAudioHint())
}

function permissionHint(): string {
  switch (api.platform) {
    case "darwin":
      return "Microphone access was denied. Allow Meetingly in System Settings → Privacy & Security → Microphone."
    case "win32":
      return "Microphone access was denied. Allow it in Windows Settings → Privacy → Microphone."
    default:
      return "Microphone access was denied by the system."
  }
}

function systemAudioHint(): string {
  switch (api.platform) {
    case "darwin":
      return "System audio needs macOS 13 or newer and Screen & System Audio Recording permission for Meetingly (System Settings → Privacy & Security). On older macOS, install BlackHole and pick it as the microphone."
    case "linux":
      return "On Linux, pick the \"Monitor of …\" input device in Settings to capture system audio."
    default:
      return "System audio capture is not available on this machine. It records the Windows default output device."
  }
}
