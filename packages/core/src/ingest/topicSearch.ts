import type { EmbedQueries, Retrieve, RetrievedChunk } from "../index/types"
import { PREDICATES } from "../ledger/predicates"
import { localDay } from "../platform/clock"
import { foldName } from "../store/aliases"
import { readChunk, type UnitRef } from "../store/chunks"
import type { Db } from "../store/database"
import type { BudgetClass } from "../store/modelCalls"
import { chunkDecisionQuotes, chunkTopics, topicDecisionClaims } from "../store/topics"
import { decisionInForce, type DecisionSearch } from "./decisions"
import type { DecisionEntry, ExtractContext } from "./extractContext"

/** The core's own search, by which a decision whose question names no topic looks for the topic it may belong to. */
export interface TopicSearch {
  retrieve: Retrieve
  embedQueries: EmbedQueries
}

/** The most topics a decision is put to the verdict against, best-ranked first. */
export const MOST_TOPICS_FOUND = 3
/** The most decisions on record a reading is shown. */
export const MOST_KNOWN_DECISIONS = 8
/** A unit's words are searched in slices of at least this many characters, and in at most MOST_SLICES of them. */
export const SLICE_CHARS = 1_000
export const MOST_SLICES = 4
// Few chunks state a decision: a search looks this far down its hits for the topics they state.
const HITS_SEARCHED = 20

/**
 * The topics the chunks each search finds state, by the place of the decision it was made for: at most MOST_TOPICS_FOUND, best-ranked
 * first, and none from a chunk of the unit being read, whose topics its reading replaces. Every query is embedded in one request.
 */
export async function topicsFound(
  { db, search }: { db: Db; search: TopicSearch },
  unit: UnitRef,
  searches: readonly DecisionSearch[],
  options: { budget: BudgetClass; purposeRef: string; signal?: AbortSignal }
): Promise<Map<string, string[]>> {
  const { budget, signal } = options
  const vectors = await search.embedQueries(
    searches.map(({ query }) => query),
    options
  )
  const found = new Map<string, string[]>()
  for (const [index, { placeId, query }] of searches.entries()) {
    const { hits } = await search.retrieve({ query, limit: HITS_SEARCHED, vector: vectors[index] ?? "failed", budget, signal })
    found.set(placeId, statedTopics(db, unit, query, hits))
  }
  return found
}

/**
 * The topics the hits state, each once in the order of the hits and, within a hit, of how many of the query's words each decision holds:
 * at most MOST_TOPICS_FOUND, passing over the unit's own chunks.
 */
function statedTopics(db: Db, unit: UnitRef, query: string, hits: readonly RetrievedChunk[]): string[] {
  const asked = new Set(wordsOf(query))
  const held = (quote: string): number => new Set(wordsOf(quote).filter((word) => asked.has(word))).size
  const topics: string[] = []
  for (const hit of hits) {
    const chunk = readChunk(db, hit.chunkId)
    if (chunk === undefined || isOfUnit(chunk, unit)) continue
    const decisions = chunkDecisionQuotes(db, chunk).toSorted((a, b) => held(b.quote) - held(a.quote))
    for (const { topicId } of decisions) if (!topics.includes(topicId)) topics.push(topicId)
    if (topics.length >= MOST_TOPICS_FOUND) break
  }
  return topics.slice(0, MOST_TOPICS_FOUND)
}

function wordsOf(text: string): string[] {
  return foldName(text).split(" ")
}

function isOfUnit(chunk: UnitRef, unit: UnitRef): boolean {
  return chunk.accountId === unit.accountId && chunk.source === unit.source && chunk.unitKey === unit.unitKey
}

/**
 * The decisions on record that a unit's words may bear on: the topics stated by the chunks a search of each slice of its words finds,
 * but for the unit's own, taken in turn from each slice's hits by rank, each once, at most MOST_KNOWN_DECISIONS. Each is shown by the question its topic goes
 * by and its decision in force or, with none, its newest open proposal. Every slice is embedded in one request.
 */
export async function decisionsOnRecord(
  { db, search, timeZone }: { db: Db; search: TopicSearch; timeZone: string },
  context: Pick<ExtractContext, "unit" | "title" | "before" | "lines">,
  options: { budget: BudgetClass; purposeRef: string; signal?: AbortSignal }
): Promise<DecisionEntry[]> {
  const { budget, signal } = options
  const slices = slicesOf([context.title, ...[...context.before, ...context.lines].map(({ text }) => text)])
  if (slices.length === 0) return []
  const vectors = await search.embedQueries(slices, options)
  const ranked: string[][] = []
  for (const [index, query] of slices.entries()) {
    const { hits } = await search.retrieve({ query, limit: HITS_SEARCHED, vector: vectors[index] ?? "failed", budget, signal })
    ranked.push(
      hits.flatMap((hit) => {
        const chunk = readChunk(db, hit.chunkId)
        return chunk === undefined || isOfUnit(chunk, context.unit) ? [] : chunkTopics(db, chunk)
      })
    )
  }
  const entries: DecisionEntry[] = []
  for (const topicId of inTurn(ranked)) {
    if (entries.length >= MOST_KNOWN_DECISIONS) break
    const entry = entryOf(db, topicId, timeZone)
    if (entry !== undefined) entries.push({ id: `D${entries.length + 1}`, ...entry })
  }
  return entries
}

/** A topic as a reading is shown it; undefined for one with no question kept or nothing in force or proposed. */
function entryOf(db: Db, topicId: string, timeZone: string): Omit<DecisionEntry, "id"> | undefined {
  const claims = topicDecisionClaims(db, topicId).toSorted((a, b) => a.effectiveFrom.localeCompare(b.effectiveFrom))
  const question = (claims.find((claim) => claim.question?.names === true) ?? claims.find((claim) => claim.question !== null))?.question
  const standing = decisionInForce(db, topicId, [], true)
  if (question === undefined || question === null || standing === undefined) return undefined
  const { accountId, source, objectId, tier, valueText, effectiveFrom } = standing
  return {
    topicId,
    question: question.question,
    text: valueText,
    state: tier <= PREDICATES.decision.authoritativeTier ? "decided" : "proposed",
    since: localDay(Date.parse(effectiveFrom), timeZone),
    object: { accountId, source, objectId }
  }
}

/** Each topic once, the first of every list, then the second of every list, and so on. */
function inTurn(lists: readonly (readonly string[])[]): string[] {
  const taken = new Set<string>()
  const longest = Math.max(0, ...lists.map((list) => list.length))
  for (let place = 0; place < longest; place += 1) {
    for (const list of lists) {
      const topic = list[place]
      if (topic !== undefined) taken.add(topic)
    }
  }
  return [...taken]
}

/**
 * Texts joined line by line into slices of at least SLICE_CHARS characters, longer where that would make more than MOST_SLICES; a line
 * longer than a slice is a slice of its own. Blank texts are left out.
 */
function slicesOf(texts: readonly string[]): string[] {
  const kept = texts.map((text) => text.replace(/\s+/g, " ").trim()).filter((text) => text !== "")
  const total = kept.reduce((sum, text) => sum + text.length, 0)
  const size = Math.max(SLICE_CHARS, Math.ceil(total / MOST_SLICES))
  const slices: string[] = []
  let slice = ""
  for (const text of kept) {
    if (slice !== "" && slice.length + 1 + text.length > size) {
      slices.push(slice)
      slice = ""
    }
    slice = slice === "" ? text : `${slice}\n${text}`
  }
  if (slice !== "") slices.push(slice)
  return slices
}
