import { createHash } from "node:crypto"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import {
  createRanker,
  createRetriever,
  embedBatch,
  fullTable,
  homePaths,
  insertAccount,
  KurokoError,
  LEG_DEPTH,
  openStore,
  prepareHome,
  queueAllUnembedded,
  queueChunksOwedNotes,
  searchKeyword,
  searchVectors,
  seededRandom,
  vectorBytes,
  vectorIndexInUse,
  writeChunk,
  writeReading,
  type Db,
  type LlmEvent,
  type Logger,
  type ModelRunner,
  type NewNote,
  type Random,
  type VectorIndex
} from "@kuroko/core/bench"
import type { Clock } from "@kuroko/core/clock"
import { referenceRanking } from "@kuroko/core/testing"
import {
  BENCH_ACCOUNT,
  BENCH_DIMENSIONS,
  benchChunk,
  benchQuestion,
  clusterCentres,
  clusterCount,
  COMMONEST_LEFT_OUT,
  QUESTION_WORDS,
  SOURCE_SHARES,
  vectorNearACentre,
  VECTORS_ARE,
  wordPicker,
  WORDS_PER_CHUNK,
  type BenchQuestion
} from "./corpus"

export interface SearchBenchOptions {
  /** How many made-up chunks the database holds. */
  chunks: number
  /** What every random choice is drawn from: the same seed gives the same database and the same questions. */
  seed: number
  /** What times the work, and dates the result. */
  clock: Clock
  /** The folder the temporary database is made in; the system's temporary directory when omitted. */
  temporaryDir?: string
  /** Told of each stage as it begins. */
  onStage?(stage: string): void
}

/** The median and the 95th percentile of a series of timings, in milliseconds. */
export interface Latency {
  p50: number
  p95: number
}

/** A kind of search timed twice: over every chunk, and over the chunks of one source. */
export interface FilteredLatency {
  all: Latency
  oneSource: Latency
}

export interface SearchBenchResult {
  benchmark: "search"
  /** When the run ended. */
  date: string
  machine: { model: string; cores: number; memoryGb: number; platform: string; loadAverage: number }
  versions: { node: string; sqlite: string; sqliteVec: string }
  corpus: {
    seed: number
    chunks: number
    wordsPerChunk: number
    dimensions: number
    clusters: number
    /** What the vectors are, and what a figure measured on them cannot show. */
    vectors: string
    sourceShares: Record<string, number>
    /** The notes the chunks' readings wrote, each with a vector of its own, and what share of the chunks were read with none. */
    notes: number
    settlingNothing: number
  }
  build: { chunksMs: number; readingsMs: number; vectorsMs: number; databaseBytes: number }
  /**
   * Each kind of search runs `each` questions `passes` times over; of the passes' results the middle one is reported. A
   * question is `words` words, drawn as a text's are from all but the `commonestLeftOut` commonest, which stand for stop words.
   */
  queries: { each: number; passes: number; hits: number; hitsPerLeg: number; words: number; commonestLeftOut: number; sourceFilter: string }
  latencyMs: {
    keyword: FilteredLatency
    /** An exact scan of every whole vector: what search by meaning would cost without its first pass. */
    vectorExactScan: FilteredLatency
    /** Search by meaning as the product runs it: a first pass over sign bits, then the nearest scored exactly. */
    vector: FilteredLatency
    /** Keyword search and search by meaning, fused, with the question's vector at hand at once. */
    hybrid: FilteredLatency
    /** The same, asked for the 100 hits the fast path took of it before it ranked by notes. */
    hybridOf100: FilteredLatency
    /** The ranking an answer's evidence is filled from, asked for its first 100, with the question's vector at hand at once. */
    ranking: FilteredLatency
  }
  /** What the ranking's 95th percentile comes to over that of the hybrid search asked for as many hits. */
  rankingOverHybridP95: { all: number; oneSource: number }
  /**
   * How many questions' first 30 the ranking orders otherwise than a ranking that scores every chunk exactly, over every source: what its
   * first passes by sign bits cost. On these vectors the passes cannot miss much, which `corpus.vectors` says.
   */
  firstThirty: { questions: number; changed: number }
  /**
   * How much of the exact scan's ten nearest the product's search by meaning has among its own ten, on the made-up vectors:
   * a check that its two passes work together, and no measure of what the first drops on a real model's. `corpus.vectors` says why.
   */
  recallAt10: { all: number; oneSource: number }
}

type Kind = keyof SearchBenchResult["latencyMs"]

/** What one pass over the questions gave: each kind's timings, and the rows the two searches by meaning found, nearest first. */
interface Pass extends Record<Kind, Latency> {
  found: number[][]
  exact: number[][]
}

interface Seams {
  db: Db
  clock: Clock
  models: ClusterModels
}

const QUERIES_EACH = 200
// Each series is timed so many times over, and the middle result kept.
const PASSES = 3
const HITS = 10
// What the fast path takes of the ranking, and the part of it the reference is held to.
const RANKED_HITS = 100
const FIRST = 30
// About half a note to a chunk, as the reading of the practice workspaces wrote: three chunks in ten get one, one in ten two.
const ONE_NOTE_BELOW = 0.3
const TWO_NOTES_BELOW = 0.4
const READING = { version: "bench", model: "bench-reader" }
const SOURCE_FILTER = "linear"
const QUERIES: SearchBenchResult["queries"] = {
  each: QUERIES_EACH,
  passes: PASSES,
  hits: HITS,
  hitsPerLeg: LEG_DEPTH,
  words: QUESTION_WORDS,
  commonestLeftOut: COMMONEST_LEFT_OUT,
  sourceFilter: SOURCE_FILTER
}
const CHUNKS_PER_TRANSACTION = 1_000
const EXACT_TABLE = "bench_exact_scan"
const BENCH_MODEL = { model: "bench-clusters", dimensions: BENCH_DIMENSIONS }
/** The logger of the core's parts that the evaluation runs by itself, outside a core: nobody reads what they log. */
export const SILENT: Logger = { debug() {}, info() {}, warn() {}, error() {} }

/**
 * Builds a temporary database of made-up chunks with their vectors, through the store's own writers, then times keyword
 * search, search by meaning and the two fused. The database is removed when the run ends, however it ends.
 */
export async function benchSearch(options: SearchBenchOptions): Promise<SearchBenchResult> {
  const { chunks, seed, clock, temporaryDir = os.tmpdir(), onStage = () => {} } = options
  const dir = fs.mkdtempSync(path.join(temporaryDir, "kuroko-bench-"))
  const paths = homePaths(dir)
  prepareHome(paths)
  const db = openStore({ paths, clock, logger: SILENT })
  try {
    const centres = clusterCentres(seededRandom(seed + 1), clusterCount(chunks))
    const seams = { db, clock, models: new ClusterModels(seededRandom(seed + 2), centres) }
    onStage(`writing ${chunks} chunks`)
    const chunksMs = Math.round(timed(clock, () => writeChunks(db, chunks, seededRandom(seed))))
    const index = vectorIndexInUse(seams)
    if (index === undefined) throw new KurokoError("the vector extension is not loaded, so there is no search by meaning to time")
    onStage("writing their readings")
    let read = { notes: 0, settlingNothing: 0 }
    const readingsMs = Math.round(timed(clock, () => (read = writeReadings(db, clock, index, seededRandom(seed + 4)))))
    onStage("storing their vectors and their notes'")
    const vectorsStartedAt = clock.monotonic()
    await storeVectors(seams)
    const vectorsMs = Math.round(clock.monotonic() - vectorsStartedAt)
    db.exec("PRAGMA wal_checkpoint(TRUNCATE)")
    const build = { chunksMs, readingsMs, vectorsMs, databaseBytes: fs.statSync(db.file).size }
    onStage("copying the vectors for the exact scan")
    copyForExactScan(db, index)
    onStage(`timing ${QUERIES_EACH} searches of each kind, ${PASSES} times over`)
    const questions = questionsFor(seededRandom(seed + 3), centres)
    const measured = await timeSearches(seams, index, questions)
    onStage(`holding the ranking's first ${FIRST} to a ranking that scores every chunk`)
    const firstThirty = await heldToReference(seams, index, questions)
    const corpus = {
      seed,
      chunks,
      wordsPerChunk: WORDS_PER_CHUNK,
      dimensions: BENCH_DIMENSIONS,
      clusters: centres.length,
      notes: read.notes,
      settlingNothing: Math.round((read.settlingNothing / chunks) * 1000) / 1000
    }
    return {
      benchmark: "search",
      date: new Date(clock.now()).toISOString(),
      machine: machine(),
      versions: versions(db),
      corpus: { ...corpus, vectors: VECTORS_ARE, sourceShares: { ...SOURCE_SHARES } },
      build,
      queries: { ...QUERIES },
      ...measured,
      firstThirty
    }
  } finally {
    db.close()
    fs.rmSync(dir, { recursive: true, force: true })
  }
}

/** A stand-in for the model runner: a chunk's vector lies near the centre of a cluster, and a question's is the one it was made with. */
class ClusterModels implements ModelRunner {
  readonly questions = new Map<string, Float32Array>()

  constructor(
    private readonly random: Random,
    private readonly centres: readonly Float32Array[]
  ) {}

  embedding(): { model: string; dimensions: number } {
    return BENCH_MODEL
  }

  embed(texts: string[], purpose: "document" | "query"): Promise<Float32Array[]> {
    return Promise.resolve(
      texts.map((text) => (purpose === "document" ? vectorNearACentre(this.random, this.centres) : this.questionVector(text)))
    )
  }

  stream(): AsyncIterable<LlmEvent> {
    throw new KurokoError("the search benchmark calls no language model")
  }

  private questionVector(text: string): Float32Array {
    const vector = this.questions.get(text)
    if (vector === undefined) throw new KurokoError("the search benchmark was asked for the vector of a question it did not make")
    return vector
  }
}

function writeChunks(db: Db, chunks: number, random: Random): void {
  const words = wordPicker(random)
  insertAccount(db, {
    id: BENCH_ACCOUNT,
    source: "fixture",
    label: "Benchmark",
    config: {},
    status: "connected",
    createdAt: "2026-01-01T00:00:00.000Z"
  })
  for (let from = 0; from < chunks; from += CHUNKS_PER_TRANSACTION) {
    db.transaction(() => {
      for (let n = from; n < Math.min(chunks, from + CHUNKS_PER_TRANSACTION); n++) writeChunk(db, benchChunk(n, random, words))
    })
  }
}

/**
 * Queues every chunk for reading and writes each a reading as the store keeps one, with its notes queued for vectors: one note, two or
 * none, at random. Returns how many notes there are, and how many chunks settle nothing.
 */
function writeReadings(db: Db, clock: Clock, index: VectorIndex, random: Random): { notes: number; settlingNothing: number } {
  const at = new Date(clock.now()).toISOString()
  const due = { dueAt: at, meetingDueAt: at }
  for (
    let page = queueChunksOwedNotes(db, { afterRowid: 0, limit: CHUNKS_PER_TRANSACTION }, due, { loadedWorkspaces: true }, READING);
    page !== undefined;
  ) {
    page = queueChunksOwedNotes(db, { afterRowid: page.lastRowid, limit: CHUNKS_PER_TRANSACTION }, due, { loadedWorkspaces: true }, READING)
  }
  const chunks = db.all<{ chunkRowid: number; textHash: string }>(
    "SELECT rowid AS chunkRowid, text_hash AS textHash FROM chunk ORDER BY rowid"
  )
  let notes = 0
  let settlingNothing = 0
  for (let from = 0; from < chunks.length; from += CHUNKS_PER_TRANSACTION) {
    db.transaction(() => {
      for (const { chunkRowid, textHash } of chunks.slice(from, from + CHUNKS_PER_TRANSACTION)) {
        const draw = random.next()
        const count = draw < ONE_NOTE_BELOW ? 1 : draw < TWO_NOTES_BELOW ? 2 : 0
        const written = Array.from({ length: count }, (_, place): NewNote => {
          const text = `Chunk ${chunkRowid} settles its question number ${place}.`
          return { place, side: "says", text, textHash: createHash("sha256").update(text).digest("hex") }
        })
        writeReading(db, { chunkRowid, textHash, ...READING, outcome: "read", notes: written, readAt: at }, index)
        notes += count
        if (count === 0) settlingNothing += 1
      }
    })
  }
  return { notes, settlingNothing }
}

/** Queues every chunk and note and runs the embedding worker until its queue is empty: the way vectors reach the index in the product. */
async function storeVectors(seams: Seams): Promise<void> {
  await queueAllUnembedded(seams)
  while ((await embedBatch({ ...seams, logger: SILENT })).more);
}

/** Copies every vector into a table laid out for an exact scan, with its chunk's source and time: what the first pass is held against. */
function copyForExactScan(db: Db, index: VectorIndex): void {
  db.exec(
    `CREATE VIRTUAL TABLE ${EXACT_TABLE} USING vec0(embedding float[${BENCH_DIMENSIONS}] distance_metric=cosine, source text, ts integer);
     INSERT INTO ${EXACT_TABLE} (rowid, embedding, source, ts)
       SELECT scanned.rowid, whole.embedding, scanned.source, scanned.ts
       FROM ${index.name} scanned JOIN ${fullTable(index.name)} whole ON whole.rowid = scanned.rowid`
  )
}

function questionsFor(random: Random, centres: readonly Float32Array[]): BenchQuestion[] {
  const words = wordPicker(random)
  return Array.from({ length: QUERIES_EACH }, () => benchQuestion(random, words, centres))
}

/** The rows an exact scan of the whole vectors finds nearest, nearest first: the plain search the first pass stands in for. */
function searchExactly(db: Db, vector: Float32Array, sources: string[] | undefined): number[] {
  const rows = db.all<{ chunkRowid: number }>(
    `WITH nearest AS MATERIALIZED (
       SELECT rowid, distance FROM ${EXACT_TABLE} WHERE embedding MATCH ? AND k = ?
         ${sources === undefined ? "" : "AND source IN (SELECT value FROM json_each(?))"}
     )
     SELECT c.rowid AS chunkRowid FROM nearest JOIN chunk c ON c.rowid = nearest.rowid ORDER BY nearest.distance, c.rowid`,
    vectorBytes(vector),
    LEG_DEPTH,
    ...(sources === undefined ? [] : [JSON.stringify(sources)])
  )
  return rows.map((row) => row.chunkRowid)
}

async function timeSearches(
  seams: Seams,
  index: VectorIndex,
  questions: BenchQuestion[]
): Promise<Pick<SearchBenchResult, "latencyMs" | "rankingOverHybridP95" | "recallAt10">> {
  for (const question of questions) seams.models.questions.set(question.text, question.vector)
  const all: Pass[] = []
  const oneSource: Pass[] = []
  // The two series take turns, so that other work on the machine, which comes in bursts, spoils one pass of a series at most.
  for (let pass = 0; pass < PASSES; pass++) {
    all.push(await timePass(seams, index, questions, undefined))
    oneSource.push(await timePass(seams, index, questions, [SOURCE_FILTER]))
  }
  const both = (kind: Kind): FilteredLatency => ({
    all: middle(all.map((pass) => pass[kind])),
    oneSource: middle(oneSource.map((pass) => pass[kind]))
  })
  const latencyMs = {
    keyword: both("keyword"),
    vectorExactScan: both("vectorExactScan"),
    vector: both("vector"),
    hybrid: both("hybrid"),
    hybridOf100: both("hybridOf100"),
    ranking: both("ranking")
  }
  const over = (filter: keyof FilteredLatency): number =>
    Math.round((latencyMs.ranking[filter].p95 - latencyMs.hybridOf100[filter].p95) * 100) / 100
  return {
    latencyMs,
    rankingOverHybridP95: { all: over("all"), oneSource: over("oneSource") },
    recallAt10: { all: recallOf(all), oneSource: recallOf(oneSource) }
  }
}

/** How many questions' first 30, over every source, the ranking orders otherwise than the reference, which scores every chunk exactly. */
async function heldToReference(
  { db, clock, models }: Seams,
  index: VectorIndex,
  questions: BenchQuestion[]
): Promise<{ questions: number; changed: number }> {
  const rank = createRanker({ db, clock, models, logger: SILENT })
  let changed = 0
  for (const { text, vector } of questions) {
    const { hits } = await rank({ query: text, limit: FIRST, budget: "asked" })
    const reference = referenceRanking(db, index, text, vector).slice(0, FIRST)
    if (hits.some((hit, place) => hit.chunkId !== reference[place]?.chunkId) || hits.length !== reference.length) changed += 1
  }
  return { questions: questions.length, changed }
}

/**
 * Times every kind of search over the questions once, among the chunks of `sources` or among all of them. The exact scan
 * comes last: it reads every whole vector for every question, which leaves the machine as no search of the product's does.
 */
async function timePass(
  { db, clock, models }: Seams,
  index: VectorIndex,
  questions: BenchQuestion[],
  sources: string[] | undefined
): Promise<Pass> {
  const retrieve = createRetriever({ db, clock, models, logger: SILENT })
  const found: number[][] = []
  const exact: number[][] = []
  const keyword = questions.map(({ text }) => timed(clock, () => searchKeyword(db, { query: text, limit: LEG_DEPTH, sources })))
  const vector = questions.map((question) =>
    timed(clock, () => found.push(searchVectors(db, index, question.vector, { limit: LEG_DEPTH, sources }).map((hit) => hit.chunkRowid)))
  )
  const rank = createRanker({ db, clock, models, logger: SILENT })
  const hybrid: number[] = []
  const hybridOf100: number[] = []
  const ranking: number[] = []
  for (const { text } of questions) {
    const asked = { query: text, filters: { sources }, budget: "asked" } as const
    hybrid.push(await timedAsync(clock, () => retrieve({ ...asked, limit: HITS })))
    hybridOf100.push(await timedAsync(clock, () => retrieve({ ...asked, limit: RANKED_HITS })))
    ranking.push(await timedAsync(clock, () => rank({ ...asked, limit: RANKED_HITS })))
  }
  const vectorExactScan = questions.map((question) => timed(clock, () => exact.push(searchExactly(db, question.vector, sources))))
  return {
    keyword: latency(keyword),
    vectorExactScan: latency(vectorExactScan),
    vector: latency(vector),
    hybrid: latency(hybrid),
    hybridOf100: latency(hybridOf100),
    ranking: latency(ranking),
    found,
    exact
  }
}

/** Of the passes' results the middle median and the middle 95th percentile: what one disturbed pass cannot move. */
function middle(passes: Latency[]): Latency {
  const of = (pick: (pass: Latency) => number): number => passes.map(pick).toSorted((a, b) => a - b)[Math.floor(passes.length / 2)] ?? 0
  return { p50: of((pass) => pass.p50), p95: of((pass) => pass.p95) }
}

/** How much of the exact scan's ten nearest the product's search by meaning has among its own ten; every pass finds the same. */
function recallOf([pass]: Pass[]): number {
  return pass === undefined ? 1 : recallAt(HITS, pass.exact, pass.found)
}

/** How long the work took on the clock, in milliseconds. */
function timed(clock: Clock, work: () => unknown): number {
  const startedAt = clock.monotonic()
  work()
  return clock.monotonic() - startedAt
}

/** How long the work took on the clock until it settled, in milliseconds. */
async function timedAsync(clock: Clock, work: () => Promise<unknown>): Promise<number> {
  const startedAt = clock.monotonic()
  await work()
  return clock.monotonic() - startedAt
}

/** The median and the 95th percentile of the timings: for each, the smallest timing that so large a share of them does not exceed. */
export function latency(timings: number[]): Latency {
  const sorted = timings.toSorted((a, b) => a - b)
  const at = (share: number): number => Math.round((sorted[Math.ceil(share * sorted.length) - 1] ?? 0) * 100) / 100
  return { p50: at(0.5), p95: at(0.95) }
}

/** The share of each exact list's first `count` rows that the other list has among its own first `count`, over all the lists. */
function recallAt(count: number, exact: number[][], found: number[][]): number {
  let wanted = 0
  let held = 0
  exact.forEach((rows, question) => {
    const firstFound = new Set(found[question]?.slice(0, count))
    for (const row of rows.slice(0, count)) {
      wanted += 1
      if (firstFound.has(row)) held += 1
    }
  })
  return wanted === 0 ? 1 : Math.round((held / wanted) * 1000) / 1000
}

function machine(): SearchBenchResult["machine"] {
  const cpus = os.cpus()
  return {
    model: cpus[0]?.model ?? "unknown",
    cores: cpus.length,
    memoryGb: Math.round(os.totalmem() / 2 ** 30),
    platform: `${os.platform()} ${os.arch()}`,
    // How busy the machine was over the last minute: timings taken on a busy machine run long.
    loadAverage: Math.round((os.loadavg()[0] ?? 0) * 100) / 100
  }
}

function versions(db: Db): SearchBenchResult["versions"] {
  const row = db.get<{ sqlite: string; sqliteVec: string }>("SELECT sqlite_version() AS sqlite, vec_version() AS sqliteVec")
  return { node: process.version, sqlite: row?.sqlite ?? "unknown", sqliteVec: row?.sqliteVec ?? "unknown" }
}
