import { sourceSecretName } from "@kuroko/protocol"
import { z } from "zod"
import { cursorSchema, EVENT_KINDS } from "../connectors/contract"
import type { Clock } from "../platform/clock"
import { KurokoError } from "../platform/errors"
import type { Random } from "../platform/random"
import { readStream } from "../store/accounts"
import type { Db } from "../store/database"
import { openJob } from "../store/jobs"
import { streamBlockedBy } from "../store/streamRuns"
import {
  beginComparing,
  beginListing,
  beginSweep,
  clearSweepItems,
  compareStep,
  endSweep,
  giveUpSweep,
  hasSweepItemsToRead,
  planSweep,
  putOffSweep,
  readSweep,
  setSweepDue,
  storeListedPage,
  type SweepPhase
} from "../store/sweeps"
import { connectorOf, refetchRequest, slotsOf, SWEEP_JOB, sweepRequest } from "./accounts"
import { failureCode, isoTime } from "./encoding"
import { enqueue, type JobHandlers } from "./jobs"
import { failedAskFields, INTERRUPTIONS, settleFailedAsk, startStreamJob, type StreamJobStart } from "./refetch"
import { outcomeOfFailure, RUN_LIMIT_MS, type SyncJobSeams } from "./syncJob"

/** How long after a sweep of a stream has ended the next falls due, and how long a stream's first sweep waits, in milliseconds. */
export const SWEEP_EVERY_MS = 86_400_000
/** The most steps one run of a sweep takes: a page of the listing, or one step of emptying or of comparing. */
export const SWEEP_RUN_STEPS = 5
/** How many of the ids the last sweep gathered one step of emptying deletes. */
export const SWEEP_CLEAR_ROWS = 1_000
/** How many of the stream's live objects one step of comparing looks at. */
export const SWEEP_COMPARE_HEADS = 1_000
/** The most ids one page of a listing may hold: a page is stored in one transaction. */
export const SWEEP_PAGE_IDS = 1_000
/** The code a sweep is given up with when its listing, asked to go on from a stored cursor, names again what it had named. */
export const LISTING_REPEATED = "listing_repeated"
/** A sweep that misses more items than this, and more than one in SWEEP_BRAKE_SHARE of those it judged, is held back. */
export const SWEEP_BRAKE_ITEMS = 20
/** The share of a stream a sweep may miss, as one in so many: a fifth. */
export const SWEEP_BRAKE_SHARE = 5

/** Raised when a listing yields a page that is no list of at most 1,000 object ids of known kinds with a cursor. */
export class InvalidPageError extends KurokoError {
  readonly code = "invalid_page"

  constructor() {
    super("a page of a listing is not a list of at most 1,000 object ids of known kinds with a cursor")
  }
}

/** How the steps of one run of a sweep ended: with more to take, the stream compared, the listing begun again, or called off. */
interface Steps {
  end: "more" | "compared" | "repeated" | "stopped"
  taken: number
}

// The phases in which a sweep has steps of its own left to take, whatever time the stream's next sweep is due at.
const UNDER_WAY: ReadonlySet<SweepPhase> = new Set(["clearing", "listing", "comparing"])

const PAGE_SCHEMA = z.object({
  ids: z.array(z.object({ objectId: z.string().min(1), kind: z.enum(EVENT_KINDS) })).max(SWEEP_PAGE_IDS),
  // No cursor is what a listing begins with: a page that gave none could only be followed by the whole listing again.
  cursor: cursorSchema.refine((cursor) => cursor !== null)
})

/** Whether a sweep that missed `missing` of the `judged` live objects of its stream writes nothing and waits to be confirmed. */
export function isHeldBack(missing: number, judged: number): boolean {
  return missing > SWEEP_BRAKE_ITEMS && missing * SWEEP_BRAKE_SHARE > judged
}

/**
 * Asks for the sweep of each of the streams whose sweep has no job waiting, for the time it is due at: a day after it was
 * first asked for or after the stream's last sweep ended, and at once where a sweep was cut short. A job that waits keeps its time.
 */
export function queueSweeps(seams: { db: Db; clock: Clock; random: Random }, accountId: string, streams: readonly string[]): void {
  const { db, clock } = seams
  const now = clock.now()
  for (const stream of streams) {
    const ref = { accountId, stream }
    const request = sweepRequest(accountId, stream)
    // A job that waits keeps its time: asked for again, it would be put off or brought forward from the wait its run chose.
    if (openJob(db, SWEEP_JOB, request.key)?.status === "pending") continue
    const sweep = readSweep(db, ref)
    if (sweep === undefined) planSweep(db, ref, { dueAt: isoTime(now + SWEEP_EVERY_MS), at: isoTime(now) })
    // The time lives in the row, which a pause leaves: the job, which a pause deletes, is made again from it.
    const delayMs = sweep === undefined ? SWEEP_EVERY_MS : UNDER_WAY.has(sweep.phase) ? 0 : Math.max(0, Date.parse(sweep.dueAt) - now)
    enqueue(seams, { ...request, delayMs })
  }
}

/** Makes each of the streams due to be swept now; a sweep under way goes on, and the run decides for any other. */
export function sweepNow(seams: { db: Db; clock: Clock; random: Random }, accountId: string, streams: readonly string[]): void {
  const at = isoTime(seams.clock.now())
  for (const stream of streams) {
    setSweepDue(seams.db, { accountId, stream }, { dueAt: at, at })
    enqueue(seams, sweepRequest(accountId, stream))
  }
}

/** What a job runner needs to compare each stream with everything its source lists, a few steps to a run. */
export function sweepHandlers(seams: SyncJobSeams): JobHandlers {
  return {
    [SWEEP_JOB]: async (payload, jobSignal) => {
      const start = startStreamJob(seams, sweepRequest, payload, jobSignal)
      if (start !== undefined) await sweepStream(seams, start)
    }
  }
}

/** One run of a stream's sweep: a few steps of emptying, listing or comparing, and what the run's end writes and asks for. */
async function sweepStream(seams: SyncJobSeams, { ref, account, signal }: StreamJobStart): Promise<void> {
  const { db, clock, logger } = seams
  const startedAt = clock.monotonic()
  const again = (delayMs: number): void => enqueue(seams, { ...sweepRequest(ref.accountId, ref.stream), delayMs })
  // Where a run that ends now leaves the stream's next sweep: a day on.
  const aDayOn = (): { dueAt: string; at: string } => {
    const now = clock.now()
    return { dueAt: isoTime(now + SWEEP_EVERY_MS), at: isoTime(now) }
  }
  const record = (fields: Record<string, number | string>): void => {
    const durationMs = Math.round(clock.monotonic() - startedAt)
    // Counts, a code and a path: never the stream's name, an object's id or anything a listing held.
    logger.info("ingest", "sweep_run", { accountId: ref.accountId, source: account.source, ...fields, durationMs })
  }
  const sweep = readSweep(db, ref)
  // A job nobody planned: whatever plans the stream's sweep asks for it.
  if (sweep === undefined) return
  const now = clock.now()
  const underWay = UNDER_WAY.has(sweep.phase)
  // A run that something brought forward, or that the queue tries again after a throw, waits for the stream's own time.
  if (!underWay && Date.parse(sweep.dueAt) > now) return again(Date.parse(sweep.dueAt) - now)
  // Looked at before anything is given up: a core that holds no credential leaves the stream's last sweep as it stands.
  if (slotsOf(account.source).some((slot) => !seams.secrets.has(sourceSecretName(ref.accountId, slot)))) return
  const connector = connectorOf(seams, account)
  const { source, capabilities } = connector
  const list = connector.listIds?.bind(connector)
  const firstReadEnded = (readStream(db, ref)?.lastOkAt ?? null) !== null
  if (list === undefined || connector.fetch === undefined || capabilities.listed.length === 0 || !firstReadEnded) {
    // Nothing to compare: the connector cannot list, or ask by id, or the stream's first read has not ended. A day later, again.
    putOffSweep(db, ref, aDayOn())
    return again(SWEEP_EVERY_MS)
  }
  const blockedBy = streamBlockedBy(db, ref)
  if (blockedBy !== null) {
    // The source refused the stream's own read: its listing may name nothing. The day's sweep is given up; one held or handed on stands.
    giveUpSweep(db, ref, { error: blockedBy, ...aDayOn() })
    again(SWEEP_EVERY_MS)
    return record({ outcome: "blocked", error: blockedBy })
  }
  if (!underWay) {
    beginSweep(db, ref, isoTime(now))
    // A sweep that waited to be confirmed is given up for the new one: the list of sources shows it no more.
    if (sweep.phase === "held") seams.onChanged(ref.accountId)
  }

  /** Takes the run's steps, until five are taken or 20,000 ms have passed, and says how they ended; throws what the listing throws. */
  const takeSteps = async (): Promise<Steps> => {
    let taken = 0
    const full = (): boolean => taken === SWEEP_RUN_STEPS || clock.monotonic() - startedAt >= RUN_LIMIT_MS
    // One step, then the event loop gets its turn: a long stream keeps no live work waiting.
    const step = async (): Promise<void> => {
      taken += 1
      await clock.turn()
    }
    // A sweep begun now, or cut short while it emptied what the last one gathered, empties that first.
    let phase: "clearing" | "listing" | "comparing" = sweep.phase === "listing" || sweep.phase === "comparing" ? sweep.phase : "clearing"
    while (!full()) {
      if (signal.aborted) return { end: "stopped", taken }
      if (phase === "clearing") {
        if (clearSweepItems(db, ref, SWEEP_CLEAR_ROWS) < SWEEP_CLEAR_ROWS) {
          beginListing(db, ref, isoTime(clock.now()))
          phase = "listing"
        }
        await step()
      } else if (phase === "listing") {
        const cursor = cursorSchema.parse(readSweep(db, ref)?.cursor ?? null)
        // Gone on from a cursor, a listing names something new first: one that began again from its start would never end.
        let resumed = cursor !== null
        for await (const page of list(ref.stream, cursor, signal)) {
          if (signal.aborted) return { end: "stopped", taken }
          const listed = PAGE_SCHEMA.safeParse(page)
          if (!listed.success) throw new InvalidPageError()
          const objectIds = listed.data.ids.map((item) => item.objectId)
          const added = storeListedPage(db, ref, { source, objectIds, cursor: listed.data.cursor, at: isoTime(clock.now()) })
          if (resumed && objectIds.length > 0 && added === 0) return { end: "repeated", taken }
          resumed = false
          await step()
          // A run that is full after a page cannot know whether it was the last: the next run asks from the page's cursor.
          if (full()) return { end: "more", taken }
        }
        // A listing that ends quietly once it is called off has not named everything.
        if (signal.aborted) return { end: "stopped", taken }
        beginComparing(db, ref, isoTime(clock.now()))
        phase = "comparing"
      } else {
        const compared = compareStep(db, ref, { source, kinds: capabilities.listed, limit: SWEEP_COMPARE_HEADS, at: isoTime(clock.now()) })
        await step()
        if (compared) return { end: "compared", taken }
      }
    }
    return { end: "more", taken }
  }

  let steps: Steps
  try {
    steps = await takeSteps()
  } catch (err) {
    // A listing that was called off rejects with whatever its signal was aborted with: the signal says so, and no error's class.
    if (signal.aborted) return record({ outcome: "stopped" })
    const outcome = outcomeOfFailure(err, clock.now())
    if (outcome !== undefined && INTERRUPTIONS.has(outcome.kind)) {
      // The sweep stands as it is, to go on from its cursor once the source can be asked again.
      const delayMs = settleFailedAsk(seams, ref.accountId, outcome)
      if (delayMs !== undefined) again(delayMs)
      return record(failedAskFields(err, outcome))
    }
    // Given up whole: half a listing proves nothing. What it gathered stays until the next sweep empties it, and nothing reads it.
    giveUpSweep(db, ref, { error: failureCode(err), ...aDayOn() })
    if (outcome === undefined) throw err
    again(SWEEP_EVERY_MS)
    return record(failedAskFields(err, outcome))
  }
  // A stop can land in the turn after the run's last step: the job does not ask for itself again then.
  if (steps.end === "stopped" || signal.aborted) return record({ outcome: "stopped" })
  if (steps.end === "more") {
    again(0)
    return record({ outcome: "more", steps: steps.taken })
  }
  if (steps.end === "repeated") {
    giveUpSweep(db, ref, { error: LISTING_REPEATED, ...aDayOn() })
    again(SWEEP_EVERY_MS)
    return record({ outcome: "failed", error: LISTING_REPEATED })
  }
  const { judged = 0, missing = 0 } = readSweep(db, ref) ?? {}
  const held = isHeldBack(missing, judged)
  // Held back, nothing is read: the user decides. Otherwise the source is asked by id about each item found, and its answer decides.
  const handedOn = !held && hasSweepItemsToRead(db, ref)
  endSweep(db, ref, { phase: held ? "held" : handedOn ? "reading" : "idle", ...aDayOn() })
  if (handedOn) enqueue(seams, refetchRequest(ref.accountId, ref.stream))
  again(SWEEP_EVERY_MS)
  record({ outcome: held ? "held" : "compared", steps: steps.taken, judged, missing })
  if (held) seams.onChanged(ref.accountId)
}
