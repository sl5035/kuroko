import { z } from "zod"
import {
  isoTimeSchema,
  ITEM_KINDS,
  sourceEventSchema,
  type Batch,
  type GoneItem,
  type ItemFailure,
  type Reading,
  type SourceEvent
} from "../connectors/contract"
import { eraseTimelineOf } from "../ledger/erasure"
import type { Clock } from "../platform/clock"
import { KurokoError } from "../platform/errors"
import type { Random } from "../platform/random"
import { clearFailure, isBeingRemoved, listFailures, readFailure, saveCursor, saveFailure, type StreamRef } from "../store/accounts"
import { eraseAnswersFrom } from "../store/answers"
import { deleteChunksNaming, type UnitRef } from "../store/chunks"
import type { Db } from "../store/database"
import { forgetLineTimes, noteLineTimes } from "../store/documentLines"
import {
  erasePayloadsBefore,
  hasContentOfAnotherKind,
  hasLaterVersion,
  insertEvent,
  liveComments,
  liveCommentVersions,
  liveName,
  newestVersion,
  readHead,
  readPlacement,
  sortsAfter,
  writeHead,
  type ObjectHead,
  type ObjectRef
} from "../store/events"
import { enqueueDerivation } from "./derive"
import { isoTime, sha256 } from "./encoding"
import { enqueueFacts, hasFacts } from "./facts"
import { nameAfterDeletion, recordNames } from "./names"
import { truncateLogSoon } from "./truncate"
import { hasUnit, parentLabel, unitKeyOf } from "./units"

export interface AppendRequest {
  accountId: string
  stream: string
  batch: Batch
  /** The end of the window the batch was read in. */
  windowEnd: string
  /** Sets an item aside at its first failure, where the cursor has moved past it and only a read by id brings it back. */
  holdAtFirstFailure?: boolean
}

export interface ReadingRequest {
  accountId: string
  stream: string
  /** The `source` the reading's objects are stored under, which an entry of `gone` does not carry: the connector's own. */
  source: string
  reading: Reading
  /** As for a batch. */
  holdAtFirstFailure?: boolean
}

export interface AppendResult {
  /**
   * Events the log did not hold yet. A removal is counted also where it was stored behind a newer version, which stays the newest:
   * a caller that must know whether an object is gone reads its newest version afterwards (`newestVersion`).
   */
  inserted: number
  /** Events the log already held; they changed nothing. */
  duplicates: number
  /** Items recorded as failed: those the connector reported, events that do not match the schema, and content the log refuses. */
  failures: number
  /** The ids of the answers that lost what they said: their model was sent an object a deletion of the batch erased. */
  erasedAnswers: string[]
  /** The ids of the subjects whose facts changed, each once and in order: a deletion of the batch erased what the timeline held of them. */
  changedSubjects: string[]
}

/** Raised when a batch or a reading arrives for an account whose removal was asked for. */
export class AccountBeingRemovedError extends KurokoError {}

/** Names one item of a source: what a failure is recorded against. */
type Item = Pick<ItemFailure, "source" | "kind" | "objectId">

/** A unit an event of the batch left stale, and whether a removal was among what did. */
interface StaleUnit {
  unit: UnitRef
  removal: boolean
}

/** What storing an event did beside adding it to the log. */
interface Appended {
  /** What kind of thing the event's object is, which a removal does not say. */
  kind: string
  /** The keys of the units the event leaves stale. */
  staleKeys: string[]
  /** Whether it erased what was held of its object, in the store or in the cursor stored with it, which every deletion does. */
  erased: boolean
  /** The ids of the answers that lost what they said for it. */
  erasedAnswers: string[]
  /** Whether it is a deletion that became its object's newest version, of a kind comments are made on. */
  deleted: boolean
  /** The ids of the subjects whose facts changed for it. */
  changedSubjects: string[]
}

/** How many of a stream's failures are looked at before the event loop gets its turn. */
export const FAILURE_PAGE_SIZE = 200

const MINUTE_MS = 60_000
const HOUR_MS = 60 * MINUTE_MS
// An item is set aside at its third failure and tried again after each of these waits; after the last it is given up.
const WAITS_FROM_THIRD_MS: readonly (number | null)[] = [null, null, HOUR_MS, 6 * HOUR_MS, 24 * HOUR_MS]
// The waits where a caller has an item set aside at its first failure; after the last it is given up.
const WAITS_FROM_FIRST_MS: readonly number[] = [10 * MINUTE_MS, HOUR_MS, 6 * HOUR_MS, 24 * HOUR_MS]
const INVALID_EVENT = "invalid_event"
// Why content is set aside under an id that holds content of another kind: an id names one object.
const KIND_CHANGED = "kind_changed"
const UNKNOWN = "unknown"
// What can still be told of an event that does not match the schema, to name it among the failures.
const EVENT_LABELS_SCHEMA = z
  .object({ source: z.string().min(1).catch(UNKNOWN), kind: z.string().min(1).catch(UNKNOWN), objectId: z.string().min(1).catch(UNKNOWN) })
  .catch({ source: UNKNOWN, kind: UNKNOWN, objectId: UNKNOWN })
// The kinds a comment can be made on: its title names them.
const COMMENTED_KINDS: ReadonlySet<string> = new Set(["issue", "pull_request", "document"])

/** An event's identity: appending one the log already holds does nothing, which is what makes every stage safe to repeat. */
export function eventIdOf(accountId: string, event: Pick<SourceEvent, "source" | "kind" | "objectId" | "sourceVersion">): string {
  return sha256(JSON.stringify([accountId, event.source, event.kind, event.objectId, event.sourceVersion]))
}

/**
 * How long an item that failed for the `attempts`th time waits for its next try, or null when none is planned: before its third
 * failure the next run reads it again anyway, and after its sixth it is given up. Set aside at its first, it is given up after its fifth.
 */
export function failureRetryDelayMs(attempts: number, holdAtFirstFailure = false): number | null {
  return (holdAtFirstFailure ? WAITS_FROM_FIRST_MS : WAITS_FROM_THIRD_MS)[attempts - 1] ?? null
}

/**
 * Stores a batch in one transaction: its events, the heads they move, the chunks its removals take away, the derivations they make due,
 * its failures and its cursor. If anything throws, nothing of it is stored, the cursor included; it throws for an account being removed.
 */
export function appendBatch(
  seams: { db: Db; clock: Clock; random: Random },
  { accountId, stream, batch, windowEnd, holdAtFirstFailure = false }: AppendRequest
): AppendResult {
  const now = seams.clock.now()
  return seams.db.transaction(() => {
    const result = store(seams, { accountId, stream }, { events: batch.events, failures: batch.failures, holdAtFirstFailure }, now)
    saveCursor(seams.db, { accountId, stream }, { cursor: batch.cursor, windowEnd, at: isoTime(now) })
    return result
  })
}

/**
 * Stores what was read outside a sync run in one transaction, as a batch is stored, and leaves the stream's cursor and window alone.
 * An object that was out of sight can come back through it. Once its own events are stored, each object it says is gone gets a removal.
 */
export function appendReading(
  seams: { db: Db; clock: Clock; random: Random },
  { accountId, stream, source, reading, holdAtFirstFailure = false }: ReadingRequest
): AppendResult {
  const { db, clock } = seams
  if (!isoTimeSchema.safeParse(reading.at).success) throw new KurokoError("a reading's time is not of the form YYYY-MM-DDTHH:MM:SS.sssZ")
  const now = clock.now()
  return db.transaction(() => {
    // A removal is worked out only when its turn comes: it is named after what is by then the object's newest version.
    function* eventsThenRemovals(): Generator<unknown> {
      yield* reading.events
      for (const { objectId, how } of reading.gone) yield* removalOf(db, { accountId, source, objectId }, how, reading.at)
    }
    return store(
      seams,
      { accountId, stream },
      {
        events: eventsThenRemovals(),
        failures: reading.failures,
        holdAtFirstFailure,
        // An object that is gone is failing no longer, whether or not the store held it.
        settled: reading.gone.map(({ kind, objectId }) => ({ source, kind, objectId })),
        placed: (event) => broughtBack(db, accountId, event, reading.at)
      },
      now
    )
  })
}

/** What is stored for a stream in one go. */
interface Items {
  /** Read one at a time: a caller may work an event out from what storing the ones before it left. */
  events: Iterable<unknown>
  failures: ItemFailure[]
  holdAtFirstFailure: boolean
  /** Items that count as read whether or not an event of them is stored. */
  settled?: Item[]
  /** Gives an event the time and the name it is stored under. */
  placed?(event: SourceEvent): SourceEvent
}

/** Stores events and failures inside the caller's transaction, as received at `now`; throws for an account that is being removed. */
function store(
  { db, clock, random }: { db: Db; clock: Clock; random: Random },
  { accountId, stream }: StreamRef,
  items: Items,
  now: number
): AppendResult {
  const receivedAt = isoTime(now)
  // What a run still brings for an account on its way out would be stored only to be taken away again.
  if (isBeingRemoved(db, accountId)) {
    throw new AccountBeingRemovedError(`account ${accountId} is being removed: nothing more is stored for it`)
  }
  const counts = { inserted: 0, duplicates: 0 }
  const refused: ItemFailure[] = []
  const read = new Map<string, Item>((items.settled ?? []).map((item) => [itemKey(item), item]))
  const stale = new Map<string, StaleUnit>()
  const tracked = new Map<string, ObjectRef>()
  let erased = false
  const erasedAnswers: string[] = []
  const changedSubjects = new Set<string>()
  for (const candidate of items.events) {
    const parsed = sourceEventSchema.safeParse(candidate)
    if (!parsed.success) {
      refused.push({ ...EVENT_LABELS_SCHEMA.parse(candidate), reason: INVALID_EVENT })
      continue
    }
    const event = items.placed?.(parsed.data) ?? parsed.data
    const { source, kind, objectId } = event
    // Read under one of an item's two kinds, the object fails under neither: an issue made a pull request is one object.
    for (const own of kindsOfOneObject(kind)) read.set(itemKey({ source, kind: own, objectId }), { source, kind: own, objectId })
    const appended = appendEvent(db, { accountId, stream }, event, receivedAt)
    // Not stored, so neither new nor a duplicate, and nothing follows from it: it is a failure of the item its event names.
    if (appended === KIND_CHANGED) {
      refused.push({ source, kind, objectId, reason: KIND_CHANGED })
      continue
    }
    if (appended === undefined) counts.duplicates += 1
    else counts.inserted += 1
    erased ||= appended?.erased === true
    erasedAnswers.push(...(appended?.erasedAnswers ?? []))
    for (const subjectId of appended?.changedSubjects ?? []) changedSubjects.add(subjectId)
    const written = appended === undefined ? [] : [{ op: event.op, staleKeys: appended.staleKeys }]
    // An item's own record is read for facts again whenever the log gains a version of it, a removal too.
    if (appended !== undefined && hasFacts(appended.kind)) tracked.set(JSON.stringify([source, objectId]), { accountId, source, objectId })
    // What was made on a deleted object goes out of sight with it, in the same transaction: its own stream may never say so.
    for (const absence of appended?.deleted === true ? commentAbsences(db, { accountId, source, objectId }, event) : []) {
      const hidden = appendEvent(db, { accountId, stream }, absence, receivedAt)
      if (hidden !== undefined && hidden !== KIND_CHANGED) written.push({ op: absence.op, staleKeys: hidden.staleKeys })
    }
    for (const { op, staleKeys } of written) {
      for (const unitKey of staleKeys) {
        const key = JSON.stringify([source, unitKey])
        stale.set(key, { unit: { accountId, source, unitKey }, removal: op !== "upsert" || stale.get(key)?.removal === true })
      }
    }
  }
  const failures = distinctItems([...items.failures, ...refused])
  // An item that was read is failing no longer, unless the same batch or reading says that something of it still is.
  for (const failure of failures) read.delete(itemKey(failure))
  for (const item of read.values()) clearFailure(db, { accountId, stream, ...item })
  for (const failure of failures) recordFailure(db, { accountId, stream }, failure, now, items.holdAtFirstFailure)
  for (const { unit, removal } of stale.values()) enqueueDerivation({ db, clock, random }, unit, { removal })
  for (const item of tracked.values()) enqueueFacts({ db, clock, random }, item)
  // What was erased is overwritten in the database, and its log file still holds the pages as they were.
  if (erased) truncateLogSoon({ db, clock, random })
  return { ...counts, failures: failures.length, erasedAnswers, changedSubjects: [...changedSubjects].sort() }
}

/**
 * The removal an entry of a reading's `gone` asks for, as a list of one, or of none where there is nothing to remove. It is
 * timed at the reading, and named after the object's newest version with more behind it: of two versions of one moment the later.
 */
function removalOf(db: Db, ref: ObjectRef, how: GoneItem["how"], at: string): unknown[] {
  const newest = newestVersion(db, ref)
  // A deletion is written for an object that is out of sight too: what the log still holds of it has to go.
  if (newest === undefined || newest.op === "tombstone" || (how === "hidden" && newest.op === "absent")) return []
  return [
    {
      source: ref.source,
      objectId: ref.objectId,
      // The kind is part of an event's identity: the object keeps its own, whatever kind the entry names.
      kind: newest.kind,
      op: how === "deleted" ? "tombstone" : "absent",
      // An event's identity holds no `op`. Behind a newer version, a deletion and a hiding of one time are named after the
      // same version: under one name the second would pass for the first, so a deletion's name says what it is.
      sourceVersion: `${newest.sourceVersion}+${how === "deleted" ? "deleted" : "gone"}@${at}`,
      via: "reconcile",
      occurredAt: at,
      actorRef: null,
      visibility: newest.visibility,
      payload: null
    }
  ]
}

/**
 * An event as a reading stores it. The log orders versions by time first, so an object that is shown again as it was would stay
 * behind its own absence: such a version is stored anew, timed at the reading that shows it and named after that time.
 */
function broughtBack(db: Db, accountId: string, event: SourceEvent, at: string): SourceEvent {
  if (event.op !== "upsert") return event
  const ref = { accountId, source: event.source, objectId: event.objectId }
  const head = readHead(db, ref)
  // A version newer than the absence becomes the newest by itself: under its own name, the feed's copy of it is a duplicate.
  if (head === undefined || head.op !== "absent" || head.occurredAt >= at || isNewer(event, head)) return event
  // A version from before a deletion stays behind it, also where an absence followed the deletion: the deletion stands.
  if (hasLaterVersion(db, ref, event, "tombstone")) return event
  return { ...event, occurredAt: at, sourceVersion: `${event.sourceVersion}+back@${at}` }
}

/**
 * Forgets every failure a stream is recorded with but those of the items whose keys are given, for a caller that has read
 * the stream whole and knows what still fails in it: no event ends the failure of a line that names no object.
 */
export async function forgetOtherFailures(
  { db, clock }: { db: Db; clock: Clock },
  stream: StreamRef,
  failing: ReadonlySet<string>
): Promise<void> {
  const next = (after?: Item): Item[] => listFailures(db, stream, { after, limit: FAILURE_PAGE_SIZE })
  for (let page = next(); page.length > 0; page = next(page.at(-1))) {
    const over = page.filter((item) => !failing.has(itemKey(item)))
    db.transaction(() => {
      for (const item of over) clearFailure(db, { ...stream, ...item })
    })
    // One page, then the event loop gets its turn: a stream with many failures keeps no live work waiting.
    await clock.turn()
  }
}

/**
 * Stores one event, and returns what that did beside adding it; undefined when the log already holds it. Content of another
 * kind than the log holds of its object is not stored: the reason is returned in its place.
 */
function appendEvent(
  db: Db,
  { accountId, stream }: StreamRef,
  event: SourceEvent,
  receivedAt: string
): Appended | typeof KIND_CHANGED | undefined {
  const ref = { accountId, source: event.source, objectId: event.objectId }
  const head = readHead(db, ref)
  const own = kindsOfOneObject(event.kind)
  // An id names one object. The log is asked only under a head of a kind the event's shares no id with, which removals alone
  // may have made: no content has then said what the object is, and the first is taken.
  if (event.payload !== null && head !== undefined && !own.includes(head.kind) && hasContentOfAnotherKind(db, ref, own)) {
    return KIND_CHANGED
  }
  const newest = head === undefined || isNewer(event, head)
  // A version from before a deletion is logged without its content, whenever it turns up: the deletion stands.
  const withoutContent = event.payload === null || (!newest && hasLaterVersion(db, ref, event, "tombstone"))
  const seq = insertEvent(db, {
    ...ref,
    eventId: eventIdOf(accountId, event),
    kind: event.kind,
    sourceVersion: event.sourceVersion,
    op: event.op,
    via: event.via,
    occurredAt: event.occurredAt,
    receivedAt,
    actorRef: event.actorRef,
    // Content that is not kept leaves no hash either: a guess at a short text could be checked against it.
    contentHash: withoutContent ? "" : sha256(canonicalJson(event.payload)),
    visibility: event.visibility,
    payloadJson: withoutContent ? null : JSON.stringify(event.payload)
  })
  if (seq === undefined) return undefined
  const stale = head === undefined || newest ? moveHead(db, ref, head, event, seq, stream) : keepHead(db, ref, head, event)
  // A removal takes every chunk that names its object with it, whichever unit it lies in: none waits for a cut to leave the search.
  // A deletion does so behind a newer version too, where a chunk may be of what it erases; an absence there leaves the object in sight.
  const removes = event.op === "tombstone" || (event.op === "absent" && newest)
  const taken = removes ? deleteChunksNaming(db, ref) : []
  const staleKeys = [...stale, ...taken]
  // Who and what the event names is stored with it, so that no reader meets an event whose people and names are still to come.
  recordNames(db, accountId, event, { newest, kept: !withoutContent, at: receivedAt })
  // Any version of a document, older ones too, which leave no unit to cut again: no answer shows a line without its time.
  if (event.kind === "document" && !withoutContent) noteLineTimes(db, ref)
  const kind = objectKind(head, event)
  if (event.op !== "tombstone") return { kind, staleKeys, erased: false, erasedAnswers: [], deleted: false, changedSubjects: [] }
  // Deletion is real: the rows stay as a record that the object existed, and the content from before the deletion goes.
  erasePayloadsBefore(db, ref, event)
  // When a document's lines were written is read from its versions' words, and goes with them; a later version is read anew.
  forgetLineTimes(db, ref)
  // An answer whose model was sent the object can hold its words: they go too, without waiting for the unit to be cut again.
  const erasedAnswers = eraseAnswersFrom(db, ref)
  // What the timeline holds of the object goes here too, and not when a job next runs: a fact is read without a search.
  const changedSubjects = eraseTimelineOf(db, ref, receivedAt)
  // Last, since the erasure took the object's names with it: one that a newer version keeps live is named again from what is left.
  nameAfterDeletion(db, accountId, event, receivedAt)
  return {
    kind,
    staleKeys,
    // Also where the store held nothing of the object: the cursor stored with its deletion may drop what the connector kept of it.
    erased: true,
    erasedAnswers,
    deleted: newest && COMMENTED_KINDS.has(kind),
    changedSubjects
  }
}

/**
 * The absence of each live comment on an object that `deletion` has just deleted. Each is timed at the deletion, or at the
 * comment's own newest version where that is later, and named after that version: so it is the comment's newest version.
 */
function commentAbsences(db: Db, parent: ObjectRef, deletion: Pick<SourceEvent, "occurredAt">): SourceEvent[] {
  return liveCommentVersions(db, parent).map((comment) => ({
    source: parent.source,
    objectId: comment.objectId,
    kind: "comment",
    op: "absent",
    sourceVersion: `${comment.sourceVersion}+gone@${deletion.occurredAt}`,
    via: "reconcile",
    occurredAt: comment.occurredAt > deletion.occurredAt ? comment.occurredAt : deletion.occurredAt,
    actorRef: null,
    visibility: comment.visibility,
    payload: null
  }))
}

/** Takes in a version older than the head: it is kept in the log, moves no head and leaves no unit stale. */
function keepHead(db: Db, ref: ObjectRef, head: ObjectHead, event: SourceEvent): string[] {
  // A removal's head keeps the kind and the place of the newest version before it, also when that version arrives after the removal.
  if (event.payload !== null && head.op !== "upsert" && !hasLaterVersion(db, ref, event, "upsert")) {
    const placement = placementOf(event.payload)
    // A deletion's head keeps no key, whenever the version that held one arrives.
    writeHead(db, { ...head, kind: event.kind, ...placement, key: head.op === "tombstone" ? null : placement.key })
  }
  return []
}

/** Makes an event its object's newest version, and returns the keys of the units that are stale because of it. */
function moveHead(db: Db, ref: ObjectRef, head: ObjectHead | undefined, event: SourceEvent, seq: number, stream: string): string[] {
  const next = headAfter(ref, head, event, seq, stream)
  // A message that gains its first reply leaves its channel's window for its own thread, and goes back when it loses the last.
  const parents = next.kind === "message" ? [head?.parentId, next.parentId] : []
  const watched = new Set([ref.objectId, ...parents].filter((id) => typeof id === "string"))
  const unitsBefore = unitKeysOf(db, ref, watched)
  const labelBefore = commentLabel(db, ref, next.kind)
  writeHead(db, next)
  const stale = new Set([...unitsBefore, ...unitKeysOf(db, ref, watched)])
  // A comment's title names what it was made on, so a new name there leaves the comments' units stale.
  if (commentLabel(db, ref, next.kind) !== labelBefore) for (const comment of liveComments(db, ref)) stale.add(unitKeyOf(comment))
  return [...stale]
}

function headAfter(ref: ObjectRef, head: ObjectHead | undefined, event: SourceEvent, seq: number, stream: string): ObjectHead {
  const version = {
    ...ref,
    kind: objectKind(head, event),
    latestSeq: seq,
    op: event.op,
    occurredAt: event.occurredAt,
    sourceVersion: event.sourceVersion,
    stream
  }
  if (event.payload !== null) return { ...version, ...placementOf(event.payload) }
  // A removal says nothing of where the object was, so the head keeps what it knew: the unit it was in can still be found.
  const { createdAt, parentId, containerId, key } = head ?? { createdAt: null, parentId: null, containerId: null, key: null }
  // The key is how people name the object: a deletion takes it, and an object that is only out of sight keeps it.
  return { ...version, createdAt, parentId, containerId, key: event.op === "tombstone" ? null : key }
}

/** The kinds one object may hold content under, given one of them: both of an item's for either, and any other kind alone. */
function kindsOfOneObject(kind: string): readonly string[] {
  return ITEM_KINDS.includes(kind) ? ITEM_KINDS : [kind]
}

/** What kind of thing an event's object is: a removal names any kind and says nothing of it, so what the head knew stands. */
function objectKind(head: ObjectHead | undefined, event: SourceEvent): string {
  return event.payload === null && head !== undefined ? head.kind : event.kind
}

/** What places an object among the others, as its content says it. */
function placementOf(payload: NonNullable<SourceEvent["payload"]>): Pick<ObjectHead, "createdAt" | "parentId" | "containerId" | "key"> {
  return {
    createdAt: payload.createdAt,
    parentId: "parentId" in payload ? payload.parentId : null,
    // A transcript line's container is its meeting.
    containerId: "containerId" in payload ? payload.containerId : "meetingId" in payload ? payload.meetingId : null,
    key: "key" in payload ? payload.key : null
  }
}

/** The head is the version with the greatest time, and among versions of one time the one whose name the log sorts last. */
function isNewer(event: SourceEvent, head: ObjectHead): boolean {
  if (event.occurredAt !== head.occurredAt) return event.occurredAt > head.occurredAt
  return sortsAfter(event.sourceVersion, head.sourceVersion)
}

/** The unit keys of those of the objects that are live and of a kind that has units. */
function unitKeysOf(db: Db, { accountId, source }: ObjectRef, objectIds: Iterable<string>): string[] {
  const keys: string[] = []
  for (const objectId of objectIds) {
    const placement = readPlacement(db, { accountId, source, objectId })
    if (placement !== undefined && hasUnit(placement.kind)) keys.push(unitKeyOf(placement))
  }
  return keys
}

/** How the titles of an object's comments name it now; null for an object that is not live or that comments are not made on. */
function commentLabel(db: Db, ref: ObjectRef, kind: string): string | null {
  return COMMENTED_KINDS.has(kind) ? parentLabel(liveName(db, ref)) : null
}

/** Counts a failed item once more and plans its next try. */
function recordFailure(db: Db, stream: StreamRef, { source, kind, objectId, reason }: ItemFailure, now: number, hold: boolean): void {
  const ref = { ...stream, source, kind, objectId }
  const before = readFailure(db, ref)
  const at = isoTime(now)
  // An item that is set aside is not counted again before the time planned for it, whatever a run reports meanwhile.
  if (before !== undefined && before.nextAt !== null && at < before.nextAt) return
  const attempts = (before?.attempts ?? 0) + 1
  const delayMs = failureRetryDelayMs(attempts, hold)
  saveFailure(db, ref, { reason, attempts, at, nextAt: delayMs === null ? null : isoTime(now + delayMs) })
}

/** One failure per item, the last one named: an item fails once per batch however often it is reported. */
function distinctItems(failures: ItemFailure[]): ItemFailure[] {
  return [...new Map(failures.map((failure) => [itemKey(failure), failure])).values()]
}

/** What tells one item of a stream from another, as one text. */
export function itemKey({ source, kind, objectId }: Item): string {
  return JSON.stringify([source, kind, objectId])
}

/** JSON with every object's keys in sorted order, so equal content always gives the same text. */
function canonicalJson(value: unknown): string {
  return JSON.stringify(value, (_key, inner: unknown) =>
    typeof inner === "object" && inner !== null && !Array.isArray(inner)
      ? Object.fromEntries(Object.entries(inner).sort(([a], [b]) => (a < b ? -1 : 1)))
      : inner
  )
}
