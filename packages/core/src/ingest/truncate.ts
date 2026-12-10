import type { Clock } from "../platform/clock"
import { KurokoError } from "../platform/errors"
import type { Random } from "../platform/random"
import { markErased } from "../store/backupState"
import { truncateLog, type Db } from "../store/database"
import { isoTime } from "./encoding"
import { enqueue, type JobHandlers } from "./jobs"

/** The kind of the job that empties the database's write-ahead log, which holds what was erased until it is emptied. */
export const TRUNCATE_LOG_JOB = "truncate-log"
/** How long the job waits after an erasure. A further erasure starts the wait afresh, so a burst of them is one emptying. */
export const TRUNCATE_QUIET_MS = 2_000
/** The longest that erasures which never pause may put the job off, counted from the first of them. */
export const TRUNCATE_LONGEST_WAIT_MS = 10_000

/** Raised when the write-ahead log was not emptied because another connection was using the database. */
export class LogInUseError extends KurokoError {}

/**
 * Asks for the write-ahead log to be emptied once the erasures have been quiet for a moment, since until then it holds the pages
 * as they were, and marks the erasure for the backups. Call it in the transaction that erased: both are stored with it or not at all.
 */
export function truncateLogSoon(seams: { db: Db; clock: Clock; random: Random }): void {
  enqueue(seams, {
    kind: TRUNCATE_LOG_JOB,
    key: TRUNCATE_LOG_JOB,
    payload: {},
    delayMs: TRUNCATE_QUIET_MS,
    maxWaitMs: TRUNCATE_LONGEST_WAIT_MS
  })
  markErased(seams.db, isoTime(seams.clock.now()))
}

/** What a job runner needs to empty the log. A run that another connection kept from it fails, and so is tried again later. */
export function truncationHandlers({ db }: { db: Db }): JobHandlers {
  return {
    [TRUNCATE_LOG_JOB]: () => {
      if (!truncateLog(db)) throw new LogInUseError("the write-ahead log was not emptied: another connection is using the database")
    }
  }
}
