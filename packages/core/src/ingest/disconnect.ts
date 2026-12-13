import { z } from "zod"
import { removeTimelineStep } from "../ledger/removal"
import type { Clock } from "../platform/clock"
import type { Random } from "../platform/random"
import {
  deleteAccount,
  deleteAccountRows,
  listRemovals,
  readAccount,
  setAccountStatus,
  type AccountTable,
  type RowLimit
} from "../store/accounts"
import type { Db } from "../store/database"
import { deleteFailedJobsOf, deleteJobs } from "../store/jobs"
import { isoTime } from "./encoding"
import { enqueue, type JobHandlers, type JobRequest } from "./jobs"
import { truncateLogSoon } from "./truncate"

/** The kind of the jobs that take an account away, a step to a run. */
export const DISCONNECT_JOB = "disconnect"

/**
 * What one step of a removal may take, the tables in the order they are emptied. A step holds the event loop for a few
 * milliseconds: a chunk costs by the text the full-text index gives up, an event by the content the file overwrites.
 */
export const REMOVAL_STEPS: readonly ({ table: AccountTable } & RowLimit)[] = [
  { table: "chunk", rows: 8, bytes: 1_600 },
  { table: "document_line", rows: 500 },
  { table: "document_line_seen", rows: 500 },
  { table: "answer_object", rows: 100 },
  { table: "object_head", rows: 500 },
  { table: "source_event", rows: 100, bytes: 1_000_000 },
  { table: "sync_failure", rows: 500 },
  { table: "sync_stream", rows: 500 },
  { table: "sync_limit", rows: 500 },
  { table: "sweep_item", rows: 500 },
  { table: "sweep", rows: 500 }
]

const REQUEST_SCHEMA = z.strictObject({ accountId: z.string() })

export interface RemovalSeams {
  db: Db
  clock: Clock
  random: Random
  /** Told the ids of the answers that lost what they said to a step of a removal, once the step is stored; never of none. */
  onAnswersErased?(answerIds: string[]): void
  /** Told the ids of the subjects whose facts a step of a removal changed, once the step is stored; never of none. */
  onFactsChanged?(subjectIds: string[]): void
}

/**
 * Asks for an account to be removed with everything read through it. The account is marked at once, which takes it out of every
 * listing, search, load and derivation, and its rows go in the background: a removal that is cut short goes on after the next start.
 */
export function disconnectAccount(seams: { db: Db; clock: Clock; random: Random }, accountId: string): void {
  const { db } = seams
  db.transaction(() => {
    // A request for an account that is not there would wait for one made later under the same id.
    if (readAccount(db, accountId) === undefined) return
    setAccountStatus(db, accountId, "disconnected")
    enqueue(seams, requestFor(accountId))
  })
}

/** Asks again for every removal that is under way, so that one whose request failed for good is taken up by the next start. */
export function resumeRemovals(seams: { db: Db; clock: Clock; random: Random }): void {
  for (const accountId of listRemovals(seams.db)) enqueue(seams, requestFor(accountId))
}

/** What a job runner needs to take the accounts that are being removed away: each run of a request is one step of its account. */
export function disconnectHandlers(seams: RemovalSeams): JobHandlers {
  return {
    [DISCONNECT_JOB]: (payload) => {
      const { accountId } = REQUEST_SCHEMA.parse(payload)
      const { gone, erasedAnswers, changedSubjects } = removeStep(seams, accountId)
      // Asked for again while rows are left: the event loop gets its turn before the next step. In a core these steps, a due
      // check and the log's emptying are taken before every other kind of job, so no read and no cut runs until the account is gone.
      if (!gone) enqueue(seams, requestFor(accountId))
      if (erasedAnswers.length > 0) seams.onAnswersErased?.(erasedAnswers)
      if (changedSubjects.length > 0) seams.onFactsChanged?.(changedSubjects)
    }
  }
}

function requestFor(accountId: string): JobRequest {
  return { kind: DISCONNECT_JOB, key: accountId, payload: { accountId } }
}

/**
 * Takes away the next rows of an account, or the account itself once it holds none. Says whether the account is gone, which
 * answers lost what they said with those rows, and which subjects' facts changed with them.
 */
function removeStep(seams: RemovalSeams, accountId: string): { gone: boolean; erasedAnswers: string[]; changedSubjects: string[] } {
  const { db, clock } = seams
  const erasedAnswers: string[] = []
  const changedSubjects: string[] = []
  const gone = db.transaction(() => {
    // The mark is what lets the log give up its rows. A request that was queued without it sets it here.
    setAccountStatus(db, accountId, "disconnected")
    // Before the account's own row can go: that row would take the entities and claims with it, through which the
    // names, the people and the facts of other subjects are found.
    const timeline = removeTimelineStep(db, accountId, isoTime(clock.now()))
    changedSubjects.push(...timeline.subjectIds)
    if (timeline.taken) return false
    for (const { table, ...limit } of REMOVAL_STEPS) {
      if (deleteAccountRows(db, accountId, table, limit, (answerId) => erasedAnswers.push(answerId)) > 0) return false
    }
    // Every step overwrote what it deleted, and the database's log file still holds the pages as they were.
    if (deleteAccount(db, accountId)) truncateLogSoon(seams)
    // The request goes with the account: one left behind could remove an account made later under the same id.
    deleteJobs(db, DISCONNECT_JOB, accountId)
    // So does what the queue gave up of the account, a cut or a reading: such a request names it and one of its objects for good.
    deleteFailedJobsOf(db, accountId)
    return true
  })
  return { gone, erasedAnswers, changedSubjects }
}
