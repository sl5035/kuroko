import type { Clock } from "../platform/clock"
import { deleteAccount, setAccountStatus } from "../store/accounts"
import { deleteAccountChunks } from "../store/chunks"
import type { Db } from "../store/database"
import { deleteAccountEvents } from "../store/events"

/**
 * Removes an account and everything read through it: its events, its chunks, its cursors and its failures.
 * All of it goes in one transaction, so a removal that fails or is cut short leaves the account as it was.
 */
export function disconnectAccount({ db }: { db: Db; clock: Clock }, accountId: string): void {
  db.transaction(() => {
    // The mark is what lets the log give up its rows, and it is undone with them if the removal fails.
    setAccountStatus(db, accountId, "disconnected")
    deleteAccountEvents(db, accountId)
    deleteAccountChunks(db, accountId)
    deleteAccount(db, accountId)
  })
}
