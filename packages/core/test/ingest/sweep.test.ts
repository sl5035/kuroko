import { sourceSecretName } from "@kuroko/protocol"
import { describe, expect, test } from "vitest"
import { sourceEventSchema, type Connector, type EventKind, type ItemRef, type SourceEvent } from "../../src/connectors/contract"
import {
  AuthFailedError,
  CursorExpiredError,
  ForbiddenError,
  RateLimitedError,
  SchemaDriftError,
  SecretNotHeldError,
  StreamGoneError,
  UnavailableError
} from "../../src/connectors/errors"
import type { ConnectorEntry } from "../../src/connectors/registry"
import { queueStreams, STREAM_JOBS, SWEEP_JOB, sweepRequest } from "../../src/ingest/accounts"
import { createFirstReads } from "../../src/ingest/firstReads"
import { enqueue, runDue, type JobHandlers, type RunSummary } from "../../src/ingest/jobs"
import { queueRefetches, refetchHandlers } from "../../src/ingest/refetch"
import { queueReads } from "../../src/ingest/schedule"
import {
  isHeldBack,
  queueSweeps,
  SWEEP_BRAKE_ITEMS,
  SWEEP_BRAKE_SHARE,
  SWEEP_EVERY_MS,
  SWEEP_RUN_STEPS,
  sweepHandlers,
  sweepNow
} from "../../src/ingest/sweep"
import { createAccountStops, LIMITED_WAIT_MS, syncHandlers, type AccountStops, type SyncJobSeams } from "../../src/ingest/syncJob"
import {
  beginComparing,
  beginListing,
  beginSweep,
  compareStep,
  confirmSweep,
  deleteAccountJobs,
  endSweep,
  giveUpSweep,
  hasSweepItemsToRead,
  leaseJob,
  markStreamOk,
  openJob,
  planSweep,
  readAccountState,
  readFailure,
  readHead,
  readStream,
  readSweep,
  releaseJobs,
  saveAccountConfig,
  saveFailure,
  saveLimit,
  setAccountPaused,
  storeListedPage,
  streamBlockedBy,
  type Db,
  type FailureRef,
  type StreamRef,
  type SweepPhase
} from "../../src/store"
import { ScriptedSource, type ScriptedStream } from "../../src/testing/index"
import { eventLoopTurn } from "../server/support"
import {
  afterMs,
  append,
  at,
  comment,
  HOUR,
  issue,
  NEVER,
  openTrackerBench,
  removal,
  storedEvents,
  TRACKER_ACCOUNT,
  TRACKER_TOKEN,
  TurnHoldingClock,
  type Bench,
  type TrackerBench
} from "./support"

// The account a tracker bench holds as the core's own, and the stream most tests sweep.
const OWN = TRACKER_ACCOUNT
const ISSUES: StreamRef = { accountId: OWN, stream: "issues" }
const COMMENTS: StreamRef = { accountId: OWN, stream: "comments" }
const DAY = 86_400_000
// The source the tracker's events name, which is what the store holds its objects under.
const SOURCE = "linear"
// The most jobs a test lets run one after another before it takes one to be asking for itself without end.
const MOST_RUNS = 20

/** A bench whose account reads the named streams of a tracker that goes by `linear`. Nothing is queued. */
function benchReading(...streams: string[]): TrackerBench {
  return openTrackerBench(new ScriptedSource({ source: "linear" }), streams)
}

/** The time so many milliseconds after a tracker bench's clock started. */
function after(ms: number): string {
  return afterMs(HOUR + ms)
}

/** The sweeps the queue holds: the stream each is about, and how it stands. */
function sweeps(db: Db): unknown[] {
  return db.all(
    "SELECT json_extract(payload_json, '$.stream') AS stream, status, run_at AS runAt FROM job WHERE kind = 'sweep' ORDER BY key"
  )
}

/** A sweep as the queue holds it while it waits for its time, so many milliseconds after the bench's clock started. */
function waiting(stream: string, dueAfterMs: number) {
  return { stream, status: "pending", runAt: after(dueAfterMs) }
}

/**
 * Takes a stream's sweep to a phase by the store's own steps, at the bench's start: planned for `dueAt`, and where the phase
 * is one of a sweep that has ended, ended so a day on.
 */
function sweepIn(db: Db, ref: StreamRef, phase: SweepPhase, dueAt = after(0)): void {
  planSweep(db, ref, { dueAt, at: after(0) })
  if (phase === "idle") return
  beginSweep(db, ref, after(0))
  if (phase === "clearing") return
  beginListing(db, ref, after(0))
  if (phase === "listing") return
  beginComparing(db, ref, after(0))
  if (phase === "comparing") return
  endSweep(db, ref, { phase, dueAt: after(DAY), at: after(0) })
}

/** What a test of the job works at: a bench whose account reads streams of a tracker, and the jobs' seams over it. */
interface Desk {
  bench: TrackerBench
  tracker: ScriptedSource
  stops: AccountStops
  seams: SyncJobSeams
  /** The ids of the answers a job told of as having lost what they said, reading by reading. */
  erased: string[][]
  /** The ids of the accounts a job told of, in order. */
  changed: string[]
}

/** A desk whose account reads the named streams of a tracker that lists the kinds given: issues, unless a test says otherwise. */
function openDesk(streams: readonly string[] = ["issues"], listed: EventKind[] = ["issue"]): Desk {
  const tracker = new ScriptedSource({ source: SOURCE, capabilities: { listed } })
  const bench = openTrackerBench(tracker, streams)
  const stops = createAccountStops()
  const erased: string[][] = []
  const changed: string[] = []
  const seams: SyncJobSeams = {
    ...bench.seams,
    stops,
    onAnswersErased(answerIds) {
      erased.push(answerIds)
    },
    onFactsChanged() {},
    onChanged(accountId) {
      changed.push(accountId)
    },
    firstReads: createFirstReads(bench)
  }
  return { bench, tracker, stops, seams, erased, changed }
}

/** Stores events in a stream of the account as a read that reached its window's end leaves them, and plans its first sweep. */
function readThrough({ bench }: Desk, stream: string, events: SourceEvent[]): void {
  append(bench, events, { accountId: OWN, stream })
  markStreamOk(bench.db, { accountId: OWN, stream }, { windowEnd: after(0), at: after(0) })
  queueSweeps(bench, OWN, [stream])
}

/** The ids of so many issues of the tracker: `issue-0000`, `issue-0001` and on. */
function idsOf(count: number): string[] {
  return Array.from({ length: count }, (_, index) => `issue-${String(index).padStart(4, "0")}`)
}

/** An issue of the tracker for each id, as a read first stored it. */
function issuesOf(objectIds: readonly string[]): SourceEvent[] {
  return objectIds.map((objectId) => issue(objectId))
}

/** A page of a listing that names each id as an issue. */
function page(objectIds: readonly string[]): ItemRef[] {
  return objectIds.map((objectId) => ({ objectId, kind: "issue" }))
}

/** The ids as pages of two each, in order. */
function pagesOf(objectIds: readonly string[]): ItemRef[][] {
  return Array.from({ length: Math.ceil(objectIds.length / 2) }, (_, index) => page(objectIds.slice(2 * index, 2 * index + 2)))
}

/** The event of an object under the other of an item's two kinds: an issue's once it became a pull request. */
function asKind(event: SourceEvent, kind: "issue" | "pull_request"): SourceEvent {
  return sourceEventSchema.parse({ ...event, kind })
}

/**
 * The handlers of the three kinds of job about a stream on the seams given, with the tracker's entry in its place where a
 * test wraps it.
 */
function handlersOf(seams: SyncJobSeams, entry?: ConnectorEntry<"fixture">): JobHandlers {
  const built = entry === undefined ? seams : { ...seams, connectors: { ...seams.connectors, fixture: entry } }
  return { ...syncHandlers(built), ...refetchHandlers(built), ...sweepHandlers(built) }
}

/**
 * Runs the jobs about the account's streams that are due, one at a time, until none is; one that keeps asking for itself
 * fails the test.
 */
async function jobsDue({ bench, seams }: Desk, entry?: ConnectorEntry<"fixture">): Promise<void> {
  const handlers = handlersOf(seams, entry)
  for (let ran = 0; ran < MOST_RUNS; ran++) {
    const summary = await runDue(bench, handlers, { limit: 1 })
    if (summary.done + summary.failed === 0) return
  }
  throw new Error(`a job was still due after ${MOST_RUNS} runs`)
}

/** Runs the job about the account's streams that is due first, as the background work does: one job, and how it went. */
function runOne({ bench, seams }: Desk, entry?: ConnectorEntry<"fixture">): Promise<RunSummary> {
  return runDue(bench, handlersOf(seams, entry), { limit: 1 })
}

/**
 * Lets a run that was just started go on to where it waits on its source: one turn of the event loop, and one more for each
 * step it takes on the way. Only then is its timer set, and only a timer that is set runs when the clock moves.
 */
async function turns({ bench }: Desk, count: number): Promise<void> {
  for (let turn = 0; turn < count; turn++) await bench.clock.turn()
}

/**
 * Starts the job that is due first on a clock that holds each turn the run gives the event loop until the test lets it go.
 * The clock is the run's own, at the bench's time.
 */
function runHolding({ bench, seams }: Desk): { clock: TurnHoldingClock; running: Promise<RunSummary> } {
  const clock = new TurnHoldingClock(bench.clock.now())
  return { clock, running: runDue(bench, handlersOf({ ...seams, clock }), { limit: 1 }) }
}

/** The tracker's entry with each connector it builds changed as `change` says: what no script makes a connector do. */
function rebuilt(tracker: ScriptedSource, change: (connector: Connector) => Connector): ConnectorEntry<"fixture"> {
  const { entry } = tracker
  return { ...entry, build: (options) => change(entry.build(options)) }
}

/** A connector's listing, bound to it. */
function listingOf(connector: Connector): NonNullable<Connector["listIds"]> {
  const list = connector.listIds?.bind(connector)
  if (list === undefined) throw new Error("a scripted source lists")
  return list
}

/** The cursors the tracker's listing was asked from, call by call. */
function listedFrom(tracker: ScriptedSource): unknown[] {
  return tracker.calls.flatMap((call) => (call.method === "listIds" ? [call.cursor] : []))
}

/** The ids the tracker was asked for by id, call by call. */
function fetched(tracker: ScriptedSource): string[][] {
  return tracker.calls.flatMap((call) => (call.method === "fetch" ? [call.items.map((item) => item.objectId)] : []))
}

/** The tracker's reads by id, call by call: the stream each asked in, and each item with the kind it was asked as. */
function askedById(tracker: ScriptedSource): [stream: string, items: ItemRef[]][] {
  return tracker.calls.flatMap((call) => (call.method === "fetch" ? [[call.stream, call.items] satisfies [string, ItemRef[]]] : []))
}

/** The newest version the store holds of an object of the tracker in the account. */
function headOf(db: Db, objectId: string) {
  return readHead(db, { accountId: OWN, source: SOURCE, objectId })
}

/** The ids of the objects the store holds live, in order. */
function live(db: Db): string[] {
  return db
    .all<{ objectId: string }>("SELECT object_id AS objectId FROM object_head WHERE op = 'upsert' ORDER BY object_id")
    .map((row) => row.objectId)
}

/** Each version the log holds of an object, oldest first: what it did, how it was come by, and whether it keeps its content. */
function versionsOf(db: Db, objectId: string): unknown[] {
  return db.all("SELECT op, via, payload_json IS NOT NULL AS kept FROM source_event WHERE object_id = ? ORDER BY seq", objectId)
}

/** The text of the newest version the log holds of an object. */
function newestText(db: Db, objectId: string): unknown {
  return db.get<{ text: unknown }>(
    "SELECT json_extract(payload_json, '$.text') AS text FROM source_event WHERE object_id = ? ORDER BY seq DESC LIMIT 1",
    objectId
  )?.text
}

/** Leaves so many ids gathered for the account's issues, as the listing of the sweep before leaves what it named. */
function gatheredBefore(db: Db, count: number): void {
  const objectIds = Array.from({ length: count }, (_, index) => `listed-${index}`)
  storeListedPage(db, ISSUES, { source: SOURCE, objectIds, cursor: 1, at: after(0) })
}

/** How many ids the sweeps of the account's issues have gathered. */
function countGathered(db: Db): number | undefined {
  const { accountId, stream } = ISSUES
  return db.get<{ ids: number }>("SELECT count(*) AS ids FROM sweep_item WHERE account_id = ? AND stream = ?", accountId, stream)?.ids
}

/** How the job of the sweep of the account's issues stands, with the tries of it that failed since its last run that did not. */
function sweepJob(db: Db): unknown {
  return db.get("SELECT status, attempts, run_at AS runAt FROM job WHERE kind = 'sweep' AND key = ?", sweepRequest(OWN, ISSUES.stream).key)
}

/** The re-reads the queue holds: the stream each is about, and how it stands. */
function rereads(db: Db): unknown[] {
  return db.all(
    "SELECT json_extract(payload_json, '$.stream') AS stream, status, run_at AS runAt FROM job WHERE kind = 'refetch' ORDER BY key"
  )
}

/** The records of the sweep's runs, in order. */
function sweepRecords({ logger }: Bench): unknown[] {
  return logger.records.filter((record) => record.event === "sweep_run")
}

/** The record of a run of the sweep of the bench's account, which took no time on its clock unless `fields` says so. */
function sweepRecord(fields: Record<string, number | string>) {
  return { level: "info", scope: "ingest", event: "sweep_run", fields: { accountId: OWN, source: "fixture", durationMs: 0, ...fields } }
}

/** The fields of the re-read's records, run by run. */
function rereadRecords({ logger }: Bench): unknown[] {
  return logger.records.flatMap(({ event, fields }) => (event === "refetch_run" ? [fields] : []))
}

/** What the queue logged of each job whose handler threw: its kind, and the code it threw with. */
function jobFailures({ logger }: Bench): unknown[] {
  return logger.records.flatMap(({ event, fields }) => (event === "job_failed" ? [{ kind: fields.kind, error: fields.error }] : []))
}

// The issues a stream holds when its own read is refused, and the one of them that waits to be read again by id.
const HELD = ["i1", "i2", "i3", "b"]
const SET_ASIDE: FailureRef = { ...ISSUES, source: SOURCE, kind: "issue", objectId: "b" }

/**
 * Reads the account's issues through with `i1`, `i2`, `i3` and `b`, sets `b` aside and due with its re-read asked for, and
 * plans the stream's first sweep a day on. Answers the stream's script, for the test to go on with.
 */
function readWithOneSetAside(desk: Desk): ScriptedStream {
  readThrough(desk, "issues", issuesOf(HELD))
  saveFailure(desk.bench.db, SET_ASIDE, { reason: "item_unread", attempts: 1, at: after(0), nextAt: after(0) })
  queueRefetches(desk.bench, OWN, ["issues"])
  return desk.tracker.stream("issues")
}

/** Asks for the read of the account's issues and runs it alone, before anything else that is due: the test scripts how it ends. */
async function readAlone({ bench, seams }: Desk): Promise<void> {
  queueStreams(bench, OWN, ["issues"])
  await runDue(bench, syncHandlers(seams), { limit: 1 })
}

/** Has a stream answer as Linear does for a team its key no longer shows: a listing that names nothing, and each issue hidden by id. */
function asAGoneTeam(script: ScriptedStream, objectIds: readonly string[]): void {
  script.lists()
  for (const objectId of objectIds) script.answers(objectId, "hidden")
}

/** Runs the re-reads and the sweeps that are due, one at a time, until none is: a read that is due waits for the test to run it. */
async function besideTheReadDue({ bench, seams }: Desk): Promise<void> {
  const handlers = { ...refetchHandlers(seams), ...sweepHandlers(seams) }
  for (let ran = 0; ran < MOST_RUNS; ran++) {
    const summary = await runDue(bench, handlers, { limit: 1 })
    if (summary.done + summary.failed === 0) return
  }
  throw new Error(`a job was still due after ${MOST_RUNS} runs`)
}

/**
 * Runs the jobs that are due as `jobsDue` does, with 1 ms passing before each, as on a real clock: a job that asks for itself
 * again is then due after one that was asked for before it ran.
 */
async function jobsDueAsTimePasses({ bench, seams }: Desk): Promise<void> {
  const handlers = handlersOf(seams)
  for (let ran = 0; ran < MOST_RUNS; ran++) {
    bench.clock.advance(1)
    const summary = await runDue(bench, handlers, { limit: 1 })
    if (summary.done + summary.failed === 0) return
  }
  throw new Error(`a job was still due after ${MOST_RUNS} runs`)
}

describe("isHeldBack", () => {
  test("the brake holds a sweep back that missed more than 20 items and more than a fifth of what it judged", () => {
    const counts: [missing: number, judged: number][] = [
      [20, 30],
      [21, 30],
      [21, 104],
      [21, 105],
      [200, 1_000],
      [201, 1_000],
      [21, 21],
      [0, 0]
    ]

    expect(counts.map(([missing, judged]) => isHeldBack(missing, judged))).toEqual([false, true, true, false, false, true, true, false])
    expect([SWEEP_BRAKE_ITEMS, SWEEP_BRAKE_SHARE, SWEEP_EVERY_MS]).toEqual([20, 5, 86_400_000])
  })
})

describe("queueSweeps", () => {
  test("a stream's first sweep is planned a day on, and its job waits until then", () => {
    const bench = benchReading("issues", "comments", "docs")
    const { db } = bench

    queueSweeps(bench, OWN, ["issues", "comments"])

    expect(readSweep(db, ISSUES)).toEqual({
      phase: "idle",
      dueAt: after(DAY),
      startedSeq: null,
      cursor: null,
      position: null,
      judged: 0,
      missing: 0,
      heldAt: null,
      failed: null
    })
    expect(sweeps(db)).toEqual([waiting("comments", DAY), waiting("issues", DAY)])
    // A stream the account reads that was not named is left to whoever names it.
    expect(readSweep(db, { accountId: OWN, stream: "docs" })).toBeUndefined()
  })

  test("a job that waits keeps its time, and so does the plan", () => {
    const bench = benchReading("issues")
    const { db, clock } = bench
    queueSweeps(bench, OWN, ["issues"])
    const planned = { sweep: readSweep(db, ISSUES), jobs: sweeps(db) }
    clock.advance(HOUR)

    queueSweeps(bench, OWN, ["issues"])

    expect(planned.jobs).toEqual([waiting("issues", DAY)])
    expect({ sweep: readSweep(db, ISSUES), jobs: sweeps(db) }).toEqual(planned)
  })

  test("a sweep under way whose job waits out an unavailable source is not asked for sooner", () => {
    const bench = benchReading("issues")
    const { db, clock } = bench
    sweepIn(db, ISSUES, "listing")
    // As a run that found its source unavailable asks for itself.
    enqueue(bench, { ...sweepRequest(OWN, "issues"), delayMs: 1_800_000 })
    clock.advance(1_000)

    queueSweeps(bench, OWN, ["issues"])

    expect(sweeps(db)).toEqual([waiting("issues", 1_800_000)])
  })

  test("where the job is gone it is asked for again for the time the sweep is due", () => {
    const bench = benchReading("issues")
    const { db, clock } = bench
    queueSweeps(bench, OWN, ["issues"])
    // As a pause leaves it: the job is deleted, and the sweep's row stays.
    deleteAccountJobs(db, STREAM_JOBS, OWN)
    clock.advance(HOUR)

    queueSweeps(bench, OWN, ["issues"])

    // Due a day after the first call, and not a day after the second.
    expect(readSweep(db, ISSUES)?.dueAt).toBe(after(DAY))
    expect(sweeps(db)).toEqual([waiting("issues", DAY)])
  })

  test("a due time that has passed is now", () => {
    const bench = benchReading("issues")
    const { db, clock } = bench
    queueSweeps(bench, OWN, ["issues"])
    deleteAccountJobs(db, STREAM_JOBS, OWN)
    clock.advance(DAY + HOUR)

    queueSweeps(bench, OWN, ["issues"])

    expect(readSweep(db, ISSUES)?.dueAt).toBe(after(DAY))
    expect(sweeps(db)).toEqual([waiting("issues", DAY + HOUR)])
  })

  test.each<SweepPhase>(["clearing", "listing", "comparing"])("a sweep that was cut short while %s is asked for at once", (phase) => {
    const bench = benchReading("issues")
    const { db, clock } = bench
    // Due a day on, as a clock that was set back leaves it: a sweep under way goes on whatever its due time says.
    sweepIn(db, ISSUES, phase, after(DAY))
    clock.advance(HOUR)

    queueSweeps(bench, OWN, ["issues"])

    expect(sweeps(db)).toEqual([waiting("issues", HOUR)])
    expect(readSweep(db, ISSUES)).toMatchObject({ phase, dueAt: after(DAY) })
  })

  test.each<[string, SweepPhase]>([
    ["held back", "held"],
    ["handed to the re-read", "reading"]
  ])("a sweep %s is asked for at its due time", (_what, phase) => {
    const bench = benchReading("issues")
    const { db, clock } = bench
    sweepIn(db, ISSUES, phase)
    clock.advance(HOUR)

    queueSweeps(bench, OWN, ["issues"])

    expect(sweeps(db)).toEqual([waiting("issues", DAY)])
    expect(readSweep(db, ISSUES)).toMatchObject({ phase, dueAt: after(DAY) })
  })

  test("a job that is under way is asked to run once more: at once where its sweep is under way, and at its due time where not", () => {
    const bench = benchReading("issues", "comments")
    const { db, clock } = bench
    sweepIn(db, ISSUES, "listing", after(DAY))
    sweepIn(db, COMMENTS, "idle", after(DAY))
    for (const ref of [ISSUES, COMMENTS]) {
      enqueue(bench, sweepRequest(OWN, ref.stream))
      const job = openJob(db, SWEEP_JOB, sweepRequest(OWN, ref.stream).key)
      if (job === undefined || !leaseJob(db, job.id, { until: after(HOUR), at: after(0) })) throw new Error("the job could not be held")
    }
    const held = sweeps(db)
    clock.advance(1_000)

    queueSweeps(bench, OWN, ["issues", "comments"])

    expect(held).toEqual([
      { stream: "comments", status: "running", runAt: after(0) },
      { stream: "issues", status: "running", runAt: after(0) }
    ])
    // Pending again while its runner still holds it, it runs once more when that run has ended.
    expect(sweeps(db)).toEqual([waiting("comments", DAY), waiting("issues", 1_000)])
  })
})

describe("sweepNow", () => {
  test("sweepNow makes a stream due now, and leaves one that is being listed to go on", () => {
    const bench = benchReading("issues", "comments", "docs", "notes")
    const { db, clock } = bench
    const docs = { accountId: OWN, stream: "docs" }
    // No sweep was ever planned for the notes.
    const notes = { accountId: OWN, stream: "notes" }
    queueSweeps(bench, OWN, ["issues"])
    sweepIn(db, COMMENTS, "held")
    sweepIn(db, docs, "listing", after(DAY))
    clock.advance(HOUR)

    sweepNow(bench, OWN, ["issues", "comments", "docs", "notes"])

    // The held sweep stays held under the time it was held at: the run that begins the next sweep gives it up.
    expect([ISSUES, COMMENTS, docs, notes].map((ref) => readSweep(db, ref))).toMatchObject([
      { phase: "idle", dueAt: after(HOUR) },
      { phase: "held", dueAt: after(HOUR), heldAt: after(0) },
      { phase: "listing", dueAt: after(DAY) },
      { phase: "idle", dueAt: after(HOUR) }
    ])
    // The one that waited a day is brought forward, and each of the others is asked for: all of them due now.
    expect(sweeps(db)).toEqual([waiting("comments", HOUR), waiting("docs", HOUR), waiting("issues", HOUR), waiting("notes", HOUR)])
  })
})

describe("a sweep", () => {
  test("is first run a day after it was planned: not after 86,399,999 ms, and after 86,400,000", async () => {
    const desk = openDesk()
    const { db, clock } = desk.bench
    const ids = idsOf(3)
    readThrough(desk, "issues", issuesOf(ids))
    desk.tracker.stream("issues").lists(page(ids))

    clock.advance(DAY - 1)
    await jobsDue(desk)
    const early = listedFrom(desk.tracker)
    clock.advance(1)
    await jobsDue(desk)

    expect(early).toEqual([])
    expect(listedFrom(desk.tracker)).toEqual([null])
    expect(readSweep(db, ISSUES)).toMatchObject({ phase: "idle", dueAt: after(2 * DAY), judged: 3, missing: 0, failed: null })
    expect(sweeps(db)).toEqual([waiting("issues", 2 * DAY)])
    expect(fetched(desk.tracker)).toEqual([])
    expect(sweepRecords(desk.bench)).toStrictEqual([sweepRecord({ outcome: "compared", steps: 3, judged: 3, missing: 0 })])
  })

  test("what the read by id answers decides between erased, hidden and a listing that missed an item", async () => {
    const desk = openDesk()
    const { db, clock } = desk.bench
    const ids = idsOf(10)
    readThrough(desk, "issues", issuesOf(ids))
    desk.tracker
      .stream("issues")
      .lists(page(ids.slice(0, 7)))
      .answers("issue-0007", "deleted")
      .answers("issue-0008", "hidden")
      .answers("issue-0009", issue("issue-0009"))

    clock.advance(DAY)
    await jobsDue(desk)

    expect(fetched(desk.tracker)).toEqual([["issue-0007", "issue-0008", "issue-0009"]])
    expect(headOf(db, "issue-0007")).toMatchObject({ op: "tombstone", sourceVersion: `${at(0)}+deleted@${after(DAY)}` })
    expect(headOf(db, "issue-0008")).toMatchObject({ op: "absent", sourceVersion: `${at(0)}+gone@${after(DAY)}` })
    expect(headOf(db, "issue-0009")).toMatchObject({ op: "upsert", sourceVersion: at(0) })
    // The deletion leaves no content in the log, the absence keeps it, and the source's word is a reconciliation either way.
    expect(["issue-0007", "issue-0008", "issue-0009"].map((objectId) => versionsOf(db, objectId))).toEqual([
      [
        { op: "upsert", via: "poll", kept: 0 },
        { op: "tombstone", via: "reconcile", kept: 0 }
      ],
      [
        { op: "upsert", via: "poll", kept: 1 },
        { op: "absent", via: "reconcile", kept: 0 }
      ],
      [{ op: "upsert", via: "poll", kept: 1 }]
    ])
    expect(storedEvents(db)).toHaveLength(12)
    expect(readSweep(db, ISSUES)).toMatchObject({ phase: "idle", judged: 10, missing: 3 })
    expect(rereadRecords(desk.bench)).toEqual([
      { accountId: OWN, source: "fixture", items: 3, outcome: "read", inserted: 2, failures: 0, missed: 1, durationMs: 0 }
    ])
    expect(hasSweepItemsToRead(db, ISSUES)).toBe(false)
  })

  test.each([
    [104, true],
    [105, false]
  ])("missing 21 of %i", async (count, held) => {
    const desk = openDesk()
    const { db, clock } = desk.bench
    const ids = idsOf(count)
    const missing = ids.slice(-21)
    readThrough(desk, "issues", issuesOf(ids))
    const script = desk.tracker.stream("issues").lists(page(ids.slice(0, -21)))
    for (const objectId of missing) script.answers(objectId, issue(objectId))

    clock.advance(DAY)
    await runOne(desk)
    const asked = rereads(db)
    await jobsDue(desk)

    expect(readSweep(db, ISSUES)).toMatchObject({
      phase: held ? "held" : "idle",
      heldAt: held ? after(DAY) : null,
      judged: count,
      missing: 21
    })
    // Held back, nothing is asked by id and nothing is written: the log holds what it held.
    expect(asked).toEqual(held ? [] : [waiting("issues", DAY)])
    expect(fetched(desk.tracker)).toEqual(held ? [] : [missing])
    expect(storedEvents(db)).toHaveLength(count)
    expect(desk.changed).toEqual(held ? [OWN] : [])
  })

  test.each([
    [20, false],
    [21, true]
  ])("missing %i of 25", async (count, held) => {
    const desk = openDesk()
    const { db, clock } = desk.bench
    const ids = idsOf(25)
    const missing = ids.slice(25 - count)
    readThrough(desk, "issues", issuesOf(ids))
    const script = desk.tracker.stream("issues").lists(page(ids.slice(0, 25 - count)))
    for (const objectId of missing) script.answers(objectId, issue(objectId))

    clock.advance(DAY)
    await jobsDue(desk)

    // 20 of 100 would be no proof of the 20: it is no more than a fifth either.
    expect(fetched(desk.tracker)).toEqual(held ? [] : [missing])
    expect(readSweep(db, ISSUES)).toMatchObject({ phase: held ? "held" : "idle", judged: 25, missing: count })
  })

  test("a held sweep is read once it is confirmed, and its stream is next swept a day after that", async () => {
    const desk = openDesk()
    const { db, clock } = desk.bench
    const ids = idsOf(25)
    const missing = ids.slice(4)
    readThrough(desk, "issues", issuesOf(ids))
    const script = desk.tracker.stream("issues").lists(page(ids.slice(0, 4)))
    for (const objectId of missing) script.answers(objectId, "hidden")
    clock.advance(DAY)
    await jobsDue(desk)
    clock.advance(HOUR)

    const confirmed = [after(DAY + 1), after(DAY)].map((heldAt) =>
      confirmSweep(db, ISSUES, { heldAt, dueAt: after(2 * DAY + HOUR), at: after(DAY + HOUR) })
    )
    queueRefetches(desk.bench, OWN, ["issues"])
    await jobsDue(desk)
    const read = fetched(desk.tracker)
    clock.advance(DAY - HOUR)
    await jobsDue(desk)
    const atTheDay = listedFrom(desk.tracker)
    clock.advance(HOUR)
    await jobsDue(desk)

    expect(confirmed).toEqual([false, true])
    expect(read).toEqual([missing])
    expect(live(db)).toEqual(ids.slice(0, 4))
    // The job that waited for the day after the listing finds the sweep put off by the confirmation, and waits on.
    expect(atTheDay).toEqual([null])
    expect(listedFrom(desk.tracker)).toEqual([null, null])
  })

  test("a held sweep that is confirmed asks only for what is still as it was judged", async () => {
    const desk = openDesk(["issues:A", "issues:B"])
    const { db, clock } = desk.bench
    const teamA = { accountId: OWN, stream: "issues:A" }
    const ids = idsOf(25)
    const moved = ids.slice(4)
    readThrough(desk, "issues:A", issuesOf(ids))
    desk.tracker.stream("issues:A").lists(page(ids.slice(0, 4)))
    clock.advance(DAY)
    await jobsDue(desk)
    const held = readSweep(db, teamA)
    clock.advance(10 * HOUR)
    // A read of the other team stores a newer version of each of the 21.
    const newer = moved.map((objectId) => issue(objectId, {}, { occurredAt: after(DAY + 10 * HOUR) }))
    append(desk.bench, newer, { accountId: OWN, stream: "issues:B" })

    const confirmed = confirmSweep(db, teamA, { heldAt: after(DAY), dueAt: after(2 * DAY + 10 * HOUR), at: after(DAY + 10 * HOUR) })
    queueRefetches(desk.bench, OWN, ["issues:A", "issues:B"])
    await jobsDue(desk)

    expect(held).toMatchObject({ phase: "held", judged: 25, missing: 21 })
    expect(confirmed).toBe(true)
    expect(fetched(desk.tracker)).toEqual([])
    expect(moved.map((objectId) => [headOf(db, objectId)?.op, headOf(db, objectId)?.stream])).toEqual(
      moved.map(() => ["upsert", "issues:B"])
    )
    expect(readSweep(db, teamA)?.phase).toBe("idle")
  })

  test("a held sweep is given up for the next day's, which says so, and for one asked for now", async () => {
    const desk = openDesk()
    const { db, clock } = desk.bench
    const ids = idsOf(25)
    readThrough(desk, "issues", issuesOf(ids))
    const script = desk.tracker.stream("issues").lists(page(ids.slice(0, 4)))
    clock.advance(DAY)
    await jobsDue(desk)
    script.lists(page(ids))

    clock.advance(DAY - 1)
    await jobsDue(desk)
    const standing = { sweep: readSweep(db, ISSUES), changed: [...desk.changed] }
    clock.advance(1)
    await jobsDue(desk)
    const givenUp = { sweep: readSweep(db, ISSUES), changed: [...desk.changed] }
    script.lists(page(ids.slice(0, 4)))
    sweepNow(desk.bench, OWN, ["issues"])
    await jobsDue(desk)
    const heldAgain = readSweep(db, ISSUES)
    script.lists(page(ids))
    sweepNow(desk.bench, OWN, ["issues"])
    await jobsDue(desk)

    expect(standing).toMatchObject({ sweep: { phase: "held", heldAt: after(DAY), missing: 21 }, changed: [OWN] })
    expect(givenUp).toMatchObject({ sweep: { phase: "idle", heldAt: null, missing: 0 }, changed: [OWN, OWN] })
    expect(heldAgain).toMatchObject({ phase: "held", heldAt: after(2 * DAY), missing: 21 })
    expect(readSweep(db, ISSUES)).toMatchObject({ phase: "idle", heldAt: null, missing: 0 })
    expect(desk.changed).toEqual([OWN, OWN, OWN, OWN])
    expect(fetched(desk.tracker)).toEqual([])
  })

  test("a hidden item that a later listing names is read again in that stream and is live again, with what the source shows now", async () => {
    const desk = openDesk()
    const { db, clock } = desk.bench
    const ids = idsOf(3)
    readThrough(desk, "issues", issuesOf(ids))
    const script = desk.tracker
      .stream("issues")
      .lists(page(ids.slice(1)))
      .answers("issue-0000", "hidden")
    clock.advance(DAY)
    await jobsDue(desk)
    const hidden = headOf(db, "issue-0000")?.op
    // Shown again under the version it had, with another text.
    script.lists(page(ids)).answers("issue-0000", issue("issue-0000", { text: "The keys were rotated on Tuesday." }))

    clock.advance(DAY)
    await jobsDue(desk)

    expect(hidden).toBe("absent")
    expect(fetched(desk.tracker)).toEqual([["issue-0000"], ["issue-0000"]])
    expect(headOf(db, "issue-0000")).toMatchObject({ op: "upsert", stream: "issues", sourceVersion: `${at(0)}+back@${after(2 * DAY)}` })
    expect(versionsOf(db, "issue-0000").at(-1)).toEqual({ op: "upsert", via: "reconcile", kept: 1 })
    expect(newestText(db, "issue-0000")).toBe("The keys were rotated on Tuesday.")
  })

  test("a hidden item that another stream's listing names is read again through that stream", async () => {
    const desk = openDesk(["issues:A", "issues:B"])
    const { db, clock } = desk.bench
    const ids = idsOf(3)
    readThrough(desk, "issues:A", issuesOf(ids))
    readThrough(desk, "issues:B", [])
    desk.tracker
      .stream("issues:A")
      .lists(page(ids.slice(1)))
      .answers("issue-0000", "hidden")
    const teamB = desk.tracker.stream("issues:B").answers("issue-0000", issue("issue-0000"))
    clock.advance(DAY)
    await jobsDue(desk)
    teamB.lists(page(["issue-0000"]))

    clock.advance(DAY)
    await jobsDue(desk)

    const asked = [{ objectId: "issue-0000", kind: "issue" }]
    expect(askedById(desk.tracker)).toEqual([
      ["issues:A", asked],
      ["issues:B", asked]
    ])
    expect(headOf(db, "issue-0000")).toMatchObject({ op: "upsert", stream: "issues:B" })
  })

  test("the comments of an issue that comes back from the trash are read again through their own stream", async () => {
    const desk = openDesk(["issues", "comments"], ["issue", "comment"])
    const { db, clock } = desk.bench
    const made = comment("comment-0000", { parentId: "issue-0000" })
    readThrough(desk, "issues", [issue("issue-0000")])
    readThrough(desk, "comments", [made])
    append(desk.bench, [removal("tombstone", issue("issue-0000"), at(10))], { accountId: OWN, stream: "issues" })
    const outOfSight = headOf(db, "comment-0000")
    append(desk.bench, [issue("issue-0000", {}, { occurredAt: at(20) })], { accountId: OWN, stream: "issues" })
    desk.tracker.stream("issues").lists(page(["issue-0000"]))
    desk.tracker
      .stream("comments")
      .lists([{ objectId: "comment-0000", kind: "comment" }])
      .answers("comment-0000", made)

    clock.advance(DAY)
    await jobsDue(desk)

    expect(outOfSight).toMatchObject({ op: "absent", stream: "issues" })
    expect(askedById(desk.tracker)).toEqual([["comments", [{ objectId: "comment-0000", kind: "comment" }]]])
    expect(headOf(db, "comment-0000")).toMatchObject({ op: "upsert", stream: "comments", sourceVersion: `${at(0)}+back@${after(DAY)}` })
  })

  test("a listing of 12 pages is read 5 steps a run, goes on after a limit from the cursor it stored, and holds each id once", async () => {
    const desk = openDesk()
    const { db, clock } = desk.bench
    const ids = idsOf(24)
    readThrough(desk, "issues", issuesOf(ids))
    const pages = pagesOf(ids)
    const limited = { fail: new RateLimitedError(Date.parse(after(DAY + 90_000))) }
    desk.tracker.stream("issues").lists(...pages.slice(0, 7), limited, ...pages.slice(7))
    clock.advance(DAY)

    await runOne(desk)
    const first = readSweep(db, ISSUES)?.cursor
    await runOne(desk)
    const second = { cursor: readSweep(db, ISSUES)?.cursor, jobs: sweeps(db) }
    clock.advance(90_000)
    await jobsDue(desk)

    // One step emptied what nothing had gathered, and four listed; then three more, and the limit.
    expect(first).toBe(4)
    expect(second).toEqual({ cursor: 7, jobs: [waiting("issues", DAY + 90_000)] })
    expect(listedFrom(desk.tracker)).toEqual([null, 4, 7, 13])
    expect(sweepRecords(desk.bench)).toStrictEqual([
      sweepRecord({ outcome: "more", steps: 5 }),
      sweepRecord({ outcome: "limited" }),
      sweepRecord({ outcome: "more", steps: 5 }),
      sweepRecord({ outcome: "compared", steps: 1, judged: 24, missing: 0 })
    ])
    expect(readSweep(db, ISSUES)).toMatchObject({ phase: "idle", judged: 24, missing: 0 })
    expect(countGathered(db)).toBe(24)
  })

  test("that falls due while its account is limited lists nothing, waits for the limit's end as a sweep, and runs then", async () => {
    const desk = openDesk()
    const { db, clock } = desk.bench
    const ids = idsOf(3)
    readThrough(desk, "issues", issuesOf(ids))
    desk.tracker.stream("issues").lists(page(ids))
    clock.advance(DAY)
    saveLimit(db, { accountId: OWN, resource: "requests", until: after(DAY + 90_000), at: after(DAY) })

    await jobsDue(desk)
    const limited = { sweeps: sweeps(db), rereads: rereads(db), listed: listedFrom(desk.tracker) }
    clock.advance(90_000)
    await jobsDue(desk)

    expect(limited).toEqual({ sweeps: [waiting("issues", DAY + 90_000)], rereads: [], listed: [] })
    expect(listedFrom(desk.tracker)).toEqual([null])
    expect(sweepRecords(desk.bench)).toStrictEqual([sweepRecord({ outcome: "compared", steps: 3, judged: 3, missing: 0 })])
  })

  // A run that compared waits a day from its end for the next sweep; one that is full asks for its next run at once.
  test.each([
    [
      19_999,
      { phase: "idle", judged: 6, dueAt: after(2 * DAY + 19_999) },
      sweepRecord({ outcome: "compared", steps: 5, judged: 6, missing: 0, durationMs: 19_999 }),
      2 * DAY + 19_999
    ],
    [20_000, { phase: "listing", cursor: 3 }, sweepRecord({ outcome: "more", steps: 3, durationMs: 20_000 }), DAY + 20_000]
  ])("a page that came %i ms into a run", async (pauseMs, standing, record, nextRunMs) => {
    const desk = openDesk()
    const { db, clock } = desk.bench
    const ids = idsOf(6)
    readThrough(desk, "issues", issuesOf(ids))
    desk.tracker.stream("issues").lists(page(ids.slice(0, 2)), { pauseMs }, page(ids.slice(2, 4)), page(ids.slice(4)))
    clock.advance(DAY)

    const running = runOne(desk)
    // Emptied, and a first page: the run waits on the listing's second.
    await turns(desk, 3)
    clock.advance(pauseMs)
    await running

    expect(readSweep(db, ISSUES)).toMatchObject(standing)
    expect(sweepRecords(desk.bench)).toStrictEqual([record])
    expect(sweeps(db)).toEqual([waiting("issues", nextRunMs)])
  })

  test.each([
    [999, 3, 3],
    [1_000, 4, 5]
  ])("a stream of %i is swept in %i steps the first day and %i the second", async (count, firstDay, secondDay) => {
    const desk = openDesk()
    const { clock } = desk.bench
    const ids = idsOf(count)
    readThrough(desk, "issues", issuesOf(ids))
    desk.tracker.stream("issues").lists(page(ids))

    for (let day = 0; day < 2; day++) {
      clock.advance(DAY)
      await jobsDue(desk)
    }

    // The first day's emptying finds nothing. The second's takes what the first gathered, 1,000 ids a step, and each day
    // compares 1,000 objects a step.
    expect(sweepRecords(desk.bench)).toStrictEqual([
      sweepRecord({ outcome: "compared", steps: firstDay, judged: count, missing: 0 }),
      sweepRecord({ outcome: "compared", steps: secondDay, judged: count, missing: 0 })
    ])
  })

  test("a page of 1,000 ids is stored, and one of 1,001 fails the job as no page", async () => {
    const desk = openDesk()
    const { db, clock } = desk.bench
    readThrough(desk, "issues", issuesOf(idsOf(3)))
    // Ids the store never held are noted, and read by nothing.
    const script = desk.tracker.stream("issues").lists(page(idsOf(1_000)))
    clock.advance(DAY)
    await jobsDue(desk)
    const first = { gathered: countGathered(db), failures: jobFailures(desk.bench) }
    script.lists(page(idsOf(1_001)))

    clock.advance(DAY)
    await jobsDue(desk)

    expect(first).toEqual({ gathered: 1_000, failures: [] })
    expect(jobFailures(desk.bench)).toEqual([{ kind: "sweep", error: "invalid_page" }])
    expect(readSweep(db, ISSUES)).toMatchObject({ phase: "idle", failed: { at: after(2 * DAY), error: "invalid_page" } })
  })

  test("a page that gives no cursor fails the job as no page", async () => {
    const desk = openDesk()
    const { db, clock } = desk.bench
    const ids = idsOf(3)
    readThrough(desk, "issues", issuesOf(ids))
    desk.tracker.stream("issues").lists(page(ids))
    const withoutCursors = rebuilt(desk.tracker, (connector) => {
      const list = listingOf(connector)
      return {
        ...connector,
        async *listIds(stream, cursor, signal) {
          for await (const listed of list(stream, cursor, signal)) yield { ...listed, cursor: null }
        }
      }
    })
    clock.advance(DAY)

    await jobsDue(desk, withoutCursors)

    expect(jobFailures(desk.bench)).toEqual([{ kind: "sweep", error: "invalid_page" }])
    expect(readSweep(db, ISSUES)).toMatchObject({ phase: "idle", failed: { at: after(DAY), error: "invalid_page" } })
    expect(countGathered(db)).toBe(0)
  })

  test("a page that names an object of a kind no source has fails the job as no page", async () => {
    const desk = openDesk()
    const { db, clock } = desk.bench
    const ids = idsOf(3)
    readThrough(desk, "issues", issuesOf(ids))
    desk.tracker.stream("issues").lists(page(ids))
    // What a connector's types cannot yield, and what a page is checked for all the same as it crosses into the core.
    const widget = { objectId: "widget-1", kind: "widget" } as unknown as ItemRef
    const ofAnUnknownKind = rebuilt(desk.tracker, (connector) => {
      const list = listingOf(connector)
      return {
        ...connector,
        async *listIds(stream, cursor, signal) {
          for await (const listed of list(stream, cursor, signal)) yield { ...listed, ids: [...listed.ids, widget] }
        }
      }
    })
    clock.advance(DAY)

    await jobsDue(desk, ofAnUnknownKind)

    expect(jobFailures(desk.bench)).toEqual([{ kind: "sweep", error: "invalid_page" }])
    expect(readSweep(db, ISSUES)).toMatchObject({ phase: "idle", failed: { at: after(DAY), error: "invalid_page" } })
    expect(countGathered(db)).toBe(0)
  })

  test("a listing that begins again from the cursor it is handed is given up, and waits for the next day", async () => {
    const desk = openDesk()
    const { db, clock } = desk.bench
    const ids = idsOf(12)
    readThrough(desk, "issues", issuesOf(ids))
    desk.tracker.stream("issues").lists(...pagesOf(ids))
    const fromTheStart = rebuilt(desk.tracker, (connector) => {
      const list = listingOf(connector)
      return { ...connector, listIds: (stream, _cursor, signal) => list(stream, null, signal) }
    })
    clock.advance(DAY)

    await jobsDue(desk, fromTheStart)

    // Asked twice, from the start both times: handed the cursor after four pages, it named the first again.
    expect(listedFrom(desk.tracker)).toEqual([null, null])
    expect(sweepRecords(desk.bench)).toStrictEqual([
      sweepRecord({ outcome: "more", steps: 5 }),
      sweepRecord({ outcome: "failed", error: "listing_repeated" })
    ])
    expect(jobFailures(desk.bench)).toEqual([])
    expect(readSweep(db, ISSUES)).toMatchObject({
      phase: "idle",
      dueAt: after(2 * DAY),
      failed: { at: after(DAY), error: "listing_repeated" }
    })
    expect(sweeps(db)).toEqual([waiting("issues", 2 * DAY)])
    expect(fetched(desk.tracker)).toEqual([])
  })

  test("only the first page a listing names after its cursor has to be new, and an empty one need not", async () => {
    const desk = openDesk()
    const { clock } = desk.bench
    const ids = idsOf(10)
    readThrough(desk, "issues", issuesOf(ids))
    // Four pages fill the first run; the second begins with an empty page, and its last names again what the one before it did.
    desk.tracker.stream("issues").lists(...pagesOf(ids.slice(0, 8)), [], ...pagesOf(ids.slice(8)), ...pagesOf(ids.slice(8)))
    clock.advance(DAY)

    await jobsDue(desk)

    expect(listedFrom(desk.tracker)).toEqual([null, 4])
    expect(sweepRecords(desk.bench)).toStrictEqual([
      sweepRecord({ outcome: "more", steps: 5 }),
      sweepRecord({ outcome: "compared", steps: 4, judged: 10, missing: 0 })
    ])
  })

  test("a first page after the cursor that names again an id the page before it named, beside a new one, goes on", async () => {
    const desk = openDesk()
    const { clock } = desk.bench
    const ids = idsOf(10)
    readThrough(desk, "issues", issuesOf(ids))
    // Four pages fill the first run. The second's first page begins one id early, as a list whose rows moved between two runs would.
    desk.tracker.stream("issues").lists(...pagesOf(ids.slice(0, 8)), page(ids.slice(7, 9)), page(ids.slice(9)))
    clock.advance(DAY)

    await jobsDue(desk)

    expect(listedFrom(desk.tracker)).toEqual([null, 4])
    expect(sweepRecords(desk.bench)).toStrictEqual([
      sweepRecord({ outcome: "more", steps: 5 }),
      sweepRecord({ outcome: "compared", steps: 3, judged: 10, missing: 0 })
    ])
  })

  test("a listing that fails is given up whole, and the next day's judges what the failed one had named", async () => {
    const desk = openDesk()
    const { db, clock } = desk.bench
    const ids = idsOf(3)
    readThrough(desk, "issues", issuesOf(ids))
    const script = desk.tracker.stream("issues").lists(page(["issue-0000"]), { fail: new SchemaDriftError("data.issues.nodes.0.id") })
    clock.advance(DAY)
    await runOne(desk)
    const failed = { sweep: readSweep(db, ISSUES), jobs: sweeps(db), gathered: countGathered(db), fetched: fetched(desk.tracker) }
    // The next day's listing does not name what the failed one did: it is missing, which a row left from that one would hide.
    script.lists(page(ids.slice(1))).answers("issue-0000", "deleted")

    clock.advance(DAY)
    await jobsDue(desk)

    expect(failed).toMatchObject({
      sweep: { phase: "idle", dueAt: after(2 * DAY), failed: { at: after(DAY), error: "schema_drift" } },
      jobs: [waiting("issues", 2 * DAY)],
      gathered: 1,
      fetched: []
    })
    expect(sweepRecords(desk.bench)[0]).toStrictEqual(
      sweepRecord({ outcome: "failed", error: "schema_drift", path: "data.issues.nodes.0.id" })
    )
    expect(listedFrom(desk.tracker)).toEqual([null, null])
    expect(fetched(desk.tracker)).toEqual([["issue-0000"]])
    expect(readSweep(db, ISSUES)).toMatchObject({ phase: "idle", judged: 3, missing: 1, failed: null })
  })

  test("a stream its source says is gone keeps what it held, and its sweep is given up each day", async () => {
    const desk = openDesk()
    const { db, clock } = desk.bench
    const ids = idsOf(25)
    readThrough(desk, "issues", issuesOf(ids))
    desk.tracker.stream("issues").lists({ fail: new StreamGoneError(), times: 3 })

    for (let day = 0; day < 3; day++) {
      clock.advance(DAY)
      await jobsDue(desk)
    }

    const gone = sweepRecord({ outcome: "failed", error: "stream_gone" })
    expect(sweepRecords(desk.bench)).toStrictEqual([gone, gone, gone])
    expect(fetched(desk.tracker)).toEqual([])
    expect(live(db)).toEqual(ids)
    // Neither the stream's error nor its block: the stream's own read says what the source does with it.
    expect(readStream(db, ISSUES)?.lastError).toBeNull()
    expect(streamBlockedBy(db, ISSUES)).toBeNull()
    expect(readSweep(db, ISSUES)?.failed).toEqual({ at: after(3 * DAY), error: "stream_gone" })
    expect(jobFailures(desk.bench)).toEqual([])
  })

  test("a page that is no page fails the job once, and the queue's next try only waits for the day", async () => {
    const desk = openDesk()
    const { db, clock } = desk.bench
    const ids = idsOf(3)
    readThrough(desk, "issues", issuesOf(ids))
    // The second page names an object by no id.
    desk.tracker.stream("issues").lists(page(ids.slice(0, 2)), page([""]))
    clock.advance(DAY)
    await jobsDue(desk)
    const failed = { sweep: readSweep(db, ISSUES), job: sweepJob(db) }

    clock.advance(30_000)
    await jobsDue(desk)

    expect(jobFailures(desk.bench)).toEqual([{ kind: "sweep", error: "invalid_page" }])
    expect(failed).toMatchObject({
      sweep: { phase: "idle", dueAt: after(2 * DAY), failed: { at: after(DAY), error: "invalid_page" } },
      job: { status: "pending", attempts: 1, runAt: after(DAY + 30_000) }
    })
    expect(listedFrom(desk.tracker)).toEqual([null])
    expect(sweepJob(db)).toEqual({ status: "pending", attempts: 0, runAt: after(2 * DAY) })
  })

  test("an unavailable source is asked again after 1,800,000 ms, from where the listing stood", async () => {
    const desk = openDesk()
    const { db, clock } = desk.bench
    const ids = idsOf(3)
    readThrough(desk, "issues", issuesOf(ids))
    desk.tracker.stream("issues").lists(page(ids.slice(0, 2)), { fail: new UnavailableError() }, page(ids.slice(2)))
    clock.advance(DAY)
    await jobsDue(desk)
    const waited = { cursor: readSweep(db, ISSUES)?.cursor, job: sweepJob(db) }

    clock.advance(1_799_999)
    await jobsDue(desk)
    const early = listedFrom(desk.tracker)
    clock.advance(1)
    await jobsDue(desk)

    expect(waited).toEqual({ cursor: 1, job: { status: "pending", attempts: 0, runAt: after(DAY + 1_800_000) } })
    expect(early).toEqual([null])
    expect(listedFrom(desk.tracker)).toEqual([null, 1])
    expect(sweepRecords(desk.bench)).toStrictEqual([
      sweepRecord({ outcome: "unavailable" }),
      sweepRecord({ outcome: "compared", steps: 2, judged: 3, missing: 0 })
    ])
  })

  test.each<[string, Error, { outcome: string; problem: string | null; changed: string[] }]>([
    ["refused", new AuthFailedError(), { outcome: "auth_failed", problem: "auth_failed", changed: [OWN] }],
    ["not held", new SecretNotHeldError("token"), { outcome: "secret_not_held", problem: null, changed: [] }]
  ])(
    "a credential %s while the listing is under way leaves the sweep where it stood, shows no failure and asks for no run",
    async (_what, err, ended) => {
      const desk = openDesk()
      const { db, clock } = desk.bench
      const ids = idsOf(3)
      readThrough(desk, "issues", issuesOf(ids))
      desk.tracker.stream("issues").lists(page(ids.slice(0, 2)), { fail: err }, page(ids.slice(2)))
      clock.advance(DAY)

      await jobsDue(desk)

      expect(readSweep(db, ISSUES)).toMatchObject({ phase: "listing", cursor: 1, failed: null })
      expect(sweepRecords(desk.bench)).toStrictEqual([sweepRecord({ outcome: ended.outcome })])
      // A refusal is the account's check problem from here on, and is told; a secret that is not held writes nothing.
      expect(readAccountState(db, OWN)?.check?.answer?.problem).toBe(ended.problem)
      expect(desk.changed).toEqual(ended.changed)
      // What sets a secret or checks the account asks for the sweep again: nothing is queued, asked by id or thrown on.
      expect({ jobs: sweeps(db), fetched: fetched(desk.tracker), failures: jobFailures(desk.bench) }).toEqual({
        jobs: [],
        fetched: [],
        failures: []
      })
    }
  )

  test("a sweep whose job a core that died left held goes on from the stored cursor", async () => {
    const desk = openDesk()
    const { db, clock } = desk.bench
    const ids = idsOf(12)
    readThrough(desk, "issues", issuesOf(ids))
    desk.tracker.stream("issues").lists(...pagesOf(ids))
    clock.advance(DAY)
    await runOne(desk)
    // As a core that was killed leaves the job it ran: held by its runner until the lease ends.
    db.run("UPDATE job SET status = 'running', locked_until = ? WHERE kind = 'sweep'", after(DAY + HOUR))

    const whileHeld = await runOne(desk)
    releaseJobs(db, after(DAY))
    await jobsDue(desk)

    expect(whileHeld).toEqual({ done: 0, failed: 0 })
    expect(listedFrom(desk.tracker)).toEqual([null, 4])
    expect(readSweep(db, ISSUES)).toMatchObject({ phase: "idle", judged: 12, missing: 0 })
    expect(countGathered(db)).toBe(12)
  })

  test("is not begun while the stream's first read is unfinished, and looks again a day later", async () => {
    const desk = openDesk()
    const { db, clock } = desk.bench
    const ids = idsOf(3)
    append(desk.bench, issuesOf(ids), { accountId: OWN, stream: "issues" })
    queueSweeps(desk.bench, OWN, ["issues"])
    desk.tracker.stream("issues").lists(page(ids))
    clock.advance(DAY)
    await jobsDue(desk)
    const putOff = { sweep: readSweep(db, ISSUES), jobs: sweeps(db), listed: listedFrom(desk.tracker), records: sweepRecords(desk.bench) }

    markStreamOk(db, ISSUES, { windowEnd: after(DAY), at: after(DAY) })
    clock.advance(DAY)
    await jobsDue(desk)

    expect(putOff).toMatchObject({
      sweep: { phase: "idle", startedSeq: null, dueAt: after(2 * DAY) },
      jobs: [waiting("issues", 2 * DAY)],
      listed: [],
      records: []
    })
    expect(listedFrom(desk.tracker)).toEqual([null])
    expect(readSweep(db, ISSUES)).toMatchObject({ phase: "idle", judged: 3, missing: 0 })
  })

  test.each<[string, (connector: Connector) => Connector]>([
    ["fetch", (connector) => ({ ...connector, fetch: undefined })],
    ["listIds", (connector) => ({ ...connector, listIds: undefined })],
    ["a listed kind", (connector) => ({ ...connector, capabilities: { ...connector.capabilities, listed: [] } })]
  ])("a stream whose connector lacks %s is not swept", async (_what, without) => {
    const desk = openDesk()
    const { db, clock } = desk.bench
    const ids = idsOf(3)
    readThrough(desk, "issues", issuesOf(ids))
    desk.tracker.stream("issues").lists(page(ids))
    clock.advance(DAY)

    await jobsDue(desk, rebuilt(desk.tracker, without))

    expect(listedFrom(desk.tracker)).toEqual([])
    expect(readSweep(db, ISSUES)).toMatchObject({ phase: "idle", startedSeq: null, dueAt: after(2 * DAY) })
    expect(sweeps(db)).toEqual([waiting("issues", 2 * DAY)])
  })

  test("an object stored after the listing began is not judged, and neither is one of a kind the source does not list", async () => {
    const desk = openDesk()
    const { db, clock } = desk.bench
    readThrough(desk, "issues", [issue("issue-0000"), issue("issue-0001"), comment("comment-0000", { parentId: "issue-0000" })])
    desk.tracker.stream("issues").lists(page(["issue-0000"]), { pauseMs: 1_000 }, page(["issue-0001"]))
    clock.advance(DAY)

    const running = runOne(desk)
    // Emptied, and a first page: the listing waits on its second.
    await turns(desk, 3)
    append(desk.bench, [issue("issue-0002")], { accountId: OWN, stream: "issues" })
    clock.advance(1_000)
    await running

    expect(readSweep(db, ISSUES)).toMatchObject({ phase: "idle", judged: 2, missing: 0 })
  })

  test("compares the whole stream, however far back the account is set to read", async () => {
    const desk = openDesk()
    const { db, clock } = desk.bench
    const ids = idsOf(3)
    readThrough(desk, "issues", issuesOf(ids))
    // Later than everything the stream holds.
    saveAccountConfig(db, OWN, { containers: ["issues"], since: after(0), options: {} }, ["issues"])
    desk.tracker
      .stream("issues")
      .lists(page(ids.slice(0, 2)))
      .answers("issue-0002", issue("issue-0002"))
    clock.advance(DAY)

    await jobsDue(desk)

    expect(readSweep(db, ISSUES)).toMatchObject({ judged: 3, missing: 1 })
    expect(fetched(desk.tracker)).toEqual([["issue-0002"]])
  })

  test("without the secret a sweep that is due asks nothing, writes nothing and its job goes; asked for again it runs at once", async () => {
    const desk = openDesk()
    const { db, clock, seams } = desk.bench
    const ids = idsOf(3)
    readThrough(desk, "issues", issuesOf(ids))
    desk.tracker.stream("issues").lists(page(ids))
    const planned = readSweep(db, ISSUES)
    seams.secrets.set(sourceSecretName(OWN, "token"), null)
    clock.advance(DAY)
    await jobsDue(desk)
    const unheld = { sweep: readSweep(db, ISSUES), jobs: sweeps(db), calls: desk.tracker.calls.length }

    clock.advance(HOUR)
    seams.secrets.set(sourceSecretName(OWN, "token"), TRACKER_TOKEN)
    queueSweeps(desk.bench, OWN, ["issues"])
    const queued = sweeps(db)
    await jobsDue(desk)

    expect(planned).toMatchObject({ phase: "idle", startedSeq: null, dueAt: after(DAY) })
    expect(unheld).toEqual({ sweep: planned, jobs: [], calls: 0 })
    expect(queued).toEqual([waiting("issues", DAY + HOUR)])
    expect(listedFrom(desk.tracker)).toEqual([null])
    expect(readSweep(db, ISSUES)).toMatchObject({ phase: "idle", judged: 3, missing: 0 })
  })

  test("a sweep that is still being read when the next falls due is given up for it", async () => {
    const desk = openDesk()
    const { db, clock } = desk.bench
    const ids = idsOf(15)
    readThrough(desk, "issues", issuesOf(ids))
    // Handed to the re-read with three ids left, and no re-read asked for: as the store's own steps leave it.
    beginSweep(db, ISSUES, after(0))
    beginListing(db, ISSUES, after(0))
    storeListedPage(db, ISSUES, { source: SOURCE, objectIds: ids.slice(3), cursor: 1, at: after(0) })
    beginComparing(db, ISSUES, after(0))
    compareStep(db, ISSUES, { source: SOURCE, kinds: ["issue"], limit: 1_000, at: after(0) })
    endSweep(db, ISSUES, { phase: "reading", dueAt: after(DAY), at: after(0) })
    desk.tracker.stream("issues").lists(page(ids))

    clock.advance(DAY - 1)
    await jobsDue(desk)
    const before = { phase: readSweep(db, ISSUES)?.phase, toRead: hasSweepItemsToRead(db, ISSUES) }
    clock.advance(1)
    await jobsDue(desk)

    expect(before).toEqual({ phase: "reading", toRead: true })
    expect(readSweep(db, ISSUES)).toMatchObject({ phase: "idle", judged: 15, missing: 0 })
    expect(hasSweepItemsToRead(db, ISSUES)).toBe(false)
    expect(fetched(desk.tracker)).toEqual([])
    expect(desk.changed).toEqual([])
  })

  test("a stop in the turn after a run's last step ends the run as stopped, and no job is left", async () => {
    const desk = openDesk()
    const { db } = desk.bench
    readThrough(desk, "issues", issuesOf(idsOf(3)))
    // So many that the run's five steps are all of emptying.
    gatheredBefore(db, 6_001)
    desk.bench.clock.advance(DAY)
    const left: unknown[] = []

    const { clock, running } = runHolding(desk)
    for (let step = 0; step < SWEEP_RUN_STEPS; step++) {
      if (step > 0) clock.release()
      await eventLoopTurn()
      left.push(countGathered(db))
    }
    // In the turn after the fifth step, the account is paused as sources.pause pauses it.
    setAccountPaused(db, OWN, true)
    deleteAccountJobs(db, STREAM_JOBS, OWN)
    desk.stops.stop(OWN)
    clock.release()
    await running

    expect(left).toEqual([5_001, 4_001, 3_001, 2_001, 1_001])
    expect(sweepRecords(desk.bench)).toStrictEqual([sweepRecord({ outcome: "stopped" })])
    expect(sweeps(db)).toEqual([])
  })

  test("a stop in the turn between two steps takes no further step", async () => {
    const desk = openDesk()
    const { db } = desk.bench
    readThrough(desk, "issues", issuesOf(idsOf(3)))
    gatheredBefore(db, 6_001)
    desk.bench.clock.advance(DAY)

    const { clock, running } = runHolding(desk)
    await eventLoopTurn()
    clock.release()
    await eventLoopTurn()
    // In the turn after the second step.
    desk.stops.stop(OWN)
    clock.release()
    await running

    expect(countGathered(db)).toBe(4_001)
    expect(sweepRecords(desk.bench)).toStrictEqual([sweepRecord({ outcome: "stopped" })])
    expect(sweeps(db)).toEqual([])
  })

  test("a stop while the listing waits on its source ends the run as stopped, and the sweep goes on from its cursor", async () => {
    const desk = openDesk()
    const { db, clock } = desk.bench
    const ids = idsOf(4)
    readThrough(desk, "issues", issuesOf(ids))
    desk.tracker.stream("issues").lists(page(ids.slice(0, 2)), { pauseMs: 5_000 }, page(ids.slice(2)))
    clock.advance(DAY)

    const running = runOne(desk)
    // Emptied, and a first page: the listing waits on its second.
    await turns(desk, 3)
    desk.stops.stop(OWN)
    await running
    const stopped = { sweep: readSweep(db, ISSUES), jobs: sweeps(db) }
    // Whatever stopped the run asks for it again, as a resume does.
    queueSweeps(desk.bench, OWN, ["issues"])
    const resumed = runOne(desk)
    await turns(desk, 1)
    clock.advance(5_000)
    await resumed

    expect(stopped).toMatchObject({ sweep: { phase: "listing", cursor: 1, failed: null }, jobs: [] })
    expect(jobFailures(desk.bench)).toEqual([])
    expect(listedFrom(desk.tracker)).toEqual([null, 1])
    expect(sweepRecords(desk.bench)).toStrictEqual([
      sweepRecord({ outcome: "stopped" }),
      sweepRecord({ outcome: "compared", steps: 2, judged: 4, missing: 0, durationMs: 5_000 })
    ])
  })

  test("a page that arrives after the listing was called off is not stored", async () => {
    const desk = openDesk()
    const { db, clock } = desk.bench
    const ids = idsOf(4)
    readThrough(desk, "issues", issuesOf(ids))
    desk.tracker.stream("issues").lists(page(ids.slice(0, 2)), { pauseMs: 5_000 }, page(ids.slice(2)))
    // A listing that keeps the signal it is handed to itself: its next page arrives after it was called off.
    const unhearing = rebuilt(desk.tracker, (connector) => {
      const list = listingOf(connector)
      return { ...connector, listIds: (stream, cursor) => list(stream, cursor, NEVER) }
    })
    clock.advance(DAY)

    const running = runOne(desk, unhearing)
    await turns(desk, 3)
    desk.stops.stop(OWN)
    clock.advance(5_000)
    await running

    expect(readSweep(db, ISSUES)).toMatchObject({ phase: "listing", cursor: 1 })
    expect(countGathered(db)).toBe(2)
    expect(sweepRecords(desk.bench)).toStrictEqual([sweepRecord({ outcome: "stopped", durationMs: 5_000 })])
  })

  test("a listing that ends quietly once it is called off has not named everything, and nothing is compared", async () => {
    const desk = openDesk()
    const { db, clock } = desk.bench
    const ids = idsOf(4)
    readThrough(desk, "issues", issuesOf(ids))
    desk.tracker.stream("issues").lists(page(ids.slice(0, 2)), { pauseMs: 5_000 }, page(ids.slice(2)))
    const quiet = rebuilt(desk.tracker, (connector) => {
      const list = listingOf(connector)
      return {
        ...connector,
        async *listIds(stream, cursor, signal) {
          try {
            yield* list(stream, cursor, signal)
          } catch (err) {
            // Called off, it ends as a listing that has named everything does.
            if (!signal.aborted) throw err
          }
        }
      }
    })
    clock.advance(DAY)

    const running = runOne(desk, quiet)
    await turns(desk, 3)
    desk.stops.stop(OWN)
    await running

    expect(readSweep(db, ISSUES)).toMatchObject({ phase: "listing", cursor: 1, judged: 0, missing: 0 })
    expect(sweepRecords(desk.bench)).toStrictEqual([sweepRecord({ outcome: "stopped" })])
  })

  test("a sweep stopped as it compares goes on comparing where it stood", async () => {
    const desk = openDesk()
    const { db } = desk.bench
    const ids = idsOf(3)
    readThrough(desk, "issues", issuesOf(ids))
    desk.tracker.stream("issues").lists(page(ids))
    desk.bench.clock.advance(DAY)

    const { clock, running } = runHolding(desk)
    // Emptied, listed in one page, and compared in one step: a stop comes in the turn after that one.
    for (let step = 0; step < 3; step++) {
      if (step > 0) clock.release()
      await eventLoopTurn()
    }
    desk.stops.stop(OWN)
    clock.release()
    await running
    const stopped = readSweep(db, ISSUES)
    queueSweeps(desk.bench, OWN, ["issues"])
    await jobsDue(desk)

    expect(stopped).toMatchObject({ phase: "comparing", judged: 3, missing: 0 })
    expect(listedFrom(desk.tracker)).toEqual([null])
    expect(readSweep(db, ISSUES)).toMatchObject({ phase: "idle", judged: 3, missing: 0 })
    expect(sweepRecords(desk.bench)).toStrictEqual([
      sweepRecord({ outcome: "stopped" }),
      sweepRecord({ outcome: "compared", steps: 1, judged: 3, missing: 0 })
    ])
  })

  test("the event loop gets its turn after each step", async () => {
    const desk = openDesk()
    const { db } = desk.bench
    const ids = idsOf(3)
    readThrough(desk, "issues", issuesOf(ids))
    desk.tracker.stream("issues").lists(page(ids.slice(0, 2)), page(ids.slice(2)))
    desk.bench.clock.advance(DAY)
    const seen: unknown[] = []

    const { clock, running } = runHolding(desk)
    for (let step = 0; step < 4; step++) {
      await eventLoopTurn()
      const sweep = readSweep(db, ISSUES)
      // How far the run had gone when it gave the event loop its turn.
      seen.push({ turns: clock.waiting, phase: sweep?.phase, cursor: sweep?.cursor, judged: sweep?.judged })
      clock.release()
    }
    await running

    expect(seen).toEqual([
      { turns: 1, phase: "listing", cursor: null, judged: 0 },
      { turns: 1, phase: "listing", cursor: 1, judged: 0 },
      { turns: 1, phase: "listing", cursor: 2, judged: 0 },
      { turns: 1, phase: "comparing", cursor: 2, judged: 3 }
    ])
    expect(sweepRecords(desk.bench)).toStrictEqual([sweepRecord({ outcome: "compared", steps: 4, judged: 3, missing: 0 })])
  })

  test("a sweep given up shows it on its stream from the first, an interrupted one leaves it, and only one that compares or is held clears it", async () => {
    const desk = openDesk()
    const { db, clock } = desk.bench
    const ids = idsOf(25)
    readThrough(desk, "issues", issuesOf(ids))
    const script = desk.tracker.stream("issues").lists({ fail: new CursorExpiredError() })
    const shown: unknown[] = []
    const later = async (ms: number): Promise<void> => {
      clock.advance(ms)
      await jobsDue(desk)
      shown.push(readSweep(db, ISSUES)?.failed)
    }

    await later(DAY)
    script.lists(page(ids.slice(0, 13)), { fail: new RateLimitedError(Date.parse(after(2 * DAY + 90_000))) }, page(ids.slice(13)))
    await later(DAY)
    await later(90_000)
    script.lists({ fail: new CursorExpiredError() })
    await later(DAY)
    script.lists(page(ids.slice(0, 4)))
    await later(DAY)

    const expired = { at: after(DAY), error: "cursor_expired" }
    expect(shown).toEqual([expired, expired, null, { at: after(3 * DAY + 90_000), error: "cursor_expired" }, null])
    expect(readSweep(db, ISSUES)?.phase).toBe("held")
  })

  test("a stream that has nothing to compare leaves an earlier failure shown", async () => {
    const desk = openDesk()
    const { db, clock } = desk.bench
    readThrough(desk, "issues", issuesOf(idsOf(3)))
    giveUpSweep(db, ISSUES, { error: "stream_gone", dueAt: after(DAY), at: after(0) })
    const unlisted = rebuilt(desk.tracker, (connector) => ({ ...connector, listIds: undefined }))
    clock.advance(DAY)

    await jobsDue(desk, unlisted)

    expect(listedFrom(desk.tracker)).toEqual([])
    expect(readSweep(db, ISSUES)).toMatchObject({ phase: "idle", dueAt: after(2 * DAY), failed: { at: after(0), error: "stream_gone" } })
  })

  test("an item listed under the other of its two kinds is the one the store holds", async () => {
    const desk = openDesk()
    const { db, clock } = desk.bench
    const ids = idsOf(4)
    readThrough(desk, "issues", issuesOf(ids))
    const asPullRequest = (objectId: string): ItemRef => ({ objectId, kind: "pull_request" })
    // The first day's listing names an issue as a pull request, and leaves another out, which the source then hides.
    const script = desk.tracker
      .stream("issues")
      .lists([asPullRequest("issue-0001"), ...page(["issue-0002", "issue-0003"])])
      .answers("issue-0000", "hidden")
    clock.advance(DAY)
    await jobsDue(desk)
    const firstDay = readSweep(db, ISSUES)
    script
      .lists([asPullRequest("issue-0000"), asPullRequest("issue-0001"), ...page(["issue-0002", "issue-0003"])])
      .answers("issue-0000", asKind(issue("issue-0000"), "pull_request"))

    clock.advance(DAY)
    await jobsDue(desk)

    expect(firstDay).toMatchObject({ judged: 4, missing: 1 })
    // Asked for under the kind the store holds it as, each day, and answered under its other one.
    const asked = [{ objectId: "issue-0000", kind: "issue" }]
    expect(askedById(desk.tracker)).toEqual([
      ["issues", asked],
      ["issues", asked]
    ])
    expect(headOf(db, "issue-0000")).toMatchObject({ op: "upsert", kind: "pull_request" })
    expect(readSweep(db, ISSUES)).toMatchObject({ phase: "idle", judged: 3, missing: 0 })
  })
})

describe("a stream whose own read was refused", () => {
  test.each<[string, Error]>([
    ["forbidden", new ForbiddenError()],
    ["stream_gone", new StreamGoneError()]
  ])("keeps what it held whatever its source would answer: nothing is listed, asked by id or hidden (%s)", async (code, fail) => {
    const desk = openDesk()
    const { db, clock } = desk.bench
    const script = readWithOneSetAside(desk).yields({ fail })
    // A row that shows no number, which nothing can ask for by id: a re-read that may ask the source gives it up first.
    const unaskable = { ...SET_ASIDE, kind: "unknown", objectId: "row-7" }
    saveFailure(db, unaskable, { reason: "item_unread", attempts: 1, at: after(0), nextAt: after(0) })
    await readAlone(desk)
    asAGoneTeam(script, HELD)

    clock.advance(DAY)
    await jobsDue(desk)

    expect([listedFrom(desk.tracker), fetched(desk.tracker)]).toEqual([[], []])
    expect(HELD.map((objectId) => headOf(db, objectId)?.op)).toEqual(["upsert", "upsert", "upsert", "upsert"])
    expect([readFailure(db, SET_ASIDE), readFailure(db, unaskable)]).toEqual([
      { attempts: 1, nextAt: after(0) },
      { attempts: 1, nextAt: after(0) }
    ])
    expect(readSweep(db, ISSUES)).toMatchObject({ phase: "idle", dueAt: after(2 * DAY), failed: { at: after(DAY), error: code } })
    expect(sweeps(db)).toEqual([waiting("issues", 2 * DAY)])
    expect(sweepRecords(desk.bench)).toStrictEqual([sweepRecord({ outcome: "blocked", error: code })])
    expect(desk.changed).toEqual([])
    // The re-read found the stream blocked: it asked nothing, wrote nothing, logged nothing and left no job.
    expect([rereadRecords(desk.bench), rereads(db)]).toEqual([[], []])
  })

  test("stays blocked through three unavailable runs and a limited one, and nothing is asked meanwhile", async () => {
    const desk = openDesk()
    const { db, clock } = desk.bench
    const script = readWithOneSetAside(desk).yields(
      { fail: new ForbiddenError() },
      { fail: new UnavailableError(), times: 3 },
      { fail: new RateLimitedError(null) }
    )
    await readAlone(desk)
    asAGoneTeam(script, HELD)
    const seen: unknown[] = []

    for (let day = 0; day < 4; day++) {
      clock.advance(DAY)
      // The end of the day's check: the read, and the re-read of what is set aside.
      queueReads(desk.bench, OWN)
      await runDue(desk.bench, syncHandlers(desk.seams), { limit: 1 })
      // Once a limit the read met has ended, the re-read and the day's sweep run; the read waits for the next day's check.
      clock.advance(LIMITED_WAIT_MS)
      await besideTheReadDue(desk)
      seen.push([readStream(db, ISSUES)?.lastError ?? null, streamBlockedBy(db, ISSUES)])
    }

    // The stream's error gives way to the source's absence and then to nothing, though no read has ended well: the block stays.
    expect(seen).toEqual([
      ["forbidden", "forbidden"],
      ["forbidden", "forbidden"],
      ["unavailable", "forbidden"],
      [null, "forbidden"]
    ])
    expect([listedFrom(desk.tracker), fetched(desk.tracker)]).toEqual([[], []])
    expect(HELD.map((objectId) => headOf(db, objectId)?.op)).toEqual(["upsert", "upsert", "upsert", "upsert"])
    const blocked = sweepRecord({ outcome: "blocked", error: "forbidden" })
    expect(sweepRecords(desk.bench)).toStrictEqual([blocked, blocked, blocked, blocked])
    expect(rereadRecords(desk.bench)).toEqual([])
  })

  test("after a read of it that reaches its window's end both run again, also where that read takes two runs", async () => {
    const desk = openDesk()
    const { db, clock } = desk.bench
    const read = Array.from({ length: 6 }, (_, index) => `a${index}`)
    const script = readWithOneSetAside(desk).yields({ fail: new ForbiddenError() }, ...read.map((objectId) => [issue(objectId)]))
    await readAlone(desk)
    script.lists(page([...HELD, ...read])).answers("b", issue("b"))
    // A day on, the re-read finds the stream blocked and asks for nothing more, and the day's sweep is given up.
    clock.advance(DAY)
    await jobsDue(desk)
    const givenUp = readSweep(db, ISSUES)

    // The end of the account's check: the read takes two runs, and the re-read runs between them, the stream still blocked.
    queueReads(desk.bench, OWN)
    await jobsDueAsTimePasses(desk)
    const readWell = { blockedBy: streamBlockedBy(db, ISSUES), fetched: fetched(desk.tracker), rereads: rereadRecords(desk.bench) }
    clock.advance(DAY)
    await jobsDue(desk)

    expect(givenUp).toMatchObject({ phase: "idle", dueAt: after(2 * DAY), failed: { at: after(DAY), error: "forbidden" } })
    expect(readWell).toMatchObject({ blockedBy: null, fetched: [["b"]], rereads: [{ outcome: "read", items: 1 }] })
    expect(headOf(db, "b")?.op).toBe("upsert")
    expect(readFailure(db, SET_ASIDE)).toBeUndefined()
    // A day after the sweep that was given up, the next one lists and compares.
    expect(listedFrom(desk.tracker)).toEqual([null])
    expect(readSweep(db, ISSUES)).toMatchObject({ phase: "idle", judged: 10, missing: 0, failed: null })
  })

  test("a held sweep stands while its stream is blocked, and what a confirmation releases waits for a read that ends well", async () => {
    const desk = openDesk()
    const { db, clock } = desk.bench
    const ids = idsOf(25)
    const missing = ids.slice(4)
    readThrough(desk, "issues", issuesOf(ids))
    const script = desk.tracker.stream("issues").lists(page(ids.slice(0, 4)))
    for (const objectId of missing) script.answers(objectId, "hidden")
    clock.advance(DAY)
    await jobsDue(desk)
    script.yields({ fail: new ForbiddenError() })
    await readAlone(desk)

    clock.advance(DAY)
    await jobsDue(desk)
    const blocked = readSweep(db, ISSUES)
    const confirmed = confirmSweep(db, ISSUES, { heldAt: after(DAY), dueAt: after(3 * DAY), at: after(2 * DAY) })
    queueRefetches(desk.bench, OWN, ["issues"])
    await jobsDue(desk)
    const released = { phase: readSweep(db, ISSUES)?.phase, fetched: fetched(desk.tracker) }
    queueStreams(desk.bench, OWN, ["issues"])
    await jobsDue(desk)

    // Given up for the day with the block's code, the held sweep keeps its phase and its time, and can be confirmed.
    expect(blocked).toMatchObject({
      phase: "held",
      heldAt: after(DAY),
      missing: 21,
      judged: 25,
      failed: { at: after(2 * DAY), error: "forbidden" }
    })
    // Told once, when it was held: the list of sources shows it still.
    expect(desk.changed).toEqual([OWN])
    expect(confirmed).toBe(true)
    expect(released).toEqual({ phase: "reading", fetched: [] })
    expect(fetched(desk.tracker)).toEqual([missing])
    expect(live(db)).toEqual(ids.slice(0, 4))
    expect(readSweep(db, ISSUES)?.phase).toBe("idle")
  })

  test("a sweep under way when its stream is refused is given up, and the next one begins anew", async () => {
    const desk = openDesk()
    const { db, clock } = desk.bench
    const ids = idsOf(4)
    readThrough(desk, "issues", issuesOf(ids))
    const limited = { fail: new RateLimitedError(Date.parse(after(DAY + 90_000))) }
    const script = desk.tracker.stream("issues").lists(page(ids.slice(0, 2)), limited, page(ids.slice(2)))
    clock.advance(DAY)
    await jobsDue(desk)
    const waited = readSweep(db, ISSUES)
    script.yields({ fail: new ForbiddenError() })

    // At the limit's end the read comes first, and is refused.
    clock.advance(90_000)
    await readAlone(desk)
    await jobsDue(desk)
    const givenUp = { sweep: readSweep(db, ISSUES), gathered: countGathered(db) }
    queueStreams(desk.bench, OWN, ["issues"])
    await jobsDue(desk)
    // The next day's listing does not name what the given-up one did: it is missing, which a row left from that one would hide.
    script.lists(page(ids.slice(1))).answers("issue-0000", "deleted")
    clock.advance(DAY)
    await jobsDue(desk)

    expect(waited).toMatchObject({ phase: "listing", cursor: 1 })
    expect(givenUp).toMatchObject({
      sweep: { phase: "idle", cursor: 1, dueAt: after(2 * DAY + 90_000), failed: { at: after(DAY + 90_000), error: "forbidden" } },
      gathered: 2
    })
    expect(listedFrom(desk.tracker)).toEqual([null, null])
    expect(fetched(desk.tracker)).toEqual([["issue-0000"]])
    expect(readSweep(db, ISSUES)).toMatchObject({ phase: "idle", judged: 4, missing: 1, failed: null })
    expect(sweepRecords(desk.bench)).toStrictEqual([
      sweepRecord({ outcome: "limited" }),
      sweepRecord({ outcome: "blocked", error: "forbidden" }),
      sweepRecord({ outcome: "compared", steps: 3, judged: 4, missing: 1 })
    ])
  })

  // The block is looked at once the sweep is due, its secrets are held and there is something to compare.
  test.each<[string, (desk: Desk) => ConnectorEntry<"fixture"> | undefined]>([
    [
      "runs before its time",
      ({ bench }) => {
        bench.clock.advance(HOUR)
        // As whatever brings a job forward asks for it.
        enqueue(bench, sweepRequest(OWN, "issues"))
        return undefined
      }
    ],
    [
      "finds no secret held",
      ({ bench }) => {
        bench.clock.advance(DAY)
        bench.seams.secrets.set(sourceSecretName(OWN, "token"), null)
        return undefined
      }
    ],
    [
      "has nothing to compare",
      ({ bench, tracker }) => {
        bench.clock.advance(DAY)
        return rebuilt(tracker, (connector) => ({ ...connector, listIds: undefined }))
      }
    ]
  ])("a sweep of a blocked stream that %s ends as it would have before, and shows no failure", async (_what, arrange) => {
    const desk = openDesk()
    const { db } = desk.bench
    const ids = idsOf(3)
    readThrough(desk, "issues", issuesOf(ids))
    desk.tracker.stream("issues").lists(page(ids)).yields({ fail: new ForbiddenError() })
    await readAlone(desk)

    await jobsDue(desk, arrange(desk))

    expect(listedFrom(desk.tracker)).toEqual([])
    expect(readSweep(db, ISSUES)?.failed).toBeNull()
    expect(sweepRecords(desk.bench)).toEqual([])
  })

  test("a sweep asked for now on a blocked stream is given up with the code, and lists nothing", async () => {
    const desk = openDesk()
    const { db, clock } = desk.bench
    const ids = idsOf(3)
    readThrough(desk, "issues", issuesOf(ids))
    desk.tracker.stream("issues").lists(page(ids)).yields({ fail: new StreamGoneError() })
    await readAlone(desk)
    clock.advance(HOUR)

    sweepNow(desk.bench, OWN, ["issues"])
    await jobsDue(desk)

    expect(listedFrom(desk.tracker)).toEqual([])
    expect(readSweep(db, ISSUES)).toMatchObject({
      phase: "idle",
      dueAt: after(DAY + HOUR),
      failed: { at: after(HOUR), error: "stream_gone" }
    })
    expect(sweeps(db)).toEqual([waiting("issues", DAY + HOUR)])
    expect(sweepRecords(desk.bench)).toStrictEqual([sweepRecord({ outcome: "blocked", error: "stream_gone" })])
  })
})
