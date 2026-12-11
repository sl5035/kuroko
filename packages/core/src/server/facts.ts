import type { MethodResult } from "@kuroko/protocol"
import { bringFactsUpToDate } from "../ingest/facts"
import { rebuildTimeline } from "../ingest/rebuild"
import { subjectTimeline } from "../ledger/timeline"
import type { Clock } from "../platform/clock"
import type { Logger } from "../platform/logger"
import { resolveName } from "../store/aliases"
import type { Db } from "../store/database"
import type { RpcServer, ServiceHandlers } from "./rpc"

// What a name that names no one thing is answered with.
const NO_SUBJECT: MethodResult<"facts.get"> = { subject: null, facts: [] }

/** The methods that read what the fact timeline holds of the one thing a name names, and that rebuild the timeline from the log. */
export function factsHandlers({
  db,
  clock,
  logger
}: {
  db: Db
  clock: Clock
  logger: Logger
}): Pick<ServiceHandlers, "facts.get" | "facts.rebuild"> {
  return {
    "facts.get"({ key }, { publish }) {
      const [named, ...others] = resolveName(db, key)
      // A name that names two things names neither, and a person is no subject of a fact.
      if (named?.kind !== "entity" || others.length > 0) return NO_SUBJECT
      const onFactsChanged = (subjectIds: string[]): void => tellFactsChanged(publish, subjectIds)
      // Before the timeline is read: a version stored a moment ago may still wait in the queue for its facts to be read.
      bringFactsUpToDate({ db, clock, logger, onFactsChanged }, named.entityId)
      const timeline = subjectTimeline(db, named.entityId)
      // Found by its name and read in one turn, so the subject is there: only the type cannot say so.
      if (timeline === undefined) return NO_SUBJECT
      const { id, type, label, source } = timeline.subject
      return { subject: { id, type, label, source }, facts: timeline.keys }
    },
    "facts.rebuild"(_params, { publish }) {
      const onFactsChanged = (subjectIds: string[]): void => tellFactsChanged(publish, subjectIds)
      return rebuildTimeline({ db, clock, logger, onFactsChanged })
    }
  }
}

/**
 * Tells of which subjects a value, or the time it held, is no longer what a client read, and of no other change, by their
 * ids alone. Tells nothing when there is none. Call it once what changed them is stored.
 */
export function tellFactsChanged(publish: RpcServer["publish"], subjectIds: readonly string[]): void {
  if (subjectIds.length > 0) publish("facts.changed", { subjectIds: [...subjectIds] })
}
