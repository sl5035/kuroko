import { RpcError } from "@kuroko/protocol"
import { lastHeardSeq } from "../answer/conversation"
import type { PreparedAnswers } from "../answer/prepared"
import { createSuggestions, type Suggestions } from "../live/questions/suggestions"
import type { Budget } from "../models/budget"
import { sleepUsing, type Cancel, type Clock } from "../platform/clock"
import type { Logger } from "../platform/logger"
import { isAnswerHidden, readAnswer } from "../store/answers"
import type { Db } from "../store/database"
import { readSettings } from "../store/settings"
import type { RpcServer, ServiceHandlers } from "./rpc"

export interface SuggestionsWiring {
  db: Db
  clock: Clock
  logger: Logger
  answers: PreparedAnswers
  budget: Pick<Budget, "standing">
  /** Sends an event to every connection subscribed to it. */
  publish: RpcServer["publish"]
  /** Where the newest words heard in the meeting in session end, in milliseconds into it, stored or not; undefined for another meeting. */
  saidTo(meetingId: string): number | undefined
}

/** The chips of a core, which let go of what they wait for as the core stops. */
export interface CoreSuggestions extends Suggestions {
  /** Cancels every timer the chips still hold, such as the end of a pause: none may run once the store is closed. */
  stop(): void
}

type SuggestionHandlers = Pick<ServiceHandlers, "suggestion.get" | "suggestion.open" | "suggestion.dismiss">

/** The chips of a core's meetings: on while `meeting.suggestions` is `chips`, and each of their states told to whoever listens. */
export function createCoreSuggestions({ db, clock, logger, answers, budget, publish, saidTo }: SuggestionsWiring): CoreSuggestions {
  const timers = stoppableTimers(clock)
  const suggestions = createSuggestions({
    db,
    clock: timers.clock,
    logger,
    answers,
    budget,
    enabled: () => readSettings(db, logger)["meeting.suggestions"] === "chips",
    heardSeq: (meetingId) => lastHeardSeq(db, meetingId, saidTo(meetingId)),
    tell: (state) => publish("suggestion.state", state)
  })
  return { ...suggestions, stop: () => timers.stop() }
}

/** The methods that show a window the chip, open the answer it offers and take it away. */
export function suggestionHandlers({ db, suggestions }: { db: Db; suggestions: Suggestions }): SuggestionHandlers {
  return {
    "suggestion.get": () => suggestions.state(),
    "suggestion.open"({ answerId }) {
      // An answer shown already, by its chip or as it was asked, is left as it is.
      if (suggestions.open(answerId) || (readAnswer(db, answerId) !== undefined && !isAnswerHidden(db, answerId))) return {}
      throw new RpcError("not_found", "no answer waits to be shown under that id")
    },
    "suggestion.dismiss"({ answerId }) {
      suggestions.dismiss(answerId)
      return {}
    }
  }
}

/** A clock whose pending timers can all be cancelled at once. */
function stoppableTimers(clock: Clock): { clock: Clock; stop: () => void } {
  const pending = new Set<Cancel>()
  const setTimer: Clock["setTimeout"] = (fn, ms) => {
    const cancel = clock.setTimeout(() => {
      pending.delete(cancel)
      fn()
    }, ms)
    pending.add(cancel)
    return () => {
      pending.delete(cancel)
      cancel()
    }
  }
  return {
    clock: {
      now: () => clock.now(),
      monotonic: () => clock.monotonic(),
      setTimeout: setTimer,
      sleep: (ms, signal) => sleepUsing(setTimer, ms, signal),
      turn: () => clock.turn(),
      timeZone: () => clock.timeZone()
    },
    stop() {
      for (const cancel of pending) cancel()
      pending.clear()
    }
  }
}
