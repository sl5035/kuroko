import type { AudioFrame } from "@kuroko/protocol"
import type { AudioSource, Microphone } from "./types"

/** What the capture page's window is sent, with the port as its one transfer, to hand the page its port. */
export const CAPTURE_PORT_MESSAGE = "kuroko:capture-port"

/** One of the two things capture listens to: the microphone is the user, system audio is everyone else. */
export type CaptureSource = "microphone" | "system"

/** The sources each setting of what to listen to stands for. */
export const CAPTURE_SOURCES: Readonly<Record<AudioSource, readonly CaptureSource[]>> = {
  microphone: ["microphone"],
  system: ["system"],
  both: ["microphone", "system"]
}

/** Below this root mean square, a share of full scale, a source sends digital silence. A live mic stays above it. */
export const SILENCE_RMS = 1e-4

/** What the capture page is asked over its port. `deviceId` is the microphone that was picked, or "" for the default. */
export type CaptureCommand =
  | { type: "start"; source: AudioSource; deviceId: string }
  | { type: "stop" }
  /** Lists the microphones from what the page can read, opening none. */
  | { type: "list" }

/** What the capture page answers a list with: the microphones it could name, and whether names were hidden from it. */
export interface MicrophonesMessage {
  microphones: Microphone[]
  namesHidden: boolean
}

/**
 * Why a source could not be opened: access was refused, the device is not there, the device gave nothing,
 * system audio came without sound, or anything else.
 */
export type CaptureFailure = "denied" | "not_found" | "unreadable" | "no_audio" | "failed"

/**
 * What the capture page says about itself. A start is answered with `started` once a source runs, or with `stopped`
 * when none could be opened. A source that opens only after that says `opened` then, or `failed`; `swapped` is about a
 * source that had to be opened again.
 */
export type CaptureStatus =
  | { status: "opened"; source: CaptureSource }
  /** `reopening`: the source ran, and it is opening it again that failed. Otherwise it never came to run. */
  | { status: "failed"; source: CaptureSource; code: CaptureFailure; reopening: boolean }
  | { status: "started" }
  /** `fellBack`: the microphone that was picked is gone, and the default one is open in its place. */
  | { status: "swapped"; source: CaptureSource; fellBack: boolean }
  /** The source is still being opened, and has been for a while: macOS may be asking the user, or have no input to give. */
  | { status: "waiting"; source: CaptureSource }
  /** The source sends nothing but digital silence, and has for a while. */
  | { status: "silent"; source: CaptureSource }
  | { status: "heard"; source: CaptureSource }
  | { status: "stopped" }

/** Everything the capture page posts on its port: frames of audio, as the protocol shapes them, and its statuses. */
export type CaptureMessage = AudioFrame | CaptureStatus

/** Where the shell's capture stands: `starting` until its page says a source runs, `restarting` while its window is made again. */
export type CaptureStage = "idle" | "starting" | "running" | "restarting"

/** What one channel has passed on since its capture started. */
export interface CaptureChannelCounts {
  frames: number
  /** The index of the channel's last sample on the capture clock, or null before its first frame. */
  lastSample: number | null
  /** How often a frame did not begin where the one before it ended. */
  gaps: number
}

/** How the capture is doing, as a window is told it. The counts of a capture that ended stay until the next one starts. */
export interface CaptureState {
  stage: CaptureStage
  microphone: CaptureChannelCounts
  system: CaptureChannelCounts
  /** How often the capture window was made again since the capture started. */
  restarts: number
}
