import { useCallback, useEffect, useReducer } from "react"
import type { MeetingStartOptions } from "@shared/ipc"
import { api } from "./api"
import { core } from "./core"
import { useEvent } from "./hooks"
import { NO_NOTICES, noticeLine, noticesReducer } from "./meetingNotices"
import { meetingReducer, NO_MEETING, type MeetingStanding } from "./meetingState"
import { NO_TRANSCRIPT, transcriptReducer, type Transcript } from "./transcript"

/** The meeting as a window shows it: where the core says it stands, what there is to say of it in words, and how to ask for one. */
export interface MeetingView extends MeetingStanding {
  notice: string | null
  /** Asks the shell for a meeting. A refusal is kept as `refusal`, for the window to say why. */
  start(options: MeetingStartOptions): Promise<void>
  dismissRefusal(): void
}

/** Follows the meeting: where the core says its session stands, and the notices of it, as one line to show. */
export function useMeeting(): MeetingView {
  const [standing, dispatch] = useReducer(meetingReducer, NO_MEETING)
  const [notices, say] = useReducer(noticesReducer, NO_NOTICES)
  const { state, meetingId } = standing

  // A window that is made in the middle of a meeting has heard none of the events that led there. Nor has a core that
  // is ready again said any: what the one before it said of a session is not so of its own.
  const ask = useCallback(() => {
    dispatch({ type: "asked" })
    void core.call("session.get", {}).then((reply) => {
      if (reply.ok) dispatch({ type: "read", ...reply.result, at: Date.now() })
    })
  }, [])
  useEffect(ask, [ask])
  useEvent("core:state", ({ state: coreState }) => {
    if (coreState === "ready") ask()
    // A core that is on its way is asked once it is ready. One that is started no more has no session to ask about.
    else if (coreState === "failed" || coreState === "stopped") dispatch({ type: "ended" })
  })
  // Whether a meeting is kept is the core's to say: this window may not be the one that started it.
  useEffect(() => {
    if (meetingId === null) return
    void core.call("meetings.get", { meetingId }).then((reply) => {
      if (reply.ok) dispatch({ type: "kept", meetingId, keep: reply.result.meeting.keep })
    })
  }, [meetingId])
  useEffect(() => {
    if (state === "idle") say({ type: "idle" })
  }, [state])
  useEvent("core:event", (said) => {
    if (said.event === "session.notice") say({ type: "session", code: said.params.code, channel: said.params.channel })
    if (said.event !== "session.state") return
    dispatch({ type: "said", state: said.params.state, meetingId: said.params.meetingId, at: Date.now() })
    if (said.params.state === "live" || said.params.state === "paused") say({ type: said.params.state })
  })
  useEvent("meeting:notice", (said) => {
    // A meeting that ended in the shell is one the core says nothing more of.
    if (said.code === "meeting_ended") dispatch({ type: "ended" })
    if (said.code === "core_lost") dispatch({ type: "waiting" })
    say({ type: "shell", notice: said })
  })

  const start = useCallback(async (options: MeetingStartOptions): Promise<void> => {
    dispatch({ type: "startAsked" })
    const reply = await api.invoke("meeting:start", options)
    if (!reply.ok) dispatch({ type: "startRefused", error: reply.error })
  }, [])
  const dismissRefusal = useCallback(() => dispatch({ type: "refusalDismissed" }), [])
  return { ...standing, notice: noticeLine(notices), start, dismissRefusal }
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
