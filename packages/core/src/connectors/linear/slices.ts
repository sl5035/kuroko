import { z } from "zod"
import { isoTimeSchema, type Cursor } from "../contract"

const DAY_MS = 86_400_000
/** How long a slice is, in milliseconds, where no cursor holds a length: a stream's first, and the first after it was caught up. */
export const FIRST_SPAN_MS = 7 * DAY_MS
/** No slice is made longer, however few pages the one before it took. */
export const LONGEST_SPAN_MS = 30 * DAY_MS
/** No slice is made shorter, however many pages the one before it took. */
export const SHORTEST_SPAN_MS = 3_600_000
/** A slice begins this long before the time everything is stored through: an item can show after its own time. */
export const OVERLAP_MS = 60_000
/** The newest part of a feed is never read: an item of the last seconds may not show yet. */
export const SETTLE_MS = 5_000
/** A slice that took more pages than this halves the next one. */
export const MANY_PAGES = 20
/** The time before which nothing was ever changed. */
export const EPOCH = "1970-01-01T00:00:00.000Z"

/**
 * Where a stream's read has got to. Everything changed before `through` is stored. `spanMs` and `slice` are there only
 * while a read has not reached its window, so the cursor of a stream that is caught up says nothing of how it was read.
 */
export const streamCursorSchema = z.strictObject({
  v: z.literal(1),
  through: isoTimeSchema,
  /** Whether a read of the stream has reached its window once: what is read after that is polled. */
  caughtUp: z.boolean(),
  /** How long the next slice is, in milliseconds; the first length when left out. */
  spanMs: z.int().positive().optional(),
  /** The slice under way: where it ends, the cursor its next page is asked with, and how many pages it has taken. */
  slice: z.strictObject({ end: isoTimeSchema, after: z.string().min(1), pages: z.int().positive() }).optional()
})
export type StreamCursor = z.output<typeof streamCursorSchema>

/** One page to ask for: the items changed from `from` up to, and not at, `end`, after the page the cursor `after` ended. */
export interface Slice {
  from: string
  end: string
  after: string | null
  /** How many pages of the slice were read before this one. */
  pages: number
}

/** What a read is planned by: its window less the newest seconds, and where the account's reading starts. */
export interface ReadPlan {
  until: string
  /** Nothing changed before this is read. */
  floor: string
  /** Where the first slice of a stream never read ends, when that is not one length after `floor`. */
  firstEnd: string | null
}

/** What a stored cursor says; undefined for none and for one this build did not write. */
export function readCursor(cursor: Cursor | null): StreamCursor | undefined {
  return streamCursorSchema.safeParse(cursor).data
}

/** The time `ms` after `time`. */
export function shift(time: string, ms: number): string {
  return new Date(Date.parse(time) + ms).toISOString()
}

/** Whether a read up to `until` has anything to ask for: not when its window ends at or before what is stored. */
export function isDue(cursor: StreamCursor | undefined, until: string): boolean {
  if (cursor === undefined) return true
  // After the clock was set back, a window can also end inside a slice an earlier read began: its pages wait for a later read.
  return cursor.through < until && (cursor.slice === undefined || cursor.slice.end <= until)
}

/** Where the next page to ask for begins: a little before what is stored, and never before the account's reading starts. */
export function sliceStart(cursor: StreamCursor | undefined, floor: string): string {
  if (cursor === undefined) return floor
  const lapped = shift(cursor.through, -OVERLAP_MS)
  return lapped < floor ? floor : lapped
}

/** The page to ask for next: the next page of the slice under way, or the first page of the slice after what is stored. */
export function nextSlice(cursor: StreamCursor | undefined, { until, floor, firstEnd }: ReadPlan): Slice {
  const from = sliceStart(cursor, floor)
  if (cursor?.slice !== undefined) return { from, ...cursor.slice }
  const end = cursor === undefined && firstEnd !== null ? firstEnd : shift(cursor?.through ?? floor, cursor?.spanMs ?? FIRST_SPAN_MS)
  // The slice that reaches the window runs to it and no further.
  return { from, end: end >= until ? until : end, after: null, pages: 0 }
}

/** The cursor once a read found nothing changed: everything up to its window is stored. */
export function restingCursor(until: string): StreamCursor {
  return { v: 1, through: until, caughtUp: true }
}

/** The cursor after the page `slice` asked for: `next` is the cursor of the page after it, or null for the slice's last. */
export function afterPage(cursor: StreamCursor | undefined, slice: Slice, next: string | null, until: string): StreamCursor {
  const caughtUp = cursor?.caughtUp ?? false
  const spanMs = cursor?.spanMs
  const pages = slice.pages + 1
  if (next !== null) {
    // A stream never read is stored through nothing yet: its first slice begins where the account's reading starts.
    const through = cursor?.through ?? slice.from
    return { v: 1, through, caughtUp, ...(spanMs === undefined ? {} : { spanMs }), slice: { end: slice.end, after: next, pages } }
  }
  // Nothing of how the window was reached is kept: two reads that were cut in different places end with one cursor.
  if (slice.end === until) return restingCursor(until)
  return { v: 1, through: slice.end, caughtUp, spanMs: nextSpan(spanMs ?? FIRST_SPAN_MS, pages) }
}

/** How long the slice after one of `spanMs` that took `pages` pages is. */
export function nextSpan(spanMs: number, pages: number): number {
  if (pages > MANY_PAGES) return Math.max(Math.floor(spanMs / 2), SHORTEST_SPAN_MS)
  if (pages < 2) return Math.min(spanMs * 2, LONGEST_SPAN_MS)
  return spanMs
}
