import { cursorSchema, type Connector } from "../connectors/contract"
import type { Clock } from "../platform/clock"
import { errorFields, type Logger } from "../platform/logger"
import type { Random } from "../platform/random"
import { markStreamError, markStreamOk, readStream, type SourceAccount } from "../store/accounts"
import type { Db } from "../store/database"
import { appendBatch } from "./append"
import { failureCode, isoTime } from "./encoding"

export interface SyncRequest {
  account: Pick<SourceAccount, "id">
  connector: Connector
  stream: string
  /** Calls the read off: the connector is handed this very signal, and the run itself does not look at it. */
  signal: AbortSignal
}

export interface SyncSeams {
  db: Db
  clock: Clock
  random: Random
  logger: Logger
  /** Told the ids of the answers that lost what they said to a deletion, once the batch that brought it is stored; never of none. */
  onAnswersErased?(answerIds: string[]): void
  /** Told the ids of the subjects whose facts a deletion changed, once the batch that brought it is stored; never of none. */
  onFactsChanged?(subjectIds: string[]): void
}

export interface SyncResult {
  batches: number
  inserted: number
  duplicates: number
  failures: number
}

/**
 * Reads one stream from where its cursor left off to a window that ends now, storing each batch as it arrives and then giving way.
 * A failure is recorded on the stream as a short code and thrown on; the batches stored before it stay, each with its cursor.
 */
export async function syncStream(
  { db, clock, random, logger, onAnswersErased, onFactsChanged }: SyncSeams,
  { account, connector, stream, signal }: SyncRequest
): Promise<SyncResult> {
  const ref = { accountId: account.id, stream }
  const startedAt = clock.monotonic()
  // Fixed before the first request, so a source that never stops changing cannot keep the run going.
  const windowEnd = isoTime(clock.now())
  const cursor = cursorSchema.parse(readStream(db, ref)?.cursor ?? null)
  const result = { batches: 0, inserted: 0, duplicates: 0, failures: 0 }
  try {
    for await (const batch of connector.sync(stream, cursor, { end: windowEnd }, signal)) {
      const appended = appendBatch({ db, clock, random }, { ...ref, batch, windowEnd })
      result.batches += 1
      result.inserted += appended.inserted
      result.duplicates += appended.duplicates
      result.failures += appended.failures
      // Batch by batch, each once it is stored: a run that fails further on has still erased what these batches deleted.
      if (appended.erasedAnswers.length > 0) onAnswersErased?.(appended.erasedAnswers)
      if (appended.changedSubjects.length > 0) onFactsChanged?.(appended.changedSubjects)
      // One batch, then the event loop gets its turn: a source read without a pause, such as a file, keeps no live work waiting.
      await clock.turn()
    }
  } catch (err) {
    markStreamError(db, ref, { error: failureCode(err), at: isoTime(clock.now()) })
    logger.warn("ingest", "sync_failed", { accountId: account.id, source: connector.source, ...result, ...errorFields(err) })
    throw err
  }
  markStreamOk(db, ref, { windowEnd, at: isoTime(clock.now()) })
  const durationMs = Math.round(clock.monotonic() - startedAt)
  logger.info("ingest", "sync_finished", { accountId: account.id, source: connector.source, ...result, durationMs })
  return result
}
