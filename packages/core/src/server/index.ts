import type { MethodResult } from "@kuroko/protocol"
import { rebuildChunks, type RebuildSeams } from "../ingest/rebuild"
import { listAccounts } from "../store/accounts"
import type { ServiceHandlers } from "./rpc"

export interface IndexDependencies extends RebuildSeams {
  /** Tells the background work that chunks were cut, and that jobs may have been queued. */
  wake(): void
}

/** The methods that keep up what is derived from the event log. */
export function indexHandlers(dependencies: IndexDependencies): Pick<ServiceHandlers, "index.rebuild"> {
  const { db, clock, logger, models, wake, readLoadedWorkspaces } = dependencies
  const seams = { db, clock, logger, models, readLoadedWorkspaces }
  return {
    async "index.rebuild"() {
      const accounts: MethodResult<"index.rebuild">["accounts"] = []
      try {
        for (const { id } of listAccounts(db)) accounts.push({ accountId: id, ...(await rebuildChunks(seams, id)) })
      } finally {
        // A chunk that was written with another title or text has lost its vector and its reading, and waits for both anew.
        wake()
      }
      return { accounts }
    }
  }
}
