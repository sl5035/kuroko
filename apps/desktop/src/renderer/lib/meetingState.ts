import type { SessionState } from "@kuroko/protocol"
import type { CoreFailure } from "@shared/ipc"

/** Where the meeting stands for a window: what the core says of its session, and what became of a start asked for here. */
export interface MeetingStanding {
  state: SessionState
  /** The meeting in session; null while there is none. */
  meetingId: string | null
  /** When this window first saw the meeting in session, for the toolbar's clock; null while there is none. */
  since: number | null
  /** Whether the meeting in session is kept once it ends; null while there is none, and until the core has said. */
  keep: boolean | null
  /** Why the last start this window asked for was refused; null once another is asked for, or a meeting runs. */
  refusal: CoreFailure | null
  /** Whether the core has said in an event where its session stands: its answer to the window's first question is then older. */
  told: boolean
}

export type MeetingAction =
  /** The core's answer to where its session stands, asked when the window was made. `at` is the time it came. */
  | { type: "read"; state: SessionState; meetingId: string | null; at: number }
  /** What the core says of its session as it changes. `at` is the time it was heard. */
  | { type: "said"; state: SessionState; meetingId: string; at: number }
  /** The core's answer to whether a meeting is kept. */
  | { type: "kept"; meetingId: string; keep: boolean }
  | { type: "startAsked" }
  | { type: "startRefused"; error: CoreFailure }
  | { type: "refusalDismissed" }
  /** The meeting ended in the shell, which the core says nothing of. */
  | { type: "ended" }

export const NO_MEETING: MeetingStanding = { state: "idle", meetingId: null, since: null, keep: null, refusal: null, told: false }

function standing(before: MeetingStanding, state: SessionState, meetingId: string | null, at: number): MeetingStanding {
  if (state === "idle" || meetingId === null) return { ...before, state: "idle", meetingId: null, since: null, keep: null }
  // A meeting that is carried on under another id keeps its clock, and is asked about afresh.
  const keep = before.meetingId === meetingId ? before.keep : null
  return { ...before, state, meetingId, since: before.since ?? at, keep, refusal: null }
}

/** Where the meeting stands after something was heard of it. The core's session decides; nothing here starts or ends one. */
export function meetingReducer(before: MeetingStanding, action: MeetingAction): MeetingStanding {
  switch (action.type) {
    case "read":
      // An event can overtake the answer to a question asked before it, and what it said is the newer.
      return before.told ? before : standing(before, action.state, action.meetingId, action.at)
    case "said":
      return { ...standing(before, action.state, action.meetingId, action.at), told: true }
    case "kept":
      return before.meetingId === action.meetingId ? { ...before, keep: action.keep } : before
    case "startAsked":
    case "refusalDismissed":
      return { ...before, refusal: null }
    case "startRefused":
      return { ...before, refusal: action.error }
    case "ended":
      return standing(before, "idle", null, 0)
  }
}
