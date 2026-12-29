import { ProviderError, type ModelRunner, type ProviderFailure } from "../models/types"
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
  setAsideEmbeddings,
  setAsideNoteEmbeddings,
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
// What a provider says of a request it will not serve however often it is sent: for a text in it, or for the request itself.
const REFUSALS: ReadonlySet<ProviderFailure> = new Set(["bad_request", "refused"])
// A text no embedding model has a reason to refuse: when this is refused too, the request is at fault and none of its texts.
const PLAIN_TEXT = "Kuroko"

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
 * vectors. A provider's failure leaves them queued and both queues at rest till they are due; a step called off leaves them due. A
 * text the provider refuses is set aside alone, and the others are embedded.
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
  /** Sets every text aside as one the model refuses. */
  setAside(error: string): void
  /** The batch as two, in order: of one text, the second is empty. */
  halves(): [Batch, Batch]
}

/** Cuts a list in two, in order; the first part is the longer by one when their number is odd. */
function halvesOf<Item>(items: Item[]): [Item[], Item[]] {
  const middle = Math.ceil(items.length / 2)
  return [items.slice(0, middle), items.slice(middle)]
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
    },
    setAside: (error) => setAsideEmbeddings(db, index, due, error),
    halves() {
      const [first, second] = halvesOf(due)
      return [chunkBatch(db, index, first), chunkBatch(db, index, second)]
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
    },
    setAside: (error) => setAsideNoteEmbeddings(db, index, due, error),
    halves() {
      const [first, second] = halvesOf(due)
      return [noteBatch(db, index, first), noteBatch(db, index, second)]
    }
  }
}

/**
 * Embeds a batch and stores its vectors, or puts it off when the provider fails; returns how many vectors it stored. A batch refused for
 * a text in it is sent again in halves until that text stands alone, which is then set aside.
 */
async function embed(seams: EmbedSeams, index: VectorIndex, whole: Batch, signal: AbortSignal | undefined): Promise<number> {
  const { clock, logger, models } = seams
  // Taken from the end. What is left here when a failure or a stop ends the work keeps its place in the queue, uncounted.
  const unsent = [whole]
  let embedded = 0
  let textRefused = false
  for (let batch = unsent.pop(); batch !== undefined; batch = unsent.pop()) {
    const startedAt = clock.monotonic()
    const { of, texts } = batch
    let vectors: Float32Array[]
    try {
      vectors = await models.embed(texts, "document", { signal, budget: "unprompted" })
    } catch (err) {
      if (!(err instanceof ProviderError)) throw err
      const { failure, status } = err
      textRefused = REFUSALS.has(failure) && (textRefused || (await takesPlainText(models, signal)))
      // Called off by whoever runs the step, the request says nothing of the provider: the texts keep their place, uncounted.
      if (signal?.aborted === true) return embedded
      if (textRefused && texts.length > 1) {
        const [first, second] = batch.halves()
        unsent.push(second, first)
        continue
      }
      if (textRefused) {
        batch.setAside(failure)
        logger.warn("ingest", "embed_refused", { model: index.model, [of]: texts.length, failure, status })
        continue
      }
      const now = clock.now()
      const waitOf = (attempts: number): number => retryDelayMs(attempts, err.retryAfterMs)
      batch.postpone((attempts) => isoTime(now + waitOf(attempts)), failure)
      const waitMs = Math.max(...batch.attempts.map(waitOf))
      logger.warn("ingest", "embed_failed", { model: index.model, [of]: texts.length, failure, status, waitMs })
      return embedded
    }
    // A vector stored against the wrong chunk or note would be found by another's words.
    if (vectors.length !== texts.length)
      throw new KurokoError(`the embedding model gave ${vectors.length} vectors for ${texts.length} texts`)
    const stored = batch.store(vectors, isoTime(clock.now()))
    logger.info("ingest", "embedded", {
      model: index.model,
      [of]: texts.length,
      embedded: stored,
      durationMs: Math.round(clock.monotonic() - startedAt)
    })
    embedded += stored
  }
  return embedded
}

/** Whether the provider embeds a text that nothing is wrong with: it then refused a text of the request before, and not the request. */
async function takesPlainText(models: ModelRunner, signal: AbortSignal | undefined): Promise<boolean> {
  try {
    await models.embed([PLAIN_TEXT], "document", { signal, budget: "unprompted" })
    return true
  } catch (err) {
    if (!(err instanceof ProviderError)) throw err
    return false
  }
}

/** How long a chunk or a note waits after a failed try: what the provider asked for when it said, else longer with each failure it has had. */
function retryDelayMs(attempts: number, askedMs: number | undefined): number {
  const waitMs = askedMs === undefined ? FIRST_RETRY_MS * 2 ** attempts : Math.max(askedMs, SHORTEST_RETRY_MS)
  return Math.min(waitMs, LONGEST_RETRY_MS)
}
