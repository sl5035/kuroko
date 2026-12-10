import { errorFields, type Logger } from "../platform/logger"
import type { AnswerEvent, AnswerSink } from "./engine"

/** An answer prepared for a line of the other side before anyone asked, kept from every client until it is shown. */
export interface PreparedAnswers {
  /** Starts an answer to `question` in the meeting, stored as `suggested`; `observe` is told each event of it until it is shown. */
  prepare(question: string, meetingId: string, observe: AnswerSink): string
  /**
   * Shows a prepared answer that waits to be shown: what was told of it is told now, in order, and the rest as it comes. False for
   * any other id, and for one that ended with none of the lines it told left, withdrawn or taken by an erasure: let go, none of it told.
   */
  reveal(answerId: string): boolean
  /** Stops an answer still being worked out, which ends as cancelled before this returns; false when none with that id runs. */
  cancel(answerId: string): boolean
  /** Erases the meeting's prepared answers that were never shown, stopping first those still worked out, and says how many. */
  eraseUnshown(meetingId: string): number
}

/** What is told of the answers that wait to be shown, held in front of the sink that tells the clients. */
export interface HeldAnswers {
  /** The engine's sink: an event of a held answer is kept and observed, and every other is passed on. */
  sink: AnswerSink
  hold(answerId: string, meetingId: string, observe: AnswerSink): void
  /** What was kept of a held answer, in the order it was told; undefined for one that is not held. */
  kept(answerId: string): readonly AnswerEvent[] | undefined
  /** Passes on, in order, what was kept of a held answer and lets every later event of it through; false for one not held. */
  release(answerId: string): boolean
  /** The held answers of a meeting. */
  heldIn(meetingId: string): string[]
  /** Lets go of one held answer that has ended, passing nothing on. */
  forget(answerId: string): void
  /** Lets go of every held answer of a meeting, passing nothing on. */
  drop(meetingId: string): void
}

interface Held {
  meetingId: string
  observe: AnswerSink
  events: AnswerEvent[]
}

const SCOPE = "answer"

/** Holds the events of prepared answers in front of `tell`; what an observer throws is logged and the event kept all the same. */
export function holdAnswers(tell: AnswerSink, logger: Logger): HeldAnswers {
  const held = new Map<string, Held>()

  function heldIn(meetingId: string): string[] {
    return [...held].flatMap(([answerId, answer]) => (answer.meetingId === meetingId ? [answerId] : []))
  }

  return {
    sink(event) {
      const answer = held.get(event.answerId)
      if (answer === undefined) return tell(event)
      // Kept before it is observed: an observer that has the answer shown at once shows this event with the rest.
      answer.events.push(event)
      try {
        answer.observe(event)
      } catch (err) {
        // An isolation boundary: what watches a prepared answer can neither lose an event of it nor stop the engine telling the next.
        logger.error(SCOPE, "prepared_observer_failed", { answerId: event.answerId, ...errorFields(err) })
      }
    },
    hold(answerId, meetingId, observe) {
      held.set(answerId, { meetingId, observe, events: [] })
    },
    kept: (answerId) => held.get(answerId)?.events,
    release(answerId) {
      const answer = held.get(answerId)
      if (answer === undefined) return false
      held.delete(answerId)
      for (const event of answer.events) tell(event)
      return true
    },
    heldIn,
    forget(answerId) {
      held.delete(answerId)
    },
    drop(meetingId) {
      for (const answerId of heldIn(meetingId)) held.delete(answerId)
    }
  }
}
