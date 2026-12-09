import { z } from "zod"
import type { Cursor, GoneItem, IdPage, ItemFailure, ItemRef, Reading, SourceEvent } from "../contract"
import { RateLimitedError } from "../errors"
import { readBody, serverDate } from "../transport"
import type { Client } from "./client"
import { NEWEST_UNREAD_MS } from "./feed"
import { commentId, eventTime, isBot, itemId, SOURCE } from "./names"
import { labelsOf, type RowReader } from "./rows"
import { userSchema } from "./schemas"
import { commentRef, GONE, itemPath, listPath, STREAM_GONE, type Place } from "./streams"

const UNKNOWN_ID = "unknown_id"
const ITEM_UNREAD = "item_unread"
const SCHEMA_DRIFT = "schema_drift"
/** The version says which build wrote a cursor: one of another shape or version is not read, and counts as none. */
const listingCursorSchema = z.strictObject({ v: z.literal(1), next: z.string().nullable() })
// What a listing reads of a row: what names it, and for a comment who wrote it, since a bot's is not stored.
const listedIssueSchema = z.object({ number: z.int().positive(), pull_request: z.unknown().optional() })
const listedCommentSchema = z.object({ id: z.int().positive(), user: userSchema.nullable() })

// Half the budget is the user's own tools'. A read that is no sync has no batch to end, so it ends as limited until the hold's time.
function holdBack(client: Client): void {
  const hold = client.holdUntil()
  if (hold !== null) throw new RateLimitedError(Date.parse(hold))
}

/** A failure named as the item was asked for, whatever its row says of itself: a later answer then ends what this one began. */
function failureOf({ kind, objectId }: ItemRef, reason: string): ItemFailure {
  return { source: SOURCE, kind, objectId, reason }
}

/** The id a row of a stream names itself by, as its event would carry it; undefined for a row that shows none. */
function nameOf({ repositoryId, feed }: Place, row: unknown): string | undefined {
  const { id, number } = labelsOf(row)
  if (feed === "issues") return number === undefined ? undefined : itemId(repositoryId, number)
  return id === undefined ? undefined : commentId(feed, id)
}

/**
 * Asks GitHub for each item as it is now, one request an item, and reads what comes as a row of its list is read, its timeline too.
 * 410 is deleted. 404 is hidden, and so is 301, a transfer that is not followed: the item lives on in another repository.
 */
export async function fetchItems(
  { client, rows }: { client: Client; rows: RowReader },
  place: Place,
  items: readonly ItemRef[],
  signal: AbortSignal
): Promise<Reading> {
  // A reading holds one version of an object, its newest: two items of one call can show one person.
  const newest = new Map<string, SourceEvent>()
  const gone: GoneItem[] = []
  const failures: ItemFailure[] = []
  let at = 0
  let asked = false
  for (const item of items) {
    const path = itemPath(place, item.objectId)
    if (path === null) {
      failures.push(failureOf(item, UNKNOWN_ID))
      continue
    }
    // The budget is what a reply of this call left: the call's first request is made whatever the read before it was left.
    if (asked) holdBack(client)
    asked = true
    const reply = await client.get(path, signal, { item: true })
    const how = GONE[reply.status]
    if (reply.status !== 200 && how === undefined) {
      // A status nobody has a reading of says nothing of the item: it is asked for again later.
      failures.push(failureOf(item, ITEM_UNREAD))
      continue
    }
    const sent = Date.parse(serverDate(reply))
    at = Math.max(at, sent)
    if (how !== undefined) {
      gone.push({ ...item, how })
      continue
    }
    const row = readBody(reply, z.unknown())
    if (nameOf(place, row) !== item.objectId) {
      // A reply that is of another item says nothing of the one asked for, and stored it would pass for an answer.
      failures.push(failureOf(item, SCHEMA_DRIFT))
      continue
    }
    const changedAt = labelsOf(row).updated_at
    if (changedAt !== undefined && eventTime(changedAt) > new Date(sent - NEWEST_UNREAD_MS).toISOString()) {
      // As in a list, the newest stretch is left to a later read: a further change of that second would share this version's name.
      failures.push(failureOf(item, ITEM_UNREAD))
      continue
    }
    const read = await rows.read(place, row, "poll", signal)
    failures.push(...read.failures.map(({ reason }) => failureOf(item, reason)))
    // A comment a bot wrote is not stored: asked for by id, it is as one that cannot be seen.
    if (read.events.length === 0 && read.failures.length === 0) gone.push({ ...item, how: "hidden" })
    for (const event of read.events) {
      const held = newest.get(event.objectId)
      // Of two versions of one moment the one read last stands: it is how GitHub names a person now.
      if (held === undefined || event.occurredAt >= held.occurredAt) newest.set(event.objectId, event)
    }
  }
  // GitHub's own time: every version read here is at least the unread stretch older than the reply that showed it.
  return { events: [...newest.values()], gone, failures, at: new Date(at).toISOString() }
}

/**
 * Names every object a stream stores, a page of the list at a time, oldest first by creation, whatever the account's
 * `since`: a stored object the listing left out would look missing. A page's cursor is the address GitHub gave for the next.
 */
export async function* listIds(
  { client, pageSize }: { client: Client; pageSize?: number },
  place: Place,
  cursor: Cursor | null,
  signal: AbortSignal
): AsyncIterable<IdPage> {
  const { repositoryId, feed } = place
  const start = listPath(place, "created", null, pageSize)
  const resumed = listingCursorSchema.safeParse(cursor).data
  // A cursor that leads to another list is not this stream's, and counts as none.
  const ours = resumed !== undefined && (resumed.next === null || resumed.next.startsWith(start.slice(0, start.indexOf("?") + 1)))
  let path = ours ? resumed.next : start
  while (path !== null) {
    const reply = await client.get(path, signal, { meanings: STREAM_GONE })
    // A row that cannot be read fails its page: a listing that named less would make what it left out look missing.
    const ids: ItemRef[] =
      feed === "issues"
        ? readBody(reply, z.array(listedIssueSchema)).map((row) => ({
            objectId: itemId(repositoryId, row.number),
            kind: row.pull_request === undefined ? "issue" : "pull_request"
          }))
        : readBody(reply, z.array(listedCommentSchema))
            .filter((row) => !isBot(row.user))
            .map((row) => commentRef(feed, row.id))
    path = client.next(reply)
    yield { ids, cursor: { v: 1, next: path } }
    // The budget is what a reply of this call left, so it is looked at before each page but the call's first.
    if (path !== null) holdBack(client)
  }
}
