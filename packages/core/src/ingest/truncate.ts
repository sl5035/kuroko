import type { Clock } from "../platform/clock"
import { KurokoError } from "../platform/errors"
import type { Random } from "../platform/random"
import { truncateLog, type Db } from "../store/database"
import { hasOwedJob } from "../store/jobs"
import { DERIVE_JOB } from "./derive"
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
 * Asks for the write-ahead log to be emptied once the erasures have been quiet for a moment: until then it holds the pages
 * as they were. Call it in the transaction that erased, so that the request is stored with the erasure or not at all.
 */
export function truncateLogSoon(seams: { db: Db; clock: Clock; random: Random }): void {
  enqueue(seams, {
    kind: TRUNCATE_LOG_JOB,
    key: TRUNCATE_LOG_JOB,
    payload: {},
    delayMs: TRUNCATE_QUIET_MS,
    maxWaitMs: TRUNCATE_LONGEST_WAIT_MS
  })
}

/** What a job runner needs to empty the log. A run that another connection kept from it fails, and so is tried again later. */
export function truncationHandlers(seams: { db: Db; clock: Clock; random: Random }): JobHandlers {
  const { db, clock } = seams
  return {
    [TRUNCATE_LOG_JOB]: () => {
      if (!truncateLog(db)) throw new LogInUseError("the write-ahead log was not emptied: another connection is using the database")
      // A derivation still owed takes a deleted text out of its chunks only when it runs: the log is emptied again after it.
      if (hasOwedJob(db, DERIVE_JOB, isoTime(clock.now()))) truncateLogSoon(seams)
    }
  }
}
