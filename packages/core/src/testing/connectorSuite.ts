import { type Batch, type Connector, sourceEventSchema, type SourceEvent } from "../connectors/contract"
import { appendBatch } from "../ingest/append"
import { isoTime } from "../ingest/encoding"
import { syncStream } from "../ingest/sync"
import { createAllowList } from "../platform/http"
import { type Random, seededRandom } from "../platform/random"
import { insertAccount, openStore, readHead, sortsAfter, type Db, type EventOp } from "../store/index"
import { FakeClock } from "./fakeClock"
import { MemoryLogger } from "./memoryLogger"
import type { RecordedExchange } from "./recordedHttp"
import { tempHome } from "./tempHome"
import { createTestPlatform, type TestPlatform } from "./testPlatform"

/** Names one object of a recorded source. */
export interface RecordedObject {
  source: string
  objectId: string
}

/** Names one version of an object of a recorded source, as the source itself names it. */
export interface RecordedVersion extends RecordedObject {
  sourceVersion: string
}

/**
 * What a connector's recorded source contains, written down from the recording and not from what the connector makes of
 * it: the suite checks the log against this, since a connector's own run cannot show what the connector leaves out.
 */
export interface RecordedSource {
  /** The responses played back in place of the network; none for a connector that makes no request. */
  exchanges?: RecordedExchange[]
  /**
   * A moment after everything in the recording happened, in the form events carry. Syncs run then, and one and two
   * minutes later: time passes between them, as it does between real ones.
   */
  at: string
  /**
   * A moment inside the recording, after some of what it holds happened and before the rest: one sync runs then. A
   * connector that names its window's end in a request needs a recorded response for each of these four moments.
   */
  during: string
  /** Every version of every object in the recording: each change, deletion and disappearance it shows. */
  holds: RecordedVersion[]
  /** Objects the recording shows being edited, each with the version it has last. */
  edited?: RecordedVersion[]
  /** Objects the recording shows being deleted. */
  deleted?: RecordedObject[]
  /** Objects the recording shows going out of sight without being deleted. */
  missing?: RecordedObject[]
}

export interface ConnectorSubject {
  /** Builds the connector on a platform of doubles. The suite calls it afresh for every sync, as after a restart. */
  build(platform: TestPlatform): Connector
  /** The hosts the connector declares; a request to any other fails the suite. */
  hosts: string[]
  recorded: RecordedSource
}

/** As much of a test runner as the suite needs; Vitest's `test` is one. The doubles import no test runner of their own. */
export type RegisterTest = (name: string, run: () => Promise<void>) => unknown

/** A store in a temporary folder with one account in it, and the clock and random source every sync into it shares. */
interface Bench {
  db: Db
  accountId: string
  clock: FakeClock
  random: Random
}

/** What a sync of every stream came to. */
interface Outcome {
  inserted: number
  platform: TestPlatform
  /** Whether the connector says it resumes from a cursor. */
  incremental: boolean
  /** Each stream with how many batches and events the sync read of it, the events the log already held among them. */
  read: { stream: string; batches: number; events: number }[]
}

/** What a sync leaves behind: the events the log holds, and where each stream's cursor stands. */
interface Snapshot {
  events: unknown[]
  cursors: unknown[]
}

const ACCOUNT = "acct-suite"
// The time that passes between two syncs into one store: whatever a connector names after its clock or its window then
// gets another name, and shows up as an event too many.
const BETWEEN_SYNCS_MS = 60_000

/**
 * Registers the tests every connector must pass, each running the connector through the real ingest on a temporary
 * database. A connector's own test file calls it with the runner's `test` and what the suite needs to know of the source.
 */
export function connectorSuite(test: RegisterTest, subject: ConnectorSubject): void {
  const { at, during } = subject.recorded

  test("stores all the recorded source holds, and adds no event when it syncs again, whether from its cursors or from the start", () =>
    onBench(at, async (bench) => {
      check(subject.recorded.holds.length > 0, "the recorded source holds no event, so there is nothing to judge the connector by")
      await syncAll(bench, subject)
      checkHolds(bench, subject, "after one sync of every stream")
      bench.clock.advance(BETWEEN_SYNCS_MS)
      const second = await syncAll(bench, subject)
      check(second.inserted === 0, `a second sync from the stored cursors added ${second.inserted} events`)
      bench.clock.advance(BETWEEN_SYNCS_MS)
      const replayed = await replay(bench, subject)
      check(replayed === 0, `reading every stream again from the start added ${replayed} events: a version's name must not change`)
    }))

  test("loses nothing and repeats nothing when a sync stops after any batch and another follows", async () => {
    const whole = await onBench(at, async (bench) => {
      await syncAll(bench, subject)
      return snapshot(bench)
    })
    const batches = await batchCounts(subject)
    check(
      batches.some(({ count }) => count > 1),
      "no stream of the recorded source spans two batches, so stopping between batches cannot be tried"
    )
    for (const { stream, count } of batches) {
      for (let stopAfter = 1; stopAfter < count; stopAfter++) {
        await onBench(at, async (bench) => {
          await syncPart(bench, subject, stream, stopAfter)
          bench.clock.advance(BETWEEN_SYNCS_MS)
          await syncAll(bench, subject)
          const where = `after stream ${JSON.stringify(stream)} stopped at batch ${stopAfter} of ${count}`
          const resumed = snapshot(bench)
          checkHolds(bench, subject, where)
          checkSame(resumed.events, whole.events, `the log ${where}`, "the log of one whole sync")
          checkSame(resumed.cursors, whole.cursors, `the cursors ${where}`, "those of one whole sync")
        })
      }
    }
  })

  test("resumes from its cursors, if it says it can: a second sync reads no stream of several batches whole again", () =>
    onBench(at, async (bench) => {
      const first = await syncAll(bench, subject)
      bench.clock.advance(BETWEEN_SYNCS_MS)
      const second = await syncAll(bench, subject)
      if (!second.incremental) return
      for (const { stream, batches, events } of first.read) {
        const again = second.read.find((read) => read.stream === stream) ?? { batches: 0, events: 0 }
        // Less in either measure is less: batches that hold no event tell nothing in events, and an overlap may hold every event.
        check(
          batches < 2 || again.batches < batches || again.events < events,
          `a second sync read all ${batches} batches of stream ${JSON.stringify(stream)}, ${events} events, again from its stored cursor: ` +
            "a connector that says it resumes from a cursor must read less from one than from none, whatever overlap it reads again"
        )
      }
    }))

  test("stops at the window's end: a sync inside the recording stores nothing that happened later, and the next brings the rest", () =>
    onBench(during, async (bench) => {
      await syncAll(bench, subject)
      const early = storedEvents(bench)
      const tooEarly = early.filter((event) => event.occurredAt > during).length
      check(tooEarly === 0, `a sync whose window ended at ${during} stored ${tooEarly} events that happened after it`)
      check(
        early.length > 0 && early.length < subject.recorded.holds.length,
        `a sync at ${during} stored ${early.length} of the ${subject.recorded.holds.length} events the recorded source holds: ` +
          "that moment has to lie inside the recording, after some of them and before others"
      )
      bench.clock.advance(Date.parse(at) - bench.clock.now())
      await syncAll(bench, subject)
      checkHolds(bench, subject, `after a sync at ${during} and one after all of it had happened`)
    }))

  test("yields events that fit the event schema, with the versions of each object in order", async () => {
    const events = await yielded(subject)
    for (const [index, event] of events.entries()) {
      const parsed = sourceEventSchema.safeParse(event)
      const issues = parsed.success ? "" : parsed.error.issues.map((issue) => `${issue.path.join(".")}: ${issue.code}`).join("; ")
      check(parsed.success, `event ${index + 1} of ${events.length} does not fit the event schema: ${issues}`)
    }
    for (const [earlier, later] of versionPairs(events)) {
      check(
        sortsAfter(later.sourceVersion, earlier.sourceVersion),
        `${later.source} object ${later.objectId}: version ${later.sourceVersion} of ${later.occurredAt} does not sort after ` +
          `version ${earlier.sourceVersion} of ${earlier.occurredAt}`
      )
    }
  })

  test("sends no request to a host it has not declared", () =>
    onBench(at, async (bench) => {
      const { platform } = await syncAll(bench, subject)
      const refused = platform.logger.records.filter((record) => record.event === "refused").map((record) => record.fields.host)
      check(refused.length === 0, `${refused.length} requests went to hosts that are not declared: ${[...new Set(refused)].join(", ")}`)
    }))

  const { edited = [], deleted = [], missing = [] } = subject.recorded
  if (edited.length > 0) {
    test("turns an edit into a second version of its object, and the version edited last is the one that is live", () =>
      onBench(at, async (bench) => {
        await syncAll(bench, subject)
        for (const object of edited) {
          const versions = upsertsOf(bench, object)
          check(versions > 1, `${object.source} object ${object.objectId} was edited, but the log holds ${versions} versions of it`)
          const head = readHead(bench.db, { accountId: bench.accountId, source: object.source, objectId: object.objectId })
          const live = head?.op === "upsert" ? head.sourceVersion : "none"
          check(
            live === object.sourceVersion,
            `the live version of ${object.source} object ${object.objectId} is ${live}, not ${object.sourceVersion}: ` +
              "the version edited last must have the latest time or, among versions of one time, the name that sorts last"
          )
        }
      }))
  }
  if (deleted.length > 0) test("turns a deletion into a tombstone", () => checkHeads(subject, deleted, "tombstone"))
  if (missing.length > 0) test("turns an item that went out of sight into an absence", () => checkHeads(subject, missing, "absent"))
}

/** Runs `use` on a store of its own whose clock stands at `start`, and removes the store's folder afterwards. */
async function onBench<T>(start: string, use: (bench: Bench) => Promise<T>): Promise<T> {
  const temp = tempHome()
  try {
    const clock = new FakeClock(Date.parse(start))
    const db = openStore({ paths: temp.paths, clock, logger: new MemoryLogger(), vecExtensionPath: null })
    try {
      const account = { id: ACCOUNT, source: "suite", label: "The shared connector suite", config: {}, status: "connected" as const }
      insertAccount(db, { ...account, createdAt: isoTime(clock.now()) })
      return await use({ db, accountId: ACCOUNT, clock, random: seededRandom(1) })
    } finally {
      db.close()
    }
  } finally {
    temp.remove()
  }
}

/**
 * A connector as a process that has just started has it: on a platform of its own, with every recorded response unused.
 * The clock and the random source are the ones given, so that the ids a later sync draws do not repeat an earlier one's.
 */
function fresh(subject: ConnectorSubject, shared: { clock: FakeClock; random?: Random }): { platform: TestPlatform; connector: Connector } {
  const platform = createTestPlatform({ ...shared, allowList: createAllowList(subject.hosts), recordings: subject.recorded.exchanges })
  return { platform, connector: subject.build(platform) }
}

/** Syncs every stream as the core does: from its stored cursor, through the real ingest. */
async function syncAll({ db, accountId, clock, random }: Bench, subject: ConnectorSubject): Promise<Outcome> {
  const { platform, connector } = fresh(subject, { clock, random })
  let inserted = 0
  const read: Outcome["read"] = []
  for (const stream of await connector.streams()) {
    const result = await syncStream(
      { db, clock, random, logger: platform.logger },
      { account: { id: accountId }, connector, stream, signal: unaborted() }
    )
    inserted += result.inserted
    read.push({ stream, batches: result.batches, events: result.inserted + result.duplicates })
  }
  return { inserted, platform, incremental: connector.capabilities.incremental, read }
}

/** Stores the first batches of one stream and then abandons the connector's iterator, as a process that dies there would. */
async function syncPart(
  { db, accountId, clock, random }: Bench,
  subject: ConnectorSubject,
  stream: string,
  batches: number
): Promise<void> {
  const { connector } = fresh(subject, { clock, random })
  const windowEnd = isoTime(clock.now())
  let stored = 0
  for await (const batch of connector.sync(stream, null, { end: windowEnd }, unaborted())) {
    appendBatch({ db, clock, random }, { accountId, stream, batch, windowEnd })
    stored += 1
    if (stored === batches) break
  }
}

/** Reads every stream again from no cursor into a store that holds it already, and returns how many events that added. */
async function replay({ db, accountId, clock, random }: Bench, subject: ConnectorSubject): Promise<number> {
  const { connector } = fresh(subject, { clock, random })
  const windowEnd = isoTime(clock.now())
  let inserted = 0
  for (const stream of await connector.streams()) {
    for await (const batch of connector.sync(stream, null, { end: windowEnd }, unaborted())) {
      inserted += appendBatch({ db, clock, random }, { accountId, stream, batch, windowEnd }).inserted
    }
  }
  return inserted
}

/** Every batch of every stream, read from no cursor and stored nowhere. */
async function read(subject: ConnectorSubject): Promise<{ stream: string; batches: Batch[] }[]> {
  const { platform, connector } = fresh(subject, { clock: new FakeClock(Date.parse(subject.recorded.at)) })
  const window = { end: isoTime(platform.clock.now()) }
  const streams: { stream: string; batches: Batch[] }[] = []
  for (const stream of await connector.streams()) {
    const batches: Batch[] = []
    for await (const batch of connector.sync(stream, null, window, unaborted())) batches.push(batch)
    streams.push({ stream, batches })
  }
  return streams
}

async function batchCounts(subject: ConnectorSubject): Promise<{ stream: string; count: number }[]> {
  return (await read(subject)).map(({ stream, batches }) => ({ stream, count: batches.length }))
}

async function yielded(subject: ConnectorSubject): Promise<SourceEvent[]> {
  return (await read(subject)).flatMap(({ batches }) => batches.flatMap((batch) => batch.events))
}

/** Every two versions of one object of which the first happened before the second. */
function versionPairs(events: SourceEvent[]): [earlier: SourceEvent, later: SourceEvent][] {
  const pairs: [SourceEvent, SourceEvent][] = []
  for (const earlier of events) {
    for (const later of events) {
      const sameObject = earlier.source === later.source && earlier.objectId === later.objectId
      if (sameObject && earlier.occurredAt < later.occurredAt) pairs.push([earlier, later])
    }
  }
  return pairs
}

function snapshot({ db }: Bench): Snapshot {
  return {
    // By identity, not by place: a sync that was stopped and resumed stores the same events in another order.
    events: db.all("SELECT event_id, op, occurred_at, payload_json IS NULL AS erased FROM source_event ORDER BY event_id"),
    cursors: db.all("SELECT stream, cursor_json FROM sync_stream ORDER BY stream")
  }
}

function upsertsOf({ db, accountId }: Bench, { source, objectId }: RecordedObject): number {
  const row = db.get<{ versions: number }>(
    "SELECT count(*) AS versions FROM source_event WHERE account_id = ? AND source = ? AND object_id = ? AND op = 'upsert'",
    accountId,
    source,
    objectId
  )
  return row?.versions ?? 0
}

/** What the log holds: each event by what names it, with when it happened. */
function storedEvents({ db }: Bench): (RecordedVersion & { occurredAt: string })[] {
  return db.all("SELECT source, object_id AS objectId, source_version AS sourceVersion, occurred_at AS occurredAt FROM source_event")
}

/** Fails unless the log holds exactly the versions the recorded source is said to hold: none lost, and none made up. */
function checkHolds(bench: Bench, subject: ConnectorSubject, when: string): void {
  const name = ({ source, objectId, sourceVersion }: RecordedVersion): string => `version ${sourceVersion} of ${source} object ${objectId}`
  const stored = new Set(storedEvents(bench).map(name))
  const recorded = new Set(subject.recorded.holds.map(name))
  const lost = [...recorded].filter((version) => !stored.has(version))
  const madeUp = [...stored].filter((version) => !recorded.has(version))
  check(
    lost.length === 0,
    `${when}, the log lacks ${lost.length} of the ${recorded.size} events the recorded source holds, among them ${lost[0]}`
  )
  check(madeUp.length === 0, `${when}, the log holds ${madeUp.length} events the recorded source does not, among them ${madeUp[0]}`)
}

/** Syncs the recorded source and checks that the newest version of each object is a removal of the given kind. */
function checkHeads(subject: ConnectorSubject, objects: RecordedObject[], op: EventOp): Promise<void> {
  return onBench(subject.recorded.at, async (bench) => {
    await syncAll(bench, subject)
    for (const { source, objectId } of objects) {
      const found = readHead(bench.db, { accountId: bench.accountId, source, objectId })?.op ?? "nothing"
      check(found === op, `the newest version of ${source} object ${objectId} is ${found}, not ${op}`)
    }
  })
}

/** A signal nothing aborts, made afresh for each read: the suite calls no read off. */
function unaborted(): AbortSignal {
  return new AbortController().signal
}

function checkSame(actual: unknown[], expected: unknown[], what: string, reference: string): void {
  check(
    JSON.stringify(actual) === JSON.stringify(expected),
    `${what} (${actual.length} rows) is not ${reference} (${expected.length} rows)`
  )
}

function check(holds: boolean, problem: string): asserts holds {
  if (!holds) throw new Error(problem)
}
