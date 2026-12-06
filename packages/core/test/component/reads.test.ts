import type { Client, MethodResult } from "@kuroko/protocol"
import { describe, expect, onTestFinished, test } from "vitest"
import { CONNECTORS } from "../../src/connectors/registry"
import { enqueueDerivation } from "../../src/ingest/derive"
import type { RateProfile } from "../../src/platform/http"
import { openDatabase, type Db } from "../../src/store/index"
import { FakeClock, ScriptedSource, type TempHome, type TestCore } from "../../src/testing/index"
import { afterMs, HOUR, START } from "../ingest/support"
import { ownTempHome } from "../platform/support"
import { checkEnded, ownTestCore, SMALL_WORKSPACE } from "../server/support"

type Listed = MethodResult<"sources.list">["accounts"][number]

const TOKEN = "made-up-quoll-token"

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

/** Every job the queue holds, by kind and key and then in the order they were made. */
function jobs(db: Db): { kind: string; key: string; status: string; attempts: number; runAt: string }[] {
  return db.all("SELECT kind, key, status, attempts, run_at AS runAt FROM job ORDER BY kind, key, rowid")
}

/** A job of an account as the queue holds it while it waits, due so long after the test's start. */
function waiting(kind: "check" | "sync", key: string, dueAfterMs: number) {
  return { kind, key, status: "pending", attempts: 0, runAt: sinceStart(dueAfterMs) }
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
    await stopped(first)
    // Each read is made to wait, as one that has run waits for its next poll: a start then has to bring it forward.
    db.run("UPDATE job SET run_at = ? WHERE kind = 'sync'", sinceStart(60_000))
    const left = jobs(db)
    // A second core draws its ids from the same seed: on a clock that had not moved it would draw the first one's again.
    clock.advance(1_000)

    await coreOver(tracker, clock, temp)

    const check = waiting("check", accountId, 86_400_000)
    expect(left).toEqual([check, waiting("sync", `${accountId}:comments`, 60_000), waiting("sync", `${accountId}:issues`, 60_000)])
    // The check that waits for its day keeps its time.
    expect(jobs(db)).toEqual([check, waiting("sync", `${accountId}:comments`, 1_000), waiting("sync", `${accountId}:issues`, 1_000)])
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
    const { client } = await coreOver(tracker, clock, temp)
    // As the queue stands once each read that a start asked for has found no secret, and has gone.
    db.run("DELETE FROM job WHERE kind = 'sync'")
    clock.advance(1_000)

    await client.call("sources.setSecret", { accountId, slot: "token", value: TOKEN })

    expect(jobs(db).filter((job) => job.kind === "sync")).toEqual([
      waiting("sync", `${accountId}:comments`, 2_000),
      waiting("sync", `${accountId}:issues`, 2_000)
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
