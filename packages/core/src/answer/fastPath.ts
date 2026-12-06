import type { Retrieval, RetrievedChunk, Retrieve } from "../index/types"
import type { LlmEvent, LlmImage, ModelRunner, RoleRequest } from "../models/types"
import type { Clock } from "../platform/clock"
import { KurokoError } from "../platform/errors"
import type { Logger } from "../platform/logger"
import { recordReads } from "../store/answers"
import { readChunk, type ChunkRow } from "../store/chunks"
import type { Db } from "../store/database"
import { readHead } from "../store/events"
import { readSettings } from "../store/settings"
import { failedCheck, type CheckName } from "./checks"
import { buildEvidencePack, escapeWrapper, type EvidencePack } from "./evidence"
import { createReplyReader, type ReplyLine, type ReplyPart, type ReplyWord } from "./parse"
import { FAST_PROMPT, fastMessage, fastNotes } from "./prompts/fast"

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
  /** Aborts when the answer is cancelled: the run then hands nothing more on. */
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
  retrievalMs: number | null
  /** From the request being sent to the first piece of the reply. */
  firstTextMs: number | null
}

export interface FastPathHooks {
  /** Told of each stage as it begins. */
  state(state: "retrieving" | "generating"): void
  /** Handed each line that passed its checks, as it passes: nothing else of a reply leaves the run. */
  line(line: ReplyLine): void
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
  const { db, clock, retrieve } = seams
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
  const ending = await generate(seams, request, pack, progress, hooks)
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

/** Asks the model once and reads its reply as it arrives. */
async function generate(
  { db, clock, logger, runner }: FastPathSeams,
  { answerId, question, conversation, image, signal }: FastPathRequest,
  pack: EvidencePack,
  progress: FastPathProgress,
  hooks: FastPathHooks
): Promise<FastPathEnding> {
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
  const reply = checkedReply(db, pack, screen, progress, hooks)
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
  return reply.ending(stop === "complete")
}

/** Checks what a reply's reader completes, hands on what passes, and says in the end what the reply came to. */
function checkedReply(db: Db, pack: EvidencePack, screen: boolean, progress: FastPathProgress, hooks: FastPathHooks) {
  let word: ReplyWord | undefined
  const passed: ReplyLine[] = []

  function pass(line: ReplyLine): void {
    passed.push(line)
    // One side of a conflict shown alone would read as the answer, so the first waits until a second has passed.
    if (line.kind !== "side" || passed.length > 2) hooks.line(line)
    else if (passed.length === 2) passed.forEach((side) => hooks.line(side))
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
        else pass(line)
      }
    },
    ending(complete: boolean): FastPathEnding {
      if (word === "NOT_RECORDED") return { state: "not_recorded", reason: "model_said_so" }
      if (word === "NEEDS_DEEP") return { state: "not_recorded", reason: "needs_deep_search" }
      const handedOn = word === "CONFLICT" ? passed.length >= 2 : passed.length > 0
      // A reply that was cut off before anything passed is a failed call, not an answer that nothing is recorded.
      if (!handedOn && !complete) return { state: "failed", reason: "provider_error" }
      if (!handedOn) return { state: "not_recorded", reason: progress.droppedStale > 0 ? "source_stale" : "unsupported" }
      // Lines that rest on the screen alone were held against no source: an answer of nothing else is not told as resting on any.
      if (!passed.some((line) => line.excerpts.length > 0)) return { state: "partial", reason: null }
      if (word === "CONFLICT") return { state: "conflicting", reason: null }
      return { state: passed.some((line) => line.kind === "headline") ? "cited" : "partial", reason: null }
    }
  }
}
