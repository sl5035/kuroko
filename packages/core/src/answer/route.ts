import type { ModelRole } from "../models/types"
import type { AnswerTrigger } from "../store/answers"
import type { AbstainReason, FastPathEnding } from "./fastPath"

/** The most deeper searches that start by themselves in 24 hours. */
export const MAX_FOLLOW_UPS_A_DAY = 20
/** How far back that count reaches: a rolling 24 hours, so that nothing depends on a time zone. */
export const FOLLOW_UP_WINDOW_MS = 86_400_000
/** The roles a deeper search calls: its turns, the embedding of each round's searches, and its lines' checks. */
export const FOLLOW_UP_ROLES: readonly ModelRole[] = ["answer.deep", "embed", "classify"]

/** What decides whether a deeper search is due once the fast path has ended. */
export interface FollowUpAsked {
  ending: FastPathEnding
  trigger: AnswerTrigger
  /** The lines the fast path handed on: a deeper search never follows an answer that showed one. */
  linesShown: number
  /** Whether the question came with a picture of the screen, which a deeper search is not sent. */
  image: boolean
}

/** What stands in the way of a due deeper search now. */
export interface FollowUpRoom {
  /** Whether the model for deep answers can be offered tools: its provider takes them, and has a key. */
  takesTools: boolean
  /** Whether another answer is following up now. */
  oneRunning: boolean
  /** Whether the cap on what Kuroko spends by itself holds work on a role a deeper search calls. */
  capHolds: boolean
  /** The deeper searches that started by themselves in the last 24 hours. */
  startedInLast24Hours: number
}

// The fast path's endings a deeper search follows: its model said it needs one, or no line of its reply held up.
const FOLLOWED: ReadonlySet<AbstainReason> = new Set(["needs_deep_search", "unsupported"])
// The questions it follows: one the user typed, and one the user asked to have answered from the meeting. Never another.
const ASKED: ReadonlySet<AnswerTrigger> = new Set(["typed", "manual"])

/** Whether the fast path's ending calls for a deeper search. */
export function followUpDue({ ending, linesShown, ...asked }: FollowUpAsked): boolean {
  return ending.state === "not_recorded" && FOLLOWED.has(ending.reason) && linesShown === 0 && codeMayFollow(asked)
}

/** Whether a search of the code may follow a question: like a deeper search, only one the user asked, and none about the screen. */
export function codeMayFollow({ trigger, image }: Pick<FollowUpAsked, "trigger" | "image">): boolean {
  return ASKED.has(trigger) && !image
}

/** Whether a due deeper search starts: `unavailable` where its model cannot be offered tools, `not_now` where it may not start now. */
export function followUpStart({
  takesTools,
  oneRunning,
  capHolds,
  startedInLast24Hours
}: FollowUpRoom): "start" | "unavailable" | "not_now" {
  if (!takesTools) return "unavailable"
  return oneRunning || capHolds || startedInLast24Hours >= MAX_FOLLOW_UPS_A_DAY ? "not_now" : "start"
}
