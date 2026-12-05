import type { CaptureFailure, CaptureSource } from "@shared/capture"
import { t } from "@shared/i18n"
import type { CoreFailure } from "@shared/ipc"
import type { MeetingEnd, MeetingNotice } from "@shared/meeting"

/** What the shell says of one source of the capture. */
export type SourceNotice = Extract<MeetingNotice, { source: CaptureSource }>
/** What the shell says of a meeting as a whole and a window puts into words: that a capture starts or runs has none. */
export type MeetingWideNotice = Exclude<MeetingNotice, SourceNotice | { code: "capture_starting" | "capture_running" }>

/** Why a control of the meeting was refused, in words for the user. */
export function meetingError(error: CoreFailure): string {
  if (error.code === "not_configured") return t("Listening needs a speech-to-text key, and none is set up yet.")
  if (error.code === "unavailable") return t("Kuroko's core is not running right now. Try again in a moment.")
  return t("Kuroko couldn't do that ({code}). Try again in a moment.", { code: error.code })
}

function failureText(source: CaptureSource, failure: CaptureFailure, reopening: boolean): string {
  if (source === "system") {
    // A source that ran had its permission. Paused and resumed, it is opened as at first, which says so if that is gone.
    return reopening
      ? t("System audio was lost, so nothing the others say is heard. Pause and resume to open it again.")
      : t(
          "System audio needs macOS 13 or newer and Screen & System Audio Recording permission for Kuroko (System Settings → Privacy & Security)."
        )
  }
  if (failure === "denied") return t("Microphone access was denied. Allow Kuroko in System Settings → Privacy & Security → Microphone.")
  // The id asked for names no device: a microphone picked earlier is unplugged, and the source menu goes back to the
  // default one. One that ran in this capture was there a moment ago, so it is the connection that is to be checked.
  if (failure === "not_found" && !reopening)
    return t("The microphone picked earlier was not found. Choose the default one in the source menu.")
  // A capture that is started again opens its sources again, which pausing and resuming does.
  return t("The microphone could not be opened. Check that it is connected, then pause and resume to try again.")
}

/** What to show of a source of the capture, or null for what clears it: a source that opened or is heard again. */
export function sourceNoticeText(said: SourceNotice): string | null {
  switch (said.code) {
    case "source_failed":
      return failureText(said.source, said.failure, said.reopening)
    case "source_swapped":
      return said.fellBack ? t("The microphone you picked is gone, so Kuroko is using the default one.") : null
    case "source_silent":
      return said.source === "microphone"
        ? t("The microphone isn't sending any sound. Check that it isn't muted.")
        : t("No sound is coming from this Mac's audio. If the call is playing, check where its sound goes.")
    case "source_waiting":
      // A capture that is started again asks for its sources again, which pausing and resuming does.
      return said.source === "microphone"
        ? t(
            "The microphone has not started yet, so nothing you say is heard. If macOS is asking for access, allow it. Otherwise pause and resume to try again."
          )
        : t(
            "System audio has not started yet, so nothing the others say is heard. If macOS is asking for access, allow it. Otherwise pause and resume to try again."
          )
    case "source_opened":
    case "source_heard":
      return null
  }
}

/** What to show of a notice of the core's about a channel's speech-to-text stream; all but the first say why it paused the meeting. */
export function sessionNoticeText(code: "stt_reconnecting" | "stt_failed" | "stt_auth" | "stt_key_changed"): string {
  if (code === "stt_reconnecting") return t("The connection to speech-to-text was lost. Kuroko is connecting again.")
  if (code === "stt_auth") return t("The speech-to-text provider refused the key, so the meeting is paused. Check the key, then resume.")
  if (code === "stt_key_changed") {
    return t("The speech-to-text key was removed or replaced, so the meeting is paused. Resume to go on with the key that is saved now.")
  }
  return t("Speech-to-text kept failing, so the meeting is paused. Resume to try again.")
}

/** How a meeting that was to be kept ended in the shell: every line the core had stored of it is still there. */
function keptEndText(reason: MeetingEnd): string {
  switch (reason) {
    case "core_away":
      return t("The meeting ended while Kuroko's core was not running. Its lines so far are saved.")
    case "core_stopped":
      return t("The meeting ended because Kuroko's core is not running. Its lines so far are saved.")
    case "core_silent":
      return t("The meeting ended because Kuroko's core did not answer. Its lines so far are saved.")
    case "not_carried_on":
      return t("The meeting ended because Kuroko's core could not carry it on. Its lines so far are saved.")
  }
}

/**
 * How a meeting that was not to be kept ended in the shell. Only a core erases what it stored of one, as it ends the
 * meeting or stops, or when it next starts: nothing is left for sure only where a core has started since.
 */
function unkeptEndText(reason: MeetingEnd): string {
  switch (reason) {
    case "core_away":
      return t(
        "The meeting ended while Kuroko's core was not running. It was not kept: what was stored of it is erased when the core starts again."
      )
    case "core_stopped":
      return t(
        "The meeting ended because Kuroko's core is not running. It was not kept, but what was stored of it is erased only when the core next starts: quit Kuroko and start it again."
      )
    case "core_silent":
      return t(
        "The meeting ended because Kuroko's core did not answer. It was not kept: what was stored of it is erased once the core answers, or when it next starts."
      )
    case "not_carried_on":
      return t("The meeting ended because Kuroko's core could not carry it on. It was not kept, so nothing of it is saved.")
  }
}

/** What to show of a meeting's capture as a whole, or of a meeting whose core went away. */
export function meetingNoticeText(said: MeetingWideNotice): string {
  switch (said.code) {
    case "capture_restarting":
      return t("The audio capture stopped by itself. Kuroko is starting it again.")
    case "capture_ended":
      return said.reason === "no_source"
        ? t("No audio source could be opened, so the meeting is paused. Resume to try again.")
        : t("The audio capture kept stopping, so the meeting is paused. Resume to try again.")
    case "pause_refused":
      return t("Nothing is being heard, but the meeting could not be paused. Kuroko keeps trying. Stop the meeting if this goes on.")
    case "core_lost":
      return t("Kuroko's core stopped. The meeting carries on once it is running again.")
    case "meeting_ended":
      return said.kept ? keptEndText(said.reason) : unkeptEndText(said.reason)
  }
}
