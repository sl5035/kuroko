import type { EmbedQueries } from "../index/types"
import type { LlmEvent, LlmReplay, LlmToolCall, LlmToolRound, LlmUsage, ModelRunner, RoleRequest } from "../models/types"
import { localDay } from "../platform/clock"
import type { TrailStep } from "../store/answers"
import { readSettings } from "../store/settings"
import { CHECK_NAMES } from "./checks"
import { buildEvidencePack, escapeWrapper } from "./evidence"
import {
  checkedReply,
  erasedSince,
  newProgress,
  sentObjects,
  type CheckedReply,
  type FastPathEnding,
  type FastPathHooks,
  type FastPathProgress,
  type FastPathRequest,
  type FastPathSeams
} from "./fastPath"
import { createReplyReader } from "./parse"
import { fastNotes } from "./prompts/fast"
import { roundNote, SLOW_PROMPT, slowMessage } from "./prompts/slow"
import { createExcerptRegistry, type ExcerptRegistry } from "./registry"
import { supersededOf } from "./superseded"
import { FOLLOW_UP_TOOLS, runRound, StaleExcerptError, type FollowUpTool, type RoundOutcome } from "./tools"

/** Rounds of calls a deeper search runs at most before its answer turn. */
export const MAX_ROUNDS = 3
/** From its start, the time from which a deeper search starts no new round: its next turn is its answer. */
export const NO_NEW_ROUND_FROM_MS = 18_000
/** From its start, the time at which a deeper search is cut, whatever it is doing. */
export const HARD_STOP_MS = 40_000
/** The input its turns may use, by their providers' counts: once they have, nothing more runs or is sent. */
export const MAX_RUN_INPUT_TOKENS = 80_000
/** Room for a turn's reasoning and its calls or its answer. A first value: a run with a real key sizes it. */
export const TURN_OUTPUT_TOKENS = 4_096

export interface SlowPathSeams extends FastPathSeams {
  embedQueries: EmbedQueries
  /** The tools its turns offer; all of them when omitted. */
  tools?: readonly FollowUpTool[]
  /** Whether an excerpt its tools show is marked as stating a value or a decision a later one replaced; it is when omitted. */
  replacedMarks?: boolean
}

/** What a deeper search has done so far. Whoever started it reads this however it ends. */
export interface SlowPathProgress {
  /** Rounds of calls run. */
  rounds: number
  /** Calls answered as not run, those of its answer turn among them. */
  refusedCalls: number
  /** What its turns used, by their providers' counts; a turn that came with none adds nothing. */
  inputTokens: number
  outputTokens: number
  /** Its steps, in the order they ran. */
  trail: TrailStep[]
  /** `clock.monotonic()` as it started. */
  startedAt: number
}

export function newSlowProgress(startedAt: number): SlowPathProgress {
  return { rounds: 0, refusedCalls: 0, inputTokens: 0, outputTokens: 0, trail: [], startedAt }
}

export interface SlowPathHooks extends FastPathHooks {
  /** Told of each step as its call ends. */
  step(step: TrailStep): void
}

type EndStop = Extract<LlmEvent, { type: "end" }>["stop"]

/** A turn that offered calls, as it came: its text, a reply only if the turn ended `complete`, its calls, and its end. */
interface ToolTurn {
  text: string
  calls: LlmToolCall[]
  stop: EndStop | undefined
  replay: LlmReplay | undefined
}

/** A reply read through the checks on counts of its own, which become the answer's once it has ended. */
interface Reading {
  reply: CheckedReply
  counts: FastPathProgress
}

const FAILED: FastPathEnding = { state: "failed", reason: "provider_error" }
const LIMIT_REACHED: FastPathEnding = { state: "not_recorded", reason: "limit_reached" }
const STALE: FastPathEnding = { state: "not_recorded", reason: "source_stale" }

/**
 * Answers a question the fast path could not: from that path's excerpts (`progress.pack`), by at most three rounds of calls
 * its model asks for, then one answer turn, each line through the fast path's checks. Throws what the model or the store throws.
 */
export async function runSlowPath(
  seams: SlowPathSeams,
  request: FastPathRequest,
  progress: FastPathProgress,
  slow: SlowPathProgress,
  hooks: SlowPathHooks
): Promise<FastPathEnding> {
  const { db, clock, logger, runner, retrieve, embedQueries, bringUpToDate, replacedDecisionMarks, tools = FOLLOW_UP_TOOLS } = seams
  const { answerId, meetingId, budget } = request
  const stop = new AbortController()
  const cancelStop = clock.setTimeout(() => stop.abort(), slow.startedAt + HARD_STOP_MS - clock.monotonic())
  // Every turn, round and check of the run ends at the stop as at the answer's own end.
  const signal = AbortSignal.any([request.signal, stop.signal])
  // Escaped once: a question taken from a meeting is the other side's words, and the message and each note carry the same text.
  const question = escapeWrapper(request.question)
  const first = progress.pack ?? buildEvidencePack([])
  const marks = seams.replacedMarks === false ? undefined : supersededOf({ db, bringUpToDate }, replacedDecisionMarks !== false)
  const registry = createExcerptRegistry(first, progress.byMeaning, marks)
  const notes = readSettings(db, logger)["answer.notes"].trim()
  // The user's today, on the Mac's calendar as a search's days are: a day the model works out from it is the one the user means.
  const today = localDay(clock.now(), clock.timeZone())
  // The same instructions, message and tools on every turn, so that each turn reads from the cache what the turns before it wrote.
  const base: RoleRequest = {
    system: SLOW_PROMPT.instructions,
    ...(notes === "" ? {} : { cachedContext: fastNotes(notes) }),
    messages: [{ role: "user", text: slowMessage({ today, evidence: first.text, conversation: request.conversation, question }) }],
    maxOutputTokens: TURN_OUTPUT_TOKENS,
    tools: tools.map(({ definition }) => definition),
    // A turn the runner cut is not sent again behind the run's back, past the times the run keeps to.
    once: true,
    budget,
    signal
  }
  const rounds: LlmToolRound[] = []
  const ran = new Set<string>()
  const onStep = (step: TrailStep): void => {
    slow.trail.push(step)
    hooks.step(step)
  }
  const context = { db, clock, retrieve, registry, answerId, meetingId, budget, signal, embedQueries, onStep, bringUpToDate, tools }
  const asked = { ...request, signal }
  // The one reply the run reads through the checks: that of a turn that answered with no call, or that of the answer turn.
  let reading: Reading | undefined
  // No turn is sent once anything the answer's models were sent is deleted: the answer ends as the fast path's does on a changed source.
  // Asked right before each turn and each round's embedding are sent, with no wait between, so no deletion stored in between rides along.
  const sentWasErased = (): boolean => erasedSince(db, sentObjects(progress), request.askedAt)
  try {
    for (;;) {
      if (sentWasErased()) return STALE
      const offering: RoleRequest = { ...base, ...(rounds.length === 0 ? {} : { toolRounds: [...rounds] }), cacheTurns: true }
      const turn = await toolTurn(runner, offering, answerId, signal, slow)
      if (turn.stop === "complete") {
        hooks.state("generating")
        reading = readingOf(seams, asked, registry, progress, hooks)
        const reader = createReplyReader()
        reading.reply.take([...reader.feed(turn.text), ...reader.end()])
        return await endingAfterChecks(reading.reply, "complete", signal)
      }
      // A turn cut off by its length may have told calls: it never ended, so none of them runs, and nothing could go back with them.
      if (turn.stop !== "tool_calls" || turn.replay === undefined || turn.calls.length === 0) return FAILED
      if (slow.inputTokens >= MAX_RUN_INPUT_TOKENS) return LIMIT_REACHED
      // A round's search words are the model's, written from what it read: a deletion during the turn keeps them from the embedding model.
      if (sentWasErased()) return STALE
      let outcome: RoundOutcome
      try {
        outcome = await runRound(turn.calls, slow.rounds + 1, ran, context)
      } finally {
        // What a round cut short showed is on the read record already: it is among the answer's objects all the same.
        progress.pack = registry.pack()
      }
      slow.rounds += 1
      slow.refusedCalls += outcome.notRun
      const elapsed = clock.monotonic() - slow.startedAt
      const last = slow.rounds >= MAX_ROUNDS || elapsed >= NO_NEW_ROUND_FROM_MS || registry.full() || outcome.fresh === 0
      rounds.push({ replay: turn.replay, results: outcome.results, note: roundNote(question, last ? 0 : MAX_ROUNDS - slow.rounds) })
      if (last) break
    }
    if (sentWasErased()) return STALE
    hooks.state("generating")
    reading = readingOf(seams, asked, registry, progress, hooks)
    const answering: RoleRequest = { ...base, toolRounds: rounds, toolChoice: "none", cacheTurns: false }
    return await answerTurn(runner, answering, answerId, signal, reading.reply, slow)
  } catch (err) {
    if (request.signal.aborted) throw err
    // Whatever was under way when the time ran out: what the reply under way came to, or with none, the limit.
    if (stop.signal.aborted) return cutShort(reading?.reply)
    // A tool would show what changed since it was cut: as on the fast path, the older word on it is not answered from.
    if (err instanceof StaleExcerptError) return STALE
    throw err
  } finally {
    cancelStop()
    if (reading !== undefined) addDropped(progress, reading.counts)
  }
}

/** Sends a turn that offers calls and keeps what it brings: none of it is read before the turn has ended. */
async function toolTurn(
  runner: ModelRunner,
  request: RoleRequest,
  answerId: string,
  signal: AbortSignal,
  slow: SlowPathProgress
): Promise<ToolTurn> {
  const turn: ToolTurn = { text: "", calls: [], stop: undefined, replay: undefined }
  for await (const event of runner.stream("answer.deep", request, answerId)) {
    signal.throwIfAborted()
    if (event.type === "text") turn.text += event.text
    else if (event.type === "tool_call") turn.calls.push(event.call)
    else {
      addUsage(slow, event.usage)
      turn.stop = event.stop
      turn.replay = event.replay
    }
  }
  return turn
}

/**
 * Sends the answer turn and reads it as the fast path reads its one reply, each line handed on as it passes. A call it asks
 * for all the same is never run, and the lines handed on before it stand.
 */
async function answerTurn(
  runner: ModelRunner,
  request: RoleRequest,
  answerId: string,
  signal: AbortSignal,
  reply: CheckedReply,
  slow: SlowPathProgress
): Promise<FastPathEnding> {
  const reader = createReplyReader()
  let stop: EndStop | undefined
  for await (const event of runner.stream("answer.deep", request, answerId)) {
    // Asked after every wait: once the time has run out or the answer has ended, nothing more of the reply is handed on.
    signal.throwIfAborted()
    if (event.type === "text") reply.take(reader.feed(event.text))
    else if (event.type === "tool_call") slow.refusedCalls += 1
    else {
      addUsage(slow, event.usage)
      stop = event.stop
      // A reply cut off, or one that goes on to calls, ends in the middle of a line, and half a line is no line.
      if (stop === "complete") reply.take(reader.end())
    }
  }
  return endingAfterChecks(reply, stop, signal)
}

/** Waits for a reply's checks and says how it ended: one that went on to calls ends as one the stop cut. */
async function endingAfterChecks(reply: CheckedReply, stop: EndStop | undefined, signal: AbortSignal): Promise<FastPathEnding> {
  await reply.checked()
  // The stop can come while a check is under way, which then gives nothing: the reply is read as the stop left it.
  signal.throwIfAborted()
  return stop === "tool_calls" ? cutShort(reply) : endingOf(reply, stop === "complete")
}

/** The checks of a reply of the deeper search, over every excerpt shown so far, on counts of their own. */
function readingOf(
  seams: FastPathSeams,
  request: FastPathRequest,
  registry: ExcerptRegistry,
  { withdraw }: FastPathProgress,
  hooks: FastPathHooks
): Reading {
  const counts = newProgress()
  // As the answer began: a line that rests on what search by meaning alone found waits for its check, as on the fast path.
  const checking = { withdraw, byMeaning: withdraw ? registry.byMeaningAlone() : new Set<number>() }
  return { reply: checkedReply(seams, request, registry.pack(), checking, counts, hooks), counts }
}

/**
 * How a reply cut short ends, by the stop or by calls in its answer turn: as its lines came to, but as the limit reached when
 * no line passed before the cut, or one did and still waited for the check the cut ended. The model's own word stands.
 */
function cutShort(reply: CheckedReply | undefined): FastPathEnding {
  if (reply === undefined) return LIMIT_REACHED
  const ending = endingOf(reply, false)
  return ending.state === "failed" || (ending.state === "not_recorded" && reply.waiting()) ? LIMIT_REACHED : ending
}

/**
 * How a reply of the deeper search ended, as a reply of the fast path would: one that asks for a deeper search has said that its
 * excerpts do not answer, in the model's own word.
 */
function endingOf(reply: CheckedReply, complete: boolean): FastPathEnding {
  const ending = reply.ending(complete)
  return ending.state === "not_recorded" && ending.reason === "needs_deep_search"
    ? { state: "not_recorded", reason: "model_said_so" }
    : ending
}

/** Adds what a turn used, by its provider's count, to the run's. */
function addUsage(slow: SlowPathProgress, usage: LlmUsage | null): void {
  slow.inputTokens += usage?.inputTokens ?? 0
  slow.outputTokens += usage?.outputTokens ?? 0
}

/** Adds what the checks of a reply dropped to the answer's counts. */
function addDropped(progress: FastPathProgress, counts: FastPathProgress): void {
  for (const check of CHECK_NAMES) progress.dropped[check] += counts.dropped[check]
  progress.droppedSuperseded += counts.droppedSuperseded
  progress.droppedStale += counts.droppedStale
  progress.droppedHeld += counts.droppedHeld
  progress.droppedWithdrawn += counts.droppedWithdrawn
}
