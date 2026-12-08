import { isPersonRef, sourceEventSchema, type SourceEvent } from "../connectors/contract"
import { isProject, nameItem, nameProject, type Naming } from "../ledger/names"
import { forgetPerson, recordPerson, seeIdentity } from "../ledger/people"
import type { Db } from "../store/database"
import { keptVersions, type KeptVersion, type ObjectRef } from "../store/events"

/** How one event stands in the log. */
export interface StoredVersion extends Naming {
  /** Whether the log kept the event's content: a version from before a deletion is stored without it. */
  kept: boolean
}

// The field of an issue that lists the keys it had before, separated by spaces.
const EARLIER_KEYS_FIELD = "previousKeys"
const OWNER_FIELD = "assignee"

/**
 * Records who and what an event names, in the transaction that stores it: an identity for each person's id it carries unless it
 * is a direct message, a person's own names, and the names its issue, pull request, repository or project goes by.
 */
export function recordNames(db: Db, accountId: string, event: SourceEvent, { newest, kept, at }: StoredVersion): void {
  const { source, objectId, payload, occurredAt, visibility } = event
  // Seen at the event's own time, which the log keeps: a time that only its content states would outlive a deletion. A direct
  // message sees nobody, so that a person whom only direct messages name is never among the key terms a provider is sent.
  if (visibility !== "dm") for (const ref of peopleNamed(event, kept)) seeIdentity(db, { accountId, source, ref }, occurredAt)
  // What a version says is read only where the log keeps it: one from before a deletion names nothing any more.
  if (payload === null || !kept) return
  const object = { accountId, source, objectId }
  if ("displayName" in payload) {
    const { displayName, handle, email, bot } = payload
    recordPerson(db, { accountId, source, ref: objectId, displayName, handle, email, bot, at: occurredAt, newest })
  } else if ("changes" in payload) {
    const type = event.kind === "pull_request" ? event.kind : "issue"
    const earlier = type === "issue" ? payload.fields[EARLIER_KEYS_FIELD] : undefined
    const earlierKeys = typeof earlier === "string" ? earlier.split(/\s+/).filter((key) => key !== "") : []
    nameItem(db, object, type, { key: payload.key, earlierKeys, containerId: payload.containerId }, { newest, at })
  } else if ("title" in payload && isProject(objectId)) {
    nameProject(db, object, payload.title, { newest, at })
  }
}

/**
 * Settles the names of an object whose deletion was just stored, once the rest of the deletion is erased: a deleted person's
 * names go, and an object that a newer version keeps live is named again from the versions whose content the log still holds.
 */
export function nameAfterDeletion(db: Db, accountId: string, deletion: SourceEvent, at: string): void {
  const { source, objectId } = deletion
  // By the object's id, as the log erases: a deletion that says another kind empties a person's versions all the same.
  forgetPerson(db, { accountId, source, ref: objectId })
  const object = { accountId, source, objectId }
  // The deletion has erased the content of every version before it, so whatever is left is newer: nothing, as a rule.
  const versions = keptVersions(db, object)
  // A version the schema no longer takes names nothing: the erasure lands whatever became of the schema.
  const events = versions.flatMap((version) => storedEvent(object, version) ?? [])
  events.forEach((event, index) => recordNames(db, accountId, event, { newest: index === events.length - 1, kept: true, at }))
}

/** A version whose content the log holds, as the event it was stored from: none where the schema no longer takes it. */
export function storedEvent({ source, objectId }: ObjectRef, kept: KeptVersion): SourceEvent | undefined {
  // A version's id and its place in the log are no part of its event, and the schema refuses a member it does not know.
  const { payloadJson, eventId: _eventId, eventSeq: _eventSeq, ...version } = kept
  const payload: unknown = JSON.parse(payloadJson)
  const event = sourceEventSchema.safeParse({ ...version, source, objectId, op: "upsert", payload })
  return event.success ? event.data : undefined
}

/**
 * The people an event names by an id of its own source: whoever did it, and where its content is kept, whoever made each of
 * its changes, both sides of a change of owner, and whoever it is assigned to.
 */
function peopleNamed(event: SourceEvent, kept: boolean): Set<string> {
  const refs: (string | null | undefined)[] = [event.actorRef]
  const { payload } = event
  if (payload !== null && kept) {
    if ("refs" in payload) refs.push(...(payload.refs?.assignee ?? []))
    if ("changes" in payload) {
      for (const change of payload.changes) {
        refs.push(change.actorRef)
        if (change.field === OWNER_FIELD) refs.push(change.fromRef, change.toRef)
      }
    }
  }
  return new Set(refs.filter((ref): ref is string => typeof ref === "string" && isPersonRef(event.source, ref)))
}
