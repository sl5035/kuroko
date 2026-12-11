import { describe, expect, test } from "vitest"
import { isoTime } from "../../src/ingest/encoding"
import { extractUnit, type ExtractSeams } from "../../src/ingest/extract"
import type { ExtractedStatement } from "../../src/ingest/extractPrompt"
import { drain, enqueue, runDue, type RunSummary } from "../../src/ingest/jobs"
import {
  PRUNE_JOB,
  PRUNE_LOOK_EVERY_MS,
  PRUNE_STEP,
  pruneHandlers,
  queuePruneIfDue,
  RETRACTED_KEPT_MS,
  startPruneLooks
} from "../../src/ingest/prune"
import { VERDICT_ROLE } from "../../src/ingest/verdictPrompt"
import { recomputeKey, replaceObjectClaims, type ObjectClaim } from "../../src/ledger/facts"
import { topicIdOf } from "../../src/ledger/ids"
import { subjectTimeline } from "../../src/ledger/timeline"
import { servingModel } from "../../src/models/config"
import { seededRandom, type Random } from "../../src/platform/random"
import { insertClaim, type FactKey } from "../../src/store/claims"
import type { Db } from "../../src/store/database"
import { readHead, type ObjectRef } from "../../src/store/events"
import { FakeClock, MemoryLogger } from "../../src/testing/index"
import { ISSUE_OBJECT, OWNER, said, type Said } from "../ledger/support"
import { CATALOG, openModelBench } from "../models/support"
import { insert } from "../store/migrations/support"
import {
  ACCOUNT,
  believedOf,
  CHANGED,
  CREATED,
  insertFact,
  ISSUE,
  RECORDED,
  retract,
  timelineDatabase
} from "../store/timelineTables/support"
import { append, at, connect, message as messageEvent, START } from "./support"

/** When the store first took the issue in, and a day after it took in the change of owner. */
const FIRST = "2026-10-01T09:31:00.000Z"
const A_DAY_LATER = "2026-10-11T10:06:00.000Z"
/** When the looks begin, in the tests of the looks. */
const CALLED = Date.parse("2027-01-15T00:00:00.000Z")
// The index's own check of itself against the table of names: it throws when the two disagree.
const CHECK_INDEX = "INSERT INTO alias_tri(alias_tri, rank) VALUES ('integrity-check', 1)"

/** What the job and the looks are handed: the timeline's database, a clock at a moment the test names, and a log of their own. */
interface PruneBench {
  db: Db
  clock: FakeClock
  random: Random
  logger: MemoryLogger
}

function openPruneBench(now: string): PruneBench {
  return { db: timelineDatabase(), clock: new FakeClock(Date.parse(now)), random: seededRandom(1), logger: new MemoryLogger() }
}

/** A clock on which each reading of the time that only moves forward is `stepMs` later than the one before, as a real one moves on. */
class SteppingClock extends FakeClock {
  stepMs = 0
  private readings = 0

  override monotonic(): number {
    return super.monotonic() + this.stepMs * this.readings++
  }
}

/** How many rows the connection has changed so far, in any table and by any means. */
function changes({ db }: PruneBench): number {
  return db.get<{ total: number }>("SELECT total_changes() AS total")?.total ?? -1
}

/** The jobs the queue holds, as their rows say. */
function jobs({ db }: PruneBench): unknown[] {
  return db.all("SELECT kind, key, payload_json AS payload, status, run_at AS runAt, last_error AS lastError FROM job ORDER BY created_at")
}

/** The job, waiting to run and due at the bench's time. */
function dueNow({ clock }: PruneBench): unknown {
  return { kind: "prune-facts", key: "prune-facts", payload: "{}", status: "pending", runAt: isoTime(clock.now()), lastError: null }
}

/** The line a run that deleted something logs: on a clock that stands still, it took no time. */
function prunedLine(versions: number, topics: number, durationMs = 0): unknown {
  return { level: "info", scope: "ingest", event: "facts_pruned", fields: { versions, topics, durationMs } }
}

/** When each version believed no more was retracted, oldest first. */
function retractions({ db }: PruneBench): string[] {
  return db
    .all<{ at: string }>("SELECT retracted_at AS at FROM fact WHERE retracted_at IS NOT NULL ORDER BY retracted_at")
    .map((row) => row.at)
}

/** The ids of the topics, in their order. */
function topics({ db }: PruneBench): string[] {
  return db.all<{ id: string }>("SELECT id FROM entity WHERE type = 'topic' ORDER BY id").map((row) => row.id)
}

/** Every stored name, in the order of the names. */
function names({ db }: PruneBench): string[] {
  return db.all<{ alias: string }>("SELECT alias FROM alias ORDER BY alias").map((row) => row.alias)
}

/** Runs the job when it is due, and returns how its runs went. */
function pruneDue(bench: PruneBench): Promise<RunSummary> {
  return drain(bench, pruneHandlers(bench))
}

/** The issue's owner as a change of hands leaves it: Maya's open stretch stops being believed at `at`, when Theo's is folded. */
function handOver({ db }: PruneBench, at: string): void {
  insertClaim(db, said({ value: "maya", at: CREATED, text: "Maya Okafor" }))
  recomputeKey(db, OWNER, FIRST)
  insertClaim(db, said({ value: "theo", at: CHANGED, text: "Theo Brandt" }))
  recomputeKey(db, OWNER, at)
}

/** Stores by hand a version of the issue's due date that stopped being believed at `at`, as a correction leaves one. */
function retractedAt({ db }: PruneBench, at: string): void {
  const id = insertFact(db, { episode: `due-${at}`, value: "2026-11-14", from: CREATED, predicate: "due_date", kind: "date" })
  retract(db, id, at, "restated")
}

/** A message of the chat: an object of its own, which a model reads what was decided from. */
function message(id: string): ObjectRef {
  return { accountId: ACCOUNT, source: "slack", objectId: `message:${id}` }
}

/** Stores a topic, which is of no account, with a name; returns the key of what was decided about it. */
function topic({ db }: PruneBench, id: string, label: string, name: string): FactKey {
  insert(db, "entity", { id, type: "topic", label, created_at: CREATED })
  insert(db, "alias", { target_kind: "entity", target_id: id, alias: name, alias_norm: name.toLowerCase(), kind: "phrase", origin: "code" })
  return { subjectId: id, predicate: "decision" }
}

/** What a message decided about a key, as a model read it. */
function decided(key: FactKey, value: string, at: string, object: ObjectRef): Said {
  return { value, at, tier: 2, kind: "text", key, object }
}

/** A claim as whoever read it from an object hands it on: what `said` makes of it, without the object. */
function read(claim: Said): ObjectClaim {
  const { accountId: _accountId, source: _source, objectId: _objectId, ...rest } = said(claim)
  return rest
}

describe("how long a version of a fact is kept once it stopped being believed", () => {
  test("is 90 days, and a run deletes 200 at most; a core looks once a day whether one has come due", () => {
    expect([RETRACTED_KEPT_MS, PRUNE_STEP, PRUNE_LOOK_EVERY_MS]).toEqual([7_776_000_000, 200, 86_400_000])
    expect(RETRACTED_KEPT_MS).toBe(90 * PRUNE_LOOK_EVERY_MS)
  })
})

describe("the job that prunes the timeline", () => {
  test("is queued 7,776,000,000 ms after a version stopped being believed, and not a millisecond sooner; its run deletes the version", async () => {
    const bench = openPruneBench(RECORDED)
    handOver(bench, RECORDED)
    expect(retractions(bench)).toEqual([RECORDED])

    bench.clock.advance(7_775_999_999)
    const before = changes(bench)
    expect(queuePruneIfDue(bench)).toBe(false)
    await pruneHandlers(bench)[PRUNE_JOB]?.({})
    expect(changes(bench)).toBe(before)
    expect([retractions(bench), jobs(bench)]).toEqual([[RECORDED], []])

    bench.clock.advance(1)
    expect(queuePruneIfDue(bench)).toBe(true)
    expect(jobs(bench)).toEqual([dueNow(bench)])
    expect(await pruneDue(bench)).toEqual({ done: 1, failed: 0 })

    expect([retractions(bench), jobs(bench)]).toEqual([[], []])
    // What is believed stays whatever its age: Maya's stretch until the change, and Theo's since.
    expect(believedOf(bench.db, OWNER)).toBe("maya[10-01T09:30,10-10T10:05) theo[10-10T10:05,open)")
    expect(bench.db.all("SELECT claim_id AS claimId FROM fact_claim WHERE fact_id NOT IN (SELECT id FROM fact)")).toEqual([])
    expect(bench.db.all("SELECT value_key AS value FROM claim ORDER BY value_key")).toEqual([{ value: "maya" }, { value: "theo" }])
    expect(bench.logger.records).toEqual([prunedLine(1, 0)])
  })

  test("logs how long its run took, by the time that only moves forward", async () => {
    const clock = new SteppingClock(Date.parse(RECORDED))
    clock.stepMs = 37
    const bench = { ...openPruneBench(RECORDED), clock }
    handOver(bench, RECORDED)
    clock.advance(RETRACTED_KEPT_MS)

    await pruneHandlers(bench)[PRUNE_JOB]?.({})

    expect([retractions(bench), bench.logger.records]).toEqual([[], [prunedLine(1, 0, 37)]])
  })

  test("is not queued for a version retracted later than the clock reads, as where the clock was set back", async () => {
    const bench = openPruneBench("2026-10-09T10:06:00.000Z")
    handOver(bench, RECORDED)

    expect(queuePruneIfDue(bench)).toBe(false)
    await pruneHandlers(bench)[PRUNE_JOB]?.({})

    expect([retractions(bench), jobs(bench), bench.logger.records]).toEqual([[RECORDED], [], []])
  })

  test("takes a topic that a message read again left with nothing, with its name, once the version it had goes", async () => {
    const bench = openPruneBench(RECORDED)
    const { db } = bench
    const retries = topic(bench, "topic-retries", "What is the retry cap?", "retry cap")
    insertClaim(db, said(decided(retries, "5", CREATED, message("A"))))
    recomputeKey(db, retries, FIRST)
    // The message is read again and says nothing more: what it decided stops being believed, and nothing speaks of the topic.
    replaceObjectClaims(db, message("A"), [], RECORDED)
    expect(db.all("SELECT retract_reason AS why FROM fact WHERE subject_id = ?", retries.subjectId)).toEqual([{ why: "gone" }])

    bench.clock.advance(7_775_999_999)
    await pruneHandlers(bench)[PRUNE_JOB]?.({})
    expect([topics(bench), names(bench), retractions(bench)]).toEqual([["topic-retries"], ["retry cap"], [RECORDED]])

    bench.clock.advance(1)
    expect(queuePruneIfDue(bench)).toBe(true)
    expect(await pruneDue(bench)).toEqual({ done: 1, failed: 0 })

    expect([topics(bench), names(bench), retractions(bench)]).toEqual([[], [], []])
    expect(() => db.exec(CHECK_INDEX)).not.toThrow()
    expect(bench.logger.records).toEqual([prunedLine(1, 1)])
    bench.logger.assertNoContent(["What is the retry cap?", "retry cap", retries.subjectId])
  })

  test("leaves a topic a version still names, one a claim speaks of, and an issue left with nothing: only a topic is made of what was said", async () => {
    const bench = openPruneBench(RECORDED)
    const { db } = bench
    // Decided one way, read again saying another at the moment the history begins, and read again saying nothing a day later.
    const reviewer = topic(bench, "topic-reviewer", "Who reviews?", "review duty")
    insertClaim(db, said(decided(reviewer, "maya", CREATED, message("B"))))
    recomputeKey(db, reviewer, FIRST)
    replaceObjectClaims(db, message("B"), [read(decided(reviewer, "theo", CHANGED, message("B")))], RECORDED)
    replaceObjectClaims(db, message("B"), [], A_DAY_LATER)
    // What one message decided went with it, and another message's claim, not yet folded, speaks of the topic still.
    const cutover = topic(bench, "topic-cutover", "When is the cutover?", "cutover day")
    insertClaim(db, said(decided(cutover, "friday", CREATED, message("C"))))
    recomputeKey(db, cutover, FIRST)
    replaceObjectClaims(db, message("C"), [], RECORDED)
    insertClaim(db, said(decided(cutover, "monday", CHANGED, message("D"))))
    // The issue's own record is read again with nothing: no claim speaks of it, and only history names it.
    insertClaim(db, said({ value: "maya", at: CREATED }))
    recomputeKey(db, OWNER, FIRST)
    replaceObjectClaims(db, ISSUE_OBJECT, [], RECORDED)
    expect(retractions(bench)).toEqual([RECORDED, RECORDED, RECORDED, A_DAY_LATER])

    bench.clock.advance(RETRACTED_KEPT_MS)
    expect(queuePruneIfDue(bench)).toBe(true)
    expect(await pruneDue(bench)).toEqual({ done: 1, failed: 0 })

    expect(retractions(bench)).toEqual([A_DAY_LATER])
    expect(db.all("SELECT subject_id AS subjectId, value_key AS value FROM fact")).toEqual([
      { subjectId: reviewer.subjectId, value: "theo" }
    ])
    expect(topics(bench)).toEqual(["topic-cutover", "topic-reviewer"])
    expect(names(bench)).toEqual(["cutover day", "review duty"])
    expect(db.all("SELECT id FROM entity WHERE type = 'issue'")).toEqual([{ id: ISSUE }])
    expect(bench.logger.records).toEqual([prunedLine(3, 0)])
  })

  test("takes every topic a run leaves with nothing, with its names, whatever else the run deleted before it", async () => {
    const bench = openPruneBench(RECORDED)
    const { db } = bench
    // The issue's first owner stops being believed first, so a run deletes that version before either topic's.
    handOver(bench, RECORDED)
    const alerts = topic(bench, "topic-alerts", "Who mutes the alerts?", "alert noise")
    const freeze = topic(bench, "topic-freeze", "When does the freeze begin?", "code freeze")
    insertClaim(db, said(decided(alerts, "on-call", CREATED, message("E"))))
    insertClaim(db, said(decided(freeze, "friday", CREATED, message("F"))))
    for (const key of [alerts, freeze]) recomputeKey(db, key, FIRST)
    // Each message is read again a day later and says nothing more: neither topic is spoken of, and each has its one version.
    for (const id of ["E", "F"]) replaceObjectClaims(db, message(id), [], A_DAY_LATER)
    expect(retractions(bench)).toEqual([RECORDED, A_DAY_LATER, A_DAY_LATER])

    bench.clock.advance(Date.parse(A_DAY_LATER) - Date.parse(RECORDED) + RETRACTED_KEPT_MS)
    expect(queuePruneIfDue(bench)).toBe(true)
    expect(await pruneDue(bench)).toEqual({ done: 1, failed: 0 })

    expect([topics(bench), names(bench), retractions(bench)]).toEqual([[], [], []])
    expect(db.all("SELECT id FROM entity WHERE type = 'issue'")).toEqual([{ id: ISSUE }])
    expect(() => db.exec(CHECK_INDEX)).not.toThrow()
    expect(bench.logger.records).toEqual([prunedLine(3, 2)])
    bench.logger.assertNoContent(["Who mutes the alerts?", "alert noise", "When does the freeze begin?", "code freeze"])
  })

  test("takes a topic a message read again left with nothing once its decision is due, its question gone with its claim at the reading", async () => {
    const models = openModelBench({ clock: new FakeClock(START) })
    connect(models.db, ACCOUNT)
    const bench: PruneBench = { db: models.db, clock: models.clock, random: seededRandom(1), logger: new MemoryLogger() }
    const extractionModel = (): string | null => servingModel("extract", models.settings, models.secrets, CATALOG)?.model ?? null
    const verdictModel = (): string | null => servingModel(VERDICT_ROLE, models.settings, models.secrets, CATALOG)?.model ?? null
    const seams: ExtractSeams = { ...bench, logger: models.logger, models: models.runner, extractionModel, verdictModel }
    const unit = { accountId: ACCOUNT, source: "slack", unitKey: `window:C-launch:${at(30)}` }
    const text = "Decision: cap webhook retries at 3."
    const quote = "cap webhook retries at 3"
    const statement: ExtractedStatement = {
      line: 1,
      quote,
      basis: "The message settles the cap.",
      speech_act: "decides",
      subject: "new",
      new_topic: "What is the webhook retry cap?",
      predicate: "decision",
      value: quote,
      person: "",
      date_phrase: "",
      date_iso: "",
      since_phrase: "",
      since_iso: "",
      replaces: ""
    }
    append(bench, [messageEvent("m-cap", { createdAt: at(30), text })], { accountId: ACCOUNT })
    models.openai.extractReply([JSON.stringify({ claims: [statement] })])
    const first = await extractUnit(seams, unit, { budget: "unprompted" })
    const asked = bench.db.all("SELECT question FROM decision_question")
    const object = { accountId: ACCOUNT, source: "slack", objectId: "m-cap" }
    const quoteStart = text.indexOf(quote)
    const topic = topicIdOf({
      ...object,
      eventSeq: readHead(bench.db, object)?.latestSeq ?? -1,
      quoteStart,
      quoteEnd: quoteStart + quote.length
    })
    // The message is edited to settle nothing, and its stretch read again finds no decision in it.
    append(bench, [messageEvent("m-cap", { createdAt: at(30), text: "Retries are still open." }, { occurredAt: at(40) })], {
      accountId: ACCOUNT
    })
    models.openai.extractReply([JSON.stringify({ claims: [] })])
    const again = await extractUnit(seams, unit, { budget: "unprompted" })
    const left = bench.db.all("SELECT question FROM decision_question")

    bench.clock.advance(7_775_999_999)
    await pruneHandlers(bench)[PRUNE_JOB]?.({})
    const kept = { topics: topics(bench), retractions: retractions(bench) }
    bench.clock.advance(1)
    expect(queuePruneIfDue(bench)).toBe(true)
    expect(await pruneDue(bench)).toEqual({ done: 1, failed: 0 })

    expect([first, again]).toMatchObject([
      { outcome: "read", stored: 1 },
      { outcome: "read", stored: 0 }
    ])
    expect([asked, left]).toEqual([[{ question: "What is the webhook retry cap?" }], []])
    expect(kept).toEqual({ topics: [topic], retractions: [at(0)] })
    expect([topics(bench), retractions(bench)]).toEqual([[], []])
    expect(bench.db.all("SELECT id FROM fact WHERE subject_id = ?", topic)).toEqual([])
    expect(bench.logger.records).toEqual([prunedLine(1, 1)])
  })

  test("deletes 200 versions a run, the oldest, and has itself run once more while more are due", async () => {
    const base = Date.parse("2026-11-01T00:00:00.000Z")
    const bench = openPruneBench(isoTime(base + 200 + RETRACTED_KEPT_MS))
    for (let version = 0; version < 201; version++) retractedAt(bench, isoTime(base + version))
    expect(queuePruneIfDue(bench)).toBe(true)

    expect(await runDue(bench, pruneHandlers(bench), { limit: 1 })).toEqual({ done: 1, failed: 0 })
    expect(retractions(bench)).toEqual([isoTime(base + 200)])
    expect(jobs(bench)).toEqual([dueNow(bench)])
    expect(await runDue(bench, pruneHandlers(bench), { limit: 1 })).toEqual({ done: 1, failed: 0 })

    expect([retractions(bench), jobs(bench)]).toEqual([[], []])
    expect(bench.logger.records).toEqual([prunedLine(200, 0), prunedLine(1, 0)])
  })

  test("deletes 200 that are due in one run, finds none due after them, and leaves no job", async () => {
    const base = Date.parse("2026-11-01T00:00:00.000Z")
    const bench = openPruneBench(isoTime(base + 199 + RETRACTED_KEPT_MS))
    for (let version = 0; version < 200; version++) retractedAt(bench, isoTime(base + version))
    // One more stopped being believed a millisecond after the last of them: it is not due yet.
    retractedAt(bench, isoTime(base + 200))
    expect(queuePruneIfDue(bench)).toBe(true)

    expect(await runDue(bench, pruneHandlers(bench), { limit: 1 })).toEqual({ done: 1, failed: 0 })

    expect([retractions(bench), jobs(bench)]).toEqual([[isoTime(base + 200)], []])
    expect(bench.logger.records).toEqual([prunedLine(200, 0)])
  })

  test("leaves what the timeline gives of the subject as it was", async () => {
    const bench = openPruneBench(RECORDED)
    handOver(bench, RECORDED)
    const before = subjectTimeline(bench.db, ISSUE)
    expect(before?.keys.map(({ predicate, history }) => [predicate, history.length])).toEqual([["owner", 2]])

    bench.clock.advance(RETRACTED_KEPT_MS)
    queuePruneIfDue(bench)
    expect(await pruneDue(bench)).toEqual({ done: 1, failed: 0 })

    expect(retractions(bench)).toEqual([])
    expect(subjectTimeline(bench.db, ISSUE)).toEqual(before)
  })

  test("refuses a request that holds anything, and deletes nothing for it", async () => {
    const bench = openPruneBench(RECORDED)
    handOver(bench, RECORDED)
    bench.clock.advance(RETRACTED_KEPT_MS)
    enqueue(bench, { kind: PRUNE_JOB, key: PRUNE_JOB, payload: { before: RECORDED } })

    expect(await runDue(bench, pruneHandlers(bench), { limit: 1 })).toEqual({ done: 0, failed: 1 })

    expect(jobs(bench)).toMatchObject([{ status: "pending", lastError: "ZodError" }])
    expect(retractions(bench)).toEqual([RECORDED])
  })
})

describe("startPruneLooks", () => {
  test("looks a day after it is called and each day after, and queues the job and wakes the queue only when a version is due", async () => {
    const bench = openPruneBench(isoTime(CALLED))
    // Versions retracted so as to come due a millisecond after the call, a millisecond after the first look, and one after the third.
    const comingDue = (ms: number): string => isoTime(CALLED + ms - RETRACTED_KEPT_MS)
    for (const ms of [1, 86_400_001, 259_200_001]) retractedAt(bench, comingDue(ms))
    let wakes = 0
    const stop = startPruneLooks({ ...bench, wake: () => void (wakes += 1) })

    bench.clock.advance(86_399_999)
    expect([jobs(bench), wakes]).toEqual([[], 0])
    bench.clock.advance(1)
    expect([jobs(bench), wakes]).toEqual([[dueNow(bench)], 1])
    expect(await pruneDue(bench)).toEqual({ done: 1, failed: 0 })
    expect(retractions(bench)).toEqual([comingDue(86_400_001), comingDue(259_200_001)])

    bench.clock.advance(86_399_999)
    expect([jobs(bench), wakes]).toEqual([[], 1])
    bench.clock.advance(1)
    expect([jobs(bench), wakes]).toEqual([[dueNow(bench)], 2])
    expect(await pruneDue(bench)).toEqual({ done: 1, failed: 0 })
    expect(retractions(bench)).toEqual([comingDue(259_200_001)])

    // The third look finds only a version that is not due yet: it queues nothing and wakes nobody.
    bench.clock.advance(86_400_000)
    expect([jobs(bench), wakes]).toEqual([[], 2])

    stop()
    retractedAt(bench, isoTime(bench.clock.now() - RETRACTED_KEPT_MS))
    bench.clock.advance(86_400_000)
    expect([jobs(bench), wakes]).toEqual([[], 2])
  })

  test("does not look at its call: a version due then waits for the first look", () => {
    const bench = openPruneBench(isoTime(CALLED))
    retractedAt(bench, isoTime(CALLED - RETRACTED_KEPT_MS))
    let wakes = 0

    const stop = startPruneLooks({ ...bench, wake: () => void (wakes += 1) })

    expect([jobs(bench), wakes]).toEqual([[], 0])
    bench.clock.advance(86_399_999)
    expect([jobs(bench), wakes]).toEqual([[], 0])
    bench.clock.advance(1)
    expect([jobs(bench), wakes]).toEqual([[dueNow(bench)], 1])
    stop()
  })

  test("logs a look that fails by the name of its error, and looks again a day later", () => {
    const bench = openPruneBench(isoTime(CALLED))
    retractedAt(bench, isoTime(CALLED - RETRACTED_KEPT_MS))
    let wakes = 0
    const stop = startPruneLooks({ ...bench, wake: () => void (wakes += 1) })
    // The queue refuses the job the first look asks for.
    bench.db.exec("CREATE TRIGGER refuse_job BEFORE INSERT ON job BEGIN SELECT RAISE(ABORT, 'refused by the test'); END")

    bench.clock.advance(86_400_000)
    expect([jobs(bench), wakes]).toEqual([[], 0])
    expect(bench.logger.records).toEqual([
      { level: "error", scope: "ingest", event: "prune_look_failed", fields: { error: "Error", code: "ERR_SQLITE_ERROR" } }
    ])

    bench.db.exec("DROP TRIGGER refuse_job")
    bench.clock.advance(86_400_000)
    expect([jobs(bench), wakes]).toEqual([[dueNow(bench)], 1])
    stop()
  })
})
