import { z } from "zod"
import type { Cancel, Clock } from "../platform/clock"
import { errorFields, type Logger } from "../platform/logger"
import type { Random } from "../platform/random"
import { deleteAliases } from "../store/aliases"
import type { Db } from "../store/database"
import { deleteBareTopic } from "../store/entities"
import { deleteRetractedBefore, oldestRetraction } from "../store/facts"
import { isoTime } from "./encoding"
import { enqueue, type JobHandlers } from "./jobs"

/** The kind, and the one key, of the job that deletes versions of facts retracted long enough ago. */
export const PRUNE_JOB = "prune-facts"
/** How long a version of a fact is kept after it stopped being believed: 90 days, on this installation's clock. */
export const RETRACTED_KEPT_MS = 7_776_000_000
/** The most versions one run of the job deletes: one step holds the event loop a few milliseconds. */
export const PRUNE_STEP = 200
/** How often a core looks whether a version has come due, after the look at its start. */
export const PRUNE_LOOK_EVERY_MS = 86_400_000

const PAYLOAD_SCHEMA = z.strictObject({})

/** Queues the job due at once when the version retracted longest ago is due, and says whether it did; writes nothing otherwise. */
export function queuePruneIfDue(seams: { db: Db; clock: Clock; random: Random }): boolean {
  const oldest = oldestRetraction(seams.db)
  if (oldest === undefined || oldest > dueThrough(seams.clock)) return false
  enqueue(seams, { kind: PRUNE_JOB, key: PRUNE_JOB, payload: {} })
  return true
}

/** What a job runner needs to delete versions that are due, and the topics that leaves bare, a step a run: a full step queues the next. */
export function pruneHandlers(seams: { db: Db; clock: Clock; random: Random; logger: Logger }): JobHandlers {
  const { db, clock, logger } = seams
  return {
    [PRUNE_JOB]: (payload) => {
      PAYLOAD_SCHEMA.parse(payload)
      const startedAt = clock.monotonic()
      const pruned = db.transaction(() => {
        const subjects = deleteRetractedBefore(db, dueThrough(clock), PRUNE_STEP)
        let topics = 0
        // A topic is made of what was said of it: once nothing speaks of it and no version names it, it goes with its names.
        for (const subjectId of new Set(subjects)) {
          if (!deleteBareTopic(db, subjectId)) continue
          deleteAliases(db, "entity", subjectId)
          topics += 1
        }
        // Asked for while it runs, the job runs once more afterwards: so a full step leaves the rest to the next run.
        if (subjects.length === PRUNE_STEP) queuePruneIfDue(seams)
        return { versions: subjects.length, topics }
      })
      if (pruned.versions > 0) logger.info("ingest", "facts_pruned", { ...pruned, durationMs: Math.round(clock.monotonic() - startedAt) })
    }
  }
}

/** Every `PRUNE_LOOK_EVERY_MS`, queues the job and wakes the queue when a version is due; returns what ends the looks. */
export function startPruneLooks(seams: { db: Db; clock: Clock; random: Random; logger: Logger; wake(): void }): Cancel {
  let cancel: Cancel = () => {}
  const look = (): void => {
    cancel = seams.clock.setTimeout(() => {
      // The next look is set first, so that the cancel always takes the timer that waits.
      look()
      try {
        if (queuePruneIfDue(seams)) seams.wake()
      } catch (err) {
        // The isolation boundary: a look that fails is logged by name, and the core goes on to look again a day later.
        seams.logger.error("ingest", "prune_look_failed", errorFields(err))
      }
    }, PRUNE_LOOK_EVERY_MS)
  }
  look()
  return () => cancel()
}

/** The latest moment a version may have been retracted at and be due now. */
function dueThrough(clock: Clock): string {
  return isoTime(clock.now() - RETRACTED_KEPT_MS)
}
