import type { EventParams, MethodResult } from "@kuroko/protocol"
import type { CoreEvent } from "@shared/ipc"
import type { CoreState } from "@shared/types"

export type AnswerLine = EventParams<"answer.line">["line"]
type AnswerEnd = EventParams<"answer.done">
type StoredAnswer = MethodResult<"answer.get">

/** What the core says of an answer as it works one out. */
export type AnswerEvent = Extract<CoreEvent, { event: "answer.state" | "answer.line" | "answer.citations" | "answer.done" }>

export type AnswerVerdict = NonNullable<StoredAnswer["verdict"]>

/** What the core says a cited piece of text is, as much of it as a window keeps: its address stays with the shell. */
export type SourceFacts = Pick<AnswerSource, "title" | "ts" | "linked">

/** A source an answer cites. A window names it to the shell by its number, and keeps no address of it. */
export interface AnswerSource {
  n: number
  /** The piece of text that is cited, as the core names it: the core is asked by it what the piece is. */
  chunkId: string
  /** The kind of source, as the core names it. */
  source: string
  /** Its title, or null for an answer read back from the core, which then names the piece and its kind alone. */
  title: string | null
  /** When what it holds was said or written, or null where the title is. */
  ts: string | null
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
  /** Whether a picture of the screen went with the question, as far as this window knows: asked again, one goes again. */
  aboutScreen: boolean
  /** Where it stands: the search runs, the model is awaited, or how it ended. */
  state: "retrieving" | "generating" | AnswerEnd["outcome"]
  /** Why nothing is recorded, for an answer that ended so. */
  reason: StoredAnswer["reason"]
  /** What failed, for an answer that failed. */
  error: StoredAnswer["error"]
  /** The lines that passed the core's checks, in the order they came. Nothing else of a model's reply is ever here. */
  lines: AnswerLine[]
  sources: AnswerSource[]
  /** How each leg of its search ended. Only the end of an answer says so: null for one this window did not hear end. */
  legs: AnswerEnd["legs"]
  /** What the user made of it, or null until they say. */
  verdict: StoredAnswer["verdict"]
  /** Whether this is the answer as the core has stored it. One that is not is asked for when a core is next ready. */
  stored: boolean
}

export type AnswerAction =
  /** The answers the shell says the app asked for in this run, oldest first. */
  | { type: "listed"; ids: string[] }
  /** The core took a question: this window's, with its words, or the shell's own, whose words the core is asked for. */
  | { type: "asked"; answerId: string; question: string | null; aboutScreen: boolean }
  | { type: "said"; said: AnswerEvent }
  /** An answer as the core has it stored. */
  | { type: "read"; answer: StoredAnswer }
  /** What the core says a piece of text is that an answer cites: asked for a source the window knows by its kind alone. */
  | { type: "described"; answerId: string; chunkId: string; facts: SourceFacts }
  /** The core kept what the user made of an answer. */
  | { type: "judged"; answerId: string; verdict: AnswerVerdict }
  /** How the core is doing now, as the shell says at each change. */
  | { type: "coreIs"; state: CoreState }

export const NO_ANSWERS: AnswerView[] = []

/** The most characters a question may have. The protocol's own limit, which a test holds this to. */
export const MOST_QUESTION_CHARACTERS = 2_000

/** How many answers the app asked for are held, and how many it did not: the oldest of each go first. */
const MOST_SHOWN = 100
const MOST_HEARD = 20

function running({ state }: AnswerView): boolean {
  return state === "retrieving" || state === "generating"
}

/** Whether a core in this state has lost its process, and with it whatever it was working out. */
function processGone(state: CoreState): boolean {
  switch (state) {
    case "restarting":
    case "failed":
    case "stopped":
      return true
    // A core that is starting can be one whose connection was lost: it works on, and is asked once it is ready.
    case "starting":
    case "ready":
      return false
  }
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
    aboutScreen: false,
    state: "retrieving",
    reason: null,
    error: null,
    lines: [],
    sources: [],
    legs: null,
    verdict: null,
    stored: false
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
      // A line is the model's, so the search is over: a window that was made since was not told that it is.
      return running(answer) ? { ...answer, state: "generating", lines: [...answer.lines, params.line] } : answer
    case "answer.citations": {
      const told = params.citations.map(({ n, chunkId, source, title, url, ts }): AnswerSource => ({
        n,
        chunkId,
        source,
        title,
        ts,
        linked: url !== null
      }))
      const numbers = new Set(told.map(({ n }) => n))
      return { ...answer, sources: [...answer.sources.filter(({ n }) => !numbers.has(n)), ...told].sort((a, b) => a.n - b.n) }
    }
    case "answer.done":
      return { ...answer, state: params.outcome, reason: params.reason ?? null, error: params.error ?? null, legs: params.legs }
  }
}

/** What is stored is what the answer came to: its lines and its sources take the place of what was heard as it ran. */
function read(answer: AnswerView, stored: StoredAnswer): AnswerView {
  const { question, state, reason, error, lines, citations, verdict } = stored
  if (state === "running") return { ...answer, question }
  // Lines that are gone went with a source that was deleted, which can be any of these: what was told of them goes too.
  const known = lines.length === 0 ? [] : answer.sources
  const sources = citations.map(({ n, chunkId, source }): AnswerSource => {
    // What the core told of the same piece as the answer ran is kept: its store names the piece and its kind alone.
    const told = known.find((kept) => kept.n === n && kept.chunkId === chunkId)
    return told ?? { n, chunkId, source, title: null, ts: null, linked: null }
  })
  return { ...answer, question, state, reason, error, lines, sources, verdict, stored: true }
}

/** Changes an answer that is held, and nothing when it is not: what is said of one this window let go of is dropped. */
function amended(answers: AnswerView[], answerId: string, change: (answer: AnswerView) => AnswerView): AnswerView[] {
  return answers.map((answer) => (answer.answerId === answerId ? change(answer) : answer))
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
    case "asked": {
      const { answerId, question, aboutScreen } = action
      return changed(answers, answerId, (answer) => ({ ...answer, shown: true, question: question ?? answer.question, aboutScreen }))
    }
    case "said":
      return changed(answers, action.said.params.answerId, (answer) => said(answer, action.said))
    case "read":
      return changed(answers, action.answer.answerId, (answer) => read(answer, action.answer))
    case "described":
      return amended(answers, action.answerId, (answer) => ({
        ...answer,
        sources: answer.sources.map((source) => (source.chunkId === action.chunkId ? { ...source, ...action.facts } : source))
      }))
    case "judged":
      return amended(answers, action.answerId, (answer) => ({ ...answer, verdict: action.verdict }))
    case "coreIs":
      if (!processGone(action.state)) return answers
      // The next core to start ends them the same way, as answers it found unfinished, and is asked what it has of them.
      return answers.map((answer) => (running(answer) ? { ...answer, state: "failed", error: "interrupted" } : answer))
  }
}

/** The answers a window shows: the ones the app asked for whose question is known, in the order they were asked. */
export function shownAnswers(answers: AnswerView[]): AnswerView[] {
  return answers.filter(({ shown, question }) => shown && question !== null)
}

/**
 * The ids of the answers the app asked for that this window does not hold as the core has stored them: one that still
 * runs, one whose end was heard and not yet read, and one that went with its core.
 */
export function unsettled(answers: AnswerView[]): string[] {
  return answers.filter((answer) => answer.shown && !answer.stored).map(({ answerId }) => answerId)
}

/**
 * The ids of the answers the app asked for that are held as stored and show what a source said: a line, or what a source
 * is. The core takes that from an answer when the source is deleted, and names no answer as it does: each is asked for.
 */
export function erasable(answers: AnswerView[]): string[] {
  const ofASource = ({ lines, sources }: AnswerView): boolean => lines.length > 0 || sources.some(({ title }) => title !== null)
  return answers.filter((answer) => answer.shown && answer.stored && ofASource(answer)).map(({ answerId }) => answerId)
}
