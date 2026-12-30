import type { EventParams, MethodResult } from "@kuroko/protocol"
import type { CoreEvent } from "@shared/ipc"
import type { CoreState } from "@shared/types"

export type AnswerLine = EventParams<"answer.line">["line"]
type AnswerEnd = EventParams<"answer.done">
type StoredAnswer = MethodResult<"answer.get">
type LineCheck = Pick<EventParams<"answer.check">, "state" | "reason">

/** What the core says of an answer as it works one out. */
export type AnswerEvent = Extract<
  CoreEvent,
  { event: "answer.state" | "answer.step" | "answer.line" | "answer.check" | "answer.citations" | "answer.done" }
>

const ANSWER_EVENTS: ReadonlySet<CoreEvent["event"]> = new Set<AnswerEvent["event"]>([
  "answer.state",
  "answer.step",
  "answer.line",
  "answer.check",
  "answer.citations",
  "answer.done"
])

/** Whether an event of the core's is said of an answer as it is worked out: a window takes up each of those. */
export function isAnswerEvent(said: CoreEvent): said is AnswerEvent {
  return ANSWER_EVENTS.has(said.event)
}

export type AnswerVerdict = NonNullable<StoredAnswer["verdict"]>

/** What the core says a cited piece of text is, as much of it as a window keeps: its address stays with the shell. */
export type SourceFacts = Pick<AnswerSource, "title" | "ts" | "linked" | "visibility">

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
  /** Where it was said: a private channel and a direct message are marked; null while the core has not said. */
  visibility: "public" | "private" | "dm" | null
}

/** An answer as a window holds it: what the core said of it as it was worked out, or what the core has stored of it. */
export interface AnswerView {
  answerId: string
  /** Whether the app asked for it. The core tells of every answer it works out, another client's too. */
  shown: boolean
  /**
   * What was asked, or null until the core has said: the shell put the question, an earlier window did, or the core
   * took it from a meeting.
   */
  question: string | null
  /** Whether a picture of the screen went with the question, as far as this window knows: asked again, one goes again. */
  aboutScreen: boolean
  /** Whether the core took the question from what the other side said in a meeting, as far as this window knows. */
  heard: boolean
  /** Where it stands: the search runs, the model is awaited, a deeper search runs, the checks of its lines are, or how it ended. */
  state: "retrieving" | "generating" | "following_up" | "checking" | AnswerEnd["outcome"]
  /** Why nothing is recorded, for an answer that ended so. */
  reason: StoredAnswer["reason"]
  /** What failed, for an answer that failed. */
  error: StoredAnswer["error"]
  /**
   * The lines that passed the core's checks in code, in the order they came, each with where the check of its claim
   * stands. One that was withdrawn keeps its place and none of its text. Nothing else of a model's reply is ever here.
   */
  lines: AnswerLine[]
  sources: AnswerSource[]
  /**
   * The steps of its deeper search, in the order they ran: those heard while it ran, then the ones the core stored. None
   * for an answer that did not follow up, and none once its text is erased.
   */
  trail: EventParams<"answer.step">["step"][]
  /** How each leg of its search ended. Only the end of an answer says so: null for one this window did not hear end. */
  legs: AnswerEnd["legs"]
  /** What the user made of it, or null until they say. */
  verdict: StoredAnswer["verdict"]
  /** Whether this is the answer as the core has stored it. One that is not is asked for when its end is heard. */
  stored: boolean
  /** Whether the core has it no more: it went with the meeting it was asked in, and nothing of it is held but its place. */
  gone: boolean
}

export type AnswerAction =
  /** The answers the shell says the app asked for in this run, oldest first. */
  | { type: "listed"; ids: string[] }
  /**
   * The core took a question: this window's, with its words, the shell's own, whose words the core is asked for, or
   * the one the core was left to take from a meeting (`heard`), which it names as it begins the answer.
   */
  | { type: "asked"; answerId: string; question: string | null; aboutScreen: boolean; heard: boolean }
  | { type: "said"; said: AnswerEvent }
  /** An answer as the core has it stored. */
  | { type: "read"; answer: StoredAnswer }
  /** The core has no answer with this id any more: it went with the meeting it was asked in. */
  | { type: "gone"; answerId: string }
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
  return state === "retrieving" || state === "generating" || state === "following_up" || state === "checking"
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

/** An answer of which nothing is known yet but its id. */
function unknown(answerId: string): AnswerView {
  return {
    answerId,
    shown: false,
    question: null,
    aboutScreen: false,
    heard: false,
    state: "retrieving",
    reason: null,
    error: null,
    lines: [],
    sources: [],
    trail: [],
    legs: null,
    verdict: null,
    stored: false,
    gone: false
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
  const all = [...answers, change(unknown(answerId))]
  const kept = new Set([...latest(all, true, MOST_SHOWN), ...latest(all, false, MOST_HEARD)])
  return all.filter((answer) => kept.has(answer))
}

/** A line as its check left it. One that was withdrawn keeps its number and its kind, and nothing of what it said. */
function checked(line: AnswerLine, { state, reason }: LineCheck): AnswerLine {
  const kept = state === "withdrawn" ? { text: "", citations: [], screenOnly: false, general: false, meeting: false } : {}
  return { ...line, ...kept, state, reason, confirmed: state === "confirmed" }
}

/** A line of an answer that has ended: one whose check this window did not hear the end of counts as not checked. */
function unchecked(line: AnswerLine): AnswerLine {
  return line.state === "checking" ? checked(line, { state: "not_confirmed", reason: "unavailable" }) : line
}

function said(answer: AnswerView, { event, params }: AnswerEvent): AnswerView {
  // What is said of an answer the core has let go of was overtaken: nothing of it is taken up again.
  if (answer.gone) return answer
  switch (event) {
    // Nothing more is said of an answer that has ended, so what comes after its end is a message that was overtaken.
    case "answer.state":
      // The first thing said of an answer names its question: one the core took from a meeting is known from there.
      return running(answer) ? { ...answer, state: params.state, question: params.question ?? answer.question } : answer
    case "answer.step":
      // A window that was made since hears the steps from then on: the ones before come with what is stored at the end.
      return running(answer) ? { ...answer, trail: [...answer.trail, params.step] } : answer
    case "answer.line":
      if (!running(answer)) return answer
      // A line ends the search, whoever wrote it: a window that was made since was not told that it is. One that comes
      // while the answer waits for its checks was held back for one, and leaves the answer waiting.
      return { ...answer, state: answer.state === "checking" ? "checking" : "generating", lines: [...answer.lines, params.line] }
    case "answer.check":
      // Said of a line this window was told, while its answer runs: a window that was made since holds no such line.
      if (!running(answer)) return answer
      return { ...answer, lines: answer.lines.map((line) => (line.n === params.n ? checked(line, params) : line)) }
    case "answer.citations": {
      const told = params.citations.map(({ n, chunkId, source, title, url, ts, visibility }): AnswerSource => ({
        n,
        chunkId,
        source,
        title,
        ts,
        linked: url !== null,
        visibility
      }))
      const numbers = new Set(told.map(({ n }) => n))
      return { ...answer, sources: [...answer.sources.filter(({ n }) => !numbers.has(n)), ...told].sort((a, b) => a.n - b.n) }
    }
    case "answer.done": {
      const { outcome, reason = null, error = null, legs } = params
      return { ...answer, state: outcome, reason, error, legs, lines: answer.lines.map(unchecked) }
    }
  }
}

/** What is stored is what the answer came to: its lines, its sources and its steps take the place of what was heard as it ran. */
function read(answer: AnswerView, stored: StoredAnswer): AnswerView {
  const { question, state, reason, error, lines, citations, verdict, trail } = stored
  if (answer.gone) return answer
  if (state === "running") return { ...answer, question }
  // Lines that are gone went with a source that was deleted, which can be any of these: what was told of them goes too.
  const known = lines.length === 0 ? [] : answer.sources
  const sources = citations.map(({ n, chunkId, source }): AnswerSource => {
    // What the core told of the same piece as the answer ran is kept: its store names the piece and its kind alone.
    const told = known.find((kept) => kept.n === n && kept.chunkId === chunkId)
    return told ?? { n, chunkId, source, title: null, ts: null, linked: null, visibility: null }
  })
  return { ...answer, question, state, reason, error, lines, sources, trail, verdict, stored: true }
}

/** Changes an answer that is held, and nothing when it is not: what is said of one this window let go of is dropped. */
function amended(answers: AnswerView[], answerId: string, change: (answer: AnswerView) => AnswerView): AnswerView[] {
  return answers.map((answer) => (answer.answerId === answerId ? change(answer) : answer))
}

/**
 * Whether the core is asked what a source of an answer is, and what it says kept: only of an answer that has a line.
 * The core names an answer as it loses its lines and never after, so nothing would take a title back from one without.
 */
export function namesSources({ lines }: Pick<AnswerView, "lines">): boolean {
  return lines.length > 0
}

/** What a window keeps of what `search.open` says a cited piece is: whether it has an address, and not the address. */
export function openedFacts({ title, ts, url, visibility }: MethodResult<"search.open">): SourceFacts {
  return { title, ts, linked: url !== null, visibility }
}

/**
 * The sources an answer shows. Once a line of it was withdrawn they are the ones a line that stands cites: the core
 * tells an answer's sources once, and what only a withdrawn line rested on is no source of what is left.
 */
export function standingSources({ lines, sources }: Pick<AnswerView, "lines" | "sources">): AnswerSource[] {
  if (!lines.some(({ state }) => state === "withdrawn")) return sources
  return sources.filter(({ n }) => lines.some(({ citations }) => citations.includes(n)))
}

/** The most sources whose rows are all shown at once, and how many rows a longer list shows until the rest is asked for. */
const MOST_ROWS = 6
const FIRST_ROWS = 5

/** The sources whose rows are shown: of a long list the first few, with the one a line's number opened, until `all` are asked for. */
export function sourceRows(sources: AnswerSource[], open: number | null, all: boolean): AnswerSource[] {
  return all || sources.length <= MOST_ROWS ? sources : sources.filter(({ n }, i) => i < FIRST_ROWS || n === open)
}

/** The most steps of a search that have a row at once. */
const MOST_STEPS = 3

/** The steps of a search that have a row: of a long search the newest until the answer has begun, then none until `all` are asked for. */
export function trailRows(trail: AnswerView["trail"], { begun, all }: { begun: boolean; all: boolean }): AnswerView["trail"] {
  if (all || trail.length <= MOST_STEPS) return trail
  return begun ? [] : trail.slice(-MOST_STEPS)
}

/** The sentence whose check is told for a whole opening: one that is not confirmed, or else one that is being checked, or else any. */
export function openingCheck(opening: readonly AnswerLine[]): AnswerLine | undefined {
  return opening.find(({ state }) => state === "not_confirmed") ?? opening.find(({ state }) => state === "checking") ?? opening[0]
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
      const { answerId, question, aboutScreen, heard } = action
      const taken = (answer: AnswerView): AnswerView => ({
        ...answer,
        shown: true,
        question: question ?? answer.question,
        aboutScreen,
        heard
      })
      return changed(answers, answerId, taken)
    }
    case "said":
      return changed(answers, action.said.params.answerId, (answer) => said(answer, action.said))
    case "read":
      return changed(answers, action.answer.answerId, (answer) => read(answer, action.answer))
    case "gone":
      // Its question can be what was said in the meeting, so that goes too: its place is all that is kept, and it has ended.
      return amended(answers, action.answerId, ({ answerId, shown }) => {
        return { ...unknown(answerId), shown, state: "cancelled", stored: true, gone: true }
      })
    case "described":
      return amended(answers, action.answerId, (answer) => {
        // Said of an answer that has lost its lines since it was asked for, it is dropped.
        if (!namesSources(answer)) return answer
        const sources = answer.sources.map((source) => (source.chunkId === action.chunkId ? { ...source, ...action.facts } : source))
        return { ...answer, sources }
      })
    case "judged":
      return amended(answers, action.answerId, (answer) => ({ ...answer, verdict: action.verdict }))
    case "coreIs":
      if (!processGone(action.state)) return answers
      // The next core to start ends them the same way, as answers it found unfinished, and is asked what it has of them.
      return answers.map((answer) => {
        return running(answer) ? { ...answer, state: "failed", error: "interrupted", lines: answer.lines.map(unchecked) } : answer
      })
  }
}

/**
 * The answers a window shows: the ones the app asked for whose question is known, in the order they were asked, and
 * in its place each one the core has let go of.
 */
export function shownAnswers(answers: AnswerView[]): AnswerView[] {
  return answers.filter(({ shown, question, gone }) => shown && (question !== null || gone))
}

/**
 * The ids of the answers the app asked for that this window does not hold as the core has stored them: one that still
 * runs, one whose end was heard and not yet read, and one that went with its core.
 */
export function unsettled(answers: AnswerView[]): string[] {
  return answers.filter((answer) => answer.shown && !answer.stored).map(({ answerId }) => answerId)
}

/**
 * The ids of the answers the app asked for that the core may still have. What the core has stored of one does not stay as
 * it was read: its lines go with a source its model was sent, and the answer itself with the meeting it was asked in.
 */
export function askedFor(answers: AnswerView[]): string[] {
  return answers.filter((answer) => answer.shown && !answer.gone).map(({ answerId }) => answerId)
}
