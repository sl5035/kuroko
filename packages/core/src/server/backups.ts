import type { BackupState } from "../store/backupState"

/** A day: the newest backup's age at which the next is due, or the store's while it has none. */
export const BACKUP_EVERY_MS = 86_400_000
/** How long the backups wait after the newest erasure, so that a burst of them is one rewrite. */
export const ERASURE_QUIET_MS = 300_000
/** A fresh backup comes at most this long after the first erasure it follows. */
export const ERASURE_BACKUP_WITHIN_MS = 3_600_000
/** A fresh backup comes no sooner than this long after the newest backup: erasures inside an hour share one. */
export const ERASURE_BACKUP_SPACING_MS = 3_600_000
/** The longest the backups go without looking whether something is due. */
export const LOOK_EVERY_MS = 300_000
/** How long after a start the backups first look: the start and the first calls of windows never wait for a rewrite. */
export const START_GRACE_MS = 60_000
/** How long the backups wait after a rewrite or a copy failed, before they try again. */
export const RETRY_AFTER_FAILURE_MS = 3_600_000
/** The folder of Kuroko's own, inside the second folder, that holds the copies there and alone is kept out of Time Machine. */
export const SECOND_FOLDER_NAME = "Kuroko backups"

/** When the next backup is due, in milliseconds since the epoch: a day after the newest, or sooner after an erasure. */
export function backupDueAt(state: BackupState, newestAt: string | undefined, now: number): number {
  // A backup named later than the clock reads counts as taken now: a clock set back must not put backups off for as long.
  const newest = newestAt === undefined ? undefined : Math.min(Date.parse(newestAt), now)
  const daily = (newest ?? Date.parse(state.startedAt)) + BACKUP_EVERY_MS
  if (state.owedSince === null || state.erasedAt === null) return daily
  const afterErasure = Math.min(Date.parse(state.erasedAt) + ERASURE_QUIET_MS, Date.parse(state.owedSince) + ERASURE_BACKUP_WITHIN_MS)
  return Math.min(daily, newest === undefined ? afterErasure : Math.max(newest + ERASURE_BACKUP_SPACING_MS, afterErasure))
}
