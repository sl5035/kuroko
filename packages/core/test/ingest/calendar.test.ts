import { sourceSecretName, type Settings } from "@kuroko/protocol"
import { describe, expect, test } from "vitest"
import { z } from "zod"
import { CALENDAR_SCOPE, createAccessTokens, GOOGLE_HOSTS } from "../../src/connectors/google/token"
import { allowSource, CONNECTORS } from "../../src/connectors/registry"
import {
  CALENDAR_EVERY_MS,
  CALENDAR_JOB,
  CALENDAR_KEPT_MS,
  calendarHandlers,
  calendarRequest,
  calendarWanted,
  eraseCalendar,
  releaseGoogleGrant,
  requestCalendarRead,
  settleCalendar,
  type CalendarSeams
} from "../../src/ingest/calendar"
import { disconnectAccount } from "../../src/ingest/disconnect"
import { isoTime } from "../../src/ingest/encoding"
import { drain, enqueue, runDue, type RunSummary } from "../../src/ingest/jobs"
import { createAccountStops, type AccountStops } from "../../src/ingest/syncJob"
import { createAllowList, type AllowList } from "../../src/platform/http"
import {
  insertAccount,
  insertManagedAccount,
  OTHER_IDENTITY,
  readAccountState,
  readCalendarEvents,
  readCalendarReads,
  replaceCalendarWindow,
  saveCalendarRead,
  saveCheckAnswer,
  saveCheckError,
  type CalendarRow,
  type CheckAnswer,
  type Db,
  type SourceAccount
} from "../../src/store"
import { createTestPlatform, FakeClock, type MemoryLogger, type RecordedHttp, type RecordedResponse } from "../../src/testing/index"
import { openBench } from "./support"

// Google's replies are written from its reference as of 2026-12-06, not recorded: a refresh, its refusal and a revocation, `list_events`'
// pages, an approval it waits for (-32021), a 401 carrying a tool's failure. Made up: the client, the grant, every event, person and word.

/** Where the clock of every test starts. */
const NOW = Date.parse("2026-12-07T15:00:00.000Z")
const MINUTE = 60_000
const HOUR = 3_600_000
const DAY = 86_400_000
/** An id of the form a core draws for an account it connects: a source's secret is named after such an id. */
const OWN = "01JE0ACCT0000000000000000A"
const OTHER = "01JE0ACCT0000000000000000B"
/** A second Google account the core runs, which a test connects beside the desk's own. */
const SECOND = "01JE0ACCT0000000000000000C"
/** An account of Linear the core runs, which a test connects beside the desk's own. */
const TRACKER = "made-up-tracker"
const TOKEN_URL = "https://oauth2.googleapis.com/token"
const REVOKE_URL = "https://oauth2.googleapis.com/revoke"
const CALENDAR_URL = "https://calendarmcp.googleapis.com/mcp/v1"
/** An address on this Mac in place of Google's own. */
const STAND_IN = "http://localhost:4010"
/** Kuroko's version, as each call names it. */
const VERSION = "0.1.0"
/** None has the form of Google's own, so that no secret scan takes one for a credential. */
const CREDENTIAL = {
  clientId: "made-up-client.apps.googleusercontent.com",
  clientSecret: "made-up-client-secret",
  refreshToken: "made-up/refresh+token"
}
const ACCESS_TOKEN = "made-up-access-token"
/** Who the account's first check named. */
const MAYA = { ref: "google:user:104912385077395625517", name: "maya.okafor@example.com" }
const PASSED: CheckAnswer = { problem: null, missing: [], containers: [], expiresAt: null }
const REFUSED: CheckAnswer = { problem: "auth_failed", missing: [], containers: [], expiresAt: null }
/** The window a run at NOW reads: from 30 minutes before it to 18 hours after it. */
const WINDOW = { from: "2026-12-07T14:30:00.000Z", to: "2026-12-08T09:00:00.000Z" }
/** Made up, and put where a calendar or Google writes words of its own: none of them may reach the log. */
const PLANTED = {
  title: "cobalt-orchard planning",
  email: "planted.person@example.com",
  description: "the heron sleeps at noon",
  google: "Google's own words, quoting the grant"
}
/** What both servers answer, with a 401, a call whose token they do not take: a tool's failure, in words of Google's. */
const TOKEN_TAKEN_BY_NONE = { content: [{ type: "text", text: PLANTED.google }], isError: true, resultType: "complete" }
const CALL_SCHEMA = z.object({
  id: z.number(),
  params: z.object({ arguments: z.record(z.string(), z.unknown()), _meta: z.record(z.string(), z.unknown()) })
})

/** Google as the HTTP double answers it: a refresh's reply and a revocation's, and the calendar server's to each call by the call's id. */
interface StandIn {
  /** What every refresh is answered. */
  token: RecordedResponse
  /** What every revocation is answered. */
  revoke: RecordedResponse
  /** The events the calendar holds, which every call that `next` does not answer is given as one page. */
  events: unknown[]
  /** Replies to the calendar server's next calls, in order, each made for the id of the call it answers. */
  next: ((id: number) => RecordedResponse)[]
}

/** What a test of the job works at: a database with a Google account the core runs, the job's seams over doubles, and what they keep. */
interface Desk {
  db: Db
  clock: FakeClock
  logger: MemoryLogger
  http: RecordedHttp
  /** The hosts the double lets through, as a core's: Google's own, and a stand-in's. */
  allowList: AllowList
  stops: AccountStops
  seams: CalendarSeams
  /** The switches and where Google is reached, as each run asks for them: the brief is on. */
  settings: Pick<Settings, "meeting.brief" | "meeting.cue" | "sources.endpoints">
  google: StandIn
  /** The ids of the accounts the job told of, in order. */
  told: string[]
  /** How the run whose record the log held last ended, each time the job told that what a run wrote is committed. */
  committed: unknown[]
}

interface QueuedJob {
  kind: string
  key: string
  status: string
  attempts: number
  runAt: string
}

/**
 * A desk whose Google account the core connected an hour before NOW, whose first check named Maya, with its three secrets held,
 * and Google's hosts allowed as a core allows them, a stand-in's as well. No read is asked for yet.
 */
function openDesk(): Desk {
  const bench = openBench(new FakeClock(NOW))
  const { db, clock, random, logger } = bench
  const google: StandIn = { token: grant(), revoke: { status: 200 }, events: [meeting("made-up-review")], next: [] }
  const allowList = createAllowList()
  allowSource(allowList, CONNECTORS.google, undefined)
  allowSource(allowList, CONNECTORS.google, STAND_IN)
  const platform = createTestPlatform({ clock, random, logger, allowList, standIn: ({ url, body }) => answer(google, url, body) })
  const account: SourceAccount = {
    id: OWN,
    source: "google",
    label: "google",
    config: { containers: [], since: null, options: {} },
    status: "connected",
    createdAt: isoTime(NOW - HOUR)
  }
  insertManagedAccount(db, account)
  saveCheckAnswer(db, OWN, { at: isoTime(NOW - HOUR), identity: MAYA, answer: PASSED })
  for (const [slot, value] of Object.entries(CREDENTIAL)) platform.secrets.set(`source.${OWN}.${slot}`, value)
  const settings: Desk["settings"] = { "meeting.brief": true, "meeting.cue": false, "sources.endpoints": {} }
  const stops = createAccountStops()
  const told: string[] = []
  const committed: unknown[] = []
  const { http, secrets } = platform
  const seams: CalendarSeams = {
    db,
    clock,
    random,
    logger,
    http,
    secrets,
    tokens: createAccessTokens({ http, clock }),
    stops,
    settings: () => settings,
    version: VERSION,
    onChanged(accountId) {
      told.push(accountId)
    },
    rowsChanged() {
      committed.push(logger.records.at(-1)?.fields.outcome)
    }
  }
  return { db, clock, logger, http, allowList, stops, seams, settings, google, told, committed }
}

/** What the stand-in answers a request: a refresh's reply or a revocation's, or the calendar server's to the call's id. */
function answer(google: StandIn, url: string, body: string): RecordedResponse | undefined {
  const { pathname } = new URL(url)
  if (pathname === "/token") return google.token
  if (pathname === "/revoke") return google.revoke
  if (pathname !== "/mcp/v1") return undefined
  const { id } = CALL_SCHEMA.parse(JSON.parse(body))
  return (google.next.shift() ?? ((call: number) => page(call, { events: google.events })))(id)
}

/** A reply whose body is JSON. */
function json(body: unknown, status = 200, headers: Record<string, string> = {}): RecordedResponse {
  return { status, headers: { "content-type": "application/json", ...headers }, body: JSON.stringify(body) }
}

/** What Google answers a refresh it grants: a token of `seconds`, its scopes among those granted. */
function grant(seconds = 3_599): RecordedResponse {
  return json({ access_token: ACCESS_TOKEN, expires_in: seconds, scope: `${CALENDAR_SCOPE} openid`, token_type: "Bearer" })
}

/** The calendar server's answer to the call of `id`: a page of `list_events`. */
function page(id: number, content: unknown, afterMs?: number): RecordedResponse {
  const result = { structuredContent: content, isError: false, resultType: "complete" }
  return { ...json({ jsonrpc: "2.0", id, result }), ...(afterMs === undefined ? {} : { afterMs }) }
}

/** Maya Okafor's meeting with the user from 16:00 to 16:30 on the window's first day, as Google gives it, with `members` in place. */
function meeting(id: string, members: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    id,
    status: "confirmed",
    summary: "Made-up ledger review",
    description: "<p>The made-up ledger's numbers</p>",
    start: { dateTime: "2026-12-07T16:00:00Z", timeZone: "UTC" },
    end: { dateTime: "2026-12-07T16:30:00Z", timeZone: "UTC" },
    attendees: [
      { email: "Maya.Okafor@example.com", displayName: "Maya Okafor", responseStatus: "accepted", organizer: true },
      { email: "user@example.com", responseStatus: "accepted", self: true }
    ],
    organizer: { email: "maya.okafor@example.com", displayName: "Maya Okafor" },
    conferenceData: { videoEntryPoint: { uri: `https://meet.example.com/${id}` } },
    htmlLink: `https://calendar.example.com/event?eid=${id}`,
    updated: "2026-12-06T10:00:00.000Z",
    ...members
  }
}

/** A row as the table keeps it, of an event from `startsAt` to `endsAt`, both in epoch milliseconds. */
function row(eventId: string, startsAt: number, endsAt: number): CalendarRow {
  return {
    eventId,
    startsAt: isoTime(startsAt),
    endsAt: isoTime(endsAt),
    title: "Made-up review",
    description: "",
    organizer: null,
    attendees: [],
    conferenceUrl: null,
    link: null,
    updatedAt: null
  }
}

/** Stores rows as a read at `at` of an empty window would: each kept, and no other row deleted. */
function keep({ db }: Desk, rows: CalendarRow[], at: number): void {
  replaceCalendarWindow(db, OWN, { from: isoTime(at), to: isoTime(at), rows, leftOut: [], at: isoTime(at) })
}

/** Asks for a read of the account at once, as a start or a wake does, and runs what is due to its end. */
function read(desk: Desk): Promise<RunSummary> {
  enqueue(desk.seams, calendarRequest(OWN))
  return due(desk)
}

/** Runs what the queue holds that is due, to its end, as the background work does. */
function due({ seams }: Desk): Promise<RunSummary> {
  return drain(seams, calendarHandlers(seams))
}

/** Gives a run that was just started its turns with no time passing: it goes on until it waits for a reply or for the clock. */
async function turns({ clock }: Desk): Promise<void> {
  for (let turn = 0; turn < 20; turn++) await clock.turn()
}

/** Each request the double was asked, as its method and address. */
function asked({ http }: Desk): string[] {
  return http.requests.map(({ method, url }) => `${method} ${url}`)
}

/** The account's rows, as their events' ids and when a read last stored or confirmed each. */
function held({ db }: Desk): { eventId: string; fetchedAt: string }[] {
  return db.all("SELECT event_id AS eventId, fetched_at AS fetchedAt FROM calendar_event WHERE account_id = ? ORDER BY event_id", OWN)
}

/** Every read state the table holds, of any account, whatever its status. */
function readStates({ db }: Desk): unknown[] {
  return db.all("SELECT account_id AS accountId, last_ok_at AS lastOkAt, last_error AS lastError FROM calendar_read ORDER BY account_id")
}

/** The jobs the queue holds, whatever their kind and state, by kind and key. */
function jobs({ db }: Desk): QueuedJob[] {
  return db.all<QueuedJob>("SELECT kind, key, status, attempts, run_at AS runAt FROM job ORDER BY kind, key")
}

/** The account's read as the queue holds it while it waits, due so many milliseconds after NOW. */
function nextRead(dueAfterMs: number): QueuedJob {
  return { kind: CALENDAR_JOB, key: OWN, status: "pending", attempts: 0, runAt: isoTime(NOW + dueAfterMs) }
}

/** The emptying of the database's log file as the queue holds it, asked for so many milliseconds after NOW. */
function emptying(askedAfterMs: number): QueuedJob {
  return { kind: "truncate-log", key: "truncate-log", status: "pending", attempts: 0, runAt: isoTime(NOW + askedAfterMs + 2_000) }
}

/** The record a run of the account writes: how it ended, and what it read and how long it took where that is not nothing. */
function readRecord(
  outcome: string,
  counts: Partial<Record<"stored" | "leftOut" | "series" | "unplaced" | "outside" | "pages" | "durationMs", number>> = {}
) {
  const fields = { accountId: OWN, outcome, stored: 0, leftOut: 0, series: 0, unplaced: 0, outside: 0, pages: 0, durationMs: 0, ...counts }
  return { level: "info", scope: "calendar", event: "read", fields }
}

/** How each run of the account that the log holds a record of ended, in order. */
function outcomes({ logger }: Desk): unknown[] {
  return logger.records.flatMap((record) => (record.scope === "calendar" && record.event === "read" ? [record.fields.outcome] : []))
}

/** The record of how the revocation of the account's grant ended. */
function revokeRecord(outcome: string) {
  return { level: "info", scope: "calendar", event: "revoke", fields: { accountId: OWN, outcome } }
}

/** Stores an account the core connected an hour before NOW beside the desk's own, with its secrets held: of Google, or of Linear. */
function connectBeside({ db, seams }: Desk, accountId: string, source: "google" | "linear"): void {
  const config = { containers: [], since: null, options: {} }
  insertManagedAccount(db, { id: accountId, source, label: source, config, status: "connected", createdAt: isoTime(NOW - HOUR) })
  const held = source === "google" ? CREDENTIAL : { apiKey: "made-up-linear-key" }
  for (const [slot, value] of Object.entries(held)) seams.secrets.set(`source.${accountId}.${slot}`, value)
}

describe("the calendar's job", () => {
  test("reads every 300,000 ms, keeps a row 604,800,000 ms, and is one job an account, keyed by its id", () => {
    expect([CALENDAR_JOB, CALENDAR_EVERY_MS, CALENDAR_KEPT_MS]).toEqual(["calendar", 300_000, 604_800_000])
    expect(calendarRequest(OWN)).toStrictEqual({ kind: "calendar", key: OWN, payload: { accountId: OWN } })
  })

  test("is asked for by the brief, by the cue or by both, and by nothing while both are off", () => {
    const wanted = (brief: boolean, cue: boolean): boolean => calendarWanted({ "meeting.brief": brief, "meeting.cue": cue })

    expect([wanted(true, false), wanted(false, true), wanted(true, true), wanted(false, false)]).toEqual([true, true, true, false])
  })
})

describe("a run of the calendar's read", () => {
  test("stores the window's rows and when the read ended, and the next run falls due at 300,000 ms and not at 299,999", async () => {
    const desk = openDesk()

    expect(await read(desk)).toEqual({ done: 1, failed: 0 })
    expect(asked(desk)).toEqual([`POST ${TOKEN_URL}`, `POST ${CALENDAR_URL}`])
    expect(readCalendarEvents(desk.db, WINDOW)).toStrictEqual([
      {
        accountId: OWN,
        eventId: "made-up-review",
        startsAt: "2026-12-07T16:00:00.000Z",
        endsAt: "2026-12-07T16:30:00.000Z",
        title: "Made-up ledger review",
        description: "The made-up ledger's numbers",
        organizer: { email: "maya.okafor@example.com", name: "Maya Okafor", self: false },
        attendees: [
          { email: "maya.okafor@example.com", name: "Maya Okafor", self: false, response: "accepted", optional: false, organizer: true },
          { email: "user@example.com", name: null, self: true, response: "accepted", optional: false, organizer: false }
        ],
        conferenceUrl: "https://meet.example.com/made-up-review",
        link: "https://calendar.example.com/event?eid=made-up-review",
        updatedAt: "2026-12-06T10:00:00.000Z",
        fetchedAt: isoTime(NOW)
      }
    ])
    expect(readCalendarReads(desk.db)).toEqual([{ accountId: OWN, lastOkAt: isoTime(NOW), lastError: null, limitedUntil: null }])
    expect(jobs(desk)).toEqual([nextRead(300_000)])

    desk.clock.advance(299_999)
    expect(await due(desk)).toEqual({ done: 0, failed: 0 })
    desk.clock.advance(1)
    expect(await due(desk)).toEqual({ done: 1, failed: 0 })

    // The token taken at the first run is used again: it has most of its hour left.
    expect(asked(desk)).toEqual([`POST ${TOKEN_URL}`, `POST ${CALENDAR_URL}`, `POST ${CALENDAR_URL}`])
    expect(held(desk)).toEqual([{ eventId: "made-up-review", fetchedAt: isoTime(NOW + 300_000) }])
    expect(readCalendarReads(desk.db)).toMatchObject([{ lastOkAt: isoTime(NOW + 300_000), lastError: null }])
    expect(jobs(desk)).toEqual([nextRead(600_000)])
  })

  test("refreshes the grant with the account's own three secrets, and calls with the token it took, naming Kuroko's version", async () => {
    const desk = openDesk()

    await read(desk)

    const [refresh, call] = desk.http.requests
    expect([...new URLSearchParams(refresh?.body)]).toEqual([
      ["grant_type", "refresh_token"],
      ["refresh_token", CREDENTIAL.refreshToken],
      ["client_id", CREDENTIAL.clientId],
      ["client_secret", CREDENTIAL.clientSecret]
    ])
    expect(call?.headers.authorization).toBe(`Bearer ${ACCESS_TOKEN}`)
    const { params } = CALL_SCHEMA.parse(JSON.parse(call?.body ?? ""))
    expect(params.arguments).toMatchObject({ startTime: "2026-12-07T14:30:00", endTime: "2026-12-08T09:00:00" })
    expect(params._meta["io.modelcontextprotocol/clientInfo"]).toStrictEqual({ name: "Kuroko", version: VERSION })
  })

  test("reaches a stand-in's token endpoint and calendar server where the setting names its address", async () => {
    const desk = openDesk()
    desk.settings["sources.endpoints"] = { google: STAND_IN }

    await read(desk)

    expect(asked(desk)).toEqual([`POST ${STAND_IN}/token`, `POST ${STAND_IN}/mcp/v1`])
    expect(held(desk)).toEqual([{ eventId: "made-up-review", fetchedAt: isoTime(NOW) }])
  })

  test("a read that deletes or rewrites a row asks the log's emptying with its write, and one that only confirms asks none", async () => {
    const desk = openDesk()
    desk.google.events = [meeting("made-up-review"), meeting("made-up-standup"), meeting("made-up-retro")]
    await read(desk)
    desk.google.events = [
      meeting("made-up-review", { summary: "Made-up ledger review, moved" }),
      meeting("made-up-standup", { status: "cancelled" })
    ]
    desk.clock.advance(300_000)

    await due(desk)

    expect(held(desk)).toEqual([{ eventId: "made-up-review", fetchedAt: isoTime(NOW + 300_000) }])
    expect(jobs(desk)).toEqual([nextRead(600_000), emptying(300_000)])
    expect(desk.logger.records.at(-1)).toStrictEqual(readRecord("ok", { stored: 1, leftOut: 1, pages: 1 }))

    desk.clock.advance(300_000)
    await due(desk)

    // Asked again, the emptying would have been put off.
    expect(held(desk)).toEqual([{ eventId: "made-up-review", fetchedAt: isoTime(NOW + 600_000) }])
    expect(jobs(desk)).toEqual([nextRead(900_000), emptying(300_000)])
  })

  test("takes a fresh token once after a 401 from the calendar server, and stores what the call read with it", async () => {
    const desk = openDesk()
    desk.google.next.push(() => json(TOKEN_TAKEN_BY_NONE, 401))

    await read(desk)

    expect(asked(desk)).toEqual([`POST ${TOKEN_URL}`, `POST ${CALENDAR_URL}`, `POST ${TOKEN_URL}`, `POST ${CALENDAR_URL}`])
    expect(held(desk)).toEqual([{ eventId: "made-up-review", fetchedAt: isoTime(NOW) }])
    expect(outcomes(desk)).toEqual(["ok"])
  })

  test.each([
    ["a good read", grant(), ["made-up-ended-at", "made-up-review", "made-up-unconfirmed-at"]],
    ["one that fails", json({}, 503), ["made-up-ended-at", "made-up-unconfirmed-at"]]
  ])(
    "prunes the rows of an event that ended, or that no read confirmed, more than 604,800,000 ms before it: after %s",
    async (_what, token, kept) => {
      const desk = openDesk()
      desk.google.token = token
      const cut = NOW - CALENDAR_KEPT_MS
      // Each starts before the window, so that only the prune can take it: a read deletes no row that starts before its window.
      keep(desk, [row("made-up-ended-past", cut - HOUR, cut - 1), row("made-up-ended-at", cut - HOUR, cut)], NOW - MINUTE)
      keep(desk, [row("made-up-unconfirmed-past", NOW - HOUR, NOW + DAY)], cut - 1)
      keep(desk, [row("made-up-unconfirmed-at", NOW - HOUR, NOW + DAY)], cut)

      await read(desk)

      expect(held(desk).map(({ eventId }) => eventId)).toEqual(kept)
      expect(jobs(desk)).toEqual([nextRead(300_000), emptying(0)])
    }
  )

  test("with both switches off, asks Google nothing, erases the account's rows and read state, and asks no next run", async () => {
    const desk = openDesk()
    await read(desk)
    desk.settings["meeting.brief"] = false
    desk.clock.advance(300_000)

    expect(await due(desk)).toEqual({ done: 1, failed: 0 })

    expect(asked(desk)).toEqual([`POST ${TOKEN_URL}`, `POST ${CALENDAR_URL}`])
    expect([held(desk), readStates(desk)]).toEqual([[], []])
    expect(jobs(desk)).toEqual([emptying(300_000)])
    expect(outcomes(desk)).toEqual(["ok"])
  })

  test("a refresh Google refuses after a good read leaves no row, is the read's end and the check's, and is told once", async () => {
    const desk = openDesk()
    // A token that runs out by the next run, which then asks for another.
    desk.google.token = grant(300)
    await read(desk)
    desk.google.token = json({ error: "invalid_grant", error_description: PLANTED.google }, 400)
    desk.clock.advance(300_000)

    await due(desk)

    expect(asked(desk)).toEqual([`POST ${TOKEN_URL}`, `POST ${CALENDAR_URL}`, `POST ${TOKEN_URL}`])
    expect(held(desk)).toEqual([])
    expect(readCalendarReads(desk.db)).toEqual([{ accountId: OWN, lastOkAt: isoTime(NOW), lastError: "auth_failed", limitedUntil: null }])
    expect(readAccountState(desk.db, OWN)).toMatchObject({
      identity: MAYA,
      check: { at: isoTime(NOW + 300_000), error: null, answer: REFUSED }
    })
    expect(jobs(desk)).toEqual([nextRead(600_000), emptying(300_000)])
    expect(desk.told).toEqual([OWN])

    desk.clock.advance(300_000)
    await due(desk)

    // Later runs ask Google nothing and tell nobody; with no row left, they ask no emptying either.
    expect(asked(desk)).toHaveLength(3)
    expect(desk.told).toEqual([OWN])
    expect(jobs(desk)).toEqual([nextRead(900_000), emptying(300_000)])
    expect(outcomes(desk)).toEqual(["ok", "auth_failed", "auth_failed"])
  })

  test("a second 401 from the calendar server is a refused grant as well, and the token renewed for it is forgotten", async () => {
    const desk = openDesk()
    await read(desk)
    desk.google.next.push(
      () => json(TOKEN_TAKEN_BY_NONE, 401),
      () => json(TOKEN_TAKEN_BY_NONE, 401)
    )
    desk.clock.advance(300_000)

    await due(desk)

    expect(asked(desk).slice(2)).toEqual([`POST ${CALENDAR_URL}`, `POST ${TOKEN_URL}`, `POST ${CALENDAR_URL}`])
    expect(held(desk)).toEqual([])
    expect(readCalendarReads(desk.db)).toMatchObject([{ lastOkAt: isoTime(NOW), lastError: "auth_failed" }])
    expect(readAccountState(desk.db, OWN)?.check?.answer).toStrictEqual(REFUSED)
    expect(jobs(desk)).toEqual([nextRead(600_000), emptying(300_000)])
    expect(desk.told).toEqual([OWN])

    // Nothing of the token renewed for the refused call is kept: the next one asked for is a new refresh.
    await desk.seams.tokens.get(OWN, CREDENTIAL, TOKEN_URL, new AbortController().signal)
    expect(asked(desk).slice(5)).toEqual([`POST ${TOKEN_URL}`])
  })

  test("a refusal stored by an asked check erases the rows at the next run, though a limit holds, and asks Google nothing", async () => {
    const desk = openDesk()
    await read(desk)
    saveCalendarRead(desk.db, OWN, { at: isoTime(NOW), error: "rate_limited", limitedUntil: isoTime(NOW + DAY) })
    saveCheckAnswer(desk.db, OWN, { at: isoTime(NOW + MINUTE), identity: null, answer: REFUSED })
    desk.clock.advance(300_000)

    await due(desk)

    expect(asked(desk)).toHaveLength(2)
    expect(held(desk)).toEqual([])
    expect(readCalendarReads(desk.db)).toMatchObject([{ lastOkAt: isoTime(NOW), lastError: "auth_failed" }])
    expect(jobs(desk)).toEqual([nextRead(600_000), emptying(300_000)])
    // The run learnt nothing that was not stored already.
    expect(desk.told).toEqual([])
  })

  test("a credential that acts as somebody else, or a secret that is not held, asks Google nothing and keeps the rows", async () => {
    const desk = openDesk()
    await read(desk)
    saveCheckError(desk.db, OWN, { error: OTHER_IDENTITY, at: isoTime(NOW + MINUTE) })
    desk.clock.advance(300_000)
    await due(desk)
    saveCheckAnswer(desk.db, OWN, { at: isoTime(NOW + 301_000), identity: MAYA, answer: PASSED })
    desk.seams.secrets.set(sourceSecretName(OWN, "clientSecret"), null)
    desk.clock.advance(300_000)
    await due(desk)

    expect(asked(desk)).toHaveLength(2)
    expect(held(desk)).toEqual([{ eventId: "made-up-review", fetchedAt: isoTime(NOW) }])
    expect(readCalendarReads(desk.db)).toMatchObject([{ lastOkAt: isoTime(NOW), lastError: "secret_not_held" }])
    expect(jobs(desk)).toEqual([nextRead(900_000)])
    expect(outcomes(desk)).toEqual(["ok", "other_identity", "secret_not_held"])

    desk.seams.secrets.set(sourceSecretName(OWN, "clientSecret"), CREDENTIAL.clientSecret)
    desk.clock.advance(300_000)
    await due(desk)

    expect(asked(desk)).toHaveLength(3)
    expect(readCalendarReads(desk.db)).toMatchObject([{ lastOkAt: isoTime(NOW + 900_000), lastError: null }])
  })

  test.each([
    ["a 403", "forbidden", [() => json({ error: { code: 403, message: PLANTED.google, errors: [{ reason: "forbidden" }] } }, 403)]],
    ["a 503", "unavailable", [() => json({}, 503)]],
    ["a 429 that names no time", "rate_limited", [() => json({}, 429)]],
    [
      "an approval Google waits for",
      "approval_needed",
      [(id: number) => json({ jsonrpc: "2.0", id, error: { code: -32021, message: PLANTED.google } })]
    ],
    [
      "a window of more than four pages",
      "too_many_events",
      Array.from({ length: 4 }, () => (id: number) => page(id, { events: [meeting(`made-up-${id}`)], nextPageToken: "made-up-page" }))
    ]
  ])("%s keeps the rows the account had and records its code", async (_what, code, replies) => {
    const desk = openDesk()
    await read(desk)
    desk.google.next.push(...replies)
    desk.clock.advance(300_000)

    expect(await due(desk)).toEqual({ done: 1, failed: 0 })

    expect(asked(desk)).toHaveLength(2 + replies.length)
    expect(held(desk)).toEqual([{ eventId: "made-up-review", fetchedAt: isoTime(NOW) }])
    expect(readCalendarReads(desk.db)).toEqual([{ accountId: OWN, lastOkAt: isoTime(NOW), lastError: code, limitedUntil: null }])
    expect(jobs(desk)).toEqual([nextRead(600_000)])
    expect(outcomes(desk)).toEqual(["ok", code])
  })

  test("a day's limit holds back the reads and not the runs, which still prune every 300,000 ms, until the day is over", async () => {
    const desk = openDesk()
    desk.google.next.push(() => json({}, 429, { "retry-after": "86400" }))
    // Its event ends 1 ms more than 7 days before the next run: the first run keeps it, and the next prunes it.
    keep(desk, [row("made-up-turning-old", NOW - CALENDAR_KEPT_MS - HOUR, NOW + 300_000 - CALENDAR_KEPT_MS - 1)], NOW)

    await read(desk)

    const limitedUntil = isoTime(NOW + DAY)
    expect(readCalendarReads(desk.db)).toEqual([{ accountId: OWN, lastOkAt: null, lastError: "rate_limited", limitedUntil }])
    expect(held(desk).map(({ eventId }) => eventId)).toEqual(["made-up-turning-old"])
    expect(jobs(desk)).toEqual([nextRead(300_000)])

    desk.clock.advance(300_000)
    await due(desk)

    expect(asked(desk)).toHaveLength(2)
    expect(held(desk)).toEqual([])
    expect(readCalendarReads(desk.db)).toEqual([{ accountId: OWN, lastOkAt: null, lastError: "rate_limited", limitedUntil }])
    expect(jobs(desk)).toEqual([nextRead(600_000), emptying(300_000)])
    expect(desk.logger.records.at(-1)).toStrictEqual(readRecord("waiting"))

    desk.clock.advance(DAY - 300_001)
    await due(desk)
    expect(asked(desk)).toHaveLength(2)

    desk.clock.advance(1)
    await read(desk)

    // A day on, the token of the first run has run out as well.
    expect(asked(desk).slice(2)).toEqual([`POST ${TOKEN_URL}`, `POST ${CALENDAR_URL}`])
    expect(readCalendarReads(desk.db)).toEqual([{ accountId: OWN, lastOkAt: limitedUntil, lastError: null, limitedUntil: null }])
    expect(outcomes(desk)).toEqual(["rate_limited", "waiting", "waiting", "ok"])
  })

  test("a read whose account is removed while it waits for Google's reply stores and records nothing, and asks no next run", async () => {
    const desk = openDesk()
    desk.google.next.push((id) => page(id, { events: [meeting("made-up-review")] }, 1_000))

    enqueue(desk.seams, calendarRequest(OWN))

    // On a signal of its runner's own, as a core's scheduler hands every job one: the account's stop has to reach past it.
    const running = runDue(desk.seams, calendarHandlers(desk.seams), { limit: 1, signal: new AbortController().signal })
    await turns(desk)
    expect(asked(desk)).toHaveLength(2)
    // As sources.remove removes it: marked at once, and whatever reads it called off.
    disconnectAccount(desk.seams, OWN)
    desk.stops.stop(OWN)
    await turns(desk)
    desk.clock.advance(1_000)

    expect(await running).toEqual({ done: 1, failed: 0 })
    expect(desk.http.requests[1]?.signal?.aborted).toBe(true)
    expect([held(desk), readStates(desk)]).toEqual([[], []])
    expect(jobs(desk).filter(({ kind }) => kind === CALENDAR_JOB)).toEqual([])
    expect(desk.logger.records.filter(({ scope }) => scope === "calendar")).toStrictEqual([readRecord("stopped")])
  })

  test.each([
    ["its account is no longer the core's, though nothing called its read off", (desk: Desk) => disconnectAccount(desk.seams, OWN)],
    [
      "both switches are off",
      (desk: Desk) => {
        desk.settings["meeting.brief"] = false
      }
    ]
  ])("a read whose reply comes once %s stores nothing, records nothing and asks no next run", async (_what, meanwhile) => {
    const desk = openDesk()
    desk.google.next.push((id) => page(id, { events: [meeting("made-up-review")] }, 1_000))

    const running = read(desk)
    await turns(desk)
    meanwhile(desk)
    desk.clock.advance(1_000)

    expect(await running).toEqual({ done: 1, failed: 0 })
    expect([held(desk), readStates(desk)]).toEqual([[], []])
    expect(jobs(desk).filter(({ kind }) => kind === CALENDAR_JOB)).toEqual([])
    expect(desk.logger.records).toStrictEqual([readRecord("stopped", { durationMs: 1_000 })])
  })

  test("a refusal that comes once both switches are off is stored nowhere and told to nobody", async () => {
    const desk = openDesk()
    desk.google.token = grant(300)
    await read(desk)
    desk.google.token = { ...json({ error: "invalid_grant", error_description: PLANTED.google }, 400), afterMs: 1_000 }
    desk.clock.advance(300_000)

    const running = due(desk)
    await turns(desk)
    desk.settings["meeting.brief"] = false
    desk.clock.advance(1_000)
    await running

    expect(asked(desk)).toEqual([`POST ${TOKEN_URL}`, `POST ${CALENDAR_URL}`, `POST ${TOKEN_URL}`])
    expect(readAccountState(desk.db, OWN)?.check?.answer).toStrictEqual(PASSED)
    expect(readCalendarReads(desk.db)).toEqual([{ accountId: OWN, lastOkAt: isoTime(NOW), lastError: null, limitedUntil: null }])
    expect(jobs(desk)).toEqual([])
    expect(desk.told).toEqual([])
    expect(outcomes(desk)).toEqual(["ok", "stopped"])
  })

  test.each([
    [
      "the window's next page",
      (desk: Desk) => {
        desk.google.next.push((id) => page(id, { events: [meeting("made-up-review")], nextPageToken: "made-up-page-two" }, 1_000))
      },
      [`POST ${TOKEN_URL}`, `POST ${CALENDAR_URL}`]
    ],
    [
      "a fresh token after a 401",
      (desk: Desk) => {
        desk.google.next.push(() => ({ ...json(TOKEN_TAKEN_BY_NONE, 401), afterMs: 1_000 }))
      },
      [`POST ${TOKEN_URL}`, `POST ${CALENDAR_URL}`]
    ],
    [
      "the call a refresh under way was for",
      (desk: Desk) => {
        desk.google.token = { ...grant(), afterMs: 1_000 }
      },
      [`POST ${TOKEN_URL}`]
    ]
  ])("a read under way as both switches go off asks Google nothing more, not %s, and writes nothing", async (_what, arrange, sent) => {
    const desk = openDesk()
    arrange(desk)

    const running = read(desk)
    await turns(desk)
    expect(asked(desk)).toEqual(sent)
    desk.settings["meeting.brief"] = false
    desk.clock.advance(1_000)

    expect(await running).toEqual({ done: 1, failed: 0 })
    expect(asked(desk)).toEqual(sent)
    expect([held(desk), readStates(desk)]).toEqual([[], []])
    expect(jobs(desk).filter(({ kind }) => kind === CALENDAR_JOB)).toEqual([])
    expect(desk.logger.records).toStrictEqual([readRecord("stopped", { durationMs: 1_000 })])
  })

  test("the job's own signal calls a read off as the account's does: nothing is recorded and no next run is asked", async () => {
    const desk = openDesk()
    await read(desk)
    desk.google.next.push((id) => page(id, { events: [] }, 1_000))
    desk.clock.advance(300_000)
    const stopping = new AbortController()

    const running = runDue(desk.seams, calendarHandlers(desk.seams), { limit: 1, signal: stopping.signal })
    await turns(desk)
    expect(asked(desk)).toHaveLength(3)
    stopping.abort()
    await turns(desk)
    desk.clock.advance(1_000)

    expect(await running).toEqual({ done: 1, failed: 0 })
    expect(desk.http.requests[2]?.signal?.aborted).toBe(true)
    expect(held(desk)).toEqual([{ eventId: "made-up-review", fetchedAt: isoTime(NOW) }])
    expect(readCalendarReads(desk.db)).toMatchObject([{ lastOkAt: isoTime(NOW), lastError: null }])
    expect(jobs(desk)).toEqual([])
    expect(outcomes(desk)).toEqual(["ok", "stopped"])
    expect(desk.stops.signal(OWN).aborted).toBe(false)
  })

  test.each([
    ["an account of another source that the core runs", "made-up-tracker"],
    ["a Google account that is not the core's", OTHER],
    ["one on its way out", "made-up-leaving"],
    ["one that is not there", "made-up-gone"]
  ])("for %s, asks Google nothing, writes nothing and asks no next run", async (_what, accountId) => {
    const desk = openDesk()
    const google = { source: "google", label: "google", config: {}, status: "connected" as const, createdAt: isoTime(NOW - HOUR) }
    insertManagedAccount(desk.db, { ...google, id: "made-up-tracker", source: "linear", label: "linear" })
    desk.seams.secrets.set(sourceSecretName("made-up-tracker", "apiKey"), "made-up-linear-key")
    insertAccount(desk.db, { ...google, id: OTHER })
    insertManagedAccount(desk.db, { ...google, id: "made-up-leaving", status: "disconnected" })
    for (const id of [OTHER, "made-up-leaving"]) {
      for (const [slot, value] of Object.entries(CREDENTIAL)) desk.seams.secrets.set(`source.${id}.${slot}`, value)
    }
    enqueue(desk.seams, calendarRequest(accountId))

    expect(await due(desk)).toEqual({ done: 1, failed: 0 })

    expect([asked(desk), readStates(desk), jobs(desk), desk.logger.records]).toEqual([[], [], [], []])
  })

  test("logs one record a run, with counts and never a title, an email, a description or Google's own words", async () => {
    const desk = openDesk()
    desk.settings["meeting.brief"] = false
    desk.settings["meeting.cue"] = true
    const planted = meeting("made-up-planted", {
      summary: PLANTED.title,
      description: `<p>${PLANTED.description}</p>`,
      attendees: [{ email: PLANTED.email, displayName: PLANTED.title, responseStatus: "accepted" }]
    })
    const series = meeting("made-up-weekly", { recurrence: ["RRULE:FREQ=WEEKLY"] })
    const cancelled = meeting("made-up-dropped", { status: "cancelled" })
    const outside = meeting("made-up-tomorrow", { start: { dateTime: "2026-12-08T10:00:00Z" }, end: { dateTime: "2026-12-08T11:00:00Z" } })
    const unplaced = meeting("made-up-unplaced", { start: { dateTime: "2026-12-07T16:00:00" } })
    desk.google.events = [planted, series, cancelled, outside, unplaced]

    await read(desk)
    // The next run takes a token afresh, and Google refuses it in words of its own.
    desk.google.token = json({ error: "invalid_grant", error_description: PLANTED.google }, 400)
    desk.seams.tokens.drop(OWN)
    desk.clock.advance(300_000)
    await due(desk)

    expect(desk.logger.records).toStrictEqual([
      readRecord("ok", { stored: 1, leftOut: 2, series: 1, unplaced: 1, outside: 1, pages: 1 }),
      readRecord("auth_failed")
    ])
    desk.logger.assertNoContent(Object.values(PLANTED))
  })

  test.each<[what: string, arrange: (desk: Desk) => void, outcome: string]>([
    ["read the window", () => {}, "ok"],
    [
      "a limit held back, which only pruned",
      (desk) => saveCalendarRead(desk.db, OWN, { at: isoTime(NOW - MINUTE), error: "rate_limited", limitedUntil: isoTime(NOW + DAY) }),
      "waiting"
    ],
    ["failed with a 503", (desk) => desk.google.next.push(() => json({}, 503)), "unavailable"],
    ["found a secret missing", (desk) => desk.seams.secrets.set(sourceSecretName(OWN, "clientSecret"), null), "secret_not_held"],
    [
      "erased what a refused grant read",
      (desk) => {
        keep(desk, [row("made-up-review", NOW + HOUR, NOW + HOUR + 1_800_000)], NOW - MINUTE)
        saveCheckAnswer(desk.db, OWN, { at: isoTime(NOW - MINUTE), identity: null, answer: REFUSED })
      },
      "auth_failed"
    ]
  ])("tells once, after its record, that what it wrote is committed, of a run that %s", async (_what, arrange, outcome) => {
    const desk = openDesk()
    arrange(desk)

    await read(desk)

    expect(outcomes(desk)).toEqual([outcome])
    expect(desk.committed).toEqual([outcome])
  })

  test("tells nothing of a run called off, of one that found both switches off or its account gone, or of one the store failed", async () => {
    const desk = openDesk()
    desk.google.next.push((id) => page(id, { events: [meeting("made-up-review")] }, 1_000))
    const running = read(desk)
    await turns(desk)
    desk.settings["meeting.brief"] = false
    desk.clock.advance(1_000)
    await running
    await read(desk)
    desk.settings["meeting.brief"] = true
    enqueue(desk.seams, calendarRequest("made-up-gone"))
    await due(desk)
    desk.db.exec(`CREATE TRIGGER refuse_event BEFORE INSERT ON calendar_event BEGIN SELECT RAISE(ABORT, 'refused by the test'); END`)
    expect(await read(desk)).toEqual({ done: 0, failed: 1 })

    expect(outcomes(desk)).toEqual(["stopped"])
    expect(desk.committed).toEqual([])
  })

  test("a fault of the store is thrown for the queue to try again, and the run writes nothing", async () => {
    const desk = openDesk()
    desk.db.exec(`CREATE TRIGGER refuse_event BEFORE INSERT ON calendar_event BEGIN SELECT RAISE(ABORT, 'refused by the test'); END`)

    expect(await read(desk)).toEqual({ done: 0, failed: 1 })

    expect([held(desk), readStates(desk)]).toEqual([[], []])
    expect(jobs(desk)).toEqual([{ ...nextRead(30_000), attempts: 1 }])
    expect(outcomes(desk)).toEqual([])
  })
})

describe("settling the calendar at a start and after a setting changed", () => {
  test("asks one read at once when a switch is turned on, and none while both are off", () => {
    const desk = openDesk()
    desk.settings["meeting.brief"] = false
    settleCalendar(desk.seams)
    const off = jobs(desk)
    desk.settings["meeting.cue"] = true

    settleCalendar(desk.seams)

    expect(off).toEqual([])
    expect(jobs(desk)).toEqual([nextRead(0)])
  })

  test("with a switch on, prunes, and leaves a read that waits at its time: a change of any other setting must not hurry it", async () => {
    const desk = openDesk()
    await read(desk)
    desk.clock.advance(MINUTE)
    // Confirmed by no read for 1 ms more than 7 days.
    keep(desk, [row("made-up-unconfirmed", NOW - HOUR, NOW + DAY)], NOW + MINUTE - CALENDAR_KEPT_MS - 1)

    settleCalendar(desk.seams)

    expect(held(desk).map(({ eventId }) => eventId)).toEqual(["made-up-review"])
    expect(jobs(desk)).toEqual([nextRead(300_000), emptying(MINUTE)])
  })

  test("with a switch on, leaves a read under way to ask its own next run", async () => {
    const desk = openDesk()
    desk.google.next.push((id) => page(id, { events: [meeting("made-up-review")] }, 1_000))
    const running = read(desk)
    await turns(desk)

    settleCalendar(desk.seams)
    desk.clock.advance(1_000)
    await running

    // Asked for again while it read, it would have read once more as it ended.
    expect(asked(desk)).toEqual([`POST ${TOKEN_URL}`, `POST ${CALENDAR_URL}`])
    expect(jobs(desk)).toEqual([nextRead(301_000)])
  })

  test("turned off, erases the rows, read state and queued read of every account, and asks the log's emptying once", async () => {
    const desk = openDesk()
    connectBeside(desk, SECOND, "google")
    settleCalendar(desk.seams)
    await due(desk)
    const before = [readCalendarEvents(desk.db, WINDOW).map(({ accountId }) => accountId), jobs(desk)]
    desk.settings["meeting.brief"] = false

    settleCalendar(desk.seams)

    expect(before).toEqual([
      [OWN, SECOND],
      [nextRead(300_000), { ...nextRead(300_000), key: SECOND }]
    ])
    expect([readCalendarEvents(desk.db, WINDOW), readStates(desk)]).toEqual([[], []])
    expect(jobs(desk)).toEqual([emptying(0)])
  })

  test("turned off with no row kept, erases the read state and the read and asks no emptying", async () => {
    const desk = openDesk()
    desk.google.token = json({}, 503)
    await read(desk)
    const before = [readStates(desk), jobs(desk)]
    desk.settings["meeting.brief"] = false

    settleCalendar(desk.seams)

    expect(before).toEqual([[{ accountId: OWN, lastOkAt: null, lastError: "unavailable" }], [nextRead(300_000)]])
    expect([held(desk), readStates(desk), jobs(desk)]).toEqual([[], [], []])
  })

  test("a start with both switches off finds no row, read state or read left by a core that stopped before erasing them", () => {
    const desk = openDesk()
    keep(desk, [row("made-up-review", NOW + HOUR, NOW + 2 * HOUR)], NOW - MINUTE)
    saveCalendarRead(desk.db, OWN, { at: isoTime(NOW - MINUTE), error: null, limitedUntil: null })
    enqueue(desk.seams, { ...calendarRequest(OWN), delayMs: 4 * MINUTE })
    desk.settings["meeting.brief"] = false

    settleCalendar(desk.seams)

    expect([readCalendarEvents(desk.db, WINDOW), readCalendarReads(desk.db)]).toEqual([[], []])
    expect(jobs(desk)).toEqual([emptying(0)])
  })
})

describe("asking for the calendar's read at once", () => {
  test("asks nothing while both switches are off, of the account named or of every account", () => {
    const desk = openDesk()
    desk.settings["meeting.brief"] = false

    requestCalendarRead(desk.seams, OWN)
    requestCalendarRead(desk.seams)

    expect(jobs(desk)).toEqual([])
  })

  test("with no account named, asks a read of each Google account the core runs, and of none it does not run or of another source", () => {
    const desk = openDesk()
    connectBeside(desk, SECOND, "google")
    connectBeside(desk, TRACKER, "linear")
    insertAccount(desk.db, { id: OTHER, source: "google", label: "google", config: {}, status: "connected", createdAt: isoTime(NOW) })

    requestCalendarRead(desk.seams)

    expect(jobs(desk)).toEqual([nextRead(0), { ...nextRead(0), key: SECOND }])
  })

  test("ends the wait of the named account's read alone, and asks nothing of an account of another source", async () => {
    const desk = openDesk()
    connectBeside(desk, SECOND, "google")
    connectBeside(desk, TRACKER, "linear")
    settleCalendar(desk.seams)
    await due(desk)
    desk.clock.advance(MINUTE)

    requestCalendarRead(desk.seams, OWN)
    requestCalendarRead(desk.seams, TRACKER)

    expect(jobs(desk)).toEqual([nextRead(MINUTE), { ...nextRead(300_000), key: SECOND }])
  })
})

describe("erasing an account's calendar", () => {
  test("takes the account's rows and read state and no other's, asking the log's emptying only where a row went", async () => {
    const desk = openDesk()
    connectBeside(desk, SECOND, "google")
    settleCalendar(desk.seams)
    await due(desk)

    eraseCalendar(desk.seams, OWN)
    desk.clock.advance(1_000)
    eraseCalendar(desk.seams, OWN)

    expect(readCalendarEvents(desk.db, WINDOW).map(({ accountId }) => accountId)).toEqual([SECOND])
    expect(readCalendarReads(desk.db).map(({ accountId }) => accountId)).toEqual([SECOND])
    // Asked for again by the second erasure, the emptying would have been put off.
    expect(jobs(desk).filter(({ kind }) => kind !== CALENDAR_JOB)).toEqual([emptying(0)])
  })
})

describe("giving up the grant of a removed account", () => {
  test("forgets the account's access token: the next one asked for is a new refresh", async () => {
    const desk = openDesk()
    await read(desk)

    releaseGoogleGrant(desk.seams, { id: OWN, source: "google" })
    await turns(desk)
    await desk.seams.tokens.get(OWN, CREDENTIAL, TOKEN_URL, new AbortController().signal)

    expect(asked(desk)).toEqual([`POST ${TOKEN_URL}`, `POST ${CALENDAR_URL}`, `POST ${REVOKE_URL}`, `POST ${TOKEN_URL}`])
  })

  test("hands the revocation to the HTTP seam before it returns, though Google's hosts leave the allow-list straight after", async () => {
    const desk = openDesk()

    releaseGoogleGrant(desk.seams, { id: OWN, source: "google" })
    // As the removal does once it has handed the revocation on: the account's secrets are forgotten, and its hosts with them.
    for (const host of GOOGLE_HOSTS) desk.allowList.revoke(host)
    await turns(desk)

    expect(asked(desk)).toEqual([`POST ${REVOKE_URL}`])
    expect([...new URLSearchParams(desk.http.requests[0]?.body)]).toEqual([["token", CREDENTIAL.refreshToken]])
    expect(desk.logger.records).toStrictEqual([revokeRecord("ok")])
  })

  test("revokes at a stand-in's address where the setting names one", async () => {
    const desk = openDesk()
    desk.settings["sources.endpoints"] = { google: STAND_IN }

    releaseGoogleGrant(desk.seams, { id: OWN, source: "google" })
    await turns(desk)

    expect(asked(desk)).toEqual([`POST ${STAND_IN}/revoke`])
    expect(desk.logger.records).toStrictEqual([revokeRecord("ok")])
  })

  test("answered 503, is logged once by its code and never with Google's words, and nothing throws", async () => {
    const desk = openDesk()
    desk.google.revoke = json({ error: "backend_error", error_description: PLANTED.google }, 503)

    releaseGoogleGrant(desk.seams, { id: OWN, source: "google" })
    await turns(desk)

    expect(asked(desk)).toEqual([`POST ${REVOKE_URL}`])
    expect(desk.logger.records).toStrictEqual([revokeRecord("unavailable")])
    desk.logger.assertNoContent(Object.values(PLANTED))
  })

  test("never answered, is ended by the transport's limit at 30,000 ms, logged once by its code, and nothing throws", async () => {
    const desk = openDesk()
    desk.google.revoke = { status: 200, afterMs: DAY }

    releaseGoogleGrant(desk.seams, { id: OWN, source: "google" })
    await turns(desk)
    desk.clock.advance(29_999)
    await turns(desk)
    const waiting = [...desk.logger.records]
    desk.clock.advance(1)
    await turns(desk)
    desk.clock.advance(DAY)
    await turns(desk)

    expect(waiting).toEqual([])
    expect(desk.logger.records).toStrictEqual([revokeRecord("unavailable")])
  })

  test("asks Google nothing for an account of another source, or for a Google account missing any one of its three secrets, logged as not held", async () => {
    const desk = openDesk()
    connectBeside(desk, TRACKER, "linear")

    releaseGoogleGrant(desk.seams, { id: TRACKER, source: "linear" })
    for (const [slot, value] of Object.entries(CREDENTIAL)) {
      desk.seams.secrets.set(`source.${OWN}.${slot}`, null)
      releaseGoogleGrant(desk.seams, { id: OWN, source: "google" })
      desk.seams.secrets.set(`source.${OWN}.${slot}`, value)
    }
    await turns(desk)

    expect(asked(desk)).toEqual([])
    expect(desk.logger.records).toStrictEqual(Object.keys(CREDENTIAL).map(() => revokeRecord("secret_not_held")))
    desk.logger.assertNoContent([...Object.values(CREDENTIAL), REVOKE_URL])
  })
})
