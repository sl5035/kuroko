import { useCallback, useEffect, useReducer, useState } from "react"
import { SourceNotices } from "../../capture/notices"
import { api } from "./api"
import { core } from "./core"
import { useEvent } from "./hooks"
import { meetingReducer, NO_MEETING, type MeetingStanding } from "./meetingState"
import { meetingNoticeText, sessionNoticeText, sourceNoticeText } from "./meetingText"
import { NO_TRANSCRIPT, transcriptReducer, type Transcript } from "./transcript"

/** The meeting as a window shows it: where the core says it stands, what there is to say of it in words, and how to ask for one. */
export interface MeetingView extends MeetingStanding {
  notice: string | null
  /** Asks the shell for a meeting. A refusal is kept as `refusal`, for the window to say why. */
  start(options: { keep: boolean }): Promise<void>
  dismissRefusal(): void
}

/** Follows the meeting: where the core says its session stands, and the notices of it, as one line to show. */
export function useMeeting(): MeetingView {
  const [standing, dispatch] = useReducer(meetingReducer, NO_MEETING)
  const [notice, setNotice] = useState<string | null>(null)
  const [sourceNotice, setSourceNotice] = useState<string | null>(null)
  const [sources] = useState(() => new SourceNotices(setSourceNotice))
  // A channel's stream is one side of the meeting, as a source is: what is said of one never hides the other's.
  const [streamNotice, setStreamNotice] = useState<string | null>(null)
  const [streams] = useState(() => new SourceNotices(setStreamNotice))
  const { state, meetingId } = standing

  // A window that is made in the middle of a meeting has heard none of the events that led there.
  useEffect(() => {
    void core.call("session.get", {}).then((reply) => {
      if (reply.ok) dispatch({ type: "read", ...reply.result, at: Date.now() })
    })
  }, [])
  // Whether a meeting is kept is the core's to say: this window may not be the one that started it.
  useEffect(() => {
    if (meetingId === null) return
    void core.call("meetings.get", { meetingId }).then((reply) => {
      if (reply.ok) dispatch({ type: "kept", meetingId, keep: reply.result.meeting.keep })
    })
  }, [meetingId])
  useEffect(() => {
    if (state !== "idle") return
    for (const side of ["microphone", "system"] as const) {
      sources.set(side, null)
      streams.set(side, null)
    }
  }, [state, sources, streams])
  useEvent("core:event", (said) => {
    if (said.event === "session.notice") {
      const { code, channel } = said.params
      if (code === "stt_reconnecting") streams.set(channel, sessionNoticeText(code))
      else if (code === "stt_recovered") streams.set(channel, null)
      // A gap in the audio is counted where the capture is shown, and is nothing a user can act on.
      else if (code !== "audio_gap") setNotice(sessionNoticeText(code))
    }
    if (said.event !== "session.state") return
    dispatch({ type: "said", state: said.params.state, meetingId: said.params.meetingId, at: Date.now() })
    // What was said of a meeting that waited for its core, or whose capture had ended, is over once it is live again.
    if (said.params.state === "live") setNotice(null)
  })
  useEvent("meeting:notice", (said) => {
    // A meeting that ended in the shell is one the core says nothing more of.
    if (said.code === "meeting_ended") dispatch({ type: "ended" })
    if ("source" in said) sources.set(said.source, sourceNoticeText(said))
    else setNotice(meetingNoticeText(said))
  })

  const start = useCallback(async (options: { keep: boolean }): Promise<void> => {
    dispatch({ type: "startAsked" })
    const reply = await api.invoke("meeting:start", options)
    if (!reply.ok) dispatch({ type: "startRefused", error: reply.error })
  }, [])
  const dismissRefusal = useCallback(() => dispatch({ type: "refusalDismissed" }), [])
  return { ...standing, notice: notice ?? streamNotice ?? sourceNotice, start, dismissRefusal }
}

/**
 * The transcript of the meeting in session. The lines are the core's: what was said before this window listened is
 * asked for, and the rest comes as events, each line once.
 */
export function useLiveTranscript(meetingId: string | null): Transcript {
  const [transcript, dispatch] = useReducer(transcriptReducer, NO_TRANSCRIPT)
  useEffect(() => {
    dispatch({ type: "opened", meetingId })
    if (meetingId === null) return
    void core.call("meetings.get", { meetingId }).then((reply) => {
      if (reply.ok) dispatch({ type: "loaded", meetingId, lines: reply.result.lines })
    })
  }, [meetingId])
  useEvent("core:event", (said) => {
    if (said.event === "session.transcript") dispatch({ type: "said", line: said.params })
  })
  return transcript
}
