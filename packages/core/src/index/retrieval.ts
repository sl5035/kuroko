import type { ModelRunner } from "../models/types"
import type { Clock } from "../platform/clock"
import { errorFields, type Logger } from "../platform/logger"
import type { Db } from "../store/database"
import type { BudgetClass } from "../store/modelCalls"
import { findVectorIndex, hasVectors, nextEmbeddingAt, type VectorIndex } from "../store/vectors"
import { fuseByRank, type RankedHit } from "./fusion"
import { searchKeys, searchKeyword } from "./keyword"
import type { EmbedQueries, LegStatus, QueryVector, RetrievalFilters, RetrievalLeg, Retrieve } from "./types"
import { candidateCount, searchVectors } from "./vectors"

export interface RetrieverDependencies {
  db: Db
  clock: Clock
  logger: Logger
  models: ModelRunner
  /**
   * Whether the chunks that no queue holds are still to be looked for, as after a start or a change of the embedding model: till
   * then a chunk may lack its vector without waiting for one. Left out where no background work runs.
   */
  backlogPending?: () => boolean
}

interface VectorLeg {
  status: LegStatus
  hits: RankedHit[]
}

/** What a search by meaning is handed: the index to search, and the question's vector once the provider has made it. */
interface Asked {
  index: VectorIndex
  embedding: Promise<Float32Array | typeof FAILED>
  /** `clock.monotonic()` at the moment the search was asked for. */
  startedAt: number
  /** `clock.monotonic()` at the moment the request for the vector had left. */
  sentAt: number
  signal: AbortSignal | undefined
}

// How long the embedding model has to turn the question into a vector, from the moment its request has left: one sent
// 25 seconds or more after the last was measured at up to 870 ms. A whole search has 400 ms more, from when it is asked for.
const EMBEDDING_CAP_MS = 900
const SEARCH_CAP_MS = 1_300
// A request reaches the HTTP client some microtasks after it is asked for, and that client writes to a connection it
// has used before only after a turn of the event loop of its own: one turn for each, and the request has left.
const TURNS_TO_SEND = 2
/**
 * How many hits each leg brings to the fusion, when fewer are asked for: a chunk that both legs found, even well down
 * their lists, belongs above one that a single leg put first.
 */
export const LEG_DEPTH = 50
const FAILED = "failed"
const OK: LegStatus = "ok"
const OFF: LegStatus = "off"

/**
 * How far a search that is asked for `limit` hits looks: the hits each leg brings to the fusion, and the chunks the first
 * pass of the leg by meaning keeps for its second. In a store with no more chunks than one of them, that step leaves none out.
 */
export function searchDepths(limit: number): { perLeg: number; firstPass: number } {
  const perLeg = Math.max(limit, LEG_DEPTH)
  return { perLeg, firstPass: candidateCount(perLeg) }
}

/**
 * Builds the search the answer engine calls: the chunks of what the question names by key, the chunks that hold its words
 * and the chunks that mean what it means, fused by rank, with those found by key first. Search by meaning is cut off at
 * its time limit and never fails a search: each leg says how it ended, and that one whether it could reach every chunk.
 */
export function createRetriever({ db, clock, logger, models, backlogPending }: RetrieverDependencies): Retrieve {
  /** Whether the index holds every chunk's vector, as far as can be told at once: none waits for one or is still to be looked for. */
  function reachesEveryChunk(index: VectorIndex): boolean {
    return backlogPending?.() !== true && nextEmbeddingAt(db, index) === undefined
  }

  /** Asks for the question's vector; resolves to it, or to "failed" when the provider does not give one. It never rejects. */
  async function embedQuestion(question: string, budget: BudgetClass, signal: AbortSignal): Promise<Float32Array | typeof FAILED> {
    try {
      const [vector] = await models.embed([question], "query", { signal, budget })
      return vector ?? FAILED
    } catch (err) {
      // The isolation boundary: the search goes on by keyword. An asking called off here is no failure of the provider's.
      if (!signal.aborted) logger.warn("index", "query_embedding_failed", errorFields(err))
      return FAILED
    }
  }

  /** Waits for the question's vector as long as its time limit allows, then searches by it, and says how that ended. */
  async function searchByMeaning(
    { index, embedding, startedAt, sentAt, signal }: Asked,
    limit: number,
    filters: RetrievalFilters
  ): Promise<VectorLeg> {
    const vector = await within(clock, embedding, sentAt + EMBEDDING_CAP_MS - clock.monotonic(), signal)
    return searchByVector(index, vector ?? "timed_out", startedAt, limit, filters)
  }

  /**
   * Searches by the question's vector, unless the search has run out of time, and says how that ended. Told why there is no
   * vector, it ends so; where there is no index to search, it takes no part.
   */
  function searchByVector(
    index: VectorIndex | undefined,
    vector: QueryVector,
    startedAt: number,
    limit: number,
    filters: RetrievalFilters
  ): VectorLeg {
    if (index === undefined) return { status: OFF, hits: [] }
    if (typeof vector === "string") return { status: vector, hits: [] }
    // The legs before this one cannot be cut short, so a search they have used up is not made longer still.
    if (clock.monotonic() - startedAt >= SEARCH_CAP_MS) return { status: "timed_out", hits: [] }
    try {
      const hits = searchVectors(db, index, vector, { limit, ...filters })
      // Said with the hits: a chunk that has no vector yet is one this leg could not have found.
      return { status: reachesEveryChunk(index) ? "ok" : "partial", hits }
    } catch (err) {
      // The isolation boundary: whatever search by meaning throws is logged by name, and the search goes on by keyword.
      logger.warn("index", "vector_search_failed", errorFields(err))
      return { status: FAILED, hits: [] }
    }
  }

  return async ({ query, limit, filters = {}, legs, vector: made, budget, signal }) => {
    signal?.throwIfAborted()
    const startedAt = clock.monotonic()
    const depth = searchDepths(limit).perLeg
    const searches = (leg: RetrievalLeg): boolean => legs === undefined || legs.includes(leg)
    const index = searches("vector") ? searchableIndex(db, models) : undefined
    const asking = new AbortController()
    // Asked first, so that the provider works on the question while the legs that need no provider run. A search handed its
    // vector, or why it has none, asks for nothing.
    const asked =
      index === undefined || made !== undefined
        ? undefined
        : { index, embedding: embedQuestion(query, budget, asking.signal), startedAt, signal }
    try {
      // Those legs hold the event loop until they are done: a request that had not left by then would wait for them.
      const sentAt = asked === undefined ? startedAt : await requestSent(clock, signal)
      const exact = searches("exact") ? searchKeys(db, { query, limit: depth, ...filters }) : []
      const keyword = searches("keyword") ? searchKeyword(db, { query, limit: depth, ...filters }) : []
      const vector: VectorLeg =
        asked === undefined
          ? searchByVector(index, made ?? "off", startedAt, depth, filters)
          : await searchByMeaning({ ...asked, sentAt }, depth, filters)
      const fused = fuseByRank([
        { leg: "exact", hits: exact },
        { leg: "keyword", hits: keyword },
        { leg: "vector", hits: vector.hits }
      ])
      // A chunk of what the question names by key comes before every other, whatever its score.
      const named = fused.filter((hit) => hit.legs.includes("exact"))
      const others = fused.filter((hit) => !hit.legs.includes("exact"))
      const statuses = { exact: searches("exact") ? OK : OFF, keyword: searches("keyword") ? OK : OFF, vector: vector.status }
      return { hits: [...named, ...others].slice(0, limit), legs: statuses }
    } finally {
      // Whatever ended the search, an asking still under way has nobody left to answer.
      asking.abort()
    }
  }
}

/**
 * Builds what makes the vectors of a round's queries in one request: given up 900 ms after it left, as a search's own is, and
 * not made at all where there is no index to search by meaning.
 */
export function createQueryEmbedder({ db, clock, logger, models }: RetrieverDependencies): EmbedQueries {
  /** Asks for each query's vector in one request; resolves to them, or to "failed" unless the provider gives one each. It never rejects. */
  async function embedAll(
    queries: readonly string[],
    budget: BudgetClass,
    signal: AbortSignal,
    purposeRef: string | undefined
  ): Promise<Float32Array[] | typeof FAILED> {
    try {
      const vectors = await models.embed([...queries], "query", { budget, signal, purposeRef })
      return vectors.length === queries.length ? vectors : FAILED
    } catch (err) {
      // The isolation boundary: each search goes on by keyword. An asking called off here is no failure of the provider's.
      if (!signal.aborted) logger.warn("index", "query_embedding_failed", errorFields(err))
      return FAILED
    }
  }

  return async (queries, { budget, signal, purposeRef }) => {
    signal?.throwIfAborted()
    const each = (vector: QueryVector): QueryVector[] => queries.map(() => vector)
    if (queries.length === 0 || searchableIndex(db, models) === undefined) return each("off")
    const asking = new AbortController()
    const embedding = embedAll(queries, budget, asking.signal, purposeRef)
    try {
      await requestSent(clock, signal)
      const vectors = await within(clock, embedding, EMBEDDING_CAP_MS, signal)
      if (vectors === undefined) return each("timed_out")
      return vectors === FAILED ? each(FAILED) : vectors
    } finally {
      // Whatever ended the wait, an asking still under way has nobody left to answer.
      asking.abort()
    }
  }
}

/** The index a search by meaning can use now, or undefined: no embedding model, no vector extension, or nothing embedded yet. */
function searchableIndex(db: Db, models: Pick<ModelRunner, "embedding">): VectorIndex | undefined {
  const embedding = models.embedding()
  if (embedding === null || !db.vectorSearch) return undefined
  const index = findVectorIndex(db, embedding)
  return index !== undefined && hasVectors(db, index) ? index : undefined
}

/**
 * Gives the event loop the turns in which a request that was just asked for leaves, and resolves to the time on the clock
 * then. Rejects with the signal's reason when it has aborted meanwhile.
 */
async function requestSent(clock: Clock, signal: AbortSignal | undefined): Promise<number> {
  for (let turn = 0; turn < TURNS_TO_SEND; turn += 1) await clock.turn()
  signal?.throwIfAborted()
  return clock.monotonic()
}

/**
 * Resolves to what the work resolves to, or to undefined once `ms` have passed on the clock, at once when none is left
 * and the work is not done. Rejects with the signal's reason when it aborts first. The work itself never rejects.
 */
function within<T>(clock: Clock, work: Promise<T>, ms: number, signal: AbortSignal | undefined): Promise<T | undefined> {
  if (ms <= 0) return Promise.race([work, Promise.resolve(undefined)])
  return new Promise((resolve, reject) => {
    const finish = (settle: () => void): void => {
      stopWaiting()
      signal?.removeEventListener("abort", onAbort)
      settle()
    }
    const onAbort = (): void => finish(() => reject(signal?.reason))
    const stopWaiting = clock.setTimeout(() => finish(() => resolve(undefined)), ms)
    signal?.addEventListener("abort", onAbort, { once: true })
    void work.then((value) => finish(() => resolve(value)))
  })
}
