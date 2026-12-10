import { type Client, type MethodResult, SOURCE_SECRET_SLOTS, type SourceSecretSlot } from "@kuroko/protocol"
import { describe, expect, onTestFinished, test } from "vitest"
import { z } from "zod"
import { CALENDAR_SCOPE } from "../../src/connectors/google/token"
import { CALENDAR_EVERY_MS } from "../../src/ingest/calendar"
import { isoTime } from "../../src/ingest/encoding"
import { openDatabase, writeSettings, type Db } from "../../src/store/index"
import { FakeClock, MemoryLogger, type RecordedResponse, type TempHome, type TestCore } from "../../src/testing/index"
import { ownTempHome } from "../platform/support"
import { checkEnded, ownTestCore } from "../server/support"

// Google's replies are written from its reference as of 2026-12-06, not recorded: a refresh with the ID token beside it and its
// refusal, a revocation, and a page of `list_events`. Made up: the client, the grant, Maya Okafor and her meeting.

type Listed = MethodResult<"sources.list">["accounts"][number]

/** Where the clock of every test starts: the meeting below lies in the window a read then asks for. */
const NOW = Date.parse("2026-12-07T15:00:00.000Z")
const MINUTE = 60_000
const HOUR = 3_600_000
const DAY = 86_400_000
const TOKEN_URL = "https://oauth2.googleapis.com/token"
const REVOKE_URL = "https://oauth2.googleapis.com/revoke"
const CALENDAR_URL = "https://calendarmcp.googleapis.com/mcp/v1"
/** None has the form of Google's own, so that no secret scan takes one for a credential. */
const CREDENTIAL: Record<SourceSecretSlot<"google">, string> = {
  clientId: "made-up-client.apps.googleusercontent.com",
  clientSecret: "made-up-client-secret",
  refreshToken: "made-up/refresh+token"
}
const ACCESS_TOKEN = "made-up-access-token"
/** What the ID token beside each refresh says of Maya: Google issued it to the client. */
const MAYA = {
  iss: "https://accounts.google.com",
  aud: CREDENTIAL.clientId,
  sub: "104912385077395625517",
  email: "maya.okafor@example.com",
  email_verified: true
}
const IDENTITY = { ref: "google:user:104912385077395625517", name: "maya.okafor@example.com" }
/** Maya's meeting with the user from 16:00 to 16:30 on the window's first day, as `list_events` gives it. */
const MEETING = {
  id: "made-up-review",
  status: "confirmed",
  summary: "Made-up ledger review",
  description: "<p>The heron sleeps at noon</p>",
  start: { dateTime: "2026-12-07T16:00:00Z", timeZone: "UTC" },
  end: { dateTime: "2026-12-07T16:30:00Z", timeZone: "UTC" },
  attendees: [
    { email: "Maya.Okafor@example.com", displayName: "Maya Okafor", responseStatus: "accepted", organizer: true },
    { email: "user@example.com", responseStatus: "accepted", self: true }
  ],
  organizer: { email: "maya.okafor@example.com", displayName: "Maya Okafor" },
  htmlLink: "https://calendar.example.com/event?eid=made-up-review",
  updated: "2026-12-06T10:00:00.000Z"
}
/** What Google answers a refresh of a grant that was revoked or ran out. */
const REFUSED = json({ error: "invalid_grant", error_description: "Token has been expired or revoked." }, 400)
const CALL_SCHEMA = z.object({
  id: z.number(),
  params: z.object({ _meta: z.object({ "io.modelcontextprotocol/clientInfo": z.unknown() }) })
})

/** Google as the HTTP double answers it, which a test changes as it goes. */
interface Google {
  /** What every refresh is answered. */
  token: RecordedResponse
  /** What every revocation is answered. */
  revoke: RecordedResponse
  /** How long the calendar server's reply to a call takes to arrive; it arrives at once when undefined. */
  callAfterMs: number | undefined
}

interface Job {
  kind: string
  key: string
  status: string
  runAt: string
}

interface ReadState {
  accountId: string
  lastOkAt: string | null
  lastError: string | null
}

/** Google as it answers until a test says otherwise: a grant of about an hour, a revocation it takes, and replies that come at once. */
function standIn(): Google {
  return { token: granted(3_599), revoke: { status: 200 }, callAfterMs: undefined }
}

/** What the stand-in answers a request: a refresh, a revocation, or a page of Maya's meeting for the call's id. */
function answer(google: Google, url: string, body: string): RecordedResponse | undefined {
  const { pathname } = new URL(url)
  if (pathname === "/token") return google.token
  if (pathname === "/revoke") return google.revoke
  if (pathname !== "/mcp/v1") return undefined
  const { id } = CALL_SCHEMA.parse(JSON.parse(body))
  const reply = json({ jsonrpc: "2.0", id, result: { structuredContent: { events: [MEETING] }, isError: false, resultType: "complete" } })
  return google.callAfterMs === undefined ? reply : { ...reply, afterMs: google.callAfterMs }
}

/** What Google answers a refresh it grants: a token of `seconds`, the calendar's scope among those granted, and Maya's ID token. */
function granted(seconds: number): RecordedResponse {
  const scope = `${CALENDAR_SCOPE} openid https://www.googleapis.com/auth/userinfo.email`
  return json({ access_token: ACCESS_TOKEN, expires_in: seconds, scope, token_type: "Bearer", id_token: idToken(MAYA) })
}

/** A reply whose body is JSON. */
function json(body: unknown, status = 200): RecordedResponse {
  return { status, headers: { "content-type": "application/json" }, body: JSON.stringify(body) }
}

/** An ID token of the form Google's are, whose payload is `claims`; its header and its signature are made up, and never read. */
function idToken(claims: unknown): string {
  const part = (value: unknown): string => Buffer.from(JSON.stringify(value)).toString("base64url")
  return `${part({ alg: "RS256", kid: "made-up-key", typ: "JWT" })}.${part(claims)}.made-up-signature`
}

/** A whole core whose HTTP double answers as `google` does, with a client that hears of changed accounts. */
async function coreOver(google: Google, clock: FakeClock, temp?: TempHome): Promise<TestCore> {
  const testCore = await ownTestCore({ clock, standIn: ({ url, body }) => answer(google, url, body) }, temp)
  await testCore.client.subscribe(["sources.changed"])
  return testCore
}

/** A connection of the test's own to a core's database, which stays open when that core is stopped and another started on its folder. */
function ownConnection({ core, platform }: TestCore): Db {
  const db = openDatabase({ file: core.paths.dbFile, vecExtensionPath: null, logger: platform.logger })
  onTestFinished(() => db.close())
  return db
}

/** Stops a core and leaves its folder where it is, for the next core to start on. */
async function stopped({ core, client }: TestCore): Promise<void> {
  await core.stop()
  await client.closed
}

/** Hands the core the account's three secrets, as the shell does each time it reaches a core. */
async function handOver(client: Client, accountId: string): Promise<void> {
  for (const slot of SOURCE_SECRET_SLOTS.google) await client.call("sources.setSecret", { accountId, slot, value: CREDENTIAL[slot] })
}

/** Connects an account of Google, hands the core its secrets and has it checked: its id, and how it is listed once that check has ended. */
async function checkedAccount({ client }: TestCore): Promise<{ accountId: string; listed: Listed }> {
  const { accountId } = await client.call("sources.connect", { source: "google" })
  await handOver(client, accountId)
  const ended = checkEnded(client, accountId)
  await client.call("sources.check", { accountId })
  return { accountId, listed: await ended }
}

/** The account as a core lists it now. */
async function listed(client: Client, accountId: string): Promise<Listed | undefined> {
  return (await client.call("sources.list", {})).accounts.find((account) => account.accountId === accountId)
}

/** Gives the background work its turns with no time passing: it rests on the clock after each job, and takes one that is due at each. */
async function settled({ client, platform }: TestCore, turns = 4): Promise<void> {
  for (let turn = 0; turn < turns; turn++) {
    platform.clock.advance(0)
    await client.call("health", {})
  }
}

/** Gives the background work its turns, with no time passing, until `done` says so: a wait that never ends fails the test in words. */
async function until(testCore: TestCore, done: () => boolean): Promise<void> {
  for (let turns = 0; turns < 500; turns++) {
    if (done()) return
    await settled(testCore, 1)
  }
  throw new Error("what the test waits for did not come about")
}

/** Moves the clock on by `ms`, a step at a time, giving the background work its turns after each step. */
async function pass(testCore: TestCore, ms: number, stepMs: number): Promise<void> {
  for (let passed = 0; passed < ms; passed += stepMs) {
    testCore.platform.clock.advance(stepMs)
    await settled(testCore)
  }
}

/** Each request Google was asked, as its method and address, in order. */
function asked({ platform }: TestCore): string[] {
  return platform.http.requests.map(({ method, url }) => `${method} ${url}`)
}

/** The accounts of Google the store holds, whatever their status. */
function accounts(db: Db): unknown[] {
  return db.all("SELECT id, status FROM source_account WHERE source = 'google' ORDER BY id")
}

/** The calendar's rows, of every account, each as its account and event and when a read last stored or confirmed it. */
function calendarRows(db: Db): unknown[] {
  return db.all("SELECT account_id AS accountId, event_id AS eventId, fetched_at AS fetchedAt FROM calendar_event ORDER BY account_id")
}

/** How the last read of each account's calendar ended. */
function readStates(db: Db): ReadState[] {
  return db.all<ReadState>("SELECT account_id AS accountId, last_ok_at AS lastOkAt, last_error AS lastError FROM calendar_read")
}

/** The jobs the queue holds, whatever their kind and state, by kind and key. */
function jobs(db: Db): Job[] {
  return db.all<Job>("SELECT kind, key, status, run_at AS runAt FROM job ORDER BY kind, key")
}

/** The account's read as the queue holds it while it waits, due so many milliseconds after NOW. */
function nextRead(accountId: string, dueAfterMs: number): Job {
  return { kind: "calendar", key: accountId, status: "pending", runAt: isoTime(NOW + dueAfterMs) }
}

/** The emptying of the database's log file as the queue holds it, asked for so many milliseconds after NOW. */
function emptying(askedAfterMs: number): Job {
  return { kind: "truncate-log", key: "truncate-log", status: "pending", runAt: isoTime(NOW + askedAfterMs + 2_000) }
}

/** How each read of the calendar that the core logged ended, in order. */
function outcomes({ platform }: TestCore): unknown[] {
  return platform.logger.records.flatMap(({ scope, event, fields }) => (scope === "calendar" && event === "read" ? [fields.outcome] : []))
}

/** A core at NOW with an account of Google, checked, whose calendar was read as soon as the cue was turned on. */
async function readWithTheCueOn(google: Google = standIn(), temp?: TempHome) {
  const testCore = await coreOver(google, new FakeClock(NOW), temp)
  const db = ownConnection(testCore)
  const { accountId } = await checkedAccount(testCore)
  const before = asked(testCore)
  await testCore.client.call("settings.set", { changes: { "meeting.cue": true } })
  await until(testCore, () => readStates(db).length > 0)
  return { testCore, db, accountId, before }
}

describe("an account of Google in a core", () => {
  test.each<[how: string, revoke: RecordedResponse, outcome: string]>([
    ["answered", { status: 200 }, "ok"],
    ["answered 503", { status: 503 }, "unavailable"],
    ["never answered", { status: 200, afterMs: DAY }, "unavailable"]
  ])(
    "is named by the check asked for, has its calendar read once the brief is on, and loses its calendar and secrets in the call that removes it, the revocation %s",
    async (_how, revoke, outcome) => {
      const google = { ...standIn(), revoke }
      const testCore = await coreOver(google, new FakeClock(NOW))
      const { client, platform } = testCore
      const db = ownConnection(testCore)
      const { accountId, listed: checked } = await checkedAccount(testCore)
      await client.call("settings.set", { changes: { "meeting.brief": true } })
      await until(testCore, () => readStates(db).length > 0)
      const read = [calendarRows(db), readStates(db)]
      // A read under way holds the background work: the removal's own steps, which would take the account's row and every calendar
      // row with it, wait for it, so what is gone as the call answers went with the call.
      google.callAfterMs = HOUR
      await client.call("system.resumed", {})
      await until(testCore, () => asked(testCore).length === 4)

      await client.call("sources.remove", { accountId })
      const removed = {
        accounts: accounts(db),
        calendar: [calendarRows(db), readStates(db)],
        jobs: jobs(db),
        held: platform.secrets.names()
      }
      await until(testCore, () => jobs(db).every(({ kind }) => kind !== "disconnect"))
      const afterItsJob = { accounts: accounts(db), listed: await client.call("sources.list", {}) }
      // The transport's limit ends a revocation that is never answered.
      platform.clock.advance(30_000)
      await settled(testCore)

      expect(checked).toMatchObject({
        source: "google",
        configured: false,
        identity: IDENTITY,
        check: { error: null, answer: { problem: null } }
      })
      expect(read).toEqual([
        [{ accountId, eventId: "made-up-review", fetchedAt: isoTime(NOW) }],
        [{ accountId, lastOkAt: isoTime(NOW), lastError: null }]
      ])
      expect(removed).toEqual({
        accounts: [{ id: accountId, status: "disconnected" }],
        calendar: [[], []],
        jobs: [{ kind: "disconnect", key: accountId, status: "pending", runAt: isoTime(NOW) }, emptying(0)],
        held: []
      })
      expect(afterItsJob).toEqual({ accounts: [], listed: { accounts: [] } })
      // The check's refresh, the read's, its call, the call the removal called off, and the revocation of the grant.
      expect(asked(testCore)).toEqual([
        `POST ${TOKEN_URL}`,
        `POST ${TOKEN_URL}`,
        `POST ${CALENDAR_URL}`,
        `POST ${CALENDAR_URL}`,
        `POST ${REVOKE_URL}`
      ])
      expect([...new URLSearchParams(platform.http.requests[4]?.body)]).toEqual([["token", CREDENTIAL.refreshToken]])
      expect(outcomes(testCore)).toEqual(["ok", "stopped"])
      expect(platform.logger.records.filter(({ event }) => event === "revoke")).toStrictEqual([
        { level: "info", scope: "calendar", event: "revoke", fields: { accountId, outcome } }
      ])
      platform.logger.assertNoContent([
        ...Object.values(CREDENTIAL),
        ACCESS_TOKEN,
        "Made-up ledger review",
        "heron",
        "maya.okafor",
        "user@"
      ])
    }
  )
})

describe("the calendar of an account of Google in a core", () => {
  test("is read by nothing while the brief and the cue are off, over 8 days with a start, a wake and the secrets handed over again: only the check asked for reaches Google", async () => {
    const temp = ownTempHome()
    const clock = new FakeClock(NOW)
    const google = standIn()
    const first = await coreOver(google, clock, temp)
    const { accountId, listed: checked } = await checkedAccount(first)
    await pass(first, 2 * DAY, 4 * HOUR)
    await first.client.call("system.resumed", {})
    await pass(first, 2 * DAY, 4 * HOUR)
    await stopped(first)

    const second = await coreOver(google, clock, temp)
    await handOver(second.client, accountId)
    await second.client.call("system.resumed", {})
    await pass(second, 4 * DAY, 4 * HOUR)

    const db = ownConnection(second)
    expect([checked.identity, clock.now() - NOW]).toEqual([IDENTITY, 8 * DAY])
    expect([asked(first), asked(second)]).toEqual([[`POST ${TOKEN_URL}`], []])
    expect([calendarRows(db), readStates(db), jobs(db)]).toEqual([[], [], []])
    expect([outcomes(first), outcomes(second)]).toEqual([[], []])
  })

  test("is read at once when the cue is turned on, and again at once at a wake, which ends the wait of the next read", async () => {
    const { testCore, db, accountId, before } = await readWithTheCueOn()
    const { client, platform } = testCore
    const atOnce = [asked(testCore).slice(before.length), readStates(db), jobs(db)]
    await pass(testCore, MINUTE, MINUTE)
    const aMinuteOn = asked(testCore).length

    await client.call("system.resumed", {})
    await until(testCore, () => readStates(db)[0]?.lastOkAt === isoTime(NOW + MINUTE))

    // The check's own token is never the read's: the read takes one of its own.
    expect(atOnce).toEqual([
      [`POST ${TOKEN_URL}`, `POST ${CALENDAR_URL}`],
      [{ accountId, lastOkAt: isoTime(NOW), lastError: null }],
      [nextRead(accountId, CALENDAR_EVERY_MS)]
    ])
    expect(aMinuteOn).toBe(before.length + 2)
    // The token taken a minute before still holds, so the read asks the calendar server alone, and the next one five minutes on.
    expect(asked(testCore).slice(aMinuteOn)).toEqual([`POST ${CALENDAR_URL}`])
    expect(jobs(db)).toEqual([nextRead(accountId, MINUTE + CALENDAR_EVERY_MS)])
    expect(outcomes(testCore)).toEqual(["ok", "ok"])
    // Each call names the core's own version.
    const { coreVersion } = await client.call("health", {})
    const calls = platform.http.requests.filter(({ url }) => url === CALENDAR_URL)
    expect(calls.map(({ body }) => CALL_SCHEMA.parse(JSON.parse(body)).params._meta["io.modelcontextprotocol/clientInfo"])).toEqual([
      { name: "Kuroko", version: coreVersion },
      { name: "Kuroko", version: coreVersion }
    ])
  })

  test("times the cue of the meeting a read stored, so that windows hear of it as the cue shows, and at no other moment of the hour", async () => {
    const { testCore } = await readWithTheCueOn()
    const { client, platform } = testCore
    const heard: number[] = []
    client.on("calendar.changed", () => void heard.push(platform.clock.now() - NOW))
    await client.subscribe(["calendar.changed"])

    await pass(testCore, HOUR, MINUTE)

    // The cue was turned on before the first read stored the meeting: only a read's end can have timed it.
    expect(heard).toEqual([59 * MINUTE])
    expect(outcomes(testCore)).toEqual(Array.from({ length: HOUR / CALENDAR_EVERY_MS + 1 }, () => "ok"))
  })

  test("drops the account's meeting from what windows were told as the call that removes the account answers, and not at the cue's end", async () => {
    const { testCore, accountId } = await readWithTheCueOn()
    const { client, platform } = testCore
    const heard: number[] = []
    client.on("calendar.changed", () => void heard.push(platform.clock.now() - NOW))
    await client.subscribe(["calendar.changed"])
    await pass(testCore, HOUR, MINUTE)
    const cued = await client.call("calendar.events", {})

    await client.call("sources.remove", { accountId })
    const told = [...heard]
    await pass(testCore, HOUR, MINUTE)

    expect(cued.cue).toMatchObject({ accountId, eventId: MEETING.id })
    expect(told).toEqual([59 * MINUTE, HOUR])
    expect(heard).toEqual(told)
    expect(await client.call("calendar.events", {})).toEqual({ cue: null, match: null, candidates: [] })
  })

  test("is read at a start with a switch on as soon as the shell has handed the three secrets over, ahead of the read the core before it asked", async () => {
    const temp = ownTempHome()
    const { testCore: first, db, accountId } = await readWithTheCueOn(standIn(), temp)
    await stopped(first)
    const { clock } = first.platform
    clock.advance(MINUTE)
    const second = await coreOver(standIn(), clock, temp)
    await settled(second)
    const atStart = { asked: asked(second), jobs: jobs(db) }

    await handOver(second.client, accountId)
    await until(second, () => readStates(db)[0]?.lastOkAt === isoTime(NOW + MINUTE))

    // A core starts with no secret, so the read the core before it asked keeps its time until the shell hands them over.
    expect(atStart).toEqual({ asked: [], jobs: [nextRead(accountId, CALENDAR_EVERY_MS)] })
    // A new process holds no token: the read takes one with the secrets it was just handed, and asks the next five minutes on.
    expect(asked(second)).toEqual([`POST ${TOKEN_URL}`, `POST ${CALENDAR_URL}`])
    expect(calendarRows(db)).toEqual([{ accountId, eventId: "made-up-review", fetchedAt: isoTime(NOW + MINUTE) }])
    expect([readStates(db), jobs(db)]).toEqual([
      [{ accountId, lastOkAt: isoTime(NOW + MINUTE), lastError: null }],
      [nextRead(accountId, MINUTE + CALENDAR_EVERY_MS)]
    ])
    expect(outcomes(second).at(-1)).toBe("ok")
  })

  test("is erased as both switches go off, and nothing more is asked of Google in the hour after", async () => {
    const { testCore, db } = await readWithTheCueOn()
    const held = calendarRows(db)
    const before = asked(testCore).length

    await testCore.client.call("settings.set", { changes: { "meeting.cue": false } })
    const erased = [calendarRows(db), readStates(db), jobs(db)]
    await pass(testCore, HOUR, 5 * MINUTE)

    expect(held).toHaveLength(1)
    // A row went, which the database's log file holds until it is emptied.
    expect(erased).toEqual([[], [], [emptying(0)]])
    expect(asked(testCore)).toHaveLength(before)
    expect([calendarRows(db), readStates(db), jobs(db)]).toEqual([[], [], []])
    expect(outcomes(testCore)).toEqual(["ok"])
  })

  test("is erased at a start that finds both switches off, where a core that stopped before it could erase it left it", async () => {
    const temp = ownTempHome()
    const { testCore: first, db, accountId } = await readWithTheCueOn(standIn(), temp)
    const held = [calendarRows(db), readStates(db), jobs(db)]
    await stopped(first)
    // The switch stored, and the core gone before what it no longer asks for was erased.
    writeSettings(db, { "meeting.cue": false }, new MemoryLogger())
    const { clock } = first.platform
    clock.advance(MINUTE)

    const second = await coreOver(standIn(), clock, temp)

    expect(held).toEqual([
      [{ accountId, eventId: "made-up-review", fetchedAt: isoTime(NOW) }],
      [{ accountId, lastOkAt: isoTime(NOW), lastError: null }],
      [nextRead(accountId, CALENDAR_EVERY_MS)]
    ])
    expect([calendarRows(db), readStates(db), jobs(db)]).toEqual([[], [], [emptying(MINUTE)]])
    expect(asked(second)).toEqual([])
  })

  test("is erased when Google refuses the grant at a read, which stands as the account's check from then on and is told at once", async () => {
    // A token that is not used again a minute on, so the next read asks for another.
    const google = { ...standIn(), token: granted(120) }
    const { testCore, db, accountId } = await readWithTheCueOn(google)
    const { client } = testCore
    const told: string[][] = []
    client.on("sources.changed", ({ accountIds }) => void told.push(accountIds))
    const held = calendarRows(db)
    google.token = REFUSED

    await pass(testCore, CALENDAR_EVERY_MS, CALENDAR_EVERY_MS)
    await until(testCore, () => readStates(db)[0]?.lastError === "auth_failed")
    // A core answers a connection in order: by the answer that lists the account, the client has heard what the run told.
    const refused = { account: await listed(client, accountId), rows: calendarRows(db), told: [...told], asked: asked(testCore).length }
    await pass(testCore, HOUR, 5 * MINUTE)

    expect(held).toHaveLength(1)
    expect(refused).toMatchObject({
      account: {
        identity: IDENTITY,
        check: { at: isoTime(NOW + CALENDAR_EVERY_MS), error: null, answer: { problem: "auth_failed", missing: [], containers: [] } }
      },
      rows: [],
      told: [[accountId]]
    })
    // Later runs find the refusal stored and ask Google nothing: a refused grant is mended by connecting again.
    expect(asked(testCore)).toHaveLength(refused.asked)
    expect(asked(testCore).slice(-1)).toEqual([`POST ${TOKEN_URL}`])
    expect([calendarRows(db), readStates(db), told]).toEqual([
      [],
      [{ accountId, lastOkAt: isoTime(NOW), lastError: "auth_failed" }],
      [[accountId]]
    ])
    expect(outcomes(testCore).slice(0, 2)).toEqual(["ok", "auth_failed"])
  })
})
