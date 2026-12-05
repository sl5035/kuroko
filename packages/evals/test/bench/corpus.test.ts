import { seededRandom, STOP_WORD_COUNT } from "@kuroko/core/bench"
import { describe, expect, test } from "vitest"
import {
  BENCH_ACCOUNT,
  BENCH_DIMENSIONS,
  benchChunk,
  benchQuestion,
  clusterCentres,
  clusterCount,
  SOURCE_SHARES,
  vectorNearACentre,
  wordPicker,
  WORDS_PER_CHUNK,
  COMMONEST_LEFT_OUT,
  QUESTION_WORDS
} from "../../src/bench/corpus"

function lengthOf(vector: Float32Array): number {
  return Math.hypot(...vector)
}

function cosine(a: Float32Array, b: Float32Array): number {
  return a.reduce((sum, value, i) => sum + value * (b[i] ?? 0), 0) / (lengthOf(a) * lengthOf(b))
}

/** The rank a made-up word is written with. */
function rankOf(word: string): number {
  return Number(word.slice(1))
}

describe("wordPicker", () => {
  test("draws words written w<rank>, the same ones for the same seed", () => {
    const draw = (seed: number): string[] => Array.from({ length: 50 }, wordPicker(seededRandom(seed)).word)

    expect(draw(3)).toEqual(draw(3))
    expect(draw(3)).not.toEqual(draw(4))
    expect(draw(3).every((word) => /^w\d+$/.test(word) && rankOf(word) < 20_000)).toBe(true)
  })

  test("draws a few words very often and most words seldom, as a language does", () => {
    const words = wordPicker(seededRandom(5))
    const ranks = Array.from({ length: 20_000 }, () => rankOf(words.word()))
    const share = (below: number): number => ranks.filter((rank) => rank < below).length / ranks.length

    // The word of rank n comes up in proportion to 1/n: the ten commonest are about 28% of all words, the hundred about 49%.
    expect(share(10)).toBeGreaterThan(0.24)
    expect(share(10)).toBeLessThan(0.32)
    expect(share(100)).toBeGreaterThan(0.45)
    expect(share(100)).toBeLessThan(0.54)
    expect(new Set(ranks).size).toBeGreaterThan(3_000)
  })

  test("draws a question's words from all but the commonest, as many of them as keyword search has stop words", () => {
    const words = wordPicker(seededRandom(5))
    const ranks = Array.from({ length: 5_000 }, () => rankOf(words.questionWord()))

    expect(COMMONEST_LEFT_OUT).toBe(STOP_WORD_COUNT)
    expect(Math.min(...ranks)).toBe(STOP_WORD_COUNT)
    expect(ranks.filter((rank) => rank < 1_000).length).toBeGreaterThan(ranks.length / 3)
  })

  test("draws for a question the common words that keyword search keeps, as often as a text holds them", () => {
    const words = wordPicker(seededRandom(5))
    const ranks = Array.from({ length: 5_000 }, () => rankOf(words.questionWord()))

    // Of the words past the commonest 42, those up to the hundredth are about 14%: nearly every other question of four holds one.
    const common = ranks.filter((rank) => rank < 100).length / ranks.length
    expect(common).toBeGreaterThan(0.11)
    expect(common).toBeLessThan(0.17)
  })
})

describe("the made-up vectors", () => {
  test("fall into one cluster for every 300 chunks, and never fewer than eight", () => {
    expect([1, 2_000, 2_400, 3_000, 300_000].map(clusterCount)).toEqual([8, 8, 8, 10, 1_000])
  })

  test("have the size the product starts with and unit length, centres and members alike", () => {
    const random = seededRandom(9)
    const centres = clusterCentres(random, 12)
    const members = Array.from({ length: 20 }, () => vectorNearACentre(random, centres))

    expect(centres).toHaveLength(12)
    for (const vector of [...centres, ...members]) {
      expect(vector).toHaveLength(BENCH_DIMENSIONS)
      expect(lengthOf(vector)).toBeCloseTo(1, 5)
    }
  })

  test("lie near the centre of one cluster and far from every other, some nearer their centre than others", () => {
    const random = seededRandom(9)
    const centres = clusterCentres(random, 12)

    const nearness = Array.from({ length: 200 }, () => {
      const vector = vectorNearACentre(random, centres)
      const cosines = centres.map((centre) => cosine(vector, centre)).sort((a, b) => b - a)
      return { own: cosines[0] ?? 0, next: cosines[1] ?? 0 }
    })

    expect(nearness.every(({ own, next }) => own > 0.65 && next < 0.3)).toBe(true)
    expect(Math.max(...nearness.map(({ own }) => own))).toBeGreaterThan(0.95)
    expect(Math.min(...nearness.map(({ own }) => own))).toBeLessThan(0.8)
  })
})

describe("benchChunk", () => {
  test("is a document by itself with a title of four words and a text of 150, the same for the same seed", () => {
    const chunk = benchChunk(7, seededRandom(1), wordPicker(seededRandom(1)))

    expect(chunk).toEqual(benchChunk(7, seededRandom(1), wordPicker(seededRandom(1))))
    expect(chunk).toMatchObject({
      id: "chunk-7",
      accountId: BENCH_ACCOUNT,
      unitKey: "doc:7",
      ordinal: 0,
      unitKind: "document",
      spans: [],
      textHash: "text-7",
      url: null,
      visibility: "public"
    })
    expect(chunk.title.split(" ")).toHaveLength(4)
    expect(chunk.text.split(" ")).toHaveLength(WORDS_PER_CHUNK)
    expect(chunk.ts).toMatch(/^2026-\d{2}-\d{2}T\d{2}:\d{2}:00\.000Z$/)
  })

  test("comes from each source about as often as that source's share says", () => {
    const random = seededRandom(2)
    const words = wordPicker(random)
    const counts = new Map<string, number>()
    for (let n = 0; n < 2_000; n++) {
      const { source } = benchChunk(n, random, words)
      counts.set(source, (counts.get(source) ?? 0) + 1)
    }

    expect([...counts.keys()].sort()).toEqual(Object.keys(SOURCE_SHARES).sort())
    for (const [source, share] of Object.entries(SOURCE_SHARES)) {
      expect(Math.abs((counts.get(source) ?? 0) / 2_000 - share), source).toBeLessThan(0.04)
    }
  })
})

describe("benchQuestion", () => {
  test("is four words, none among the commonest that stand for stop words, with a unit vector near a cluster", () => {
    const random = seededRandom(4)
    const centres = clusterCentres(random, 8)

    const question = benchQuestion(random, wordPicker(random), centres)

    expect(
      question.text
        .split(" ")
        .map(rankOf)
        .every((rank) => rank >= COMMONEST_LEFT_OUT)
    ).toBe(true)
    expect(question.text.split(" ")).toHaveLength(QUESTION_WORDS)
    expect(question.text.split(" ")).toHaveLength(4)
    expect(lengthOf(question.vector)).toBeCloseTo(1, 5)
    expect(Math.max(...centres.map((centre) => cosine(question.vector, centre)))).toBeGreaterThan(0.65)
  })
})
