import { RpcError, type ANSWER_LINE_REASONS, type ANSWER_LINE_STATES } from "@kuroko/protocol"
import type { Rank, Retrieval, RetrievedChunk } from "../index/types"
import { valuesAppear } from "../index/words"
import type { MeetingBrief } from "../ledger/brief"
import type { LlmEvent, LlmImage, ModelRunner, RoleRequest } from "../models/types"
import { localDay, type Clock } from "../platform/clock"
import { KurokoError } from "../platform/errors"
import { errorFields, type Logger } from "../platform/logger"
import { recordReads } from "../store/answers"
import { cutFromLive, ownUnitChunks, readChunk, type ChunkRow } from "../store/chunks"
import type { Db } from "../store/database"
import { erasedSince, eventTimes, type ObjectRef } from "../store/events"
import type { DatedFact } from "../store/facts"
import type { BudgetClass } from "../store/modelCalls"
import { readSettings } from "../store/settings"
import { checkLine } from "./checkLine"
import { failedCheck, type CheckName } from "./checks"
import { CLAIM_UNAVAILABLE, type ClaimState, type SettledClaim } from "./claimCheck"
import { itemRecord, recordedLine, type BringUpToDate, type RecordSeams } from "./entityRoute"
import { buildEvidencePack, escapeWrapper, type EvidencePack } from "./evidence"
import { recordStretches, type FactLine, type StretchLine } from "./factLine"
import { factQuestion } from "./factQuestion"
import { fillEvidence, MOST_OPENED } from "./fill"
import { createReplyReader, saysNoAnswer, type ReplyLine, type ReplyPart, type ReplyWord } from "./parse"
import { CODE_SEARCHED_NOTE, codeNote } from "./prompts/code"
import { FAST_PROMPT, fastBrief, fastMessage, fastNotes } from "./prompts/fast"
import { segmentPack, type SegmentedExcerpt } from "./segments"

// The answer's looks read what the store erases an answer for, from the one place that says it.
export { erasedSince }

/** Why an answer says that nothing is recorded. */
export type AbstainReason =
  | "nothing_found"
  | "source_stale"
  | "model_said_so"
  | "needs_deep_search"
  | "unsupported"
  | "deep_unavailable"
  | "limit_reached"
  | "not_in_code"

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
  /** The search the answer rests on: the ranking by notes. */
  retrieve: Rank
  bringUpToDate: BringUpToDate
}

export interface FastPathRequest {
  /** Names the answer in the record of what was read and in the cost meter. */
  answerId: string
  question: string
  /** What the search is asked; the question itself when omitted. */
  query?: string
  /** The last lines of the meeting the question was asked in, wrapped: a line that rests on them cites the meeting. */
  conversation?: string
  /** The brief of the meeting the question was asked in, when it has one: context for the fast path's model, which no line may cite. */
  brief?: MeetingBrief
  /** The meeting the question was asked in: the search leaves out its own lines, which are context and never an excerpt. */
  meetingId?: string
  /** The user's screen, when the question is about it. */
  image?: LlmImage
  /** The names of the repositories whose code can be searched for this question; left out when none can. */
  code?: readonly string[]
  /** Whether that code was searched already, and does not hold the answer. */
  codeSearched?: boolean
  /** Who the answer is for: its search, its call and each line's check are metered as this. */
  budget: BudgetClass
  /**
   * Aborts as the answer ends, cancelled or not: the run then starts no check, and hands on or tells nothing that the model or a check
   * sends back after that. It can still be telling what came back before: whoever is told has to ignore what follows an answer's end.
   */
  signal: AbortSignal
  /** When the question was asked, as the answer's row holds it: what was deleted since then is sent to no model again. */
  askedAt: string
}

/** What a run has found so far. Whoever started it reads this however the run ends, a failure and a cancellation included. */
export interface FastPathProgress {
  /** How each leg of the search ended; null until the search has answered. */
  legs: Retrieval["legs"] | null
  hits: number
  /** Hits whose chunk was cut from a version that is no longer its object's live one, or is gone: none of them is shown. */
  stale: number
  /** What filling the excerpts from the hits took and came to; null where the hits were not read, or the record answered. */
  fill: FillCounts | null
  /** What the model was given, or the one excerpt a line that code composed cites; null when the run ended before either. */
  pack: EvidencePack | null
  /** The brief the model was given with the question; null when it was given none. */
  brief: MeetingBrief | null
  /** Whether the model handed the question on to a search of the code. */
  needsCode: boolean
  /** The repositories whose code a search of it was given to look through; none until one began. */
  code: readonly ObjectRef[]
  /** Lines of the reply that were not handed on, by the check each failed. */
  dropped: Record<CheckName, number>
  /** Lines that passed their checks and were not handed on: an excerpt had changed at its source since the model was asked. */
  droppedStale: number
  /** Lines that cite only excerpts found by meaning and were never shown: their check did not confirm them. */
  droppedHeld: number
  /**
   * Lines that passed their checks and were never shown: the line they stand with was withdrawn, or was held and found against, or they
   * stand under a headline that was not shown.
   */
  droppedWithdrawn: number
  /** Whether `answer.withdraw` was on as the answer began: an answer reads it once, and a deeper search goes by the same. */
  withdraw: boolean
  /** The numbers of the pack's excerpts only search by meaning found, and of the records only those name; empty while `withdraw` is off. */
  byMeaning: ReadonlySet<number>
  /** What reading the record of the question's item took, the item brought up to date first; null where no record was read. */
  factsMs: number | null
  retrievalMs: number | null
  /** What of the search the ranking itself took, without the wait for the question's vector; null until the search has answered. */
  rankMs: number | null
  /** From the request being sent to the first piece of the reply. */
  firstTextMs: number | null
}

/** What filling the excerpts took, and what it read and showed of the hits. */
export interface FillCounts {
  ms: number
  /** How many hits' chunks were read. */
  opened: number
  /** How many excerpts were taken. */
  shown: number
  /** How many characters of the budget they took. */
  chars: number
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
  /**
   * Handed each line that passed the checks in code, as it passes: nothing else of a reply leaves the run. Only a line that
   * waits for a check, its own or that of a line before it, is handed on later, in the turn its wait ends.
   */
  line(line: HandedLine): void
  /**
   * Told what the check of a line came to, by the line's number: once for each line that was handed on as checking. A line
   * that was settled is told of again only as withdrawn, when it goes with another line.
   */
  settled(n: number, line: SettledLine): void
}

/** Raised when a search found nothing and none of its legs ended well: it has not looked, so nothing can be said of what is recorded. */
export class SearchFailedError extends KurokoError {}

// Room for a short reply and for what a model thinks before it: a provider counts both against the limit.
const MAX_OUTPUT_TOKENS = 1_024
const READ_ACTOR = "answer"

export function newProgress(): FastPathProgress {
  return {
    legs: null,
    hits: 0,
    stale: 0,
    fill: null,
    pack: null,
    brief: null,
    needsCode: false,
    code: [],
    dropped: { citation: 0, number: 0, name: 0, link: 0 },
    droppedStale: 0,
    droppedHeld: 0,
    droppedWithdrawn: 0,
    withdraw: false,
    byMeaning: new Set(),
    factsMs: null,
    retrievalMs: null,
    rankMs: null,
    firstTextMs: null
  }
}

/**
 * Answers a question by a fixed plan with no tools: a plain question on one issue from its record, any other by search and the excerpts
 * its hits fill a budget with, none where none can be asked about, then one call. Throws what they throw.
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
  progress.withdraw = withdraw
  hooks.state("retrieving")
  const recorded = answerFromRecord(seams, request, progress, hooks)
  if (recorded !== undefined) return recorded
  const searchedAt = clock.monotonic()
  const { meetingId, budget, signal } = request
  const filters = meetingId === undefined ? {} : { filters: { exceptMeeting: meetingId } }
  const retrieval = await retrieve({ query: request.query ?? request.question, limit: MOST_OPENED, ...filters, budget, signal })
  request.signal.throwIfAborted()
  progress.retrievalMs = Math.round(clock.monotonic() - searchedAt)
  progress.rankMs = Math.round(retrieval.rankMs)
  progress.legs = retrieval.legs
  progress.hits = retrieval.hits.length
  if (retrieval.hits.length === 0 && !looked(retrieval.legs)) {
    throw new SearchFailedError("the search found nothing, and no leg of it ended well")
  }
  // The question is asked all the same: the screen, the meeting and general knowledge can answer what the team's sources do not.
  const { pack, nothing } = filled(db, clock, retrieval, progress)
  progress.pack = pack
  // Written before the excerpts leave the Mac: what was read is on record whatever comes of the request.
  const chunkIds = pack.excerpts.map((excerpt) => excerpt.chunk.id)
  recordReads(db, { at: new Date(clock.now()).toISOString(), actor: READ_ACTOR, purposeRef: request.answerId, chunkIds })
  progress.byMeaning = withdraw ? byMeaningAlone(retrieval, pack) : new Set<number>()
  const ending = await answerFrom(seams, request, pack, progress, hooks)
  // When the screen, the meeting and general knowledge do not answer either, why nothing is recorded is what the search came to, unless
  // something the answer was sent was deleted while the model replied.
  const told = nothing !== undefined && ending.state === "not_recorded" && ending.reason !== "source_stale"
  return told ? { state: "not_recorded", reason: nothing } : ending
}

/** Asks the model once over excerpts that were found, unless anything the request would carry is deleted by now. */
export async function answerFrom(
  seams: FastPathSeams,
  request: FastPathRequest,
  pack: EvidencePack,
  progress: FastPathProgress,
  hooks: FastPathHooks
): Promise<FastPathEnding> {
  // The brief was built at the ask and the search awaited since: once anything the request would carry is deleted, it is not sent, and the
  // answer ends as on a changed source. Nothing awaits between this look and the request, so no deletion stored in between rides along.
  const erased = erasedSince(seams.db, sentObjects({ pack, brief: request.brief ?? null }), request.askedAt)
  if (erased) return { state: "not_recorded", reason: "source_stale" }
  hooks.state("generating")
  return generate(seams, request, pack, { withdraw: progress.withdraw, byMeaning: progress.byMeaning }, progress, hooks)
}

/**
 * The excerpts the hits fill the budget with, and why the sources give nothing to answer from where they give nothing: every chunk
 * found had changed since it was cut, or nothing was found.
 */
function filled(
  db: Db,
  clock: Clock,
  { hits }: Hits,
  progress: FastPathProgress
): { pack: EvidencePack; nothing: Extract<AbstainReason, "source_stale" | "nothing_found"> | undefined } {
  const filledAt = clock.monotonic()
  const fill = fillEvidence(db, hits)
  progress.fill = { ms: Math.round(clock.monotonic() - filledAt), opened: fill.opened, shown: fill.pack.excerpts.length, chars: fill.used }
  progress.stale = fill.stale
  const nothing = fill.pack.excerpts.length > 0 ? undefined : fill.stale > 0 ? "source_stale" : "nothing_found"
  return { pack: fill.pack, nothing }
}

/**
 * Answers from the fact timeline a question that asks one property of the one issue or pull request it names, with a line
 * code composed and cited as that object's own text. Undefined for any other question, which the search then answers.
 */
function answerFromRecord(
  seams: FastPathSeams,
  { answerId, question, image, signal }: FastPathRequest,
  progress: FastPathProgress,
  hooks: FastPathHooks
): FastPathEnding | undefined {
  const { db, clock } = seams
  // Only the model can read an image. An answer cancelled as it was told it is searching is ended by the path below.
  const asked = image === undefined && !signal.aborted ? factQuestion(question) : undefined
  if (asked === undefined) return undefined
  const startedAt = clock.monotonic()
  try {
    const recorded = recordedLine(seams, asked)
    if (recorded === undefined) return undefined
    const chunk = recordChunk(db, recorded.object, recorded)
    // The record is ahead of the item's text until that is cut again: a line is not cited as a text that does not say it yet.
    if (chunk === "behind") return { state: "not_recorded", reason: "source_stale" }
    if (chunk === undefined) return undefined
    progress.pack = buildEvidencePack([chunk])
    recordReads(db, { at: new Date(clock.now()).toISOString(), actor: READ_ACTOR, purposeRef: answerId, chunkIds: [chunk.id] })
    // No model wrote the line, so none is asked to check it: the record is the check.
    hooks.line({
      kind: "headline",
      text: recorded.text,
      excerpts: [1],
      screen: false,
      general: false,
      meeting: false,
      n: 1,
      state: "confirmed",
      reason: "record"
    })
    return { state: "cited", reason: null }
  } finally {
    progress.factsMs = Math.round(clock.monotonic() - startedAt)
  }
}

/**
 * The chunk a line composed from an item's record is cited as: the last of the item's chunks that holds each name, number, key and value
 * of the line, as the fields and history end an item's text. "behind" while the item has no chunk, or one not cut from its live version.
 */
export function recordChunk(
  db: Db,
  object: ObjectRef,
  { text, values }: Pick<FactLine, "text" | "values">
): ChunkRow | "behind" | undefined {
  const chunks = ownUnitChunks(db, object)
  if (chunks.length === 0 || !chunks.every((chunk) => cutFromLive(db, chunk))) return "behind"
  return chunks.findLast((chunk) => chunkSays(chunk, { text, values }))
}

/** Whether a chunk says every name, number and key of a text, as the checks in code hold a line to an excerpt, and each value. */
export function chunkSays(chunk: ChunkRow, { text, values }: Pick<FactLine, "text" | "values">): boolean {
  const line: ReplyLine = { kind: "headline", text, excerpts: [1], screen: false, general: false, meeting: false }
  return failedCheck(line, buildEvidencePack([chunk]), false) === undefined && valuesAppear(values, [chunk.text])
}

/** The tracker's record of the one item a key names, each line the chunk says beside its stretch. */
export interface SaidRecord {
  /** The chunk of the item's own text that says every line: the record is cited as it. */
  chunk: ChunkRow
  /** The item's key now. */
  label: string
  /** The lines the chunk says, in the record's order. */
  lines: StretchLine[]
  /** Every believed stretch of the item: what tells whether the change that ended one was recorded. */
  facts: DatedFact[]
}

/**
 * The tracker's record of the item a key names, brought up to date, cited as the last of its chunks saying every value holding today
 * with the lines it says; "behind" while the item has no chunk or one not cut from its live version, undefined where none holds or is said.
 */
export function saidRecord(seams: RecordSeams, key: string): SaidRecord | "behind" | undefined {
  const record = itemRecord(seams, key)
  if (record === undefined) return undefined
  const lines = recordStretches(record.facts)
  const holding = lines.filter(({ line }) => line.holds)
  if (holding.length === 0) return undefined
  const text = holding.map(({ line }) => line.text).join("\n")
  const chunk = recordChunk(seams.db, record.object, { text, values: holding.flatMap(({ line }) => line.values) })
  if (chunk === "behind" || chunk === undefined) return chunk
  return { chunk, label: record.label, lines: lines.filter(({ line }) => line.holds || chunkSays(chunk, line)), facts: record.facts }
}

/** What the fast path packs from: each hit's chunk by its id, the legs that found it, and how each leg of the search ended. */
export interface Hits {
  hits: readonly Pick<RetrievedChunk, "chunkId" | "legs">[]
  legs: Retrieval["legs"]
}

/** The numbers of the excerpts whose chunk no leg but the search by meaning found, and of the records only those name. */
function byMeaningAlone({ hits }: Retrieval, pack: EvidencePack): Set<number> {
  const chunkIds = new Set(hits.filter((hit) => hit.legs.every((leg) => leg === "vector")).map((hit) => hit.chunkId))
  const alone = new Set(pack.excerpts.filter(({ chunk, record }) => record === undefined && chunkIds.has(chunk.id)).map(({ n }) => n))
  // A record carries its item's chunk whatever found that chunk: it was found as the excerpts that name its item were.
  const records = pack.excerpts.filter(({ namedBy }) => namedBy !== undefined && namedBy.every((n) => alone.has(n)))
  return new Set([...alone, ...records.map(({ n }) => n)])
}

/** Whether a search that found nothing can be taken at its word: a leg ended well, or none had anything to search with. */
export function looked(legs: Retrieval["legs"]): boolean {
  const statuses = Object.values(legs)
  return statuses.includes("ok") || statuses.every((status) => status === "off")
}

/** Whether a chunk holds lines of the meeting the question was asked in, whose units are keyed `meeting:<id>:<n>`. */
export function ofMeeting({ source, unitKey }: ChunkRow, meetingId: string | undefined): boolean {
  return meetingId !== undefined && source === "meeting" && unitKey.startsWith(`meeting:${meetingId}:`)
}

/** Whether a chunk is still stored as it was read, and still says what its objects say now. */
export function unchanged(db: Db, read: ChunkRow): boolean {
  const stored = readChunk(db, read.id)
  return stored !== undefined && stored.textHash === read.textHash && stored.metaHash === read.metaHash && cutFromLive(db, read)
}

/**
 * Every object the model was sent words of, cited or not: each its chunks and brief hold words of, its event's included; or the item a
 * line code composed is cited as. Only a line's names and numbers are held to what it cites.
 */
export function sentObjects({
  pack,
  brief,
  code = []
}: Pick<FastPathProgress, "pack" | "brief"> & { code?: readonly ObjectRef[] }): ObjectRef[] {
  const chunks = pack?.excerpts.map((excerpt) => excerpt.chunk) ?? []
  const excerpts = chunks.flatMap(({ accountId, source, spans, titleObjectId }) => {
    const objectIds = spans.map((span) => span.objectId).concat(titleObjectId ?? [])
    return objectIds.map((objectId) => ({ accountId, source, objectId }))
  })
  return [...excerpts, ...(brief?.objects ?? []), ...code]
}

/** The objects, each once, in the order they are first named. */
function eachOnce(objects: readonly ObjectRef[]): ObjectRef[] {
  const once = new Map<string, ObjectRef>()
  for (const object of objects) once.set(JSON.stringify([object.accountId, object.source, object.objectId]), object)
  return [...once.values()]
}

/** Asks the model once, reads its reply as it arrives, and waits for the checks of its lines. */
async function generate(
  seams: FastPathSeams,
  asked: FastPathRequest,
  pack: EvidencePack,
  checking: Checking,
  progress: FastPathProgress,
  hooks: FastPathHooks
): Promise<FastPathEnding> {
  const { db, clock, logger, runner } = seams
  const { answerId, question, conversation, brief, image, code, codeSearched = false, budget, signal } = asked
  const screen = image !== undefined
  const notes = readSettings(db, logger)["answer.notes"].trim()
  const cached = [
    ...(code === undefined ? [] : [codeSearched ? CODE_SEARCHED_NOTE : codeNote(code)]),
    ...(notes === "" ? [] : [fastNotes(notes)]),
    ...(brief === undefined ? [] : [fastBrief(brief)])
  ]
  const today = localDay(clock.now(), clock.timeZone())
  const text = fastMessage({ today, evidence: pack.text, conversation, question: escapeWrapper(question), screen })
  const request: RoleRequest = {
    system: FAST_PROMPT.instructions,
    ...(cached.length === 0 ? {} : { cachedContext: cached.join("\n\n") }),
    messages: [{ role: "user", text, ...(image === undefined ? {} : { images: [image] }) }],
    maxOutputTokens: MAX_OUTPUT_TOKENS,
    budget,
    signal
  }
  progress.brief = brief ?? null
  const reader = createReplyReader()
  const reply = checkedReply(seams, asked, pack, checking, progress, hooks)
  let stop: Extract<LlmEvent, { type: "end" }>["stop"] | undefined
  const sentAt = clock.monotonic()
  for await (const event of runner.stream("answer.fast", request, answerId)) {
    // Asked after every wait: once an answer is cancelled, nothing of its reply is read, let alone handed on.
    signal.throwIfAborted()
    if (event.type === "text") {
      progress.firstTextMs ??= Math.round(clock.monotonic() - sentAt)
      reply.take(reader.feed(event.text))
    } else if (event.type === "end") {
      stop = event.stop
      // A reply that was cut off ends in the middle of a line, and half a line is no line.
      if (stop === "complete") reply.take(reader.end())
    }
  }
  await reply.checked()
  return reply.ending(stop === "complete")
}

/** How the lines of one answer are checked. */
export interface Checking {
  /** Whether a line the check finds against is taken away. */
  withdraw: boolean
  /** The numbers of the excerpts that only search by meaning found: a line that cites no other waits for its check. */
  byMeaning: ReadonlySet<number>
}

/**
 * What reads one reply's lines through the checks: it takes what the reader completes, waits for the checks, and says how
 * the reply ended.
 */
export interface CheckedReply {
  take(parts: ReplyPart[]): void
  /** Resolves once no check is under way. Throws what telling of a check threw. */
  checked(): Promise<void>
  ending(complete: boolean): FastPathEnding
  /** Whether a line that passed the checks in code still waits to be shown: for its own check, or behind a line that does. */
  waiting(): boolean
}

/** A line that passed the checks in code, and where its own check stands. */
interface Passed {
  line: ReplyLine
  /** Its number, once it is handed on: the first side of a conflict waits for a second. */
  n?: number
  state: LineState
  reason: LineReason | null
}

/** A line that passed the checks in code and waits to be shown: for its own check, or behind a line that waits for one. */
interface Waiting {
  line: ReplyLine
  /** Whether the line rests on meaning alone: its check is under way, and it is shown only once that has confirmed it. */
  held: boolean
  /** What the check of a held line came to, once it has. */
  settled?: SettledClaim
}

/** What the lines of a reply are held to: a reply on excerpts of the team's tools, and one on its code, differ in this alone. */
export interface LineRules {
  /** The first check in code a line fails; undefined for one that may be shown. */
  failed(line: ReplyLine): CheckName | undefined
  /** Whether what the answer was sent still stands: once any of it is gone, no line is shown or checked. */
  current(): boolean
  /** What the check of what a line claims comes to. It throws nothing. */
  verdictOn(line: ReplyLine): Promise<SettledClaim>
}

/** Checks a reply on excerpts of the team's tools, each line against the excerpts, the meeting and the screen it cites. */
export function checkedReply(
  { db, logger, runner }: FastPathSeams,
  { answerId, question, conversation, brief, askedAt, image, budget, signal }: FastPathRequest,
  pack: EvidencePack,
  checking: Checking,
  progress: FastPathProgress,
  hooks: FastPathHooks
): CheckedReply {
  let segments: SegmentedExcerpt[] | undefined
  // Named once, each object once: the pack stays as it is while the reply is read, and the look before each line reads them all.
  // The brief among them: no line may cite it, and still a line of general knowledge can hold its words.
  const sent = eachOnce(sentObjects({ pack, brief: brief ?? null }))

  /** The pack as the checker is sent it, cut once for the answer: every check of the answer is sent the same excerpts. */
  function checkerExcerpts(): SegmentedExcerpt[] {
    if (segments === undefined) {
      const seqs = pack.excerpts.flatMap(({ chunk }) => chunk.spans.map((span) => span.eventSeq))
      segments = segmentPack(pack, eventTimes(db, seqs))
    }
    return segments
  }

  const rules: LineRules = {
    failed: (line) => failedCheck(line, pack, image !== undefined, conversation),
    // A check is sent every excerpt, so once anything the answer was sent is deleted, or its account removed, none is shown or checked.
    current: () => pack.excerpts.every(({ chunk }) => unchanged(db, chunk)) && !erasedSince(db, sent, askedAt),
    verdictOn: (line) =>
      settledCheck(logger, answerId, () => {
        const input = { question, above: [], line, excerpts: checkerExcerpts() }
        return checkLine(runner, input, { withdraw: checking.withdraw, signal, purposeRef: answerId, budget })
      })
  }
  return checkedLines(rules, checking, progress, hooks, signal)
}

/** What a check comes to, with a check that could not be made as one that says nothing: the line then stays as one nothing checked. */
export async function settledCheck(logger: Logger, answerId: string, check: () => Promise<SettledClaim>): Promise<SettledClaim> {
  try {
    return await check()
  } catch (err) {
    // With no key for the role the check was never sent. That is how the role is set up, and no fault to log for every line.
    if (err instanceof RpcError && err.code === "not_configured") return CLAIM_UNAVAILABLE
    // The isolation boundary of a check: whatever else it throws is logged by name, and its line stays as one nothing checked.
    logger.warn("answer", "check_failed", { answerId, ...errorFields(err) })
    return CLAIM_UNAVAILABLE
  }
}

/**
 * Checks what a reply's reader completes, hands on what passes and has its claim checked, and says in the end what the
 * reply came to. A line is shown first and checked after: only one that rests on search by meaning alone waits for its check.
 */
export function checkedLines(
  { failed: failedRule, current, verdictOn }: LineRules,
  { byMeaning }: Pick<Checking, "byMeaning">,
  progress: FastPathProgress,
  hooks: FastPathHooks,
  signal: AbortSignal
): CheckedReply {
  let word: ReplyWord | undefined
  const passed: Passed[] = []
  let handedOn = 0
  /** How many lines passed the checks in code, one that waits for its check included: a word below one takes nothing back. */
  let admitted = 0
  /** The lines that wait to be shown, in the reply's order. Its first is always one whose own check is still under way. */
  const waiting: Waiting[] = []
  /** The line that answers the question, a reply's first: every other line but a side of a conflict adds to it. */
  let first: ReplyLine | undefined
  /** Whether the first line, or a side of a conflict, was withdrawn: nothing more is shown of such an answer. */
  let closed = false
  /** Whether the first line failed a check, in code or by a held line's check: a line under it then adds to nothing. */
  let firstFell = false
  const checks = new Set<Promise<void>>()
  const failures: unknown[] = []

  function settle(entry: Passed, n: number, settled: SettledLine): void {
    entry.state = settled.state
    entry.reason = settled.reason
    hooks.settled(n, settled)
  }

  /** Takes away what cannot stand without a line the check found against: the lines under the first, every other side of a conflict. */
  function withdrawWith(gone: ReplyLine): void {
    if (gone.kind !== "side" && gone !== first) return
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
    if (settled.state === "withdrawn") withdrawWith(entry.line)
  }

  /** Waits for the check of a line that rests on meaning alone, which was started as the line passed the checks in code. */
  async function hold(entry: Waiting): Promise<void> {
    entry.settled = await verdictOn(entry.line)
    if (!signal.aborted) release()
  }

  /** Lets the lines that wait go on in the reply's order, up to the first whose own check is still under way. */
  function release(): void {
    for (let next = waiting[0]; next !== undefined && !(next.held && next.settled === undefined); next = waiting[0]) {
      waiting.shift()
      const { line, held, settled } = next
      if (closed) progress.droppedWithdrawn += 1
      // A held line is shown only once it is confirmed, and as what it then is. After anything else, a late check too, it never is.
      else if (held && settled?.state !== "confirmed") {
        progress.droppedHeld += 1
        if (line === first) firstFell = true
        // One the check finds against takes along what a shown one would: the same reply and verdict end an answer the same way.
        if (settled?.state === "withdrawn") withdrawWith(line)
      } else if (orphaned(line)) progress.droppedWithdrawn += 1
      // A line that waited is read against its sources again, as one that completes at this moment is.
      else if (!current()) progress.droppedStale += 1
      else pass(line, settled)
    }
  }

  /**
   * Whether a line stands under a first line that is not shown: shown, it would stand for an answer it only adds to, whatever it cites, and
   * take the place of the deeper search that an answer with no line can follow with.
   */
  function orphaned(line: ReplyLine): boolean {
    return firstFell && line.kind !== "side"
  }

  /** Keeps a check until it is over. What telling of it throws is thrown once the checks are waited for, never into the background. */
  function track(work: Promise<void>): void {
    const tracked = work.catch((err: unknown) => void failures.push(err)).finally(() => checks.delete(tracked))
    checks.add(tracked)
  }

  /** Takes a line that passed the checks in code, in the reply's order: lines are shown in that order or not at all. */
  function admit(line: ReplyLine): void {
    if (closed) progress.droppedWithdrawn += 1
    else if (line.excerpts.length > 0 && line.excerpts.every((n) => byMeaning.has(n))) {
      const entry: Waiting = { line, held: true }
      waiting.push(entry)
      // Its check starts now, whatever waits before it: the lines of an answer are held for one check's time, not for one each.
      // Unless whoever was told a line before it cancelled the answer as it was told: nothing is then asked for this one.
      if (!signal.aborted) track(hold(entry))
    } else if (waiting.length > 0) waiting.push({ line, held: false })
    else pass(line)
  }

  function handOn(entry: Passed): void {
    handedOn += 1
    const n = handedOn
    entry.n = n
    hooks.line({ ...entry.line, n, state: entry.state, reason: entry.reason })
    // Whoever was told the line can have cancelled the answer as it was told: nothing is then asked for it.
    if (entry.state === "checking" && !signal.aborted) track(check(entry, n))
  }

  function pass(line: ReplyLine, settled?: SettledLine): void {
    // Neither code nor checker is sent the image, so a line that cites nothing else has no check to wait for.
    const known = settled ?? (line.excerpts.length === 0 ? CLAIM_UNAVAILABLE : undefined)
    const entry: Passed = known === undefined ? { line, state: "checking", reason: null } : { line, ...known }
    passed.push(entry)
    // One side of a conflict shown alone would read as the answer, so the first waits until a second has passed.
    if (line.kind !== "side" || passed.length > 2) handOn(entry)
    else if (passed.length === 2) passed.forEach(handOn)
  }

  return {
    take(parts: ReplyPart[]): void {
      for (const part of parts) {
        // Once a reply has said that it holds no answer, nothing below that is read.
        if (saysNoAnswer(word)) return
        if (part.type === "word") {
          // Before a line has passed, a word is the reply's own wherever it stands. Below one that has, it takes nothing back.
          if (admitted === 0) word = part.word
          progress.needsCode = word === "NEEDS_CODE"
          continue
        }
        // What follows a word that was said below a line that did not pass is read as what follows that word.
        const line: ReplyLine = word === "CONFLICT" ? { ...part.line, kind: "side" } : part.line
        if (line.kind !== "side") first ??= line
        const failed = failedRule(line)
        if (failed !== undefined) progress.dropped[failed] += 1
        // The model can take half a minute to reply. A source that changed meanwhile is answered from no more than one that changed before.
        else if (!current()) progress.droppedStale += 1
        else if (orphaned(line)) progress.droppedWithdrawn += 1
        else {
          admitted += 1
          admit(line)
          continue
        }
        if (line === first) firstFell = true
      }
    },
    async checked(): Promise<void> {
      if (checks.size > 0) hooks.state("checking")
      while (checks.size > 0) await Promise.all(checks)
      if (failures.length > 0) throw failures[0]
    },
    ending(complete: boolean): FastPathEnding {
      // A question handed on to a search of the code ends here only where no such search follows.
      if (word === "NOT_RECORDED" || word === "NEEDS_CODE") return { state: "not_recorded", reason: "model_said_so" }
      if (word === "NEEDS_DEEP") return { state: "not_recorded", reason: "needs_deep_search" }
      // A reply cut off before a line passed that could be shown, one side of a conflict being none, is a failed call. A line
      // held for its check counts as passed, whatever became of it: no check decides whether a call failed.
      if (!complete && admitted < (word === "CONFLICT" ? 2 : 1)) return { state: "failed", reason: "provider_error" }
      const shown = passed.filter((entry) => entry.n !== undefined)
      const standing = shown.filter((entry) => entry.state !== "withdrawn").map((entry) => entry.line)
      if (standing.length === 0) {
        // Lines that were taken away, or never confirmed, were not supported: that says more than that a source changed.
        const taken = shown.length > 0 || progress.droppedHeld > 0
        return { state: "not_recorded", reason: !taken && progress.droppedStale > 0 ? "source_stale" : "unsupported" }
      }
      // Lines that rest on the screen alone were held against no source: an answer of nothing else is not told as resting on any.
      if (!standing.some((line) => line.excerpts.length > 0)) return { state: "partial", reason: null }
      if (word === "CONFLICT") return { state: "conflicting", reason: null }
      // A line under a first line that was not shown never is, so what stands here holds the first line.
      return { state: "cited", reason: null }
    },
    waiting(): boolean {
      return waiting.length > 0
    }
  }
}
