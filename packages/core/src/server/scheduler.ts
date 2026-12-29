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
   * While it rests in a meeting, or after the queue failed, it looks once that rest is over.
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
  /** Asked before each job is taken: the kinds to leave untaken for now. Nothing is held when omitted. */
  held?(): Held
}

/** What the scheduler leaves untaken for now. */
export interface Held {
  /** The kinds whose jobs stay pending, however due they are. A job of one of them that has begun finishes. */
  kinds: readonly string[]
  /** When to look again though nothing wakes the scheduler, in epoch milliseconds: the soonest the hold can end; null waits for a wake. */
  until: number | null
}

/** Nothing held: every kind is taken as its jobs fall due. */
export const NOTHING_HELD: Held = { kinds: [], until: null }

/** How long the scheduler rests after each job while a meeting is live, in milliseconds. */
export const MEETING_REST_MS = 200
/** How long the scheduler rests, in milliseconds, after the queue itself could not be read or written, before it tries again. */
export const FAILED_RUN_REST_MS = 60_000

/** Builds the scheduler of a core; it does nothing until `start`. */
export function createScheduler({
  db,
  clock,
  logger,
  handlers,
  first = [],
  inMeeting = () => false,
  held = () => NOTHING_HELD
}: SchedulerOptions): Scheduler {
  const kinds = Object.keys(handlers)
  // The kinds of the hold the log was last told of, joined: empty while nothing is held.
  let loggedHold = ""
  let stopped = false
  // Aborts at a stop. The job in flight holds its signal, so one that waits on a provider ends then, not when the provider lets it.
  const stopping = new AbortController()
  let woken = false
  // Whether the wait under way is one that no wake cuts short: a meeting's rest, or the one after a run that failed.
  let resting = false
  let interrupt = (): void => {}
  let finished = Promise.resolve()

  /**
   * Waits so many milliseconds, or without end when given none, until `stop` cuts the wait short. `wake` does so too,
   * but while `resting`.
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

  /**
   * Runs one job that is due of a kind not held, and says whether there was one: of the kinds that go first if one of those is
   * due, else of any kind.
   */
  async function runOne(hold: Held): Promise<boolean> {
    const one = { limit: 1, signal: stopping.signal }
    const takable = handlersOf(handlers, (kind) => !hold.kinds.includes(kind))
    if (first.length > 0) {
      const firstHandlers = handlersOf(takable, (kind) => first.includes(kind))
      // Found by kind: a look by time for kinds of which none is due would read every due job of every other kind.
      const taken = await runDue({ db, clock, logger }, firstHandlers, { ...one, byKind: true })
      // A stop that came during that look is obeyed before the next: no job is taken after it.
      if (tookAJob(taken) || stopped) return tookAJob(taken)
    }
    return tookAJob(await runDue({ db, clock, logger }, takable, one))
  }

  /** How long until the first pending job may run, none at all when its time has come; undefined when none may run before a wake. */
  function untilNextJob(hold: Held): number | undefined {
    const takableKinds = kinds.filter((kind) => !hold.kinds.includes(kind))
    const heldKinds = kinds.filter((kind) => hold.kinds.includes(kind))
    // Asked whatever the clock reads: a job whose time came since the queue was last read must not be left without a waking.
    const runAt = nextRunAt(db, takableKinds)
    const times = runAt === undefined ? [] : [Date.parse(runAt)]
    // Read apart, since a held job that is due would read as due now: it is looked at once the hold may end, and not before its time.
    if (hold.until !== null) {
      const heldRunAt = nextRunAt(db, heldKinds)
      if (heldRunAt !== undefined) times.push(Math.max(Date.parse(heldRunAt), hold.until))
    }
    return times.length === 0 ? undefined : Math.max(0, Math.min(...times) - clock.now())
  }

  /** Logs a hold of kinds the scheduler takes as it begins, changes and ends, and nothing at the passes between. */
  function logHold(hold: Held): void {
    const heldKinds = kinds.filter((kind) => hold.kinds.includes(kind)).join(",")
    if (heldKinds === loggedHold) return
    if (heldKinds === "") logger.info("jobs", "hold_ended", { kinds: loggedHold })
    else logger.info("jobs", "held", { kinds: heldKinds, until: hold.until === null ? null : isoTime(hold.until) })
    loggedHold = heldKinds
  }

  async function run(): Promise<void> {
    const released = releaseJobs(db, isoTime(clock.now()))
    if (released > 0) logger.info("jobs", "released", { jobs: released })
    while (!stopped) {
      woken = false
      // Asked at every pass, and its end with it: one kept from when the hold began would lie in the past once it was reached.
      const hold = held()
      logHold(hold)
      // One job, then the event loop gets its turn: live work never waits for more than a single job of background work.
      const took = await runOne(hold)
      if (stopped) break
      if (took) {
        // In a meeting the turn is a rest, and no wake cuts it: jobs that are queued in a burst would otherwise run back to back.
        resting = inMeeting()
        await rest(resting ? MEETING_REST_MS : 0)
        resting = false
      } else if (!woken) {
        // A wake that came while the queue was being read may be about a job the reading missed: then it is read again at once.
        await rest(untilNextJob(hold))
      }
    }
  }

  /** Runs the queue until a stop: what the queue itself throws, such as a lock or a full disk, ends that run, and another follows. */
  async function keepRunning(): Promise<void> {
    while (!stopped) {
      try {
        await run()
      } catch (err) {
        // The isolation boundary: it is logged by name, and the core goes on serving meanwhile.
        logger.error("jobs", "scheduler_failed", errorFields(err))
        if (stopped) return
        // No wake cuts this short: a try at a locked database holds the core's thread for as long as the lock is waited for.
        resting = true
        await rest(FAILED_RUN_REST_MS)
        resting = false
      }
    }
  }

  return {
    start() {
      finished = keepRunning()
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

/** The handlers of the kinds `keep` says yes to. */
function handlersOf(handlers: JobHandlers, keep: (kind: string) => boolean): JobHandlers {
  return Object.fromEntries(Object.entries(handlers).filter(([kind]) => keep(kind)))
}

/** Whether a run of the queue took a job, whether its handler finished or threw. */
function tookAJob({ done, failed }: RunSummary): boolean {
  return done + failed > 0
}
