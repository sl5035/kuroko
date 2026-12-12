import { AUDIO_CHANNEL_MICROPHONE, type AudioFrame } from "@kuroko/protocol"
import { SILENCE_RMS, type CaptureSource, type CaptureState } from "../../shared/capture"
import type { SoundCheckReply, SoundCheckSource, SoundCheckState } from "../../shared/setup"
import type { CaptureManager } from "../capture/manager"
import type { Logger } from "../services/logger"

export interface SoundCheckDeps {
  /** A capture of the check's own, whose sink is `hear`: what it hears goes to no meeting and no provider. */
  capture: Pick<CaptureManager<unknown>, "start" | "stop" | "onStatus">
  /** The meeting's capture. While it is under way the audio is the meeting's: no check starts, and one that runs ends as it begins. */
  meeting: { state(): Pick<CaptureState, "stage">; onStatus: CaptureManager<unknown>["onStatus"] }
  /** The microphone that was picked, or "" for the default one, read as each check starts. */
  deviceId(): string
  /** Runs `fn` once after `ms` milliseconds, and returns what cancels it. */
  setTimer(fn: () => void, ms: number): () => void
  /** Told where the check stands, at each change of it and at every tenth frame it hears. */
  tell(state: SoundCheckState): void
  logger: Pick<Logger, "info">
}

/** The setup guide's sound check: whether the microphone and system audio open, and whether each has any sound. */
export interface SoundCheck {
  /** Starts a check, which a check that runs already answers as well. */
  start(): SoundCheckReply
  /** Ends the check and lets go of both sources. What it heard stays to be read. */
  stop(): void
  /** Takes each frame the check's capture passes on, and keeps none. */
  hear(frame: AudioFrame): void
  state(): SoundCheckState
}

const SCOPE = "setup"
/** A check keeps the microphone open, which macOS shows in the menu bar: it ends by itself after this long. */
export const SOUND_CHECK_MS = 60_000
/** How long a check goes on once nothing is left for it to find, so that its last levels are seen. */
export const SOUND_CHECK_DONE_MS = 1_500
/** The capture passes on a hundred frames a second, fifty of each source: the check is told of at every tenth. */
const FRAMES_A_TELL = 10
/** A 16-bit sample's magnitude at full scale. */
const FULL_SCALE = 32_768
/** The quietest sound the level shows, in decibels under full scale: anything quieter reads as none. */
const QUIETEST_DB = -60

const nothing = (): void => {}
const DONE: SoundCheckReply = { ok: true }
const SOURCES: readonly CaptureSource[] = ["microphone", "system"]

/** How loud a root mean square is, from 0 for QUIETEST_DB and under to 1 for full scale. */
function levelOf(rms: number): number {
  if (rms <= 0) return 0
  const decibels = 20 * Math.log10(rms / FULL_SCALE)
  return Math.min(1, Math.max(0, 1 - decibels / QUIETEST_DB))
}

function rmsOf(samples: Int16Array): number {
  let sum = 0
  for (const sample of samples) sum += sample * sample
  return samples.length > 0 ? Math.sqrt(sum / samples.length) : 0
}

/**
 * Makes the sound check: a capture of the microphone and of system audio that lasts a minute at most and whose frames are
 * measured and dropped. It ends early once each source was heard or could not be opened.
 */
export function soundChecker(deps: SoundCheckDeps): SoundCheck {
  const source = (stage: SoundCheckSource["stage"]): SoundCheckSource => ({ stage, failure: null, level: 0, heard: false, silent: false })
  let running = false
  let sources: Record<CaptureSource, SoundCheckSource> = { microphone: source("idle"), system: source("idle") }
  /** The loudest frame of each source since the check was last told of. */
  let loudest: Record<CaptureSource, number> = { microphone: 0, system: 0 }
  let frames = 0
  let cancelLimit = nothing
  let cancelDone = nothing

  const state = (): SoundCheckState => ({ running, microphone: { ...sources.microphone }, system: { ...sources.system } })
  const tell = (): void => deps.tell(state())
  const stop = (): void => {
    // The capture says that it stopped before this returns, which is where the check ends.
    if (running) deps.capture.stop()
  }
  /** Ends the check a moment later once no source is left that could still be heard for the first time. */
  const endWhenFound = (): void => {
    if (!SOURCES.every((name) => sources[name].heard || sources[name].stage === "failed")) return
    cancelDone()
    cancelDone = deps.setTimer(stop, SOUND_CHECK_DONE_MS)
  }
  const ended = (): void => {
    running = false
    cancelLimit()
    cancelDone()
    // Nothing is open any more. Whether a source was heard, and why one could not be opened, stays to be read.
    for (const name of SOURCES) {
      const { stage } = sources[name]
      sources[name] = { ...sources[name], level: 0, stage: stage === "failed" ? stage : "idle" }
    }
    deps.logger.info(SCOPE, "sound_check", {
      microphoneHeard: sources.microphone.heard,
      systemHeard: sources.system.heard,
      microphoneFailure: sources.microphone.failure,
      systemFailure: sources.system.failure
    })
    tell()
  }

  deps.capture.onStatus((said) => {
    if (!running) return
    if (said.status === "opened") {
      sources[said.source] = { ...sources[said.source], stage: "open", failure: null }
      tell()
    } else if (said.status === "failed") {
      sources[said.source] = { ...sources[said.source], stage: "failed", failure: said.code, level: 0 }
      endWhenFound()
      tell()
    } else if (said.status === "silent") {
      // The page says so after ten seconds of nothing but digital silence: a source macOS has not allowed sends just that.
      sources[said.source] = { ...sources[said.source], silent: !sources[said.source].heard }
      tell()
    } else if (said.status === "stopped") {
      ended()
    }
  })

  // A meeting takes the audio from a check that runs.
  deps.meeting.onStatus((said) => {
    if (said.status === "starting") stop()
  })

  return {
    start() {
      if (running) return DONE
      if (deps.meeting.state().stage !== "idle") return { ok: false, reason: "meeting" }
      running = true
      sources = { microphone: source("opening"), system: source("opening") }
      loudest = { microphone: 0, system: 0 }
      frames = 0
      cancelLimit = deps.setTimer(stop, SOUND_CHECK_MS)
      deps.capture.start({ source: "both", deviceId: deps.deviceId() })
      tell()
      return DONE
    },
    stop,
    hear(frame) {
      if (!running) return
      const name: CaptureSource = frame.channel === AUDIO_CHANNEL_MICROPHONE ? "microphone" : "system"
      const rms = rmsOf(frame.samples)
      loudest[name] = Math.max(loudest[name], rms)
      const first = !sources[name].heard && rms >= SILENCE_RMS * FULL_SCALE
      if (first) {
        sources[name] = { ...sources[name], heard: true, silent: false }
        endWhenFound()
      }
      frames += 1
      if (!first && frames % FRAMES_A_TELL !== 0) return
      for (const told of SOURCES) sources[told] = { ...sources[told], level: levelOf(loudest[told]) }
      loudest = { microphone: 0, system: 0 }
      tell()
    },
    state
  }
}
