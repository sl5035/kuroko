import { ProviderError, type ModelRunner } from "../models/types"
import type { Clock } from "../platform/clock"
import { KurokoError } from "../platform/errors"
import type { Logger } from "../platform/logger"
import type { Db } from "../store/database"
import {
  dueEmbeddings,
  dueNoteEmbeddings,
  ensureVectorIndex,
  nextEmbeddingAt,
  postponeEmbeddings,
  postponeNoteEmbeddings,
  queueUnembedded,
  queueUnembeddedNotes,
  writeNoteVectors,
  writeVectors,
  type DueEmbedding,
  type DueNoteEmbedding,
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
  /** Chunks, or notes, whose vector was stored. */
  embedded: number
  /** Whether chunks or notes are due now, so that the step is worth taking again at once. */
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
 * One step of the embedding worker: embeds the chunks that are due, at most 64, or once none is, the notes that are, and stores their
 * vectors. A failure of the provider leaves them queued and both queues at rest until they are due again; a step its signal calls off
 * leaves them due.
 */
export async function embedBatch(seams: EmbedSeams, signal?: AbortSignal): Promise<EmbedResult> {
  const { db, clock } = seams
  const index = vectorIndexInUse(seams)
  if (index === undefined) return { embedded: 0, more: false, retryAt: null }
  const due = { now: isoTime(clock.now()), limit: EMBED_BATCH_SIZE }
  const chunks = dueEmbeddings(db, index, due)
  const notes = chunks.length > 0 ? [] : dueNoteEmbeddings(db, index, due)
  const batch = chunks.length > 0 ? chunkBatch(db, index, chunks) : noteBatch(db, index, notes)
  const embedded = batch.texts.length === 0 ? 0 : await embed(seams, index, batch, signal)
  const next = nextEmbeddingAt(db, index)
  const now = isoTime(clock.now())
  return { embedded, more: next !== undefined && next <= now, retryAt: next !== undefined && next > now ? next : null }
}

/**
 * Queues every chunk and note that the index in use holds no current vector of, and returns how many: for a start, and for when a
 * key is added after sources were loaded. It works through them a page at a time, with a turn of the event loop after each.
 */
export async function queueAllUnembedded(seams: IndexSeams): Promise<number> {
  const { db, clock } = seams
  const index = vectorIndexInUse(seams)
  if (index === undefined) return 0
  let queued = 0
  for (const queuePage of [queueUnembedded, queueUnembeddedNotes]) {
    let afterRowid = 0
    for (;;) {
      const page = queuePage(db, index, { afterRowid, limit: QUEUE_PAGE_SIZE }, isoTime(clock.now()))
      if (page === undefined) break
      queued += page.queued
      afterRowid = page.lastRowid
      // One page, then the event loop gets its turn: live work never waits for more than a page of this.
      await clock.turn()
    }
  }
  return queued
}

/** Texts taken from one of the queues, with what puts them off after a failure and what stores their vectors. */
interface Batch {
  /** What the texts are, as the log names them. */
  of: "chunks" | "notes"
  texts: string[]
  /** How often embedding each text has failed so far. */
  attempts: number[]
  /** Counts a failed try at each text and puts it off until the time `nextAt` gives for the failures it had before. */
  postpone(nextAt: (attempts: number) => string, error: string): void
  /** Stores a vector for each text, in order, and returns how many were stored. */
  store(vectors: Float32Array[], at: string): number
}

function chunkBatch(db: Db, index: VectorIndex, due: DueEmbedding[]): Batch {
  return {
    of: "chunks",
    texts: due.map(embeddingText),
    attempts: due.map((chunk) => chunk.attempts),
    postpone(nextAt, error) {
      postponeEmbeddings(
        db,
        index,
        due.map(({ chunkRowid, attempts }) => ({ chunkRowid, nextAt: nextAt(attempts) })),
        error
      )
    },
    store(vectors, at) {
      const made = due.flatMap(({ chunkRowid, textHash }, place) => {
        const vector = vectors[place]
        return vector === undefined ? [] : [{ chunkRowid, textHash, vector }]
      })
      return writeVectors(db, index, made, at)
    }
  }
}

/** A note is embedded as its sentence alone. */
function noteBatch(db: Db, index: VectorIndex, due: DueNoteEmbedding[]): Batch {
  return {
    of: "notes",
    texts: due.map((note) => note.text),
    attempts: due.map((note) => note.attempts),
    postpone(nextAt, error) {
      postponeNoteEmbeddings(
        db,
        index,
        due.map(({ noteRowid, attempts }) => ({ noteRowid, nextAt: nextAt(attempts) })),
        error
      )
    },
    store(vectors, at) {
      const made = due.flatMap(({ noteRowid, textHash }, place) => {
        const vector = vectors[place]
        return vector === undefined ? [] : [{ noteRowid, textHash, vector }]
      })
      return writeNoteVectors(db, index, made, at)
    }
  }
}

/** Embeds a batch and stores its vectors, or puts it off when the provider fails; returns how many vectors it stored. */
async function embed(
  { clock, logger, models }: EmbedSeams,
  index: VectorIndex,
  batch: Batch,
  signal: AbortSignal | undefined
): Promise<number> {
  const startedAt = clock.monotonic()
  const { of, texts } = batch
  let vectors: Float32Array[]
  try {
    vectors = await models.embed(texts, "document", { signal, budget: "unprompted" })
  } catch (err) {
    if (!(err instanceof ProviderError)) throw err
    // Called off by whoever runs the step, the request says nothing of the provider: the texts keep their place, uncounted.
    if (signal?.aborted === true) return 0
    const now = clock.now()
    const waitOf = (attempts: number): number => retryDelayMs(attempts, err.retryAfterMs)
    batch.postpone((attempts) => isoTime(now + waitOf(attempts)), err.failure)
    const waitMs = Math.max(...batch.attempts.map(waitOf))
    logger.warn("ingest", "embed_failed", { model: index.model, [of]: texts.length, failure: err.failure, status: err.status, waitMs })
    return 0
  }
  // A vector stored against the wrong chunk or note would be found by another's words.
  if (vectors.length !== texts.length) throw new KurokoError(`the embedding model gave ${vectors.length} vectors for ${texts.length} texts`)
  const embedded = batch.store(vectors, isoTime(clock.now()))
  logger.info("ingest", "embedded", {
    model: index.model,
    [of]: texts.length,
    embedded,
    durationMs: Math.round(clock.monotonic() - startedAt)
  })
  return embedded
}

/** How long a chunk or a note waits after a failed try: what the provider asked for when it said, else longer with each failure it has had. */
function retryDelayMs(attempts: number, askedMs: number | undefined): number {
  const waitMs = askedMs === undefined ? FIRST_RETRY_MS * 2 ** attempts : Math.max(askedMs, SHORTEST_RETRY_MS)
  return Math.min(waitMs, LONGEST_RETRY_MS)
}
