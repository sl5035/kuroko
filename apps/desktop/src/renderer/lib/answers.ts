import { useCallback, useEffect, useMemo, useReducer, useRef, useState } from "react"
import type { MethodParams } from "@kuroko/protocol"
import { t } from "@shared/i18n"
import type { ScreenAskReply } from "@shared/ipc"
import { api, log } from "./api"
import {
  answersReducer,
  askedFor,
  namesSources,
  NO_ANSWERS,
  shownAnswers,
  unsettled,
  type AnswerVerdict,
  type AnswerView
} from "./answerState"
import { core } from "./core"
import { plainError } from "./errors"
import { useEvent } from "./hooks"
import { boxQuestion, questionAgain } from "./panel"
import { failureInWords } from "./unread"

/** What is said of a request the bridge could not carry at all. */
const notCarried = (): string => failureInWords({ code: "internal" })

/** The answers of this run as a window shows them, and what it can ask for. */
export interface AnswersView {
  /** The answers the app asked for, in the order they were asked. */
  answers: AnswerView[]
  /** Whether a question is on its way to the core. */
  asking: boolean
  /** What kept the last request from being done, in words, or null. */
  refusal: string | null
  /**
   * Asks the core a question, in the meeting that is live while one is, and says whether the core took it. Its answer
   * comes as the core's events, a checked line at a time.
   */
  ask(question: string): Promise<boolean>
  /**
   * Has the core answer the last thing the other side said in the meeting that is live, and says whether the core found
   * one to answer. Null while no meeting is live: nothing is heard then.
   */
  answerHeard: (() => Promise<boolean>) | null
  /** Has the shell capture the screen and ask the core the question about it, and says whether the core took the question. */
  askAboutScreen(question: string): Promise<boolean>
  /**
   * Puts an answer's question to the core once more, in the meeting it was asked in: about the screen again where it
   * first went with a picture of it, and as what was heard where the core had taken it from a meeting.
   */
  askAgain(answerId: string): void
  /** Has the shell open a source an answer cites, by the answer's id and the source's number. */
  openSource(answerId: string, n: number): void
  /** Asks the core what a cited piece of text is, for a source the window knows by its kind alone, of an answer that has a line. */
  describeSource(answerId: string, chunkId: string): void
  /** Has the core stop an answer it is working out, which then ends as stopped. */
  stop(answerId: string): void
  /** Has the core keep what the user makes of an answer that has ended. */
  judge(answerId: string, verdict: AnswerVerdict): void
}

/**
 * Follows the answers the app asks for. The shell keeps their ids for the run, and the core each answer: a window
 * that is made again reads them there, and hears the rest as the core's events. `meetingId` is the meeting that is live.
 */
export function useAnswers(meetingId: string | null): AnswersView {
  const [answers, dispatch] = useReducer(answersReducer, NO_ANSWERS)
  const [asking, setAsking] = useState(false)
  const [refusal, setRefusal] = useState<string | null>(null)
  const held = useRef(answers)
  held.current = answers

  const read = useCallback((answerId: string) => {
    void core.call("answer.get", { answerId }).then((reply) => {
      if (reply.ok) dispatch({ type: "read", answer: reply.result })
      // The core has it no more: it went with the meeting it was asked in.
      else if (reply.error.code === "not_found") dispatch({ type: "gone", answerId })
    })
  }, [])
  useEffect(() => {
    void api.invoke("answers:ids").then(
      (ids) => {
        dispatch({ type: "listed", ids })
        ids.forEach(read)
      },
      (err: unknown) => log("error", "answers", "ids not read", plainError(err))
    )
  }, [read])
  useEvent("core:event", (said) => {
    // The core names the stored answers that are no longer what was read, and not what became of them: each is asked for.
    if (said.event === "answers.changed") {
      const named = new Set(said.params.answerIds)
      askedFor(held.current)
        .filter((answerId) => named.has(answerId))
        .forEach(read)
      return
    }
    if (
      said.event !== "answer.state" &&
      said.event !== "answer.line" &&
      said.event !== "answer.citations" &&
      said.event !== "answer.done"
    ) {
      return
    }
    dispatch({ type: "said", said })
    // What the core has stored is what the answer came to, also where this window missed what led there.
    if (said.event === "answer.done" && unsettled(held.current).includes(said.params.answerId)) read(said.params.answerId)
  })
  useEvent("core:state", ({ state }) => {
    dispatch({ type: "coreIs", state })
    // A core that is ready again says nothing of what the one before it was working out, nor of what was erased or went
    // while no connection carried word of it: it is asked for every answer.
    if (state === "ready") askedFor(held.current).forEach(read)
  })

  /** Takes what came of a question about the screen, and says whether the core took the question. */
  const asked = useCallback(
    (reply: ScreenAskReply, question: string | null): boolean => {
      if (reply.ok) {
        // The shell puts a question about the screen, and is told of no meeting.
        dispatch({ type: "asked", answerId: reply.answerId, question, aboutScreen: true, heard: false, meetingId: null })
        if (question === null) read(reply.answerId)
      } else setRefusal("message" in reply ? reply.message : failureInWords(reply.error))
      return reply.ok
    },
    [read]
  )
  // The shell asked by itself, for a shortcut, in words this window was not told. What came of it waits at the shell:
  // it is taken when the shell says so, and as this window is made, which can be after the shell said so.
  const takeScreenReplies = useCallback(() => {
    void api.invoke("answers:screen-replies").then(
      (replies) => replies.forEach((reply) => asked(reply, null)),
      (err: unknown) => log("error", "answers", "screen replies not read", plainError(err))
    )
  }, [asked])
  useEffect(takeScreenReplies, [takeScreenReplies])
  useEvent("answers:screen", takeScreenReplies)

  /** Puts a question to the core, or leaves the core to take one from a meeting, which `heard` then says of the answer. */
  const put = useCallback((request: MethodParams<"answer.ask">, heard: boolean) => {
    setRefusal(null)
    setAsking(true)
    return core.call("answer.ask", request).then((reply) => {
      setAsking(false)
      const { question = null, meetingId: askedIn = null } = request
      if (reply.ok) dispatch({ type: "asked", answerId: reply.result.answerId, question, aboutScreen: false, heard, meetingId: askedIn })
      else setRefusal(failureInWords(reply.error))
      return reply.ok
    })
  }, [])
  const ask = useCallback((question: string) => put(boxQuestion(question, meetingId), false), [put, meetingId])
  // Nothing is answered unasked: the core takes what it heard as a question only when the user has it do so.
  const answerHeard = useMemo(() => (meetingId === null ? null : () => put({ meetingId }, true)), [put, meetingId])
  const askAboutScreen = useCallback(
    (question: string) => {
      setRefusal(null)
      setAsking(true)
      return api
        .invoke("answers:ask-screen", question)
        .then(
          (reply) => asked(reply, question),
          () => {
            setRefusal(notCarried())
            return false
          }
        )
        .finally(() => setAsking(false))
    },
    [asked]
  )
  const askAgain = useCallback(
    (answerId: string) => {
      const first = held.current.find((known) => known.answerId === answerId)
      if (first === undefined || first.question === null) return
      const { question, aboutScreen, heard } = first
      void (aboutScreen ? askAboutScreen(question) : put(questionAgain({ question, meetingId: first.meetingId }, meetingId), heard))
    },
    [put, askAboutScreen, meetingId]
  )
  const openSource = useCallback((answerId: string, n: number) => {
    setRefusal(null)
    void api.invoke("answers:open-source", { answerId, n }).then(
      (opened) => {
        if (!opened) setRefusal(t("Kuroko has no address for that source that it can open."))
      },
      () => setRefusal(notCarried())
    )
  }, [])
  const describeSource = useCallback((answerId: string, chunkId: string) => {
    const answer = held.current.find((known) => known.answerId === answerId)
    // Of an answer without a line nothing is asked: its sources stay named by their kind.
    if (answer === undefined || !namesSources(answer)) return
    // A piece the core no longer has as it was cited stays named by its kind: nothing is said of a call that found none.
    void core.call("search.open", { chunkId }).then((reply) => {
      if (!reply.ok) return
      const { title, ts, url } = reply.result
      dispatch({ type: "described", answerId, chunkId, facts: { title, ts, linked: url !== null } })
    })
  }, [])
  const stop = useCallback(
    (answerId: string) => {
      setRefusal(null)
      void core.call("answer.cancel", { answerId }).then((reply) => {
        if (!reply.ok) setRefusal(failureInWords(reply.error))
        // The core was not working it out any more: it had ended, and what it came to is asked for.
        else if (!reply.result.cancelled) read(answerId)
      })
    },
    [read]
  )
  const judge = useCallback((answerId: string, verdict: AnswerVerdict) => {
    setRefusal(null)
    void core.call("answer.feedback", { answerId, verdict }).then((reply) => {
      if (reply.ok) dispatch({ type: "judged", answerId, verdict })
      else setRefusal(failureInWords(reply.error))
    })
  }, [])

  return {
    answers: shownAnswers(answers),
    asking,
    refusal,
    ask,
    answerHeard,
    askAboutScreen,
    askAgain,
    openSource,
    describeSource,
    stop,
    judge
  }
}
