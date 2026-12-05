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
  /** Whether the shell has said that it carries this meeting on in the next core, the one it was in having gone. */
  waiting: boolean
  /** Whether the core has said in an event where its session stands since it was last asked: its answer is then older. */
  told: boolean
}

export type MeetingAction =
  /** The core is asked where its session stands: when the window is made, and each time a core is ready. */
  | { type: "asked" }
  /** The core's answer to that. `at` is the time it came. */
  | { type: "read"; state: SessionState; meetingId: string | null; at: number }
  /** What the core says of its session as it changes. `at` is the time it was heard. */
  | { type: "said"; state: SessionState; meetingId: string; at: number }
  /** The core's answer to whether a meeting is kept. */
  | { type: "kept"; meetingId: string; keep: boolean }
  | { type: "startAsked" }
  | { type: "startRefused"; error: CoreFailure }
  | { type: "refusalDismissed" }
  /** The shell says that the meeting's core went away, and that it carries the meeting on once a core is ready. */
  | { type: "waiting" }
  /** No meeting is in session any more, and no core says so: it ended in the shell, or no core is started any more. */
  | { type: "ended" }

export const NO_MEETING: MeetingStanding = {
  state: "idle",
  meetingId: null,
  since: null,
  keep: null,
  refusal: null,
  waiting: false,
  told: false
}

function standing(before: MeetingStanding, state: SessionState, meetingId: string | null, at: number): MeetingStanding {
  if (state === "idle" || meetingId === null) {
    return { ...before, state: "idle", meetingId: null, since: null, keep: null, waiting: false }
  }
  const same = before.meetingId === meetingId
  // Under another id it is the meeting on screen only where the shell carries that one on: its clock then runs on.
  const since = same || before.waiting ? (before.since ?? at) : at
  return { ...before, state, meetingId, since, keep: same ? before.keep : null, refusal: null }
}

/**
 * The meeting a question is asked in: the one in session while the core hears it. A meeting that is paused, starting
 * or ending is none, and neither is one the core no longer says is live.
 */
export function liveMeetingId({ state, meetingId }: Pick<MeetingStanding, "state" | "meetingId">): string | null {
  return state === "live" ? meetingId : null
}

/** Where the meeting stands after something was heard of it. The core's session decides; nothing here starts or ends one. */
export function meetingReducer(before: MeetingStanding, action: MeetingAction): MeetingStanding {
  switch (action.type) {
    case "asked":
      return { ...before, told: false }
    case "read":
      // An event can overtake the answer to a question asked before it, and what it said is the newer.
      if (before.told) return before
      // A core that is ready again has no session until the shell has it begin one for the meeting it carries on.
      if (before.waiting && (action.state === "idle" || action.meetingId === null)) return before
      return standing(before, action.state, action.meetingId, action.at)
    case "said":
      return { ...standing(before, action.state, action.meetingId, action.at), told: true }
    case "kept":
      return before.meetingId === action.meetingId ? { ...before, keep: action.keep } : before
    case "waiting":
      return { ...before, waiting: true }
    case "startAsked":
    case "refusalDismissed":
      return { ...before, refusal: null }
    case "startRefused":
      return { ...before, refusal: action.error }
    case "ended":
      return standing(before, "idle", null, 0)
  }
}
