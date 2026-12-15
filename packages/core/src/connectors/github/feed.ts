import { isDeepStrictEqual } from "node:util"
import { z } from "zod"
import {
  progressThrough,
  type Batch,
  type Cursor,
  type ItemFailure,
  type ReadProgress,
  type SourceEvent,
  type SyncWindow
} from "../contract"
import { readBody } from "../transport"
import type { Client } from "./client"
import { eventTime } from "./names"
import { labelsOf, type RowReader } from "./rows"
import { GITHUB_TIME, rowsSchema } from "./schemas"
import { listPath, PAGE_SIZE, STREAM_GONE, type Place } from "./streams"

/** The newest stretch of a list that is never read, in milliseconds: two changes of one second would share a version's name. */
export const NEWEST_UNREAD_MS = 5_000
/** The most requests a batch is made of; only the further pages of its last item's timeline come on top. */
export const REQUESTS_PER_BATCH = 20

/** The version says which build wrote a cursor: one of another shape or version is not read, and counts as none. */
const feedCursorSchema = z.strictObject({
  v: z.literal(1),
  /** The `updated_at` of the newest row read, as GitHub wrote it; null before any. */
  from: z.string().regex(GITHUB_TIME).nullable(),
  /** The ids of the rows read that carry exactly that time: `since` takes that second in, so they come again. */
  seen: z.array(z.int().positive()),
  /**
   * The ETag of a reply that was the whole list from `from`, short of a page, and brought nothing new: sent back, an unchanged
   * list answers 304.
   */
  etag: z.string().min(1).nullable(),
  /** Whether a read has reached its window or its list's end once: what is read before that is a backfill. */
  caughtUp: z.boolean()
})
type FeedCursor = z.output<typeof feedCursorSchema>

export interface FeedSeams {
  client: Client
  rows: RowReader
  /** Nothing that last changed before this is read, as GitHub takes a time; null reads everything. */
  since: string | null
  /** The rows a page of the list holds; a hundred when the account's options name no size. */
  pageSize?: number
}

/**
 * How far a list's first read has got, by the newest change it read, on the way from `since` to `until`; none once a read has
 * caught up, and none for a read of everything, as nothing says when its oldest change was made.
 */
export function feedProgress(
  { caughtUp, from }: Pick<FeedCursor, "caughtUp" | "from">,
  since: string | null,
  until: string
): ReadProgress | undefined {
  if (caughtUp || since === null) return undefined
  const start = Date.parse(since)
  return progressThrough(start, from === null ? start : Date.parse(from), Date.parse(until))
}

/** Whether a read got anywhere between two cursors: to another second, or to more rows of the same one. */
function moved(earlier: FeedCursor, later: FeedCursor): boolean {
  return later.from !== earlier.from || later.seen.length !== earlier.seen.length
}

/**
 * Reads one list of a repository from its cursor, oldest change first, to five seconds before the window's end, and asks it again
 * from where it got to until a reply brings nothing new. Sent that reply's ETag, an unchanged list answers 304, which is not counted.
 */
export async function* syncFeed(
  { client, rows, since, pageSize = PAGE_SIZE }: FeedSeams,
  place: Place,
  cursor: Cursor | null,
  window: SyncWindow,
  signal: AbortSignal
): AsyncIterable<Batch> {
  // The cursor the store holds, as far as this read can know: the one it was handed, then that of each batch it yielded.
  let stored = feedCursorSchema.safeParse(cursor).data
  let state: FeedCursor = stored ?? { v: 1, from: null, seen: [], etag: null, caughtUp: false }
  const until = new Date(Date.parse(window.end) - NEWEST_UNREAD_MS).toISOString()
  let events: SourceEvent[] = []
  let failures: ItemFailure[] = []
  let requests = 0
  /** What was read since the last batch, under the cursor that follows it. */
  function batch(resumeAt?: string): Batch {
    const progress = feedProgress(state, since, until)
    const made = {
      events,
      cursor: state,
      failures,
      ...(resumeAt === undefined ? {} : { resumeAt }),
      ...(progress === undefined ? {} : { progress })
    }
    events = []
    failures = []
    requests = 0
    stored = state
    return made
  }
  /** Whether a read that ends here has anything left to tell: an event, a failure, or another cursor than the store holds. */
  function untold(): boolean {
    return events.length > 0 || failures.length > 0 || !isDeepStrictEqual(state, stored)
  }
  for (;;) {
    const first = await client.get(listPath(place, "updated", state.from ?? since, pageSize), signal, {
      // Only a request that sent an ETag can be told that nothing changed: a 304 to any other is a reply nobody reads.
      reads: state.etag === null ? [200] : [200, 304],
      meanings: STREAM_GONE,
      etag: state.etag
    })
    // Nothing of the list changed since the reply the ETag is of.
    if (first.status === 304) return
    const before = state
    let page = first
    // A page's link is read before its rows: one that cannot be read ends the read with nothing asked for the page.
    let next = client.next(page)
    const whole = next === null
    let held = readBody(page, rowsSchema)
    const full = held.length >= pageSize
    requests += 1
    for (;;) {
      const inPage = state
      const seconds = new Set<string>()
      for (const row of held) {
        const { id, updated_at: changedAt } = labelsOf(row)
        if (changedAt !== undefined && eventTime(changedAt) > until) {
          // The newest stretch is left to the next read, which starts from where this one got to.
          state = { ...state, caughtUp: true }
          if (untold()) yield batch()
          return
        }
        if (changedAt !== undefined) seconds.add(changedAt)
        if (changedAt === state.from && id !== undefined && state.seen.includes(id)) continue
        // An item of the issues list costs requests of its own, so the budget is looked at before each.
        const hold = place.feed === "issues" ? client.holdUntil() : null
        if (hold !== null) {
          yield batch(hold)
          return
        }
        const read = await rows.read(place, row, state.caughtUp ? "poll" : "backfill", signal)
        events.push(...read.events)
        failures.push(...read.failures)
        requests += read.requests
        // The cursor passes a row that names its id and its time, read or not: one that failed is asked for again by id.
        if (changedAt !== undefined && id !== undefined) {
          state = { ...state, from: changedAt, seen: changedAt === state.from ? [...state.seen, id] : [id], etag: null }
        }
        if (requests >= REQUESTS_PER_BATCH) yield batch()
      }
      if (events.length > 0 || failures.length > 0) yield batch()
      // The comment lists are paged by number, and a page shifts when a row behind it changes: asked again from the
      // cursor, the list passes over nothing. A page of one second cannot be asked for that way, and its link is followed.
      const again = place.feed !== "issues" && seconds.size > 1 && moved(inPage, state)
      if (next === null || again) break
      const hold = client.holdUntil()
      if (hold !== null) {
        yield batch(hold)
        return
      }
      page = await client.get(next, signal, { meanings: STREAM_GONE })
      next = client.next(page)
      held = readBody(page, rowsSchema)
      requests += 1
    }
    if (!moved(before, state)) {
      // The list's end with nothing new. An ETag is kept only of a reply that a later row must change: the whole list, short of
      // a page. The first page of a longer list keeps its rows when a later page gains one, and a full page when a second opens.
      state = { ...state, etag: whole && !full ? first.headers.get("etag") || null : null, caughtUp: true }
      if (untold()) yield batch()
      return
    }
    // A pass that reached the list's end has caught up; what changed while it read is asked for once more, from where it ended.
    if (next === null) state = { ...state, caughtUp: true }
    const hold = client.holdUntil()
    if (hold !== null) {
      yield batch(hold)
      return
    }
  }
}
