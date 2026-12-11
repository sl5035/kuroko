import fs from "node:fs"
import path from "node:path"
import type { MethodResult } from "@kuroko/protocol"
import { describe, expect, onTestFinished, test } from "vitest"
import { personRef, type PayloadOf } from "../../src/connectors/contract"
import { isoTime } from "../../src/ingest/encoding"
import { TRUNCATE_QUIET_MS } from "../../src/ingest/truncate"
import { entityIdOf, identityIdOf } from "../../src/ledger/ids"
import { memorySecrets } from "../../src/platform/secrets"
import { openDatabase, readIdentity, readPrincipal, type Db } from "../../src/store/index"
import { FakeClock, MemoryLogger, ScriptedSource, type TempHome, type TestCore } from "../../src/testing/index"
import { at, issue, NUMBER_FOURTEEN, numberFourteen, START } from "../ingest/support"
import { ownTempHome } from "../platform/support"
import { clockAfter, eventLoopTurn, ownTestCore, SMALL_WORKSPACE } from "../server/support"
import { replyText, SMALL_REPLIES } from "./smallReplies"
import { caughtUp, clockAtStart, withAccount } from "./support"

type Stretch = MethodResult<"facts.get">["facts"][number]["history"][number]
type Value = Pick<Stretch, "valueKind" | "valueKey" | "text" | "category">

/** The account a load of the sample workspace makes, named after its folder. */
const SMALL = "fixture-small"
const KEY = "made-up-openai-key-0123456789"
/** When the workspace's first issue was made, when it changed hands and when its due date moved, by its tracker's clock. */
const MADE = "2026-10-01T09:30:00.000Z"
const HANDED_OVER = "2026-10-10T10:05:00.000Z"
const MOVED = "2026-11-05T09:10:00.000Z"
/** The id the workspace's tracker gives a person or a state: its generator numbers them. */
const trackerId = (n: number): string => `00000000-0000-4000-8000-000000000${n}`
/** The identity of one of the tracker's people, which is what an owner is keyed by. */
const identityOf = (n: number): string => identityIdOf(SMALL, "linear", personRef("linear", trackerId(n)))
const MAYA = identityOf(101)
const THEO = identityOf(102)
const SAM = identityOf(103)
/** The id of the entity that an object of the workspace is: the subject of its facts. */
const subjectOf = (source: string, objectId: string): string => entityIdOf({ accountId: SMALL, source, objectId })

/** The three kinds of value an item's own record gives: a person by their identity, a state by its id or its name, and a day. */
const owner = (valueKey: string, text: string): Value => ({ valueKind: "identity", valueKey, text, category: null })
const state = (valueKey: string, text: string, category: string): Value => ({ valueKind: "category", valueKey, text, category })
const day = (text: string): Value => ({ valueKind: "date", valueKey: text, text, category: null })

/** One stretch of an answer: asserted, and still holding since a change its source recorded, unless the test says otherwise. */
function stretch(value: Value, validFrom: string, rest: Partial<Stretch> = {}): Stretch {
  return { status: "asserted", ...value, validFrom, validTo: null, basis: "recorded", ...rest }
}

/** A connection of the test's own to the database of a data folder, closed when the test finishes. */
function ownConnection(dbFile: string): Db {
  const db = openDatabase({ file: dbFile, vecExtensionPath: null, logger: new MemoryLogger() })
  onTestFinished(() => db.close())
  return db
}

/** Every row of the timeline's three tables, each in the order of its key. */
function timelineRows(db: Db): unknown[] {
  return [
    db.all("SELECT * FROM fact ORDER BY id"),
    db.all("SELECT * FROM fact_claim ORDER BY fact_id, claim_id, role"),
    db.all("SELECT * FROM claim ORDER BY id"),
    db.all("SELECT * FROM decision_question ORDER BY claim_id")
  ]
}

/** A whole core that has loaded the sample workspace as far as its clock stands. */
async function loaded(clock: FakeClock = clockAfter(SMALL_WORKSPACE), temp?: TempHome): Promise<TestCore> {
  const testCore = await ownTestCore({ devMethods: true, clock }, temp)
  await testCore.client.call("dev.seed", { path: SMALL_WORKSPACE })
  return testCore
}

describe("the facts of the sample workspace's tracker items", () => {
  test("give the first issue's first owner and its second, each with its time, and its due date with the time it moved", async () => {
    const { client } = await loaded()
    const [begun, reviewed] = ["2026-10-12T09:20:00.000Z", "2026-11-03T10:00:00.000Z"]
    const theo = stretch(owner(THEO, "Theo Brandt"), HANDED_OVER)
    const maya = stretch(owner(MAYA, "Maya Okafor"), MADE, { validTo: HANDED_OVER, basis: "created" })
    const inReview = stretch(state(trackerId(203), "In Review", "started"), reviewed)
    const inProgress = stretch(state(trackerId(202), "In Progress", "started"), begun, { validTo: reviewed })
    const toDo = stretch(state(trackerId(201), "Todo", "todo"), MADE, { validTo: begun, basis: "created" })
    const later = stretch(day("2026-11-21"), MOVED)
    const sooner = stretch(day("2026-11-14"), MADE, { validTo: MOVED, basis: "created" })

    expect(await client.call("facts.get", { key: "ENG-101" })).toEqual({
      subject: { id: subjectOf("linear", "issue:ENG-101"), type: "issue", label: "ENG-101", source: "linear" },
      facts: [
        { predicate: "owner", single: true, current: [theo], replaced: maya, history: [theo, maya] },
        // Its last two states are of one category under two ids: both are kept.
        { predicate: "status", single: true, current: [inReview], replaced: inProgress, history: [inReview, inProgress, toDo] },
        { predicate: "due_date", single: true, current: [later], replaced: sooner, history: [later, sooner] }
      ]
    })
  })

  test("key the owner of the issue that never changed hands by the identity its version's own ids name, who is the one person the chat knows too", async () => {
    const { client, core } = await loaded()
    const db = ownConnection(core.paths.dbFile)

    const [who] = (await client.call("facts.get", { key: "ENG-102" })).facts

    // Since the issue was made: its record holds changes, and none of them is of its owner.
    const sam = stretch(owner(SAM, "Sam Whitlock"), "2026-10-02T10:00:00.000Z", { basis: "created" })
    expect(who).toEqual({ predicate: "owner", single: true, current: [sam], replaced: null, history: [sam] })
    // Two of the issue's three versions hold a change of its state, and none a change of hands: the id is the one beside its fields.
    expect(
      db.get(
        `SELECT count(*) AS versions, sum(payload_json LIKE '%"field":"status"%') AS changedState,
           sum(payload_json LIKE '%"field":"assignee"%') AS changedHands
         FROM source_event WHERE object_id = 'issue:ENG-102'`
      )
    ).toEqual({ versions: 3, changedState: 2, changedHands: 0 })
    // The identity is one the tracker's events named, and its person is the chat's too: one person of two identities.
    const principalId = readIdentity(db, SAM)?.principalId ?? ""
    expect(readIdentity(db, identityIdOf(SMALL, "slack", personRef("slack", "U03")))?.principalId).toBe(principalId)
    expect(readPrincipal(db, principalId)?.displayName).toBe("Sam Whitlock")
    expect(db.get("SELECT count(*) AS identities FROM identity WHERE principal_id = ?", principalId)).toEqual({ identities: 2 })
  })

  test("give the pull request its state when it was opened and when it was merged, and neither an owner nor a day", async () => {
    const { client } = await loaded()
    const [opened, mergedAt] = ["2026-10-27T11:00:00.000Z", "2026-11-02T09:45:00.000Z"]
    // The code host gives a state no id, so each is keyed by its name.
    const merged = stretch(state("merged", "merged", "done"), mergedAt)
    const open = stretch(state("open", "open", "started"), opened, { validTo: mergedAt, basis: "created" })

    expect(await client.call("facts.get", { key: "#214" })).toEqual({
      subject: {
        id: subjectOf("github", "pull_request:tallybrook/ledger-service#214"),
        type: "pull_request",
        label: "#214",
        source: "github"
      },
      // Its record names no owner and no day: the timeline holds neither property of it.
      facts: [{ predicate: "status", single: true, current: [merged], replaced: open, history: [merged, open] }]
    })
  })

  test("follow the workspace as it is loaded further: the owner a load of the fifth of October names is replaced by the next load's", async () => {
    const clock = new FakeClock(Date.parse("2026-10-05T00:00:00.000Z"))
    const { client } = await loaded(clock)
    const early = await client.call("facts.get", { key: "ENG-101" })
    const told: string[][] = []
    client.on("facts.changed", ({ subjectIds }) => void told.push(subjectIds))
    await client.subscribe(["facts.changed"])

    // By the eleventh the tracker holds two versions more: the first issue changed hands, and work began on the second.
    clock.advance(Date.parse("2026-10-11T00:00:00.000Z") - clock.now())
    await client.call("dev.seed", { path: SMALL_WORKSPACE })
    const [who] = (await client.call("facts.get", { key: "ENG-101" })).facts

    // One stored version, which holds no change: each value is what that version shows, at the version's own time.
    expect(early.facts.map(({ predicate, current, replaced }) => [predicate, current, replaced])).toEqual([
      ["owner", [stretch(owner(MAYA, "Maya Okafor"), MADE, { basis: "observed" })], null],
      ["status", [stretch(state(trackerId(201), "Todo", "todo"), MADE, { basis: "observed" })], null],
      ["due_date", [stretch(day("2026-11-14"), MADE, { basis: "observed" })], null]
    ])
    // The hand-over names her as its earlier side: she is now known to have owned the issue since it was made.
    const theo = stretch(owner(THEO, "Theo Brandt"), HANDED_OVER)
    const maya = stretch(owner(MAYA, "Maya Okafor"), MADE, { validTo: HANDED_OVER, basis: "created" })
    expect(who).toEqual({ predicate: "owner", single: true, current: [theo], replaced: maya, history: [theo, maya] })
    // The load told of each issue whose facts it read anew, once; the method then found nothing left to read or to tell.
    const subjects = [subjectOf("linear", "issue:ENG-101"), subjectOf("linear", "issue:ENG-102")]
    expect(told.map((subjectIds) => subjectIds.join()).toSorted()).toEqual(subjects.toSorted())
  })
})

describe("a load that fails before the facts of what it stored are read", () => {
  test("leaves them to the background work, which tells whoever listens whose facts it read: each subject's id, once", async () => {
    const folder = path.join(ownTempHome().home, "workspace")
    fs.mkdirSync(folder)
    const tasks = [issue("issue-1"), issue("issue-2", { key: "ENG-143", title: "Renew the keys" })]
    fs.writeFileSync(path.join(folder, "tracker.jsonl"), tasks.map((event) => `${JSON.stringify(event)}\n`).join(""))
    // A stream that cannot be read: its name is taken by a folder.
    fs.mkdirSync(path.join(folder, "zebra.jsonl"))
    const { client, platform } = await ownTestCore({ devMethods: true, clock: new FakeClock(START) })
    const told: string[][] = []
    client.on("facts.changed", ({ subjectIds }) => void told.push(subjectIds))
    await client.subscribe(["facts.changed"])
    const waiting = async (): Promise<number> => (await client.call("health", {})).jobs.pending

    await expect(client.call("dev.seed", { path: folder })).rejects.toMatchObject({ code: "internal" })
    // One job each time the clock lets the background work go on: the chunks of the two tasks, and the facts of each.
    for (let turn = 0; turn < 10 && (await waiting()) > 0; turn++) {
      platform.clock.advance(0)
      await eventLoopTurn()
    }

    expect(await client.call("health", {})).toMatchObject({ jobs: { pending: 0, running: 0, failed: 0 } })
    const subjects = ["issue-1", "issue-2"].map((objectId) => entityIdOf({ accountId: "fixture-workspace", source: "linear", objectId }))
    expect(told.map((subjectIds) => subjectIds.join()).toSorted()).toEqual(subjects.toSorted())
  })
})

describe("a core that starts on a folder whose items an earlier build stored", () => {
  test("has queued each live issue and pull request by the time it has started, and reads their facts in the background", async () => {
    const temp = ownTempHome()
    const first = await loaded(clockAfter(SMALL_WORKSPACE), { ...temp, remove: () => {} })
    const dbFile = first.core.paths.dbFile
    await first.stop()
    // What an earlier build left of the workspace: its events and its chunks, with nothing named, claimed or queued.
    const earlier = ownConnection(dbFile)
    earlier.exec("DELETE FROM job; DELETE FROM alias; DELETE FROM entity; DELETE FROM identity; DELETE FROM principal")
    const left = earlier.get("SELECT (SELECT count(*) FROM claim) AS claims, (SELECT count(*) FROM fact) AS facts")
    earlier.close()

    const second = await ownTestCore({ clock: clockAfter(SMALL_WORKSPACE) }, temp)
    const own = ownConnection(dbFile)
    const waiting = (): number => own.get<{ jobs: number }>("SELECT count(*) AS jobs FROM job WHERE kind = 'facts'")?.jobs ?? -1
    const read = (): number => own.get<{ items: number }>("SELECT count(DISTINCT object_id) AS items FROM claim")?.items ?? -1
    const atStart = waiting() + read()
    // One job each time the clock lets the background work go on.
    for (let turn = 0; turn < 10 && waiting() > 0; turn++) {
      second.platform.clock.advance(0)
      await eventLoopTurn()
    }

    expect(left).toEqual({ claims: 0, facts: 0 })
    // Before the clock was turned once, each of the three items was queued, or read already where the background work had begun.
    expect(atStart).toBe(3)
    expect(waiting()).toBe(0)
    expect(own.get("SELECT count(*) AS claims, count(DISTINCT object_id) AS items FROM claim")).toEqual({ claims: 14, items: 3 })
    // Each is found by its key again: the reading named what the earlier build had not.
    expect(own.all("SELECT label FROM entity WHERE type IN ('issue', 'pull_request') ORDER BY label")).toEqual([
      { label: "#214" },
      { label: "ENG-101" },
      { label: "ENG-102" }
    ])
  })
})

describe("an issue its code host made a pull request and then merged, each version read as it came", () => {
  test("is one subject: no version set aside, its number names the pull request, open then merged, and only its id is told", async () => {
    const host = new ScriptedSource({ source: "github" })
    host.stream("issues").yields([numberFourteen("issue", 1)])
    const clock = clockAtStart()
    const { testCore, client, db, accountId } = await withAccount(host, clock)
    const told: string[][] = []
    client.on("facts.changed", ({ subjectIds }) => void told.push(subjectIds))
    await client.subscribe(["facts.changed"])
    await client.call("sources.configure", { accountId, containers: ["issues"], since: null })
    await caughtUp(testCore, db)
    const asIssue = await client.call("facts.get", { key: "#14" })

    // Made a pull request under its number, so under its id, and then merged: each version read when the source is next asked.
    const merged: Partial<PayloadOf<"issue">> = { fields: { status: "merged", assignee: null }, statusCategory: "done" }
    for (const version of [numberFourteen("pull_request", 5), numberFourteen("pull_request", 9, merged)]) {
      host.stream("issues").yields([version])
      clock.advance(60_000)
      await caughtUp(testCore, db)
    }
    const { accounts } = await client.call("sources.list", {})
    const asMerged = await client.call("facts.get", { key: "#14" })

    const subject = { id: entityIdOf({ accountId, source: "github", objectId: NUMBER_FOURTEEN }), label: "#14", source: "github" }
    expect(asIssue.subject).toEqual({ ...subject, type: "issue" })
    // Every version stored, none of them a failure of the item: an issue made a pull request is one object.
    expect(accounts).toMatchObject([{ accountId, events: 3, failures: 0, streams: [{ stream: "issues", setAside: 0 }] }])
    // No version holds a change, so each state stands from the version that showed it; with no id, a state is keyed by its name.
    const mergedNow = stretch(state("merged", "merged", "done"), at(9), { basis: "observed" })
    const openBefore = stretch(state("open", "open", "started"), at(1), { validTo: at(9), basis: "observed" })
    expect(asMerged).toEqual({
      subject: { ...subject, type: "pull_request" },
      facts: [{ predicate: "status", single: true, current: [mergedNow], replaced: openBefore, history: [mergedNow, openBefore] }]
    })
    // Once as its state was first read and once as it was merged: the version that made it a pull request changed no fact.
    expect(told).toEqual([[subject.id], [subject.id]])
  })
})

describe("a rebuild of the timeline on a core that read the facts of the workspace as it was loaded further", () => {
  test("finds them as the log gives them and writes nothing: every version stays, ids, record times and retracted ones too", async () => {
    const clock = new FakeClock(Date.parse("2026-10-05T00:00:00.000Z"))
    const { client, core } = await loaded(clock)
    for (const until of [Date.parse("2026-10-11T00:00:00.000Z"), clockAfter(SMALL_WORKSPACE).now()]) {
      clock.advance(until - clock.now())
      await client.call("dev.seed", { path: SMALL_WORKSPACE })
    }
    const db = ownConnection(core.paths.dbFile)
    // The workspace's one deletion has the log emptied two seconds after a load. Then nothing waits in the queue, and whatever a
    // rebuild found different would be the store's own.
    clock.advance(TRUNCATE_QUIET_MS)
    await client.call("health", {})
    expect((await client.call("health", {})).jobs).toEqual({ pending: 0, running: 0, failed: 0 })
    const held = await client.call("facts.get", { key: "ENG-101" })
    const before = timelineRows(db)

    const rebuilt = await client.call("facts.rebuild", {})

    // Two issues and a pull request; seven keys: each issue's owner, state and due date, and the pull request's state.
    expect(rebuilt).toEqual({
      items: 3,
      itemsReplaced: 0,
      itemsOwed: 0,
      keysChangedByItems: 0,
      keys: 7,
      keysRewritten: 0,
      versionsRetracted: 0,
      versionsInserted: 0,
      versionsRelinked: 0,
      failed: 0
    })
    expect(db.all("SELECT id FROM fact WHERE retracted_at IS NOT NULL").length).toBeGreaterThan(0)
    expect(timelineRows(db)).toEqual(before)
    expect(await client.call("facts.get", { key: "ENG-101" })).toEqual(held)
  })

  /**
   * Loads the workspace with a key for the scripted OpenAI on the fifth of October, on the eleventh and after its end, then puts each
   * unit of what people wrote and said to the model, answered by its reply written by hand; returns once nothing waits in the queue.
   */
  async function loadedAndReadByAModel(): Promise<{ testCore: TestCore; db: Db }> {
    const clock = new FakeClock(Date.parse("2026-10-05T00:00:00.000Z"))
    const testCore = await ownTestCore({ devMethods: true, clock, secrets: memorySecrets({ "openai.apiKey": KEY }) })
    const { client, core, providers } = testCore
    await client.call("dev.seed", { path: SMALL_WORKSPACE })
    for (const until of [Date.parse("2026-10-11T00:00:00.000Z"), clockAfter(SMALL_WORKSPACE).now()]) {
      clock.advance(until - clock.now())
      await client.call("dev.seed", { path: SMALL_WORKSPACE })
    }
    const db = ownConnection(core.paths.dbFile)
    // With a key, what the loads cut waits for its vectors, whose jobs are due at once.
    await caughtUp(testCore, db)
    for (const written of SMALL_REPLIES) {
      providers.openai.extractReply([replyText(written)])
      const { source, objectId } = written
      expect(await client.call("dev.extractUnit", { accountId: SMALL, source, objectId })).toMatchObject({ outcome: "read" })
    }
    clock.advance(TRUNCATE_QUIET_MS)
    await caughtUp(testCore, db)
    expect((await client.call("health", {})).jobs).toEqual({ pending: 0, running: 0, failed: 0 })
    expect(db.all("SELECT id FROM fact WHERE retracted_at IS NOT NULL").length).toBeGreaterThan(0)
    return { testCore, db }
  }

  /** How many requests each kind of call has sent the scripted OpenAI, and how many calls the meter kept. */
  function modelTraffic({ providers }: TestCore, db: Db): unknown {
    const { requests, extractRequests, embedRequests } = providers.openai
    const calls = db.get("SELECT count(*) AS calls FROM model_call")
    return { requests: requests.length, extractions: extractRequests.length, embeddings: embedRequests.length, calls }
  }

  /** Every note of a unit a model read: a unit that loses its note is owed again, and a start puts it to the model once more. */
  const readingNotes = (db: Db): unknown[] => db.all("SELECT * FROM extraction_run ORDER BY derivation_id")

  /** Has the core rebuild the timeline, and returns its answer once the queue ran what it left: a reading put off still asks a model. */
  async function rebuiltAndCaughtUp(testCore: TestCore, db: Db): Promise<MethodResult<"facts.rebuild">> {
    const rebuilt = await testCore.client.call("facts.rebuild", {})
    await caughtUp(testCore, db)
    expect((await testCore.client.call("health", {})).jobs).toEqual({ pending: 0, running: 0, failed: 0 })
    return rebuilt
  }

  /** Every link of a version to a claim a model read that bears it out. */
  const modelCorroborations = `SELECT fact_claim.fact_id AS factId, fact_claim.claim_id AS claimId, fact_claim.role
    FROM fact_claim JOIN claim ON claim.id = fact_claim.claim_id
    WHERE claim.method = 'llm' AND fact_claim.role = 'corroborates' ORDER BY fact_claim.fact_id, fact_claim.claim_id`

  test("finds the facts a model read as they were stored and writes nothing, and asks no model", async () => {
    const { testCore, db } = await loadedAndReadByAModel()
    const { client } = testCore
    // The kickoff's owner and due date, the merge of the pull request and the status line: each bears out a tracker's stretch.
    expect(db.get("SELECT count(*) AS claims FROM claim WHERE method = 'llm'")).toEqual({ claims: 8 })
    expect(db.all(modelCorroborations)).toHaveLength(4)
    const held = await client.call("facts.get", { key: "ENG-101" })
    const before = timelineRows(db)
    const trafficBefore = modelTraffic(testCore, db)
    const notesBefore = readingNotes(db)
    expect(notesBefore).toHaveLength(SMALL_REPLIES.length)

    const rebuilt = await rebuiltAndCaughtUp(testCore, db)

    // The seven keys of the trackers, and the keys of the topics the model's decisions found: it speaks of no other.
    expect(rebuilt).toEqual({
      items: 3,
      itemsReplaced: 0,
      itemsOwed: 0,
      keysChangedByItems: 0,
      keys: 10,
      keysRewritten: 0,
      versionsRetracted: 0,
      versionsInserted: 0,
      versionsRelinked: 0,
      failed: 0
    })
    expect(timelineRows(db)).toEqual(before)
    expect(await client.call("facts.get", { key: "ENG-101" })).toEqual(held)
    expect(modelTraffic(testCore, db)).toEqual(trafficBefore)
    expect(readingNotes(db)).toEqual(notesBefore)
  })

  test("links again the evidence a model's claim gave once it was lost, and asks no model", async () => {
    const { testCore, db } = await loadedAndReadByAModel()
    const before = timelineRows(db)
    const lost = db.get<{ factId: number; claimId: string; role: string }>(modelCorroborations)
    if (lost === undefined) throw new Error("no version rests on a claim a model read")
    expect(
      db.run("DELETE FROM fact_claim WHERE fact_id = ? AND claim_id = ? AND role = ?", lost.factId, lost.claimId, lost.role).changes
    ).toBe(1)
    const trafficBefore = modelTraffic(testCore, db)
    const notesBefore = readingNotes(db)
    expect(notesBefore).toHaveLength(SMALL_REPLIES.length)

    const rebuilt = await rebuiltAndCaughtUp(testCore, db)

    expect(rebuilt).toEqual({
      items: 3,
      itemsReplaced: 0,
      itemsOwed: 0,
      keysChangedByItems: 0,
      keys: 10,
      keysRewritten: 1,
      versionsRetracted: 0,
      versionsInserted: 0,
      versionsRelinked: 1,
      failed: 0
    })
    expect(timelineRows(db)).toEqual(before)
    expect(modelTraffic(testCore, db)).toEqual(trafficBefore)
    expect(readingNotes(db)).toEqual(notesBefore)
  })
})

describe("the versions a core stopped believing, 90 days on", () => {
  /** Every version believed no more, with all its columns. */
  const history = (db: Db): { retracted_at: string }[] =>
    db.all<{ retracted_at: string }>("SELECT * FROM fact WHERE retracted_at IS NOT NULL ORDER BY id")
  const believed = (db: Db): unknown[] => db.all("SELECT * FROM fact WHERE retracted_at IS NULL ORDER BY id")

  /**
   * Loads the workspace on a core at the fifth of October and again after its end, which retracts what the first load believed; lets the
   * load's emptying of the log run and stops the core, and returns when it retracted and a connection of the test's own to its database.
   */
  async function retractedAndStopped(temp: TempHome): Promise<{ retractedAt: number; db: Db }> {
    const clock = new FakeClock(Date.parse("2026-10-05T00:00:00.000Z"))
    const first = await loaded(clock, { ...temp, remove: () => {} })
    const retractedAt = clockAfter(SMALL_WORKSPACE).now()
    clock.advance(retractedAt - clock.now())
    await first.client.call("dev.seed", { path: SMALL_WORKSPACE })
    clock.advance(TRUNCATE_QUIET_MS)
    await first.client.call("health", {})
    expect((await first.client.call("health", {})).jobs).toEqual({ pending: 0, running: 0, failed: 0 })
    await first.stop()
    const db = ownConnection(first.core.paths.dbFile)
    expect(history(db).length).toBeGreaterThan(0)
    expect(new Set(history(db).map((version) => version.retracted_at))).toEqual(new Set([isoTime(retractedAt)]))
    return { retractedAt, db }
  }

  /** Lets a core's background work go on until nothing waits in its queue, one job each time its clock lets it. */
  async function idle({ client, platform }: TestCore): Promise<void> {
    for (let turn = 0; turn < 10 && (await client.call("health", {})).jobs.pending > 0; turn++) {
      platform.clock.advance(0)
      await eventLoopTurn()
    }
  }

  test("are kept by a core started a millisecond short of 90 days after, and deleted by one started at 90 days once its queue is idle", async () => {
    const temp = ownTempHome()
    const { retractedAt, db } = await retractedAndStopped(temp)
    const kept = { believed: believed(db), history: history(db) }

    const early = await ownTestCore({ clock: new FakeClock(retractedAt + 7_775_999_999) }, { ...temp, remove: () => {} })
    const facts = await early.client.call("facts.get", { key: "ENG-101" })
    await idle(early)
    expect((await early.client.call("health", {})).jobs).toEqual({ pending: 0, running: 0, failed: 0 })
    expect([believed(db), history(db)]).toEqual([kept.believed, kept.history])
    await early.stop()

    const due = await ownTestCore({ clock: new FakeClock(retractedAt + 7_776_000_000) }, temp)
    await idle(due)

    expect((await due.client.call("health", {})).jobs).toEqual({ pending: 0, running: 0, failed: 0 })
    expect([believed(db), history(db)]).toEqual([kept.believed, []])
    expect(await due.client.call("facts.get", { key: "ENG-101" })).toEqual(facts)
  })

  test("are deleted on a core that runs on by its daily look after they came due, which tells nobody that any facts changed", async () => {
    const temp = ownTempHome()
    const { retractedAt, db } = await retractedAndStopped(temp)
    const kept = { believed: believed(db), versions: history(db).length }
    const testCore = await ownTestCore({ clock: new FakeClock(retractedAt + 7_775_999_999) }, temp)
    const { client, platform } = testCore
    const told: string[][] = []
    client.on("facts.changed", ({ subjectIds }) => void told.push(subjectIds))
    await client.subscribe(["facts.changed"])
    await idle(testCore)
    expect(history(db)).toHaveLength(kept.versions)

    platform.clock.advance(86_400_000)
    await idle(testCore)

    expect((await client.call("health", {})).jobs).toEqual({ pending: 0, running: 0, failed: 0 })
    expect([believed(db), history(db)]).toEqual([kept.believed, []])
    expect(told).toEqual([])
    expect(platform.logger.records.filter((record) => record.event === "facts_pruned")).toEqual([
      { level: "info", scope: "ingest", event: "facts_pruned", fields: { versions: kept.versions, topics: 0, durationMs: 0 } }
    ])
  })
})
