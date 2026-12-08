import { z } from "zod"
import type { Clock } from "../../platform/clock"
import { personRef, type Batch, type Cursor, type ItemFailure, type SourceEvent, type SyncWindow } from "../contract"
import { SchemaDriftError } from "../errors"
import { readBody, readItems } from "../transport"
import { paced, paceWait, PEOPLE_PACE, type ErrorMeanings, type SlackClient } from "./client"
import { NEWEST_UNREAD_MS, PAGE_SIZE, peopleCursorSchema } from "./cursor"
import { SCHEMA } from "./history"
import { personEvent, SOURCE } from "./mapping"
import { USER_ID, userSchema, usersPageSchema } from "./schemas"

// Who is in a workspace changes slowly: everyone is read again once a day has passed since the last read of everyone was planned.
const READ_AGAIN_AFTER_MS = 86_400_000
// Only the people's cursor may expire: the runtime then reads everyone again, which loses nothing.
const PEOPLE_MEANINGS: ErrorMeanings = { invalid_cursor: "cursor_expired" }
// What a member that does not fit still says of itself: the id its failure is named by.
const labelSchema = z.object({ id: z.string().regex(USER_ID) })

type PeopleCursor = z.output<typeof peopleCursorSchema>
type PeopleRead = NonNullable<PeopleCursor["read"]>

// What the cursor of people never read holds: a read of everyone is due at once.
const NEVER_READ: PeopleCursor = { v: 1, caughtUp: false, readAt: null, read: null }

/** What a read of a workspace's people asks Slack through. */
export interface PeopleSeams {
  client: SlackClient
  clock: Clock
  /** The people a page of `users.list` holds; 200 when omitted. */
  pageSize?: number
}

/**
 * Reads the workspace's people from their cursor: once a day, every page of `users.list` at the people's pace, each member as a
 * person's event. A batch is a page; where the pace asks for a wait, the batch says until when, and the read ends there.
 */
export async function* syncPeople(
  { client, clock, pageSize = PAGE_SIZE }: PeopleSeams,
  cursor: Cursor | null,
  window: SyncWindow,
  signal: AbortSignal
): AsyncIterable<Batch> {
  const state = peopleCursorSchema.safeParse(cursor).data ?? NEVER_READ
  const read = readDue(state, window)
  if (read === null) return
  const { plannedAt } = read
  const via = state.caughtUp ? "poll" : "backfill"
  // A person changed twice in one second keeps one name for both: what changed in the read's newest 5 seconds waits for the next.
  const top = Date.parse(plannedAt) - NEWEST_UNREAD_MS
  let { next } = read
  let paceUntil = read.paceUntil === null ? null : Date.parse(read.paceUntil)
  let events: SourceEvent[] = []
  let failures: ItemFailure[] = []
  // Whether this run has read a page: each goes in a batch of its own, yielded before the next request or with the wait.
  let pending = false

  /** What was read since the last batch, under the read as it now stands; `wait` asks that it is not taken up sooner. */
  function batch(wait?: number): Batch {
    const underWay: PeopleCursor = { ...state, read: { plannedAt, next, paceUntil: isoOf(paceUntil) } }
    const resumeAt = wait === undefined ? {} : { resumeAt: new Date(clock.now() + wait).toISOString() }
    const made = { events, cursor: underWay, failures, ...resumeAt }
    events = []
    failures = []
    return made
  }

  for (;;) {
    const wait = paceWait(paceUntil, clock.now(), PEOPLE_PACE)
    if (wait > 0) {
      yield batch(wait)
      return
    }
    if (pending) yield batch()
    paceUntil = paced(paceUntil, clock.now(), PEOPLE_PACE)
    const { reply, body } = await client.get("users.list", { limit: pageSize, cursor: next ?? undefined }, PEOPLE_MEANINGS, signal)
    const { items, misfits } = readItems(readBody(reply, usersPageSchema).members, userSchema)
    for (const member of items) if ((member.updated ?? 0) * 1_000 <= top) events.push(personEvent(member, via))
    for (const { item, index } of misfits) failures.push(memberFailure(item, index))
    pending = true
    const following = body.response_metadata?.next_cursor ?? ""
    if (following === "") break
    next = following
  }
  // The last page ends the read in its batch: the next is due a day after this one was planned.
  const ended: PeopleCursor = { v: 1, caughtUp: true, readAt: plannedAt, read: null }
  yield { events, cursor: ended, failures }
}

/** The read under way, else a read of everyone where none was planned in the last day; none while none is due. */
function readDue({ readAt, read }: PeopleCursor, window: SyncWindow): PeopleRead | null {
  // A read keeps its time until it ends. After the clock was set back, what was planned later waits for the window.
  if (read !== null) return read.plannedAt <= window.end ? read : null
  if (readAt !== null && Date.parse(window.end) - Date.parse(readAt) < READ_AGAIN_AFTER_MS) return null
  return { plannedAt: window.end, next: null, paceUntil: null }
}

/** A member that does not fit, as the failure of the person its id names; one whose id does not read leaves its page unread. */
function memberFailure(item: unknown, index: number): ItemFailure {
  const label = labelSchema.safeParse(item)
  if (!label.success) throw new SchemaDriftError(`members.${index}.id`)
  return { source: SOURCE, kind: "person", objectId: personRef(SOURCE, label.data.id), reason: SCHEMA }
}

/** A time in epoch milliseconds in the form every time has; none for none. */
function isoOf(ms: number | null): string | null {
  return ms === null ? null : new Date(ms).toISOString()
}
