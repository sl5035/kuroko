import type { Clock } from "../platform/clock"
import type { Logger } from "../platform/logger"
import { newId, type Random } from "../platform/random"
import type { Db } from "../store/database"
import {
  dueJobs,
  dueJobsOfKinds,
  finishJob,
  insertJob,
  leaseJob,
  openJob,
  recordJobFailure,
  requeueJob,
  rescheduleJob,
  type Job
} from "../store/jobs"
import { failureCode, isoTime } from "./encoding"

/** Work to do in the background. A key names one piece of work of its kind: asking for it twice gives one job. */
export interface JobRequest {
  kind: string
  key: string
  /** What the handler is given; any JSON value. */
  payload: unknown
  /** How long to wait before the job may run. Asking again with a delay starts the wait afresh; asking without one ends it. */
  delayMs?: number
  /** The longest that asking again may keep the job waiting, counted from when it was first asked for; `delayMs` when omitted. */
  maxWaitMs?: number
}

/**
 * Does one job's work. It may run again for the same payload, so it must be safe to repeat; a throw means try again later.
 * The signal, when whoever runs the job has one, aborts as they stop: a job that waits on something outside the core ends then.
 */
export type JobHandler = (payload: unknown, signal?: AbortSignal) => void | Promise<void>

/** The handler of each kind of job a runner takes; it leaves jobs of every other kind alone. */
export type JobHandlers = Readonly<Record<string, JobHandler>>

export interface RunOptions {
  /** The most jobs one call takes. */
  limit: number
  /** Runs jobs whose time has not come yet, for a seed or a test: neither a quiet period nor a retry delay is waited out. */
  ignoreDelays?: boolean
  /** Handed to every handler: it aborts when whoever runs the jobs is stopping. */
  signal?: AbortSignal
  /** Finds the due jobs by their kind: for handlers of a few kinds with a handful of jobs each, so that no other kind's jobs are read. */
  byKind?: boolean
}

export interface RunSummary {
  /** Jobs whose handler finished. */
  done: number
  /** Jobs whose handler threw, whether they will be tried again or not. */
  failed: number
}

export const MAX_JOB_ATTEMPTS = 5

// A job still held after this is taken to belong to a process that died. Jobs are safe to repeat, so one that was
// merely slow costs a second run and nothing else.
const LEASE_MS = 5 * 60_000
const FIRST_RETRY_MS = 30_000

/** How long a job waits after it failed for the `attempts`th time: 30 seconds, then four times longer after each further failure. */
export function jobRetryDelayMs(attempts: number): number {
  return FIRST_RETRY_MS * 4 ** (attempts - 1)
}

/**
 * Asks for a job. While one for the same kind and key waits, asking with a delay puts it off, up to its longest wait, and asking
 * without one makes it due at once: a burst of requests becomes one run. One that is already running runs once more afterwards.
 * One that failed and waits for another try beyond the delay asked with is tried once that delay has passed.
 */
export function enqueue({ db, clock, random }: { db: Db; clock: Clock; random: Random }, request: JobRequest): void {
  const { kind, key, payload, delayMs = 0, maxWaitMs = delayMs } = request
  const now = clock.now()
  const at = isoTime(now)
  const runAt = isoTime(now + delayMs)
  const open = openJob(db, kind, key)
  if (open === undefined) {
    insertJob(db, { id: newId(clock, random), kind, key, payload, runAt, at })
  } else if (open.status === "running") {
    // A running job may already have read what this request is about, so only another run is sure to see it.
    requeueJob(db, open.id, { runAt, at })
  } else if (open.runAt > at) {
    // A job whose time has come is left as it is; one that waits is put off or brought forward, never past its longest wait.
    const latest = isoTime(Date.parse(open.createdAt) + maxWaitMs)
    // The wait for another try is the queue's own, and nothing that was asked for: a request waits its own delay, and no longer.
    const waitsForTry = open.attempts > 0 && runAt < open.runAt
    const next = delayMs === 0 ? at : waitsForTry ? runAt : laterOf(open.runAt, runAt < latest ? runAt : latest)
    if (next !== open.runAt) rescheduleJob(db, open.id, { runAt: next, at })
  }
}

/** Runs the jobs that are due, oldest first, and returns how they went. A job is removed once its handler has finished. */
export async function runDue(
  { db, clock, logger }: { db: Db; clock: Clock; logger: Logger },
  handlers: JobHandlers,
  { limit, ignoreDelays = false, signal, byKind = false }: RunOptions
): Promise<RunSummary> {
  const summary = { done: 0, failed: 0 }
  const due = { kinds: Object.keys(handlers), now: isoTime(clock.now()), ignoreDelays, limit }
  for (const job of byKind ? dueJobsOfKinds(db, due) : dueJobs(db, due)) {
    const handler = handlers[job.kind]
    const leasedAt = clock.now()
    if (handler === undefined || !leaseJob(db, job.id, { until: isoTime(leasedAt + LEASE_MS), at: isoTime(leasedAt) })) continue
    try {
      await handler(job.payload, signal)
    } catch (err) {
      const error = failureCode(err)
      const attempts = recordFailure({ db, clock }, job, error)
      logger.warn("jobs", "job_failed", { jobId: job.id, kind: job.kind, attempts, error, final: attempts >= MAX_JOB_ATTEMPTS })
      summary.failed += 1
      continue
    }
    finishJob(db, job.id, isoTime(clock.now()))
    summary.done += 1
  }
  return summary
}

/** Runs jobs until none is due, giving way to other work after each, and returns how they all went. */
export async function drain(
  seams: { db: Db; clock: Clock; logger: Logger },
  handlers: JobHandlers,
  { ignoreDelays = false }: { ignoreDelays?: boolean } = {}
): Promise<RunSummary> {
  const total = { done: 0, failed: 0 }
  for (;;) {
    const { done, failed } = await runDue(seams, handlers, { limit: 1, ignoreDelays })
    if (done + failed === 0) return total
    total.done += done
    total.failed += failed
    // One job, then the event loop gets its turn: live work never waits for more than a single job of background work.
    await seams.clock.turn()
  }
}

function laterOf(first: string, second: string): string {
  return first > second ? first : second
}

/** Counts a failed run, and schedules the next unless that was the last one allowed; returns the count. */
function recordFailure({ db, clock }: { db: Db; clock: Clock }, job: Job, error: string): number {
  const attempts = job.attempts + 1
  const now = clock.now()
  const runAt = attempts >= MAX_JOB_ATTEMPTS ? null : isoTime(now + jobRetryDelayMs(attempts))
  recordJobFailure(db, job.id, { attempts, error, runAt, at: isoTime(now) })
  return attempts
}
