import { RANK_LEGS, type RankLeg } from "@kuroko/protocol"
import type { Db } from "../store/database"
import { chunkSettlements } from "../store/notes"
import type { KeywordHit } from "./keyword"
import { createSearchLegs, legStatuses, type LegsFound, type RetrieverDependencies } from "./retrieval"
import type { Ranking, RetrievalLeg, RetrievedChunk, RetrieveInput } from "./types"
import { meaningScores, nearestChunks, nearestNoteChunks, type MeaningScore } from "./vectors"

/** How many chunks the legs by key and by word bring to a ranking. */
export const WORD_DEPTH = 100
/**
 * How many chunks each search by meaning keeps by sign bits to be scored by their whole vectors: of all chunks, of those no reading found
 * settling nothing, and by their notes. Every chunk the legs bring is scored by its own vector and every note of it.
 */
export const MEANING_CANDIDATES = 400

/** A chunk as a ranking places it, with why it stands there. */
export interface RankedChunk extends RetrievedChunk {
  /** Whether the question names the chunk's item by key. */
  named: boolean
  /**
   * Whether it settles something: true where a reading found a statement in it or it is an issue's or a pull request's own record, false
   * where a reading found none, null where it was not read. Only false puts it behind.
   */
  settled: boolean | null
  /** The cosine of the chunk's own vector with the question's, and of its nearest note's; null where it has none, or none was asked. */
  own: number | null
  note: number | null
  /** The legs that found it. */
  found: RankLeg[]
}

/** A ranking with the reasons of each hit. */
export interface Ranked extends Ranking {
  hits: RankedChunk[]
}

/** A chunk the search by meaning scored, and whether its own first pass or that of its notes found it. */
interface MeaningFound extends MeaningScore {
  byChunk: boolean
  byNote: boolean
}

/**
 * Builds the ranking that answers rest on: the chunks of an item the question names by key first, then the rest, and in each those a
 * reading found settling nothing last; each part nearest by meaning first. A chunk lies as near as the larger of its own vector's cosine
 * with the question's and its nearest note's. Without a vector, as when search by meaning could not take part, each part keeps the order
 * the words found its chunks in.
 */
export function createRanker(dependencies: RetrieverDependencies): (input: RetrieveInput) => Promise<Ranked> {
  const { db, clock } = dependencies
  const legsOf = createSearchLegs(dependencies)
  return async (input) => {
    const { limit, filters = {}, legs } = input
    const found = await legsOf(input, WORD_DEPTH, (index, vector, words): MeaningFound[] => {
      const chunks = nearestChunks(db, index, vector, filters, MEANING_CANDIDATES)
      const byChunk = new Set([...chunks.nearest, ...chunks.ahead])
      const byNote = new Set(nearestNoteChunks(db, index, vector, filters, MEANING_CANDIDATES).chunks)
      const byWords = [...words.exact, ...words.keyword].map((hit) => hit.chunkRowid)
      return meaningScores(db, index, vector, [...new Set([...byChunk, ...byNote, ...byWords])]).map((score) => ({
        ...score,
        byChunk: byChunk.has(score.chunkRowid),
        byNote: byNote.has(score.chunkRowid)
      }))
    })
    const orderedAt = clock.monotonic()
    const hits = rankFound(db, found).slice(0, limit)
    return { hits, legs: legStatuses(legs, found.meaning.status), rankMs: found.searchMs + clock.monotonic() - orderedAt }
  }
}

/** Every chunk the legs found, in the order of the ranking. */
function rankFound(db: Db, { exact, keyword, meaning }: LegsFound<MeaningFound>): RankedChunk[] {
  const chunks = new Map<number, Candidate>()
  const take = ({ chunkRowid, chunkId }: Pick<KeywordHit, "chunkRowid" | "chunkId">): Candidate => {
    const known = chunks.get(chunkRowid) ?? { chunkRowid, chunkId, own: null, note: null, found: new Set<RankLeg>(), keywordRank: null }
    chunks.set(chunkRowid, known)
    return known
  }
  for (const scored of meaning.found) {
    const candidate = take(scored)
    candidate.own = scored.own
    candidate.note = scored.note
    if (scored.byChunk) candidate.found.add("chunk")
    if (scored.byNote) candidate.found.add("note")
  }
  for (const hit of exact) take(hit).found.add("exact")
  keyword.forEach((hit, rank) => {
    const candidate = take(hit)
    candidate.found.add("keyword")
    candidate.keywordRank = rank
  })
  const settles = chunkSettlements(db, [...chunks.keys()])
  const placed = [...chunks.values()].map((candidate) => {
    const settled = settles.get(candidate.chunkRowid) ?? null
    return { candidate, settled, group: groupOf(candidate.found.has("exact"), settled), meaning: meaningOf(candidate) }
  })
  return placed.sort(inOrder).map(({ candidate, settled, meaning }) => {
    const { chunkRowid, chunkId, own, note, found } = candidate
    const named = found.has("exact")
    const legs = retrievalLegs(found)
    return { chunkRowid, chunkId, score: meaning ?? 0, legs, named, settled, own, note, found: RANK_LEGS.filter((leg) => found.has(leg)) }
  })
}

/** A chunk a leg found, with what the legs said of it. */
interface Candidate extends Pick<MeaningScore, "chunkRowid" | "chunkId" | "own" | "note"> {
  found: Set<RankLeg>
  /** Its place in the keyword leg's list, from 0; null where that leg did not find it. */
  keywordRank: number | null
}

interface Placed {
  candidate: Candidate
  settled: boolean | null
  group: number
  meaning: number | null
}

/** The group a chunk is ranked in: the named item's chunks first, and in each part those a reading found settling nothing last. */
function groupOf(named: boolean, settled: boolean | null): number {
  return (named ? 0 : 2) + (settled === false ? 1 : 0)
}

/** How near a chunk lies by meaning: the larger of its own cosine and its nearest note's; null where it has neither. */
function meaningOf({ own, note }: Pick<Candidate, "own" | "note">): number | null {
  if (own === null) return note
  return note === null ? own : Math.max(own, note)
}

/**
 * The ranking's order: by group, then nearest by meaning; a chunk with no score comes after those with one, and among those the keyword
 * leg's order holds. Equals come in the order of their rows.
 */
function inOrder(first: Placed, second: Placed): number {
  if (first.group !== second.group) return first.group - second.group
  if (first.meaning !== null && second.meaning !== null) return second.meaning - first.meaning || byRow(first, second)
  if (first.meaning !== null) return -1
  if (second.meaning !== null) return 1
  return wordRank(first) - wordRank(second) || byRow(first, second)
}

function wordRank({ candidate }: Placed): number {
  return candidate.keywordRank ?? Number.MAX_SAFE_INTEGER
}

function byRow(first: Placed, second: Placed): number {
  return first.candidate.chunkRowid - second.candidate.chunkRowid
}

/** The legs of the hybrid search that found a chunk: its own vector and its notes are both search by meaning. */
function retrievalLegs(found: ReadonlySet<RankLeg>): RetrievalLeg[] {
  const legs: RetrievalLeg[] = []
  if (found.has("exact")) legs.push("exact")
  if (found.has("keyword")) legs.push("keyword")
  if (found.has("chunk") || found.has("note")) legs.push("vector")
  return legs
}
