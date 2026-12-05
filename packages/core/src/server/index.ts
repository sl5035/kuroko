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
      for (const { id } of listAccounts(seams.db)) accounts.push({ accountId: id, ...(await rebuildChunks(seams, id)) })
      return { accounts }
    }
  }
}
