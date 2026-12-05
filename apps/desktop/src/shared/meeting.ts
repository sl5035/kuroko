import type { CaptureFailure, CaptureSource } from "./capture"

/**
 * Why a meeting ended in the shell: with its core away (`core_away`) or no longer started (`core_stopped`), with one
 * that did not answer (`core_silent`), or with one that was back and would not carry it on (`not_carried_on`).
 */
export type MeetingEnd = "core_away" | "core_stopped" | "core_silent" | "not_carried_on"

/**
 * What the shell itself says of a meeting, beside what the core says of it: how the capture and its sources are
 * doing, and what became of the meeting while the core was away. A notice carries a code and never a device's label.
 */
export type MeetingNotice =
  | { code: "source_opened"; source: CaptureSource }
  /** `reopening`: the source ran, and could not be opened again when it had to be. Otherwise it never came to run. */
  | { code: "source_failed"; source: CaptureSource; failure: CaptureFailure; reopening: boolean }
  /** `fellBack`: the microphone that was picked is gone, and the default one is open in its place. */
  | { code: "source_swapped"; source: CaptureSource; fellBack: boolean }
  | { code: "source_silent"; source: CaptureSource }
  | { code: "source_heard"; source: CaptureSource }
  /** The source is still being opened, and has been for a while: nothing of it is heard until it has opened. */
  | { code: "source_waiting"; source: CaptureSource }
  /** A capture is being started: it says afresh of each source it has, and nothing of one it was started without. */
  | { code: "capture_starting" }
  /** The capture runs, in the window it was started in or in the one made in its place. */
  | { code: "capture_running" }
  /** The capture window had to be made again, and the capture is being started in it. */
  | { code: "capture_restarting" }
  /** The capture ended by itself, so the meeting was paused: no source could be opened, or its window kept failing. */
  | { code: "capture_ended"; reason: "no_source" | "window_failed" }
  /** The core would not pause a meeting that nothing is captured for: it runs on unheard, and the pause is asked for again. */
  | { code: "pause_refused" }
  /** The core went away in the middle of the meeting. The shell goes on capturing, and carries on once the core is back. */
  | { code: "core_lost" }
  /** The meeting ended in the shell, without the core. `kept`: it was to be kept, so its lines so far are stored. */
  | { code: "meeting_ended"; kept: boolean; reason: MeetingEnd }
