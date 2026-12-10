import { z } from "zod"
import { EVENT_KINDS, ITEM_KINDS, type GoneItem, type ItemFailure, type ItemRef, type Reading } from "../connectors/contract"
import type { Clock } from "../platform/clock"
import type { Random } from "../platform/random"
import {
  clearFailure,
  dueFailures,
  giveUpFailures,
  nextFailureAt,
  readAccount,
  readAccountState,
  type SourceAccount,
  type StreamRef
} from "../store/accounts"
import { countChunksNaming } from "../store/chunks"
import type { Db } from "../store/database"
import { readHead } from "../store/events"
import { dropPassedLimits, limitedUntil, saveLimit, streamBlockedBy } from "../store/streamRuns"
import { endSweepReading, forgetSweepItems, readSweep, streamsToReread, sweepItemsToRead, type SweepItem } from "../store/sweeps"
import { connectorOf, REFETCH_JOB, refetchRequest } from "./accounts"
import { appendReading, itemKey, type AppendResult } from "./append"
import { OTHER_IDENTITY, storeCheckAnswer } from "./check"
import { failureCode, isoTime } from "./encoding"
import { enqueue, type JobHandlers, type JobRequest } from "./jobs"
import { isRead, outcomeOfFailure, RUN_LIMIT_MS, type RunOutcome, type SyncJobSeams } from "./syncJob"

/** The most items one run asks a source for by id. */
export const REFETCH_ITEMS = 50
/** The most chunks that the removals in one part of a reading may take away; one removal that takes more is a part of its own. */
export const REMOVAL_PART_CHUNKS = 100
/** How long a re-read or a sweep waits after a run that found its source unavailable, in milliseconds. */
export const UNAVAILABLE_WAIT_MS = 1_800_000
/** The reason an item is recorded as failing with when a read by id that asked for it said nothing of it. */
export const UNANSWERED = "unanswered"
/** The reason an item is recorded as failing with when the reply to a read by id of that item alone did not fit. */
export const UNREADABLE_REPLY = "schema_drift"
/** The ends of an ask that leave the work as it stands, to go on once the source can be asked again. */
export const INTERRUPTIONS: ReadonlySet<RunOutcome["kind"]> = new Set(["limited", "unavailable", "secret_not_held", "auth_failed"])

/** What a job about one stream holds once it may ask the stream's source: the account, and the signal that calls it off. */
export interface StreamJobStart {
  ref: StreamRef
  account: SourceAccount
  signal: AbortSignal
}

/** How one ask of a source for items by id ended: stored, called off, or not answered. */
type Asked = { end: "read" } | { end: "stopped" } | { end: "failed"; err: unknown; outcome: RunOutcome }

/** How many items a run counted as failing because the reply to their own call did not fit, and where the last of them did not. */
interface Rejected {
  items: number
  path: string | null
}

/** What a read by id answered, or one part of it, as it is stored. */
interface Answer {
  reading: Reading
  /** The items answered under the other of their two kinds: what they failed with under the kind they were asked with goes. */
  otherKind: ItemRef[]
  /** The ids of what the stream's sweep handed on and the read asked about: the hand-over is over for them, whatever the answer. */
  handedOver: string[]
}

const REQUEST_SCHEMA = z.strictObject({ accountId: z.string(), stream: z.string() })
const KIND_SCHEMA = z.enum(EVENT_KINDS)

/**
 * Looks at a stream's account as a job about the stream starts. Undefined when the source is not to be asked: the account is
 * not read, reads the stream no more or has its credential refused, or it is limited and the job was asked for again for then.
 */
export function startStreamJob(
  seams: Pick<SyncJobSeams, "db" | "clock" | "random" | "stops">,
  request: (accountId: string, stream: string) => JobRequest,
  payload: unknown,
  jobSignal: AbortSignal | undefined
): StreamJobStart | undefined {
  const { db, clock, stops } = seams
  const ref = REQUEST_SCHEMA.parse(payload)
  const account = readAccount(db, ref.accountId)
  const state = readAccountState(db, ref.accountId)
  if (account === undefined || !isRead(account, state) || !state.streams.includes(ref.stream)) return undefined
  if (state.check?.answer?.problem === "auth_failed" || state.check?.error === OTHER_IDENTITY) return undefined
  const now = clock.now()
  dropPassedLimits(db, ref.accountId, isoTime(now))
  const limited = limitedUntil(db, ref.accountId, isoTime(now))
  if (limited !== null) {
    enqueue(seams, { ...request(ref.accountId, ref.stream), delayMs: Date.parse(limited) - now })
    return undefined
  }
  const own = stops.signal(ref.accountId)
  return { ref, account, signal: jobSignal === undefined ? own : AbortSignal.any([jobSignal, own]) }
}

/**
 * Writes what an ask the source did not answer comes to for the account, and returns how long the job waits for its
 * next run; undefined when nothing is queued, and whatever next asks for the account's reads asks for the job again.
 */
export function settleFailedAsk(
  seams: Pick<SyncJobSeams, "db" | "clock" | "random" | "onChanged">,
  accountId: string,
  outcome: RunOutcome
): number | undefined {
  const { db, clock } = seams
  const now = clock.now()
  const at = isoTime(now)
  if (outcome.kind === "limited") {
    saveLimit(db, { accountId, resource: outcome.resource, until: isoTime(outcome.until), at })
    return outcome.until - now
  }
  if (outcome.kind === "unavailable") return UNAVAILABLE_WAIT_MS
  if (outcome.kind === "auth_failed") {
    // As for a read of a stream: the source's answer is the newest word on the credential, and the account's check from here on.
    storeCheckAnswer(seams, accountId, {
      at,
      identity: null,
      answer: { problem: "auth_failed", missing: [], containers: [], expiresAt: null }
    })
    seams.onChanged(accountId)
  }
  return undefined
}

/**
 * What a run's record says of an ask the source did not answer: the outcome's own word where it only interrupts, and
 * `failed` for any other, with the error's code and, for a reply that did not fit, the path. Never a value.
 */
export function failedAskFields(err: unknown, outcome: RunOutcome): Record<string, string> {
  if (INTERRUPTIONS.has(outcome.kind)) return { outcome: outcome.kind }
  const failed = { outcome: "failed", error: failureCode(err) }
  return outcome.kind === "blocked" && outcome.path !== null ? { ...failed, path: outcome.path } : failed
}

/** Asks for the re-read, due at once, of each of the streams that has something to be read again by id. */
export function queueRefetches(seams: { db: Db; clock: Clock; random: Random }, accountId: string, streams: readonly string[]): void {
  for (const stream of streamsToReread(seams.db, accountId)) {
    // One that waits is brought forward: with nothing due yet, it asks its source nothing and waits again.
    if (streams.includes(stream)) enqueue(seams, refetchRequest(accountId, stream))
  }
}

/** What a job runner needs to read again, by id, the items that are set aside and those a sweep handed on, 50 to a run. */
export function refetchHandlers(seams: SyncJobSeams): JobHandlers {
  return {
    [REFETCH_JOB]: async (payload, jobSignal) => {
      const start = startStreamJob(seams, refetchRequest, payload, jobSignal)
      if (start !== undefined) await reread(seams, start)
    }
  }
}

/** One run of a stream's re-read: asks its source by id for what is due, stores the answer, and asks for the run that follows. */
async function reread(seams: SyncJobSeams, { ref, account, signal }: StreamJobStart): Promise<void> {
  const { db, clock, logger } = seams
  // The source refused the stream's own read, so its answers by id could hide all the stream held. The run of that read that
  // reaches its window's end asks for this job again.
  if (streamBlockedBy(db, ref) !== null) return
  const startedAt = clock.monotonic()
  const again = (delayMs: number): void => enqueue(seams, { ...refetchRequest(ref.accountId, ref.stream), delayMs })
  const connector = connectorOf(seams, account)
  const readById = connector.fetch?.bind(connector)
  if (readById === undefined) return
  const { source } = connector
  const now = clock.now()
  // What can never be asked for by id is set aside no longer: it stays among the stream's failures.
  giveUpFailures(db, ref, { source, kinds: EVENT_KINDS })
  const { items, handed } = itemsToAsk(db, ref, source, now)
  if (items.length === 0) {
    // What a sweep handed on has all been asked about: the job waits for the next item set aside, where there is one.
    endSweepReading(db, ref, isoTime(now))
    const next = nextFailureAt(db, ref, { source, kinds: EVENT_KINDS })
    if (next !== undefined) again(Date.parse(next) - now)
    return
  }
  const swept = new Set(handed.map((item) => item.objectId))
  // An object the listing did not name that the source still shows: the listing missed it.
  const unlisted = new Set(handed.flatMap((item) => (item.found === "missing" ? [item.objectId] : [])))
  const stored = { inserted: 0, failures: 0, missed: 0 }
  const rejected: Rejected = { items: 0, path: null }

  /** Stores what the source answered about some of the items, in parts, and adds it to what the run stored; a stop ends it. */
  const keep = async (reading: Reading, of: ItemRef[]): Promise<Asked> => {
    const answer = answerOf(db, ref, source, reading, of, swept)
    stored.missed += reading.events.filter((event) => unlisted.has(event.objectId)).length
    let parts = 0
    const store = (part: Answer): void => {
      const appended = storePart(seams, ref, source, part)
      if (appended.erasedAnswers.length > 0) seams.onAnswersErased(appended.erasedAnswers)
      if (appended.changedSubjects.length > 0) seams.onFactsChanged(appended.changedSubjects)
      stored.inserted += appended.inserted
      stored.failures += appended.failures
      parts += 1
    }
    const first = firstPart(source, answer)
    if (first !== undefined) store(first)
    let left = answer.reading.gone
    while (left.length > 0) {
      if (parts > 0) {
        // One part, then the event loop gets its turn. A stop that came meanwhile stores no further part: what the later
        // parts name waits as it was, to be asked for again.
        await clock.turn()
        if (signal.aborted) return { end: "stopped" }
      }
      const removals = removalsByWeight(db, ref.accountId, source, left)
      left = left.slice(removals.length)
      store(removalsPart(source, answer, removals))
    }
    return { end: "read" }
  }

  /** Asks the source about some of the items, and stores what it answers. */
  const ask = async (of: ItemRef[]): Promise<Asked> => {
    let reading: Reading
    try {
      reading = await readById(ref.stream, of, signal)
    } catch (err) {
      // A read that was called off rejects with whatever its signal was aborted with: the signal says so, and no error's class.
      if (signal.aborted) return { end: "stopped" }
      const outcome = outcomeOfFailure(err, clock.now())
      if (outcome === undefined) throw err
      if (of.length > 1 || !isUnfit(outcome)) return { end: "failed", err, outcome }
      // The reply to a call of one item that does not fit is that item's own: it is counted as failing, and nothing else is.
      rejected.items += 1
      rejected.path = outcome.path
      reading = unreadable(source, of)
    }
    // An answer that came after the read was called off is not stored: the account may be on its way out.
    if (signal.aborted) return { end: "stopped" }
    return keep(reading, of)
  }

  const record = (fields: Record<string, number | string>): void => {
    const durationMs = Math.round(clock.monotonic() - startedAt)
    // Counts, a code and a path: never the stream's name, an object's id or anything a reply held.
    logger.info("ingest", "refetch_run", { accountId: ref.accountId, source: account.source, items: items.length, ...fields, durationMs })
  }
  let asked = await ask(items)
  if (asked.end === "failed" && isUnfit(asked.outcome)) {
    // The reply may be one item's own: each is asked for alone, so that an item that cannot be read keeps none of the others back.
    for (const item of items) {
      await clock.turn()
      asked = await ask([item])
      // Looked at after each call, so that a run settles one item at least.
      if (asked.end !== "read" || clock.monotonic() - startedAt >= RUN_LIMIT_MS) break
    }
  }
  if (asked.end === "stopped") return record({ outcome: "stopped" })
  if (asked.end === "failed") {
    const delayMs = settleFailedAsk(seams, ref.accountId, asked.outcome)
    if (delayMs !== undefined) again(delayMs)
    return record(failedAskFields(asked.err, asked.outcome))
  }
  record({ outcome: "read", ...stored, ...rejectedFields(rejected) })
  // The next run asks for what is still due, or ends the sweep's hand-over and waits.
  again(0)
}

/** Whether a read by id was rejected for a reply that did not fit, which may be the fault of one item alone. */
function isUnfit(outcome: RunOutcome): outcome is Extract<RunOutcome, { kind: "blocked" }> {
  return outcome.kind === "blocked" && outcome.code === "schema_drift"
}

/** What a call of one item whose reply did not fit comes to: a reading of nothing but that item's failure. */
function unreadable(source: string, items: readonly ItemRef[]): Reading {
  const failures = items.map(({ kind, objectId }) => ({ source, kind, objectId, reason: UNREADABLE_REPLY }))
  // Timed as a connector times a reading that holds nothing to time.
  return { at: isoTime(0), events: [], gone: [], failures }
}

/** What a run's record says of the items whose own call's reply did not fit: nothing where there were none. */
function rejectedFields({ items, path }: Rejected): Record<string, number | string> {
  if (items === 0) return {}
  return path === null ? { rejected: items } : { rejected: items, path }
}

/** The items of a stream to ask for now: those set aside whose time has come, then what the stream's sweep handed on. */
function itemsToAsk(db: Db, ref: StreamRef, source: string, now: number): { items: ItemRef[]; handed: SweepItem[] } {
  const due = dueFailures(db, ref, { source, kinds: EVENT_KINDS, now: isoTime(now), limit: REFETCH_ITEMS })
  const room = REFETCH_ITEMS - due.length
  const handed = readSweep(db, ref)?.phase === "reading" ? sweepItemsToRead(db, ref, { source, limit: room }) : []
  // Told apart by kind and id, as ingest tells items apart: one that is both set aside and handed on is asked for once.
  const items = new Map(
    [...due, ...handed].map(({ kind, objectId }) => [itemKey({ source, kind, objectId }), { kind: KIND_SCHEMA.parse(kind), objectId }])
  )
  return { items: [...items.values()], handed }
}

/**
 * What is stored of a read by id: no removal of anything it was not asked about, nor one that hides what another stream holds
 * live; a failure for each item it said nothing of under either of the item's kinds; what a sweep handed on as a reconciliation.
 */
function answerOf(db: Db, ref: StreamRef, source: string, reading: Reading, asked: readonly ItemRef[], swept: ReadonlySet<string>): Answer {
  const ids = new Set(asked.map((item) => item.objectId))
  const gone = reading.gone.filter(
    ({ objectId, how }) => ids.has(objectId) && !(how === "hidden" && isLiveElsewhere(db, ref, source, objectId))
  )
  const named = namesIn(source, { ...reading, gone })
  const answers = (kind: string | undefined, objectId: string): boolean =>
    kind !== undefined && named.has(itemKey({ source, kind, objectId }))
  const otherKind = asked.filter(({ kind, objectId }) => answers(otherItemKind(kind), objectId))
  const unanswered: ItemFailure[] = asked
    .filter(({ kind, objectId }) => !answers(kind, objectId) && !answers(otherItemKind(kind), objectId))
    .map(({ kind, objectId }) => ({ source, kind, objectId, reason: UNANSWERED }))
  const events = reading.events.map((event) => (swept.has(event.objectId) ? { ...event, via: "reconcile" as const } : event))
  const handedOver = asked.flatMap((item) => (swept.has(item.objectId) ? [item.objectId] : []))
  return { reading: { ...reading, events, gone, failures: [...reading.failures, ...unanswered] }, otherKind, handedOver }
}

/** Whether the store holds the object live as another stream read it: a word of this stream's does not hide it then. */
function isLiveElsewhere(db: Db, { accountId, stream }: StreamRef, source: string, objectId: string): boolean {
  const head = readHead(db, { accountId, source, objectId })
  // A head that names no stream was stored before streams were recorded: it counts as another's.
  return head !== undefined && head.op === "upsert" && head.stream !== stream
}

/** The keys of the items a reading names: by an event, an entry of `gone` or a failure. */
function namesIn(source: string, { events, gone, failures }: Reading): Set<string> {
  return new Set([
    ...events.map((event) => itemKey(event)),
    ...gone.map(({ kind, objectId }) => itemKey({ source, kind, objectId })),
    ...failures.map((failure) => itemKey(failure))
  ])
}

/** The other of an item's two kinds, given one of them; none for any other kind, which no kind but its own answers. */
function otherItemKind(kind: string): string | undefined {
  return ITEM_KINDS.includes(kind) ? ITEM_KINDS.find((own) => own !== kind) : undefined
}

/**
 * The part of an answer stored first: its events and its failures, and the end of the hand-over for what no removal names.
 * Undefined where it would store and forget nothing.
 */
function firstPart(source: string, { reading, otherKind, handedOver }: Answer): Answer | undefined {
  const removed = new Set(reading.gone.map(({ objectId }) => objectId))
  const part = { ...reading, gone: [] }
  const forgotten = handedOver.filter((objectId) => !removed.has(objectId))
  if (part.events.length === 0 && part.failures.length === 0 && forgotten.length === 0) return undefined
  return { reading: part, otherKind: namedAsOtherKind(source, part, otherKind), handedOver: forgotten }
}

/** The part of an answer that stores the removals given: a removal ends an item's failure, and its hand-over, with it. */
function removalsPart(source: string, { reading, otherKind, handedOver }: Answer, gone: GoneItem[]): Answer {
  const removed = new Set(gone.map(({ objectId }) => objectId))
  const part = { at: reading.at, events: [], gone, failures: [] }
  return {
    reading: part,
    otherKind: namedAsOtherKind(source, part, otherKind),
    handedOver: handedOver.filter((objectId) => removed.has(objectId))
  }
}

/** Those of the items that a reading names under the other of their two kinds. */
function namedAsOtherKind(source: string, reading: Reading, items: readonly ItemRef[]): ItemRef[] {
  const named = namesIn(source, reading)
  return items.filter(({ kind, objectId }) => {
    const other = otherItemKind(kind)
    return other !== undefined && named.has(itemKey({ source, kind: other, objectId }))
  })
}

/**
 * The removals one part takes from the front of `gone`: the first whatever it weighs, and those after it while the chunks that
 * name their objects, counted now, come to no more than REMOVAL_PART_CHUNKS. An object no chunk names weighs 1.
 */
function removalsByWeight(db: Db, accountId: string, source: string, gone: readonly GoneItem[]): GoneItem[] {
  const part: GoneItem[] = []
  let weight = 0
  for (const entry of gone) {
    const chunks = Math.max(1, countChunksNaming(db, { accountId, source, objectId: entry.objectId }))
    if (part.length > 0 && weight + chunks > REMOVAL_PART_CHUNKS) break
    part.push(entry)
    weight += chunks
  }
  return part
}

/** Stores a part of a read by id's answer in one transaction, with the end of what it answers under other kinds and of the hand-over. */
function storePart(seams: SyncJobSeams, ref: StreamRef, source: string, { reading, otherKind, handedOver }: Answer): AppendResult {
  const { db } = seams
  return db.transaction(() => {
    const appended = appendReading(seams, { ...ref, source, reading, holdAtFirstFailure: true })
    // Ingest ends a failure under the kind that answered it: one asked for under the other kind is ended here.
    for (const { kind, objectId } of otherKind) clearFailure(db, { ...ref, source, kind, objectId })
    forgetSweepItems(db, ref, handedOver)
    return appended
  })
}
