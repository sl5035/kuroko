import { AUDIO_CHANNEL_MICROPHONE, AUDIO_CHANNEL_SYSTEM, type AudioFrame } from "@kuroko/protocol"
import type { CaptureFailure, CaptureMessage, CaptureSource, CaptureStatus } from "../../shared/capture"

// Records, so that the compiler asks for a name that is added to either type.
const SOURCES: Record<CaptureSource, true> = { microphone: true, system: true }
const FAILURES: Record<CaptureFailure, true> = { denied: true, not_found: true, unreadable: true, no_audio: true, failed: true }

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

function isSource(value: unknown): value is CaptureSource {
  return typeof value === "string" && Object.hasOwn(SOURCES, value)
}

function isFailure(value: unknown): value is CaptureFailure {
  return typeof value === "string" && Object.hasOwn(FAILURES, value)
}
