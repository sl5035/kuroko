import { useCallback, useEffect, useReducer, useRef, useState } from "react"
import { t } from "@shared/i18n"
import type { ScreenAskReply } from "@shared/ipc"
import { api, log } from "./api"
import { answersReducer, NO_ANSWERS, shownAnswers, unfinished, type AnswerView } from "./answerState"
import { core } from "./core"
import { plainError } from "./errors"
import { useEvent } from "./hooks"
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
  /** Asks the core a question. Its answer comes as the core's events, a checked line at a time. */
  ask(question: string): void
  /** Has the shell capture the screen and ask the core the question about it. */
  askAboutScreen(question: string): void
  /** Has the shell open a source an answer cites, by the answer's id and the source's number. */
  openSource(answerId: string, n: number): void
}

/**
 * Follows the answers the app asks for. The shell keeps their ids for the run, and the core each answer: a window
 * that is made again reads them there, and hears the rest as the core's events.
 */
export function useAnswers(): AnswersView {
  const [answers, dispatch] = useReducer(answersReducer, NO_ANSWERS)
  const [asking, setAsking] = useState(false)
  const [refusal, setRefusal] = useState<string | null>(null)
  const held = useRef(answers)
  held.current = answers

  const read = useCallback((answerId: string) => {
    void core.call("answer.get", { answerId }).then((reply) => {
      if (reply.ok) dispatch({ type: "read", answer: reply.result })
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
    if (said.event === "answer.done" && unfinished(held.current).includes(said.params.answerId)) read(said.params.answerId)
  })
  useEvent("core:state", ({ state }) => {
    // A core that is ready again says nothing of what the one before it was working out: it is asked.
    if (state === "ready") unfinished(held.current).forEach(read)
    else if (state === "failed" || state === "stopped") dispatch({ type: "coreGone" })
  })

  const asked = useCallback(
    (reply: ScreenAskReply, question: string | null) => {
      if (reply.ok) {
        dispatch({ type: "asked", answerId: reply.answerId, question })
        if (question === null) read(reply.answerId)
      } else setRefusal("message" in reply ? reply.message : failureInWords(reply.error))
    },
    [read]
  )
  // The shell asked by itself, for a shortcut, in words this window was not told.
  useEvent("answers:screen", (reply) => asked(reply, null))

  const ask = useCallback((question: string) => {
    setRefusal(null)
    setAsking(true)
    void core.call("answer.ask", { question }).then((reply) => {
      setAsking(false)
      if (reply.ok) dispatch({ type: "asked", answerId: reply.result.answerId, question })
      else setRefusal(failureInWords(reply.error))
    })
  }, [])
  const askAboutScreen = useCallback(
    (question: string) => {
      setRefusal(null)
      setAsking(true)
      void api
        .invoke("answers:ask-screen", question)
        .then(
          (reply) => asked(reply, question),
          () => setRefusal(notCarried())
        )
        .finally(() => setAsking(false))
    },
    [asked]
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

  return { answers: shownAnswers(answers), asking, refusal, ask, askAboutScreen, openSource }
}
