import type { EventParams, MeetingChannel, MethodResult } from "@kuroko/protocol"
import type { Channel } from "@shared/types"
import { insertByTime } from "./panel"

/** A finished line as a window shows it. */
export interface TranscriptLine {
  /** The line's number in its meeting, which tells a line that is heard of twice from one that is new. */
  seq: number
  text: string
  /** Who said it. The channel is the speaker: the microphone is you, system audio is them. */
  side: Channel
  /** When it was said, in milliseconds into the meeting, to keep lines in spoken order. */
  at: number
  /** Whether the microphone only picked up the other side's voice from the speakers. */
  echo: boolean
}

/** The words still in progress on each side, with when they began; both sides can be in the middle of a sentence at once. */
export type Interim = Partial<Record<Channel, { text: string; at: number }>>

/** The transcript of one meeting as a window shows it. */
export interface Transcript {
  /** The meeting whose lines these are; null while none is in session. */
  meetingId: string | null
  lines: TranscriptLine[]
  interim: Interim
}

export type TranscriptAction =
  /** The meeting in session is another one, or there is none any more: what was shown is not its transcript. */
  | { type: "opened"; meetingId: string | null }
  /** The lines the meeting held when the window asked for them. */
  | { type: "loaded"; meetingId: string; lines: MethodResult<"meetings.get">["lines"] }
  /** A `session.transcript` event. */
  | { type: "said"; line: EventParams<"session.transcript"> }

/** Consecutive lines of one side, shown as one row. An echo is no part of what its side said, and stands in a row of its own. */
export interface Turn {
  side: Channel
  echo: boolean
  texts: string[]
}

export const NO_TRANSCRIPT: Transcript = { meetingId: null, lines: [], interim: {} }

function sideOf(channel: MeetingChannel): Channel {
  return channel === "microphone" ? "you" : "them"
}

/** A line is told of twice when it is both among the lines asked for and in an event: its number says so. */
function withLine(lines: TranscriptLine[], line: TranscriptLine): TranscriptLine[] {
  return lines.some(({ seq }) => seq === line.seq) ? lines : insertByTime(lines, line)
}

/** Many lines at once, each once and in the order they were said: a long meeting has thousands, which are not added one by one. */
function inSpokenOrder(lines: TranscriptLine[]): TranscriptLine[] {
  const seen = new Set<number>()
  const once = lines.filter(({ seq }) => {
    if (seen.has(seq)) return false
    seen.add(seq)
    return true
  })
  // The sort keeps lines of the same moment in the order they came.
  return once.sort((a, b) => a.at - b.at)
}

/** A meeting's stored lines, every one of them, in the order they were said. */
export function storedLines(lines: MethodResult<"meetings.get">["lines"]): TranscriptLine[] {
  return inSpokenOrder(lines.map(({ seq, text, channel, startMs, echo }) => ({ seq, text, side: sideOf(channel), at: startMs, echo })))
}

function said(transcript: Transcript, line: EventParams<"session.transcript">): Transcript {
  const side = sideOf(line.channel)
  if (!line.final) {
    const words = line.echo ? undefined : { text: line.text, at: line.startMs }
    return { ...transcript, interim: { ...transcript.interim, [side]: words } }
  }
  // A line of the microphone comes a second late: words in progress that began after it ended belong to the next line.
  const inProgress = transcript.interim[side]
  const interim = inProgress !== undefined && inProgress.at < line.endMs ? { ...transcript.interim, [side]: undefined } : transcript.interim
  // An echo is the other side's line over again, so the live transcript leaves it out.
  if (line.seq === null || line.echo) return { ...transcript, interim }
  const finished = { seq: line.seq, text: line.text, side, at: line.startMs, echo: false }
  return { ...transcript, interim, lines: withLine(transcript.lines, finished) }
}

/** The transcript after something was heard of it. What is said of another meeting than the one in session changes nothing. */
export function transcriptReducer(transcript: Transcript, action: TranscriptAction): Transcript {
  switch (action.type) {
    case "opened":
      return action.meetingId === transcript.meetingId ? transcript : { ...NO_TRANSCRIPT, meetingId: action.meetingId }
    case "loaded":
      if (action.meetingId !== transcript.meetingId) return transcript
      return { ...transcript, lines: inSpokenOrder([...transcript.lines, ...storedLines(action.lines).filter((line) => !line.echo)]) }
    case "said":
      return action.line.meetingId === transcript.meetingId ? said(transcript, action.line) : transcript
  }
}

/** Lines as rows: consecutive lines of the same side become one turn. */
export function toTurns(lines: TranscriptLine[]): Turn[] {
  const turns: Turn[] = []
  for (const line of lines) {
    const last = turns.at(-1)
    if (last?.side === line.side && last.echo === line.echo) last.texts.push(line.text)
    else turns.push({ side: line.side, echo: line.echo, texts: [line.text] })
  }
  return turns
}
