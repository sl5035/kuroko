import type { Db } from "../store/database"
import { usageSummary } from "../store/modelCalls"
import { sttUsageSummary } from "../store/sttUsage"
import type { ServiceHandlers } from "./rpc"

// Every stored time sorts after the empty text, so it stands for the beginning of them all.
const EVER = ""

/**
 * The method that reports what the model calls used and what the speech-to-text streams came to, both from the same
 * moment on: numbers, lengths and costs, and nothing of what was said.
 */
export function usageHandlers({ db }: { db: Db }): Pick<ServiceHandlers, "usage.summary"> {
  return {
    "usage.summary": ({ since = EVER }) => ({ usage: usageSummary(db, { since }), speech: sttUsageSummary(db, { since }) })
  }
}
