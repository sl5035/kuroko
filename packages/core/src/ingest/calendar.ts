import { sourceSecretName, type Settings, type SourceSecretSlot } from "@kuroko/protocol"
import { z } from "zod"
import { AuthFailedError, RateLimitedError } from "../connectors/errors"
import { calendarWindow, readCalendarWindow, type CalendarReading } from "../connectors/google/calendar"
import { GOOGLE_SOURCE } from "../connectors/google/index"
import { createMcpClient, type McpClient } from "../connectors/google/mcp"
import { googleAddresses, revokeGrant, type AccessTokens, type GoogleCredential } from "../connectors/google/token"
import type { Clock } from "../platform/clock"
import { KurokoError } from "../platform/errors"
import type { Http } from "../platform/http"
import type { Logger } from "../platform/logger"
import type { Random } from "../platform/random"
import type { Secrets } from "../platform/secrets"
import { listAccounts, OTHER_IDENTITY, type AccountState, type CheckAnswer, type SourceAccount } from "../store/accounts"
import {
  deleteAllCalendar,
  deleteCalendarEventsOf,
  deleteCalendarOf,
  deleteStaleCalendarEvents,
  readCalendarReads,
  replaceCalendarWindow,
  saveCalendarRead
} from "../store/calendar"
import type { Db } from "../store/database"
import { deleteJobs, openJob } from "../store/jobs"
import { ownAccount, storeCheckAnswer } from "./check"
import { failureCode, isoTime } from "./encoding"
import { enqueue, type JobHandlers, type JobRequest } from "./jobs"
import type { AccountStops } from "./syncJob"
import { truncateLogSoon } from "./truncate"

/** The kind of the job that reads one account's calendar window; its key is the account's id, its payload `{ accountId }`. */
export const CALENDAR_JOB = "calendar"
/** How long after one run the next reads the calendar, in milliseconds, whatever the run came to. */
export const CALENDAR_EVERY_MS = 300_000
/** How long a row is kept after its event ended, and after the last read that stored or confirmed it, in milliseconds. */
export const CALENDAR_KEPT_MS = 604_800_000

/** Whether anything asks for the calendar: the brief or the cue. */
export function calendarWanted(settings: Pick<Settings, "meeting.brief" | "meeting.cue">): boolean {
  return settings["meeting.brief"] || settings["meeting.cue"]
}

/** What asks for a read of an account's calendar: one job for an account, however often it is asked for. */
export function calendarRequest(accountId: string): JobRequest {
  return { kind: CALENDAR_JOB, key: accountId, payload: { accountId } }
}

export interface CalendarSeams {
  db: Db
  clock: Clock
  random: Random
  logger: Logger
  http: Http
  secrets: Secrets
  tokens: AccessTokens
  /** The signal that aborts when the account is removed: the sync jobs' own. */
  stops: Pick<AccountStops, "signal">
  /** Asked at every run: the switches, and where the source is reached. */
  settings(): Pick<Settings, "meeting.brief" | "meeting.cue" | "sources.endpoints">
  /** Kuroko's version, which each call to Google names. */
  version: string
  /** Told the id of an account whose credential a read found refused, once that is stored as its check. */
  onChanged(accountId: string): void
  /** Told after each run but a stop, once what it stored, recorded or erased is committed: a cue or a read's trust may have changed. */
  rowsChanged(): void
}

export interface ReleaseSeams {
  http: Http
  clock: Clock
  logger: Logger
  secrets: Secrets
  tokens: AccessTokens
  /** Where Google is reached, as the setting stands. */
  settings(): Pick<Settings, "sources.endpoints">
}

/** What asks for the calendar's reads, or erases it: the store and the queue's seams, and the switches as they stand. */
interface Asking {
  db: Db
  clock: Clock
  random: Random
  settings(): Pick<Settings, "meeting.brief" | "meeting.cue">
}

/** A Google account the core runs, and how it stands. */
interface GoogleAccount {
  account: SourceAccount
  state: AccountState
}

/** How a run ended, as its log line tells it: `ok` with what it read, the code it recorded, or `waiting` or `stopped`. */
interface RunEnd {
  outcome: string
  reading: CalendarReading | null
}

const REQUEST_SCHEMA = z.strictObject({ accountId: z.string() })
const AUTH_FAILED = "auth_failed"
// What a run answers when it wrote nothing: it was called off, or the account or both switches went while it read.
const STOPPED = "stopped"
const REFUSED: CheckAnswer = { problem: AUTH_FAILED, missing: [], containers: [], expiresAt: null }

/** Raised before a request of a read that both switches, turned off while it ran, no longer ask for: its run then writes nothing. */
class CalendarNotWantedError extends KurokoError {}

/**
 * What a job runner needs to read the calendars of the Google accounts the core runs while a switch asks for them. A run prunes,
 * reads the account's window unless something holds the read back, and asks the next run; it throws only for a fault of the store.
 */
export function calendarHandlers(seams: CalendarSeams): JobHandlers {
  return {
    [CALENDAR_JOB]: async (payload, jobSignal) => {
      const { accountId } = REQUEST_SCHEMA.parse(payload)
      const { db, clock, logger } = seams
      const own = googleAccount(db, accountId)
      // An account that is gone, on its way out or not the core's has no calendar to read, and neither has another source's.
      if (own === undefined) return
      // Nothing of Google is kept that no switch asks for, and nothing follows.
      if (!calendarWanted(seams.settings())) {
        eraseCalendar(seams, accountId)
        return
      }
      const startedAt = clock.monotonic()
      pruneCalendar(seams)
      const { outcome, reading } = await run(seams, own, jobSignal)
      logger.info("calendar", "read", {
        accountId,
        outcome,
        stored: reading?.events.length ?? 0,
        leftOut: reading?.leftOut.length ?? 0,
        series: reading?.skipped.series ?? 0,
        unplaced: reading?.skipped.unplaced ?? 0,
        outside: reading?.skipped.outside ?? 0,
        pages: reading?.pages ?? 0,
        durationMs: Math.round(clock.monotonic() - startedAt)
      })
      if (outcome !== STOPPED) seams.rowsChanged()
    }
  }
}

/**
 * At a start and after a setting changed: with both switches off, erases every row and read state and takes every read off the queue;
 * else prunes, and asks a read, due now, of each Google account the core runs that has none open.
 */
export function settleCalendar(seams: Asking): void {
  const { db } = seams
  if (!calendarWanted(seams.settings())) {
    db.transaction(() => {
      if (deleteAllCalendar(db) > 0) truncateLogSoon(seams)
      for (const accountId of googleAccountIds(db)) deleteJobs(db, CALENDAR_JOB, accountId)
    })
    return
  }
  pruneCalendar(seams)
  db.transaction(() => {
    for (const accountId of googleAccountIds(db)) {
      // An open read keeps its time: this runs at a change of any setting, which must not hurry it.
      if (openJob(db, CALENDAR_JOB, accountId) === undefined) enqueue(seams, calendarRequest(accountId))
    }
  })
}

/**
 * Asks a read now, ending a wait, of the account named, or of every Google account the core runs when none is: only while a switch
 * is on.
 */
export function requestCalendarRead(seams: Asking, accountId?: string): void {
  const { db } = seams
  if (!calendarWanted(seams.settings())) return
  db.transaction(() => {
    for (const id of googleAccountIds(db, accountId)) enqueue(seams, calendarRequest(id))
  })
}

/**
 * Forgets the account's access token and, for a Google account with its three secrets, hands the HTTP seam the revocation of its grant
 * before it returns, and only logs how that ends, or that it was not made; called once the removal is stored and before the secrets go.
 */
export function releaseGoogleGrant(seams: ReleaseSeams, account: Pick<SourceAccount, "id" | "source">): void {
  const { http, clock, logger, secrets, tokens } = seams
  const accountId = account.id
  tokens.drop(accountId)
  if (account.source !== GOOGLE_SOURCE) return
  const ended = (outcome: string): void => logger.info("calendar", "revoke", { accountId, outcome })
  const credential = credentialOf(secrets, accountId)
  // Left unmade, the revocation leaves the grant alive at Google as a failed one does, and is logged alike.
  if (credential === undefined) {
    ended("secret_not_held")
    return
  }
  const { revoke } = googleAddresses(seams.settings()["sources.endpoints"].google)
  // On a signal of its own that nothing aborts: nothing waits for the revocation, and the transport's limit ends one left unanswered.
  void revokeGrant({ http, clock }, revoke, credential.refreshToken, new AbortController().signal).then(
    () => ended("ok"),
    (err: unknown) => ended(failureCode(err))
  )
}

/** Reads the account's window unless something holds the read back, and writes how the run ended. */
async function run(seams: CalendarSeams, own: GoogleAccount, jobSignal: AbortSignal | undefined): Promise<RunEnd> {
  const { db, clock, secrets, stops } = seams
  const accountId = own.account.id
  const { check } = own.state
  const unread = (outcome: string): RunEnd => ({ outcome, reading: null })
  // A refused grant, perhaps revoked at Google by the user, keeps no row it read; it and one acting as somebody else ask nothing.
  if (check?.answer?.problem === AUTH_FAILED) return unread(settle(seams, accountId, AUTH_FAILED, (at) => refuse(seams, accountId, at)))
  if (check?.error === OTHER_IDENTITY) return unread(recordCode(seams, accountId, OTHER_IDENTITY, null))
  const now = clock.now()
  const limited = readCalendarReads(db).find((read) => read.accountId === accountId)?.limitedUntil ?? null
  // A limit holds the read back, never the prune, which this run has made; nothing is recorded, so the limit stands.
  if (limited !== null && limited > isoTime(now)) return unread(settle(seams, accountId, "waiting", () => {}))
  const credential = credentialOf(secrets, accountId)
  if (credential === undefined) return unread(recordCode(seams, accountId, "secret_not_held", null))
  const stopped = stops.signal(accountId)
  const signal = jobSignal === undefined ? stopped : AbortSignal.any([jobSignal, stopped])
  let reading: CalendarReading
  // Only the read is tried: a fault of the store is thrown, for the queue to try the run again.
  try {
    reading = await readCalendarWindow(clientOf(seams, accountId, credential), calendarWindow(now), signal)
  } catch (err) {
    // A read that was called off has learnt nothing, whatever it failed with: the transport hands back no reply once it is.
    return unread(signal.aborted ? STOPPED : recordFailure(seams, accountId, err))
  }
  const outcome = storeReading(seams, accountId, reading)
  return outcome === STOPPED ? unread(STOPPED) : { outcome, reading }
}

/**
 * Writes how a run ended and asks the next run CALENDAR_EVERY_MS on, in one transaction, while the account is still a Google account
 * of the core's and a switch still on: answers `outcome`, or STOPPED where it wrote nothing, since a run outlives both.
 */
function settle(seams: CalendarSeams, accountId: string, outcome: string, write: (at: string) => void): string {
  const { db, clock } = seams
  return db.transaction(() => {
    if (googleAccount(db, accountId) === undefined || !calendarWanted(seams.settings())) return STOPPED
    write(isoTime(clock.now()))
    enqueue(seams, { ...calendarRequest(accountId), delayMs: CALENDAR_EVERY_MS })
    return outcome
  })
}

/** Stores a read of the account's window, asking the log's emptying where it deleted or rewrote a row; answers as `settle` does. */
function storeReading(seams: CalendarSeams, accountId: string, reading: CalendarReading): string {
  const { db } = seams
  const { window, events, leftOut } = reading
  return settle(seams, accountId, "ok", (at) => {
    if (replaceCalendarWindow(db, accountId, { ...window, rows: events, leftOut, at }) > 0) truncateLogSoon(seams)
    saveCalendarRead(db, accountId, { at, error: null, limitedUntil: null })
  })
}

/** Records a read that failed by its code, and answers as `settle` does; a grant Google refused also becomes the account's check. */
function recordFailure(seams: CalendarSeams, accountId: string, err: unknown): string {
  if (!(err instanceof AuthFailedError)) {
    const limitedUntil = err instanceof RateLimitedError && err.retryAt !== null ? isoTime(err.retryAt) : null
    return recordCode(seams, accountId, failureCode(err), limitedUntil)
  }
  // Google's answer to a read is the newest word on the grant: it is the account's check from here on, as a sync run's is.
  const outcome = settle(seams, accountId, AUTH_FAILED, (at) => {
    storeCheckAnswer(seams, accountId, { at, identity: null, answer: REFUSED })
    refuse(seams, accountId, at)
  })
  seams.tokens.drop(accountId)
  if (outcome === AUTH_FAILED) seams.onChanged(accountId)
  return outcome
}

/** Records a run that stored nothing by its code, keeping the rows it had; answers as `settle` does. */
function recordCode(seams: CalendarSeams, accountId: string, code: string, limitedUntil: string | null): string {
  return settle(seams, accountId, code, (at) => saveCalendarRead(seams.db, accountId, { at, error: code, limitedUntil }))
}

/** Erases the rows of an account whose grant Google refused, asking the log's emptying where one went, and records the refusal. */
function refuse(seams: CalendarSeams, accountId: string, at: string): void {
  const { db } = seams
  if (deleteCalendarEventsOf(db, accountId) > 0) truncateLogSoon(seams)
  saveCalendarRead(db, accountId, { at, error: AUTH_FAILED, limitedUntil: null })
}

/** Deletes every row whose event ended, or that no read confirmed, over CALENDAR_KEPT_MS ago, asking the log's emptying if any went. */
function pruneCalendar(seams: { db: Db; clock: Clock; random: Random }): void {
  const { db, clock } = seams
  db.transaction(() => {
    if (deleteStaleCalendarEvents(db, isoTime(clock.now() - CALENDAR_KEPT_MS)) > 0) truncateLogSoon(seams)
  })
}

/** Erases the account's rows and read state, asking the log's emptying where any row went. Called in the removal's transaction. */
export function eraseCalendar(seams: { db: Db; clock: Clock; random: Random }, accountId: string): void {
  const { db } = seams
  db.transaction(() => {
    if (deleteCalendarOf(db, accountId) > 0) truncateLogSoon(seams)
  })
}

/** The account where it is a Google account the core runs; else undefined. */
function googleAccount(db: Db, accountId: string): GoogleAccount | undefined {
  const own = ownAccount(db, accountId)
  return own?.account.source === GOOGLE_SOURCE ? own : undefined
}

/** The ids of the Google accounts the core runs: the one named where it is one, or all of them when none is named. */
function googleAccountIds(db: Db, accountId?: string): string[] {
  const ids = accountId === undefined ? listAccounts(db).map((account) => account.id) : [accountId]
  return ids.filter((id) => googleAccount(db, id) !== undefined)
}

/** The account's three secrets as the core holds them; undefined while any of them is not held. */
function credentialOf(secrets: Secrets, accountId: string): GoogleCredential | undefined {
  const held = (slot: SourceSecretSlot<"google">): string | undefined => secrets.get(sourceSecretName(accountId, slot))
  const [clientId, clientSecret, refreshToken] = [held("clientId"), held("clientSecret"), held("refreshToken")]
  if (clientId === undefined || clientSecret === undefined || refreshToken === undefined) return undefined
  return { clientId, clientSecret, refreshToken }
}

/** The account's client of Google's calendar server, on the core's access tokens: after a 401 it drops the one held for a fresh one. */
function clientOf(seams: CalendarSeams, accountId: string, credential: GoogleCredential): McpClient {
  const { http, clock, tokens, version } = seams
  const addresses = googleAddresses(seams.settings()["sources.endpoints"].google)
  const stillWanted = (): void => {
    if (!calendarWanted(seams.settings())) throw new CalendarNotWantedError("meeting.brief and meeting.cue are both off")
  }
  // Every request of a read waits for a token first: once both switches are off, no refresh starts and no call follows one under way.
  const token = async (signal: AbortSignal): Promise<string> => {
    stillWanted()
    const { value } = await tokens.get(accountId, credential, addresses.token, signal)
    stillWanted()
    return value
  }
  const renew = (signal: AbortSignal): Promise<string> => {
    tokens.drop(accountId)
    return token(signal)
  }
  return createMcpClient({ http, clock }, { url: addresses.calendar, version, token, renew })
}
