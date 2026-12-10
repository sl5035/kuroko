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
import { isoTime } from "../ingest/encoding"
import type { Clock } from "../platform/clock"
import { readAnswer, saveAnswerVerdict } from "../store/answers"
import type { Db } from "../store/database"
import type { RpcServer, ServiceHandlers } from "./rpc"

/** The answer engine of a core, which also knows the answers it is working out, so that a core that stops can end them all. */
export interface Answers extends AnswerEngine {
  /** Stops every answer that is being worked out; each ends as cancelled before this returns. */
  cancelAll(): void
}

type AnswerHandlers = Pick<ServiceHandlers, "answer.ask" | "answer.cancel" | "answer.feedback" | "answer.get">

/** Builds the answer engine of a core, which tells of its answers through `publish`, as the protocol's answer events. */
export function createAnswers({ publish, ...seams }: Omit<AnswerEngineOptions, "sink"> & { publish: RpcServer["publish"] }): Answers {
  const running = new Set<string>()
  const engine = createAnswerEngine({
    ...seams,
    sink(event) {
      if (event.type === "end") running.delete(event.answerId)
      publishAnswerEvent(publish, event)
    }
  })
  return {
    ask(request) {
      // Nothing is told of an answer before its id is handed back, so it is known here before it can end.
      const answerId = engine.ask(request)
      running.add(answerId)
      return answerId
    },
    cancel: (answerId) => engine.cancel(answerId),
    cancelAskedIn: (meetingId) => engine.cancelAskedIn(meetingId),
    cancelAll() {
      for (const answerId of [...running]) engine.cancel(answerId)
    }
  }
}

/** The methods that ask a question, follow its answer and keep what the user made of it. */
export function answerHandlers({ db, clock, answers }: { db: Db; clock: Clock; answers: AnswerEngine }): AnswerHandlers {
  return {
    // A question in words was typed by the user. A call without one is the user asking, by hand, for what the other side said.
    "answer.ask": ({ question, meetingId, image, again }) => {
      if (again !== undefined) return { answerId: answers.ask(askedAgain(db, again)) }
      return { answerId: answers.ask({ question, meetingId, image, trigger: question === undefined ? "manual" : "typed" }) }
    },
    "answer.cancel": ({ answerId }) => ({ cancelled: answers.cancel(answerId) }),
    "answer.feedback"({ answerId, verdict }) {
      if (readAnswer(db, answerId) === undefined) throw noSuchAnswer()
      saveAnswerVerdict(db, answerId, verdict, isoTime(clock.now()))
      return {}
    },
    "answer.get"({ answerId }) {
      const answer = readAnswer(db, answerId)
      if (answer === undefined) throw noSuchAnswer()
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
 * that meeting. Where and how it was asked are the store's to say, and no client's. Throws for an id no answer has.
 */
function askedAgain(db: Db, answerId: string): AskRequest {
  const first = readAnswer(db, answerId)
  if (first === undefined) throw noSuchAnswer()
  const { question, meetingId, trigger } = first
  // Whoever asks again asks by hand, also for what the core once answered unasked.
  return { question, meetingId: meetingId ?? undefined, trigger: trigger === "typed" ? "typed" : "manual" }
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
      const citations = event.citations.map(({ n, chunkId, source, title, url, ts }) => ({ n, chunkId, source, title, url, ts }))
      return publish("answer.citations", { answerId, citations })
    }
    case "end":
      return publish("answer.done", endOf(event))
  }
}

/** A line as the protocol carries it: a side of a conflict is a bullet there, and the outcome says that the bullets disagree. */
function lineOf({ n, kind, text, cites, screenOnly, state, reason, confirmed }: AnswerLine): MethodResult<"answer.get">["lines"][number] {
  return { n, kind: kind === "headline" ? "headline" : "bullet", text, citations: cites, screenOnly, state, reason, confirmed }
}

function endOf({ answerId, outcome, reason, timings, legs }: AnswerEnd): EventParams<"answer.done"> {
  const end = { answerId, outcome, timings, legs }
  if (outcome === "not_recorded") return { ...end, reason: ABSTAIN_REASON_SCHEMA.parse(reason) }
  return outcome === "failed" ? { ...end, error: ANSWER_ERROR_SCHEMA.parse(reason) } : end
}

function noSuchAnswer(): RpcError {
  return new RpcError("not_found", "no answer has that id")
}
