import { z } from "zod"
import { embedBatch, queueAllUnembedded, vectorIndexInUse } from "../ingest/embed"
import { enqueue, type JobHandlers } from "../ingest/jobs"
import type { ModelRunner } from "../models/types"
import type { Clock } from "../platform/clock"
import type { Logger } from "../platform/logger"
import type { Random } from "../platform/random"
import type { Db } from "../store/database"
import { openJob } from "../store/jobs"
import { nextEmbeddingAt, otherIndexes, removeIndexPart, type VectorIndex } from "../store/vectors"

/** The kind of the job that has the embedding model turn the chunks that wait into vectors, a batch to a run. */
export const EMBED_JOB = "embed"
/** The kind of the job that queues every chunk the embedding model in use holds no vector of. */
export const EMBED_BACKLOG_JOB = "embed-backlog"
/** The kind of the jobs that take away the index of an embedding model that is no longer in use, a part to a run. */
export const DROP_INDEX_JOB = "drop-vector-index"
/** The vectors one such run takes, in bytes: a run holds the event loop for a few milliseconds, whatever the size of a vector. */
export const DROP_STEP_BYTES = 256_000

const BYTES_PER_NUMBER = 4
const DROP_SCHEMA = z.strictObject({ name: z.string() })

export interface EmbeddingSeams {
  db: Db
  clock: Clock
  random: Random
  logger: Logger
  models: ModelRunner
}

/** The background work that keeps a vector beside every chunk, as jobs for the scheduler and the two ways of asking for them. */
export interface EmbeddingWork {
  handlers: JobHandlers
  /**
   * Has every chunk without a vector queued when the embedding model in use is another than at the last call: for a
   * start, and for when a key or a setting may have given the core a model. It does nothing while the model stays the same.
   */
  modelMayHaveChanged(): void
  /** Asks for the embedding worker when chunks wait for a vector: for when chunks have just been cut. */
  chunksMayWait(): void
  /** Whether a run that queues every chunk without a vector is still to come or under way: until then such a chunk may wait in no queue. */
  backlogPending(): boolean
}

/** Builds the embedding work of a core. Whoever asks for it outside a job tells the scheduler to look afterwards. */
export function createEmbeddingWork(seams: EmbeddingSeams): EmbeddingWork {
  const { db, clock, random, logger } = seams
  // The index every chunk was last queued for. With no model in use it is none, so a model that comes back is swept for again.
  let sweptFor: string | undefined

  function request(kind: string, delayMs = 0): void {
    enqueue({ db, clock, random }, { kind, key: kind, payload: {}, delayMs })
  }

  function requestDrop(name: string): void {
    enqueue({ db, clock, random }, { kind: DROP_INDEX_JOB, key: name, payload: { name } })
  }

  function chunksMayWait(): void {
    const index = vectorIndexInUse(seams)
    if (index !== undefined && nextEmbeddingAt(db, index) !== undefined) request(EMBED_JOB)
  }

  /**
   * Asks for every other index to be taken away, when the index a sweep has just gone over is still the one in use and no
   * chunk waits for it: it then holds a vector of every chunk, and going back to another model would gain nothing from its index.
   */
  function othersMayGo(swept: VectorIndex): void {
    const index = vectorIndexInUse(seams)
    if (index?.name !== swept.name || nextEmbeddingAt(db, index) !== undefined) return
    for (const { name } of otherIndexes(db, index)) requestDrop(name)
  }

  function keepsAnotherIndex(): boolean {
    const index = vectorIndexInUse(seams)
    return index !== undefined && otherIndexes(db, index).length > 0
  }

  /** One part of an index that is going. One that is in use again keeps what it holds, and with none in use nothing says which is next. */
  function dropPart(name: string): void {
    const inUse = vectorIndexInUse(seams)
    const going = inUse === undefined ? undefined : otherIndexes(db, inUse).find((index) => index.name === name)
    if (going === undefined) return
    const rows = Math.max(1, Math.floor(DROP_STEP_BYTES / (BYTES_PER_NUMBER * going.dimensions)))
    // Asked for again while a part is left: the queue gives the other jobs, and the event loop, their turn before the next.
    if (!removeIndexPart(db, going, rows)) requestDrop(name)
    else logger.info("store", "vector_index_removed", { model: going.model, dimensions: going.dimensions })
  }

  return {
    handlers: {
      [EMBED_BACKLOG_JOB]: async () => {
        const swept = vectorIndexInUse(seams)
        await queueAllUnembedded(seams)
        chunksMayWait()
        if (swept !== undefined) othersMayGo(swept)
      },
      [EMBED_JOB]: async (_payload, signal) => {
        const { more, retryAt } = await embedBatch(seams, signal)
        // Asked for again while chunks are due: the queue gives the other jobs, and the event loop, their turn before the next batch.
        if (more) request(EMBED_JOB)
        // After a failure the queue rests, and the worker comes back when it can be taken from again.
        else if (retryAt !== null) request(EMBED_JOB, Math.max(0, Date.parse(retryAt) - clock.now()))
        // The queue is empty, and only a sweep can say that no chunk lacks its vector: an index kept from before may then go.
        else if (keepsAnotherIndex()) request(EMBED_BACKLOG_JOB)
      },
      [DROP_INDEX_JOB]: (payload) => dropPart(DROP_SCHEMA.parse(payload).name)
    },
    modelMayHaveChanged() {
      const index = vectorIndexInUse(seams)
      if (index?.name === sweptFor) return
      sweptFor = index?.name
      if (index !== undefined) request(EMBED_BACKLOG_JOB)
    },
    chunksMayWait,
    backlogPending: () => openJob(db, EMBED_BACKLOG_JOB, EMBED_BACKLOG_JOB) !== undefined
  }
}

/** The handlers, each followed by `after` once it has done its work. */
export function followedBy(handlers: JobHandlers, after: () => void): JobHandlers {
  return Object.fromEntries(
    Object.entries(handlers).map(([kind, handler]) => [
      kind,
      async (payload: unknown, signal?: AbortSignal) => {
        await handler(payload, signal)
        after()
      }
    ])
  )
}
