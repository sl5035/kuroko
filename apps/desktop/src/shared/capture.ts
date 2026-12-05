import type { AudioFrame } from "@kuroko/protocol"
import type { AudioSource } from "./types"

/** What the capture page's window is sent, with the port as its one transfer, to hand the page its port. */
export const CAPTURE_PORT_MESSAGE = "kuroko:capture-port"

/** One of the two things capture listens to: the microphone is the user, system audio is everyone else. */
export type CaptureSource = "microphone" | "system"

/** What the capture page is asked over its port. `deviceId` is the microphone that was picked, or "" for the default. */
export type CaptureCommand = { type: "start"; source: AudioSource; deviceId: string } | { type: "stop" }

/**
 * Why a source could not be opened: access was refused, the device is not there, the device gave nothing,
 * system audio came without sound, or anything else.
 */
export type CaptureFailure = "denied" | "not_found" | "unreadable" | "no_audio" | "failed"

/**
 * What the capture page says about itself. A start is answered with `started` once a source runs, or with `stopped`
 * when none could be opened; `failed` and `swapped` after `started` are about a source that had to be opened again.
 */
export type CaptureStatus =
  | { status: "opened"; source: CaptureSource }
  | { status: "failed"; source: CaptureSource; code: CaptureFailure }
  | { status: "started" }
  /** `fellBack`: the microphone that was picked is gone, and the default one is open in its place. */
  | { status: "swapped"; source: CaptureSource; fellBack: boolean }
  /** The source sends nothing but digital silence, and has for a while. */
  | { status: "silent"; source: CaptureSource }
  | { status: "heard"; source: CaptureSource }
  | { status: "stopped" }

/** Everything the capture page posts on its port: frames of audio, as the protocol shapes them, and its statuses. */
export type CaptureMessage = AudioFrame | CaptureStatus
