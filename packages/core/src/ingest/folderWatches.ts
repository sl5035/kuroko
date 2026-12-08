import { LOCALFS_SOURCE, localfsOptionsSchema } from "../connectors/localfs/index"
import { accountConfigSchema } from "../connectors/registry"
import type { Cancel, Clock } from "../platform/clock"
import { errorFields, type LogFields, type Logger } from "../platform/logger"
import type { Random } from "../platform/random"
import type { FolderWatch, StopWatching } from "../platform/watch"
import { listAccounts, readAccount, readAccountState } from "../store/accounts"
import type { Db } from "../store/database"
import { queueStreams } from "./accounts"
import { failureCode } from "./encoding"
import { isRead } from "./syncJob"

/** The watches of the folders the core reads: a folder that changed is read again once it has been quiet a moment. */
export interface FolderWatches {
  /**
   * Watches the folder of each folder account that is read, and ends the watch of every other: call after any change of accounts.
   * Starts no second watch of a folder while one is starting. Resolves once each start it asked for has answered; never rejects.
   */
  mayHaveChanged(): Promise<void>
  /** Ends every watch and every pending timer; for a core that stops. */
  close(): void
}

export interface FolderWatchesSeams {
  db: Db
  clock: Clock
  random: Random
  logger: Logger
  folderWatch: FolderWatch
  /** Tells the background work that jobs may have been queued. */
  wake(): void
}

/** How long a folder is to be quiet after its last change before its account's streams are queued, in milliseconds. */
export const QUIET_MS = 2_000
/** The longest the streams wait after the first change since they were last queued, in milliseconds: a folder never quiet is read too. */
export const LONGEST_WAIT_MS = 15_000

/** The watch of one account's folder. */
interface Watch {
  /** Ends the watch; null while its start is unanswered. */
  stop: StopWatching | null
  /** Whether the account is read: a start that answers for one that is not is ended at once. */
  read: boolean
}

/** The queueing that changes in one account's folder asked for. */
interface Queueing {
  cancel: Cancel
  /** `clock.monotonic()` when the first change since the account's streams were last queued was told. */
  firstChangeAt: number
}

const FOLDER_CONFIG = accountConfigSchema.extend({ options: localfsOptionsSchema })

export function createFolderWatches(seams: FolderWatchesSeams): FolderWatches {
  const { db, clock, logger, folderWatch, wake } = seams
  const watches = new Map<string, Watch>()
  const queueings = new Map<string, Queueing>()
  let closed = false

  /** The isolation boundary of what runs off a timer, or in a call nobody awaits: what it throws would take the core down. */
  function contained(fields: LogFields, work: () => void): void {
    try {
      work()
    } catch (err) {
      logger.error("ingest", "folder_watches_failed", { ...fields, ...errorFields(err) })
    }
  }

  /** The folder of each folder account that is read, by the account's id. */
  function foldersRead(): Map<string, string> {
    const folders = new Map<string, string>()
    for (const account of listAccounts(db)) {
      if (account.source !== LOCALFS_SOURCE || !isRead(account, readAccountState(db, account.id))) continue
      folders.set(account.id, FOLDER_CONFIG.parse(account.config).options.path)
    }
    return folders
  }

  /** Asks for a read of every stream of the account: one under way runs once more, since it may have walked past the change. */
  function queue(accountId: string): void {
    queueings.delete(accountId)
    contained({ accountId }, () => {
      const state = readAccountState(db, accountId)
      if (!isRead(readAccount(db, accountId), state)) return
      db.transaction(() => queueStreams(seams, accountId, state.streams))
      wake()
    })
  }

  function changed(accountId: string): void {
    const now = clock.monotonic()
    const waiting = queueings.get(accountId)
    waiting?.cancel()
    const firstChangeAt = waiting?.firstChangeAt ?? now
    const cancel = clock.setTimeout(() => queue(accountId), Math.min(QUIET_MS, firstChangeAt + LONGEST_WAIT_MS - now))
    queueings.set(accountId, { cancel, firstChangeAt })
  }

  function forget(accountId: string): void {
    queueings.get(accountId)?.cancel()
    queueings.delete(accountId)
  }

  async function start(accountId: string, folder: string): Promise<void> {
    const watch: Watch = { stop: null, read: true }
    watches.set(accountId, watch)
    try {
      const stop = await folderWatch.watchFolder(folder, {
        onChange: () => changed(accountId),
        // A watch that ended by itself is started again at the next change of accounts; a read its changes asked for stays.
        onError(code) {
          watches.delete(accountId)
          logger.warn("ingest", "folder_watch", { accountId, code })
        }
      })
      if (watch.read && !closed) {
        watch.stop = stop
        return
      }
      watches.delete(accountId)
      stop()
    } catch (err) {
      watches.delete(accountId)
      // What the system says of a folder names it: its code is all that is kept.
      logger.warn("ingest", "folder_watch", { accountId, code: failureCode(err) })
    }
  }

  return {
    async mayHaveChanged() {
      const starts: Array<Promise<void>> = []
      contained({}, () => {
        if (closed) return
        const folders = foldersRead()
        for (const accountId of queueings.keys()) if (!folders.has(accountId)) forget(accountId)
        for (const [accountId, watch] of watches) {
          watch.read = folders.has(accountId)
          if (watch.read || watch.stop === null) continue
          watches.delete(accountId)
          watch.stop()
        }
        for (const [accountId, folder] of folders) if (!watches.has(accountId)) starts.push(start(accountId, folder))
      })
      await Promise.all(starts)
    },
    close() {
      closed = true
      for (const accountId of queueings.keys()) forget(accountId)
      for (const watch of watches.values()) watch.stop?.()
      watches.clear()
    }
  }
}
