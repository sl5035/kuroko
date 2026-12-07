import { STOP_WORD_COUNT, type ChunkRow, type Random } from "@kuroko/core/bench"

/** One question of the benchmark: the words keyword search is given, and the vector search by meaning is given. */
export interface BenchQuestion {
  text: string
  vector: Float32Array
}

/** The numbers each made-up vector has: the size the product starts with. */
export const BENCH_DIMENSIONS = 512
/** The words of a made-up chunk: about 200 tokens. */
export const WORDS_PER_CHUNK = 150
/** The made-up account every chunk of the benchmark belongs to. */
export const BENCH_ACCOUNT = "bench"
/** The sources the chunks come from, each with its share of them. */
export const SOURCE_SHARES: Readonly<Record<string, number>> = { slack: 0.4, linear: 0.2, github: 0.2, gdrive: 0.1, meeting: 0.1 }

/** The words of a made-up question, as keyword search is left with them once it has dropped its stop words. */
export const QUESTION_WORDS = 4
/**
 * How many of the commonest words no question holds. Keyword search drops its stop words and no other word, and no made-up
 * word is one of them, so as many of the commonest stand for them: a question holds every other word as often as a text does.
 */
export const COMMONEST_LEFT_OUT = STOP_WORD_COUNT

const VOCABULARY = 20_000
const TITLE_WORDS = 4
const CHUNKS_PER_CLUSTER = 300
const FEWEST_CLUSTERS = 8
// How far a vector may lie from the centre of its cluster: at the widest spread about 45 degrees, at the narrowest about 14.
const WIDEST_SPREAD = 1.7
const NARROWEST_SPREAD = 0.425
const YEAR_START = Date.UTC(2026, 0, 1)
const MINUTES_IN_A_YEAR = 365 * 24 * 60

/** What the made-up vectors are, in the words a result is kept with, so that a figure measured on them is read for no more than it is. */
export const VECTORS_ARE =
  `made up, by no embedding model: each lies near the centre of one cluster, about ${CHUNKS_PER_CLUSTER} to a cluster, and far from every ` +
  "other cluster. A question's nearest chunks are all of one cluster, which the first pass of a search by meaning cannot miss, so " +
  "recallAt10 is near 1 by construction: it shows that the two passes work together. What the first pass drops on a real embedding " +
  "model's vectors is not measured here."

/**
 * Draws words the way a language uses them: the word of rank n comes up in proportion to 1/n, so a few words are in
 * nearly every chunk and most are in few. A word is written `w<rank>`, which no stemmer takes for another word.
 */
export function wordPicker(random: Random): { word(): string; questionWord(): string } {
  const cumulative = new Float64Array(VOCABULARY)
  let total = 0
  for (let rank = 0; rank < VOCABULARY; rank++) {
    total += 1 / (rank + 1)
    cumulative[rank] = total
  }
  const rankBelow = (target: number): number => {
    let low = 0
    let high = VOCABULARY - 1
    while (low < high) {
      const middle = (low + high) >> 1
      if ((cumulative[middle] ?? total) < target) low = middle + 1
      else high = middle
    }
    return low
  }
  const commonest = cumulative[COMMONEST_LEFT_OUT - 1] ?? 0
  return {
    word: () => `w${rankBelow(random.next() * total)}`,
    questionWord: () => `w${rankBelow(commonest + random.next() * (total - commonest))}`
  }
}

/** How many clusters the vectors of so many chunks fall into: one for every 300 chunks, and never fewer than eight. */
export function clusterCount(chunks: number): number {
  return Math.max(FEWEST_CLUSTERS, Math.round(chunks / CHUNKS_PER_CLUSTER))
}

/** The centres of the clusters: unit vectors that point every which way. */
export function clusterCentres(random: Random, count: number): Float32Array[] {
  return Array.from({ length: count }, () => unit(Float32Array.from({ length: BENCH_DIMENSIONS }, () => random.next() * 2 - 1)))
}

/**
 * A unit vector near the centre of one of the clusters, picked at random, as a text about that cluster's subject would
 * get. Some lie nearer their centre than others, so that a vector's neighbours are not all equally near it.
 */
export function vectorNearACentre(random: Random, centres: readonly Float32Array[]): Float32Array {
  const centre = centres[random.int(centres.length)] ?? new Float32Array(BENCH_DIMENSIONS)
  const spread = (NARROWEST_SPREAD + random.next() * (WIDEST_SPREAD - NARROWEST_SPREAD)) / Math.sqrt(BENCH_DIMENSIONS)
  const vector = new Float32Array(BENCH_DIMENSIONS)
  for (let i = 0; i < BENCH_DIMENSIONS; i++) vector[i] = (centre[i] ?? 0) + (random.next() * 2 - 1) * spread
  return unit(vector)
}

/** The made-up chunk number `n`: a unit by itself, with a title of four words and a text of 150, from a source and a minute of 2026. */
export function benchChunk(n: number, random: Random, words: { word(): string }): ChunkRow {
  const title = Array.from({ length: TITLE_WORDS }, words.word).join(" ")
  const text = Array.from({ length: WORDS_PER_CHUNK }, words.word).join(" ")
  return {
    id: `chunk-${n}`,
    accountId: BENCH_ACCOUNT,
    source: sourceOf(random.next()),
    unitKey: `doc:${n}`,
    ordinal: 0,
    unitKind: "document",
    title,
    text,
    spans: [],
    textHash: `text-${n}`,
    metaHash: `meta-${n}`,
    url: null,
    ts: new Date(YEAR_START + random.int(MINUTES_IN_A_YEAR) * 60_000).toISOString(),
    visibility: "public",
    derivationId: "bench",
    titleObjectId: null
  }
}

/** A question of four words, none of them among the commonest that stand for stop words, with a vector near one of the clusters. */
export function benchQuestion(random: Random, words: { questionWord(): string }, centres: readonly Float32Array[]): BenchQuestion {
  return { text: Array.from({ length: QUESTION_WORDS }, words.questionWord).join(" "), vector: vectorNearACentre(random, centres) }
}

function sourceOf(draw: number): string {
  let passed = 0
  for (const [source, share] of Object.entries(SOURCE_SHARES)) {
    passed += share
    if (draw < passed) return source
  }
  return "slack"
}

/** Scales a vector to unit length, in place. Written as plain loops: it runs once for each of very many vectors. */
function unit(vector: Float32Array): Float32Array {
  let squares = 0
  for (let i = 0; i < vector.length; i++) squares += (vector[i] ?? 0) ** 2
  const length = Math.sqrt(squares)
  for (let i = 0; i < vector.length; i++) vector[i] = (vector[i] ?? 0) / length
  return vector
}
