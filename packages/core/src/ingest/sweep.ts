import type { Clock } from "../platform/clock"
import type { Random } from "../platform/random"
import type { Db } from "../store/database"
import { openJob } from "../store/jobs"
import { planSweep, readSweep, setSweepDue, type SweepPhase } from "../store/sweeps"
import { SWEEP_JOB, sweepRequest } from "./accounts"
import { isoTime } from "./encoding"
import { enqueue } from "./jobs"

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

// The phases in which a sweep has steps of its own left to take, whatever time the stream's next sweep is due at.
const UNDER_WAY: ReadonlySet<SweepPhase> = new Set(["clearing", "listing", "comparing"])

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
