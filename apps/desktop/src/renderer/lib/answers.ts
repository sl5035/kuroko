import { useCallback, useEffect, useMemo, useReducer, useRef, useState } from "react"
import type { MethodParams } from "@kuroko/protocol"
import { t } from "@shared/i18n"
import type { ScreenAskReply } from "@shared/ipc"
import { api, log } from "./api"
import {
  answersReducer,
  askedFor,
  isAnswerEvent,
  namesSources,
  NO_ANSWERS,
  shownAnswers,
  unsettled,
  type AnswerVerdict,
  type AnswerView
} from "./answerState"
import { core, useCoreCall, useCoreStatus } from "./core"
import { plainError } from "./errors"
import { useEvent } from "./hooks"
import { boxQuestion } from "./panel"
import { NO_REFUSAL, refusalReducer } from "./refusal"
import { openedChip, type SuggestionView } from "./suggestions"
import { failureInWords } from "./unread"

/** What is said of a request the bridge could not carry at all. */
const notCarried = (): string => failureInWords({ code: "internal" })

/** The answers of this run as a window shows them, and what it can ask for. */
export interface AnswersView {
  /** The answers the app asked for, in the order they were asked. */
  answers: AnswerView[]
  /** Whether a question is on its way to the core. */
  asking: boolean
  /**
   * What kept the last request from being done, in words, or null. Of an Answer it is said only while it holds: until
   * the other side says a line in that meeting, or the meeting is live no more.
   */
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
   * Has the core show the answer a chip offers, and says whether it did: it is then shown as heard, under the line heard, as
   * `chipAnswer` gives it. What was told of it so far came before the core's reply, as an answer's events can come first.
   */
  openSuggestion(chip: { answerId: string; heard: string }): Promise<boolean>
  /**
   * Has the core ask an answer's question once more, as it was asked: the core knows in which meeting, and whether it
   * took the question from there. About the screen it is put again with a picture, where the first went with one.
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
  const [refusals, tell] = useReducer(refusalReducer, NO_REFUSAL)
  const held = useRef(answers)
  held.current = answers
  /** Says in words what kept a request from being done, which was no Answer: it is said until the next request. */
  const refuse = useCallback((words: string) => tell({ type: "refused", refusal: { words, heardIn: null } }), [])
  useEffect(() => tell({ type: "live", meetingId }), [meetingId])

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
    // A line of the other side takes back that an Answer found none to answer.
    if (said.event === "session.transcript") {
      tell({ type: "said", line: said.params })
      return
    }
    // The core names the stored answers that are no longer what was read, and not what became of them: each is asked for.
    if (said.event === "answers.changed") {
      const named = new Set(said.params.answerIds)
      askedFor(held.current)
        .filter((answerId) => named.has(answerId))
        .forEach(read)
      return
    }
    if (!isAnswerEvent(said)) return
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
        dispatch({ type: "asked", answerId: reply.answerId, question, aboutScreen: true, heard: false })
        if (question === null) read(reply.answerId)
      } else refuse("message" in reply ? reply.message : failureInWords(reply.error))
      return reply.ok
    },
    [read, refuse]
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
    tell({ type: "asked" })
    setAsking(true)
    return core.call("answer.ask", request).then((reply) => {
      setAsking(false)
      const { question = null, meetingId: askedIn = null } = request
      if (reply.ok) dispatch({ type: "asked", answerId: reply.result.answerId, question, aboutScreen: false, heard })
      // A meeting with no question is a press on Answer: what is said of it holds for that meeting, as it stood.
      else tell({ type: "refused", refusal: { words: failureInWords(reply.error), heardIn: question === null ? askedIn : null } })
      return reply.ok
    })
  }, [])
  const ask = useCallback((question: string) => put(boxQuestion(question, meetingId), false), [put, meetingId])
  // Nothing is answered unasked: the core takes what it heard as a question only when the user has it do so.
  const answerHeard = useMemo(() => (meetingId === null ? null : () => put({ meetingId }, true)), [put, meetingId])
  const askAboutScreen = useCallback(
    (question: string) => {
      tell({ type: "asked" })
      setAsking(true)
      return api
        .invoke("answers:ask-screen", question)
        .then(
          (reply) => asked(reply, question),
          () => {
            refuse(notCarried())
            return false
          }
        )
        .finally(() => setAsking(false))
    },
    [asked, refuse]
  )
  const openSuggestion = useCallback((chip: { answerId: string; heard: string }) => {
    tell({ type: "asked" })
    return core.call("suggestion.open", { answerId: chip.answerId }).then((reply) => {
      const opened = openedChip(reply, chip)
      // Nothing is said of a chip that did not open: the core takes away one whose answer went, and one of a core that went goes too.
      if (opened !== null) dispatch(opened)
      return reply.ok
    })
  }, [])
  const askAgain = useCallback(
    (answerId: string) => {
      const first = held.current.find((known) => known.answerId === answerId)
      if (first === undefined || first.question === null) return
      const { question, aboutScreen, heard } = first
      // A question the core took from a meeting is a line of that meeting: the core puts it there again, and nowhere else.
      void (aboutScreen ? askAboutScreen(question) : put({ again: answerId }, heard))
    },
    [put, askAboutScreen]
  )
  const openSource = useCallback(
    (answerId: string, n: number) => {
      tell({ type: "asked" })
      void api.invoke("answers:open-source", { answerId, n }).then(
        (opened) => {
          if (!opened) refuse(t("Kuroko has no address for that source that it can open."))
        },
        () => refuse(notCarried())
      )
    },
    [refuse]
  )
  const describeSource = useCallback((answerId: string, chunkId: string) => {
    const answer = held.current.find((known) => known.answerId === answerId)
    // Of an answer without a line nothing is asked: its sources stay named by their kind.
    if (answer === undefined || !namesSources(answer)) return
    // A piece the core no longer has as it was cited stays named by its kind: nothing is said of a call that found none.
    void core.call("search.open", { chunkId }).then((reply) => {
      if (!reply.ok) return
      const { title, ts, url, visibility } = reply.result
      dispatch({ type: "described", answerId, chunkId, facts: { title, ts, linked: url !== null, visibility } })
    })
  }, [])
  const stop = useCallback(
    (answerId: string) => {
      tell({ type: "asked" })
      void core.call("answer.cancel", { answerId }).then((reply) => {
        if (!reply.ok) refuse(failureInWords(reply.error))
        // The core was not working it out any more: it had ended, and what it came to is asked for.
        else if (!reply.result.cancelled) read(answerId)
      })
    },
    [read, refuse]
  )
  const judge = useCallback(
    (answerId: string, verdict: AnswerVerdict) => {
      tell({ type: "asked" })
      void core.call("answer.feedback", { answerId, verdict }).then((reply) => {
        if (reply.ok) dispatch({ type: "judged", answerId, verdict })
        else refuse(failureInWords(reply.error))
      })
    },
    [refuse]
  )

  return {
    answers: shownAnswers(answers),
    asking,
    refusal: refusals.last?.words ?? null,
    ask,
    answerHeard,
    askAboutScreen,
    openSuggestion,
    askAgain,
    openSource,
    describeSource,
    stop,
    judge
  }
}

/**
 * Follows the core's chip: read once the core is ready, again when a setting changed, and taken from each `suggestion.state`.
 * While the core is not ready there is none: a chip and a pause are a running core's, and go with it.
 */
export function useSuggestion(): SuggestionView {
  const ready = useCoreStatus()?.state === "ready"
  const suggestion = useCoreCall("suggestion.get", {})
  useEvent("core:event", (said) => {
    if (said.event === "settings.changed") suggestion.changed()
    if (said.event === "suggestion.state") suggestion.take(said.params)
  })
  const dismiss = useCallback((answerId: string) => void core.call("suggestion.dismiss", { answerId }), [])
  const held = ready ? suggestion.data : null
  return { chip: held?.chip ?? null, paused: held?.paused ?? false, dismiss }
}
