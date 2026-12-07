import { z } from "zod"
import { isPersonRef, type PayloadOf, type SourceEvent } from "../connectors/contract"
import { CLAIMS_VERSION, claimsOfItem, ITEM_FIELDS, type ItemVersion } from "../ledger/claims"
import { replaceObjectClaims } from "../ledger/facts"
import { entityIdOf, recordDerivationIdOf } from "../ledger/ids"
import type { Clock } from "../platform/clock"
import type { Logger } from "../platform/logger"
import type { Random } from "../platform/random"
import { isBeingRemoved } from "../store/accounts"
import { liveObjectsWithoutClaims, objectDerivations, type FactKey } from "../store/claims"
import type { Db } from "../store/database"
import { readEntity } from "../store/entities"
import { keptVersions, readHead, type KeptVersion, type ObjectRef } from "../store/events"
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

type ItemPayload = PayloadOf<"issue"> | PayloadOf<"pull_request">

// The kinds of object whose own record says who owns them, what state they are in and when they are due.
const ITEM_KINDS: readonly string[] = ["issue", "pull_request"]
const OBJECT_REF_SCHEMA = z.strictObject({ accountId: z.string(), source: z.string(), objectId: z.string() })

/** Whether an object of this kind has a record that is read for facts: an issue and a pull request, nothing else. */
export function hasFacts(kind: string): boolean {
  return ITEM_KINDS.includes(kind)
}

/** Queues an item for its facts to be read again, at once: a burst of versions of one item becomes one reading. */
export function enqueueFacts(seams: { db: Db; clock: Clock; random: Random }, { accountId, source, objectId }: ObjectRef): void {
  enqueue(seams, { kind: FACTS_JOB, key: JSON.stringify([accountId, source, objectId]), payload: { accountId, source, objectId } })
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
 * facts changed. It reads every version the log holds of the item, and writes nothing when it has read just those before.
 */
export function deriveFacts({ db, clock, logger }: Omit<FactsSeams, "onFactsChanged">, item: ObjectRef): FactKey[] {
  return db.transaction(() => {
    // An account on its way out is read no more: what the timeline holds of it goes with it.
    if (isBeingRemoved(db, item.accountId)) return []
    const head = readHead(db, item)
    // Only an item's claims are this reader's to replace: what another reader stored of any other object stays.
    if (head === undefined || !hasFacts(head.kind)) return []
    const at = isoTime(clock.now())
    // An item that is out of sight says nothing until it is seen again: its facts stop being believed, and stay as history.
    if (head.op === "absent") return replaceObjectClaims(db, item, [], at)
    const kept = keptVersions(db, item)
    const derivationId = recordDerivationIdOf(
      CLAIMS_VERSION,
      kept.map((version) => version.eventId)
    )
    const made = objectDerivations(db, item)
    // Read before, from just these versions and under these rules: a repeat costs reads only.
    if (made.length === 1 && made[0] === derivationId) return []
    // A version the schema no longer takes says nothing, as where a deletion names an item again: the others are read.
    const versions = kept.flatMap((stored) => {
      const event = storedEvent(item, stored)
      return event === undefined || !isItem(event.payload) ? [] : [{ event, version: plainVersion(item.source, stored, event.payload) }]
    })
    const subjectId = entityIdOf(item)
    const newest = versions.at(-1)
    // An item an earlier build stored has no entity yet: it is named now, as its newest version would have named it.
    if (newest !== undefined && readEntity(db, subjectId) === undefined) {
      recordNames(db, item.accountId, newest.event, { newest: true, kept: true, at })
    }
    const record = { ...item, subjectId, derivationId, versions: versions.map(({ version }) => version) }
    const { claims, disagreements } = claimsOfItem(record)
    // Counted, with no word of the item: what a record says stays out of the log.
    if (disagreements > 0) logger.info("ingest", "record_disagrees", { accountId: item.accountId, changes: disagreements })
    return replaceObjectClaims(db, item, claims, at)
  })
}

/** Tells whoever listens which subjects' facts a reading changed, each once, and nobody when it changed none. */
function tell({ onFactsChanged }: FactsSeams, changed: readonly FactKey[]): void {
  const subjectIds = [...new Set(changed.map((key) => key.subjectId))]
  if (subjectIds.length > 0) onFactsChanged?.(subjectIds)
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
