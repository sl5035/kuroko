import { readsSince, sendsSince } from "../store/audit"
import type { Db } from "../store/database"
import type { ServiceHandlers } from "./rpc"

/** How many reads `audit.reads` answers with when the caller names no limit. */
export const AUDIT_READS_BY_DEFAULT = 50

/** The methods that say what was sent from this Mac and to whom, and what was read from the memory, and never what was said. */
export function auditHandlers({ db }: { db: Db }): Pick<ServiceHandlers, "audit.sends" | "audit.reads"> {
  return {
    "audit.sends": ({ since }) => sendsSince(db, since),
    "audit.reads": ({ since, limit = AUDIT_READS_BY_DEFAULT }) => ({ reads: readsSince(db, since, limit) })
  }
}
