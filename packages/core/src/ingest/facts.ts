import { isDeepStrictEqual } from "node:util"
import { z } from "zod"
import { isPersonRef, ITEM_KINDS, type PayloadOf, type SourceEvent } from "../connectors/contract"
import { CLAIMS_VERSION, claimsOfItem, ITEM_FIELDS, type ItemClaims, type ItemVersion } from "../ledger/claims"
import { replaceObjectClaims } from "../ledger/facts"
import { entityIdOf, recordDerivationIdOf } from "../ledger/ids"
import type { Clock } from "../platform/clock"
import type { Logger } from "../platform/logger"
import type { Random } from "../platform/random"
import { isBeingRemoved } from "../store/accounts"
import { liveObjectsWithoutClaims, objectClaims, objectDerivations, type FactKey } from "../store/claims"
import type { Db } from "../store/database"
import { readEntity } from "../store/entities"
import { keptVersions, readHead, type KeptVersion, type ObjectRef } from "../store/events"
import { openJob } from "../store/jobs"
import { isoTime } from "./encoding"
import { enqueue, type JobHandlers } from "./jobs"
import { recordNames, storedEvent } from "./names"

/** The kind of the jobs that read an item's own record for facts. */
export const FACTS_JOB = "facts"

export interface FactsSeams {
  db: Db
  clock: Clock
  logger: Logger
  /** Told the ids of the subjects whose facts a reading changed, once the reading is stored; never of none. */
  onFactsChanged?(subjectIds: string[]): void
}

/**
 * What reading an item's record again found: its claims were what the log gives (`same`), a reading of it waited in the queue and was
 * left to it (`owed`), or its claims were not what the log gives and were replaced (`replaced`, with the keys whose facts that changed).
 */
export type ItemReread = { found: "same" } | { found: "owed" } | { found: "replaced"; changed: FactKey[] }

type ItemPayload = PayloadOf<"issue"> | PayloadOf<"pull_request">

/** What an item's own record gives: the claims a reading stores, and the version that names an item nothing has named yet. */
interface RecordReading extends ItemClaims {
  /** The newest version the schema takes: none for an item out of sight, or one of no such version. */
  newest: SourceEvent | undefined
}

const OBJECT_REF_SCHEMA = z.strictObject({ accountId: z.string(), source: z.string(), objectId: z.string() })

/** Whether an object of this kind has a record that is read for facts: an issue and a pull request, nothing else. */
export function hasFacts(kind: string): boolean {
  return ITEM_KINDS.includes(kind)
}

/** Queues an item for its facts to be read again, at once: a burst of versions of one item becomes one reading. */
export function enqueueFacts(seams: { db: Db; clock: Clock; random: Random }, { accountId, source, objectId }: ObjectRef): void {
  const item = { accountId, source, objectId }
  enqueue(seams, { kind: FACTS_JOB, key: factsJobKey(item), payload: item })
}

/**
 * Queues every live issue and pull request that no claim was read from, and returns how many: those an earlier build stored,
 * those whose reading failed for good, and those whose record gives no claim. Called at a start.
 */
export function enqueueFactsOwed(seams: { db: Db; clock: Clock; random: Random }): number {
  return seams.db.transaction(() => {
    const owed = liveObjectsWithoutClaims(seams.db, ITEM_KINDS)
    for (const item of owed) enqueueFacts(seams, item)
    return owed.length
  })
}

/** What a job runner needs to read the items that were queued. */
export function factDerivationHandlers(seams: FactsSeams): JobHandlers {
  return {
    [FACTS_JOB]: (payload) => {
      tell(seams, deriveFacts(seams, OBJECT_REF_SCHEMA.parse(payload)))
    }
  }
}

/**
 * Brings one subject's facts up to date before they are read, without waiting for the queue: a version stored a moment ago
 * is read now. It does nothing for a subject that is no issue or pull request, and writes nothing when nothing is new.
 */
export function bringFactsUpToDate(seams: FactsSeams, subjectId: string): void {
  const { accountId, source, objectId } = readEntity(seams.db, subjectId) ?? {}
  // A topic is no object of any source, and has no record of its own.
  if (typeof accountId !== "string" || typeof source !== "string" || typeof objectId !== "string") return
  tell(seams, deriveFacts(seams, { accountId, source, objectId }))
}

/**
 * Makes the facts of an issue or a pull request say what its own record says, in one transaction, and returns the keys whose
 * facts changed. It reads every version the log holds of the item, and writes nothing when it has read just those before under
 * these rules, unless told to read them `again`.
 */
export function deriveFacts(
  { db, clock, logger }: Omit<FactsSeams, "onFactsChanged">,
  item: ObjectRef,
  { again = false }: { again?: boolean } = {}
): FactKey[] {
  return db.transaction(() => {
    // An account on its way out is read no more: what the timeline holds of it goes with it.
    if (isBeingRemoved(db, item.accountId)) return []
    const reading = readRecord(db, item, { again })
    if (reading === undefined) return []
    const at = isoTime(clock.now())
    const { claims, disagreements, newest } = reading
    // An item an earlier build stored has no entity yet: it is named now, as its newest version would have named it.
    if (newest !== undefined && readEntity(db, entityIdOf(item)) === undefined) {
      recordNames(db, item.accountId, newest, { newest: true, kept: true, at })
    }
    // Counted, with no word of the item: what a record says stays out of the log.
    if (disagreements > 0) logger.info("ingest", "record_disagrees", { accountId: item.accountId, changes: disagreements })
    return replaceObjectClaims(db, item, claims, at)
  })
}

/**
 * Reads an item's own record again from the log and compares the claims it gives with those stored, in one transaction; replaces them as
 * a reading does, and logs that it did, only when the two differ. Undefined for what it does not read: an item of an account on its way
 * out, or an object whose head is gone or is no item.
 */
export function rereadItemFacts(seams: Omit<FactsSeams, "onFactsChanged">, item: ObjectRef): ItemReread | undefined {
  const { db, logger } = seams
  return db.transaction(() => {
    // What an account on its way out holds goes with it: a reading now would write what its removal is taking away.
    if (isBeingRemoved(db, item.accountId)) return undefined
    // While its reading waits, an item's claims lag the log, which is no defect: the reading is left to bring them up to it.
    if (openJob(db, FACTS_JOB, factsJobKey(item)) !== undefined) return { found: "owed" }
    const reading = readRecord(db, item, { again: true })
    if (reading === undefined) return undefined
    const { accountId, source, objectId } = item
    // The object's own three ids are those the stored claims were found by: every other column is compared.
    const read = reading.claims.map((claim) => ({ ...claim, accountId, source, objectId })).sort((a, b) => (a.id < b.id ? -1 : 1))
    const stored = objectClaims(db, item)
    if (isDeepStrictEqual(stored, read)) return { found: "same" }
    const changed = deriveFacts(seams, item, { again: true })
    // Counted, with no word of the item: what a record says stays out of the log.
    logger.warn("ingest", "timeline_claims_differ", { accountId, stored: stored.length, read: read.length })
    return { found: "replaced", changed }
  })
}

/** Tells whoever listens which subjects' facts a reading changed, each once, and nobody when it changed none. */
function tell({ onFactsChanged }: FactsSeams, changed: readonly FactKey[]): void {
  const subjectIds = [...new Set(changed.map((key) => key.subjectId))]
  if (subjectIds.length > 0) onFactsChanged?.(subjectIds)
}

/** The key of an item's one `facts` job: whoever queues it and whoever looks for it name it so. */
function factsJobKey({ accountId, source, objectId }: ObjectRef): string {
  return JSON.stringify([accountId, source, objectId])
}

/**
 * Reads an item's own record from the log, and writes nothing: undefined for an object whose head is gone or is no item, and,
 * unless `again`, for an item whose claims were read from just these versions under these rules.
 */
function readRecord(db: Db, item: ObjectRef, { again }: { again: boolean }): RecordReading | undefined {
  const head = readHead(db, item)
  // Only an item's claims are this reader's to replace: what another reader stored of any other object stays.
  if (head === undefined || !hasFacts(head.kind)) return undefined
  // An item that is out of sight says nothing until it is seen again: its facts stop being believed, and stay as history.
  if (head.op === "absent") return { claims: [], disagreements: 0, newest: undefined }
  const kept = keptVersions(db, item)
  const derivationId = recordDerivationIdOf(
    CLAIMS_VERSION,
    kept.map((version) => version.eventId)
  )
  const made = objectDerivations(db, item)
  // Read before, from just these versions and under these rules: a repeat costs reads only.
  if (!again && made.length === 1 && made[0] === derivationId) return undefined
  // A version the schema no longer takes says nothing, as where a deletion names an item again: the others are read.
  const versions = kept.flatMap((stored) => {
    const event = storedEvent(item, stored)
    return event === undefined || !isItem(event.payload) ? [] : [{ event, version: plainVersion(item.source, stored, event.payload) }]
  })
  const record = { ...item, subjectId: entityIdOf(item), derivationId, versions: versions.map(({ version }) => version) }
  return { ...claimsOfItem(record), newest: versions.at(-1)?.event }
}

function isItem(payload: SourceEvent["payload"]): payload is ItemPayload {
  return payload !== null && "changes" in payload
}

/** What the mapping is handed of one version: plain data, with every id that is no person's taken out of where a person's belongs. */
function plainVersion(source: string, { eventSeq, occurredAt }: KeptVersion, payload: ItemPayload): ItemVersion {
  const person = (ref: string | null | undefined): string | null => (typeof ref === "string" && isPersonRef(source, ref) ? ref : null)
  // A side that an id alone names, and no person's id, is not nobody: the id is handed on as its word, which nothing can compare.
  const word = (name: string | null, ref: string | null | undefined): string | null => {
    return name === null && typeof ref === "string" && person(ref) === null ? ref : name
  }
  const { createdAt, fields, refs, statusCategory, changes } = payload
  return {
    eventSeq,
    occurredAt,
    createdAt,
    fields,
    refs: refs === undefined ? undefined : { status: refs.status, assignee: refs.assignee?.map(person) },
    statusCategory,
    changes: changes.map((change) => {
      const actorRef = person(change.actorRef)
      if (change.field !== ITEM_FIELDS.owner) return { ...change, actorRef }
      const { from, to, fromRef, toRef } = change
      return { ...change, actorRef, from: word(from, fromRef), to: word(to, toRef), fromRef: person(fromRef), toRef: person(toRef) }
    })
  }
}
