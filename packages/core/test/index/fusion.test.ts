import { describe, expect, test } from "vitest"
import { fuseByRank, fuseByScore, type RankedHit, type RankedList, type WeightedList } from "../../src/index/fusion"
import type { RetrievedChunk } from "../../src/index/types"

/** A made-up hit: the chunk in row `rowid`, whose id is `chunk-<rowid>`. */
function hit(rowid: number, score = 1): RankedHit {
  return { chunkRowid: rowid, chunkId: `chunk-${rowid}`, score }
}

function keyword(...hits: RankedHit[]): RankedList {
  return { leg: "keyword", hits }
}

function vector(...hits: RankedHit[]): RankedList {
  return { leg: "vector", hits }
}

/** The rows of the fused hits, best first. */
function rows(fused: RetrievedChunk[]): number[] {
  return fused.map((chunk) => chunk.chunkRowid)
}

describe("fuseByRank", () => {
  test("scores a chunk 1 / (60 + its rank) in a list, whatever the list's own scores are", () => {
    const fused = fuseByRank([keyword(hit(7, 31.5), hit(3, 0.002), hit(9, -4))])

    expect(fused).toEqual([
      { chunkId: "chunk-7", chunkRowid: 7, score: 1 / 61, legs: ["keyword"] },
      { chunkId: "chunk-3", chunkRowid: 3, score: 1 / 62, legs: ["keyword"] },
      { chunkId: "chunk-9", chunkRowid: 9, score: 1 / 63, legs: ["keyword"] }
    ])
  })

  test("adds up what a chunk scores in each list that holds it, and names the legs that found it in the order of the lists", () => {
    const fused = fuseByRank([keyword(hit(1), hit(2), hit(3)), vector(hit(3), hit(4), hit(1))])

    expect(fused).toEqual([
      { chunkId: "chunk-1", chunkRowid: 1, score: 1 / 61 + 1 / 63, legs: ["keyword", "vector"] },
      { chunkId: "chunk-3", chunkRowid: 3, score: 1 / 63 + 1 / 61, legs: ["keyword", "vector"] },
      { chunkId: "chunk-2", chunkRowid: 2, score: 1 / 62, legs: ["keyword"] },
      { chunkId: "chunk-4", chunkRowid: 4, score: 1 / 62, legs: ["vector"] }
    ])
  })

  test("puts a chunk that two legs found well down their lists above one that a single leg put first", () => {
    const filler = (from: number): RankedHit[] => Array.from({ length: 29 }, (_, n) => hit(from + n))
    const fused = fuseByRank([keyword(hit(1), ...filler(100), hit(500)), vector(hit(2), ...filler(200), hit(500))])

    expect(rows(fused).slice(0, 3)).toEqual([500, 1, 2])
    expect(fused[0]).toMatchObject({ score: 2 / 91, legs: ["keyword", "vector"] })
  })

  test("puts chunks that score the same in the order of their rows, whichever list came first", () => {
    const one = fuseByRank([keyword(hit(8), hit(5)), vector(hit(2), hit(6))])
    const other = fuseByRank([vector(hit(2), hit(6)), keyword(hit(8), hit(5))])

    expect(rows(one)).toEqual([2, 8, 5, 6])
    expect(rows(other)).toEqual([2, 8, 5, 6])
    expect(one.map((chunk) => chunk.score)).toEqual([1 / 61, 1 / 61, 1 / 62, 1 / 62])
  })

  test("takes any number of lists, and gives nothing for none or for empty ones", () => {
    const three = fuseByRank([{ leg: "exact", hits: [hit(4)] }, keyword(hit(4), hit(1)), vector(hit(1), hit(4))])

    expect(three).toEqual([
      { chunkId: "chunk-4", chunkRowid: 4, score: 1 / 61 + 1 / 61 + 1 / 62, legs: ["exact", "keyword", "vector"] },
      { chunkId: "chunk-1", chunkRowid: 1, score: 1 / 62 + 1 / 61, legs: ["keyword", "vector"] }
    ])
    expect(fuseByRank([])).toEqual([])
    expect(fuseByRank([keyword(), vector()])).toEqual([])
    expect(rows(fuseByRank([keyword(), vector(hit(3))]))).toEqual([3])
  })

  test("leaves the lists it was given as they were", () => {
    const lists = [keyword(hit(1, 5), hit(2, 4)), vector(hit(2, 0.9))]
    const before = structuredClone(lists)

    fuseByRank(lists)
    fuseByScore(lists.map((list) => ({ ...list, weight: 1 })))

    expect(lists).toEqual(before)
  })
})

describe("fuseByScore", () => {
  const weighted = (list: RankedList, weight: number): WeightedList => ({ ...list, weight })

  test("scales each list's scores to run from 0 for its worst hit to 1 for its best", () => {
    const fused = fuseByScore([weighted(keyword(hit(1, 30), hit(2, 20), hit(3, 10)), 1)])

    expect(fused).toEqual([
      { chunkId: "chunk-1", chunkRowid: 1, score: 1, legs: ["keyword"] },
      { chunkId: "chunk-2", chunkRowid: 2, score: 0.5, legs: ["keyword"] },
      { chunkId: "chunk-3", chunkRowid: 3, score: 0, legs: ["keyword"] }
    ])
  })

  test("scores a chunk the weighted sum of what it has in the lists that hold it, and names the legs that found it", () => {
    // Keyword scores run from 10 to 30, cosines from 0.2 to 0.8: on one scale neither list would count beside the other.
    const fused = fuseByScore([
      weighted(keyword(hit(1, 30), hit(2, 20), hit(3, 10)), 0.25),
      weighted(vector(hit(3, 0.8), hit(2, 0.65), hit(4, 0.2)), 0.75)
    ])

    expect(fused).toEqual([
      { chunkId: "chunk-3", chunkRowid: 3, score: expect.closeTo(0.75, 10), legs: ["keyword", "vector"] },
      { chunkId: "chunk-2", chunkRowid: 2, score: expect.closeTo(0.25 * 0.5 + 0.75 * 0.75, 10), legs: ["keyword", "vector"] },
      { chunkId: "chunk-1", chunkRowid: 1, score: 0.25, legs: ["keyword"] },
      { chunkId: "chunk-4", chunkRowid: 4, score: 0, legs: ["vector"] }
    ])
  })

  test("the weights decide which list a chunk found by one leg alone is ranked by", () => {
    const lists = [keyword(hit(1, 9), hit(2, 1)), vector(hit(3, 0.9), hit(4, 0.1))] as const

    expect(rows(fuseByScore([weighted(lists[0], 0.8), weighted(lists[1], 0.2)]))).toEqual([1, 3, 2, 4])
    expect(rows(fuseByScore([weighted(lists[0], 0.2), weighted(lists[1], 0.8)]))).toEqual([3, 1, 2, 4])
  })

  test("counts every hit of a list whose scores are all the same as that list's best", () => {
    const fused = fuseByScore([weighted(keyword(hit(5, 3), hit(2, 3)), 0.5), weighted(vector(hit(9, 0.4)), 0.5)])

    expect(fused).toEqual([
      { chunkId: "chunk-2", chunkRowid: 2, score: 0.5, legs: ["keyword"] },
      { chunkId: "chunk-5", chunkRowid: 5, score: 0.5, legs: ["keyword"] },
      { chunkId: "chunk-9", chunkRowid: 9, score: 0.5, legs: ["vector"] }
    ])
  })

  test("puts chunks that score the same in the order of their rows", () => {
    const fused = fuseByScore([weighted(keyword(hit(8, 2), hit(6, 1)), 1), weighted(vector(hit(3, 0.7), hit(4, 0.1)), 1)])

    expect(rows(fused)).toEqual([3, 8, 4, 6])
  })

  test("scales scores below zero like any others, and gives nothing for no lists or empty ones", () => {
    expect(fuseByScore([weighted(vector(hit(1, 0.5), hit(2, -0.5), hit(3, -1.5)), 2)]).map((chunk) => chunk.score)).toEqual([2, 1, 0])
    expect(fuseByScore([])).toEqual([])
    expect(fuseByScore([weighted(keyword(), 1), weighted(vector(), 1)])).toEqual([])
  })
})
