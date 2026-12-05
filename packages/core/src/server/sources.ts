import { countAccountRows, listAccounts, listStreams } from "../store/accounts"
import type { Db } from "../store/database"
import type { ServiceHandlers } from "./rpc"

/** The methods that report on the connected sources. */
export function sourcesHandlers({ db }: { db: Db }): Pick<ServiceHandlers, "sources.list"> {
  return {
    "sources.list"() {
      const accounts = listAccounts(db).map(({ id, source, label, status }) => {
        const streams = listStreams(db, id).map(({ stream, lastOkAt, lastError }) => ({ stream, lastOkAt, lastError }))
        return { accountId: id, source, label, status, streams, ...countAccountRows(db, id) }
      })
      return { accounts }
    }
  }
}
