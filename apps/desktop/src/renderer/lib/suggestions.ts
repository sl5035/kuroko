import type { MethodResult } from "@kuroko/protocol"
import type { CoreCallReply } from "@shared/ipc"
import type { AnswerAction } from "./answerState"
import type { MeetingStanding } from "./meetingState"

export type Suggestion = NonNullable<MethodResult<"suggestion.get">["chip"]>

/** The chip a window shows, if any, whether chips are paused, and what takes the chip away. */
export interface SuggestionView {
  chip: Suggestion | null
  paused: boolean
  dismiss(answerId: string): void
}

/** The chip of the meeting that is live, and none for another: a window can hear of a chip a moment before the meeting's end. */
export function chipOfLiveMeeting(chip: Suggestion | null, liveMeetingId: string | null): Suggestion | null {
  return chip !== null && chip.meetingId === liveMeetingId ? chip : null
}

/** What a window holds an opened chip's answer as: asked by the user, heard, under the line the chip showed. */
export function chipAnswer(chip: Pick<Suggestion, "answerId" | "heard">): Extract<AnswerAction, { type: "asked" }> {
  return { type: "asked", answerId: chip.answerId, question: chip.heard, aboutScreen: false, heard: true }
}

/** What a window holds of a chip the user opened: its answer once the core showed it, and none when the core refused and told nothing. */
export function openedChip(
  reply: CoreCallReply<"suggestion.open">,
  chip: Pick<Suggestion, "answerId" | "heard">
): Extract<AnswerAction, { type: "asked" }> | null {
  return reply.ok ? chipAnswer(chip) : null
}

/** Whether the toolbar says that suggestions are paused: while a meeting is not idle and the core says they are. */
export function saysPaused(meeting: Pick<MeetingStanding, "state">, paused: boolean): boolean {
  return meeting.state !== "idle" && paused
}
