import { RpcError, type ANSWER_LINE_REASONS, type ANSWER_LINE_STATES } from "@kuroko/protocol"
import type { Retrieval, RetrievedChunk, Retrieve } from "../index/types"
import type { LlmEvent, LlmImage, ModelRunner, RoleRequest } from "../models/types"
import type { Clock } from "../platform/clock"
import { KurokoError } from "../platform/errors"
import { errorFields, type Logger } from "../platform/logger"
import { recordReads } from "../store/answers"
import { readChunk, type ChunkRow } from "../store/chunks"
import type { Db } from "../store/database"
import { eventTimes, readHead } from "../store/events"
import { readSettings } from "../store/settings"
import { checkLine } from "./checkLine"
import { failedCheck, type CheckName } from "./checks"
import { CLAIM_UNAVAILABLE, type ClaimState, type SettledClaim } from "./claimCheck"
import { buildEvidencePack, escapeWrapper, type EvidencePack } from "./evidence"
import { createReplyReader, type ReplyLine, type ReplyPart, type ReplyWord } from "./parse"
import { FAST_PROMPT, fastMessage, fastNotes } from "./prompts/fast"
import { segmentPack, type SegmentedExcerpt } from "./segments"

/** Why an answer says that nothing is recorded. */
export type AbstainReason = "nothing_found" | "source_stale" | "model_said_so" | "needs_deep_search" | "unsupported"

/** How a run of the plan ends when nothing it called threw. */
export type FastPathEnding =
  | { state: "cited" | "partial" | "conflicting"; reason: null }
  | { state: "not_recorded"; reason: AbstainReason }
  | { state: "failed"; reason: "provider_error" }

export interface FastPathSeams {
  db: Db
  clock: Clock
  logger: Logger
  runner: ModelRunner
  retrieve: Retrieve
}

export interface FastPathRequest {
  /** Names the answer in the record of what was read and in the cost meter. */
  answerId: string
  question: string
  /** What the search is asked; the question itself when omitted. */
  query?: string
  /** The last lines of the meeting the question was asked in, wrapped: context for the model, which no line may cite. */
  conversation?: string
  /** The meeting the question was asked in: the search leaves out its own lines, which are context and never an excerpt. */
  meetingId?: string
  /** The user's screen, when the question is about it. */
  image?: LlmImage
  /** Aborts as the answer ends, cancelled or not: the run then hands nothing more on, and tells nothing of a check still under way. */
  signal: AbortSignal
}

/** What a run has found so far. Whoever started it reads this however the run ends, a failure and a cancellation included. */
export interface FastPathProgress {
  /** How each leg of the search ended; null until the search has answered. */
  legs: Retrieval["legs"] | null
  hits: number
  /** Hits whose chunk was cut from a version that is no longer its object's live one, or is gone. */
  stale: number
  /** What the model was given; null when the run ended before it. */
  pack: EvidencePack | null
  /** Lines of the reply that were not handed on, by the check each failed. */
  dropped: Record<CheckName, number>
  /** Lines that passed their checks and were not handed on: an excerpt had changed at its source since the model was asked. */
  droppedStale: number
  /** Lines that cite only excerpts found by meaning and were never shown: their check did not confirm them. */
  droppedHeld: number
  /** Lines that passed their checks after the line they stand with had been withdrawn, and were never shown. */
  droppedWithdrawn: number
  retrievalMs: number | null
  /** From the request being sent to the first piece of the reply. */
  firstTextMs: number | null
}

/** Where the check of what a line claims stands: under way, or what it came to. */
export type LineState = (typeof ANSWER_LINE_STATES)[number]

/** Why a line is in the state it is in: what its check came to, or why it had none of its own. */
export type LineReason = (typeof ANSWER_LINE_REASONS)[number]

/** What a line's check came to. */
export interface SettledLine {
  state: ClaimState
  reason: LineReason
}

/** A line as a run hands it on: under its number, and as its check stands at that moment. */
export interface HandedLine extends ReplyLine {
  /** Its place among the lines handed on, from 1. A line keeps it. */
  n: number
  state: LineState
  /** Null while the check is under way. */
  reason: LineReason | null
}

export interface FastPathHooks {
  /** Told of each stage as it begins; of `checking` only when a check is still under way once the reply has ended. */
  state(state: "retrieving" | "generating" | "checking"): void
  /** Handed each line that passed the checks in code, as it passes: nothing else of a reply leaves the run. */
  line(line: HandedLine): void
  /**
   * Told what the check of a line came to, by the line's number: once for each line that was handed on as checking. A line
   * that was settled is told of again only as withdrawn, when it goes with another line.
   */
  settled(n: number, line: SettledLine): void
}

/** Raised when a search found nothing and none of its legs ended well: it has not looked, so nothing can be said of what is recorded. */
export class SearchFailedError extends KurokoError {}

const RETRIEVAL_LIMIT = 12
// Room for a short reply and for what a model thinks before it: a provider counts both against the limit.
const MAX_OUTPUT_TOKENS = 1_024
const READ_ACTOR = "answer"

export function newProgress(): FastPathProgress {
  return {
    legs: null,
    hits: 0,
    stale: 0,
    pack: null,
    dropped: { citation: 0, number: 0, name: 0, link: 0 },
    droppedStale: 0,
    droppedHeld: 0,
    droppedWithdrawn: 0,
    retrievalMs: null,
    firstTextMs: null
  }
}

/**
 * Answers a question by a fixed plan with no tools: search, stop when a hit has changed since it was cut or none can be asked
 * about, unless an image came too, pack, ask the model once, and hand on each line that passes. Throws what the search or the model throws.
 */
export async function runFastPath(
  seams: FastPathSeams,
  request: FastPathRequest,
  progress: FastPathProgress,
  hooks: FastPathHooks
): Promise<FastPathEnding> {
  const { db, clock, logger, retrieve } = seams
  // Read once for the answer: a change of the setting takes effect with the next question.
  const withdraw = readSettings(db, logger)["answer.withdraw"]
  hooks.state("retrieving")
  const searchedAt = clock.monotonic()
  const { meetingId, signal } = request
  const filters = meetingId === undefined ? {} : { filters: { exceptMeeting: meetingId } }
  const retrieval = await retrieve({ query: request.query ?? request.question, limit: RETRIEVAL_LIMIT, ...filters, signal })
  request.signal.throwIfAborted()
  progress.retrievalMs = Math.round(clock.monotonic() - searchedAt)
  progress.legs = retrieval.legs
  progress.hits = retrieval.hits.length
  if (retrieval.hits.length === 0 && !looked(retrieval.legs)) {
    throw new SearchFailedError("the search found nothing, and no leg of it ended well")
  }
  const current = currentChunks(db, retrieval.hits)
  progress.stale = retrieval.hits.length - current.length
  const found = grounded(retrieval.hits, retrieval.legs)
  // A hit that has changed since it was cut is not answered around: what is left may be the older word on the very same thing.
  const chunks = found && progress.stale === 0 ? current : []
  // Why the sources give nothing to answer from, when they give nothing: what was found has changed since, or nothing was.
  const nothing: AbstainReason | undefined = chunks.length > 0 ? undefined : found ? "source_stale" : "nothing_found"
  // An image is something to answer from too, and only the model can read it: the question that brings one is still asked.
  if (nothing !== undefined && request.image === undefined) return { state: "not_recorded", reason: nothing }
  const pack = buildEvidencePack(chunks)
  progress.pack = pack
  // Written before the excerpts leave the Mac: what was read is on record whatever comes of the request.
  const chunkIds = pack.excerpts.map((excerpt) => excerpt.chunk.id)
  recordReads(db, { at: new Date(clock.now()).toISOString(), actor: READ_ACTOR, purposeRef: request.answerId, chunkIds })
  hooks.state("generating")
  const ending = await generate(seams, request, pack, withdraw, progress, hooks)
  // When the screen does not answer either, why nothing is recorded is still what the search came to.
  return nothing !== undefined && ending.state === "not_recorded" ? { state: "not_recorded", reason: nothing } : ending
}

/**
 * Whether the search found a chunk the question can be held to. Search by meaning brings its nearest chunks however far
 * they lie, so what it alone found counts only while no search by word ended well: only that can say no word was found.
 */
function grounded(hits: readonly RetrievedChunk[], legs: Retrieval["legs"]): boolean {
  if (hits.some((hit) => hit.legs.includes("exact") || hit.legs.includes("keyword"))) return true
  return hits.length > 0 && legs.keyword !== "ok"
}

/** Whether a search that found nothing can be taken at its word: a leg ended well, or none had anything to search with. */
function looked(legs: Retrieval["legs"]): boolean {
  const statuses = Object.values(legs)
  return statuses.includes("ok") || statuses.every((status) => status === "off")
}

/** The chunks of the hits, in their order, without those that are gone or were cut from a version that is no longer live. */
function currentChunks(db: Db, hits: readonly RetrievedChunk[]): ChunkRow[] {
  return hits.flatMap((hit) => {
    const chunk = readChunk(db, hit.chunkId)
    return chunk !== undefined && cutFromLive(db, chunk) ? [chunk] : []
  })
}

/** Whether a chunk was cut from the version that is its object's live one, for every object in it. */
export function cutFromLive(db: Db, { accountId, source, spans }: ChunkRow): boolean {
  return spans.every(({ objectId, eventSeq }) => readHead(db, { accountId, source, objectId })?.latestSeq === eventSeq)
}

/** Whether a chunk is still stored as it was read, and still says what its objects say now. */
function unchanged(db: Db, read: ChunkRow): boolean {
  const stored = readChunk(db, read.id)
  return stored !== undefined && stored.textHash === read.textHash && stored.metaHash === read.metaHash && cutFromLive(db, read)
}

/** Asks the model once, reads its reply as it arrives, and waits for the checks of the lines it handed on. */
async function generate(
  seams: FastPathSeams,
  asked: FastPathRequest,
  pack: EvidencePack,
  withdraw: boolean,
  progress: FastPathProgress,
  hooks: FastPathHooks
): Promise<FastPathEnding> {
  const { db, clock, logger, runner } = seams
  const { answerId, question, conversation, image, signal } = asked
  const screen = image !== undefined
  const notes = readSettings(db, logger)["answer.notes"].trim()
  const today = new Date(clock.now()).toISOString().slice(0, 10)
  const text = fastMessage({ today, evidence: pack.text, conversation, question: escapeWrapper(question), screen })
  const request: RoleRequest = {
    system: FAST_PROMPT.instructions,
    ...(notes === "" ? {} : { cachedContext: fastNotes(notes) }),
    messages: [{ role: "user", text, ...(image === undefined ? {} : { images: [image] }) }],
    maxOutputTokens: MAX_OUTPUT_TOKENS,
    signal
  }
  const reader = createReplyReader()
  const reply = checkedReply(seams, asked, pack, withdraw, progress, hooks)
  let stop: Extract<LlmEvent, { type: "end" }>["stop"] | undefined
  const sentAt = clock.monotonic()
  for await (const event of runner.stream("answer.fast", request, answerId)) {
    // Asked after every wait: once an answer is cancelled, nothing of its reply is read, let alone handed on.
    signal.throwIfAborted()
    if (event.type === "text") {
      progress.firstTextMs ??= Math.round(clock.monotonic() - sentAt)
      reply.take(reader.feed(event.text))
    } else {
      stop = event.stop
      // A reply that was cut off ends in the middle of a line, and half a line is no line.
      if (stop === "complete") reply.take(reader.end())
    }
  }
  await reply.checked()
  return reply.ending(stop === "complete")
}

/** A line that passed the checks in code, and where its own check stands. */
interface Passed {
  line: ReplyLine
  /** Its number, once it is handed on: the first side of a conflict waits for a second. */
  n?: number
  state: LineState
  reason: LineReason | null
}

/**
 * Checks what a reply's reader completes, hands on what passes and has its claim checked, and says in the end what the
 * reply came to. A line is shown first and checked after: nothing waits for a check before it is handed on.
 */
function checkedReply(
  { db, logger, runner }: FastPathSeams,
  { answerId, question, image, signal }: FastPathRequest,
  pack: EvidencePack,
  withdraw: boolean,
  progress: FastPathProgress,
  hooks: FastPathHooks
) {
  const screen = image !== undefined
  let word: ReplyWord | undefined
  const passed: Passed[] = []
  let handedOn = 0
  /** Whether the headline, or a side of a conflict, was withdrawn: nothing more is shown of such an answer. */
  let closed = false
  const checks = new Set<Promise<void>>()
  const failures: unknown[] = []
  let segments: SegmentedExcerpt[] | undefined

  /** The pack as the checker is sent it, cut once for the answer: every check of the answer is sent the same excerpts. */
  function checkerExcerpts(): SegmentedExcerpt[] {
    if (segments === undefined) {
      const seqs = pack.excerpts.flatMap(({ chunk }) => chunk.spans.map((span) => span.eventSeq))
      segments = segmentPack(pack, eventTimes(db, seqs))
    }
    return segments
  }

  async function verdictOn(line: ReplyLine): Promise<SettledClaim> {
    try {
      const input = { question, above: [], line, excerpts: checkerExcerpts() }
      return await checkLine(runner, input, { withdraw, signal, purposeRef: answerId })
    } catch (err) {
      // With no key for the role the check was never sent. That is how the role is set up, and no fault to log for every line.
      if (err instanceof RpcError && err.code === "not_configured") return CLAIM_UNAVAILABLE
      // The isolation boundary of a check: whatever else it throws is logged by name, and its line stays as one nothing checked.
      logger.warn("answer", "check_failed", { answerId, ...errorFields(err) })
      return CLAIM_UNAVAILABLE
    }
  }

  function settle(entry: Passed, n: number, settled: SettledLine): void {
    entry.state = settled.state
    entry.reason = settled.reason
    hooks.settled(n, settled)
  }

  /** Takes away what cannot stand without a withdrawn line: the lines under a headline, and every other side of a conflict. */
  function withdrawWith(gone: Passed): void {
    if (gone.line.kind === "bullet") return
    closed = true
    for (const other of passed) {
      if (other.n !== undefined && other.state !== "withdrawn") settle(other, other.n, { state: "withdrawn", reason: "other_withdrawn" })
    }
  }

  async function check(entry: Passed, n: number): Promise<void> {
    const settled = await verdictOn(entry.line)
    // The signal aborts as the answer ends, cancelled or failed: of a check that comes back after that, nothing is told.
    // Nor of one whose line went with another while it was checked: that line stays as it went.
    if (signal.aborted || entry.state !== "checking") return
    settle(entry, n, settled)
    if (settled.state === "withdrawn") withdrawWith(entry)
  }

  /** Keeps a check until it is over. What telling of it throws is thrown once the checks are waited for, never into the background. */
  function track(work: Promise<void>): void {
    const tracked = work.catch((err: unknown) => void failures.push(err)).finally(() => checks.delete(tracked))
    checks.add(tracked)
  }

  function handOn(entry: Passed): void {
    handedOn += 1
    const n = handedOn
    entry.n = n
    hooks.line({ ...entry.line, n, state: entry.state, reason: entry.reason })
    // Whoever was told the line can have cancelled the answer as it was told: nothing is then asked for it.
    if (entry.state === "checking" && !signal.aborted) track(check(entry, n))
  }

  function pass(line: ReplyLine): void {
    // Neither code nor checker is sent the image, so a line that cites nothing else has no check to wait for.
    const entry: Passed = line.excerpts.length === 0 ? { line, ...CLAIM_UNAVAILABLE } : { line, state: "checking", reason: null }
    passed.push(entry)
    // One side of a conflict shown alone would read as the answer, so the first waits until a second has passed.
    if (line.kind !== "side" || passed.length > 2) handOn(entry)
    else if (passed.length === 2) passed.forEach(handOn)
  }

  return {
    take(parts: ReplyPart[]): void {
      for (const part of parts) {
        // Once a reply has said that it holds no answer, nothing below that is read.
        if (word === "NOT_RECORDED" || word === "NEEDS_DEEP") return
        if (part.type === "word") {
          // Before a line has passed, a word is the reply's own wherever it stands. Below one that has, it takes nothing back.
          if (passed.length === 0) word = part.word
          continue
        }
        // What follows a word that was said below a line that did not pass is read as what follows that word.
        const line: ReplyLine = word === "CONFLICT" ? { ...part.line, kind: "side" } : part.line
        const failed = failedCheck(line, pack, screen)
        if (failed !== undefined) progress.dropped[failed] += 1
        // The model can take half a minute to reply. A source that changed meanwhile is answered from no more than one that changed before.
        else if (!pack.excerpts.every(({ chunk }) => unchanged(db, chunk))) progress.droppedStale += 1
        else if (closed) progress.droppedWithdrawn += 1
        else pass(line)
      }
    },
    /** Resolves once no check is under way. Throws what telling of a check threw. */
    async checked(): Promise<void> {
      if (checks.size > 0) hooks.state("checking")
      while (checks.size > 0) await Promise.all(checks)
      if (failures.length > 0) throw failures[0]
    },
    ending(complete: boolean): FastPathEnding {
      if (word === "NOT_RECORDED") return { state: "not_recorded", reason: "model_said_so" }
      if (word === "NEEDS_DEEP") return { state: "not_recorded", reason: "needs_deep_search" }
      const shown = passed.filter((entry) => entry.n !== undefined)
      // A reply that was cut off before anything passed is a failed call, not an answer that nothing is recorded.
      if (shown.length === 0 && !complete) return { state: "failed", reason: "provider_error" }
      const standing = shown.filter((entry) => entry.state !== "withdrawn").map((entry) => entry.line)
      if (standing.length === 0) {
        // Lines that were taken away were not supported: that says more than that a source changed.
        return { state: "not_recorded", reason: shown.length === 0 && progress.droppedStale > 0 ? "source_stale" : "unsupported" }
      }
      // Lines that rest on the screen alone were held against no source: an answer of nothing else is not told as resting on any.
      if (!standing.some((line) => line.excerpts.length > 0)) return { state: "partial", reason: null }
      if (word === "CONFLICT") return { state: "conflicting", reason: null }
      return { state: standing.some((line) => line.kind === "headline") ? "cited" : "partial", reason: null }
    }
  }
}
