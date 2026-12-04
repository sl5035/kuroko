import { countAccountRows, listAccounts, listStreams } from "../store/accounts"
import type { Db } from "../store/database"
import type { ServiceHandlers } from "./rpc"

/** The methods that report on the connected sources. */
export function sourcesHandlers({ db }: { db: Db }): Pick<ServiceHandlers, "sources.list"> {
  return {
    "sources.list"() {
      const accounts = listAccounts(db).flatMap(({ id, source, label, status }) => {
        // An account marked for removal is on its way out with everything read through it, so it is no longer listed.
        if (status === "disconnected") return []
        const streams = listStreams(db, id).map(({ stream, lastOkAt, lastError }) => ({ stream, lastOkAt, lastError }))
        return [{ accountId: id, source, label, status, streams, ...countAccountRows(db, id) }]
      })
      return { accounts }
    }
  }
}
