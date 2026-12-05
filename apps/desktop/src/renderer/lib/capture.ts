import { useEffect, useState } from "react"
import type { MeetingChannel } from "@kuroko/protocol"
import type { Channel } from "@shared/types"
import { api } from "@/lib/api"
import { useEvent } from "@/lib/hooks"
import { insertByTime } from "@/lib/panel"

export interface TranscriptLine {
  /** The line's number in its meeting, which tells a line that is heard of twice from one that is new. */
  seq: number
  text: string
  speaker: number | null
  /** "you" (microphone) / "them" (system audio): the channel is the speaker. */
  channel: Channel | null
  /** When it was said, in milliseconds into the meeting, to keep lines in spoken order. */
  at: number
}

/** Words still being recognized, per side; both people can be mid-sentence at once. */
export type Interim = Partial<Record<Channel | "other", string>>

function sideOf(channel: MeetingChannel): Channel {
  return channel === "microphone" ? "you" : "them"
}

function withLine(lines: TranscriptLine[], line: TranscriptLine): TranscriptLine[] {
  return lines.some(({ seq }) => seq === line.seq) ? lines : insertByTime(lines, line)
}

/**
 * The live transcript of the meeting in session: one line per finished utterance plus in-progress words per side.
 * The lines are the core's: what was said before this window listened is asked for, and the rest comes as events.
 */
export function useLiveTranscript(meetingId: string | null): { lines: TranscriptLine[]; interim: Interim } {
  const [lines, setLines] = useState<TranscriptLine[]>([])
  const [interim, setInterim] = useState<Interim>({})

  useEffect(() => {
    setLines([])
    setInterim({})
    if (meetingId === null) return undefined
    let stale = false
    void api.core.call("meetings.get", { meetingId }).then((reply) => {
      if (stale || !reply.ok) return
      // What the microphone only picked up from the speakers is the other side's line over again, so it is not shown.
      const said = reply.result.lines.filter((line) => !line.echo)
      const earlier = said.map(({ seq, text, channel, startMs }) => ({ seq, text, speaker: null, channel: sideOf(channel), at: startMs }))
      setLines((heard) => earlier.reduce(withLine, heard))
    })
    return () => {
      stale = true
    }
  }, [meetingId])
  useEvent("core:event", (said) => {
    if (said.event !== "session.transcript" || said.params.meetingId !== meetingId) return
    const { seq, channel, text, final, startMs, echo } = said.params
    const side = sideOf(channel)
    if (!final) {
      setInterim((cur) => ({ ...cur, [side]: text }))
      return
    }
    setInterim((cur) => ({ ...cur, [side]: "" }))
    // One line per finished utterance; the view groups consecutive lines from the same side.
    if (seq !== null && !echo) setLines((prev) => withLine(prev, { seq, text, speaker: null, channel: side, at: startMs }))
  })
  return { lines, interim }
}
