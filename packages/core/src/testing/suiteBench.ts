import { z } from "zod"
import {
  type Batch,
  type CheckResult,
  type Connector,
  type Cursor,
  EVENT_KINDS,
  type IdPage,
  type ItemRef,
  type SourceEvent
} from "../connectors/contract"
import { allowSource } from "../connectors/registry"
import { appendBatch, appendReading } from "../ingest/append"
import { failureCode, isoTime } from "../ingest/encoding"
import { syncStream } from "../ingest/sync"
import { KurokoError } from "../platform/errors"
import { createAllowList } from "../platform/http"
import { type Random, seededRandom } from "../platform/random"
import { insertAccount, openStore, readHead, readStream, type Db, type EventOp } from "../store/index"
import type { ConnectorSubject, RecordedObject, RecordedSource, RecordedVersion, StagedReplies } from "./connectorSuite"
import { FakeClock } from "./fakeClock"
import { MemoryLogger } from "./memoryLogger"
import { type SeenRequest, UnrecordedRequestError } from "./recordedHttp"
import { tempHome } from "./tempHome"
import { createTestPlatform, type TestPlatform } from "./testPlatform"

/** A store in a temporary folder with one account in it, and the clock and random source every sync into it shares. */
export interface Bench {
  db: Db
  accountId: string
  clock: FakeClock
  random: Random
}

/** What a sync of every stream came to. */
export interface Outcome {
  inserted: number
  /** Whether the connector says it resumes from a cursor. */
  incremental: boolean
  /** Each stream with how many batches and events the sync read of it, the events the log already held among them. */
  read: { stream: string; batches: number; events: number }[]
}

/** What a sync leaves behind: the events the log holds, and where each stream's cursor stands. */
export interface Snapshot {
  events: unknown[]
  cursors: unknown[]
}

/** What a sync that may fail came to: the read that threw, if one did, and what the store then holds of failures. */
export interface Cut {
  /** The first read that threw: what it threw, and the stream it was reading. Absent when every stream was read to its end. */
  failed?: { thrown: unknown; stream: string }
  /** The reason of every failed item and the error of every stream, as the store holds them. */
  reasons: string[]
}

/** Everything the suite had the connector do, to judge it by as a whole: the platforms it ran on, and what it threw and left. */
export interface Trail {
  platforms: TestPlatform[]
  thrown: unknown[]
  /** The reason of every failed item and the error of every stream, as the stores then held them. */
  reasons: string[]
}

export const ACCOUNT = "acct-suite"

/**
 * The time that passes between two syncs into one store: whatever a connector names after its clock or its window then
 * gets another name, and shows up as an event too many.
 */
export const BETWEEN_SYNCS_MS = 60_000
const READ_METHODS: ReadonlySet<string> = new Set(["GET", "HEAD"])
export const GRAPHQL_BODY_SCHEMA = z.object({ query: z.string() })
const EVENT_KIND_SCHEMA = z.enum(EVENT_KINDS)

/** Runs `use` on a store of its own whose clock stands at `start`, and removes the store's folder afterwards. */
export async function onBench<T>(start: string, use: (bench: Bench) => Promise<T>): Promise<T> {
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
export function fresh(
  subject: ConnectorSubject,
  shared: { clock: FakeClock; random?: Random },
  staged: StagedReplies = {}
): { platform: TestPlatform; connector: Connector } {
  // A request gets the first unused response that matches it: the staged ones come first, and the recording's answer the rest.
  const recordings = [...(staged.exchanges ?? []), ...(subject.recorded.exchanges ?? [])]
  const allowList = createAllowList()
  // Allowed as a core allows a source's hosts, so that a reply that limits is read by the profile the app reads it by.
  allowSource(allowList, { hosts: subject.hosts, rateProfile: subject.rateProfile ?? null }, undefined)
  const platform = createTestPlatform({ ...shared, allowList, recordings })
  return { platform, connector: subject.build(platform) }
}

/** Syncs every stream as the core does: from its stored cursor, through the real ingest. */
export async function syncAll({ db, accountId, clock, random }: Bench, subject: ConnectorSubject): Promise<Outcome> {
  const { platform, connector } = fresh(subject, { clock, random })
  let inserted = 0
  const read: Outcome["read"] = []
  for (const stream of await connector.streams()) {
    const result = await located(platform, syncOf({ db, accountId }, stream), () =>
      syncStream({ db, clock, random, logger: platform.logger }, { account: { id: accountId }, connector, stream, signal: unaborted() })
    )
    inserted += result.inserted
    read.push({ stream, batches: result.batches, events: result.inserted + result.duplicates })
  }
  return { inserted, incremental: connector.capabilities.incremental, read }
}

/**
 * Syncs every other stream whole, then stores the first batches of one and abandons the connector's iterator, as a process
 * that dies there would: a core reads each stream apart, so one cut short delays no other's read.
 */
export async function syncPart(
  { db, accountId, clock, random }: Bench,
  subject: ConnectorSubject,
  stream: string,
  batches: number
): Promise<void> {
  const { platform, connector } = fresh(subject, { clock, random })
  const windowEnd = isoTime(clock.now())
  for (const other of await connector.streams()) {
    if (other === stream) continue
    await located(platform, syncOf({ db, accountId }, other), () =>
      syncStream(
        { db, clock, random, logger: platform.logger },
        { account: { id: accountId }, connector, stream: other, signal: unaborted() }
      )
    )
  }
  let stored = 0
  await located(platform, syncFrom(stream, null), async () => {
    for await (const batch of connector.sync(stream, null, { end: windowEnd }, unaborted())) {
      appendBatch({ db, clock, random }, { accountId, stream, batch, windowEnd })
      stored += 1
      if (stored === batches) break
    }
  })
}

/** Reads every stream again from no cursor into a store that holds it already, and returns how many events that added. */
export async function replay({ db, accountId, clock, random }: Bench, subject: ConnectorSubject): Promise<number> {
  const { platform, connector } = fresh(subject, { clock, random })
  const windowEnd = isoTime(clock.now())
  let inserted = 0
  for (const stream of await connector.streams()) {
    await located(platform, syncFrom(stream, null), async () => {
      for await (const batch of connector.sync(stream, null, { end: windowEnd }, unaborted())) {
        inserted += appendBatch({ db, clock, random }, { accountId, stream, batch, windowEnd }).inserted
      }
    })
  }
  return inserted
}

/** Every batch of every stream, read from the cursor given, from none when omitted, and stored nowhere. */
export async function read(subject: ConnectorSubject, cursor: Cursor | null = null): Promise<{ stream: string; batches: Batch[] }[]> {
  const { platform, connector } = fresh(subject, { clock: new FakeClock(Date.parse(subject.recorded.at)) })
  const window = { end: isoTime(platform.clock.now()) }
  const streams: { stream: string; batches: Batch[] }[] = []
  for (const stream of await connector.streams()) {
    const batches: Batch[] = []
    await located(platform, syncFrom(stream, cursor), async () => {
      for await (const batch of connector.sync(stream, cursor, window, unaborted())) batches.push(batch)
    })
    streams.push({ stream, batches })
  }
  return streams
}

export async function batchCounts(subject: ConnectorSubject): Promise<{ stream: string; count: number }[]> {
  return (await read(subject)).map(({ stream, batches }) => ({ stream, count: batches.length }))
}

export async function yielded(subject: ConnectorSubject, cursor: Cursor | null = null): Promise<SourceEvent[]> {
  return (await read(subject, cursor)).flatMap(({ batches }) => batches.flatMap((batch) => batch.events))
}

/** What the connector's check says of a credential, on the responses staged for it. */
export async function checked(subject: ConnectorSubject, staged: StagedReplies): Promise<CheckResult> {
  const { platform, connector } = fresh(subject, { clock: new FakeClock(Date.parse(subject.recorded.at)) }, staged)
  return located(platform, "a check of the credential", () => connector.check(unaborted()))
}

/**
 * Syncs one stream after another through the real ingest, on the responses staged for it, and stops at the first read that
 * throws: what it threw is kept and not thrown on, for a test that asks how a read ended.
 */
export async function syncUntilFailure(
  { db, accountId, clock, random }: Bench,
  subject: ConnectorSubject,
  staged: StagedReplies
): Promise<Cut> {
  const { platform, connector } = fresh(subject, { clock, random }, staged)
  for (const stream of await connector.streams()) {
    try {
      await located(platform, syncOf({ db, accountId }, stream), () =>
        syncStream({ db, clock, random, logger: platform.logger }, { account: { id: accountId }, connector, stream, signal: unaborted() })
      )
    } catch (err) {
      return { failed: { thrown: err, stream }, reasons: reasonsOf({ db }) }
    }
  }
  return { reasons: reasonsOf({ db }) }
}

/** The reason of every failed item and the error of every stream, as the store holds them. */
function reasonsOf({ db }: Pick<Bench, "db">): string[] {
  const reasons = db.all<{ reason: string | null }>("SELECT reason FROM sync_failure UNION ALL SELECT last_error FROM sync_stream")
  return reasons.flatMap(({ reason }) => (reason === null ? [] : [reason]))
}

/** A request of one of the suite's reads that no recording answers, named with the read that made it and what it asked for. */
class UnansweredReadError extends UnrecordedRequestError {}

/**
 * Runs one read of a connector. When a request of it finds no recorded response, says which read that was and what its last
 * request asked for: the HTTP double names the host alone, which is too little to mend a recorded source by.
 */
async function located<T>({ http, clock }: TestPlatform, what: string, read: () => Promise<T>): Promise<T> {
  try {
    return await read()
  } catch (err) {
    if (!(err instanceof UnrecordedRequestError)) throw err
    const asked = http.requests.at(-1)
    // A connector that asks through another double than its platform's leaves no request here: its read is named without a path.
    const { pathname, search } = asked === undefined ? { pathname: "", search: "" } : new URL(asked.url)
    throw new UnansweredReadError(`${err.message}${pathname}${search}, asked by ${what} at ${isoTime(clock.now())}`)
  }
}

/** Names a sync of a stream by the cursor it starts from, for `located`. */
function syncFrom(stream: string, cursor: unknown): string {
  return `a sync of stream ${JSON.stringify(stream)} from ${cursor === null ? "no cursor" : "a cursor"}`
}

/** Names a sync of a stream from whatever cursor the store holds for it. */
function syncOf({ db, accountId }: Pick<Bench, "db" | "accountId">, stream: string): string {
  return syncFrom(stream, readStream(db, { accountId, stream })?.cursor ?? null)
}

/** What a read ended as, for a message: its code or class, and for a request no recording answered what was said of it. */
export function endedAs(err: unknown): string {
  return err instanceof UnansweredReadError ? err.message : failureCode(err)
}

/** The recording itself and every section the recorded source declares: all of it that holds responses. */
export function sections(recorded: RecordedSource): StagedReplies[] {
  const { credential, refused, underPermitted, rateLimited, wrongItem, wrongPage, listing, fetched } = recorded
  const staged: (StagedReplies | undefined)[] = [credential, refused, underPermitted, rateLimited, wrongItem, wrongPage, listing, fetched]
  return [recorded, ...staged.filter((section) => section !== undefined)]
}

/**
 * Has the connector make every kind of read the suite has it make: a whole sync and the one that follows from its cursors, a sync
 * inside the recording and the one that goes on from there, and each check, staged sync, read by id and listing, whose failures are kept.
 */
export async function everyRun(subject: ConnectorSubject): Promise<Trail> {
  const { at, during, credential, refused, underPermitted, rateLimited, wrongItem, wrongPage, listing, fetched } = subject.recorded
  const trail: Trail = { platforms: [], thrown: [], reasons: [] }
  const keep = (err: unknown): void => void trail.thrown.push(err)
  const watched: ConnectorSubject = {
    ...subject,
    build(platform) {
      trail.platforms.push(platform)
      return subject.build(platform)
    }
  }
  // The first read of an account, and the one every poll after it makes: from the cursors the first one stored.
  await onBench(at, async (bench) => {
    await syncAll(bench, watched)
    bench.clock.advance(BETWEEN_SYNCS_MS)
    await syncAll(bench, watched)
    trail.reasons.push(...reasonsOf(bench))
  })
  // A read that ends at its window's end in the middle of what the source holds, and the one that goes on from there.
  await onBench(during, async (bench) => {
    await syncAll(bench, watched)
    bench.clock.advance(Date.parse(at) - bench.clock.now())
    await syncAll(bench, watched)
    trail.reasons.push(...reasonsOf(bench))
  })
  // The credential the source takes is checked on the recording alone where no section stages its responses.
  for (const staged of [credential ?? {}, refused, underPermitted]) {
    if (staged !== undefined) await checked(watched, staged).catch(keep)
  }
  // Each staged failure is met by a first read on a store of its own, as the test of it meets it.
  for (const staged of [rateLimited, wrongItem, wrongPage]) {
    if (staged === undefined) continue
    const cut = await onBench(at, (bench) => syncUntilFailure(bench, watched, staged))
    if (cut.failed !== undefined) keep(cut.failed.thrown)
    trail.reasons.push(...cut.reasons)
  }
  // Asking by id and listing follow a whole sync into a store of their own, as the tests of both have them.
  if (listing !== undefined || fetched !== undefined) {
    await onBench(at, async (bench) => {
      const { read: streams } = await syncAll(bench, watched)
      if (fetched !== undefined) await askById(bench, watched, fetched).catch(keep)
      if (listing !== undefined) for (const { stream } of streams) await listedAndResumed(bench, watched, listing, stream).catch(keep)
      trail.reasons.push(...reasonsOf(bench))
    })
  }
  return trail
}

/** Fails for a request that could change the source: anything but a GET or a HEAD, save a POST to a declared read. */
export function checkIsRead({ method, url, body }: SeenRequest, reads: string[]): void {
  if (READ_METHODS.has(method)) return
  const { host, pathname } = new URL(url)
  check(method === "POST", `a ${method} request went to ${host}: a connector only reads`)
  check(reads.includes(pathname), `a POST went to ${host}${pathname}, which the connector does not declare as a read`)
  check(
    !queriesOf(body).some((query) => /\bmutation\b/.test(query)),
    `a POST to ${host}${pathname} carries a GraphQL mutation: a connector only reads`
  )
}

/** What of a posted body can be a GraphQL document: the `query` of a JSON object or of each entry of a JSON list, else its own text. */
function queriesOf(body: string): string[] {
  let json: unknown
  try {
    json = JSON.parse(body)
  } catch {
    // A body that is no JSON may be the document itself, or a form that holds it: it is looked at as the text it decodes to.
    return [decoded(body)]
  }
  return (Array.isArray(json) ? json : [json]).map((one) => GRAPHQL_BODY_SCHEMA.safeParse(one).data?.query ?? "")
}

function decoded(form: string): string {
  try {
    // A form's plus signs stay as they are: one ends a word just as the space it stands for does.
    return decodeURIComponent(form)
  } catch {
    // A text with a stray percent sign is no form: it is looked at as it is.
    return form
  }
}

/** Every page of one stream's listing from a cursor, read by a connector of its own on the responses staged for the listing. */
export async function listedPages(
  { clock, random }: Bench,
  subject: ConnectorSubject,
  staged: StagedReplies,
  stream: string,
  cursor: Cursor | null
): Promise<IdPage[]> {
  const { platform, connector } = fresh(subject, { clock, random }, staged)
  const { listIds } = connector
  check(listIds !== undefined, "the recorded source declares a listing, and the connector has none")
  const pages: IdPage[] = []
  const what = `a listing of stream ${JSON.stringify(stream)} from ${cursor === null ? "its start" : "the cursor of a page"}`
  await located(platform, what, async () => {
    for await (const page of listIds.call(connector, stream, cursor, unaborted())) pages.push(page)
  })
  return pages
}

/**
 * Lists a stream from its start, then from its first page's cursor where more than one page came, as after a stop there, and
 * from its last page's cursor, where a listing has no page left to yield.
 */
async function listedAndResumed(bench: Bench, subject: ConnectorSubject, staged: StagedReplies, stream: string): Promise<void> {
  const pages = await listedPages(bench, subject, staged, stream, null)
  const [first, last] = [pages.at(0), pages.at(-1)]
  if (first !== undefined && pages.length > 1) await listedPages(bench, subject, staged, stream, first.cursor)
  if (last !== undefined) await listedPages(bench, subject, staged, stream, last.cursor)
}

/** The live objects of the given kinds whose newest version was read in a stream. */
export function liveOf({ db, accountId }: Bench, stream: string, kinds: readonly string[]): ItemRef[] {
  const rows = db.all<ItemRef>(
    "SELECT object_id AS objectId, kind FROM object_head WHERE account_id = ? AND stream = ? AND op = 'upsert'",
    accountId,
    stream
  )
  return rows.filter(({ kind }) => kinds.includes(kind))
}

/**
 * Asks the connector by id for every object the recorded source names, stream by stream, at its `during`, and stores what it answers as
 * the core does. Returns how many events that added, how many objects it reported as failed, and by object id the version it answered with.
 */
export async function askById(
  { db, accountId, random }: Bench,
  subject: ConnectorSubject,
  fetched: NonNullable<RecordedSource["fetched"]>
): Promise<{ added: number; failures: number; versions: Map<string, string> }> {
  // The clock stands inside the recording, behind the source's replies: a reading timed by it stores a removal behind what is newest.
  const clock = new FakeClock(Date.parse(subject.recorded.during))
  const { platform, connector } = fresh(subject, { clock, random }, fetched)
  const { fetch } = connector
  check(fetch !== undefined, "the recorded source says what asking by id shows, and the connector cannot be asked")
  const byStream = new Map<string, ItemRef[]>()
  for (const { source, objectId } of [...fetched.live, ...fetched.deleted, ...fetched.hidden]) {
    const head = readHead(db, { accountId, source, objectId })
    const stream = head?.stream ?? null
    const named = `the recorded source names ${source} object ${objectId} to ask for by id`
    check(
      source === connector.source && head !== undefined && stream !== null,
      `${named}: it has to be an object of the connector's own source, ${connector.source}, that a whole sync stored`
    )
    check(
      head.op === "upsert",
      `${named}, and a whole sync left it removed: an object the feed itself removes belongs in deleted or missing`
    )
    // An item is asked for as the kind the log holds it as: the recorded source names an object without one.
    byStream.set(stream, [...(byStream.get(stream) ?? []), { objectId, kind: EVENT_KIND_SCHEMA.parse(head.kind) }])
  }
  const result = { added: 0, failures: 0, versions: new Map<string, string>() }
  for (const [stream, items] of byStream) {
    const what = `a read of ${items.length} objects of stream ${JSON.stringify(stream)} by id`
    const reading = await located(platform, what, () => fetch.call(connector, stream, items, unaborted()))
    const foreign = reading.events.filter((event) => event.source !== connector.source).length
    check(foreign === 0, `asked by id, the connector answered with ${foreign} events of another source than its own`)
    // Every event is of the connector's own source by now, so its id alone says which object it is of.
    const ids = reading.events.map(({ objectId }) => objectId)
    const repeated = ids.find((id) => ids.indexOf(id) !== ids.lastIndexOf(id))
    const versions = ids.filter((id) => id === repeated).length
    const answered = `asked by id, the connector answered with ${versions} versions of ${connector.source} object ${repeated}`
    check(repeated === undefined, `${answered}: a reading holds one version of an object at most, its newest`)
    const appended = appendReading({ db, clock, random }, { accountId, stream, source: connector.source, reading })
    for (const { objectId, sourceVersion } of reading.events) result.versions.set(objectId, sourceVersion)
    result.added += appended.inserted
    result.failures += appended.failures
  }
  return result
}

/** Checks that the newest version of each object is a removal of the given kind, and returns how many objects that was. */
export function checkRemoved({ db, accountId }: Bench, objects: RecordedObject[], op: EventOp): number {
  for (const { source, objectId } of objects) {
    const found = readHead(db, { accountId, source, objectId })?.op ?? "nothing"
    check(found === op, `asked for by id, the newest version of ${source} object ${objectId} is ${found}, not ${op}`)
  }
  return objects.length
}

/** Whether a batch of the stream is stored, and with it the cursor the next read goes on from. */
export function hasCursor({ db, accountId }: Bench, stream: string): boolean {
  return (readStream(db, { accountId, stream })?.cursor ?? null) !== null
}

export function versionName({ source, objectId, sourceVersion }: RecordedVersion): string {
  return `version ${sourceVersion} of ${source} object ${objectId}`
}

export function refName({ kind, objectId }: ItemRef): string {
  return `${kind} ${objectId}`
}

export function snapshot({ db }: Bench): Snapshot {
  return {
    // By identity, not by place: a sync that was stopped and resumed stores the same events in another order.
    events: db.all("SELECT event_id, op, occurred_at, payload_json IS NULL AS erased FROM source_event ORDER BY event_id"),
    cursors: db.all("SELECT stream, cursor_json FROM sync_stream ORDER BY stream")
  }
}

export function upsertsOf({ db, accountId }: Bench, { source, objectId }: RecordedObject): number {
  const row = db.get<{ versions: number }>(
    "SELECT count(*) AS versions FROM source_event WHERE account_id = ? AND source = ? AND object_id = ? AND op = 'upsert'",
    accountId,
    source,
    objectId
  )
  return row?.versions ?? 0
}

/** What the log holds: each event by what names it, with when it happened. */
export function storedEvents({ db }: Bench): (RecordedVersion & { occurredAt: string })[] {
  return db.all("SELECT source, object_id AS objectId, source_version AS sourceVersion, occurred_at AS occurredAt FROM source_event")
}

/**
 * Fails unless the log holds exactly the versions the recorded source is said to hold, less those said to stay unstored:
 * none lost, and none made up.
 */
export function checkHolds(bench: Bench, subject: ConnectorSubject, when: string, unstored: RecordedVersion[] = []): void {
  const left = new Set(unstored.map(versionName))
  const stored = new Set(storedEvents(bench).map(versionName))
  const recorded = new Set(subject.recorded.holds.map(versionName).filter((version) => !left.has(version)))
  const lost = [...recorded].filter((version) => !stored.has(version))
  const madeUp = [...stored].filter((version) => !recorded.has(version))
  check(
    lost.length === 0,
    `${when}, the log lacks ${lost.length} of the ${recorded.size} events the recorded source holds, among them ${lost[0]}`
  )
  check(madeUp.length === 0, `${when}, the log holds ${madeUp.length} events the recorded source does not, among them ${madeUp[0]}`)
}

/** Syncs the recorded source and checks that the newest version of each object is a removal of the given kind. */
export function checkHeads(subject: ConnectorSubject, objects: RecordedObject[], op: EventOp): Promise<void> {
  return onBench(subject.recorded.at, async (bench) => {
    await syncAll(bench, subject)
    for (const { source, objectId } of objects) {
      const found = readHead(bench.db, { accountId: bench.accountId, source, objectId })?.op ?? "nothing"
      check(found === op, `the newest version of ${source} object ${objectId} is ${found}, not ${op}`)
    }
  })
}

/** A signal nothing aborts, made afresh for each read: the suite calls no read off. */
export function unaborted(): AbortSignal {
  return new AbortController().signal
}

export function checkSame(actual: unknown[], expected: unknown[], what: string, reference: string): void {
  check(
    JSON.stringify(actual) === JSON.stringify(expected),
    `${what} (${actual.length} rows) is not ${reference} (${expected.length} rows)`
  )
}

/**
 * Thrown by a check of the shared suite that does not hold: its message is the suite's own, of counts, identifiers and times.
 * The one text of a recorded source it quotes is a planted one, which is made up.
 */
export class SuiteCheckError extends KurokoError {}

export function check(holds: boolean, problem: string): asserts holds {
  if (!holds) throw new SuiteCheckError(problem)
}
