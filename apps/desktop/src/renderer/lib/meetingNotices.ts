import type { EventParams } from "@kuroko/protocol"
import type { CaptureSource } from "@shared/capture"
import type { MeetingNotice } from "@shared/meeting"
import { meetingNoticeText, sessionNoticeText, sourceNoticeText, type MeetingWideNotice, type SourceNotice } from "./meetingText"

/** What is said of a meeting as a whole: by the shell, or by the core of why it paused the meeting. */
type WholeNotice = MeetingWideNotice | { code: "stt_failed" } | { code: "stt_auth" } | { code: "stt_key_changed" }

/** What there is to say of a meeting in a window, beside where it stands: one line of it is shown. */
export interface MeetingNotices {
  /** What was last said of the meeting as a whole: by the shell, or by the core of why it paused the meeting. */
  whole: WholeNotice | null
  /**
   * What each source of the capture last said that is still so, except that one that is not open is not said to be
   * silent. Clearing one never hides another's.
   */
  sources: Readonly<Partial<Record<CaptureSource, SourceNotice>>>
  /** The channels whose speech-to-text stream is being connected again. */
  streams: Readonly<Partial<Record<CaptureSource, true>>>
}

export type NoticeAction =
  /** The core says the session is live: at its start, and after a pause. */
  | { type: "live" }
  /** The core says the session is paused. */
  | { type: "paused" }
  /** No meeting is in session, however that came about. */
  | { type: "idle" }
  /** What the core says of a channel's speech-to-text stream. */
  | { type: "session"; code: EventParams<"session.notice">["code"]; channel: CaptureSource }
  /** What the shell says of the meeting: of its capture, and of a core that went away in it. */
  | { type: "shell"; notice: MeetingNotice }

export const NO_NOTICES: MeetingNotices = { whole: null, sources: {}, streams: {} }

function sessionSaid(before: MeetingNotices, code: EventParams<"session.notice">["code"], channel: CaptureSource): MeetingNotices {
  // A gap in the audio is counted where the capture is shown, and is nothing a user can act on.
  if (code === "audio_gap") return before
  if (code === "stt_failed" || code === "stt_auth" || code === "stt_key_changed") return { ...before, whole: { code } }
  const streams = { ...before.streams }
  if (code === "stt_reconnecting") streams[channel] = true
  else delete streams[channel]
  return { ...before, streams }
}

function shellSaid(before: MeetingNotices, notice: MeetingNotice): MeetingNotices {
  if ("source" in notice) {
    const standing = before.sources[notice.source]?.code
    // A source that failed or is waited for is not open: the silence is of the stream it had, and says nothing of it.
    if (notice.code === "source_silent" && (standing === "source_failed" || standing === "source_waiting")) return before
    const sources = { ...before.sources }
    if (sourceNoticeText(notice) === null) delete sources[notice.source]
    else sources[notice.source] = notice
    return { ...before, sources }
  }
  // A capture says afresh of each source it is started on, and nothing of one it was started without.
  if (notice.code === "capture_starting") return { ...before, sources: {} }
  if (notice.code === "capture_running") return before.whole?.code === "capture_restarting" ? { ...before, whole: null } : before
  return { ...before, whole: notice }
}

/** What there is to say of the meeting after something was heard of it. */
export function noticesReducer(before: MeetingNotices, action: NoticeAction): MeetingNotices {
  switch (action.type) {
    case "live":
      // What was said of a meeting that waited for its core, or whose capture had ended, is over once it is live again.
      return { ...before, whole: null }
    case "paused":
      // Why the meeting is paused is still to be read. That it could not be paused is over.
      return before.whole?.code === "pause_refused" ? { ...before, whole: null } : before
    case "idle":
      // Only how a meeting ended in the shell is still to be read once none is in session: nothing else can be acted on.
      return { ...NO_NOTICES, whole: before.whole?.code === "meeting_ended" ? before.whole : null }
    case "session":
      return sessionSaid(before, action.code, action.channel)
    case "shell":
      return shellSaid(before, action.notice)
  }
}

/**
 * The source to speak of: system audio first, since without it nothing the other side says is heard, unless it is
 * merely silent, as it is whenever nothing plays. Then whatever there is to say of the microphone comes before it.
 */
function sourceToShow({ system, microphone }: MeetingNotices["sources"]): SourceNotice | null {
  if (system !== undefined && (system.code !== "source_silent" || microphone === undefined)) return system
  return microphone ?? null
}

/** The one line a window shows of the meeting, or null when there is nothing to say. */
export function noticeLine({ whole, sources, streams }: MeetingNotices): string | null {
  const source = sourceToShow(sources)
  // Why no source could be opened is what each source said of itself, and only that says what to do about it.
  if (whole?.code === "capture_ended" && whole.reason === "no_source" && source !== null) return sourceNoticeText(source)
  if (whole !== null) {
    return whole.code === "stt_failed" || whole.code === "stt_auth" || whole.code === "stt_key_changed"
      ? sessionNoticeText(whole.code)
      : meetingNoticeText(whole)
  }
  if (streams.microphone || streams.system) return sessionNoticeText("stt_reconnecting")
  return source === null ? null : sourceNoticeText(source)
}
