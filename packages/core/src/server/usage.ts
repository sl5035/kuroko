import type { Db } from "../store/database"
import { usageSummary } from "../store/modelCalls"
import type { ServiceHandlers } from "./rpc"

// Every stored time sorts after the empty text, so it stands for the beginning of them all.
const EVER = ""

/** The method that reports what the model calls used: their number, their tokens and their cost, and nothing of what was said. */
export function usageHandlers({ db }: { db: Db }): Pick<ServiceHandlers, "usage.summary"> {
  return {
    "usage.summary": ({ since }) => ({ usage: usageSummary(db, { since: since ?? EVER }) })
  }
}
