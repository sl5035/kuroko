import { z } from "zod"
import { GOOGLE_SOURCE } from "../connectors/google/index"
import type { Clock } from "../platform/clock"
import type { Random } from "../platform/random"
import { listAccounts, readAccount, readAccountState } from "../store/accounts"
import type { Db } from "../store/database"
import { deleteJobs, openJob } from "../store/jobs"
import { queueStreams, SYNC_JOB, syncRequest } from "./accounts"
import { CHECK_JOB, checkRequest, ownAccount } from "./check"
import { isoTime } from "./encoding"
import { enqueue, type JobHandlers } from "./jobs"
import { queueRefetches } from "./refetch"
import { queueSweeps } from "./sweep"
import { isRead, type AccountStops } from "./syncJob"

/** How long after one check of an account's credential the next falls due, in milliseconds. */
export const CHECK_EVERY_MS = 86_400_000

/**
 * Asks for a read, due at once, of every stream of the account that is read, or of every such account when none is named, and
 * for each such stream's sweep and re-read where one is owed. A read that is under way is left to end by itself.
 */
export function queueReads(seams: { db: Db; clock: Clock; random: Random }, accountId?: string): void {
  const { db } = seams
  const ids = accountId === undefined ? listAccounts(db).map((account) => account.id) : [accountId]
  db.transaction(() => {
    for (const id of ids) {
      const state = readAccountState(db, id)
      if (!isRead(readAccount(db, id), state)) continue
      // A read under way that fails is counted once and waits its minute; asked for again, it would fail twice and wait five.
      const waiting = state.streams.filter((stream) => openJob(db, SYNC_JOB, syncRequest(id, stream).key)?.status !== "running")
      queueStreams(seams, id, waiting)
      queueSweeps(seams, id, state.streams)
      queueRefetches(seams, id, state.streams)
    }
  })
}

/** Asks for the check of an account the core runs a day after its last one ended, or at once when that day has passed. */
export function queueDailyCheck(seams: { db: Db; clock: Clock; random: Random }, accountId: string): void {
  const { db, clock } = seams
  const last = lastCheckAt(db, accountId)
  if (last === undefined) return
  const delayMs = Math.max(0, Date.parse(last) + CHECK_EVERY_MS - clock.now())
  // A check that waits, for its day or for another try, keeps its time: asked for with the day's delay it would be put off.
  if (delayMs > 0 && openJob(db, CHECK_JOB, accountId) !== undefined) return
  enqueue(seams, { ...checkRequest(accountId), delayMs })
}

/** Takes away an account's check that waits for a later time, as the daily one does; one that is due or under way stays. */
export function dropWaitingCheck({ db, clock }: { db: Db; clock: Clock }, accountId: string): void {
  const open = openJob(db, CHECK_JOB, accountId)
  if (open?.status === "pending" && open.runAt > isoTime(clock.now())) deleteJobs(db, CHECK_JOB, accountId)
}

export interface ScheduleSeams {
  db: Db
  clock: Clock
  random: Random
  /** Gives each check the signal that aborts when its account is removed. */
  leaving: Pick<AccountStops, "signal">
  /** Told once a check has ended: a credential may have come into use or been dropped. */
  hostsMayHaveChanged(): void
}

const REQUEST_SCHEMA = z.strictObject({ accountId: z.string() })

/** The check job's handlers, each run followed by what a check leads to: the next one a day later, and a read of the account's streams. */
export function onSchedule(seams: ScheduleSeams, handlers: JobHandlers): JobHandlers {
  const check = handlers[CHECK_JOB]
  if (check === undefined) return handlers
  return {
    ...handlers,
    [CHECK_JOB]: async (payload, jobSignal) => {
      const { accountId } = REQUEST_SCHEMA.parse(payload)
      const left = seams.leaving.signal(accountId)
      try {
        await check(payload, jobSignal === undefined ? left : AbortSignal.any([jobSignal, left]))
      } catch (err) {
        // A check that was called off because its account is being removed is no failure: its job went with the request.
        if (!left.aborted) throw err
        return
      }
      seams.hostsMayHaveChanged()
      // Nothing follows for an account the core does not check of its own accord: one gone, paused, never checked, or of Google.
      if (lastCheckAt(seams.db, accountId) === undefined) return
      enqueue(seams, { ...checkRequest(accountId), delayMs: CHECK_EVERY_MS })
      queueReads(seams, accountId)
    }
  }
}

/**
 * When an account was last checked, if the core checks it of its own accord: it runs it, has checked it before, it is not paused, and
 * it is not a Google account.
 */
function lastCheckAt(db: Db, accountId: string): string | undefined {
  const own = ownAccount(db, accountId)
  // A Google account's check asks Google for a token, which only somebody's asking does; while a switch is on, the calendar's reads
  // find a refused grant.
  if (own === undefined || own.account.status === "paused" || own.account.source === GOOGLE_SOURCE) return undefined
  return own.state.check?.at
}
