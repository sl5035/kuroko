import { useCallback, useEffect, useState } from "react"
import type { SessionState } from "@kuroko/protocol"
import { SourceNotices } from "../../capture/notices"
import { api } from "./api"
import { useEvent } from "./hooks"
import { meetingNoticeText, sourceNoticeText } from "./meetingText"

/** Where the meeting stands for a window: what the core says of its session, and what there is to say of it in words. */
export interface MeetingView {
  state: SessionState
  /** The meeting in session; null while there is none. */
  meetingId: string | null
  /** When this window first saw the meeting in session (Date.now()), for the toolbar's clock; null while there is none. */
  since: number | null
  notice: string | null
}

const NO_MEETING = { state: "idle" as SessionState, meetingId: null as string | null, since: null as number | null }

/** Follows the meeting: where the core says its session stands, and the shell's notices of it, as one line to show. */
export function useMeeting(): MeetingView {
  const [standing, setStanding] = useState(NO_MEETING)
  const [notice, setNotice] = useState<string | null>(null)
  const [sourceNotice, setSourceNotice] = useState<string | null>(null)
  const [sources] = useState(() => new SourceNotices(setSourceNotice))

  const stand = useCallback(
    (state: SessionState, meetingId: string | null) => {
      setStanding((before) => (state === "idle" ? NO_MEETING : { state, meetingId, since: before.since ?? Date.now() }))
      if (state === "idle") for (const source of ["microphone", "system"] as const) sources.set(source, null)
    },
    [sources]
  )
  useEffect(() => {
    void api.core.call("session.get", {}).then((reply) => {
      if (reply.ok) stand(reply.result.state, reply.result.meetingId)
    })
  }, [stand])
  useEvent("core:event", (said) => {
    if (said.event !== "session.state") return
    stand(said.params.state, said.params.meetingId)
    // What was said of a meeting that waited for its core, or whose capture had ended, is over once it is live again.
    if (said.params.state === "live") setNotice(null)
  })
  useEvent("meeting:notice", (said) => {
    // A meeting that ended in the shell is one the core says nothing more of.
    if (said.code === "meeting_ended") stand("idle", null)
    if ("source" in said) sources.set(said.source, sourceNoticeText(said))
    else setNotice(meetingNoticeText(said))
  })
  return { ...standing, notice: notice ?? sourceNotice }
}
