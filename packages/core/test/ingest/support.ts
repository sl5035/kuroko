import { sourceSecretName, type Settings } from "@kuroko/protocol"
import {
  personRef,
  type Batch,
  type CheckResult,
  type Connector,
  type Cursor,
  type ItemFailure,
  type PayloadOf,
  type SourceEvent,
  type SyncWindow
} from "../../src/connectors/contract"
import { CONNECTORS, type ConnectorRegistry } from "../../src/connectors/registry"
import { appendBatch, type AppendResult } from "../../src/ingest/append"
import { derivationHandlers } from "../../src/ingest/derive"
import { drain, type RunSummary } from "../../src/ingest/jobs"
import { seededRandom, type Random } from "../../src/platform/random"
import {
  insertAccount,
  insertManagedAccount,
  openStore,
  saveAccountConfig,
  saveCheckAnswer,
  type AccountIdentity,
  type AccountTable,
  type Db,
  type SourceAccount
} from "../../src/store"
import { createTestPlatform, FakeClock, MemoryLogger, type ScriptedSource, type TestPlatform } from "../../src/testing/index"
import { ownTempHome } from "../platform/support"
import { closing } from "../store/support"

/** 2026-10-10T09:00:00.000Z: where every test's clock starts. */
export const START = Date.UTC(2026, 9, 10, 9)
export const SECOND = 1_000
export const MINUTE = 60 * SECOND
export const HOUR = 60 * MINUTE

export const ACCOUNT = "acct-work"
export const OTHER_ACCOUNT = "acct-side"
export const STREAM = "channel:launch"
/** The account a tracker bench has of its tracker, under an id of the form a core draws: a source's secret is named after such an id. */
export const TRACKER_ACCOUNT = "01JE0ACCT0000000000000000A"
export const TRACKER_TOKEN = "made-up-token"
/** Who a scripted source that goes by `linear`, as the events `issue` and `comment` make do, says a credential acts as. */
export const SCRIPTED_PERSON: AccountIdentity = { ref: personRef("linear", "scripted"), name: "Scripted Person" }

/** What a made-up connector says of a credential when it takes none: nothing is wrong, and there is nothing to choose. */
export const NOTHING_TO_CHECK: CheckResult = { problem: null, identity: null, missing: [], containers: [], expiresAt: null }
/** A signal nothing aborts. */
export const NEVER = new AbortController().signal

/** A migrated database in a temporary folder of the current test's own, with the seams ingest is handed. */
export interface Bench {
  db: Db
  clock: FakeClock
  random: Random
  logger: MemoryLogger
}

/** What a job that asks a bench's tracker is built from: a platform of doubles, the database, the tracker's registry and no address set. */
export type TrackerSeams = TestPlatform & { db: Db; connectors: ConnectorRegistry; settings(): Pick<Settings, "sources.endpoints"> }

/** A bench with a tracker in the fixture's place, and an account of it that the core runs. */
export interface TrackerBench extends Bench {
  tracker: ScriptedSource
  /** On the bench's own clock, random source and log: an id drawn through the one or the other comes from one sequence. */
  seams: TrackerSeams
}

type Envelope = Partial<Pick<SourceEvent, "source" | "sourceVersion" | "via" | "occurredAt" | "actorRef" | "visibility">>

/** A clock that holds every turn asked of it until the test lets it go, so a test can look at what was done between two turns. */
export class TurnHoldingClock extends FakeClock {
  private readonly held: (() => void)[] = []

  /** How many turns wait to be let go. */
  get waiting(): number {
    return this.held.length
  }

  override turn(): Promise<void> {
    return new Promise((resolve) => this.held.push(resolve))
  }

  /** Lets go of every turn that waits. */
  release(): void {
    for (const resolve of this.held.splice(0)) resolve()
  }
}

/** A clock that counts the turns of the event loop asked of it. */
export class TurnCountingClock extends FakeClock {
  turns = 0

  override turn(): Promise<void> {
    this.turns += 1
    return super.turn()
  }
}

/**
 * Opens a bench with one connected account in it; the database is closed and its folder removed when the test finishes.
 * Its clock starts where every bench's does, and is `clock` when the test brings one.
 */
export function openBench(clock: FakeClock = new FakeClock(START)): Bench {
  const db = closing(openStore({ paths: ownTempHome().paths, clock, logger: new MemoryLogger(), vecExtensionPath: null }))
  connect(db, ACCOUNT)
  return { db, clock, random: seededRandom(1), logger: new MemoryLogger() }
}

export function connect(db: Db, id: string): SourceAccount {
  const account: SourceAccount = { id, source: "fixture", label: "A made-up workspace", config: {}, status: "connected", createdAt: at(0) }
  insertAccount(db, account)
  return account
}

/**
 * Opens a bench an hour after the start, so after the events the shared helpers make, with the tracker in the fixture's place
 * and TRACKER_ACCOUNT as an account of it that the core runs, set up to read the named streams.
 */
export function openTrackerBench(
  tracker: ScriptedSource,
  streams: readonly string[] = ["issues"],
  clock: FakeClock = new FakeClock(START + HOUR)
): TrackerBench {
  const bench = openBench(clock)
  const platform = createTestPlatform({ clock, random: bench.random, logger: bench.logger })
  const connectors = { ...CONNECTORS, fixture: tracker.entry }
  const seams = { ...platform, db: bench.db, connectors, settings: () => ({ "sources.endpoints": {} }) }
  const opened = { ...bench, tracker, seams }
  connectTracker(opened, TRACKER_ACCOUNT, streams)
  return opened
}

/**
 * Stores an account of the bench's tracker as one the core connected itself: checked at the start, when the tracker named
 * SCRIPTED_PERSON and offered the named streams, set up to read each of those, and with its token held.
 */
export function connectTracker({ db, seams }: TrackerBench, id: string, streams: readonly string[]): void {
  const config = { containers: [...streams], since: null, options: {} }
  const containers = streams.map((stream) => ({ id: stream, name: stream, visibility: "public" as const }))
  insertManagedAccount(db, { id, source: "fixture", label: "The tracker", config, status: "connected", createdAt: at(0) })
  saveCheckAnswer(db, id, { at: at(0), identity: SCRIPTED_PERSON, answer: { problem: null, missing: [], containers, expiresAt: null } })
  saveAccountConfig(db, id, config, streams)
  seams.secrets.set(sourceSecretName(id, "token"), TRACKER_TOKEN)
}

/** The time so many minutes, and seconds, after the start. */
export function at(minutes: number, seconds = 0): string {
  return new Date(START + minutes * MINUTE + seconds * SECOND).toISOString()
}

/** The time so many milliseconds after the start, for a limit that is counted in them. */
export function afterMs(ms: number): string {
  return new Date(START + ms).toISOString()
}

function upsert(
  source: string,
  kind: SourceEvent["kind"],
  objectId: string,
  payload: NonNullable<SourceEvent["payload"]>,
  envelope: Envelope
) {
  const occurredAt = envelope.occurredAt ?? payload.createdAt ?? at(0)
  const event: SourceEvent = {
    source,
    objectId,
    sourceVersion: occurredAt,
    via: "poll",
    occurredAt,
    actorRef: null,
    visibility: "public",
    ...envelope,
    kind,
    op: "upsert",
    payload
  }
  return event
}

/** A chat message in the made-up channel #launch; a version is named after the time it happened unless the envelope says otherwise. */
export function message(objectId: string, payload: Partial<PayloadOf<"message">> = {}, envelope: Envelope = {}): SourceEvent {
  const whole: PayloadOf<"message"> = {
    url: `https://chat.example.test/launch/${objectId}`,
    createdAt: at(0),
    authorName: "Maya Okafor",
    containerId: "C-launch",
    containerName: "launch",
    parentId: null,
    text: "The rollout starts on Monday.",
    ...payload
  }
  return upsert("slack", "message", objectId, whole, envelope)
}

export function issue(objectId: string, payload: Partial<PayloadOf<"issue">> = {}, envelope: Envelope = {}): SourceEvent {
  const whole: PayloadOf<"issue"> = {
    url: `https://tracker.example.test/issue/${objectId}`,
    createdAt: at(0),
    authorName: "Theo Brandt",
    key: "ENG-142",
    title: "Rotate the signing keys",
    text: "The keys expire at the end of the quarter.",
    containerId: "team-platform",
    fields: { status: "In Progress", assignee: "Theo Brandt" },
    changes: [],
    ...payload
  }
  return upsert("linear", "issue", objectId, whole, envelope)
}

/** The id the made-up code host's connector gives number 14 of its repository 7001, as an issue and as a pull request. */
export const NUMBER_FOURTEEN = "7001#14"

/**
 * Number 14 of the made-up code host at a minute, as its connector writes it: an issue until its source makes it a pull
 * request, which keeps the number and so the id. Each says a text of its own.
 */
export function numberFourteen(kind: "issue" | "pull_request", minute: number, payload: Partial<PayloadOf<"issue">> = {}): SourceEvent {
  const whole: PayloadOf<"issue"> = {
    url: null,
    createdAt: at(0),
    authorName: "Theo Brandt",
    key: "#14",
    title: "Move the writes to the ledger",
    text: kind === "issue" ? "The old path stays readable until the cutover." : "The branch that moves the writes, ready for review.",
    containerId: "tallybrook/ledger-service",
    fields: { status: "open", assignee: null },
    refs: { assignee: [] },
    statusCategory: "started",
    changes: [],
    ...payload
  }
  return upsert("github", kind, NUMBER_FOURTEEN, whole, { occurredAt: at(minute) })
}

export function comment(objectId: string, payload: Partial<PayloadOf<"comment">> = {}, envelope: Envelope = {}): SourceEvent {
  const whole: PayloadOf<"comment"> = {
    url: `https://tracker.example.test/comment/${objectId}`,
    createdAt: at(0),
    authorName: "Priya Raman",
    parentId: "issue-1",
    text: "The staging keys are done.",
    ...payload
  }
  return upsert("linear", "comment", objectId, whole, envelope)
}

export function document(objectId: string, payload: Partial<PayloadOf<"document">> = {}, envelope: Envelope = {}): SourceEvent {
  const whole: PayloadOf<"document"> = {
    url: `https://docs.example.test/${objectId}`,
    createdAt: at(0),
    authorName: "Maya Okafor",
    title: "Launch plan",
    text: "We launch in two steps.",
    containerId: null,
    ...payload
  }
  return upsert("gdrive", "document", objectId, whole, envelope)
}

/** Someone the made-up tracker calls `id`, as the event of their own: its id is the one every event names that person by. */
export function person(id: string, payload: Partial<PayloadOf<"person">> = {}, envelope: Envelope = {}): SourceEvent {
  const whole: PayloadOf<"person"> = {
    url: `https://tracker.example.test/people/${id}`,
    createdAt: at(0),
    displayName: "Maya Okafor",
    handle: "maya",
    email: "maya@example.test",
    bot: false,
    ...payload
  }
  return upsert("linear", "person", personRef(envelope.source ?? "linear", id), whole, envelope)
}

/** One final line of the made-up meeting `meeting-1`, numbered `seq` and starting five seconds after the line before it. */
export function line(seq: number, payload: Partial<PayloadOf<"transcript_segment">> = {}, envelope: Envelope = {}): SourceEvent {
  const whole: PayloadOf<"transcript_segment"> = {
    url: null,
    createdAt: at(0, seq * 5),
    authorName: null,
    meetingId: "meeting-1",
    meetingTitle: "Launch review",
    seq,
    channel: seq % 2 === 0 ? "microphone" : "system",
    startMs: seq * 5 * SECOND,
    endMs: seq * 5 * SECOND + 4 * SECOND,
    text: `This is line ${seq}.`,
    ...payload
  }
  return upsert("meeting", "transcript_segment", `${whole.meetingId}:${seq}`, whole, envelope)
}

/** A deletion ("tombstone") or a disappearance ("absent") of an object, as the same source would report it. */
export function removal(op: "tombstone" | "absent", of: SourceEvent, occurredAt: string): SourceEvent {
  return {
    source: of.source,
    objectId: of.objectId,
    sourceVersion: occurredAt,
    via: "poll",
    occurredAt,
    actorRef: null,
    visibility: of.visibility,
    kind: of.kind,
    op,
    payload: null
  }
}

/** Appends events to the bench's account as one batch. */
export function append(
  bench: Bench,
  events: SourceEvent[],
  rest: { stream?: string; cursor?: Cursor; failures?: ItemFailure[]; accountId?: string; holdAtFirstFailure?: boolean } = {}
): AppendResult {
  const { accountId = ACCOUNT, stream = STREAM, holdAtFirstFailure } = rest
  const batch: Batch = { events, cursor: rest.cursor ?? null, failures: rest.failures ?? [] }
  return appendBatch(bench, { accountId, stream, batch, windowEnd: at(0), holdAtFirstFailure })
}

/** Derives every unit that is queued, without waiting out the quiet period of message units. */
export function deriveQueued(bench: Bench): Promise<RunSummary> {
  return drain(bench, derivationHandlers(bench), { ignoreDelays: true })
}

/**
 * A connector over pages held in memory: its cursor is the number of pages already read. `calls` keeps what each run was given.
 * While `state.failure` is set, a run throws its error once it has yielded that many pages.
 */
export function pagedConnector(pages: SourceEvent[][], failure: { after: number; error: Error } | null = null) {
  const calls: { stream: string; cursor: Cursor | null; window: SyncWindow; signal: AbortSignal }[] = []
  const state = { failure }
  const connector: Connector = {
    source: "fixture",
    capabilities: { incremental: true, fidelity: "upsert", push: false, listed: [], pollSeconds: 60 },
    check: () => Promise.resolve(NOTHING_TO_CHECK),
    streams: () => Promise.resolve([STREAM]),
    async *sync(stream, cursor, window, signal) {
      calls.push({ stream, cursor, window, signal })
      let read = 0
      for (let page = typeof cursor === "number" ? cursor : 0; page < pages.length; page++) {
        if (state.failure !== null && read === state.failure.after) throw state.failure.error
        yield { events: pages[page] ?? [], cursor: page + 1, failures: [] }
        read += 1
      }
    }
  }
  return { connector, calls, state }
}

/** Makes the database refuse an event for the object with this id, so a test can make an append fail at a chosen event. */
export function refuseObject(db: Db, objectId: string): void {
  db.exec(
    `CREATE TRIGGER refuse_object BEFORE INSERT ON source_event WHEN NEW.object_id = '${objectId}'
     BEGIN SELECT RAISE(ABORT, 'refused by the test'); END`
  )
}

/** Fails unless the full-text index holds exactly what the chunk table holds. */
export function assertIndexInStep(db: Db): void {
  db.exec("INSERT INTO chunk_fts(chunk_fts, rank) VALUES ('integrity-check', 1)")
}

/** The text of the chunks a full-text query finds, in the order of their rows. */
export function search(db: Db, query: string): string[] {
  return db
    .all<{ text: string }>(
      "SELECT c.text FROM chunk_fts f JOIN chunk c ON c.rowid = f.rowid WHERE chunk_fts MATCH ? ORDER BY c.rowid",
      query
    )
    .map((row) => row.text)
}

interface StoredEvent {
  seq: number
  objectId: string
  sourceVersion: string
  op: string
  payload: unknown
}

/** The log, oldest first, with each payload parsed, or null where it holds none. */
export function storedEvents(db: Db): StoredEvent[] {
  return db
    .all<{ seq: number; objectId: string; sourceVersion: string; op: string; payloadJson: string | null }>(
      "SELECT seq, object_id AS objectId, source_version AS sourceVersion, op, payload_json AS payloadJson FROM source_event ORDER BY seq"
    )
    .map(({ payloadJson, ...event }) => ({ ...event, payload: payloadJson === null ? null : JSON.parse(payloadJson) }))
}

interface StoredChunk {
  rowid: number
  unitKey: string
  ordinal: number
  title: string
  text: string
}

export function storedChunks(db: Db): StoredChunk[] {
  return db.all<StoredChunk>("SELECT rowid, unit_key AS unitKey, ordinal, title, text FROM chunk ORDER BY unit_key, ordinal")
}

interface QueuedJob {
  kind: string
  unitKey: string
  status: string
  runAt: string
}

/** The derivation jobs in the queue, by unit key. */
export function queuedUnits(db: Db): QueuedJob[] {
  return db.all<QueuedJob>(
    `SELECT kind, json_extract(payload_json, '$.unitKey') AS unitKey, status, run_at AS runAt FROM job
     WHERE kind = 'derive' ORDER BY unitKey, created_at`
  )
}

/** Every row of a table, for comparing what a call left behind. */
export function rows(db: Db, table: AccountTable | "job" | "source_account") {
  return db.all(`SELECT * FROM ${table} ORDER BY rowid`)
}
