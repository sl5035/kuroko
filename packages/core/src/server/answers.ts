import { ABSTAIN_REASON_SCHEMA, ANSWER_ERROR_SCHEMA, type EventParams, type MethodResult, RpcError } from "@kuroko/protocol"
import {
  type AnswerEnd,
  type AnswerEngine,
  type AnswerEngineOptions,
  type AnswerEvent,
  type AnswerLine,
  type AskRequest,
  createAnswerEngine,
  shownLines
} from "../answer/engine"
import { holdAnswers, type PreparedAnswers } from "../answer/prepared"
import { isoTime } from "../ingest/encoding"
import { truncateLogSoon } from "../ingest/truncate"
import type { Suggestions } from "../live/questions/suggestions"
import type { Clock } from "../platform/clock"
import {
  answerHasErasedObject,
  eraseUnshownAnswers,
  isAnswerHidden,
  readAnswer,
  saveAnswerVerdict,
  showAnswer,
  type StoredAnswer
} from "../store/answers"
import type { Db } from "../store/database"
import type { RpcServer, ServiceHandlers } from "./rpc"

/** The answer engine of a core, which also knows the answers it is working out, so that a core that stops can end them all. */
export interface Answers extends AnswerEngine, PreparedAnswers {
  /** Stops every answer that is being worked out; each ends as cancelled before this returns. */
  cancelAll(): void
  /** Whether an answer is being worked out. */
  answering(): boolean
}

type AnswerHandlers = Pick<ServiceHandlers, "answer.ask" | "answer.cancel" | "answer.feedback" | "answer.get">

const SCOPE = "answer"

/** Builds the answer engine of a core, which tells of its answers through `publish`, as the protocol's answer events. */
export function createAnswers({ publish, ...seams }: Omit<AnswerEngineOptions, "sink"> & { publish: RpcServer["publish"] }): Answers {
  const { db, clock, random, logger } = seams
  const running = new Set<string>()
  const held = holdAnswers((event) => publishAnswerEvent(publish, event), logger)
  const engine = createAnswerEngine({
    ...seams,
    sink(event) {
      if (event.type === "end") running.delete(event.answerId)
      held.sink(event)
      // Whoever was told its lines learns that none is stored: an erasure took what it drew on while it ran. A held one told nobody.
      if (event.type === "end" && held.kept(event.answerId) === undefined && endedWithoutItsLines(db, event)) {
        tellAnswersChanged(publish, [event.answerId])
      }
    }
  })
  return {
    ask(request) {
      // Nothing is told of an answer before its id is handed back, so it is known here before it can end.
      const answerId = engine.ask(request)
      running.add(answerId)
      return answerId
    },
    prepare(question, meetingId, observe) {
      // Held as its id is handed back, and so before anything is told of it.
      const answerId = engine.ask({ question, meetingId, trigger: "suggested" })
      held.hold(answerId, meetingId, observe)
      running.add(answerId)
      return answerId
    },
    reveal(answerId) {
      const kept = held.kept(answerId)
      if (kept === undefined) return false
      if (emptiedWhileHeld(db, answerId, kept)) {
        held.forget(answerId)
        return false
      }
      // Stored first: a client that reads the answer as it hears of its end finds it shown.
      showAnswer(db, answerId, isoTime(clock.now()))
      return held.release(answerId)
    },
    cancel: (answerId) => engine.cancel(answerId),
    eraseUnshown(meetingId) {
      // Stopped while they are held, so that each end is kept with the rest of the answer and told to nobody.
      for (const answerId of held.heldIn(meetingId)) engine.cancel(answerId)
      held.drop(meetingId)
      const erased = db.transaction(() => {
        const answerIds = eraseUnshownAnswers(db, meetingId)
        if (answerIds.length > 0) truncateLogSoon({ db, clock, random })
        return answerIds.length
      })
      if (erased > 0) logger.info(SCOPE, "unshown_erased", { meetingId, answers: erased })
      return erased
    },
    cancelAskedIn(meetingId) {
      engine.cancelAskedIn(meetingId)
      // The meeting's rows go with it, and what was kept of its answers must not outlive them.
      held.drop(meetingId)
    },
    cancelAll() {
      for (const answerId of [...running]) engine.cancel(answerId)
    },
    answering: () => running.size > 0
  }
}

/**
 * Whether a held answer that has ended keeps nothing it may show of what it told: it told a line, and the store keeps none of its
 * lines, or none standing, or counts erased an object it drew on, as it does an account's objects from the removal's mark.
 */
function emptiedWhileHeld(db: Db, answerId: string, kept: readonly AnswerEvent[]): boolean {
  const ended = kept.some((event) => event.type === "end")
  const toldLine = kept.some((event) => event.type === "line")
  const stored = readAnswer(db, answerId)
  // No line left standing: the store kept nothing of what was told, so no erasure can reach it there.
  const keptNothing = stored === undefined || stored.lines === null || stored.text === null
  return ended && toldLine && (keptNothing || answerHasErasedObject(db, answerId))
}

/** Whether an answer that has just ended told a line and the store keeps none of its lines, as it does once an erasure took them. */
function endedWithoutItsLines(db: Db, end: AnswerEnd): boolean {
  if (end.timings.firstLineMs === null) return false
  const stored = readAnswer(db, end.answerId)
  return stored !== undefined && stored.state !== "running" && stored.lines === null
}

export interface AnswerDependencies {
  db: Db
  clock: Clock
  answers: AnswerEngine
  /** What a press of Answer shows in place of a new answer: one prepared for the line it takes, while it waits to be shown. */
  suggestions: Pick<Suggestions, "adoptHeard">
}

/** The methods that ask a question, follow its answer and keep what the user made of it. */
export function answerHandlers({ db, clock, answers, suggestions }: AnswerDependencies): AnswerHandlers {
  return {
    // A question in words was typed by the user. A call without one is the user asking, by hand, for what the other side said.
    "answer.ask": ({ question, meetingId, image, again }) => {
      if (again !== undefined) return { answerId: answers.ask(askedAgain(db, again)) }
      const pressed = question === undefined && image === undefined && meetingId !== undefined
      const adopted = pressed ? suggestions.adoptHeard(meetingId) : undefined
      if (adopted !== undefined) return { answerId: adopted }
      return { answerId: answers.ask({ question, meetingId, image, trigger: question === undefined ? "manual" : "typed" }) }
    },
    "answer.cancel": ({ answerId }) => ({ cancelled: answers.cancel(answerId) }),
    "answer.feedback"({ answerId, verdict }) {
      saveAnswerVerdict(db, shownAnswer(db, answerId).id, verdict, isoTime(clock.now()))
      return {}
    },
    "answer.get"({ answerId }) {
      const answer = shownAnswer(db, answerId)
      const { askedAt, question, state, reason, text, timings, verdict } = answer
      return {
        answerId,
        askedAt,
        question,
        state,
        // One column holds both: why nothing is recorded, and what failed.
        reason: state === "not_recorded" ? ABSTAIN_REASON_SCHEMA.parse(reason) : null,
        error: state === "failed" ? ANSWER_ERROR_SCHEMA.parse(reason) : null,
        lines: shownLines(text, answer.lines).map(lineOf),
        citations: answer.citations.map(({ n, chunkId, source }) => ({ n, chunkId, source })),
        timings,
        verdict,
        trail: answer.trail ?? []
      }
    }
  }
}

/**
 * The question of a stored answer, to be asked once more as it was asked: in its meeting, and as typed or as taken from
 * that meeting. Where and how it was asked are the store's to say, and no client's. Throws for an answer no client may read.
 */
function askedAgain(db: Db, answerId: string): AskRequest {
  const { question, meetingId, trigger } = shownAnswer(db, answerId)
  // Whoever asks again asks by hand, also for what the core once answered unasked.
  return { question, meetingId: meetingId ?? undefined, trigger: trigger === "typed" ? "typed" : "manual" }
}

/**
 * The stored answer with this id, which a client may read: throws for an id no answer has, and for an answer prepared before
 * anyone asked that is not shown yet.
 */
function shownAnswer(db: Db, answerId: string): StoredAnswer {
  const answer = readAnswer(db, answerId)
  if (answer === undefined || isAnswerHidden(db, answerId)) throw noSuchAnswer()
  return answer
}

/**
 * Tells which stored answers are no longer what a client read: they lost their lines, or went with their meeting. Tells
 * nothing when there is none. Call it once what changed them is stored.
 */
export function tellAnswersChanged(publish: RpcServer["publish"], answerIds: readonly string[]): void {
  if (answerIds.length > 0) publish("answers.changed", { answerIds: [...answerIds] })
}

function publishAnswerEvent(publish: RpcServer["publish"], event: AnswerEvent): void {
  const { answerId } = event
  switch (event.type) {
    case "state": {
      const { type: _type, ...state } = event
      return publish("answer.state", state)
    }
    case "step":
      return publish("answer.step", { answerId, step: event.step })
    case "line":
      return publish("answer.line", { answerId, line: lineOf(event.line) })
    case "check": {
      const { n, state, reason } = event
      return publish("answer.check", { answerId, n, state, reason })
    }
    case "citations": {
      const citations = event.citations.map(({ n, chunkId, source, title, url, ts, visibility }) => ({
        n,
        chunkId,
        source,
        title,
        url,
        ts,
        visibility
      }))
      return publish("answer.citations", { answerId, citations })
    }
    case "end":
      return publish("answer.done", endOf(event))
  }
}

/** A line as the protocol carries it: a side of a conflict is a bullet there, and the outcome says that the bullets disagree. */
export function lineOf({
  n,
  kind,
  text,
  cites,
  screenOnly,
  general,
  meeting,
  state,
  reason,
  confirmed
}: AnswerLine): MethodResult<"answer.get">["lines"][number] {
  return {
    n,
    kind: kind === "headline" ? "headline" : "bullet",
    text,
    citations: cites,
    screenOnly,
    general,
    meeting,
    state,
    reason,
    confirmed
  }
}

function endOf({ answerId, outcome, reason, timings, legs }: AnswerEnd): EventParams<"answer.done"> {
  const end = { answerId, outcome, timings, legs }
  if (outcome === "not_recorded") return { ...end, reason: ABSTAIN_REASON_SCHEMA.parse(reason) }
  return outcome === "failed" ? { ...end, error: ANSWER_ERROR_SCHEMA.parse(reason) } : end
}

function noSuchAnswer(): RpcError {
  return new RpcError("not_found", "no answer has that id")
}
