import { z } from "zod"
import { namedKeys } from "../index/keyword"
import type { EmbedQueries, QueryVector, RetrievalFilters, Retrieve } from "../index/types"
import type { LlmTool, LlmToolCall, LlmToolResult } from "../models/types"
import { dayBounds, localDay, type Clock } from "../platform/clock"
import { KurokoError } from "../platform/errors"
import { foldName } from "../store/aliases"
import { recordReads, type TrailStep } from "../store/answers"
import { cutFromLive, readChunk, unitWindow, type ChunkRow } from "../store/chunks"
import type { Db } from "../store/database"
import type { BudgetClass } from "../store/modelCalls"
import type { BringUpToDate } from "./entityRoute"
import { wrapExcerpts, type Excerpt } from "./evidence"
import { changedDuring, linesDuring, RECORD_FIELDS } from "./factLine"
import type { AskedPredicate } from "./factQuestion"
import { looked, ofMeeting, saidRecord, unchanged } from "./fastPath"
import {
  NOT_RUN,
  READ_TOOL,
  readSummary,
  SEARCH_FAILED,
  SEARCH_TOOL,
  searchSummary,
  TIMELINE_TOOL,
  timelineSummary,
  type TimelineSaid
} from "./prompts/slow"
import type { ExcerptRegistry, FoundBy, Shown } from "./registry"

/** How many excerpts a search shows at most. */
export const SEARCH_LIMIT = 5
/** The longest query a search takes: it is also sent to the embedding provider. */
export const MAX_QUERY_CHARS = 200
/** How many chunks either side of an excerpt a read shows. */
export const READ_REACH = 2
/** The longest name of an item a timeline call takes. */
export const MAX_ABOUT_CHARS = 200
/** How many calls of one round run; the rest are answered as not run. */
export const MAX_CALLS_A_ROUND = 8

/**
 * Raised when the excerpt a read goes on from has changed at its source since it was shown, or an item's text is behind its record: the
 * answer then ends as one whose source changed.
 */
export class StaleExcerptError extends KurokoError {}

/** What a tool is handed to run one call. */
export interface ToolContext {
  db: Db
  clock: Clock
  retrieve: Retrieve
  registry: ExcerptRegistry
  /** The answer the calls are for: the read record names it. */
  answerId: string
  /** The meeting the question was asked in: no tool shows a line of it. */
  meetingId: string | undefined
  /** Who the calls are for: the embedding of a round's queries is metered as this. */
  budget: BudgetClass
  /** The vector made for a query in the round's one request to the embedding model. */
  vectorOf(query: string): QueryVector
  /** The excerpts issued before the round began, the only ones the model has seen: a read of a later number is not run. */
  shownBefore: number
  signal: AbortSignal
  /** Brings an item's facts up to date before its record is read, as every reader of the record does. */
  bringUpToDate: BringUpToDate
  /** Told how many chunks a call found that are gone or changed at their source since they were cut: none of them is shown. */
  onStale(count: number): void
}

/**
 * What one call came to: a result for the model, and for a call that ran, its step of the trail but for its round, and
 * whether it failed (a search none of whose legs looked); a call that was not run makes no step.
 */
export type ToolRun = { text: string; step: Omit<TrailStep, "round">; failed?: true } | { text: string; notRun: true }

/** A call whose input passed its tool's check, ready to run. */
export interface PreparedCall {
  /** The words it sends to the embedding model in its round's one request; undefined for a call that sends none. */
  query: string | undefined
  /** The call as its tool and its checked input: a call the run has run already is not run again. */
  key: string
  run(context: ToolContext): Promise<ToolRun>
}

/** A tool a deeper search offers its model: what the model is told of it, and how a call of it is checked and run. */
export interface FollowUpTool {
  definition: LlmTool
  /** The call ready to run, or undefined when its input does not fit the tool. */
  prepare(input: unknown): PreparedCall | undefined
}

const READ_ACTOR = "answer"
const STALE = "a chunk a tool would show is gone, or has changed at its source since it was cut"

// A day that exists, as YYYY-MM-DD: 30 February has the form of one, so a day must also read back as it was written.
const DAY = z
  .string()
  .regex(/^\d{4}-\d{2}-\d{2}$/)
  .refine(
    (day) => {
      const read = Date.parse(`${day}T00:00:00.000Z`)
      return !Number.isNaN(read) && new Date(read).toISOString().startsWith(day)
    },
    { when: ({ issues }) => issues.length === 0 }
  )

// The first and the last day dayBounds reads in every zone: a search of a day outside them would fail the answer, so it does not fit.
const FIRST_DAY = "0001-01-01"
const LAST_DAY = "9999-12-29"

const SEARCH_DAY = DAY.refine((day) => day >= FIRST_DAY && day <= LAST_DAY)

const SEARCH_INPUT = z
  .strictObject({
    query: z.string().trim().min(1).max(MAX_QUERY_CHARS),
    sources: z.array(z.string().min(1)).min(1).nullable(),
    since: SEARCH_DAY.nullable(),
    until: SEARCH_DAY.nullable()
  })
  .refine(({ since, until }) => since === null || until === null || since <= until)

const READ_INPUT = z.strictObject({ excerpt: z.int().positive() })

// A day still to come is answered before its bounds are read, so a look-up's day is held to the first day alone.
const TIMELINE_INPUT = z.strictObject({
  about: z.string().trim().min(1).max(MAX_ABOUT_CHARS),
  fact: z.enum(RECORD_FIELDS).nullable(),
  on: DAY.refine((day) => day >= FIRST_DAY).nullable()
})

type SearchInput = z.infer<typeof SEARCH_INPUT>
type TimelineInput = z.infer<typeof TIMELINE_INPUT>

/** A chunk a call found, and how; undefined where the chunk a search found is no longer stored. */
interface Found {
  chunk: ChunkRow | undefined
  foundBy: FoundBy
}

/** A chunk a call showed, and what became of it. */
interface Showing {
  chunk: ChunkRow
  shown: Shown
}

const searchTool: FollowUpTool = {
  definition: SEARCH_TOOL,
  prepare(input) {
    const checked = SEARCH_INPUT.safeParse(input)
    if (!checked.success) return undefined
    const asked = checked.data
    return { query: asked.query, key: `search:${JSON.stringify(asked)}`, run: (context) => search(context, asked) }
  }
}

const readTool: FollowUpTool = {
  definition: READ_TOOL,
  prepare(input) {
    const checked = READ_INPUT.safeParse(input)
    if (!checked.success) return undefined
    const { excerpt } = checked.data
    return { query: undefined, key: `read:${excerpt}`, run: (context) => read(context, excerpt) }
  }
}

const timelineTool: FollowUpTool = {
  definition: TIMELINE_TOOL,
  prepare(input) {
    const checked = TIMELINE_INPUT.safeParse(input)
    if (!checked.success) return undefined
    const asked = checked.data
    const { about, fact, on } = asked
    return { query: undefined, key: `timeline:${JSON.stringify([about, fact, on])}`, run: (context) => timeline(context, asked) }
  }
}

/** The tools a deeper search offers, in the order they are sent: the same, in the same words, on every turn of every run. */
export const FOLLOW_UP_TOOLS: readonly FollowUpTool[] = [searchTool, readTool, timelineTool]

/** What a round came to: a result for each call, in the order of its event, and its counts. */
export interface RoundOutcome {
  results: LlmToolResult[]
  notRun: number
  /** Excerpts it showed under new numbers. */
  fresh: number
}

/**
 * Runs once, in event order, each of the first eight calls by place that fits a tool and whose key `ran` lacks, adding its key,
 * after one request embeds the round's search words, yielding between calls. Throws StaleExcerptError, and what the store throws.
 */
export async function runRound(
  calls: readonly LlmToolCall[],
  round: number,
  ran: Set<string>,
  context: Omit<ToolContext, "vectorOf" | "shownBefore"> & {
    embedQueries: EmbedQueries
    onStep(step: TrailStep): void
    /** The tools the run offers: a call of any other is of no tool. */
    tools: readonly FollowUpTool[]
  }
): Promise<RoundOutcome> {
  const { embedQueries, onStep, tools: offered, ...shared } = context
  const { clock, registry, answerId, budget, signal } = shared
  // The model has read the excerpts issued before its turn and no other: a number this round issues is one it has not seen.
  const shownBefore = registry.size()
  // A call this round is to run counts as tried for the calls after it: a turn that asks for one twice runs it once.
  const tried = new Set(ran)
  const taken = calls.map((call, place) => {
    const ready = prepareCall(call, place, tried, registry, offered)
    if (typeof ready !== "string") tried.add(ready.key)
    return { callId: call.id, ready }
  })
  const toRun = taken.flatMap(({ ready }) => (typeof ready === "string" ? [] : [ready]))
  const queries = [...new Set(toRun.flatMap(({ query }) => (query === undefined ? [] : [query])))]
  const vectors = queries.length === 0 ? [] : await embedQueries(queries, { budget, signal, purposeRef: answerId })
  const tools: ToolContext = { ...shared, shownBefore, vectorOf: (query) => vectors[queries.indexOf(query)] ?? "off" }
  const results: LlmToolResult[] = []
  let stepsMade = 0
  let started = false
  for (const { callId, ready } of taken) {
    // The calls before it can have taken the last of the room.
    if (typeof ready === "string" || registry.full()) {
      results.push({ callId, text: NOT_RUN[typeof ready === "string" ? ready : "full"], failed: true })
      continue
    }
    // A search handed its vector gives the event loop no turn: one between two calls lets a cancellation in before the next.
    if (started) await clock.turn()
    started = true
    signal.throwIfAborted()
    ran.add(ready.key)
    const run = await ready.run(tools)
    if ("notRun" in run) {
      results.push({ callId, text: run.text, failed: true })
      continue
    }
    results.push({ callId, text: run.text, ...(run.failed === true ? { failed: true } : {}) })
    stepsMade += 1
    onStep({ round, ...run.step })
  }
  // Each call that ran made one step, and every other was not run.
  return { results, notRun: results.length - stepsMade, fresh: registry.size() - shownBefore }
}

/** Why a call of a round is not run, as its model is told. */
type NotRunReason = keyof typeof NOT_RUN

/**
 * A call ready to run, or why it is not: past the eighth by place, of no tool, of an input its tool refuses, tried before
 * in the run, or with no room left for an excerpt.
 */
function prepareCall(
  call: LlmToolCall,
  place: number,
  tried: ReadonlySet<string>,
  registry: ExcerptRegistry,
  offered: readonly FollowUpTool[]
): PreparedCall | NotRunReason {
  if (place >= MAX_CALLS_A_ROUND) return "too_many"
  const tool = offered.find(({ definition }) => definition.name === call.name)
  if (tool === undefined) return "unknown_tool"
  const ready = tool.prepare(call.input)
  if (ready === undefined) return "bad_input"
  if (tried.has(ready.key)) return "repeated"
  return registry.full() ? "full" : ready
}

/** Searches the store for a call's words in its sources and days, and shows what it finds. */
async function search(context: ToolContext, { query, sources, since, until }: SearchInput): Promise<ToolRun> {
  const { db, clock, retrieve, meetingId, budget, signal } = context
  const zone = clock.timeZone()
  const filters: RetrievalFilters = {
    ...(sources === null ? {} : { sources }),
    // A day the model names is the user's, as its today is: it runs from its first instant on the Mac's calendar to its last.
    ...(since === null ? {} : { since: new Date(dayBounds(since, zone).from).toISOString() }),
    ...(until === null ? {} : { until: new Date(dayBounds(until, zone).to - 1).toISOString() }),
    ...(meetingId === undefined ? {} : { exceptMeeting: meetingId })
  }
  const { hits, legs } = await retrieve({ query, limit: SEARCH_LIMIT, filters, vector: context.vectorOf(query), budget, signal })
  signal.throwIfAborted()
  if (hits.length === 0 && !looked(legs)) return { text: SEARCH_FAILED, step: { tool: "search", say: query, found: 0 }, failed: true }
  const found = hits.map((hit): Found => ({ chunk: readChunk(db, hit.chunkId), foundBy: hit.legs }))
  const showing = show(context, found, false)
  const fresh = excerptsSent(context.registry, showing)
  const again = showing.flatMap(({ shown }) => (shown.status === "again" ? [shown.n] : []))
  const byWordsOnly = legs.vector !== "ok" && legs.vector !== "partial"
  const full = showing.some(({ shown }) => shown.status === "full")
  const said = searchSummary({ fresh: fresh.length, again, byWordsOnly, full })
  return { text: `${wrapExcerpts(fresh)}\n${said}`, step: { tool: "search", say: query, found: fresh.length + again.length } }
}

/** Shows the chunks around an excerpt the model was shown, in their order: those not shown yet, and the excerpt whole. */
async function read(context: ToolContext, n: number): Promise<ToolRun> {
  const { db, registry, meetingId } = context
  // A number issued since the round began came in no result the model had read: it made the number up.
  const excerpt = n > context.shownBefore ? undefined : registry.excerpt(n)
  if (excerpt === undefined) return { text: NOT_RUN.unknown_excerpt, notRun: true }
  // The model goes on from the excerpt as it was shown, so it too must still say what its source says. A record's is its item's chunk.
  const { chunk } = excerpt
  if (!ofMeeting(chunk, meetingId) && !unchanged(db, chunk)) throw new StaleExcerptError(STALE)
  const found = unitWindow(db, chunk, chunk.ordinal, READ_REACH).map((near): Found => ({ chunk: near, foundBy: "read" }))
  const showing = show(context, found, true)
  const order = showing.flatMap(({ shown }) => (shown.status === "full" ? [] : [shown.n]))
  const full = showing.some(({ shown }) => shown.status === "full")
  const said = readSummary({ around: n, order, full })
  return {
    text: `${wrapExcerpts(excerptsSent(registry, showing))}\n${said}`,
    step: { tool: "read", say: chunk.title, found: order.length }
  }
}

/**
 * Shows the tracker's record of the one item a key names, brought up to date first: the lines of the fields asked, or those that held
 * at some time of a day on the Mac's calendar, cited as the item's own chunk. Throws StaleExcerptError while the item's text is behind.
 */
async function timeline(context: ToolContext, { about, fact, on }: TimelineInput): Promise<ToolRun> {
  const { db, clock, registry, answerId, bringUpToDate } = context
  const zone = clock.timeZone()
  // Nothing is recorded yet of a day still to come, and the last days the input takes have no bounds that could be read.
  if (on !== null && on > localDay(clock.now(), zone)) return nothingShown(about, { shown: "none", why: "not_come", on })
  const said = saidRecord({ db, bringUpToDate }, about)
  if (said === "behind") throw new StaleExcerptError(STALE)
  if (said === undefined) return nothingShown(about, { shown: "none", why: "no_record" })
  const fields: readonly AskedPredicate[] = fact === null ? RECORD_FIELDS : [fact]
  const span = on === null ? undefined : dayBounds(on, zone)
  const lines =
    span === undefined ? said.lines.filter(({ field }) => fields.includes(field)) : linesDuring(said.lines, said.facts, fields, span)
  if (lines.length === 0) return nothingShown(about, { shown: "none", why: "nothing", on })
  const record = { chunk: said.chunk, lines: lines.map(({ line: { text, at, ownTime } }) => ({ text, at, ownTime })) }
  const shown = registry.showRecord({ record, on, namedBy: namedBy(context, [said.label, about]) })
  if (shown.status === "full") return { text: NOT_RUN.full, notRun: true }
  const fresh = shown.status === "new" ? registry.excerpt(shown.n) : undefined
  // Written before any of it leaves the Mac, as what a search shows is.
  if (fresh !== undefined) {
    recordReads(db, { at: new Date(clock.now()).toISOString(), actor: READ_ACTOR, purposeRef: answerId, chunkIds: [said.chunk.id] })
  }
  const changed = span === undefined ? [] : changedDuring(lines, span)
  const summary = timelineSummary({ shown: fresh === undefined ? "again" : "new", n: shown.n, on, changed })
  return { text: fresh === undefined ? summary : `${wrapExcerpts([fresh])}\n${summary}`, step: { tool: "timeline", say: about, found: 1 } }
}

/**
 * Shows what a call found in its order, but the meeting in session's lines and what is gone or has changed as the model would read it,
 * which it counts, and records the chunks new to the answer. The fast path drops such a hit too: the others still say what they say.
 */
function show(context: ToolContext, found: readonly Found[], whole: boolean): Showing[] {
  const { db, clock, registry, answerId, meetingId, onStale } = context
  const before = chunksShown(registry)
  // Under a number the model was shown, a chunk is the text it was shown then, which a widening also starts from.
  const current = (chunk: ChunkRow): boolean => {
    const shownAs = before.get(chunk.id)
    return shownAs === undefined ? cutFromLive(db, chunk) : unchanged(db, shownAs)
  }
  const elsewhere = found.filter(({ chunk }) => chunk === undefined || !ofMeeting(chunk, meetingId))
  const kept = elsewhere.flatMap(({ chunk, foundBy }) => (chunk !== undefined && current(chunk) ? [{ chunk, foundBy }] : []))
  if (kept.length < elsewhere.length) onStale(elsewhere.length - kept.length)
  const showing = kept.map(({ chunk, foundBy }) => ({ chunk, shown: registry.show(chunk, { whole, foundBy }) }))
  const chunkIds = showing.flatMap(({ chunk, shown }) => (shown.status === "new" ? [chunk.id] : []))
  // Written before any of it leaves the Mac: what was read is on record whatever comes of the turn it goes with.
  recordReads(db, { at: new Date(clock.now()).toISOString(), actor: READ_ACTOR, purposeRef: answerId, chunkIds })
  return showing
}

/** The chunks the answer has shown under numbers of their own, by id, each as it was shown: a record is no chunk's excerpt. */
function chunksShown(registry: ExcerptRegistry): Map<string, ChunkRow> {
  return new Map(registry.pack().excerpts.flatMap(({ chunk, record }) => (record === undefined ? [[chunk.id, chunk] as const] : [])))
}

/** The excerpts whose text a call sends: those new to the answer, and those it shows longer than before. */
function excerptsSent(registry: ExcerptRegistry, showing: readonly Showing[]): Excerpt[] {
  return showing.flatMap(({ shown }) => {
    const excerpt = shown.status === "new" || shown.status === "whole" ? registry.excerpt(shown.n) : undefined
    return excerpt === undefined ? [] : [excerpt]
  })
}

/** What a look-up that shows no excerpt is answered: the sentence in its place, under a step that found nothing. */
function nothingShown(about: string, told: TimelineSaid): ToolRun {
  return { text: timelineSummary(told), step: { tool: "timeline", say: about, found: 0 } }
}

/**
 * The numbers of the chunk excerpts the model was shown before the round that name an item by one of its keys, compared as names
 * are: a record it looked up was found as they were.
 */
function namedBy({ registry, shownBefore }: ToolContext, keys: readonly string[]): number[] {
  const names = new Set(keys.map(foldName))
  return registry
    .pack()
    .excerpts.filter(({ n, record }) => n <= shownBefore && record === undefined)
    .flatMap(({ n, chunk, text }) => (namedKeys(`${chunk.title}\n${text}`).some((key) => names.has(foldName(key))) ? [n] : []))
}
