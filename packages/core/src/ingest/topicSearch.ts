import type { EmbedQueries, Retrieve, RetrievedChunk } from "../index/types"
import { foldName } from "../store/aliases"
import { readChunk, type UnitRef } from "../store/chunks"
import type { Db } from "../store/database"
import type { BudgetClass } from "../store/modelCalls"
import { chunkDecisionQuotes } from "../store/topics"
import type { DecisionSearch } from "./decisions"

/** The core's own search, by which a decision whose question names no topic looks for the topic it may belong to. */
export interface TopicSearch {
  retrieve: Retrieve
  embedQueries: EmbedQueries
}

/** The most topics a decision is put to the verdict against, best-ranked first. */
export const MOST_TOPICS_FOUND = 3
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
