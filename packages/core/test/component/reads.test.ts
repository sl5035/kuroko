import { type Client, type EventParams, type MethodResult, RpcError } from "@kuroko/protocol"
import { describe, expect, onTestFinished, test } from "vitest"
import type { SourceEvent } from "../../src/connectors/contract"
import { AuthFailedError, CursorExpiredError, ForbiddenError, RateLimitedError, UnavailableError } from "../../src/connectors/errors"
import { CONNECTORS } from "../../src/connectors/registry"
import { enqueueDerivation } from "../../src/ingest/derive"
import { isoTime } from "../../src/ingest/encoding"
import type { RateProfile } from "../../src/platform/http"
import { memorySecrets } from "../../src/platform/secrets"
import { finishAnswer, insertAnswer, listStreams, openDatabase, type Db } from "../../src/store/index"
import { FakeClock, ScriptedSource, type TempHome, type TestCore } from "../../src/testing/index"
import { afterMs, at, comment, HOUR, issue, message, removal, START } from "../ingest/support"
import { ownTempHome } from "../platform/support"
import { checkEnded, eventLoopTurn, excerptTitled, ownTestCore, SMALL_WORKSPACE } from "../server/support"

type Listed = MethodResult<"sources.list">["accounts"][number]

const TOKEN = "made-up-quoll-token"
const OTHER_TOKEN = "made-up-numbat-token"
// A time before every event the shared helpers make, for an account that is set to read nothing older.
const JUNE = "2026-06-01T00:00:00.000Z"

/** A clock set to the moment every test here starts its first core at. */
function clockAtStart(): FakeClock {
  return new FakeClock(START + HOUR)
}

/** The time so many milliseconds after the moment a test started its first core at. */
function sinceStart(ms: number): string {
  return afterMs(HOUR + ms)
}

/** A tracker that offers the given streams, for a core to be handed in the fixture's place. */
function trackerOf(...streams: string[]): ScriptedSource {
  const tracker = new ScriptedSource({ source: "linear" })
  for (const stream of streams) tracker.stream(stream)
  return tracker
}

/** A whole core that serves the development methods over a tracker, with a client that hears of changed accounts. */
async function coreOver(tracker: ScriptedSource, clock: FakeClock, temp: TempHome = ownTempHome()): Promise<TestCore> {
  const testCore = await ownTestCore({ devMethods: true, clock, connectors: { ...CONNECTORS, fixture: tracker.entry } }, temp)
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

/** Asks for a check of an account, and resolves with the account as it is listed once the check has ended. */
async function checked(client: Client, accountId: string): Promise<Listed> {
  const ended = checkEnded(client, accountId)
  await client.call("sources.check", { accountId })
  return ended
}

/** Connects an account of the tracker, hands the core its token and has it checked: its id, once that check has ended. */
async function checkedAccount({ client }: TestCore): Promise<string> {
  const { accountId } = await client.call("sources.connect", { source: "fixture" })
  await client.call("sources.setSecret", { accountId, slot: "token", value: TOKEN })
  await checked(client, accountId)
  return accountId
}

/** A core over a tracker with one account of it, checked and with its token held: what it reads is still to be chosen. */
async function withAccount(tracker: ScriptedSource, clock: FakeClock, temp?: TempHome) {
  const testCore = await coreOver(tracker, clock, temp)
  return { testCore, client: testCore.client, db: ownConnection(testCore), accountId: await checkedAccount(testCore) }
}

/**
 * Gives the background work its turns with no time passing: it rests on the clock after each job, and takes one that is due at
 * each turn. For a source that is scripted, whose answers wait on nothing but the clock.
 */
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

/** Lets the background work take every job whose time has come, with no time passing: one that waits for a later time is left. */
function caughtUp(testCore: TestCore, db: Db): Promise<void> {
  const now = isoTime(testCore.platform.clock.now())
  const dueOrUnderWay = "SELECT 1 FROM job WHERE status = 'running' OR (status = 'pending' AND run_at <= ?) LIMIT 1"
  return until(testCore, () => db.get(dueOrUnderWay, now) === undefined)
}

/** Every job the queue holds, by kind and key and then in the order they were made. */
function jobs(db: Db): { kind: string; key: string; status: string; attempts: number; runAt: string }[] {
  return db.all("SELECT kind, key, status, attempts, run_at AS runAt FROM job ORDER BY kind, key, rowid")
}

/** A job of an account as the queue holds it while it waits, due so long after the test's start. */
function waiting(kind: "check" | "sync" | "refetch", key: string, dueAfterMs: number) {
  return { kind, key, status: "pending", attempts: 0, runAt: sinceStart(dueAfterMs) }
}

/** The reads the queue holds. Jobs of every other kind are left out: each item a read stores asks for one that cuts it. */
function reads(db: Db) {
  return jobs(db).filter((job) => job.kind === "sync")
}

/** The re-reads by id the queue holds, as `reads` gives the reads. */
function rereads(db: Db) {
  return jobs(db).filter((job) => job.kind === "refetch")
}

/** So many batches of one issue each, the issues numbered from `first` on. */
function batchesOf(count: number, first = 1): SourceEvent[][] {
  return Array.from({ length: count }, (_, index) => [issue(`issue-${first + index}`)])
}

/** The reads the tracker was asked for, in order: the stream of each, and the cursor it was handed. */
function asked(tracker: ScriptedSource): [stream: string, cursor: unknown][] {
  return tracker.calls.flatMap((call) => (call.method === "sync" ? [[call.stream, call.cursor] satisfies [string, unknown]] : []))
}

/** The ids the tracker was asked for by id, call by call. */
function fetched(tracker: ScriptedSource): string[][] {
  return tracker.calls.flatMap((call) => (call.method === "fetch" ? [call.items.map((item) => item.objectId)] : []))
}

/** The object of each event the log holds, in the order they were stored. */
function storedObjects(db: Db): string[] {
  return db.all<{ objectId: string }>("SELECT object_id AS objectId FROM source_event ORDER BY seq").map(({ objectId }) => objectId)
}

/** What the store holds of what an account read: each event's object, where each stream stands, and every failed item and limit. */
function readSoFar(db: Db, accountId: string) {
  return {
    events: storedObjects(db),
    streams: listStreams(db, accountId),
    failures: db.all("SELECT * FROM sync_failure ORDER BY rowid"),
    limits: db.all("SELECT * FROM sync_limit ORDER BY rowid")
  }
}

/** What a core's log holds as a warning or an error. */
function warnings({ platform }: TestCore) {
  return platform.logger.records.filter(({ level }) => level === "warn" || level === "error")
}

/**
 * Lets the background work go on until the tracker was asked for so many reads and the log holds so many events, and for one
 * turn more: the read under way has then reached the wait scripted behind its last batch, which ends only as the clock moves.
 */
async function waitingOnItsSource(testCore: TestCore, db: Db, tracker: ScriptedSource, by: { reads: number; events: number }) {
  await until(testCore, () => asked(tracker).length === by.reads && storedObjects(db).length === by.events)
  await settled(testCore, 1)
}

/**
 * A core whose account was set to read the named containers of a tracker, at the moment the read of its issues waits on the
 * source behind its first batch: that read holds the core's one worker until the clock moves or something calls it off.
 */
async function midRead(tracker: ScriptedSource, containers: string[] = ["issues"], since: string | null = null) {
  const clock = clockAtStart()
  const account = await withAccount(tracker, clock)
  await account.client.call("sources.configure", { accountId: account.accountId, containers, since })
  await waitingOnItsSource(account.testCore, account.db, tracker, { reads: 1, events: 1 })
  return { ...account, clock }
}

/** The records a core's log holds of jobs whose run failed. */
function failedJobs({ platform }: TestCore) {
  return platform.logger.records.filter(({ event }) => event === "job_failed")
}

/** How each run of a core's re-read by id that asked its source ended, in order. */
function rereadOutcomes({ platform }: TestCore): unknown[] {
  return platform.logger.records.flatMap((record) => (record.event === "refetch_run" ? [record.fields.outcome] : []))
}

/**
 * A core whose account was set to read a tracker's issues, once the read has stored `a` and could not read `b`: `b` is set
 * aside, to be read again by id, and the tracker answers it with the issue.
 */
async function withOneSetAside(tracker: ScriptedSource, temp?: TempHome) {
  tracker
    .stream("issues")
    .yields({ events: [issue("a")], failures: [{ source: "linear", kind: "issue", objectId: "b", reason: "item_unread" }] })
    .answers("b", issue("b"))
  const clock = clockAtStart()
  const account = await withAccount(tracker, clock, temp)
  await account.client.call("sources.configure", { accountId: account.accountId, containers: ["issues"], since: null })
  await caughtUp(account.testCore, account.db)
  return { ...account, clock }
}

/** What would show that a read ended as a failure: the queue's records of failed jobs, and the error each stream of the account lists. */
async function failuresOf(testCore: TestCore, accountId: string) {
  const account = await listed(testCore.client, accountId)
  return { jobs: failedJobs(testCore), errors: account?.streams.map(({ stream, lastError }) => [stream, lastError]) }
}

/** Whether each check the tracker was asked for has been called off, in the order they were asked. */
function checksCalledOff(tracker: ScriptedSource): boolean[] {
  return tracker.calls.flatMap((call) => (call.method === "check" ? [call.signal.aborted] : []))
}

/** How often the tracker was asked for a check, whatever came of it. */
function checksAsked(tracker: ScriptedSource): number {
  return checksCalledOff(tracker).length
}

/** The account of that id as a core lists it now. */
async function listed(client: Client, accountId: string): Promise<Listed | undefined> {
  return (await client.call("sources.list", {})).accounts.find((account) => account.accountId === accountId)
}

describe("a core that checks its accounts each day and queues what they read", () => {
  test("after a check the next is asked for a day on: the source is not checked again at 86,399,999 ms, and is at 86,400,000 ms", async () => {
    const tracker = trackerOf("issues")
    const clock = clockAtStart()
    const testCore = await coreOver(tracker, clock)
    const db = ownConnection(testCore)
    const accountId = await checkedAccount(testCore)
    const afterTheFirst = jobs(db)

    clock.advance(86_399_999)
    await settled(testCore)
    const nearly = checksAsked(tracker)
    clock.advance(1)
    await settled(testCore)

    expect(afterTheFirst).toEqual([waiting("check", accountId, 86_400_000)])
    expect([nearly, checksAsked(tracker)]).toEqual([1, 2])
    expect((await listed(testCore.client, accountId))?.check?.at).toBe(sinceStart(86_400_000))
    // And the one after it a day on from there.
    expect(jobs(db)).toEqual([waiting("check", accountId, 2 * 86_400_000)])
  })

  test("a start queues a read of every stream that is read, and asks for the daily check where none waits", async () => {
    const tracker = trackerOf("issues", "comments")
    const clock = clockAtStart()
    const temp = ownTempHome()
    const first = await coreOver(tracker, clock, temp)
    const db = ownConnection(first)
    const accountId = await checkedAccount(first)
    await first.client.call("sources.configure", { accountId, containers: ["issues", "comments"], since: null })
    await caughtUp(first, db)
    await stopped(first)
    const left = { jobs: jobs(db), asked: asked(tracker).length }
    // A second core draws its ids from the same seed: on a clock that had not moved it would draw the first one's again.
    clock.advance(1_000)

    const second = await coreOver(tracker, clock, temp)
    await caughtUp(second, db)

    const check = waiting("check", accountId, 86_400_000)
    // The first core read each stream to its end: each waits for its next poll, which a start has to bring forward.
    expect(left).toEqual({
      jobs: [check, waiting("sync", `${accountId}:comments`, 60_000), waiting("sync", `${accountId}:issues`, 60_000)],
      asked: 2
    })
    // Each was taken at once, 59,000 ms before its poll, by a core that holds no secret: the source's connector was called, and
    // the read went with nothing stored. The check that waits for its day keeps its time.
    expect(asked(tracker).slice(2).sort()).toEqual([
      ["comments", null],
      ["issues", null]
    ])
    expect(jobs(db)).toEqual([check])
  })

  test("a secret that is set queues a read of each stream of its account, and of no other account's", async () => {
    const tracker = trackerOf("issues", "comments")
    const clock = clockAtStart()
    const temp = ownTempHome()
    const first = await coreOver(tracker, clock, temp)
    const db = ownConnection(first)
    const accountId = await checkedAccount(first)
    await first.client.call("sources.configure", { accountId, containers: ["issues", "comments"], since: null })
    const other = await checkedAccount(first)
    await first.client.call("sources.configure", { accountId: other, containers: ["issues"], since: null })
    await stopped(first)
    clock.advance(1_000)
    const second = await coreOver(tracker, clock, temp)
    // Each read that the start asked for finds no secret held, and goes.
    await caughtUp(second, db)
    const withNoSecret = { reads: reads(db), asked: asked(tracker).length }
    clock.advance(1_000)

    await second.client.call("sources.setSecret", { accountId, slot: "token", value: TOKEN })
    await caughtUp(second, db)

    expect(withNoSecret.reads).toEqual([])
    // Each stream of the account was read at once and waits for its next poll. The other account's, whose secret is not held,
    // was not asked for: its connector would have been called.
    expect(reads(db)).toEqual([waiting("sync", `${accountId}:comments`, 62_000), waiting("sync", `${accountId}:issues`, 62_000)])
    expect(asked(tracker).slice(withNoSecret.asked).sort()).toEqual([
      ["comments", null],
      ["issues", null]
    ])
  })

  test("a core started a day or more after an account's last check checks it once its secret is set", async () => {
    const tracker = trackerOf("issues")
    const clock = clockAtStart()
    const temp = ownTempHome()
    const first = await coreOver(tracker, clock, temp)
    const accountId = await checkedAccount(first)
    await stopped(first)

    clock.advance(86_399_999)
    const early = await coreOver(tracker, clock, temp)
    await early.client.call("sources.setSecret", { accountId, slot: "token", value: TOKEN })
    await settled(early)
    const askedEarly = checksAsked(tracker)
    await stopped(early)
    clock.advance(1)
    const late = await coreOver(tracker, clock, temp)
    await settled(late)
    const withNoSecret = [checksAsked(tracker), (await listed(late.client, accountId))?.check?.at]
    await late.client.call("sources.setSecret", { accountId, slot: "token", value: TOKEN })
    // The clock is not touched: the secret itself has the background work look, and a scripted source answers in the turn it is asked in.
    await late.client.call("health", {})

    // A day less 1 ms after the check, the secret that is handed over has the source asked nothing.
    expect(askedEarly).toBe(1)
    // The check that fell due ran with no secret held: the tracker's connector was called, and nothing came of it.
    expect(withNoSecret).toEqual([2, sinceStart(0)])
    expect([checksAsked(tracker), (await listed(late.client, accountId))?.check?.at]).toEqual([3, sinceStart(86_400_000)])
  })

  test("a start asks again for the daily check of an account whose check was given up", async () => {
    const tracker = trackerOf("issues")
    const clock = clockAtStart()
    const temp = ownTempHome()
    const first = await coreOver(tracker, clock, temp)
    const db = ownConnection(first)
    const accountId = await checkedAccount(first)
    await stopped(first)
    // As the queue leaves a job whose fifth try failed.
    db.run("UPDATE job SET status = 'failed', attempts = 5 WHERE kind = 'check'")
    clock.advance(1_000)

    await coreOver(tracker, clock, temp)

    const again = waiting("check", accountId, 86_400_000)
    expect(jobs(db)).toEqual([{ ...again, status: "failed", attempts: 5 }, again])
  })

  test("an account of a source whose connector asks for no secret is checked daily", async () => {
    const clock = clockAtStart()
    const testCore = await ownTestCore({ devMethods: true, clock })
    const { client, platform } = testCore
    await client.subscribe(["sources.changed"])
    const db = ownConnection(testCore)
    const { accountId } = await client.call("sources.connect", { source: "fixture", options: { path: SMALL_WORKSPACE } })

    // The fixture's check reads a folder: its end is waited for, and not counted in turns of the background work.
    const first = await checked(client, accountId)
    const afterTheFirst = jobs(db)
    const ended = checkEnded(client, accountId)
    clock.advance(86_400_000)
    const second = await ended

    expect(afterTheFirst).toEqual([waiting("check", accountId, 86_400_000)])
    expect([first.check?.at, second.check?.at]).toEqual([sinceStart(0), sinceStart(86_400_000)])
    expect(platform.secrets.names()).toEqual([])
  })

  test("a check that is under way when its account is removed is called off with no failure, and the removal follows at once", async () => {
    const tracker = trackerOf("issues")
    const clock = clockAtStart()
    const testCore = await coreOver(tracker, clock)
    const { client, platform } = testCore
    const db = ownConnection(testCore)
    const { accountId } = await client.call("sources.connect", { source: "fixture" })
    await client.call("sources.setSecret", { accountId, slot: "token", value: TOKEN })
    tracker.checking({ pauseMs: 30_000 })
    await client.call("sources.check", { accountId })
    const underWay = [jobs(db), checksCalledOff(tracker)]

    await client.call("sources.remove", { accountId })
    // The background work rests on the clock after each job: it is given its turns, and no time passes.
    await settled(testCore)

    expect(underWay).toEqual([[{ ...waiting("check", accountId, 0), status: "running" }], [false]])
    expect(checksCalledOff(tracker)).toEqual([true])
    expect(db.all("SELECT id FROM source_account")).toEqual([])
    // Every removal leaves the job that empties the database's log file of what went: no job of the account is left.
    expect(jobs(db)).toEqual([{ kind: "truncate-log", key: "truncate-log", status: "pending", attempts: 0, runAt: sinceStart(2_000) }])
    expect(platform.logger.records.filter(({ level }) => level === "warn" || level === "error")).toEqual([])
    expect(clock.now()).toBe(START + HOUR)
  })

  test("a check that is under way when its account is paused runs to its end, and none is asked for the next day", async () => {
    const tracker = trackerOf("issues")
    const clock = clockAtStart()
    const testCore = await coreOver(tracker, clock)
    const { client } = testCore
    const db = ownConnection(testCore)
    const accountId = await checkedAccount(testCore)
    await client.call("sources.configure", { accountId, containers: ["issues"], since: null })
    tracker.checking({ pauseMs: 30_000 })
    await client.call("sources.check", { accountId })

    await client.call("sources.pause", { accountId })
    const atThePause = jobs(db)
    clock.advance(30_000)
    await settled(testCore)
    const atRest = await listed(client, accountId)

    // The read that waited went with the pause, and the check that is under way stayed.
    expect(atThePause).toEqual([{ ...waiting("check", accountId, 0), status: "running" }])
    expect([atRest?.status, atRest?.checking, atRest?.check?.at]).toEqual(["paused", false, sinceStart(30_000)])
    expect(checksCalledOff(tracker)).toEqual([false, false])
    expect(jobs(db)).toEqual([])
  })

  test("a paused account is asked nothing as the days pass, and is checked when it is resumed a day or more after its last check", async () => {
    const host = "api.tracker.example.test"
    const profile: RateProfile = { budgets: [], resourceHeader: null, resetUnit: "seconds", limitedUntilReset: false }
    const tracker = new ScriptedSource({ source: "linear", hosts: [host], rateProfile: profile })
    tracker.stream("issues")
    const clock = clockAtStart()
    const testCore = await coreOver(tracker, clock)
    const { client, platform } = testCore
    const db = ownConnection(testCore)
    const accountId = await checkedAccount(testCore)
    await client.call("sources.configure", { accountId, containers: ["issues"], since: null })

    await client.call("sources.pause", { accountId })
    const queuedAtThePause = jobs(db)
    const askedByThePause = tracker.calls.length
    for (let day = 1; day <= 3; day++) {
      clock.advance(86_400_000)
      await settled(testCore)
    }
    const afterThreeDays = [tracker.calls.length, platform.allowList.hosts()]
    await client.call("sources.resume", { accountId })
    await settled(testCore)
    const resumed = await listed(client, accountId)

    // No job of the account is left to fall due: neither a read nor the check that waited for the next day.
    expect(queuedAtThePause).toEqual([])
    // A credential that is held is one the core may use: the source's host stays for a check somebody asks for.
    expect(afterThreeDays).toEqual([askedByThePause, [host]])
    expect([resumed?.status, resumed?.check?.at, checksAsked(tracker)]).toEqual(["connected", sinceStart(3 * 86_400_000), 2])
  })

  test("a check that is asked for, and a removal, are each taken before the cuts that were due before them", async () => {
    const tracker = trackerOf("issues")
    const clock = clockAtStart()
    const testCore = await coreOver(tracker, clock)
    const { client, platform } = testCore
    const db = ownConnection(testCore)
    const { accountId } = await client.call("sources.connect", { source: "fixture" })
    await client.call("sources.setSecret", { accountId, slot: "token", value: TOKEN })
    // Three cuts that are due, of units that hold nothing: the background work is not told of them, and takes a job a waking.
    for (const unitKey of ["object:a", "object:b", "object:c"]) {
      enqueueDerivation({ db, clock, random: platform.random }, { accountId, source: "linear", unitKey }, { removal: true })
    }
    const cuts = (): number => db.all("SELECT 1 FROM job WHERE kind = 'derive'").length
    clock.advance(1)

    await client.call("sources.check", { accountId })
    await client.call("health", {})
    const afterTheCheck = [checksAsked(tracker), cuts()]
    await client.call("sources.remove", { accountId })
    await client.call("health", {})
    const afterTheRemoval = [db.all("SELECT id FROM source_account").length, cuts()]
    await settled(testCore)

    // By time alone each would have waited behind the three cuts, which are older.
    expect(afterTheCheck).toEqual([1, 3])
    expect(afterTheRemoval).toEqual([0, 3])
    expect(cuts()).toBe(0)
  })
})

describe("a core that reads its accounts in the background", () => {
  test("a connected account is read in runs", async () => {
    const tracker = trackerOf("issues")
    tracker.stream("issues").yields(...batchesOf(12))
    const clock = clockAtStart()
    const { testCore, client, db, accountId } = await withAccount(tracker, clock)

    await client.call("sources.configure", { accountId, containers: ["issues"], since: null })
    await caughtUp(testCore, db)
    const read = { asked: asked(tracker), account: await listed(client, accountId), jobs: jobs(db) }
    clock.advance(59_999)
    await caughtUp(testCore, db)
    const nearly = asked(tracker).length
    clock.advance(1)
    await caughtUp(testCore, db)

    // Five batches to a run: the third run found the last two and the stream's end.
    expect(read.asked).toEqual([
      ["issues", null],
      ["issues", 5],
      ["issues", 10]
    ])
    expect(read.account).toMatchObject({
      checking: false,
      events: 12,
      streams: [{ stream: "issues", lastOkAt: sinceStart(0), lastError: null }]
    })
    expect(read.jobs).toEqual([waiting("check", accountId, 86_400_000), waiting("sync", `${accountId}:issues`, 60_000)])
    expect([nearly, asked(tracker).length]).toEqual([3, 4])
    expect(asked(tracker).at(-1)).toEqual(["issues", 12])
  })

  test("a core that holds no secret writes nothing, and reads once the secret is set", async () => {
    const tracker = trackerOf("issues")
    tracker.stream("issues").yields(...batchesOf(7))
    const clock = clockAtStart()
    const temp = ownTempHome()
    const first = await withAccount(tracker, clock, temp)
    const { db, accountId } = first
    await first.client.call("sources.configure", { accountId, containers: ["issues"], since: null })
    await caughtUp(first.testCore, db)
    await stopped(first.testCore)
    tracker.stream("issues").yields(...batchesOf(1, 8))
    const left = readSoFar(db, accountId)
    clock.advance(1_000)

    const second = await coreOver(tracker, clock, temp)
    await caughtUp(second, db)
    const withNoSecret = { held: readSoFar(db, accountId), reads: reads(db), warnings: warnings(second), asked: asked(tracker) }
    await second.client.call("sources.setSecret", { accountId, slot: "token", value: TOKEN })
    await caughtUp(second, db)

    const seven = Array.from({ length: 7 }, (_, index) => `issue-${index + 1}`)
    const atItsEnd = { stream: "issues", cursor: 7, windowEnd: sinceStart(0), lastOkAt: sinceStart(0), lastError: null }
    expect(left).toEqual({ events: seven, streams: [{ ...atItsEnd, updatedAt: sinceStart(0) }], failures: [], limits: [] })
    // The read the start asked for was taken and went: the tracker's connector was called, and asked for a secret nobody holds.
    expect(withNoSecret).toEqual({
      held: left,
      reads: [],
      warnings: [],
      asked: [
        ["issues", null],
        ["issues", 5],
        ["issues", 7]
      ]
    })
    expect(asked(tracker).slice(3)).toEqual([["issues", 7]])
    expect(storedObjects(db)).toEqual([...seven, "issue-8"])
    expect(listStreams(db, accountId)).toMatchObject([{ stream: "issues", cursor: 8, lastOkAt: sinceStart(1_000), lastError: null }])
  })

  test("limited until holds across a restart and across read again, and the core that starts next reads on from the cursor", async () => {
    const tracker = trackerOf("issues")
    const retryAt = START + HOUR + 600_000
    tracker.stream("issues").yields(...batchesOf(7), { fail: new RateLimitedError(retryAt, "requests") }, ...batchesOf(1, 8))
    const clock = clockAtStart()
    const temp = ownTempHome()
    const first = await withAccount(tracker, clock, temp)
    const { db, accountId } = first
    const limits = (): unknown[] => db.all("SELECT account_id AS accountId, resource, limited_until AS limitedUntil FROM sync_limit")
    await first.client.call("sources.configure", { accountId, containers: ["issues"], since: null })
    await caughtUp(first.testCore, db)
    const limited = { limits: limits(), reads: reads(db), asked: asked(tracker) }
    await stopped(first.testCore)
    const built = tracker.builds.length
    clock.advance(1_000)

    const second = await coreOver(tracker, clock, temp)
    await second.client.call("sources.setSecret", { accountId, slot: "token", value: TOKEN })
    await second.client.call("sources.syncNow", { accountId })
    await caughtUp(second, db)
    const askedAgain = reads(db)
    clock.advance(600_000 - 1_000 - 1)
    await caughtUp(second, db)
    const early = { asked: asked(tracker), built: tracker.builds.length, limits: limits(), stored: storedObjects(db).length }
    clock.advance(1)
    await caughtUp(second, db)

    const held = [{ accountId, resource: "requests", limitedUntil: sinceStart(600_000) }]
    const untilThen = [waiting("sync", `${accountId}:issues`, 600_000)]
    const beforeTheLimit = [
      ["issues", null],
      ["issues", 5]
    ]
    expect(limited).toEqual({ limits: held, reads: untilThen, asked: beforeTheLimit })
    // A start, a secret that is set and "read now" each made the read due at once, and each time it went back to the limit's time.
    expect(askedAgain).toEqual(untilThen)
    // 1 ms before that time the second core has asked the source nothing, and has built no connector to ask it with.
    expect(early).toEqual({ asked: beforeTheLimit, built, limits: held, stored: 7 })
    expect(asked(tracker).slice(2)).toEqual([["issues", 7]])
    expect(storedObjects(db)).toEqual(Array.from({ length: 8 }, (_, index) => `issue-${index + 1}`))
    expect(limits()).toEqual([])
  })

  test("a stream's count of unavailable runs holds across a restart and across read again: the core that starts next waits as after a fourth, then a fifth", async () => {
    const tracker = trackerOf("issues")
    tracker.stream("issues").yields({ fail: new UnavailableError(), times: 5 }, [issue("a")])
    const clock = clockAtStart()
    const temp = ownTempHome()
    const first = await withAccount(tracker, clock, temp)
    const { db, accountId } = first
    const stands = () => ({ runs: db.get<{ runs: number }>("SELECT unavailable_runs AS runs FROM sync_stream")?.runs, reads: reads(db) })
    await first.client.call("sources.configure", { accountId, containers: ["issues"], since: null })
    await caughtUp(first.testCore, db)
    // The second try comes a minute after the first, and the third five minutes after that.
    for (const waitMs of [60_000, 300_000]) {
      clock.advance(waitMs)
      await caughtUp(first.testCore, db)
    }
    const away = stands()
    await stopped(first.testCore)
    clock.advance(1_000)

    const second = await coreOver(tracker, clock, temp)
    await second.client.call("sources.setSecret", { accountId, slot: "token", value: TOKEN })
    await caughtUp(second, db)
    const started = stands()
    clock.advance(1_000)
    await second.client.call("sources.syncNow", { accountId })
    await caughtUp(second, db)

    const dueAfter = (ms: number) => [waiting("sync", `${accountId}:issues`, ms)]
    expect(away).toEqual({ runs: 3, reads: dueAfter(360_000 + 1_800_000) })
    // Tried once its secret was set, and again at "read now", the source was away a fourth and a fifth time in a row, and not a
    // first: each wait is the 30 minutes, counted from its try.
    expect(started).toEqual({ runs: 4, reads: dueAfter(361_000 + 1_800_000) })
    expect(stands()).toEqual({ runs: 5, reads: dueAfter(362_000 + 1_800_000) })
  })

  test("a core stopped while a read is under way records no failure, and the core that starts next goes on from the cursor", async () => {
    const tracker = trackerOf("issues")
    tracker.stream("issues").yields(...batchesOf(5), { pauseMs: 5_000 }, ...batchesOf(2, 6))
    const clock = clockAtStart()
    const temp = ownTempHome()
    const first = await withAccount(tracker, clock, temp)
    const { db, accountId } = first
    await first.client.call("sources.configure", { accountId, containers: ["issues"], since: null })
    // The run that follows the first five batches waits on its source.
    await until(first.testCore, () => asked(tracker).length === 2)

    await stopped(first.testCore)
    const left = { warnings: warnings(first.testCore), streams: listStreams(db, accountId), reads: reads(db) }
    clock.advance(1_000)
    const second = await coreOver(tracker, clock, temp)
    await caughtUp(second, db)
    await second.client.call("sources.setSecret", { accountId, slot: "token", value: TOKEN })
    await until(second, () => asked(tracker).length === 4)
    clock.advance(5_000)
    await caughtUp(second, db)

    expect(left).toEqual({
      warnings: [],
      streams: [{ stream: "issues", cursor: 5, windowEnd: sinceStart(0), lastOkAt: null, lastError: null, updatedAt: sinceStart(0) }],
      reads: []
    })
    // Handed the cursor 5 three times: the run that was called off, the one that found no secret, and the one that read on.
    expect(asked(tracker)).toEqual([
      ["issues", null],
      ["issues", 5],
      ["issues", 5],
      ["issues", 5]
    ])
    expect(storedObjects(db)).toEqual(Array.from({ length: 7 }, (_, index) => `issue-${index + 1}`))
    expect(listStreams(db, accountId)).toMatchObject([{ stream: "issues", cursor: 8, lastOkAt: sinceStart(6_000), lastError: null }])
    expect(warnings(second)).toEqual([])
  })

  test("a check that ends queues a stream that waits for one", async () => {
    const tracker = trackerOf("issues")
    tracker.stream("issues").yields({ fail: new ForbiddenError() }, [issue("a")])
    const clock = clockAtStart()
    const { testCore, client, db, accountId } = await withAccount(tracker, clock)
    await client.call("sources.configure", { accountId, containers: ["issues"], since: null })
    await caughtUp(testCore, db)
    const blocked = { streams: (await listed(client, accountId))?.streams, reads: reads(db) }
    clock.advance(1_000)

    await checked(client, accountId)
    await caughtUp(testCore, db)

    expect(blocked.streams).toMatchObject([{ stream: "issues", lastOkAt: null, lastError: "forbidden" }])
    expect(blocked.reads).toEqual([])
    expect((await listed(client, accountId))?.streams).toMatchObject([{ stream: "issues", lastOkAt: sinceStart(1_000), lastError: null }])
    expect(storedObjects(db)).toEqual(["a"])
    expect(reads(db)).toEqual([waiting("sync", `${accountId}:issues`, 61_000)])
  })

  test("a stream the queue gave up is read again after the account's next check", async () => {
    const tracker = trackerOf("issues")
    tracker.stream("issues").yields({ fail: new TypeError("made up"), times: 5 }, [issue("a")])
    const clock = clockAtStart()
    const { testCore, client, db, accountId } = await withAccount(tracker, clock)
    const key = `${accountId}:issues`
    await client.call("sources.configure", { accountId, containers: ["issues"], since: null })
    await caughtUp(testCore, db)
    const tries: unknown[] = []

    for (const waitMs of [30_000, 120_000, 480_000, 1_920_000]) {
      const waits = reads(db)
      clock.advance(waitMs - 1)
      await caughtUp(testCore, db)
      const nearly = asked(tracker).length
      clock.advance(1)
      await caughtUp(testCore, db)
      tries.push({ waits, asked: [nearly, asked(tracker).length] })
    }
    const givenUp = { reads: reads(db), streams: (await listed(client, accountId))?.streams }
    await checked(client, accountId)
    await caughtUp(testCore, db)

    const failed = (attempts: number, dueAfterMs: number) => [{ ...waiting("sync", key, dueAfterMs), attempts }]
    expect(tries).toEqual([
      { waits: failed(1, 30_000), asked: [1, 2] },
      { waits: failed(2, 150_000), asked: [2, 3] },
      { waits: failed(3, 630_000), asked: [3, 4] },
      { waits: failed(4, 2_550_000), asked: [4, 5] }
    ])
    const lost = { ...waiting("sync", key, 2_550_000), status: "failed", attempts: 5 }
    expect(givenUp.reads).toEqual([lost])
    expect(givenUp.streams).toMatchObject([{ stream: "issues", lastOkAt: null, lastError: "TypeError" }])
    // The job that was given up stays as it is, and the read the check asked for stands beside it, at its next poll.
    expect(reads(db)).toEqual([lost, waiting("sync", key, 2_550_000 + 60_000)])
    expect(storedObjects(db)).toEqual(["a"])
    expect((await listed(client, accountId))?.streams).toMatchObject([
      { stream: "issues", lastOkAt: sinceStart(2_550_000), lastError: null }
    ])
    testCore.platform.logger.assertNoContent(["made up"])
  })

  test("a refused credential stops the account's reads and is told once, and an accepted one has them go on from the cursor", async () => {
    const tracker = trackerOf("issues")
    tracker.stream("issues").yields([issue("a")])
    const clock = clockAtStart()
    const { testCore, client, db, accountId } = await withAccount(tracker, clock)
    await client.call("sources.configure", { accountId, containers: ["issues"], since: null })
    await caughtUp(testCore, db)
    tracker.stream("issues").yields({ fail: new AuthFailedError() }, [issue("b")])
    const told: string[][] = []
    client.on("sources.changed", ({ accountIds }) => void told.push(accountIds))

    clock.advance(60_000)
    await caughtUp(testCore, db)
    // A core answers a connection in order: by the answer that lists the account, the client has heard what the run told.
    const refused = { account: await listed(client, accountId), reads: reads(db), told: [...told], built: tracker.builds.length }
    await client.call("sources.syncNow", { accountId })
    await caughtUp(testCore, db)
    const whileRefused = { asked: asked(tracker), built: tracker.builds.length, reads: reads(db), told: [...told] }
    const accepted = checkEnded(client, accountId)
    const { offerId } = await client.call("sources.replaceCredential", { accountId, secrets: { token: OTHER_TOKEN } })
    const replaced = await accepted
    await caughtUp(testCore, db)

    expect(refused.account?.check).toEqual({
      at: sinceStart(60_000),
      error: null,
      answer: { problem: "auth_failed", missing: [], containers: [], expiresAt: null }
    })
    expect(refused.reads).toEqual([])
    expect(refused.told).toEqual([[accountId]])
    // "Read now" has the read taken, and it goes with no connector built: the source is asked nothing, and nobody is told.
    expect(whileRefused).toEqual({
      asked: [
        ["issues", null],
        ["issues", 1]
      ],
      built: refused.built,
      reads: [],
      told: [[accountId]]
    })
    expect(replaced.candidate).toEqual({ offerId, state: "accepted", problem: null })
    expect(replaced.check).toMatchObject({ at: sinceStart(60_000), error: null, answer: { problem: null } })
    expect(storedObjects(db)).toEqual(["a", "b"])
    expect(asked(tracker)).toEqual([
      ["issues", null],
      ["issues", 1],
      ["issues", 1]
    ])
  })

  test("a deletion the reads bring tells of the answers that lost what they said", async () => {
    const tracker = trackerOf("issues")
    tracker.stream("issues").yields([issue("a")])
    const clock = clockAtStart()
    const { testCore, client, db, accountId } = await withAccount(tracker, clock)
    await client.call("sources.configure", { accountId, containers: ["issues"], since: null })
    await caughtUp(testCore, db)
    insertAnswer(db, {
      id: "answer-of-a",
      meetingId: null,
      askedAt: sinceStart(0),
      trigger: "typed",
      question: "Who rotates the keys?",
      promptVersion: "made-up"
    })
    finishAnswer(db, "answer-of-a", {
      state: "cited",
      reason: null,
      text: "Theo Brandt rotates the keys [E1]",
      timings: { retrievalMs: 35, firstTextMs: 480, firstLineMs: 515, totalMs: 650 },
      citations: [],
      objects: [{ accountId, source: "linear", objectId: "a" }]
    })
    const answers = (): unknown[] => db.all("SELECT id, text FROM answer")
    const told: { answerIds: string[]; stored: unknown[] }[] = []
    client.on("answers.changed", ({ answerIds }) => void told.push({ answerIds, stored: answers() }))
    await client.subscribe(["answers.changed"])
    tracker.stream("issues").yields([removal("tombstone", issue("a"), at(1))])
    const before = answers()

    clock.advance(60_000)
    await caughtUp(testCore, db)
    // A core answers a connection in order: by this answer the client has heard what the read told.
    await client.call("health", {})

    const erased = [{ id: "answer-of-a", text: null }]
    expect(before).toEqual([{ id: "answer-of-a", text: "Theo Brandt rotates the keys [E1]" }])
    expect(told).toEqual([{ answerIds: ["answer-of-a"], stored: erased }])
    expect(answers()).toEqual(erased)
  })

  // The embedding provider is sent the title and text of chunks, and the job that sends stands behind the read that stores the
  // deletion: the item's chunk goes as that is stored, so nothing of it is left to send.
  test("an item whose deletion is read while its chunk waits for its vector is not sent to the embedding provider", async () => {
    const doomed = issue("a", { key: "OPS-7", title: "Zebrafinch quorum", text: "The zebrafinch quorum meets in the vault on Friday." })
    const tracker = trackerOf("issues")
    tracker.stream("issues").yields([issue("seed")])
    const clock = clockAtStart()
    const testCore = await ownTestCore({
      devMethods: true,
      clock,
      secrets: memorySecrets({ "openai.apiKey": "made-up-openai-key-0123456789" }),
      connectors: { ...CONNECTORS, fixture: tracker.entry }
    })
    const { client, providers } = testCore
    await client.subscribe(["sources.changed"])
    const db = ownConnection(testCore)
    const accountId = await checkedAccount(testCore)
    await client.call("sources.configure", { accountId, containers: ["issues"], since: null })
    await caughtUp(testCore, db)
    const embeddedAtFirst = (await client.call("health", {})).vectors
    const sent = (): string[] =>
      providers.openai.embedRequests
        .flatMap((request) => (request.purpose === "document" ? request.texts : []))
        .filter((text) => /zebrafinch|OPS-7/i.test(text))
    const cut = (): unknown[] => db.all("SELECT 1 FROM chunk WHERE text LIKE '%zebrafinch%'")
    const deleted = (): boolean => db.get("SELECT 1 FROM source_event WHERE object_id = 'a' AND op = 'tombstone'") !== undefined

    // A run of five batches, 10 ms apart, the first of them the item: the run that follows it at once brings the item's deletion.
    tracker
      .stream("issues")
      .yields([doomed], ...batchesOf(4).flatMap((batch) => [{ pauseMs: 10 }, batch]))
      .yields([removal("tombstone", doomed, at(30))])
    clock.advance(60_000)
    for (let batch = 2; batch <= 5; batch++) {
      await until(testCore, () => storedObjects(db).length === batch)
      await settled(testCore, 2)
      clock.advance(10)
    }
    await until(testCore, () => cut().length === 1)
    const whenCut = { sent: sent(), deleted: deleted() }
    await until(testCore, deleted)
    const whenDeleted = { sent: sent(), cut: cut().length }
    await caughtUp(testCore, db)

    expect(embeddedAtFirst).toEqual({ embedded: 1, waiting: 0 })
    // The item was cut before its deletion was stored, and nothing of it had been sent yet.
    expect(whenCut).toEqual({ sent: [], deleted: false })
    // Its chunk went as the deletion was stored, with the item's unit still to be cut again.
    expect(whenDeleted).toEqual({ sent: [], cut: 0 })
    expect(cut()).toEqual([])
    expect(sent()).toEqual([])
    // What was read beside it is sent as ever: the seed, and the four other items of the run.
    expect(providers.openai.embedRequests.flatMap((request) => (request.purpose === "document" ? request.texts : []))).toHaveLength(5)
    expect((await client.call("health", {})).vectors).toEqual({ embedded: 5, waiting: 0 })
  })

  // A comment's chunk is titled after the item the comment was made on: it names the item, and goes with it. So does the comment,
  // out of sight: what is sent of it is a version from after the deletion, which a later poll reads.
  test("a comment on an item whose deletion is read while the comment's chunk waits for its vector goes with it unsent, and a later version is sent under no name of the item", async () => {
    const doomed = issue("a", { key: "OPS-7", title: "Zebrafinch quorum", text: "The zebrafinch quorum meets in the vault on Friday." })
    const note = comment("c", { parentId: "a", text: "The staging keys are done." })
    const edited = comment("c", { parentId: "a", text: "The staging keys are done and checked." }, { occurredAt: at(31) })
    const tracker = trackerOf("issues")
    tracker.stream("issues").yields([issue("seed")])
    const clock = clockAtStart()
    const testCore = await ownTestCore({
      devMethods: true,
      clock,
      secrets: memorySecrets({ "openai.apiKey": "made-up-openai-key-0123456789" }),
      connectors: { ...CONNECTORS, fixture: tracker.entry }
    })
    const { client, providers } = testCore
    await client.subscribe(["sources.changed"])
    const db = ownConnection(testCore)
    const accountId = await checkedAccount(testCore)
    await client.call("sources.configure", { accountId, containers: ["issues"], since: null })
    await caughtUp(testCore, db)
    const sent = (): string[] => providers.openai.embedRequests.flatMap((request) => (request.purpose === "document" ? request.texts : []))
    const titled = (): string[] =>
      db.all<{ title: string }>("SELECT title FROM chunk WHERE title LIKE '%Zebrafinch%' ORDER BY title").map((chunk) => chunk.title)
    const deleted = (): boolean => db.get("SELECT 1 FROM source_event WHERE object_id = 'a' AND op = 'tombstone'") !== undefined

    // A run of five batches, 10 ms apart, the first of them the item and the comment: the run that follows brings the item's deletion.
    tracker
      .stream("issues")
      .yields([doomed, note], ...batchesOf(4).flatMap((batch) => [{ pauseMs: 10 }, batch]))
      .yields([removal("tombstone", doomed, at(30))])
    clock.advance(60_000)
    for (let batch = 2; batch <= 5; batch++) {
      await until(testCore, () => storedObjects(db).length === batch + 1)
      await settled(testCore, 2)
      clock.advance(10)
    }
    await until(testCore, () => titled().length === 2)
    const whenCut = { sent: sent().filter((text) => /zebrafinch/i.test(text)), titled: titled(), deleted: deleted() }
    await until(testCore, deleted)
    const whenDeleted = { sent: sent().filter((text) => /zebrafinch/i.test(text)), titled: titled() }
    await caughtUp(testCore, db)
    const beforeTheEdit = sent()
    // The next poll, a minute after the run that brought the deletion, brings the comment's edit.
    tracker.stream("issues").yields([edited])
    clock.advance(60_000)
    await until(testCore, () => db.get("SELECT 1 FROM source_event WHERE object_id = 'c' AND source_version = ?", at(31)) !== undefined)
    await caughtUp(testCore, db)

    // Both chunks were cut before the deletion was stored, the comment's under the item's key and title, and neither had been sent.
    expect(whenCut).toEqual({ sent: [], titled: ["Comment on OPS-7 Zebrafinch quorum", "OPS-7 Zebrafinch quorum"], deleted: false })
    // Both went as the deletion was stored, with the comment's unit still to be cut again.
    expect(whenDeleted).toEqual({ sent: [], titled: [] })
    expect(titled()).toEqual([])
    expect(sent().filter((text) => /zebrafinch|OPS-7/i.test(text))).toEqual([])
    // Cut again, the comment stays out of sight with the item: the seed and the four other items of the run were sent, and no more.
    expect(beforeTheEdit).toHaveLength(5)
    // The comment as it was is never sent; its edit is, once it is cut.
    expect(sent().filter((text) => text.includes("The staging keys are done"))).toEqual([
      "Comment\nPriya Raman (2026-10-10 09:00): The staging keys are done and checked."
    ])
    expect(sent()).toHaveLength(6)
    expect((await client.call("health", {})).vectors).toEqual({ embedded: 6, waiting: 0 })
  })

  test("the list says how a stream that was read stands", async () => {
    const tracker = trackerOf("issues")
    tracker.stream("issues").yields(...batchesOf(12))
    const clock = clockAtStart()
    const { testCore, client, db, accountId } = await withAccount(tracker, clock)
    const streams = async (): Promise<unknown> => (await listed(client, accountId))?.streams

    await client.call("sources.configure", { accountId, containers: ["issues"], since: null })
    await caughtUp(testCore, db)
    const read = await streams()
    clock.advance(59_999)
    await caughtUp(testCore, db)
    const nearly = await streams()
    clock.advance(1)
    await caughtUp(testCore, db)

    const atItsEnd = { stream: "issues", lastOkAt: sinceStart(0), lastError: null, lagMs: 0, limitedUntil: null, setAside: 0 }
    expect(read).toEqual([{ ...atItsEnd, nextRunAt: sinceStart(60_000) }])
    // 1 ms before its poll the stream was read 59,999 ms ago. At the poll it is read again, and stands a minute further.
    expect(nearly).toEqual([{ ...atItsEnd, lagMs: 59_999, nextRunAt: sinceStart(60_000) }])
    expect(await streams()).toEqual([{ ...atItsEnd, lastOkAt: sinceStart(60_000), nextRunAt: sinceStart(120_000) }])
  })

  test("the list says until when an account is limited, and when its read is next due", async () => {
    const tracker = trackerOf("issues")
    const retryAt = START + HOUR + 600_000
    tracker.stream("issues").yields(...batchesOf(7), { fail: new RateLimitedError(retryAt, "requests") }, ...batchesOf(1, 8))
    const clock = clockAtStart()
    const { testCore, client, db, accountId } = await withAccount(tracker, clock)
    const streams = async (): Promise<unknown> => (await listed(client, accountId))?.streams

    await client.call("sources.configure", { accountId, containers: ["issues"], since: null })
    await caughtUp(testCore, db)
    const limited = await streams()
    clock.advance(599_999)
    await caughtUp(testCore, db)
    const nearly = await streams()
    clock.advance(1)
    await caughtUp(testCore, db)

    const held = { stream: "issues", lastOkAt: null, lastError: null, lagMs: null, setAside: 0 }
    // Seven batches are stored and the stream's end is still to come: until the limit's time nothing is asked, and at it the read goes on.
    expect(limited).toEqual([{ ...held, nextRunAt: sinceStart(600_000), limitedUntil: sinceStart(600_000) }])
    expect(nearly).toEqual(limited)
    expect(await streams()).toEqual([
      { ...held, lastOkAt: sinceStart(600_000), lagMs: 0, nextRunAt: sinceStart(660_000), limitedUntil: null }
    ])
  })

  test("a stream whose error waits for a check lists no next run", async () => {
    const tracker = trackerOf("issues")
    tracker.stream("issues").yields({ fail: new ForbiddenError() })
    const clock = clockAtStart()
    const { testCore, client, db, accountId } = await withAccount(tracker, clock)

    await client.call("sources.configure", { accountId, containers: ["issues"], since: null })
    await caughtUp(testCore, db)

    expect((await listed(client, accountId))?.streams).toEqual([
      { stream: "issues", lastOkAt: null, lastError: "forbidden", lagMs: null, nextRunAt: null, limitedUntil: null, setAside: 0 }
    ])
  })
})

describe("a core whose account is paused, removed, set up anew or offered a credential while it reads", () => {
  test("a pause ends a read that is under way, with no failure, and a resume goes on from the cursor", async () => {
    const tracker = trackerOf("issues")
    tracker.stream("issues").yields([issue("a")], { pauseMs: 5_000 }, [issue("b")])
    const { testCore, client, db, accountId, clock } = await midRead(tracker)

    await client.call("sources.pause", { accountId })
    const atThePause = await failuresOf(testCore, accountId)
    clock.advance(5_000)
    await caughtUp(testCore, db)
    const atRest = { account: await listed(client, accountId), reads: reads(db), stored: storedObjects(db), asked: asked(tracker) }
    await client.call("sources.resume", { accountId })
    await waitingOnItsSource(testCore, db, tracker, { reads: 2, events: 1 })
    clock.advance(5_000)
    await caughtUp(testCore, db)

    const none = { jobs: [], errors: [["issues", null]] }
    expect(atThePause).toEqual(none)
    // The 5,000 ms the source would have taken have passed: nothing more was stored, and nothing asks for the stream.
    expect(atRest.account).toMatchObject({ status: "paused", events: 1, failures: 0 })
    expect(atRest).toMatchObject({ reads: [], stored: ["a"], asked: [["issues", null]] })
    expect(storedObjects(db)).toEqual(["a", "b"])
    expect(asked(tracker)).toEqual([
      ["issues", null],
      ["issues", 1]
    ])
    expect(await failuresOf(testCore, accountId)).toEqual(none)
  })

  test("a removal ends a read that is under way, and the account goes", async () => {
    const tracker = trackerOf("issues")
    tracker.stream("issues").yields([issue("a")], { pauseMs: 5_000 }, [issue("b")])
    const { testCore, client, db, accountId, clock } = await midRead(tracker)

    await client.call("sources.remove", { accountId })
    const atTheRemoval = failedJobs(testCore)
    await caughtUp(testCore, db)

    expect(atTheRemoval).toEqual([])
    expect(db.all("SELECT id FROM source_account")).toEqual([])
    expect(storedObjects(db)).toEqual([])
    // Every removal leaves the job that empties the database's log file of what went: no job of the account is left.
    expect(jobs(db)).toEqual([{ kind: "truncate-log", key: "truncate-log", status: "pending", attempts: 0, runAt: sinceStart(2_000) }])
    expect(failedJobs(testCore)).toEqual([])
    // The source was asked once, and that read was called off: no time passed while the account went.
    expect(tracker.calls.flatMap((call) => (call.method === "sync" ? [call.signal.aborted] : []))).toEqual([true])
    expect(clock.now()).toBe(START + HOUR)
  })

  test("an offered credential ends a read that is under way; its check runs before the other reads, and the streams are queued again", async () => {
    const tracker = trackerOf("issues", "comments")
    tracker.stream("issues").yields([issue("a")], { pauseMs: 5_000 }, [issue("b")])
    tracker.stream("comments").yields([comment("c")])
    const { testCore, client, db, accountId, clock } = await midRead(tracker, ["issues", "comments"])
    // The read of the comments has waited since the account was set up: by its time alone it would go before a check asked for now.
    clock.advance(1)
    const before = tracker.calls.length
    const accepted = checkEnded(client, accountId)

    const { offerId } = await client.call("sources.replaceCredential", { accountId, secrets: { token: OTHER_TOKEN } })
    const atTheOffer = await failuresOf(testCore, accountId)
    await waitingOnItsSource(testCore, db, tracker, { reads: 3, events: 2 })
    const replaced = await accepted
    const sinceTheOffer = tracker.calls.slice(before).map((call) => (call.method === "sync" ? `sync ${call.stream}` : call.method))
    clock.advance(5_000)
    await caughtUp(testCore, db)

    const none = {
      jobs: [],
      errors: [
        ["issues", null],
        ["comments", null]
      ]
    }
    expect(atTheOffer).toEqual(none)
    expect(sinceTheOffer).toEqual(["check", "sync comments", "sync issues"])
    expect(replaced.candidate).toEqual({ offerId, state: "accepted", problem: null })
    expect(storedObjects(db)).toEqual(["a", "c", "b"])
    // The read that was called off went on from where it had come to.
    expect(asked(tracker)).toEqual([
      ["issues", null],
      ["comments", null],
      ["issues", 1]
    ])
    expect(await failuresOf(testCore, accountId)).toEqual(none)
  })

  test("choosing again from an earlier time ends a read that is under way, and the stream is read from its start, marked reconcile", async () => {
    const tracker = trackerOf("issues", "comments")
    tracker.stream("issues").yields([issue("a")], { pauseMs: 5_000 }, [issue("b")])
    const { testCore, client, db, accountId, clock } = await midRead(tracker, ["issues", "comments"], JUNE)
    const none = { jobs: [], errors: [["issues", null]] }

    await client.call("sources.configure", { accountId, containers: ["issues"], since: null })
    // Looked at before the stream is read anew: a read that was called off and failed would be tried again half a minute on.
    expect(await failuresOf(testCore, accountId)).toEqual(none)
    await waitingOnItsSource(testCore, db, tracker, { reads: 2, events: 1 })
    clock.advance(5_000)
    await caughtUp(testCore, db)

    // Handed no cursor both times: the read that was called off began at the start, and so does the one that takes its place.
    expect(asked(tracker)).toEqual([
      ["issues", null],
      ["issues", null]
    ])
    // What the log held already stays as it was read, and what the read from the start brings is marked.
    expect(db.all("SELECT object_id AS objectId, via FROM source_event ORDER BY seq")).toEqual([
      { objectId: "a", via: "poll" },
      { objectId: "b", via: "reconcile" }
    ])
    // The comments are read no more, and were never asked for: their read went with the choice.
    expect(reads(db)).toEqual([waiting("sync", `${accountId}:issues`, 65_000)])
    expect(await failuresOf(testCore, accountId)).toEqual(none)
  })

  test("a removal's steps are taken before the reads and cuts that are due", async () => {
    const tracker = trackerOf("issues", "backlog")
    tracker.stream("issues").yields(["a", "b", "c", "d", "e", "f"].map((id) => issue(id)))
    tracker.stream("backlog").yields(...batchesOf(40))
    const { testCore, client, db, accountId: first } = await withAccount(tracker, clockAtStart())
    await client.call("sources.configure", { accountId: first, containers: ["issues"], since: null })
    await caughtUp(testCore, db)
    const held = await listed(client, first)
    const second = await checkedAccount(testCore)
    const chunks = (): number => db.all("SELECT 1 FROM chunk").length
    await client.call("sources.configure", { accountId: second, containers: ["backlog"], since: null })

    await client.call("sources.remove", { accountId: first })
    const askedAtTheRemoval = asked(tracker).length
    await until(testCore, () => db.get("SELECT 1 FROM source_account WHERE id = ?", first) === undefined)
    const whenGone = { asked: asked(tracker).length - askedAtTheRemoval, stored: storedObjects(db), chunks: chunks() }
    await caughtUp(testCore, db)

    expect(held).toMatchObject({ events: 6, chunks: 6 })
    // The run of the second account's read that was under way stored its five batches. Then every step of the removal was
    // taken, before a further run of that read and before any of the cuts its batches had queued.
    expect(whenGone).toEqual({ asked: 0, stored: ["issue-1", "issue-2", "issue-3", "issue-4", "issue-5"], chunks: 0 })
    expect(storedObjects(db)).toEqual(Array.from({ length: 40 }, (_, index) => `issue-${index + 1}`))
    expect(chunks()).toBe(40)
  })
})

describe("a core that reads again by id what a read could not read", () => {
  test("an item a read set aside is read again by id 600,000 ms later, and the list counts it until then", async () => {
    const tracker = trackerOf("issues")
    const { testCore, client, db, accountId, clock } = await withOneSetAside(tracker)
    const setAside = await listed(client, accountId)
    clock.advance(599_999)
    await caughtUp(testCore, db)
    const nearly = { fetched: fetched(tracker), account: await listed(client, accountId) }
    clock.advance(1)
    await caughtUp(testCore, db)

    const counted = { events: 1, failures: 1, streams: [{ stream: "issues", setAside: 1 }] }
    expect(setAside).toMatchObject(counted)
    expect(nearly).toMatchObject({ fetched: [], account: counted })
    expect(fetched(tracker)).toEqual([["b"]])
    expect(await listed(client, accountId)).toMatchObject({ events: 2, failures: 0, streams: [{ stream: "issues", setAside: 0 }] })
    expect(storedObjects(db)).toEqual(["a", "b"])
    expect(rereads(db)).toEqual([])
  })

  test("a core that is handed its secret reads again by id what fell due while it held none", async () => {
    const tracker = trackerOf("issues")
    const temp = ownTempHome()
    const first = await withOneSetAside(tracker, temp)
    const { db, accountId, clock } = first
    await stopped(first.testCore)
    const left = rereads(db)
    clock.advance(600_000)

    const second = await coreOver(tracker, clock, temp)
    await caughtUp(second, db)
    const withNoSecret = { fetched: fetched(tracker), stored: storedObjects(db), rereads: rereads(db), outcomes: rereadOutcomes(second) }
    const listedWithNoSecret = await listed(second.client, accountId)
    await second.client.call("sources.setSecret", { accountId, slot: "token", value: TOKEN })
    await caughtUp(second, db)

    expect(left).toEqual([waiting("refetch", `${accountId}:issues`, 600_000)])
    // The re-read the start asked for was taken and went: the tracker's connector was called, and asked for a secret nobody holds.
    expect(withNoSecret).toEqual({ fetched: [["b"]], stored: ["a"], rereads: [], outcomes: ["secret_not_held"] })
    expect(listedWithNoSecret).toMatchObject({ failures: 1, streams: [{ stream: "issues", setAside: 1 }] })
    expect(fetched(tracker)).toEqual([["b"], ["b"]])
    expect(storedObjects(db)).toEqual(["a", "b"])
    expect(rereadOutcomes(second)).toEqual(["secret_not_held", "read"])
    expect(await listed(second.client, accountId)).toMatchObject({ failures: 0, streams: [{ stream: "issues", setAside: 0 }] })
  })

  test("choosing what to read again while a read by id is under way calls it off, and the item is asked for again", async () => {
    const tracker = trackerOf("issues")
    tracker.stream("issues").fetches({ pauseMs: 5_000 })
    const { testCore, client, db, accountId, clock } = await withOneSetAside(tracker)
    clock.advance(600_000)
    // The read by id waits on its source, and holds the core's one worker until the clock moves or something calls it off.
    await until(testCore, () => fetched(tracker).length === 1)
    await settled(testCore, 1)

    await client.call("sources.configure", { accountId, containers: ["issues"], since: null })
    await until(testCore, () => fetched(tracker).length === 2)
    await settled(testCore, 1)
    clock.advance(5_000)
    await caughtUp(testCore, db)

    expect(fetched(tracker)).toEqual([["b"], ["b"]])
    expect(rereadOutcomes(testCore)).toEqual(["stopped", "read"])
    expect(failedJobs(testCore)).toEqual([])
    expect(await listed(client, accountId)).toMatchObject({ events: 2, failures: 0, streams: [{ stream: "issues", setAside: 0 }] })
  })

  test("removing the account takes its re-read out of the queue", async () => {
    const tracker = trackerOf("issues")
    const { testCore, client, db, accountId, clock } = await withOneSetAside(tracker)
    const before = rereads(db)

    await client.call("sources.remove", { accountId })
    const atTheRemoval = rereads(db)
    await caughtUp(testCore, db)
    clock.advance(600_000)
    await caughtUp(testCore, db)

    expect(before).toEqual([waiting("refetch", `${accountId}:issues`, 600_000)])
    expect(atTheRemoval).toEqual([])
    expect(db.all("SELECT id FROM source_account")).toEqual([])
    expect(fetched(tracker)).toEqual([])
    expect(failedJobs(testCore)).toEqual([])
  })

  test("a pause takes the re-read out of the queue, and a resume asks for it again", async () => {
    const tracker = trackerOf("issues")
    const { testCore, client, db, accountId, clock } = await withOneSetAside(tracker)

    await client.call("sources.pause", { accountId })
    const paused = rereads(db)
    clock.advance(1_000)
    await client.call("sources.resume", { accountId })
    await caughtUp(testCore, db)
    const resumed = rereads(db)
    clock.advance(599_000)
    await caughtUp(testCore, db)

    expect(paused).toEqual([])
    // Asked for at once by the resume, it found nothing due yet, and waits for the item's time.
    expect(resumed).toEqual([waiting("refetch", `${accountId}:issues`, 600_000)])
    expect(fetched(tracker)).toEqual([["b"]])
    expect(storedObjects(db)).toEqual(["a", "b"])
  })
})

describe("a core that is told the Mac woke", () => {
  test("a wake has every stream read again at once, and leaves a check where it is", async () => {
    const tracker = trackerOf("issues", "comments")
    const clock = clockAtStart()
    const { testCore, client, db, accountId } = await withAccount(tracker, clock)
    await client.call("sources.configure", { accountId, containers: ["issues", "comments"], since: null })
    await caughtUp(testCore, db)
    const read = { asked: asked(tracker).length, jobs: jobs(db) }
    clock.advance(10_000)

    await client.call("system.resumed", {})
    await caughtUp(testCore, db)

    const check = waiting("check", accountId, 86_400_000)
    const polledFrom = (ms: number) => [
      waiting("sync", `${accountId}:comments`, ms + 60_000),
      waiting("sync", `${accountId}:issues`, ms + 60_000)
    ]
    expect(read).toEqual({ asked: 2, jobs: [check, ...polledFrom(0)] })
    // Each stream was asked for 50,000 ms before its poll, and stands a poll on from that read. Nobody asked for a check.
    expect(asked(tracker).slice(2).sort()).toEqual([
      ["comments", null],
      ["issues", null]
    ])
    expect(jobs(db)).toEqual([check, ...polledFrom(10_000)])
    expect(checksAsked(tracker)).toBe(1)
  })

  test("a wake starts the unavailable waits again: a stream that waits out its 30 minutes is tried at once, and again 60,000 ms on", async () => {
    const tracker = trackerOf("issues")
    tracker.stream("issues").yields({ fail: new UnavailableError(), times: 4 }, [issue("a")])
    const clock = clockAtStart()
    const { testCore, client, db, accountId } = await withAccount(tracker, clock)
    const stands = async () => ({
      asked: asked(tracker).length,
      stream: (await listed(client, accountId))?.streams[0],
      runs: db.get<{ runs: number }>("SELECT unavailable_runs AS runs FROM sync_stream")?.runs
    })
    await client.call("sources.configure", { accountId, containers: ["issues"], since: null })
    await caughtUp(testCore, db)
    // The second try comes a minute after the first, and the third five minutes after that.
    for (const waitMs of [60_000, 300_000]) {
      clock.advance(waitMs)
      await caughtUp(testCore, db)
    }
    const away = await stands()
    clock.advance(10_000)

    await client.call("system.resumed", {})
    await caughtUp(testCore, db)
    const woken = await stands()
    clock.advance(59_999)
    await caughtUp(testCore, db)
    const nearly = asked(tracker).length
    clock.advance(1)
    await caughtUp(testCore, db)

    const unread = { stream: "issues", lastOkAt: null, lastError: "unavailable", lagMs: null, limitedUntil: null, setAside: 0 }
    expect(away).toEqual({ asked: 3, stream: { ...unread, nextRunAt: sinceStart(360_000 + 1_800_000) }, runs: 3 })
    // Tried 10,000 ms into its wait of 30 minutes, the source was away once more: that is a first failure, tried again a minute on.
    expect(woken).toEqual({ asked: 4, stream: { ...unread, nextRunAt: sinceStart(370_000 + 60_000) }, runs: 1 })
    expect([nearly, asked(tracker).length]).toEqual([4, 5])
    expect(await stands()).toEqual({
      asked: 5,
      stream: { ...unread, lastOkAt: sinceStart(430_000), lastError: null, lagMs: 0, nextRunAt: sinceStart(490_000) },
      runs: 0
    })
  })

  test("a wake leaves a limit standing: the read it asks for goes back to the limit's time, and the source is asked nothing 1 ms before it", async () => {
    const tracker = trackerOf("issues")
    const retryAt = START + HOUR + 600_000
    tracker.stream("issues").yields(...batchesOf(2), { fail: new RateLimitedError(retryAt, "requests") }, ...batchesOf(1, 3))
    const clock = clockAtStart()
    const { testCore, client, db, accountId } = await withAccount(tracker, clock)
    const stands = () => ({
      limits: db.all("SELECT resource, limited_until AS limitedUntil FROM sync_limit"),
      asked: asked(tracker),
      built: tracker.builds.length,
      reads: reads(db)
    })
    await client.call("sources.configure", { accountId, containers: ["issues"], since: null })
    await caughtUp(testCore, db)
    const limited = stands()
    clock.advance(10_000)

    await client.call("system.resumed", {})
    await caughtUp(testCore, db)
    const woken = stands()
    clock.advance(600_000 - 10_000 - 1)
    await caughtUp(testCore, db)
    const nearly = stands()
    clock.advance(1)
    await caughtUp(testCore, db)

    expect(limited).toMatchObject({
      limits: [{ resource: "requests", limitedUntil: sinceStart(600_000) }],
      asked: [["issues", null]],
      reads: [waiting("sync", `${accountId}:issues`, 600_000)]
    })
    // The read the wake asked for was due at once and went back to the limit's time, with no connector built to ask the source.
    expect([woken, nearly]).toEqual([limited, limited])
    expect(asked(tracker).slice(1)).toEqual([["issues", 2]])
    expect(stands().limits).toEqual([])
    expect(storedObjects(db)).toEqual(["issue-1", "issue-2", "issue-3"])
  })

  test("a refused credential is not tried at a wake", async () => {
    const tracker = trackerOf("issues")
    tracker.stream("issues").yields([issue("a")])
    const clock = clockAtStart()
    const { testCore, client, db, accountId } = await withAccount(tracker, clock)
    await client.call("sources.configure", { accountId, containers: ["issues"], since: null })
    await caughtUp(testCore, db)
    tracker.stream("issues").yields({ fail: new AuthFailedError() }, [issue("b")])
    clock.advance(60_000)
    await caughtUp(testCore, db)
    const problem = (await listed(client, accountId))?.check?.answer?.problem
    const refused = { asked: asked(tracker), built: tracker.builds.length, reads: reads(db) }
    clock.advance(10_000)

    await client.call("system.resumed", {})
    await caughtUp(testCore, db)

    expect(problem).toBe("auth_failed")
    expect(refused).toMatchObject({
      asked: [
        ["issues", null],
        ["issues", 1]
      ],
      reads: []
    })
    // The read the wake asked for was taken and went, with no connector built: the source was asked nothing more.
    expect({ asked: asked(tracker), built: tracker.builds.length, reads: reads(db) }).toEqual(refused)
    expect(storedObjects(db)).toEqual(["a"])
  })

  test.each<[string, Error, number | null]>([
    ["cursor_expired", new CursorExpiredError(), null],
    ["forbidden", new ForbiddenError(), 1]
  ])("a wake has a stream read once more that shows %s, though no check came between", async (code, fail, from) => {
    const tracker = trackerOf("issues")
    tracker.stream("issues").yields([issue("a")], { fail, times: 2 }, [issue("b")])
    const clock = clockAtStart()
    const { testCore, client, db, accountId } = await withAccount(tracker, clock)
    const stands = async () => ({
      asked: asked(tracker),
      stream: (await listed(client, accountId))?.streams[0],
      checks: checksAsked(tracker)
    })
    await client.call("sources.configure", { accountId, containers: ["issues"], since: null })
    await caughtUp(testCore, db)
    const left = await stands()
    clock.advance(10_000)

    await client.call("system.resumed", {})
    await caughtUp(testCore, db)
    const leftAgain = await stands()
    clock.advance(10_000)
    await client.call("system.resumed", {})
    await caughtUp(testCore, db)

    const first = ["issues", null]
    const again = ["issues", from]
    const unread = { stream: "issues", lastOkAt: null, lastError: code, lagMs: null, nextRunAt: null, limitedUntil: null, setAside: 0 }
    expect(left).toEqual({ asked: [first], stream: unread, checks: 1 })
    // The run that ended so asked for no next one, and no check queued the stream: the wake alone had it read, from its
    // start where the cursor had expired and from its cursor otherwise.
    expect(leftAgain).toEqual({ asked: [first, again], stream: unread, checks: 1 })
    expect(await stands()).toEqual({
      asked: [first, again, again],
      stream: { ...unread, lastOkAt: sinceStart(20_000), lastError: null, lagMs: 0, nextRunAt: sinceStart(80_000) },
      checks: 1
    })
    expect(storedObjects(db)).toEqual(["a", "b"])
  })

  test("changes nothing on a core that reads no source", async () => {
    const clock = clockAtStart()
    const testCore = await ownTestCore({ devMethods: true, clock })
    const { client } = testCore
    const db = ownConnection(testCore)
    const seeded = await client.call("dev.seed", { path: SMALL_WORKSPACE })
    await caughtUp(testCore, db)
    const held = async () => ({
      accounts: (await client.call("sources.list", {})).accounts,
      streams: db.all("SELECT * FROM sync_stream ORDER BY account_id, stream"),
      jobs: jobs(db)
    })
    const before = await held()
    clock.advance(10_000)

    expect(await client.call("system.resumed", {})).toEqual({})
    await settled(testCore)

    expect(before.streams).toHaveLength(seeded.streams)
    expect(await held()).toEqual(before)
    expect(warnings(testCore)).toEqual([])
  })
})

describe("a core that reads its accounts while a meeting is held", () => {
  /** A core with a checked account of a tracker that offers two streams, neither of which is read yet. */
  async function beforeTwoReads() {
    const tracker = trackerOf("issues", "comments")
    const clock = clockAtStart()
    const account = await withAccount(tracker, clock)
    const readBoth = () =>
      account.client.call("sources.configure", { accountId: account.accountId, containers: ["issues", "comments"], since: null })
    return { ...account, tracker, clock, readBoth }
  }

  test("while a meeting is live the second of two reads waits 200 ms, and a wake at 100 ms does not end the wait", async () => {
    const { testCore, client, tracker, clock, readBoth } = await beforeTwoReads()
    await client.call("session.start", { source: "transcript" })
    const session = await client.call("session.get", {})

    await readBoth()
    await settled(testCore)
    const atOnce = asked(tracker).length
    clock.advance(100)
    await client.call("system.resumed", {})
    await settled(testCore)
    const atTheWake = asked(tracker).length
    clock.advance(99)
    await settled(testCore)
    const nearly = asked(tracker).length
    clock.advance(1)
    await settled(testCore)

    expect(session.state).toBe("live")
    expect([atOnce, atTheWake, nearly, asked(tracker).length]).toEqual([1, 1, 1, 2])
  })

  // By its time alone the emptying would stand behind the sixty cuts, which are older: at 200 ms a job, 12,300 ms after the erasure.
  test("while a meeting is live the log file is emptied 2,000 ms after an erasure and the rest that is then under way, before sixty cuts that are due, and no second time while they run", async () => {
    const tracker = trackerOf("issues")
    tracker.stream("issues").yields([issue("a")])
    const clock = clockAtStart()
    const { testCore, client, db, accountId } = await withAccount(tracker, clock)
    await client.call("sources.configure", { accountId, containers: ["issues"], since: null })
    await caughtUp(testCore, db)
    await client.call("session.start", { source: "transcript" })
    const session = await client.call("session.get", {})
    // The source keeps the run 100 ms past the batch that erases: the rests then begin and end 100 ms off the emptying's time.
    tracker.stream("issues").yields([...batchesOf(59).flat(), removal("tombstone", issue("a"), at(30))], { pauseMs: 100 })
    const standing = () => ({
      emptying: db.get("SELECT run_at AS runAt, attempts FROM job WHERE kind = 'truncate-log'"),
      cuts: db.all("SELECT 1 FROM job WHERE kind = 'derive'").length
    })

    clock.advance(60_000)
    await until(testCore, () => standing().emptying !== undefined)
    await settled(testCore, 1)
    const whenStored = standing()
    clock.advance(100)
    // A cut at 300 ms after the erasure and every 200 ms from then on: the ninth at 1,900 ms, whose rest lasts until 2,100 ms.
    for (let cut = 0; cut < 9; cut++) {
      await settled(testCore)
      clock.advance(200)
    }
    await settled(testCore)
    clock.advance(100)
    await settled(testCore)
    const atItsTime = standing()
    clock.advance(99)
    await settled(testCore)
    const nearly = standing()
    clock.advance(1)
    await settled(testCore)
    const taken = standing()
    // The cuts that are left, one for each rest of 200 ms, and how often the job is found queued again on the way.
    let queuedAgain = 0
    for (let rests = 0; standing().cuts > 0; rests++) {
      if (rests === 100) throw new Error("the cuts the test waits for were not all taken")
      clock.advance(200)
      await settled(testCore)
      if (standing().emptying !== undefined) queuedAgain += 1
    }
    const done = { ...standing(), queuedAgain, at: isoTime(clock.now()) }

    expect(session.state).toBe("live")
    const notYet = { emptying: { runAt: sinceStart(60_000 + 2_000), attempts: 0 }, cuts: 51 }
    expect([whenStored, atItsTime, nearly]).toEqual([{ ...notYet, cuts: 60 }, notYet, notYet])
    // Taken at 2,100 ms, and no cut with it: no row of it is left, though fifty-one cuts are still owed.
    expect(taken).toEqual({ emptying: undefined, cuts: 51 })
    // It ran once: the cuts go on after its one rest, the last of the sixty 12,300 ms after the erasure, and none asks for it again.
    expect(done).toEqual({ emptying: undefined, cuts: 0, queuedAgain: 0, at: sinceStart(60_000 + 12_300) })
  })

  test("while a meeting is paused the second of two reads follows at once", async () => {
    const { testCore, client, tracker, clock, readBoth } = await beforeTwoReads()
    await client.call("session.start", { source: "transcript" })
    await client.call("session.pause", {})
    const session = await client.call("session.get", {})

    await readBoth()
    await settled(testCore)

    expect(session.state).toBe("paused")
    expect(asked(tracker)).toHaveLength(2)
    expect(clock.now()).toBe(START + HOUR)
  })

  test("with no meeting in session the second read follows at once", async () => {
    const { testCore, client, tracker, clock, readBoth } = await beforeTwoReads()
    const session = await client.call("session.get", {})

    await readBoth()
    await settled(testCore)

    expect(session.state).toBe("idle")
    expect(asked(tracker)).toHaveLength(2)
    expect(clock.now()).toBe(START + HOUR)
  })
})

describe("a core that reads of a removal while a meeting is live, behind twenty cuts that are due", () => {
  // How a read says an item is gone, with what is stored for it.
  const REMOVALS = [
    ["deleted", "tombstone"],
    ["absent", "absent"]
  ] as const
  const BACKLOG = 20
  const USED = { inputTokens: 1_000, outputTokens: 50 }
  const QUESTION = "Is the wombat staging done?"
  const DOOMED = issue("a", { key: "OPS-7", title: "Zebrafinch quorum", text: "The zebrafinch quorum meets in the vault on Friday." })
  const NOTE = comment("c", { parentId: "a", text: "Wombat staging is done." })
  // An edit of the comment after the item's removal at minute 30, which a deletion took the comment out of sight with: it is live again.
  const EDITED = comment("c", { parentId: "a", text: "Wombat staging is done and checked." }, { occurredAt: at(31) })
  // A thread the tracker holds itself, so that one read brings its first message's removal behind twenty new issues. It is
  // cut in three chunks: each of the later two holds one long reply, under a title that opens as the first message does.
  const ROOT = message("m-root", { text: "Zebrafinch quorum meets in the vault.", createdAt: at(1) }, { source: "linear" })
  const REPLIES = [1, 2, 3].map((reply) => {
    const text = Array.from({ length: 150 }, () => `reply${reply}`).join(" ")
    return message(`m-reply-${reply}`, { text, createdAt: at(1 + reply), parentId: "m-root" }, { source: "linear" })
  })

  /**
   * A core in a meeting that is live, whose account read `first` from its tracker and cut it. `removalStored` has the next
   * poll bring twenty new issues and a removal behind them: once it resolves that is stored, and no cut the poll asked for has run.
   */
  async function liveMeetingOver(first: SourceEvent[], keys: Record<string, string> = {}, { embeds = false } = {}) {
    const tracker = trackerOf("issues")
    tracker.stream("issues").yields(first)
    const clock = clockAtStart()
    // Without the vector extension, so that a core that holds a model's key queues no embedding among the cuts: a test that
    // watches what is embedded asks for it.
    const testCore = await ownTestCore({
      devMethods: true,
      clock,
      ...(embeds ? {} : { vecExtensionPath: null }),
      secrets: memorySecrets(keys),
      connectors: { ...CONNECTORS, fixture: tracker.entry }
    })
    const { client } = testCore
    const ended: EventParams<"answer.done">[] = []
    client.on("answer.done", (done) => void ended.push(done))
    await client.subscribe(["sources.changed", "answer.done"])
    const db = ownConnection(testCore)
    const accountId = await checkedAccount(testCore)
    await client.call("sources.configure", { accountId, containers: ["issues"], since: null })
    // A thread is cut once it has been quiet for 10,000 ms: the tracker's next poll is then 50,000 ms off.
    clock.advance(10_000)
    await caughtUp(testCore, db)
    const { meetingId } = await client.call("session.start", { source: "transcript" })
    const cuts = (): number => db.all("SELECT 1 FROM job WHERE kind = 'derive'").length
    return {
      testCore,
      tracker,
      client,
      db,
      clock,
      /** How many cuts the queue holds. */
      cuts,
      async removalStored(op: "tombstone" | "absent", of: SourceEvent): Promise<void> {
        tracker.stream("issues").yields([...batchesOf(BACKLOG).flat(), removal(op, of, at(30))])
        clock.advance(50_000)
        await until(testCore, () => db.get("SELECT 1 FROM source_event WHERE object_id = ? AND op = ?", of.objectId, op) !== undefined)
      },
      /** Has a later poll bring the events, and resolves once they are stored: no cut that poll asked for has run. */
      async laterPollStored(events: SourceEvent[]): Promise<void> {
        const stored = storedObjects(db).length + events.length
        tracker.stream("issues").yields(events)
        clock.advance(60_000)
        await until(testCore, () => storedObjects(db).length === stored)
      },
      /** Lets the queue take every cut it holds, each after the 200 ms a live meeting has it rest. */
      async cutsDone(): Promise<void> {
        for (let rests = 0; cuts() > 0; rests++) {
          if (rests === 100) throw new Error("the cuts the test waits for were not all taken")
          clock.advance(200)
          await settled(testCore)
        }
      },
      /** Asks in the meeting, and resolves once the answer has ended with how it did: why nothing is recorded, or else its outcome. */
      async ask(question: string): Promise<string> {
        const { answerId } = await client.call("answer.ask", { question, meetingId })
        for (let turns = 0; turns < 500; turns++) {
          const done = ended.find((answer) => answer.answerId === answerId)
          if (done !== undefined) return done.reason ?? done.outcome
          await eventLoopTurn()
        }
        throw new Error("the answer did not end")
      }
    }
  }

  /** The title of each chunk a search for the words shows a window. */
  async function found(client: Client, query: string): Promise<string[]> {
    return (await client.call("search.query", { query })).hits.map((hit) => hit.title)
  }

  /** What `search.open` answers for a chunk's id: the chunk's text, or the code of its refusal. */
  function opened(client: Client, chunkId: string): Promise<string> {
    return client.call("search.open", { chunkId }).then(
      ({ text }) => text,
      (err: unknown) => (err instanceof RpcError ? err.code : Promise.reject(err))
    )
  }

  /** The titles of the chunks that hold the doomed item's words, its key or its title, in their title or in their text. */
  function holding(db: Db): string[] {
    return db
      .all<{ title: string }>(
        `SELECT title FROM chunk WHERE title LIKE '%zebrafinch%' OR text LIKE '%zebrafinch%' OR title LIKE '%OPS-7%' OR text LIKE '%OPS-7%'
         ORDER BY title`
      )
      .map((chunk) => chunk.title)
  }

  test.each(REMOVALS)(
    "an item a read stores as %s is shown by neither search.query nor search.open from that moment, and no chunk holds its words, with twenty cuts due before its own",
    async (_how, op) => {
      const { client, db, clock, cuts, removalStored, cutsDone } = await liveMeetingOver([DOOMED])
      const chunkId = (await client.call("search.query", { query: "zebrafinch quorum vault" })).hits[0]?.chunkId ?? ""
      const before = await opened(client, chunkId)

      await removalStored(op, DOOMED)
      const atOnce = {
        found: await found(client, "zebrafinch quorum vault"),
        opened: await opened(client, chunkId),
        holding: holding(db),
        cuts: cuts(),
        at: clock.now()
      }
      await cutsDone()

      expect(before).toContain("The zebrafinch quorum meets in the vault on Friday.")
      // No time has passed since the poll: the cuts of the twenty new issues and of the item's own unit are all still to be taken.
      expect(atOnce).toEqual({ found: [], opened: "not_found", holding: [], cuts: BACKLOG + 1, at: START + HOUR + 60_000 })
      expect(await found(client, "zebrafinch quorum vault")).toEqual([])
      // What the poll brought beside the removal is cut and found as ever: a search shows ten of the twenty.
      expect(await found(client, "signing keys")).toHaveLength(10)
      expect(db.all("SELECT 1 FROM chunk")).toHaveLength(BACKLOG)
    }
  )

  test("a comment on an item a read stores as absent is found no more under the item's key and title, and is found again under its bare title once it is cut", async () => {
    const { client, db, cuts, removalStored, cutsDone } = await liveMeetingOver([DOOMED, NOTE])
    const before = await found(client, "wombat staging")

    await removalStored("absent", DOOMED)
    const atOnce = {
      found: await found(client, "wombat staging"),
      named: await found(client, "OPS-7"),
      holding: holding(db),
      cuts: cuts()
    }
    await cutsDone()

    expect(before).toEqual(["Comment on OPS-7 Zebrafinch quorum"])
    // Two cuts more than the twenty: the item's own unit and the comment's.
    expect(atOnce).toEqual({ found: [], named: [], holding: [], cuts: BACKLOG + 2 })
    expect(await found(client, "wombat staging")).toEqual(["Comment"])
    expect(holding(db)).toEqual([])
  })

  // A deletion takes the comment out of sight with the item: what is found under its bare title is a version read later.
  test("a comment on an item a read stores as deleted goes out of sight with it and stays so once it is cut, and a later version is found under its bare title", async () => {
    const { client, db, cuts, removalStored, cutsDone, laterPollStored } = await liveMeetingOver([DOOMED, NOTE])
    const before = await found(client, "wombat staging")

    await removalStored("tombstone", DOOMED)
    const atOnce = {
      found: await found(client, "wombat staging"),
      named: await found(client, "OPS-7"),
      holding: holding(db),
      cuts: cuts()
    }
    await cutsDone()
    const afterTheCuts = await found(client, "wombat staging")
    await laterPollStored([EDITED])
    await cutsDone()

    expect(before).toEqual(["Comment on OPS-7 Zebrafinch quorum"])
    // Two cuts more than the twenty: the item's own unit and the comment's.
    expect(atOnce).toEqual({ found: [], named: [], holding: [], cuts: BACKLOG + 2 })
    expect(afterTheCuts).toEqual([])
    expect(await found(client, "wombat staging")).toEqual(["Comment"])
    expect(holding(db)).toEqual([])
  })

  test.each(REMOVALS)(
    "a later chunk of a thread whose first message a read stores as %s is found no more, and is found again under the oldest reply's words once the thread is cut",
    async (_how, op) => {
      const { client, db, cuts, removalStored, cutsDone } = await liveMeetingOver([ROOT, ...REPLIES])
      const before = await found(client, "reply3")

      await removalStored(op, ROOT)
      const atOnce = { found: await found(client, "reply3"), holding: holding(db), cuts: cuts() }
      await cutsDone()

      // The chunk holds the third reply alone: only its title says how the thread opened.
      expect(before).toEqual(["#launch: Zebrafinch quorum meets in the vault."])
      expect(atOnce).toEqual({ found: [], holding: [], cuts: BACKLOG + 1 })
      expect(await found(client, "reply3")).toEqual([expect.stringMatching(/^#launch: reply1 reply1 /)])
      expect(holding(db)).toEqual([])
    }
  )

  test("a question that a comment answers is not answered from it once a read stores the item it was made on as absent, and no request to the model names the item", async () => {
    const { testCore, client, cuts, removalStored, cutsDone, ask } = await liveMeetingOver([DOOMED, NOTE], {
      "openai.apiKey": "made-up-openai-key-0123456789"
    })
    const llm = testCore.providers.openai
    llm.replyAlways((request) => [`Wombat staging is done [E${excerptTitled(request, "Comment")}]\n`, { end: USED }])
    const naming = (): number => llm.requests.filter((request) => /zebrafinch|OPS-7/i.test(JSON.stringify(request))).length
    const before = { answer: await ask(QUESTION), requests: llm.requests.length, naming: naming() }

    await removalStored("absent", DOOMED)
    const inTheStretch = { answer: await ask(QUESTION), requests: llm.requests.length, naming: naming(), cuts: cuts() }
    await cutsDone()
    const afterTheCuts = { answer: await ask(QUESTION), requests: llm.requests.length, naming: naming() }

    // Before, the comment's excerpt went to the model under the item's key and title.
    expect(before).toEqual({ answer: "cited", requests: 1, naming: 1 })
    // With the removal stored the search finds nothing, so the model is asked nothing at all.
    expect(inTheStretch).toEqual({ answer: "nothing_found", requests: 1, naming: 1, cuts: BACKLOG + 2 })
    // Cut again, the comment answers under its bare title: the request that carries it names the item no more.
    expect(afterTheCuts).toEqual({ answer: "cited", requests: 2, naming: 1 })
    expect(await found(client, "wombat staging")).toEqual(["Comment"])
  })

  // A deletion takes the comment out of sight with the item: what answers under its bare title is a version read later.
  test("a question that a comment answers is not answered from it once a read stores the item it was made on as deleted, also after the cuts, and a later version of the comment answers under no name of the item", async () => {
    const { testCore, client, cuts, removalStored, cutsDone, laterPollStored, ask } = await liveMeetingOver([DOOMED, NOTE], {
      "openai.apiKey": "made-up-openai-key-0123456789"
    })
    const llm = testCore.providers.openai
    llm.replyAlways((request) => [`Wombat staging is done [E${excerptTitled(request, "Comment")}]\n`, { end: USED }])
    const naming = (): number => llm.requests.filter((request) => /zebrafinch|OPS-7/i.test(JSON.stringify(request))).length
    const before = { answer: await ask(QUESTION), requests: llm.requests.length, naming: naming() }

    await removalStored("tombstone", DOOMED)
    const inTheStretch = { answer: await ask(QUESTION), requests: llm.requests.length, naming: naming(), cuts: cuts() }
    await cutsDone()
    const afterTheCuts = { answer: await ask(QUESTION), requests: llm.requests.length, naming: naming() }
    await laterPollStored([EDITED])
    await cutsDone()
    const afterTheEdit = { answer: await ask(QUESTION), requests: llm.requests.length, naming: naming() }

    // Before, the comment's excerpt went to the model under the item's key and title.
    expect(before).toEqual({ answer: "cited", requests: 1, naming: 1 })
    // With the removal stored the search finds nothing, so the model is asked nothing at all.
    expect(inTheStretch).toEqual({ answer: "nothing_found", requests: 1, naming: 1, cuts: BACKLOG + 2 })
    // Cut again, the comment is out of sight with the item: there is still nothing to ask the model about.
    expect(afterTheCuts).toEqual({ answer: "nothing_found", requests: 1, naming: 1 })
    // The edit answers under its bare title: the request that carries it names the item no more.
    expect(afterTheEdit).toEqual({ answer: "cited", requests: 2, naming: 1 })
    expect(await found(client, "wombat staging")).toEqual(["Comment"])
  })

  // The embedding provider is sent the title and text of chunks, by a job that is asked for as a chunk is cut. This core
  // embeds, and the item's chunk still waits for its vector as the read that follows stores the removal.
  test.each(REMOVALS)(
    "nothing of an item a read stores as %s while its chunk waits for its vector is sent to the embedding provider, with twenty cuts due before its own",
    async (_how, op) => {
      const keys = { "openai.apiKey": "made-up-openai-key-0123456789" }
      const { testCore, tracker, db, clock, cuts } = await liveMeetingOver([issue("seed")], keys, { embeds: true })
      const documents = (): string[] =>
        testCore.providers.openai.embedRequests.flatMap((request) => (request.purpose === "document" ? request.texts : []))
      const sent = (): string[] => documents().filter((text) => /zebrafinch|OPS-7/i.test(text))
      const removed = (): boolean => db.get("SELECT 1 FROM source_event WHERE object_id = 'a' AND op = ?", op) !== undefined
      const waiting = (): number => db.all("SELECT 1 FROM embed_queue").length

      // A run of five batches, 10 ms apart, the first of them the item: the run that follows it brings twenty new issues and the removal.
      tracker
        .stream("issues")
        .yields([DOOMED], ...batchesOf(4).flatMap((batch) => [{ pauseMs: 10 }, batch]))
        .yields([...batchesOf(BACKLOG, 5).flat(), removal(op, DOOMED, at(30))])
      clock.advance(50_000)
      for (let batch = 2; batch <= 5; batch++) {
        await until(testCore, () => storedObjects(db).length === batch)
        await settled(testCore, 2)
        clock.advance(10)
      }
      // One job for each rest of 200 ms: the cuts of the first run that were due before the second, and then that run.
      let whenCut: unknown
      for (let rests = 0; !removed(); rests++) {
        if (rests === 100) throw new Error("the removal the test waits for was not stored")
        clock.advance(200)
        await settled(testCore)
        if (whenCut === undefined && holding(db).length === 1) whenCut = { sent: sent(), removed: removed(), waiting: waiting() }
      }
      const whenRemoved = { sent: sent(), holding: holding(db), cuts: cuts(), waiting: waiting(), documents: documents().length }
      for (let rests = 0; cuts() + waiting() > 0; rests++) {
        if (rests === 100) throw new Error("the cuts and the vectors the test waits for were not all done")
        clock.advance(200)
        await settled(testCore)
      }
      const atTheEnd = { sent: sent(), holding: holding(db), documents: documents().length }

      // The item was cut and waited for its vector before its removal was stored: nothing of it had been sent.
      expect(whenCut).toEqual({ sent: [], removed: false, waiting: 1 })
      // Its chunk went as the removal was stored, with its place in the queue for a vector, where the three issues cut after it
      // wait. Only the seed has been sent, and the cuts of the twenty, of the first run's last issue and of the item's unit are due.
      expect(whenRemoved).toEqual({ sent: [], holding: [], cuts: BACKLOG + 2, waiting: 3, documents: 1 })
      // What was read beside it is sent as ever: the seed, the four other issues of the first run and the twenty of the second.
      expect(atTheEnd).toEqual({ sent: [], holding: [], documents: BACKLOG + 5 })
    }
  )
})
