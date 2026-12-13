import { RANK_LEGS, type RankLeg } from "@kuroko/protocol"
import type { Db } from "../store/database"
import { chunkSettlements } from "../store/notes"
import { RANK_CONSTANT } from "./fusion"
import type { KeywordHit } from "./keyword"
import { createSearchLegs, legStatuses, type LegsFound, type RetrieverDependencies } from "./retrieval"
import type { Ranking, RetrievalLeg, RetrievedChunk, RetrieveInput } from "./types"
import { meaningScores, nearestChunks, nearestNoteChunks, type MeaningScore } from "./vectors"

/** How many chunks the legs by key and by word bring to a ranking. */
export const WORD_DEPTH = 100
/**
 * How many of all chunks the search by meaning keeps by sign bits to be scored by their whole vectors. Every chunk the legs bring is scored
 * by its own vector and every note of it.
 */
export const MEANING_CANDIDATES = 1_600
/**
 * How many chunks it keeps besides by sign bits, of each of two kinds: the nearest of those no reading found settling nothing, and those
 * whose notes lie nearest. The nearest of all mostly hold them already, so fewer are kept.
 */
export const SETTLING_CANDIDATES = 400
/** How many of the chunks nearest by meaning add their place to a chunk's score, as the keyword leg's hits add theirs. */
export const MEANING_PLACES = 100
/**
 * How many chunks of the plain fusion of the keyword leg and the chunks' own vectors follow the named item's at once, whatever they
 * settle: what a hybrid search puts first stays in reach when the reading found it settling nothing.
 */
export const RESERVED = 3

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
  /** Whether it is one of the first chunks of the plain fusion, which follow the named item's whatever they settle. */
  reserved: boolean
}

/** A ranking with the reasons of each hit. */
export interface Ranked extends Ranking {
  hits: RankedChunk[]
}

/** A chunk the search by meaning scored, whether its own first pass or that of its notes found it, and what it settles. */
interface MeaningFound extends MeaningScore {
  byChunk: boolean
  byNote: boolean
  settled: boolean | null
}

/**
 * Builds the ranking that answers rest on: the chunks of an item the question names by key first, then the first three a hybrid search
 * would give, then the rest, those a reading found settling nothing last. A chunk lies as near as the larger of its own vector's cosine
 * with the question's and its nearest note's, and each part is ordered by reciprocal rank over its place among the 100 nearest chunks and
 * its place in the keyword leg's list.
 */
export function createRanker(dependencies: RetrieverDependencies): (input: RetrieveInput) => Promise<Ranked> {
  const { db, clock } = dependencies
  const legsOf = createSearchLegs(dependencies)
  return async (input) => {
    const { limit, filters = {}, legs } = input
    const found = await legsOf(input, WORD_DEPTH, (index, vector, words): MeaningFound[] => {
      const rows = nearestChunks(db, index, vector, filters)
      const byNote = new Set(nearestNoteChunks(db, index, vector, filters, SETTLING_CANDIDATES).chunks)
      const byWords = [...words.exact, ...words.keyword].map((hit) => hit.chunkRowid)
      const settles = chunkSettlements(db, [...new Set([...rows, ...byNote, ...byWords])])
      const ahead = rows.filter((rowid) => settles.get(rowid) !== false)
      const byChunk = new Set([...rows.slice(0, MEANING_CANDIDATES), ...ahead.slice(0, SETTLING_CANDIDATES)])
      return meaningScores(db, index, vector, [...new Set([...byChunk, ...byNote, ...byWords])]).map((score) => ({
        ...score,
        byChunk: byChunk.has(score.chunkRowid),
        byNote: byNote.has(score.chunkRowid),
        settled: settles.get(score.chunkRowid) ?? null
      }))
    })
    const orderedAt = clock.monotonic()
    const hits = rankFound(db, found, limit)
    return { hits, legs: legStatuses(legs, found.meaning.status), rankMs: found.searchMs + clock.monotonic() - orderedAt }
  }
}

/** The first `limit` chunks the legs found, in the order of the ranking. */
function rankFound(db: Db, { exact, keyword, meaning }: LegsFound<MeaningFound>, limit: number): RankedChunk[] {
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
    candidate.settled = scored.settled
    if (scored.byChunk) candidate.found.add("chunk")
    if (scored.byNote) candidate.found.add("note")
  }
  for (const hit of exact) take(hit).found.add("exact")
  keyword.forEach((hit, rank) => {
    const candidate = take(hit)
    candidate.found.add("keyword")
    candidate.keywordRank = rank
  })
  // The search by meaning asked what each chunk it scored settles; the others, all of them where it could not run, are asked here.
  const unasked = [...chunks.values()].filter((candidate) => candidate.settled === undefined)
  const settles = chunkSettlements(
    db,
    unasked.map((candidate) => candidate.chunkRowid)
  )
  const placed = [...chunks.values()].map((candidate) => {
    const settled = candidate.settled === undefined ? (settles.get(candidate.chunkRowid) ?? null) : candidate.settled
    return { candidate, settled, group: groupOf(candidate.found.has("exact"), settled), meaning: meaningOf(candidate), score: 0 }
  })
  const nearest = placed.filter((chunk) => chunk.meaning !== null).sort(byMeaning)
  const meaningPlace = new Map(nearest.slice(0, MEANING_PLACES).map((chunk, place) => [chunk.candidate.chunkRowid, place]))
  for (const chunk of placed) chunk.score = worth(meaningPlace.get(chunk.candidate.chunkRowid)) + worth(chunk.candidate.keywordRank)
  const reserve = reserveOf(placed)
  const ordered = placed.sort(inOrder)
  const named = ordered.filter((chunk) => chunk.candidate.found.has("exact"))
  const rest = ordered.filter((chunk) => !chunk.candidate.found.has("exact") && !reserve.includes(chunk))
  return [...named, ...reserve, ...rest].slice(0, limit).map((chunk) => {
    const { candidate, settled, score } = chunk
    const { chunkRowid, chunkId, own, note, found } = candidate
    const legs = retrievalLegs(found)
    const reserved = reserve.includes(chunk)
    return {
      chunkRowid,
      chunkId,
      score,
      legs,
      named: found.has("exact"),
      settled,
      own,
      note,
      found: RANK_LEGS.filter((leg) => found.has(leg)),
      reserved
    }
  })
}

/**
 * The first chunks no key names of the plain fusion, by reciprocal rank, of the keyword leg's list and the 100 chunks nearest by their own
 * vectors: as a hybrid search ranks them, with no note and no reading. Equals come in the order of their rows.
 */
function reserveOf(placed: readonly Placed[]): Placed[] {
  const nearest = placed.filter((chunk) => chunk.candidate.own !== null).sort(byOwn)
  const ownPlace = new Map(nearest.slice(0, MEANING_PLACES).map((chunk, place) => [chunk.candidate.chunkRowid, place]))
  return placed
    .filter((chunk) => !chunk.candidate.found.has("exact"))
    .map((chunk) => ({ chunk, plain: worth(chunk.candidate.keywordRank) + worth(ownPlace.get(chunk.candidate.chunkRowid)) }))
    .filter(({ plain }) => plain > 0)
    .sort((first, second) => second.plain - first.plain || byRow(first.chunk, second.chunk))
    .slice(0, RESERVED)
    .map(({ chunk }) => chunk)
}

/** What a place in a list, from 0, adds to a chunk's score; none where the chunk is not in the list. */
function worth(place: number | null | undefined): number {
  return place === null || place === undefined ? 0 : 1 / (RANK_CONSTANT + place + 1)
}

/** A chunk a leg found, with what the legs said of it. */
interface Candidate extends Pick<MeaningScore, "chunkRowid" | "chunkId" | "own" | "note"> {
  found: Set<RankLeg>
  /** As a ranked chunk's; undefined until it is asked. */
  settled?: boolean | null
  /** Its place in the keyword leg's list, from 0; null where that leg did not find it. */
  keywordRank: number | null
}

interface Placed {
  candidate: Candidate
  settled: boolean | null
  group: number
  meaning: number | null
  /** The reciprocal ranks of its place by meaning and in the keyword leg's list, added. */
  score: number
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

/** The ranking's order: by group, then by score; equal scores nearest by meaning first, then in the order of their rows. */
function inOrder(first: Placed, second: Placed): number {
  return first.group - second.group || second.score - first.score || byMeaning(first, second)
}

/** Nearest by meaning first, a chunk with no cosine after those with one; equals in the order of their rows. */
function byMeaning(first: Placed, second: Placed): number {
  if (first.meaning !== null && second.meaning !== null) return second.meaning - first.meaning || byRow(first, second)
  if (first.meaning !== null) return -1
  if (second.meaning !== null) return 1
  return byRow(first, second)
}

/** Nearest by its own vector first; equals in the order of their rows. */
function byOwn(first: Placed, second: Placed): number {
  return (second.candidate.own ?? 0) - (first.candidate.own ?? 0) || byRow(first, second)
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
