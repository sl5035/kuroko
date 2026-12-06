import { type Connector, type Cursor, sourceEventSchema, type SourceEvent } from "../connectors/contract"
import type { RateProfile } from "../platform/http"
import { readHead, sortsAfter } from "../store/index"
import { FakeClock } from "./fakeClock"
import type { RecordedExchange } from "./recordedHttp"
import { stagedChecks } from "./stagedChecks"
import {
  batchCounts,
  BETWEEN_SYNCS_MS,
  check,
  checkHeads,
  checkHolds,
  checkIsRead,
  checkSame,
  everyRun,
  fresh,
  onBench,
  replay,
  snapshot,
  storedEvents,
  syncAll,
  syncPart,
  upsertsOf,
  versionName,
  yielded
} from "./suiteBench"
import type { TestPlatform } from "./testPlatform"

/** Names one object of a recorded source. */
export interface RecordedObject {
  source: string
  objectId: string
}

/** Names one version of an object of a recorded source, as the source itself names it. */
export interface RecordedVersion extends RecordedObject {
  sourceVersion: string
}

/** Names one item of a recorded source that cannot be read, as the failure recorded for it names it. */
export interface RecordedFailure extends RecordedObject {
  kind: string
}

/** Responses staged for one check. They are tried before the recording's own, which answer every request these do not. */
export interface StagedReplies {
  exchanges?: RecordedExchange[]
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
   * A moment inside the recording, after some of what it holds happened and before the rest: reads run then too. A connector
   * that names its window's end or its cursor in a request needs a recorded response for every read the suite makes of it.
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
  /** What the source says of the credential the recording was made with: who it acts as, and the ids of what it offers to read. */
  credential?: StagedReplies & { identity: { ref: string; name: string } | null; containers: string[] }
  /** The source refusing the credential. */
  refused?: StagedReplies
  /** The source taking a credential that lacks permissions the connector needs, named as the source names them. */
  underPermitted?: StagedReplies & { missing: string[] }
  /**
   * The source limiting the connector in the middle of a stream, and when it may be asked again, in the form events carry;
   * null when it names no time. A time later than a minute after `at` needs recorded responses for a sync at that time.
   */
  rateLimited?: StagedReplies & { retryAt: string | null }
  /**
   * One item of a shape the connector cannot read: the failure it becomes, and the versions the log then lacks. It is the
   * last the recording brings of its object: a later version that is stored would end the failure.
   */
  wrongItem?: StagedReplies & { failures: RecordedFailure[]; unstored: RecordedVersion[] }
  /** One page of a shape the connector cannot read, and the versions that page would have brought: none of them is stored. */
  wrongPage?: StagedReplies & { unstored: RecordedVersion[] }
  /**
   * Distinctive made-up texts the recorded responses hold, each of four characters or more: none may reach a log record, an
   * error's message or a stored reason.
   */
  planted?: string[]
  /** The source listing what each stream holds once the removals that only asking by id shows are made, for a connector with `listIds`. */
  listing?: StagedReplies
  /**
   * What asking the source by id shows after those removals, for a connector that has `fetch`: objects still there with the
   * version each has last, objects it says are deleted, and objects it no longer shows. A whole sync stores each of them live.
   */
  fetched?: StagedReplies & { live: RecordedVersion[]; deleted: RecordedObject[]; hidden: RecordedObject[] }
}

export interface ConnectorSubject {
  /** Builds the connector on a platform of doubles. The suite calls it afresh for every sync, as after a restart. */
  build(platform: TestPlatform): Connector
  /** The hosts the connector declares; a request to any other fails the suite. */
  hosts: string[]
  /**
   * The rate profile of the source's entry in the registry: the suite allows the hosts with it, as a core does. None reads
   * them with none.
   */
  rateProfile?: RateProfile | null
  /** The paths the connector posts a read to, such as a GraphQL endpoint; a POST to any other path fails the suite. */
  reads?: string[]
  recorded: RecordedSource
}

/** As much of a test runner as the suite needs; Vitest's `test` is one. The doubles import no test runner of their own. */
export type RegisterTest = (name: string, run: () => Promise<void>) => unknown

// Cursors no connector wrote, of two shapes: one that cannot be read counts as none, since starting over is always safe.
const UNREADABLE_CURSORS: Cursor[] = ["a cursor no connector wrote", { cursor: "of no connector" }]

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
      // The sync that follows a stop runs a minute later: so does this one, for a cursor that holds its window's end.
      bench.clock.advance(BETWEEN_SYNCS_MS)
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
      const rule = "a connector that says it resumes from a cursor must read less from one than from none, whatever overlap it reads again"
      for (const { stream, batches, events } of first.read) {
        const again = second.read.find((read) => read.stream === stream) ?? { batches: 0, events: 0 }
        const reread = `all ${batches} batches of stream ${JSON.stringify(stream)}, ${events} events, again from its stored cursor`
        // Less in either measure is less: batches that hold no event tell nothing in events, and an overlap may hold every event.
        check(batches < 2 || again.batches < batches || again.events < events, `a second sync read ${reread}: ${rule}`)
      }
    }))

  test("stops at the window's end: a sync inside the recording stores nothing that happened later, and the next brings the rest", () =>
    onBench(during, async (bench) => {
      await syncAll(bench, subject)
      const early = storedEvents(bench)
      const tooEarly = early.filter((event) => event.occurredAt > during).length
      check(tooEarly === 0, `a sync whose window ended at ${during} stored ${tooEarly} events that happened after it`)
      const rule = "that moment has to lie inside the recording, after some of them and before others"
      check(
        early.length > 0 && early.length < subject.recorded.holds.length,
        `a sync at ${during} stored ${early.length} of the ${subject.recorded.holds.length} events the recorded source holds: ${rule}`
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
      const before = `version ${earlier.sourceVersion} of ${earlier.occurredAt}`
      check(
        sortsAfter(later.sourceVersion, earlier.sourceVersion),
        `${later.source} object ${later.objectId}: version ${later.sourceVersion} of ${later.occurredAt} does not sort after ${before}`
      )
    }
  })

  test("sends no request to a host it has not declared", async () => {
    const { platforms } = await everyRun(subject)
    const refused = platforms.flatMap(({ logger }) =>
      logger.records.filter((record) => record.event === "refused").map((record) => record.fields.host)
    )
    check(refused.length === 0, `${refused.length} requests went to hosts that are not declared: ${[...new Set(refused)].join(", ")}`)
  })

  test("reads a stream from its start when it is handed a cursor it did not write", async () => {
    const fromNone = (await yielded(subject)).map(versionName)
    for (const cursor of UNREADABLE_CURSORS) {
      const fromUnreadable = (await yielded(subject, cursor)).map(versionName)
      checkSame(
        fromUnreadable,
        fromNone,
        `what a read from the cursor ${JSON.stringify(cursor)} yields`,
        "what a read from no cursor yields"
      )
    }
  })

  test("stores nothing new and does not throw when its cursor is ahead of its window, as after the clock was set back", () =>
    onBench(at, async (bench) => {
      await syncAll(bench, subject)
      // The same store, read on a clock that stands inside the recording: every stored cursor is then ahead of its window.
      const early = await syncAll({ ...bench, clock: new FakeClock(Date.parse(during)) }, subject)
      check(early.inserted === 0, `a sync whose window ended at ${during}, before its cursors, added ${early.inserted} events`)
    }))

  test("only reads: no request but a GET, or a POST to a declared read that holds no GraphQL mutation", async () => {
    const { platforms } = await everyRun(subject)
    for (const { http } of platforms) {
      for (const request of http.requests) checkIsRead(request, subject.reads ?? [])
    }
  })

  test("gives every event its own source, if it can be asked by id, lists what it holds or is pushed events", async () => {
    const events = await yielded(subject)
    const { connector } = fresh(subject, { clock: new FakeClock(Date.parse(at)) })
    // What is asked for by id, listed or pushed is stored under the connector's source: what a sync yields has to lie there too.
    if (connector.fetch === undefined && connector.listIds === undefined && connector.subscribe === undefined) return
    const foreign = events.filter((event) => event.source !== connector.source)
    const notOwn = `${foreign.length} of ${events.length} events are not of the connector's own source, ${connector.source}`
    check(foreign.length === 0, `${notOwn}, among them one of ${foreign[0]?.source}: an item asked for by id names no source`)
  })

  test("comes with a recorded source that shows what its listing and asking it by id give, if it can do either", async () => {
    const { connector } = fresh(subject, { clock: new FakeClock(Date.parse(at)) })
    // Asked of the connector as every other test asks: one that cannot say what it reads fails here too.
    await connector.streams()
    check(
      connector.listIds === undefined || subject.recorded.listing !== undefined,
      "the connector lists what it holds, and the recorded source declares no listing to check that by"
    )
    check(
      connector.fetch === undefined || subject.recorded.fetched !== undefined,
      "the connector can be asked by id, and the recorded source does not say what asking shows"
    )
  })

  const { edited = [], deleted = [], missing = [] } = subject.recorded
  if (edited.length > 0) {
    test("turns an edit into a second version of its object, and the version edited last is the one that is live", () =>
      onBench(at, async (bench) => {
        await syncAll(bench, subject)
        const rule = "the version edited last must have the latest time or, among versions of one time, the name that sorts last"
        for (const object of edited) {
          const versions = upsertsOf(bench, object)
          check(versions > 1, `${object.source} object ${object.objectId} was edited, but the log holds ${versions} versions of it`)
          const head = readHead(bench.db, { accountId: bench.accountId, source: object.source, objectId: object.objectId })
          const live = head?.op === "upsert" ? head.sourceVersion : "none"
          check(
            live === object.sourceVersion,
            `the live version of ${object.source} object ${object.objectId} is ${live}, not ${object.sourceVersion}: ${rule}`
          )
        }
      }))
  }
  if (deleted.length > 0) test("turns a deletion into a tombstone", () => checkHeads(subject, deleted, "tombstone"))
  if (missing.length > 0) test("turns an item that went out of sight into an absence", () => checkHeads(subject, missing, "absent"))

  stagedChecks(test, subject)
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
