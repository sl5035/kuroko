import { ANSWER_LINE_REASON_SCHEMA, NO_QUESTION_HEARD, RpcError } from "@kuroko/protocol"
import type { EmbedQueries, Retrieval } from "../index/types"
import type { MeetingBrief } from "../ledger/brief"
import type { Budget } from "../models/budget"
import { ProviderError, type LlmImage } from "../models/types"
import { errorFields, type LogFields } from "../platform/logger"
import { newId, type Random } from "../platform/random"
import {
  finishAnswer,
  followUpsSince,
  insertAnswer,
  startFollowUp,
  type AnswerCitation,
  type AnswerOutcome,
  type AnswerTimings,
  type AnswerTrigger,
  type LineCheck,
  type LineCheckState,
  type TrailStep
} from "../store/answers"
import type { Visibility } from "../store/events"
import { readMeeting } from "../store/meetings"
import type { BudgetClass } from "../store/modelCalls"
import { CODE_CHECK } from "./checkLine"
import { CLAIM_UNAVAILABLE } from "./claimCheck"
import { runCodePath, type CodeSearch } from "./codePath"
import { lineBefore, readConversation, searchQuery } from "./conversation"
import type { EvidencePack } from "./evidence"
import {
  answerFrom,
  newProgress,
  runFastPath,
  sentObjects,
  type AbstainReason,
  type FastPathEnding,
  type FastPathProgress,
  type FastPathRequest,
  type FastPathSeams,
  type HandedLine,
  type LineReason,
  type LineState,
  type SettledLine
} from "./fastPath"
import { lineOf, type LineKind, type ReplyLine } from "./parse"
import { CHECK_PROMPT } from "./prompts/check"
import { CODE_NOTE_VERSION, CODE_PROMPT } from "./prompts/code"
import { FAST_PROMPT } from "./prompts/fast"
import { SLOW_PROMPT } from "./prompts/slow"
import { codeMayFollow, FOLLOW_UP_ROLES, FOLLOW_UP_WINDOW_MS, followUpDue, followUpStart } from "./route"
import { newSlowProgress, runSlowPath, type SlowPathHooks, type SlowPathProgress } from "./slowPath"

/** What a client can show for an answer that failed: the first three are the model provider's doing, the last is the core's own. */
export type FailureCode = "not_configured" | "rate_limited" | "provider_error" | "internal"

/** A question to answer. It names its words, the meeting to take them from, or both. */
export interface AskRequest {
  /** Left out, the question is the last thing the other side said in the meeting. */
  question?: string
  /** The user's screen, when the question is about it. */
  image?: LlmImage
  /** `typed` for words the user typed. Any other with words is a line the core took from the meeting, asked again. */
  trigger: AnswerTrigger
  /** The meeting the question was asked in, if any: its last lines go to the model, and the answer goes when it does. */
  meetingId?: string
}

/** A line of an answer as it is shown. It passed every check in code. */
export interface AnswerLine {
  /** Its place among the lines shown, from 1. */
  n: number
  kind: LineKind
  /** What the line says, without its citation marks. */
  text: string
  /** The numbers of the excerpts it rests on. */
  cites: number[]
  /** Whether it rests on the screen alone: code cannot read the image, so its names and numbers went unchecked. */
  screenOnly: boolean
  /** Whether it cites general knowledge: what the model knows of the world, which no source of the team's holds. */
  general: boolean
  /** Whether it cites what was said in the meeting the question was asked in. */
  meeting: boolean
  /** Where the check of what it claims stands. */
  state: LineState
  /** Why; null while the check is under way. */
  reason: LineReason | null
  /** Whether the check found that its excerpts say it. */
  confirmed: boolean
}

/** An excerpt an answer cites, with what it takes to show it and to open it. */
export interface CitedExcerpt extends AnswerCitation {
  title: string
  url: string | null
  /** When the newest version the excerpt was cut from happened. */
  ts: string
  visibility: Visibility
}

/** The end of an answer: how it ended and why, how long it took, and how each leg of its search ended, or null if the search never did. */
export interface AnswerEnd {
  type: "end"
  answerId: string
  outcome: AnswerOutcome
  reason: AbstainReason | FailureCode | null
  timings: AnswerTimings
  legs: Retrieval["legs"] | null
}

/**
 * What the engine tells of an answer: its stages, a deeper search's steps, each line as it passes, what its check came to, and its end.
 * Before a line that cites an excerpt no line cited yet, it tells every excerpt cited so far, so that its numbers can be shown at once.
 */
export type AnswerEvent =
  | { type: "state"; answerId: string; state: "retrieving"; question: string }
  | { type: "state"; answerId: string; state: "generating" | "following_up" | "checking" }
  | { type: "step"; answerId: string; step: TrailStep }
  | { type: "line"; answerId: string; line: AnswerLine }
  | ({ type: "check"; answerId: string; n: number } & SettledLine)
  | { type: "citations"; answerId: string; citations: CitedExcerpt[] }
  | AnswerEnd

/** Where the engine tells of its answers; the wiring hands it one that passes each event on to whoever follows the answer. */
export type AnswerSink = (event: AnswerEvent) => void

export interface AnswerEngine {
  /**
   * Stores the question as a running answer and returns its id at once. The answer is worked out afterwards, and told to the sink.
   * Throws an RpcError, and stores nothing, for a meeting that does not exist and for a request that holds no question.
   */
  ask(request: AskRequest): string
  /** Stops a running answer, which ends as cancelled before this returns. False when no answer with that id is running. */
  cancel(answerId: string): boolean
  /**
   * Stops every running answer that was asked in the meeting; each ends as cancelled before this returns. For a meeting
   * that is erased: such an answer holds the meeting's lines for its model, and nothing more of them may be sent.
   */
  cancelAskedIn(meetingId: string): void
}

/** What a core hands its engine for deeper searches; without it, no answer follows up. */
export interface FollowUpSeams {
  /** Makes the vectors of a round's queries in one request. */
  embedQueries: EmbedQueries
  /** Whether the model that serves deep answers now can be offered tools: its provider takes them, and its key is set. */
  deepTakesTools(): boolean
  /** Asked for every role a deeper search calls as one falls due: while it holds any, the search does not start. */
  budget: Pick<Budget, "standing">
  /** The code of the repositories the user reads; without it, no question is handed on to a search of code. */
  code?: CodeSearch
}

export interface AnswerEngineOptions extends FastPathSeams {
  random: Random
  sink: AnswerSink
  /** Where the newest words heard in the meeting in session end, in milliseconds into it, stored or not; undefined for another meeting. */
  saidTo(meetingId: string): number | undefined
  /** The brief of the meeting in session while it has one; undefined for any other meeting. */
  briefFor(meetingId: string): MeetingBrief | undefined
  followUp?: FollowUpSeams
}

interface Run {
  trigger: AnswerTrigger
  /** The meeting the answer was asked in, if any. */
  meetingId: string | undefined
  /** `clock.monotonic()` when the question was asked. */
  startedAt: number
  /** When the question was asked, as `answer.asked_at` holds it. */
  askedAt: string
  controller: AbortController
  progress: FastPathProgress
  /** What its deeper search has done, once one started for it. */
  slow?: SlowPathProgress
  /** The lines handed on so far, each as its check stands. */
  lines: HandedLine[]
  /** How many excerpts the sink has been told of. */
  citationsTold: number
  firstLineMs: number | null
  firstConfirmedMs: number | null
}

interface Ending {
  state: AnswerOutcome
  reason: AbstainReason | FailureCode | null
}

/** A request as it is answered: the question it came to, and what its meeting adds to the search and for the model. */
type Understood = Omit<FastPathRequest, "answerId" | "askedAt" | "budget" | "signal">

const SCOPE = "answer"
/** Who an answer's calls are for, by what started it: the user, or Kuroko by itself. A new trigger must be named here. */
const TRIGGER_BUDGET: Readonly<Record<AnswerTrigger, BudgetClass>> = {
  typed: "asked",
  manual: "asked",
  auto: "unprompted",
  suggested: "unprompted"
}

/** Builds the engine of a core. Every answer it starts ends in a stored final state, whatever the search or the model does. */
export function createAnswerEngine(options: AnswerEngineOptions): AnswerEngine {
  const { db, clock, random, logger, sink, followUp } = options
  const runs = new Map<string, Run>()
  /** The answer whose deeper search is under way: one at a time. */
  let followingUp: string | undefined

  /** Ends a running answer: stores how it ended, logs how long it took, and tells the sink. One that has ended is left alone. */
  function settle(answerId: string, run: Run, { state, reason }: Ending): void {
    if (!runs.delete(answerId)) return
    if (followingUp === answerId) followingUp = undefined
    const { progress, lines, slow } = run
    const endedAt = clock.monotonic()
    const timings: AnswerTimings = {
      retrievalMs: progress.retrievalMs,
      firstTextMs: progress.firstTextMs,
      firstLineMs: run.firstLineMs,
      // A confirmed line that went with its headline was taken back: the time is told only where a line ended confirmed.
      firstConfirmedMs: lines.some((line) => line.state === "confirmed") ? run.firstConfirmedMs : null,
      totalMs: Math.round(endedAt - run.startedAt)
    }
    const { text, checks, citations } = keptLines(lines, progress.pack)
    // The checks that are still under way are of no use to an answer that has ended.
    run.controller.abort()
    try {
      finishAnswer(db, answerId, {
        state,
        reason,
        text,
        lines: checks,
        trail: slow?.trail,
        // A line that code composed was put to no checker: an answer of nothing else was checked under no instructions.
        checkVersion: lines.some((line) => line.reason !== "record") ? checkVersionOf(progress) : null,
        timings,
        citations,
        objects: sentObjects(progress)
      })
      logger.info(SCOPE, "timing", {
        answerId,
        trigger: run.trigger,
        outcome: state,
        reason,
        factsMs: progress.factsMs,
        ...timings,
        ...counts(run, checks ?? []),
        ...followUpCounts(slow, endedAt)
      })
    } finally {
      // No line is left as checking: one whose check the end cut short is told as it is kept, as one nothing checked.
      for (const line of lines) if (line.state === "checking") sink({ type: "check", answerId, n: line.n, ...CLAIM_UNAVAILABLE })
      // Whoever follows the answer hears of its end even when the end could not be stored.
      sink({ type: "end", answerId, outcome: state, reason, timings, legs: progress.legs })
    }
  }

  async function work(answerId: string, asked: Understood, run: Run): Promise<void> {
    // The caller has the id before anything is told of the answer, and the search does not run inside the caller's own call.
    await clock.turn()
    if (!runs.has(answerId)) return
    // Nothing is told of an answer once it has ended, also when it is the sink itself that cancels it as it is told something.
    const hooks: SlowPathHooks = {
      state(state) {
        if (!runs.has(answerId)) return
        // The first thing told of an answer names its question: whoever follows one that was taken from a meeting never typed it.
        sink(state === "retrieving" ? { type: "state", answerId, state, question: asked.question } : { type: "state", answerId, state })
      },
      line(line) {
        if (!runs.has(answerId)) return
        const citations = citedExcerpts([...run.lines, line], run.progress.pack)
        if (citations.length > run.citationsTold) {
          run.citationsTold = citations.length
          sink({ type: "citations", answerId, citations })
          if (!runs.has(answerId)) return
        }
        run.lines.push(line)
        const sinceAsked = Math.round(clock.monotonic() - run.startedAt)
        run.firstLineMs ??= sinceAsked
        // A line can be handed on confirmed behind lines that were not: the time is this line's own, not the first line's.
        if (line.state === "confirmed") run.firstConfirmedMs ??= sinceAsked
        sink({ type: "line", answerId, line: shown(line) })
      },
      settled(n, { state, reason }) {
        if (!runs.has(answerId)) return
        run.lines = run.lines.map((line) => (line.n === n ? { ...line, state, reason } : line))
        if (state === "confirmed") run.firstConfirmedMs ??= Math.round(clock.monotonic() - run.startedAt)
        sink({ type: "check", answerId, n, state, reason })
      },
      step(step) {
        if (!runs.has(answerId)) return
        sink({ type: "step", answerId, step })
      }
    }
    const request: FastPathRequest = {
      answerId,
      ...asked,
      askedAt: run.askedAt,
      budget: TRIGGER_BUDGET[run.trigger],
      signal: run.controller.signal
    }
    let ending: Ending
    try {
      const fast = await runFastPath(options, request, run.progress, hooks)
      ending = run.progress.needsCode ? await searchedCode(request, run, hooks, fast) : await followedUp(request, run, hooks, fast)
    } catch (err) {
      // A cancelled answer has ended already, and what its unwinding throws is the cancellation itself.
      if (!runs.has(answerId)) return
      const reason = failureCodeOf(err)
      logger.warn(SCOPE, "failed", { answerId, reason, ...errorFields(err) })
      ending = { state: "failed", reason }
    }
    settle(answerId, run, ending)
  }

  /**
   * The ending of the deeper search that follows the fast path's, where one is due and may start now. Where its model cannot be
   * offered tools the answer says so; otherwise the fast path's ending stands. Throws what the deeper search throws.
   */
  async function followedUp(request: FastPathRequest, run: Run, hooks: SlowPathHooks, ending: FastPathEnding): Promise<FastPathEnding> {
    const { answerId } = request
    // An answer can be cancelled while its fast path waits for a check, which then ends as if nothing had happened.
    if (followUp === undefined || !runs.has(answerId)) return ending
    if (!followUpDue({ ending, trigger: run.trigger, linesShown: run.lines.length, image: request.image !== undefined })) return ending
    const now = clock.now()
    const start = followUpStart({
      takesTools: followUp.deepTakesTools(),
      oneRunning: followingUp !== undefined,
      capHolds: FOLLOW_UP_ROLES.some((role) => followUp.budget.standing(role).paused !== null),
      startedInLast24Hours: followUpsSince(db, new Date(now - FOLLOW_UP_WINDOW_MS).toISOString())
    })
    if (start === "unavailable") return { state: "not_recorded", reason: "deep_unavailable" }
    if (start === "not_now") return ending
    startFollowUp(db, answerId, { at: new Date(now).toISOString(), version: SLOW_PROMPT.version })
    followingUp = answerId
    run.slow = newSlowProgress(clock.monotonic())
    sink({ type: "state", answerId, state: "following_up" })
    // Whoever was told can have cancelled the answer as it was told: nothing is then sent for it.
    request.signal.throwIfAborted()
    // Every call of a deeper search is Kuroko's own, its lines' checks and its rounds' embedding among them: it starts by itself.
    const unprompted: FastPathRequest = { ...request, budget: "unprompted" }
    return runSlowPath({ ...options, embedQueries: followUp.embedQueries }, unprompted, run.progress, run.slow, hooks)
  }

  /** The names of the repositories whose code can be searched for a question; undefined where it cannot be handed on to such a search. */
  function searchableCode(trigger: AnswerTrigger, image: LlmImage | undefined): string[] | undefined {
    if (followUp?.code === undefined || !codeMayFollow({ trigger, image: image !== undefined }) || !followUp.deepTakesTools())
      return undefined
    const names = followUp.code.copies().map(({ name }) => name)
    return names.length === 0 ? undefined : names
  }

  /**
   * The ending of the search of the code the fast path's model handed the question on to, or of the excerpts once the code did not answer.
   * It is work the user asked for: neither the number of deeper searches a day nor the cap on what Kuroko spends by itself holds it.
   */
  async function searchedCode(request: FastPathRequest, run: Run, hooks: SlowPathHooks, ending: FastPathEnding): Promise<FastPathEnding> {
    const { answerId, code, signal } = request
    // Between the question and its handing on, the last copy can have gone with its account, its repository or the setting.
    if (followUp?.code === undefined || code === undefined || followUp.code.copies().length === 0 || !runs.has(answerId)) return ending
    startFollowUp(db, answerId, { at: null, version: CODE_PROMPT.version })
    run.slow = newSlowProgress(clock.monotonic())
    sink({ type: "state", answerId, state: "following_up" })
    // Whoever was told can have cancelled the answer as it was told: nothing is then sent for it.
    signal.throwIfAborted()
    const { pack } = run.progress
    const searched = await runCodePath(options, followUp.code, request, run.progress, run.slow, hooks)
    // What the code does not hold can stand in the excerpts, which the model set aside for it: they are asked once more.
    if (pack === null || searched.state !== "not_recorded" || run.lines.length > 0) return searched
    run.progress.pack = pack
    const answered = await answerFrom(options, { ...request, codeSearched: true }, pack, run.progress, hooks)
    return answered.state === "not_recorded" ? searched : answered
  }

  function cancel(answerId: string): boolean {
    const run = runs.get(answerId)
    if (run === undefined) return false
    run.controller.abort()
    settle(answerId, run, { state: "cancelled", reason: null })
    return true
  }

  return {
    ask(request) {
      const startedAt = clock.monotonic()
      const code = searchableCode(request.trigger, request.image)
      const asked: Understood = { ...understood(options, request), ...(code === undefined ? {} : { code }) }
      const answerId = newId(clock, random)
      const askedAt = new Date(clock.now()).toISOString()
      insertAnswer(db, {
        id: answerId,
        meetingId: request.meetingId ?? null,
        askedAt,
        trigger: request.trigger,
        question: asked.question,
        promptVersion: code === undefined ? FAST_PROMPT.version : `${FAST_PROMPT.version}+${CODE_NOTE_VERSION}`
      })
      const run: Run = {
        trigger: request.trigger,
        meetingId: request.meetingId,
        startedAt,
        askedAt,
        controller: new AbortController(),
        progress: newProgress(),
        lines: [],
        citationsTold: 0,
        firstLineMs: null,
        firstConfirmedMs: null
      }
      runs.set(answerId, run)
      // The isolation boundary: whatever the end of an answer throws is logged by name, and the core goes on serving.
      void work(answerId, asked, run).catch((err: unknown) => logger.error(SCOPE, "run_failed", { answerId, ...errorFields(err) }))
      return answerId
    },
    cancel,
    cancelAskedIn(meetingId) {
      for (const [answerId, run] of [...runs]) if (run.meetingId === meetingId) cancel(answerId)
    }
  }
}

/**
 * What a request asks, read once, as it is asked: the conversation the question was put in is the one it is answered with.
 * Throws the RpcError to refuse the request with.
 */
function understood({ db, saidTo, briefFor }: AnswerEngineOptions, { question, meetingId, image, trigger }: AskRequest): Understood {
  if (meetingId === undefined) {
    if (question === undefined) throw new RpcError("invalid_params", "a request holds neither a question nor a meeting to take one from")
    return { question, image }
  }
  if (readMeeting(db, meetingId) === undefined) throw new RpcError("not_found", "no meeting has that id")
  // A meeting in session has heard words that are no line yet: the two minutes count back from those, as they will once they are stored.
  const { text, theirs } = readConversation(db, meetingId, saidTo(meetingId))
  // The channel is the speaker: a question nobody typed is the last thing the other side said, and never a line of the user's own.
  const taken = question ?? theirs.at(-1)
  if (taken === undefined) {
    throw new RpcError("invalid_params", "the other side said nothing in the meeting's last two minutes to take as the question", {
      messageKey: NO_QUESTION_HEARD
    })
  }
  // A question nobody typed is a line of theirs, also when it comes in words: it is then one that is asked again.
  const before = lineBefore(theirs, taken, trigger === "typed")
  const brief = briefFor(meetingId)
  return {
    question: taken,
    query: searchQuery(taken, before),
    conversation: text,
    ...(brief === undefined ? {} : { brief }),
    meetingId,
    image
  }
}

/** The code for what kept an answer from being worked out. Only a failure of the provider is told as one. */
export function failureCodeOf(err: unknown): FailureCode {
  // What the model runner throws when no key is set for the provider that serves the role.
  if (err instanceof RpcError && err.code === "not_configured") return "not_configured"
  if (!(err instanceof ProviderError)) return "internal"
  // A key the provider refuses is as good as none: the user has to set one that works.
  if (err.failure === "auth") return "not_configured"
  return err.failure === "rate_limited" ? "rate_limited" : "provider_error"
}

/** The version of the instructions the lines of an answer were checked under: a line on code is checked under its own. */
function checkVersionOf({ code }: FastPathProgress): string {
  return code.length > 0 ? CODE_CHECK.prompt.version : CHECK_PROMPT.version
}

/** What an answer that ends now keeps of the lines it handed on: the text of those that stand, each one's check, and what they cite. */
export function keptLines(
  lines: readonly HandedLine[],
  pack: EvidencePack | null
): { text: string | null; checks: LineCheck[] | null; citations: CitedExcerpt[] } {
  // A withdrawn line keeps its number and its state, and nothing of what it said or cited.
  const standing = lines.filter((line) => line.state !== "withdrawn")
  return {
    text: standing.length === 0 ? null : standing.map(written).join("\n"),
    checks: lines.length === 0 ? null : lines.map(kept),
    citations: citedExcerpts(standing, pack)
  }
}

/** The excerpts the lines cite, in the order of their numbers. Each points at the object its chunk begins with. */
function citedExcerpts(lines: readonly ReplyLine[], pack: EvidencePack | null): CitedExcerpt[] {
  const cited = new Set(lines.flatMap((line) => line.excerpts))
  const excerpts = pack?.excerpts.filter((excerpt) => cited.has(excerpt.n)) ?? []
  return excerpts.map(({ n, chunk }) => {
    const { id: chunkId, source, title, url, ts, visibility } = chunk
    const [first] = chunk.spans
    return { n, chunkId, source, objectId: first?.objectId ?? null, eventSeq: first?.eventSeq ?? null, title, url, ts, visibility }
  })
}

/**
 * The lines of an answer as they were shown, read back from the text it is stored as and from what is kept of each line's
 * check. A side of a conflict comes back as a bullet, and a withdrawn line under its number, with no text.
 */
export function shownLines(text: string | null, checks: readonly LineCheck[] | null): AnswerLine[] {
  const written = text === null ? [] : text.split("\n").map((line) => lineOf(line, line.startsWith("- ") ? "bullet" : "headline"))
  // An answer stored before lines were checked: each line by its place, as one nothing checked.
  if (checks === null) return written.map((line, index) => shown({ ...line, n: index + 1, ...CLAIM_UNAVAILABLE }))
  // The text holds the lines that stand, in the order of their numbers: the store writes both together.
  const standing = written[Symbol.iterator]()
  return checks.flatMap(({ n, kind, state, reason }): AnswerLine[] => {
    const settled = { n, state, reason: ANSWER_LINE_REASON_SCHEMA.parse(reason) }
    if (state === "withdrawn")
      return [{ ...settled, kind, text: "", cites: [], screenOnly: false, general: false, meeting: false, confirmed: false }]
    const line = standing.next()
    return line.done === true ? [] : [shown({ ...line.value, ...settled })]
  })
}

function shown({ n, kind, text, excerpts, screen, general, meeting, state, reason }: HandedLine): AnswerLine {
  const screenOnly = screen && excerpts.length === 0 && !general && !meeting
  return { n, kind, text, cites: excerpts, screenOnly, general, meeting, state, reason, confirmed: state === "confirmed" }
}

/**
 * What is kept of a line's check, a side of a conflict as the bullet it is written as. A check still under way when its
 * answer ends is cut short: its line is kept as one nothing checked.
 */
function kept({ n, kind, state, reason }: HandedLine): LineCheck {
  const settled = state === "checking" || reason === null ? CLAIM_UNAVAILABLE : { state, reason }
  return { n, kind: kind === "headline" ? "headline" : "bullet", ...settled }
}

/** A line as it is stored: in the shape the model was asked for, so that what was shown can be read back with what it cites. */
function written({ kind, text, excerpts, screen, general, meeting }: ReplyLine): string {
  const marks = `${excerpts.map((n) => `[E${n}]`).join("")}${screen ? "[S]" : ""}${meeting ? "[M]" : ""}${general ? "[G]" : ""}`
  return `${kind === "headline" ? "" : "- "}${text} ${marks}`
}

/**
 * What the timing line says of a run beside its timings: counts and the legs' statuses, and nothing of what was asked or said.
 * The lines are counted by their checks as they are kept: one whose check the end cut short is among those not confirmed.
 */
function counts({ progress }: Run, checks: readonly LineCheck[]): LogFields {
  const { legs, hits, stale, rankMs, fill, pack, dropped, droppedStale, droppedHeld, droppedWithdrawn } = progress
  const inState = (state: LineCheckState): number => checks.filter((line) => line.state === state).length
  return {
    exact: legs?.exact ?? null,
    keyword: legs?.keyword ?? null,
    vector: legs?.vector ?? null,
    hits,
    stale,
    rankMs,
    fillMs: fill?.ms ?? null,
    opened: fill?.opened ?? null,
    shown: fill?.shown ?? null,
    filledChars: fill?.chars ?? null,
    excerpts: pack?.excerpts.length ?? 0,
    lines: checks.length,
    confirmed: inState("confirmed"),
    notConfirmed: inState("not_confirmed"),
    withdrawn: inState("withdrawn"),
    // Of the lines not confirmed, those that no verdict was held to: the check came late, failed or was never made.
    unavailable: checks.filter((line) => line.reason === "unavailable").length,
    droppedCitation: dropped.citation,
    droppedNumber: dropped.number,
    droppedName: dropped.name,
    droppedLink: dropped.link,
    droppedStale,
    droppedHeld,
    droppedWithdrawn
  }
}

/** What the timing line says of a deeper search: what it did, and its time from its start to the answer's end; null where none ran. */
function followUpCounts(slow: SlowPathProgress | undefined, endedAt: number): LogFields {
  return {
    rounds: slow?.rounds ?? null,
    toolCalls: slow?.trail.length ?? null,
    refusedCalls: slow?.refusedCalls ?? null,
    deepInputTokens: slow?.inputTokens ?? null,
    deepOutputTokens: slow?.outputTokens ?? null,
    deepStale: slow?.stale ?? null,
    followUpMs: slow === undefined ? null : Math.round(endedAt - slow.startedAt)
  }
}
