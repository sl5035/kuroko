import type { MethodResult } from "@kuroko/protocol"
import { rebuildChunks } from "../ingest/rebuild"
import type { Clock } from "../platform/clock"
import type { Logger } from "../platform/logger"
import { listAccounts } from "../store/accounts"
import type { Db } from "../store/database"
import type { ServiceHandlers } from "./rpc"

/** The methods that keep up what is derived from the event log. */
export function indexHandlers(seams: { db: Db; clock: Clock; logger: Logger }): Pick<ServiceHandlers, "index.rebuild"> {
  return {
    async "index.rebuild"() {
      const accounts: MethodResult<"index.rebuild">["accounts"] = []
      for (const { id, status } of listAccounts(seams.db)) {
        // An account marked for removal is on its way out with everything read through it: nothing of it is cut again.
        if (status === "disconnected") continue
        accounts.push({ accountId: id, ...(await rebuildChunks(seams, id)) })
      }
      return { accounts }
    }
  }
}
