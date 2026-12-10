import { AUDIO_CHANNEL_SYSTEM, type AudioFrame } from "@kuroko/protocol"
import { SILENCE_RMS, type CaptureFailure } from "../../shared/capture"
import type { CaptureManager } from "./manager"

/**
 * What the last capture that took in system audio since the shell started observed of it: sound, only silence, a refusal,
 * another failure, or none.
 */
export type SystemAudioHeard = "heard" | "silent" | "refused" | "failed" | "never"

/** Follows each capture: its statuses, and its frames of system audio until one has sound. */
export interface SystemAudioTracker {
  /** Takes a frame the capture passed on, after the meeting has: only system audio's are looked at, and only until one had sound. */
  frame(frame: AudioFrame): void
  heard(): SystemAudioHeard
}

/** What one capture has observed of system audio so far. */
interface Observed {
  sound: boolean
  /** Why system audio could not be opened, the last time it could not. */
  failure: CaptureFailure | null
}

/** A 16-bit sample's magnitude at full scale, of which SILENCE_RMS is a share. */
const FULL_SCALE = 32_768

/** What each failure to open system audio says of it: macOS refused it, it came without sound, or it did not open. */
const FAILURE_HEARD: Readonly<Record<CaptureFailure, SystemAudioHeard>> = {
  denied: "refused",
  no_audio: "silent",
  not_found: "failed",
  unreadable: "failed",
  failed: "failed"
}

/**
 * Tells from a capture's frames whether system audio had sound: the page says silent only after ten seconds of it, and heard only
 * after silent, so a call heard from its start draws neither. macOS lets no app read whether it may record system audio.
 */
export function systemAudioTracker(capture: Pick<CaptureManager<unknown>, "onStatus">): SystemAudioTracker {
  let current: Observed = { sound: false, failure: null }
  // The newest capture that passed on a frame of system audio or failed to open it: one of the microphone alone changes nothing.
  let answering: Observed | null = null
  capture.onStatus((said) => {
    if (said.status === "starting") {
      current = { sound: false, failure: null }
    } else if (said.status === "failed" && said.source === "system") {
      current.failure = said.code
      answering = current
    }
  })
  return {
    frame({ channel, samples }) {
      if (channel !== AUDIO_CHANNEL_SYSTEM || current.sound) return
      answering = current
      current.sound = hasSound(samples)
    },
    heard() {
      if (answering === null) return "never"
      if (answering.sound) return "heard"
      return answering.failure === null ? "silent" : FAILURE_HEARD[answering.failure]
    }
  }
}

/** The capture's sink: a frame goes to the meeting first, so that the tracker's look at it never holds back the core's audio. */
export function passFrameOn(
  frame: AudioFrame,
  meeting: { hear(frame: AudioFrame): void },
  tracker: Pick<SystemAudioTracker, "frame">
): void {
  meeting.hear(frame)
  tracker.frame(frame)
}

/** Whether a frame's samples pass the page's own test of digital silence: a root mean square of at least SILENCE_RMS of full scale. */
function hasSound(samples: Int16Array): boolean {
  let sum = 0
  for (const sample of samples) sum += sample * sample
  return Math.sqrt(sum / samples.length) >= SILENCE_RMS * FULL_SCALE
}
