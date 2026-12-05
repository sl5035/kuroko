import { isoTime } from "../ingest/encoding"
import { type JobHandlers, runDue } from "../ingest/jobs"
import type { Clock } from "../platform/clock"
import { errorFields, type Logger } from "../platform/logger"
import type { Db } from "../store/database"
import { nextRunAt, releaseJobs } from "../store/jobs"

/** Runs the queued jobs of a running core in the background, one at a time. */
export interface Scheduler {
  /** Begins taking jobs. Those a process that died was holding are let go first, so they run again now. */
  start(): void
  /** Says that jobs may have been queued: the scheduler looks now, instead of when the next job it knows of falls due. */
  wake(): void
  /** Stops taking jobs and calls off the one in flight; resolves once it has ended. What is still queued runs after the next start. */
  stop(): Promise<void>
}

export interface SchedulerOptions {
  db: Db
  clock: Clock
  logger: Logger
  /** The handler of each kind of job the scheduler takes. */
  handlers: JobHandlers
}

/** Builds the scheduler of a core; it does nothing until `start`. */
export function createScheduler({ db, clock, logger, handlers }: SchedulerOptions): Scheduler {
  const kinds = Object.keys(handlers)
  let stopped = false
  // Aborts at a stop. The job in flight holds its signal, so one that waits on a provider ends then, not when the provider lets it.
  const stopping = new AbortController()
  let woken = false
  let interrupt = (): void => {}
  let finished = Promise.resolve()

  /** Waits so many milliseconds, or without end when given none, until `wake` or `stop` cuts the wait short. */
  function rest(ms?: number): Promise<void> {
    return new Promise((resolve) => {
      const cancel = ms === undefined ? undefined : clock.setTimeout(() => interrupt(), ms)
      interrupt = () => {
        cancel?.()
        interrupt = () => {}
        resolve()
      }
    })
  }

  /** How long until the first pending job may run, none at all when its time has come; undefined when no job is pending. */
  function untilNextJob(): number | undefined {
    // Asked whatever the clock reads: a job whose time came since the queue was last read must not be left without a waking.
    const runAt = nextRunAt(db, kinds)
    return runAt === undefined ? undefined : Math.max(0, Date.parse(runAt) - clock.now())
  }

  async function run(): Promise<void> {
    const released = releaseJobs(db, isoTime(clock.now()))
    if (released > 0) logger.info("jobs", "released", { jobs: released })
    while (!stopped) {
      woken = false
      // One job, then the event loop gets its turn: live work never waits for more than a single job of background work.
      const { done, failed } = await runDue({ db, clock, logger }, handlers, { limit: 1, signal: stopping.signal })
      if (stopped) break
      if (done + failed > 0) {
        await rest(0)
      } else if (!woken) {
        // A wake that came while the queue was being read may be about a job the reading missed: then it is read again at once.
        await rest(untilNextJob())
      }
    }
  }

  return {
    start() {
      // The isolation boundary: whatever the queue itself throws is logged by name, and the core goes on serving without it.
      finished = run().catch((err: unknown) => logger.error("jobs", "scheduler_failed", errorFields(err)))
    },
    wake() {
      woken = true
      interrupt()
    },
    stop() {
      stopped = true
      stopping.abort()
      interrupt()
      return finished
    }
  }
}
