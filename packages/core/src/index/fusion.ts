import type { RetrievalLeg, RetrievedChunk } from "./types"

/** One hit of one leg of the search; its place in the leg's list is its rank there. */
export interface RankedHit {
  chunkRowid: number
  chunkId: string
  /** How well the chunk matched in this leg alone; greater is better, on a scale of the leg's own. */
  score: number
}

/** What one leg of the search found, best first; no chunk is in it twice. */
export interface RankedList {
  leg: RetrievalLeg
  hits: readonly RankedHit[]
}

/** A leg's list with how much its scores count in a blend. */
export interface WeightedList extends RankedList {
  weight: number
}

/** What a hit adds to its chunk's fused score, given its place in its list. */
type Worth = (hit: RankedHit, index: number) => number

/** The constant of reciprocal rank fusion: the greater it is, the less the first places of a list outweigh the later ones. */
export const RANK_CONSTANT = 60

/**
 * Fuses ranked lists by reciprocal rank: a chunk scores 1 / (60 + its rank) in every list that holds it, so its places
 * count and the scales of the lists' own scores do not. Best first; equal scores come in the order of their rows.
 */
export function fuseByRank(lists: readonly RankedList[]): RetrievedChunk[] {
  return fuse(lists, () => (_hit, index) => 1 / (RANK_CONSTANT + index + 1))
}

/**
 * Fuses ranked lists by score: each list's scores are scaled to run from 0 to 1, and a chunk scores the weighted sum
 * of what it has in the lists that hold it. Best first; equal scores come in the order of their rows.
 */
export function fuseByScore(lists: readonly WeightedList[]): RetrievedChunk[] {
  return fuse(lists, ({ hits, weight }) => {
    const scores = hits.map((hit) => hit.score)
    const lowest = Math.min(...scores)
    const span = Math.max(...scores) - lowest
    // A list whose scores are all one score has no worst hit to call 0: each of its hits is its best.
    return (hit) => weight * (span === 0 ? 1 : (hit.score - lowest) / span)
  })
}

/** Adds up what each hit is worth in its list, and notes for every chunk the legs that found it, in the order of the lists. */
function fuse<L extends RankedList>(lists: readonly L[], worthIn: (list: L) => Worth): RetrievedChunk[] {
  const fused = new Map<number, RetrievedChunk>()
  for (const list of lists) {
    const worth = worthIn(list)
    list.hits.forEach((hit, index) => {
      const chunk = fused.get(hit.chunkRowid) ?? { chunkId: hit.chunkId, chunkRowid: hit.chunkRowid, score: 0, legs: [] }
      chunk.score += worth(hit, index)
      chunk.legs.push(list.leg)
      fused.set(hit.chunkRowid, chunk)
    })
  }
  return [...fused.values()].sort((a, b) => b.score - a.score || a.chunkRowid - b.chunkRowid)
}
