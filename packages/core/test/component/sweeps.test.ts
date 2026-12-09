import type { Client } from "@kuroko/protocol"
import { describe, expect, test } from "vitest"
import type { EventKind, ItemRef, SourceEvent } from "../../src/connectors/contract"
import { StreamGoneError } from "../../src/connectors/errors"
import { entityIdOf } from "../../src/ledger/ids"
import { readHead, readSweep, type Db, type StreamRef } from "../../src/store/index"
import { ScriptedSource, type TempHome, type TestCore } from "../../src/testing/index"
import { comment, HOUR, issue, MINUTE } from "../ingest/support"
import { ownTempHome } from "../platform/support"
import {
  caughtUp,
  clockAtStart,
  coreOver,
  failedJobs,
  fetched,
  jobs,
  settled,
  sinceStart,
  stopped,
  TOKEN,
  until,
  waiting,
  withAccount
} from "./support"

const DAY = 86_400_000
// Twenty-five issues, and the 21 of them that a listing of the first four leaves out.
const TWENTY_FIVE = Array.from({ length: 25 }, (_, n) => issue(`issue-${String(n + 1).padStart(2, "0")}`))
const UNLISTED = TWENTY_FIVE.slice(4).map(({ objectId }) => objectId)

/** A tracker that goes by `linear` and lists the kinds given, for a core to be handed in the fixture's place. */
function listingTracker(listed: EventKind[] = ["issue"]): ScriptedSource {
  return new ScriptedSource({ source: "linear", capabilities: { listed } })
}

/** A page of a listing that names each object as of its kind. */
function page(events: readonly SourceEvent[]): ItemRef[] {
  return events.map(({ objectId, kind }) => ({ objectId, kind }))
}

/** Three issues, `issue-1` to `issue-3`, as a read first stores them. */
function threeIssues(): SourceEvent[] {
  return ["issue-1", "issue-2", "issue-3"].map((objectId) => issue(objectId))
}

/**
 * A tracker whose issues are the three, and whose listing names the first, waits 5,000 ms on its source and names the second:
 * the third is missing, and its read by id answers it as it is.
 */
function pausedListing(): ScriptedSource {
  const tracker = listingTracker()
  const events = threeIssues()
  tracker
    .stream("issues")
    .yields(events)
    .lists(page(events.slice(0, 1)), { pauseMs: 5_000 }, page(events.slice(1, 2)))
    .answers("issue-3", issue("issue-3"))
  return tracker
}

/**
 * The twenty-five issues, of which the tracker's listing names the first four and its read by id answers each other as out of
 * sight: a sweep misses 21 of the 25, and is held back.
 */
function mostlyUnlisted(): ScriptedSource {
  const tracker = listingTracker()
  const script = tracker
    .stream("issues")
    .yields(TWENTY_FIVE)
    .lists(page(TWENTY_FIVE.slice(0, 4)))
  for (const objectId of UNLISTED) script.answers(objectId, "hidden")
  return tracker
}

/** A core whose account was set to read the tracker's issues and has read them to their end: its first sweep is a day on. */
async function issuesRead(tracker: ScriptedSource, temp?: TempHome) {
  const clock = clockAtStart()
  const account = await withAccount(tracker, clock, temp)
  const ref: StreamRef = { accountId: account.accountId, stream: "issues" }
  await account.client.call("sources.configure", { accountId: account.accountId, containers: ["issues"], since: null })
  await caughtUp(account.testCore, account.db)
  return { ...account, clock, ref }
}

/**
 * A core whose account read the tracker's issues to their end a minute after its check, so that its first sweep is heard apart,
 * a minute after the day's check: the clock is moved through that minute, and `told` holds what each `sources.changed` named from then on.
 */
async function sweptApart(tracker: ScriptedSource, temp?: TempHome) {
  const clock = clockAtStart()
  const account = await withAccount(tracker, clock, temp)
  const { testCore, client, db, accountId } = account
  clock.advance(MINUTE)
  await client.call("sources.configure", { accountId, containers: ["issues"], since: null })
  await caughtUp(testCore, db)
  clock.advance(DAY - MINUTE)
  await caughtUp(testCore, db)
  // A core answers a connection in order: by this answer, what the day's check told has been heard.
  await client.call("health", {})
  const told: string[][] = []
  client.on("sources.changed", ({ accountIds }) => void told.push(accountIds))
  clock.advance(MINUTE)
  await caughtUp(testCore, db)
  const ref: StreamRef = { accountId, stream: "issues" }
  return { ...account, clock, ref, told }
}

/** The account's issues as the core lists them; what a sweep told before this call has been heard by its answer. */
async function listedIssues(client: Client, accountId: string) {
  const account = (await client.call("sources.list", {})).accounts.find((listed) => listed.accountId === accountId)
  return account?.streams.find(({ stream }) => stream === "issues")
}

/** The cursors the tracker's listing was asked from, call by call. */
function listedFrom(tracker: ScriptedSource): unknown[] {
  return tracker.calls.flatMap((call) => (call.method === "listIds" ? [call.cursor] : []))
}

/**
 * Lets the core work until the tracker's listing was asked so many times and the sweep holds its first page, and for one turn
 * more: the listing under way then waits on its source behind that page, which it does until the clock moves.
 */
async function listingWaits(testCore: TestCore, db: Db, ref: StreamRef, tracker: ScriptedSource, calls: number): Promise<void> {
  await until(testCore, () => listedFrom(tracker).length === calls && readSweep(db, ref)?.cursor === 1)
  await settled(testCore, 1)
}

/** The jobs about one stream that the queue holds: reads, re-reads by id and sweeps. */
function streamJobs(db: Db) {
  return jobs(db).filter((job) => ["sync", "refetch", "sweep"].includes(job.kind))
}

/** How each run of a core's sweep that went past its secrets ended, in order. */
function sweepOutcomes({ platform }: TestCore): unknown[] {
  return platform.logger.records.flatMap((record) => (record.event === "sweep_run" ? [record.fields.outcome] : []))
}

/** The objects whose newest version the store holds as out of sight, in the order of their ids. */
function outOfSight(db: Db): string[] {
  return db
    .all<{ objectId: string }>("SELECT object_id AS objectId FROM object_head WHERE op = 'absent' ORDER BY object_id")
    .map(({ objectId }) => objectId)
}

/** How many rows a table holds. */
function count(db: Db, table: "sweep" | "sweep_item"): number | undefined {
  return db.get<{ rows: number }>(`SELECT count(*) AS rows FROM ${table}`)?.rows
}

describe("a core that sweeps the streams it reads", () => {
  test("a core that stops in the middle of a listing goes on from the stored cursor after its next start", async () => {
    const tracker = pausedListing()
    const temp = ownTempHome()
    const first = await issuesRead(tracker, temp)
    const { db, accountId, clock, ref } = first
    clock.advance(DAY)
    await listingWaits(first.testCore, db, ref, tracker, 1)

    await stopped(first.testCore)
    const left = readSweep(db, ref)
    // A second core draws its ids from the same seed: on a clock that had not moved it would draw the first one's again.
    clock.advance(1_000)
    const second = await coreOver(tracker, clock, temp)
    await second.client.call("sources.setSecret", { accountId, slot: "token", value: TOKEN })
    await listingWaits(second, db, ref, tracker, 2)
    clock.advance(5_000)
    await caughtUp(second, db)

    expect(left).toMatchObject({ phase: "listing", cursor: 1 })
    // Gone on from the stored cursor, the listing waits on its source again before it names the second issue.
    expect(listedFrom(tracker)).toEqual([null, 1])
    expect(fetched(tracker)).toEqual([["issue-3"]])
    expect(readSweep(db, ref)).toMatchObject({ phase: "idle", judged: 3, missing: 1 })
    expect(failedJobs(second)).toEqual([])
  })

  test("a pause ends a listing under way with no failure, and a resume goes on from its cursor", async () => {
    const tracker = pausedListing()
    const { testCore, client, db, accountId, clock, ref } = await issuesRead(tracker)
    clock.advance(DAY)
    await listingWaits(testCore, db, ref, tracker, 1)

    await client.call("sources.pause", { accountId })
    await caughtUp(testCore, db)
    const paused = { jobs: streamJobs(db), sweep: readSweep(db, ref), outcomes: sweepOutcomes(testCore) }
    await client.call("sources.resume", { accountId })
    await listingWaits(testCore, db, ref, tracker, 2)
    clock.advance(5_000)
    await caughtUp(testCore, db)

    expect(paused).toMatchObject({ jobs: [], sweep: { phase: "listing", cursor: 1 }, outcomes: ["stopped"] })
    expect(failedJobs(testCore)).toEqual([])
    expect(listedFrom(tracker)).toEqual([null, 1])
    expect(readSweep(db, ref)).toMatchObject({ phase: "idle", judged: 3, missing: 1 })
  })

  test("choosing what to read again while a listing is under way calls it off, and the sweep goes on by itself", async () => {
    const tracker = pausedListing()
    const { testCore, client, db, accountId, clock, ref } = await issuesRead(tracker)
    clock.advance(DAY)
    await listingWaits(testCore, db, ref, tracker, 1)

    await client.call("sources.configure", { accountId, containers: ["issues"], since: null })
    await listingWaits(testCore, db, ref, tracker, 2)
    clock.advance(5_000)
    await caughtUp(testCore, db)

    expect(listedFrom(tracker)).toEqual([null, 1])
    expect(sweepOutcomes(testCore)).toEqual(["stopped", "compared"])
    expect(failedJobs(testCore)).toEqual([])
    expect(readSweep(db, ref)).toMatchObject({ phase: "idle", judged: 3, missing: 1 })
  })

  test("an issue the source says is deleted takes its comments out of sight in the same reading", async () => {
    const tracker = listingTracker(["issue", "comment"])
    const deleted = issue("issue-1")
    const kept = issue("issue-2")
    const onDeleted = comment("comment-1", { parentId: "issue-1" })
    const onKept = comment("comment-2", { parentId: "issue-2" })
    // The listing names everything but the issue the source has deleted since.
    tracker
      .stream("issues")
      .yields([deleted, kept, onDeleted, onKept])
      .lists(page([kept, onDeleted, onKept]))
      .answers("issue-1", "deleted")
    const { testCore, db, accountId, clock } = await issuesRead(tracker)
    const opOf = (objectId: string) => readHead(db, { accountId, source: "linear", objectId })?.op

    clock.advance(DAY)
    await caughtUp(testCore, db)

    expect(fetched(tracker)).toEqual([["issue-1"]])
    expect(["issue-1", "comment-1", "issue-2", "comment-2"].map(opOf)).toEqual(["tombstone", "absent", "upsert", "upsert"])
    // Out of sight, the comment keeps what it said: only its own source's deletion would erase it.
    expect(db.all("SELECT op, payload_json IS NOT NULL AS kept FROM source_event WHERE object_id = 'comment-1' ORDER BY seq")).toEqual([
      { op: "upsert", kept: 1 },
      { op: "absent", kept: 0 }
    ])
  })

  test("removing the account takes its sweep out of the queue and its rows out of the two tables", async () => {
    const tracker = listingTracker()
    const events = threeIssues()
    tracker.stream("issues").yields(events).lists(page(events))
    const { testCore, client, db, accountId, clock } = await issuesRead(tracker)
    clock.advance(DAY)
    await caughtUp(testCore, db)
    const swept = { sweeps: jobs(db).filter((job) => job.kind === "sweep"), rows: [count(db, "sweep"), count(db, "sweep_item")] }

    await client.call("sources.remove", { accountId })
    const atTheRemoval = streamJobs(db)
    await caughtUp(testCore, db)
    clock.advance(DAY)
    await caughtUp(testCore, db)

    expect(swept).toEqual({ sweeps: [waiting("sweep", `${accountId}:issues`, 2 * DAY)], rows: [1, 3] })
    expect(atTheRemoval).toEqual([])
    expect([count(db, "sweep"), count(db, "sweep_item"), db.all("SELECT id FROM source_account")]).toEqual([0, 0, []])
    expect(listedFrom(tracker)).toEqual([null])
    expect(failedJobs(testCore)).toEqual([])
  })

  test("a sweep that missed 21 of 25 shows in the list, tells that the list changed, and stands through a pause and a new start", async () => {
    const tracker = mostlyUnlisted()
    const temp = ownTempHome()
    const first = await sweptApart(tracker, temp)
    const { client, accountId, clock, told } = first

    const held = await listedIssues(client, accountId)
    const heard = [...told]
    await client.call("sources.pause", { accountId })
    const paused = await listedIssues(client, accountId)
    await stopped(first.testCore)
    clock.advance(1_000)
    const second = await coreOver(tracker, clock, temp)

    const sweepHeld = { at: sinceStart(DAY + MINUTE), missing: 21, of: 25 }
    expect(held).toMatchObject({ sweepHeld, sweepFailed: null })
    expect(heard).toEqual([[accountId]])
    expect(paused?.sweepHeld).toEqual(sweepHeld)
    // Listed before the second core holds a token: nothing of it is the read's or the credential's.
    expect((await listedIssues(second.client, accountId))?.sweepHeld).toEqual(sweepHeld)
    expect(fetched(tracker)).toEqual([])
  })

  test("a sweep whose listing fails shows the code on its stream, tells nothing, and goes once a sweep compares", async () => {
    const tracker = listingTracker()
    const events = threeIssues()
    tracker.stream("issues").yields(events).lists({ fail: new StreamGoneError() }, page(events))
    const { testCore, client, db, accountId, clock, told } = await sweptApart(tracker)

    const failed = await listedIssues(client, accountId)
    const heard = [...told]
    clock.advance(DAY)
    await caughtUp(testCore, db)

    expect(failed).toMatchObject({ sweepHeld: null, sweepFailed: { at: sinceStart(DAY + MINUTE), error: "stream_gone" } })
    expect(heard).toEqual([])
    expect(sweepOutcomes(testCore)).toEqual(["failed", "compared"])
    expect(listedFrom(tracker)).toEqual([null, null])
    expect((await listedIssues(client, accountId))?.sweepFailed).toBeNull()
  })

  test("a held sweep is read once it is confirmed, and a second confirmation is refused", async () => {
    const tracker = mostlyUnlisted()
    const { testCore, client, db, accountId, told } = await sweptApart(tracker)
    const at = (await listedIssues(client, accountId))?.sweepHeld?.at ?? ""
    const before = { fetched: fetched(tracker), hidden: outOfSight(db) }

    await client.call("sources.confirmSweep", { accountId, stream: "issues", at })
    await caughtUp(testCore, db)

    expect(before).toEqual({ fetched: [], hidden: [] })
    // Each of the 21 is asked for by id in one read, and the source's answer decides: here, each is out of sight.
    expect(fetched(tracker)).toEqual([UNLISTED])
    expect(outOfSight(db)).toEqual(UNLISTED)
    expect(await listedIssues(client, accountId)).toMatchObject({ sweepHeld: null, setAside: 0 })
    expect(told).toEqual([[accountId], [accountId]])
    await expect(client.call("sources.confirmSweep", { accountId, stream: "issues", at })).rejects.toMatchObject({
      code: "conflict",
      message: "no sweep of that stream and time waits to be confirmed: list the sources again"
    })
    expect(failedJobs(testCore)).toEqual([])
  })

  test("a confirmation an hour later puts the next sweep a day after itself", async () => {
    const tracker = mostlyUnlisted()
    const { testCore, client, db, accountId, clock } = await sweptApart(tracker)
    const at = (await listedIssues(client, accountId))?.sweepHeld?.at ?? ""
    clock.advance(HOUR)
    await caughtUp(testCore, db)
    await client.call("sources.confirmSweep", { accountId, stream: "issues", at })
    await caughtUp(testCore, db)

    clock.advance(DAY - 1)
    await caughtUp(testCore, db)
    const nearly = listedFrom(tracker).length
    clock.advance(1)
    await caughtUp(testCore, db)

    // The job that waited a day from the held sweep found the next one not due yet, and waited for it.
    expect([nearly, listedFrom(tracker).length]).toEqual([1, 2])
    expect(failedJobs(testCore)).toEqual([])
  })

  test("a core started after the sweep was held takes the confirmation under the time the list names", async () => {
    const tracker = mostlyUnlisted()
    const temp = ownTempHome()
    const first = await sweptApart(tracker, temp)
    const { db, accountId, clock } = first
    await stopped(first.testCore)
    clock.advance(1_000)
    const second = await coreOver(tracker, clock, temp)
    await second.client.call("sources.setSecret", { accountId, slot: "token", value: TOKEN })
    await caughtUp(second, db)
    const at = (await listedIssues(second.client, accountId))?.sweepHeld?.at

    await second.client.call("sources.confirmSweep", { accountId, stream: "issues", at: at ?? "" })
    await caughtUp(second, db)

    expect(at).toBe(sinceStart(DAY + MINUTE))
    expect(fetched(tracker)).toEqual([UNLISTED])
    expect(outOfSight(db)).toEqual(UNLISTED)
    expect(failedJobs(second)).toEqual([])
  })

  test("a sweep asked for finds an item its source deleted, and the next one waits its day", async () => {
    const tracker = listingTracker()
    const events = threeIssues()
    tracker
      .stream("issues")
      .yields(events)
      .lists(page(events.slice(0, 2)))
      .answers("issue-3", "deleted")
    const { testCore, client, db, accountId, clock } = await issuesRead(tracker)
    clock.advance(HOUR)
    await caughtUp(testCore, db)

    await client.call("sources.sweepNow", { accountId })
    await caughtUp(testCore, db)

    expect(listedFrom(tracker)).toEqual([null])
    expect(fetched(tracker)).toEqual([["issue-3"]])
    expect(readHead(db, { accountId, source: "linear", objectId: "issue-3" })?.op).toBe("tombstone")
    expect(streamJobs(db).filter(({ kind }) => kind === "sweep")).toEqual([waiting("sweep", `${accountId}:issues`, HOUR + DAY)])
    expect(failedJobs(testCore)).toEqual([])
  })

  test("a deletion a sweep finds and the read by id stores tells whoever listens whose facts changed", async () => {
    const tracker = listingTracker()
    // The issue the listing leaves out has a key of its own: the other two share theirs, and a key of two names neither.
    const events = [...threeIssues().slice(0, 2), issue("issue-3", { key: "ENG-143" })]
    tracker
      .stream("issues")
      .yields(events)
      .lists(page(events.slice(0, 2)))
      .answers("issue-3", "deleted")
    const { testCore, client, db, accountId } = await issuesRead(tracker)
    const before = await client.call("facts.get", { key: "ENG-143" })
    const told: string[][] = []
    client.on("facts.changed", ({ subjectIds }) => void told.push(subjectIds))
    await client.subscribe(["facts.changed"])

    await client.call("sources.sweepNow", { accountId })
    await caughtUp(testCore, db)
    // A core answers a connection in order: by this answer the client has heard what the read by id told.
    await client.call("health", {})

    const subjectId = entityIdOf({ accountId, source: "linear", objectId: "issue-3" })
    expect(before).toMatchObject({ subject: { id: subjectId }, facts: [{ predicate: "status", current: [{ text: "In Progress" }] }] })
    expect(fetched(tracker)).toEqual([["issue-3"]])
    expect(told).toEqual([[subjectId]])
    expect(await client.call("facts.get", { key: "ENG-143" })).toEqual({ subject: null, facts: [] })
  })

  test("asked for on a core that holds no credential, the sweeps stay due and run when a core holds one", async () => {
    const tracker = listingTracker()
    const events = threeIssues()
    tracker
      .stream("issues")
      .yields(events)
      .lists(page(events.slice(0, 2)))
      .answers("issue-3", "deleted")
    const temp = ownTempHome()
    const first = await issuesRead(tracker, temp)
    const { db, accountId, clock, ref } = first
    await stopped(first.testCore)
    clock.advance(HOUR)
    const second = await coreOver(tracker, clock, temp)

    await second.client.call("sources.sweepNow", { accountId })
    await caughtUp(second, db)
    const unheld = { listed: listedFrom(tracker), sweep: readSweep(db, ref), sweeps: streamJobs(db).filter(({ kind }) => kind === "sweep") }
    clock.advance(MINUTE)
    await second.client.call("sources.setSecret", { accountId, slot: "token", value: TOKEN })
    await caughtUp(second, db)

    // The run found no credential held, wrote nothing and asked for nothing: the sweep's time stays, and the secret asks for it.
    expect(unheld).toEqual({ listed: [], sweep: expect.objectContaining({ phase: "idle", dueAt: sinceStart(HOUR) }), sweeps: [] })
    expect(listedFrom(tracker)).toEqual([null])
    expect(fetched(tracker)).toEqual([["issue-3"]])
    expect(readHead(db, { accountId, source: "linear", objectId: "issue-3" })?.op).toBe("tombstone")
    expect(failedJobs(second)).toEqual([])
  })
})
