import { z } from "zod"
import type { Clock } from "../platform/clock"
import type { Random } from "../platform/random"
import { deleteAccount, setAccountStatus } from "../store/accounts"
import { deleteAccountChunks } from "../store/chunks"
import type { Db } from "../store/database"
import { deleteAccountEvents } from "../store/events"
import { deleteJobs } from "../store/jobs"
import { enqueue, type JobHandlers } from "./jobs"

/** The kind of the jobs that finish the removal of an account. */
export const DISCONNECT_JOB = "disconnect"

const REQUEST_SCHEMA = z.strictObject({ accountId: z.string() })

/**
 * Removes an account and everything read through it: its events, its chunks, its cursors and its failures. The request is
 * queued first, so a removal that fails or is cut short is taken up again by the background work, after the next start if need be.
 */
export function disconnectAccount(seams: { db: Db; clock: Clock; random: Random }, accountId: string): void {
  enqueue(seams, { kind: DISCONNECT_JOB, key: accountId, payload: { accountId } })
  removeAccount(seams.db, accountId)
}

/** What a job runner needs to finish the removals that were asked for and are not done. */
export function disconnectHandlers({ db }: { db: Db }): JobHandlers {
  return {
    [DISCONNECT_JOB]: (payload) => {
      removeAccount(db, REQUEST_SCHEMA.parse(payload).accountId)
    }
  }
}

/** Everything goes in one transaction, so a removal that fails or is cut short leaves the account as it was, still asked for. */
function removeAccount(db: Db, accountId: string): void {
  db.transaction(() => {
    // The mark is what lets the log give up its rows, and it is undone with them if the removal fails.
    setAccountStatus(db, accountId, "disconnected")
    deleteAccountEvents(db, accountId)
    deleteAccountChunks(db, accountId)
    deleteAccount(db, accountId)
    // The request goes with the account: one left behind could remove an account made later under the same id.
    deleteJobs(db, DISCONNECT_JOB, accountId)
  })
}
