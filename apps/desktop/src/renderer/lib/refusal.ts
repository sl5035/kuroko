import type { EventParams } from "@kuroko/protocol"

/** What kept a request from being done, in words. */
export interface Refusal {
  words: string
  /** The meeting whose Answer was refused, or null for any other request: of an Answer it holds for that meeting's moment. */
  heardIn: string | null
}

/** What a window says of the last request that was not done, with the meeting that is live, where some of it holds alone. */
export interface Refusals {
  last: Refusal | null
  /** The meeting a question is asked in just now, or null while none is live. */
  live: string | null
}

export type RefusalAction =
  /** Another request begins: nothing is said any more of the one before it. */
  | { type: "asked" }
  | { type: "refused"; refusal: Refusal }
  /** The meeting that is live is this one now, or none is. */
  | { type: "live"; meetingId: string | null }
  /** A `session.transcript` event. */
  | { type: "said"; line: EventParams<"session.transcript"> }

export const NO_REFUSAL: Refusals = { last: null, live: null }

/** Whether what was said of a request still holds: of an Answer, only while its meeting is the live one. */
function holds({ heardIn }: Refusal, live: string | null): boolean {
  return heardIn === null || heardIn === live
}

/**
 * What is said of the last request that was not done: until the next request, and of an Answer only while it holds,
 * which is until the meeting it was pressed in is live no more, or the other side has said a line there.
 */
export function refusalReducer(before: Refusals, action: RefusalAction): Refusals {
  switch (action.type) {
    case "asked":
      return { ...before, last: null }
    case "refused":
      return { ...before, last: holds(action.refusal, before.live) ? action.refusal : null }
    case "live": {
      const last = before.last !== null && holds(before.last, action.meetingId) ? before.last : null
      return { last, live: action.meetingId }
    }
    case "said": {
      const { meetingId, channel, final } = action.line
      // The channel is the speaker: a finished line of system audio is the other side's, and is there to be answered.
      const answerable = final && channel === "system" && meetingId === before.last?.heardIn
      return answerable ? { ...before, last: null } : before
    }
  }
}
