import type { EventParams, MethodResult } from "@kuroko/protocol"
import type { CoreEvent } from "@shared/ipc"

export type AnswerLine = EventParams<"answer.line">["line"]
type AnswerEnd = EventParams<"answer.done">
type StoredAnswer = MethodResult<"answer.get">

/** What the core says of an answer as it works one out. */
export type AnswerEvent = Extract<CoreEvent, { event: "answer.state" | "answer.line" | "answer.citations" | "answer.done" }>

/** A source an answer cites. A window names it to the shell by its number, and keeps no address of it. */
export interface AnswerSource {
  n: number
  /** The kind of source, as the core names it. */
  source: string
  /** Its title, or null for an answer read back from the core, which then names the source alone. */
  title: string | null
  /** Whether it has an address to open, or null when the core has not said. */
  linked: boolean | null
}

/** An answer as a window holds it: what the core said of it as it was worked out, or what the core has stored of it. */
export interface AnswerView {
  answerId: string
  /** Whether the app asked for it. The core tells of every answer it works out, another client's too. */
  shown: boolean
  /** What was asked, or null until the core has been asked: the shell put the question, or an earlier window did. */
  question: string | null
  /** Where it stands: the search runs, the model is awaited, or how it ended. */
  state: "retrieving" | "generating" | AnswerEnd["outcome"]
  /** Why nothing is recorded, for an answer that ended so. */
  reason: StoredAnswer["reason"]
  /** What failed, for an answer that failed. */
  error: StoredAnswer["error"]
  /** The lines that passed the core's checks, in the order they came. Nothing else of a model's reply is ever here. */
  lines: AnswerLine[]
  sources: AnswerSource[]
}

export type AnswerAction =
  /** The answers the shell says the app asked for in this run, oldest first. */
  | { type: "listed"; ids: string[] }
  /** The core took a question: this window's, with its words, or the shell's own, whose words the core is asked for. */
  | { type: "asked"; answerId: string; question: string | null }
  | { type: "said"; said: AnswerEvent }
  /** An answer as the core has it stored. */
  | { type: "read"; answer: StoredAnswer }
  /** The core has gone and is started no more: what it was working out ended with it. */
  | { type: "coreGone" }

export const NO_ANSWERS: AnswerView[] = []

/** The most characters a question may have. The protocol's own limit, which a test holds this to. */
export const MOST_QUESTION_CHARACTERS = 2_000

/** How many answers the app asked for are held, and how many it did not: the oldest of each go first. */
const MOST_SHOWN = 100
const MOST_HEARD = 20

function running({ state }: AnswerView): boolean {
  return state === "retrieving" || state === "generating"
}

function latest(answers: AnswerView[], shown: boolean, most: number): AnswerView[] {
  return answers.filter((answer) => answer.shown === shown).slice(-most)
}

/**
 * Changes one answer, which is held from the first thing known of it: an event can come before the answer to the
 * call that asked the question, and then says what the answer with that id has done so far.
 */
function changed(answers: AnswerView[], answerId: string, change: (answer: AnswerView) => AnswerView): AnswerView[] {
  if (answers.some((answer) => answer.answerId === answerId)) {
    return answers.map((answer) => (answer.answerId === answerId ? change(answer) : answer))
  }
  const fresh: AnswerView = {
    answerId,
    shown: false,
    question: null,
    state: "retrieving",
    reason: null,
    error: null,
    lines: [],
    sources: []
  }
  const all = [...answers, change(fresh)]
  const kept = new Set([...latest(all, true, MOST_SHOWN), ...latest(all, false, MOST_HEARD)])
  return all.filter((answer) => kept.has(answer))
}

function said(answer: AnswerView, { event, params }: AnswerEvent): AnswerView {
  switch (event) {
    // Nothing more is said of an answer that has ended, so what comes after its end is a message that was overtaken.
    case "answer.state":
      return running(answer) ? { ...answer, state: params.state } : answer
    case "answer.line":
      return running(answer) ? { ...answer, lines: [...answer.lines, params.line] } : answer
    case "answer.citations": {
      const told = params.citations.map(({ n, source, title, url }) => ({ n, source, title, linked: url !== null }))
      const numbers = new Set(told.map(({ n }) => n))
      return { ...answer, sources: [...answer.sources.filter(({ n }) => !numbers.has(n)), ...told].sort((a, b) => a.n - b.n) }
    }
    case "answer.done":
      return { ...answer, state: params.outcome, reason: params.reason ?? null, error: params.error ?? null }
  }
}

/** What is stored is what the answer came to: its lines and its sources take the place of what was heard as it ran. */
function read(answer: AnswerView, stored: StoredAnswer): AnswerView {
  const { question, state, reason, error, lines, citations } = stored
  if (state === "running") return { ...answer, question }
  const sources = citations.map(
    ({ n, source }): AnswerSource => answer.sources.find((told) => told.n === n) ?? { n, source, title: null, linked: null }
  )
  return { ...answer, question, state, reason, error, lines, sources }
}

/** The answers a window holds, as a reducer over what the shell lists, what the core says and what the core has stored. */
export function answersReducer(answers: AnswerView[], action: AnswerAction): AnswerView[] {
  switch (action.type) {
    case "listed": {
      const all = action.ids.reduce((held, answerId) => changed(held, answerId, (answer) => ({ ...answer, shown: true })), answers)
      const listed = action.ids.flatMap((answerId) => all.filter((answer) => answer.answerId === answerId))
      // In the order the shell lists them, before whatever was asked or heard of since this window was made.
      return [...listed, ...all.filter((answer) => !listed.includes(answer))]
    }
    case "asked":
      return changed(answers, action.answerId, (answer) => ({ ...answer, shown: true, question: action.question ?? answer.question }))
    case "said":
      return changed(answers, action.said.params.answerId, (answer) => said(answer, action.said))
    case "read":
      return changed(answers, action.answer.answerId, (answer) => read(answer, action.answer))
    case "coreGone":
      // The next core to start ends them the same way, as answers it found unfinished.
      return answers.map((answer) => (running(answer) ? { ...answer, state: "failed", error: "interrupted" } : answer))
  }
}

/** The answers a window shows: the ones the app asked for whose question is known, in the order they were asked. */
export function shownAnswers(answers: AnswerView[]): AnswerView[] {
  return answers.filter(({ shown, question }) => shown && question !== null)
}

/** The ids of the answers the app asked for that have not ended, as far as this window knows. */
export function unfinished(answers: AnswerView[]): string[] {
  return answers.filter((answer) => answer.shown && running(answer)).map(({ answerId }) => answerId)
}
