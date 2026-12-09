import { isoTime } from "../ingest/encoding"
import { type JobHandlers, runDue, type RunSummary } from "../ingest/jobs"
import type { Clock } from "../platform/clock"
import { errorFields, type Logger } from "../platform/logger"
import type { Db } from "../store/database"
import { nextRunAt, releaseJobs } from "../store/jobs"

/** Runs the queued jobs of a running core in the background, one at a time. */
export interface Scheduler {
  /** Begins taking jobs. Those a process that died was holding are let go first, so they run again now. */
  start(): void
  /**
   * Says that jobs may have been queued: the scheduler looks now, instead of when the next job it knows of falls due.
   * While it rests in a meeting it looks once that rest is over.
   */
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
  /** The kinds whose due jobs are taken before any other kind's, each holding a handful of jobs at most; none when omitted. */
  first?: readonly string[]
  /** Whether a meeting is live: the scheduler then rests after each job, so that the meeting's own work is not kept waiting. */
  inMeeting?(): boolean
}

/** How long the scheduler rests after each job while a meeting is live, in milliseconds. */
export const MEETING_REST_MS = 200

/** Builds the scheduler of a core; it does nothing until `start`. */
export function createScheduler({ db, clock, logger, handlers, first = [], inMeeting = () => false }: SchedulerOptions): Scheduler {
  const kinds = Object.keys(handlers)
  const firstHandlers: JobHandlers = Object.fromEntries(Object.entries(handlers).filter(([kind]) => first.includes(kind)))
  let stopped = false
  // Aborts at a stop. The job in flight holds its signal, so one that waits on a provider ends then, not when the provider lets it.
  const stopping = new AbortController()
  let woken = false
  // Whether the wait under way is a meeting's rest, which no wake cuts short.
  let resting = false
  let interrupt = (): void => {}
  let finished = Promise.resolve()

  /**
   * Waits so many milliseconds, or without end when given none, until `stop` cuts the wait short. `wake` does so too,
   * but for the rest of a meeting.
   */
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

  /** Runs one job that is due and says whether there was one: of the kinds that go first if one of those is due, else of any kind. */
  async function runOne(): Promise<boolean> {
    const one = { limit: 1, signal: stopping.signal }
    if (first.length > 0) {
      // Found by kind: a look by time for kinds of which none is due would read every due job of every other kind.
      const taken = await runDue({ db, clock, logger }, firstHandlers, { ...one, byKind: true })
      // A stop that came during that look is obeyed before the next: no job is taken after it.
      if (tookAJob(taken) || stopped) return tookAJob(taken)
    }
    return tookAJob(await runDue({ db, clock, logger }, handlers, one))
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
      const took = await runOne()
      if (stopped) break
      if (took) {
        // In a meeting the turn is a rest, and no wake cuts it: jobs that are queued in a burst would otherwise run back to back.
        resting = inMeeting()
        await rest(resting ? MEETING_REST_MS : 0)
        resting = false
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
      if (!resting) interrupt()
    },
    stop() {
      stopped = true
      stopping.abort()
      interrupt()
      return finished
    }
  }
}

/** Whether a run of the queue took a job, whether its handler finished or threw. */
function tookAJob({ done, failed }: RunSummary): boolean {
  return done + failed > 0
}
