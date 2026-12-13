import type { BudgetClass } from "../store/modelCalls"

export interface RetrievalFilters {
  sources?: string[]
  /** Inclusive bounds on a chunk's time, as UTC strings. */
  since?: string
  until?: string
  /** A meeting whose own lines are left out: for a question asked in it, what was just said there is no evidence. */
  exceptMeeting?: string
}

export type RetrievalLeg = "exact" | "keyword" | "vector"

/** One search result: a chunk, how well it matched after fusion, and the legs that found it. */
export interface RetrievedChunk {
  chunkId: string
  chunkRowid: number
  score: number
  legs: RetrievalLeg[]
}

/**
 * How a leg of the search ended. Only "ok" and "partial" contributed results: "partial" is a search by meaning that could not reach
 * every chunk, some of them having no vector yet. "off" means the leg had nothing to search with, or was not asked for.
 */
export type LegStatus = "ok" | "partial" | "off" | "timed_out" | "failed"

/** A query's vector, made before its search with those of other queries, or why there is none, as its leg by meaning then ends. */
export type QueryVector = Float32Array | Exclude<LegStatus, "ok" | "partial">

export interface Retrieval {
  hits: RetrievedChunk[]
  legs: Record<RetrievalLeg, LegStatus>
}

export interface RetrieveInput {
  query: string
  limit: number
  filters?: RetrievalFilters
  /** Only these legs search; every leg when omitted. What each leg alone finds is what an evaluation compares. */
  legs?: readonly RetrievalLeg[]
  /**
   * The query's vector when it was made beforehand: the search then asks the embedding model nothing, and its leg by meaning
   * ends as this says.
   */
  vector?: QueryVector
  /** Who the search is for: the embedding of its question is metered as this. */
  budget: BudgetClass
  signal?: AbortSignal
}

/** Searches what the sources hold. It never fails because search by meaning could not take part. */
export type Retrieve = (input: RetrieveInput) => Promise<Retrieval>

/** A search's hits in the order of the ranking by notes, and how long the ranking took without the wait for the question's vector. */
export interface Ranking extends Retrieval {
  rankMs: number
}

/** Ranks what the sources hold for a question. It never fails because search by meaning could not take part. */
export type Rank = (input: RetrieveInput) => Promise<Ranking>

/**
 * Makes the vectors of several queries in one request to the embedding model, one for each query, in their order. It never
 * fails for the provider: each then says why it has none. It rejects only with the signal's reason, when that aborts.
 */
export type EmbedQueries = (
  queries: readonly string[],
  options: { budget: BudgetClass; signal?: AbortSignal; purposeRef?: string }
) => Promise<QueryVector[]>
