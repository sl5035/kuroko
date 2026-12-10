import { ProviderError, type ModelRunner } from "../models/types"
import type { Clock } from "../platform/clock"
import { KurokoError } from "../platform/errors"
import type { Logger } from "../platform/logger"
import type { Db } from "../store/database"
import {
  dueEmbeddings,
  ensureVectorIndex,
  nextEmbeddingAt,
  postponeEmbeddings,
  queueUnembedded,
  writeVectors,
  type DueEmbedding,
  type VectorIndex
} from "../store/vectors"
import { isoTime } from "./encoding"

/** What tells which embedding model is in use and finds its index. */
export interface IndexSeams {
  db: Db
  clock: Clock
  models: Pick<ModelRunner, "embedding">
}

/** What the embedding worker is handed. */
export interface EmbedSeams {
  db: Db
  clock: Clock
  logger: Logger
  models: ModelRunner
}

export interface EmbedResult {
  /** Chunks whose vector was stored. */
  embedded: number
  /** Whether chunks are due now, so that the step is worth taking again at once. */
  more: boolean
  /** While the queue rests after a failure, the time from which it can be taken from again; null otherwise. */
  retryAt: string | null
}

/** The most chunks one step sends to the embedding model. */
export const EMBED_BATCH_SIZE = 64

// A chunk whose embedding failed waits 30 seconds, then twice as long after each further failure, and never over half an hour,
// whatever wait the provider asked for: one chunk that is put off rests the whole queue.
const FIRST_RETRY_MS = 30_000
const LONGEST_RETRY_MS = 30 * 60_000
// A provider that asks for no wait at all is still given this long, so that a step taken again at once cannot hammer it.
const SHORTEST_RETRY_MS = 1_000
const QUEUE_PAGE_SIZE = 2_000

/** What a chunk is embedded as: its title, a line break, and its text. */
export function embeddingText({ title, text }: { title: string; text: string }): string {
  return `${title}\n${text}`
}

/**
 * The index of the embedding model in use, made when it is missing. Undefined when no embedding model is configured or
 * the vector extension is not loaded: then nothing is embedded, and search is by keyword.
 */
export function vectorIndexInUse({ db, clock, models }: IndexSeams): VectorIndex | undefined {
  const embedding = models.embedding()
  return embedding === null ? undefined : ensureVectorIndex(db, embedding, isoTime(clock.now()))
}

/**
 * One step of the embedding worker: embeds the chunks that are due, at most 64, and stores their vectors. A failure of the
 * provider leaves them queued and the whole queue at rest until they are due again; a step its signal calls off leaves them due.
 */
export async function embedBatch(seams: EmbedSeams, signal?: AbortSignal): Promise<EmbedResult> {
  const { db, clock } = seams
  const index = vectorIndexInUse(seams)
  if (index === undefined) return { embedded: 0, more: false, retryAt: null }
  const due = dueEmbeddings(db, index, { now: isoTime(clock.now()), limit: EMBED_BATCH_SIZE })
  const embedded = due.length === 0 ? 0 : await embed(seams, index, due, signal)
  const next = nextEmbeddingAt(db, index)
  const now = isoTime(clock.now())
  return { embedded, more: next !== undefined && next <= now, retryAt: next !== undefined && next > now ? next : null }
}

/**
 * Queues every chunk that the index in use holds no current vector of, and returns how many: for a start, and for when a
 * key is added after sources were loaded. It works through the chunks a page at a time, with a turn of the event loop after each.
 */
export async function queueAllUnembedded(seams: IndexSeams): Promise<number> {
  const { db, clock } = seams
  const index = vectorIndexInUse(seams)
  if (index === undefined) return 0
  let queued = 0
  let afterRowid = 0
  for (;;) {
    const page = queueUnembedded(db, index, { afterRowid, limit: QUEUE_PAGE_SIZE }, isoTime(clock.now()))
    if (page === undefined) return queued
    queued += page.queued
    afterRowid = page.lastRowid
    // One page, then the event loop gets its turn: live work never waits for more than a page of this.
    await clock.turn()
  }
}

/** Embeds the chunks and stores their vectors, or puts the chunks off when the provider fails; returns how many vectors it stored. */
async function embed(
  { db, clock, logger, models }: EmbedSeams,
  index: VectorIndex,
  due: DueEmbedding[],
  signal: AbortSignal | undefined
): Promise<number> {
  const startedAt = clock.monotonic()
  let vectors: Float32Array[]
  try {
    vectors = await models.embed(due.map(embeddingText), "document", { signal, budget: "unprompted" })
  } catch (err) {
    if (!(err instanceof ProviderError)) throw err
    // Called off by whoever runs the step, the request says nothing of the provider: the chunks keep their place, uncounted.
    if (signal?.aborted === true) return 0
    const now = clock.now()
    const waits = due.map(({ chunkRowid, attempts }) => ({ chunkRowid, waitMs: retryDelayMs(attempts, err.retryAfterMs) }))
    postponeEmbeddings(
      db,
      index,
      waits.map(({ chunkRowid, waitMs }) => ({ chunkRowid, nextAt: isoTime(now + waitMs) })),
      err.failure
    )
    const waitMs = Math.max(...waits.map((wait) => wait.waitMs))
    logger.warn("ingest", "embed_failed", { model: index.model, chunks: due.length, failure: err.failure, status: err.status, waitMs })
    return 0
  }
  // A vector stored against the wrong chunk would be found by another chunk's words.
  if (vectors.length !== due.length) throw new KurokoError(`the embedding model gave ${vectors.length} vectors for ${due.length} texts`)
  const made = due.flatMap(({ chunkRowid, textHash }, position) => {
    const vector = vectors[position]
    return vector === undefined ? [] : [{ chunkRowid, textHash, vector }]
  })
  const embedded = writeVectors(db, index, made, isoTime(clock.now()))
  logger.info("ingest", "embedded", {
    model: index.model,
    chunks: due.length,
    embedded,
    durationMs: Math.round(clock.monotonic() - startedAt)
  })
  return embedded
}

/** How long a chunk waits after a failed try: what the provider asked for when it said, else longer with each failure it has had. */
function retryDelayMs(attempts: number, askedMs: number | undefined): number {
  const waitMs = askedMs === undefined ? FIRST_RETRY_MS * 2 ** attempts : Math.max(askedMs, SHORTEST_RETRY_MS)
  return Math.min(waitMs, LONGEST_RETRY_MS)
}
