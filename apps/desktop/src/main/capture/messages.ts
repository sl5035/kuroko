import { AUDIO_CHANNEL_MICROPHONE, AUDIO_CHANNEL_SYSTEM, type AudioFrame } from "@kuroko/protocol"
import type { CaptureFailure, CaptureMessage, CaptureSource, CaptureStatus, MicrophonesMessage } from "../../shared/capture"
import type { Microphone, MicrophoneTransport } from "../../shared/types"

// Records, so that the compiler asks for a name that is added to any of these types.
const SOURCES: Record<CaptureSource, true> = { microphone: true, system: true }
const FAILURES: Record<CaptureFailure, true> = { denied: true, not_found: true, unreadable: true, no_audio: true, failed: true }
const TRANSPORTS: Record<MicrophoneTransport, true> = { "built-in": true, bluetooth: true, other: true }

/** The most microphones a page's list may hold: a longer list is not taken. */
export const MOST_MICROPHONES = 64
/** The longest id or name of a microphone in a page's list: a list with a longer one is not taken. */
export const LONGEST_MICROPHONE_TEXT = 256

/**
 * Reads what the capture page posted as a frame or a status, or as null when it is neither. A window is another
 * process: what it sends is checked like any input, and only what is checked reaches the sink, a listener or the log.
 */
export function captureMessage(data: unknown): CaptureMessage | null {
  if (typeof data !== "object" || data === null) return null
  return "status" in data ? statusOf(data) : frameOf(data)
}

function frameOf(data: object): AudioFrame | null {
  if (!("channel" in data && "firstSample" in data && "samples" in data)) return null
  const { channel, firstSample, samples } = data
  if (channel !== AUDIO_CHANNEL_MICROPHONE && channel !== AUDIO_CHANNEL_SYSTEM) return null
  if (typeof firstSample !== "number" || !Number.isSafeInteger(firstSample) || firstSample < 0) return null
  // A frame with nothing in it ends before it begins, which no count of samples can place.
  if (!(samples instanceof Int16Array) || samples.length === 0) return null
  return { channel, firstSample, samples }
}

function statusOf(data: object & { status: unknown }): CaptureStatus | null {
  const { status } = data
  if (status === "started" || status === "stopped") return { status }
  const source = "source" in data ? data.source : undefined
  if (!isSource(source)) return null
  if (status === "opened" || status === "waiting" || status === "silent" || status === "heard") return { status, source }
  if (status === "failed") {
    if (!("code" in data && isFailure(data.code) && "reopening" in data && typeof data.reopening === "boolean")) return null
    return { status, source, code: data.code, reopening: data.reopening }
  }
  if (status === "swapped")
    return "fellBack" in data && typeof data.fellBack === "boolean" ? { status, source, fellBack: data.fellBack } : null
  return null
}

/** Reads what a capture page posted as its list of microphones, or null when it is not one. */
export function microphonesMessage(data: unknown): MicrophonesMessage | null {
  if (typeof data !== "object" || data === null || !("microphones" in data && "namesHidden" in data)) return null
  const { microphones, namesHidden } = data
  if (!Array.isArray(microphones) || microphones.length > MOST_MICROPHONES || typeof namesHidden !== "boolean") return null
  const read = (microphones as unknown[]).map(microphoneOf)
  return read.every((microphone) => microphone !== null) ? { microphones: read, namesHidden } : null
}

// A new object of the fields alone: the names go on to the settings window, and nothing else a page added goes with them.
function microphoneOf(data: unknown): Microphone | null {
  if (typeof data !== "object" || data === null || !("id" in data && "name" in data && "transport" in data && "isDefault" in data)) {
    return null
  }
  const { id, name, transport, isDefault } = data
  if (!isMicrophoneText(id) || !isMicrophoneText(name) || !isTransport(transport) || typeof isDefault !== "boolean") return null
  return { id, name, transport, isDefault }
}

function isMicrophoneText(value: unknown): value is string {
  return typeof value === "string" && value.length > 0 && value.length <= LONGEST_MICROPHONE_TEXT
}

function isTransport(value: unknown): value is MicrophoneTransport {
  return typeof value === "string" && Object.hasOwn(TRANSPORTS, value)
}

function isSource(value: unknown): value is CaptureSource {
  return typeof value === "string" && Object.hasOwn(SOURCES, value)
}

function isFailure(value: unknown): value is CaptureFailure {
  return typeof value === "string" && Object.hasOwn(FAILURES, value)
}
