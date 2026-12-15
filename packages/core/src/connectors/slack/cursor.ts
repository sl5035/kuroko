import { z } from "zod"
import { isoTimeSchema, progressThrough, VISIBILITIES, type Cursor, type ReadProgress, type SyncWindow } from "../contract"
import { timeTs, tsTime } from "./mapping"
import { tsSchema, USER_ID } from "./schemas"

/** The messages a page of history or of a thread holds, unless the account's options say fewer: Slack takes 999 and advises 200. */
export const PAGE_SIZE = 200
/** How far back the first walk reads, and the most any walk reaches, in milliseconds: 90 days. */
export const HISTORY_MS = 7_776_000_000
/** How far back a look-back reads, and how old a first message may be and still be remembered: 14 days. */
export const LOOK_BACK_MS = 1_209_600_000
/** How far back a poll reads: 72 hours. */
export const POLL_REACH_MS = 259_200_000
/** A walk a new run plans this long or more after the last that ended is a look-back: the Mac slept or was offline in between. */
export const GAP_MS = 600_000
/** How long after the last look-back the next is due. */
export const DAILY_MS = 86_400_000
/** The newest stretch of a conversation that no walk reads, posts and edits alike: two edits of one second share a name. */
export const NEWEST_UNREAD_MS = 5_000
/** After a gap longer than a look-back covers, it reaches back this long before the last walk was planned: a second before its `latest`. */
export const BEHIND_LAST_MS = 6_000
// A look-back reaches this long before the oldest first message the brake holds, whatever its age, so that its erasure is settled.
const BEFORE_HELD_MS = 1_000

const hashSchema = z.string().regex(/^[0-9a-f]{16}$/)

// What writes the objects below writes their members in the schema's order: zod reads one back in that order, and the
// cursor of a read cut short and resumed must match, byte for byte, that of one that ran through.

/** What a conversation's cursor remembers of a message it may still judge; a member that is absent holds its default. */
const rememberedSchema = z.strictObject({
  /** The name of the version last yielded where it is not the ts; `deleted` once its deletion is yielded, `left` if never stored. */
  version: z.string().min(1).optional(),
  /** Sixteen hex digits of a hash of what that version's event carries and can change under one name. */
  hash: hashSchema.optional(),
  /** For a first message: its thread's reply count and last reply as Slack showed them when the thread was last read. */
  replies: z.int().positive().optional(),
  latestReply: tsSchema.optional(),
  /** Its thread is read at the next walk whatever the counts say, since the last read of it was not whole. */
  reread: z.literal(true).optional(),
  /** A failure was stored for it, which the next read that finds it well ends by yielding it again under its name. */
  failing: z.literal(true).optional(),
  /** The `latest` of the first walk that missed it while the brake held it. */
  missingSince: tsSchema.optional()
})
type Memory = z.output<typeof rememberedSchema>

const replySchema = rememberedSchema.pick({ version: true, hash: true, failing: true, missingSince: true })
type ReplyMemory = z.output<typeof replySchema>

/** One read of a conversation between two fixed times, which may take several runs. */
const walkSchema = z.strictObject({
  kind: z.enum(["backfill", "poll", "lookBack"]),
  /** The walk's two fixed times: it reads the first messages after `oldest` and before `latest`. */
  oldest: tsSchema,
  latest: tsSchema,
  /** The window's end it was planned at, by this Mac's clock. */
  plannedAt: isoTimeSchema,
  /** The ts of the oldest message read so far: the next page asks for those before it. Null before the first page. */
  next: tsSchema.nullable(),
  /** Slack's cursor for the next page, kept only after a page that held no message. */
  pageCursor: z.string().min(1).nullable(),
  /** Whether a page has said there is no more, and whether every page of the range was read. */
  read: z.boolean(),
  whole: z.boolean(),
  /** First messages of the pages read whose threads are still to be read, in the order of their pages. */
  threads: z.array(tsSchema),
  /** The remembered first messages this walk has met. */
  seen: z.array(tsSchema),
  /** For each thread this walk read whole, the remembered replies it did not show. */
  missedReplies: z.record(tsSchema, z.array(tsSchema)),
  /** How many remembered replies the threads this walk read whole judged. */
  repliesJudged: z.int().nonnegative(),
  /** Until when the requests of this walk, and of the walk it took over from, are spread out; null before the first. */
  paceUntil: isoTimeSchema.nullable(),
  /** Counts for the log line at the walk's end. */
  counts: z.strictObject({
    pages: z.int().nonnegative(),
    threads: z.int().nonnegative(),
    upserts: z.int().nonnegative(),
    skipped: z.int().nonnegative()
  }),
  /**
   * The name of each person this walk asked Slack for, null where Slack shows none: a walk asks each once, whichever run it is in.
   * A walk stored before walks kept names holds none.
   */
  names: z.record(z.string().regex(USER_ID), z.string().min(1).nullable()).default({})
})
export type Walk = z.output<typeof walkSchema>

/** Where the reading of a conversation has got to, and what it remembers of the messages it may still judge. */
export const conversationCursorSchema = z.strictObject({
  v: z.literal(1),
  /** The conversation as it was last looked up: its name, what it is, the workspace's address for links, and when. */
  place: z
    .strictObject({ name: z.string().nullable(), visibility: z.enum(VISIBILITIES), workspaceUrl: z.string(), at: isoTimeSchema })
    .nullable(),
  /** Whether a walk has reached its end once: until then every event is a backfill. */
  caughtUp: z.boolean(),
  /** The `plannedAt` of the last walk that ended, and of the last backfill or look-back that ended, however near `since` kept it. */
  walkedAt: isoTimeSchema.nullable(),
  lookedBackAt: isoTimeSchema.nullable(),
  walk: walkSchema.nullable(),
  /** The first messages remembered, by ts. */
  messages: z.record(tsSchema, rememberedSchema),
  /** The replies of each thread remembered, by the ts of its first message and then by their own. */
  threads: z.record(tsSchema, z.record(tsSchema, replySchema))
})
export type ConversationCursor = z.output<typeof conversationCursorSchema>

/** Where the reading of the workspace's people has got to. */
export const peopleCursorSchema = z.strictObject({
  v: z.literal(1),
  caughtUp: z.boolean(),
  /** The `plannedAt` of the last read of everyone that ended. */
  readAt: isoTimeSchema.nullable(),
  /** A read under way: when it was planned, `users.list`'s cursor for the next page, and its pace. */
  read: z.strictObject({ plannedAt: isoTimeSchema, next: z.string().min(1).nullable(), paceUntil: isoTimeSchema.nullable() }).nullable()
})

/**
 * What memory holds of a first message, every member read: one the cursor leaves out holds its default, the ts for `version`
 * and none, nought or false for the rest.
 */
export interface Remembered {
  version: string
  hash: string | null
  replies: number
  latestReply: string | null
  reread: boolean
  failing: boolean
  missingSince: string | null
}

/** What memory holds of a reply, every member read. */
export type RememberedReply = Pick<Remembered, "version" | "hash" | "failing" | "missingSince">

/** What a conversation's stored cursor says; undefined for none, and for one of another version or shape. */
export function readCursor(cursor: Cursor | null): ConversationCursor | undefined {
  return conversationCursorSchema.safeParse(cursor).data
}

/**
 * The walk a read of a conversation goes on with: the one under way, planned again for the window where it asked Slack nothing yet,
 * else the one due at the window's end, paced on from `takenOver`, which a walk the same run ended hands over and whose length then
 * counts as no gap; none while the cursor is ahead of the window.
 */
export function planWalk(
  cursor: ConversationCursor | undefined,
  window: SyncWindow,
  since: string | null,
  takenOver: string | null
): Walk | null {
  if (cursor !== undefined && cursor.walk !== null) {
    const { walk } = cursor
    // After the clock was set back, what was planned later waits for the window.
    if (walk.plannedAt > window.end) return null
    // A walk keeps its two times once it has asked. One the pace held before its first request is planned again for this window on
    // its pace: kept, it would end before the window, and the walk planned at once after it would be held so in turn, for ever.
    return hasAsked(cursor, walk) ? walk : planWalk({ ...cursor, walk: null }, window, since, walk.paceUntil)
  }
  if (cursor !== undefined && cursor.walkedAt !== null && cursor.walkedAt > window.end) return null
  const end = Date.parse(window.end)
  const { kind, reach } = dueWalk(cursor, end, takenOver !== null)
  const oldest = tsAt(Math.max(timeOf(since), end - HISTORY_MS, reach))
  const latest = tsAt(end - NEWEST_UNREAD_MS)
  // A `since` after the newest time read leaves nothing to ask Slack for.
  if (oldest >= latest) return null
  return {
    kind,
    oldest,
    latest,
    plannedAt: window.end,
    next: null,
    pageCursor: null,
    read: false,
    whole: true,
    threads: [],
    seen: [],
    missedReplies: {},
    repliesJudged: 0,
    paceUntil: takenOver,
    counts: { pages: 0, threads: 0, upserts: 0, skipped: 0 },
    names: {}
  }
}

/**
 * The cursor with nothing remembered of a first message a look-back from `plannedAt` no longer reaches, nor of its thread, but one
 * the brake holds, or a reply of which it holds: a later look-back still reads it, and deletes it if it is missing still.
 */
export function forget(cursor: ConversationCursor, plannedAt: string): ConversationCursor {
  const bound = tsAt(Date.parse(plannedAt) - LOOK_BACK_MS)
  const held = new Set(heldFirsts(cursor))
  const kept = <T>(record: Readonly<Record<string, T>>): Record<string, T> =>
    Object.fromEntries(Object.entries(record).filter(([ts]) => ts > bound || held.has(ts)))
  return { ...cursor, messages: kept(cursor.messages), threads: kept(cursor.threads) }
}

/**
 * How far a conversation's first walk has got: how much of its range it has read, back from the range's newest end, in
 * milliseconds; none once a walk has ended, as every walk after that first one is short.
 */
export function walkProgress({ caughtUp, walk }: ConversationCursor): ReadProgress | undefined {
  if (caughtUp || walk === null || walk.kind !== "backfill") return undefined
  const latest = Date.parse(tsTime(walk.latest))
  const oldest = Date.parse(tsTime(walk.oldest))
  // Its first page is still to come before `next` is set, and once a page said there is no more, only threads are left to read.
  const reached = walk.read ? oldest : walk.next === null ? latest : Date.parse(tsTime(walk.next))
  return progressThrough(latest, reached, oldest)
}

/** What memory holds of the first message `ts`; null where it is not remembered. */
export function remembered(cursor: ConversationCursor, ts: string): Remembered | null {
  const memory = own(cursor.messages, ts)
  return memory === undefined ? null : readMemory(ts, memory)
}

/** What memory holds of the reply `ts` in the thread of the first message `parent`; null where it is not remembered. */
export function rememberedReply(cursor: ConversationCursor, parent: string, ts: string): RememberedReply | null {
  const memory = own(own(cursor.threads, parent) ?? {}, ts)
  if (memory === undefined) return null
  const { version, hash, failing, missingSince } = readMemory(ts, memory)
  return { version, hash, failing, missingSince }
}

/** What memory holds of the first message `ts` remembered as given: each member at its default is left out. */
export function memoryOf(ts: string, { version, hash, replies, latestReply, reread, failing, missingSince }: Remembered): Memory {
  return {
    ...(version === ts ? {} : { version }),
    ...(hash === null ? {} : { hash }),
    ...(replies === 0 ? {} : { replies }),
    ...(latestReply === null ? {} : { latestReply }),
    ...(reread ? { reread } : {}),
    ...(failing ? { failing } : {}),
    ...(missingSince === null ? {} : { missingSince })
  }
}

/** What memory holds of the reply `ts` remembered as given: each member at its default is left out. */
export function replyMemoryOf(ts: string, remembered: RememberedReply): ReplyMemory {
  return memoryOf(ts, { ...remembered, replies: 0, latestReply: null, reread: false })
}

/**
 * Which walk a cursor makes due at the window's end `end`, planned at once after one the same run ended or not, and how far back
 * it reaches before `since` and 90 days bound it.
 */
function dueWalk(cursor: ConversationCursor | undefined, end: number, atOnce: boolean): { kind: Walk["kind"]; reach: number } {
  if (cursor === undefined || !cursor.caughtUp) return { kind: "backfill", reach: end - HISTORY_MS }
  const walked = timeOf(cursor.walkedAt)
  // A walk ended in the run that plans the next took its own time, which is no time away: only a poll that would not reach back
  // to its `latest` leaves something unread.
  const behind = atOnce ? walked - NEWEST_UNREAD_MS <= end - POLL_REACH_MS : end - walked >= GAP_MS
  if (behind || end - timeOf(cursor.lookedBackAt) >= DAILY_MS) {
    const beforeHeld = heldFirsts(cursor).map((ts) => Date.parse(tsTime(ts)) - BEFORE_HELD_MS)
    return { kind: "lookBack", reach: Math.min(end - LOOK_BACK_MS, walked - BEHIND_LAST_MS, ...beforeHeld) }
  }
  return { kind: "poll", reach: end - POLL_REACH_MS }
}

/** Whether a walk has asked Slack anything: read a page, or looked the conversation up for itself. */
function hasAsked({ place }: ConversationCursor, { plannedAt, counts }: Walk): boolean {
  return counts.pages > 0 || place?.at === plannedAt
}

/** A remembered message or reply with every member read, the defaults in place of those left out. */
function readMemory(ts: string, memory: Memory): Remembered {
  return {
    version: memory.version ?? ts,
    hash: memory.hash ?? null,
    replies: memory.replies ?? 0,
    latestReply: memory.latestReply ?? null,
    reread: memory.reread ?? false,
    failing: memory.failing ?? false,
    missingSince: memory.missingSince ?? null
  }
}

/** A time in milliseconds; none lies before every time, so a `since` of none bounds nothing and a walk never ended is long due. */
function timeOf(time: string | null): number {
  return time === null ? -Infinity : Date.parse(time)
}

/** The ts of a time in milliseconds. */
function tsAt(ms: number): string {
  return timeTs(new Date(ms).toISOString())
}

/** The first messages whose memory, or the memory of one of whose replies, the brake holds. */
function heldFirsts({ messages, threads }: ConversationCursor): string[] {
  const held = ({ missingSince }: Memory): boolean => missingSince !== undefined
  return [
    ...Object.entries(messages).flatMap(([ts, memory]) => (held(memory) ? [ts] : [])),
    ...Object.entries(threads).flatMap(([ts, replies]) => (Object.values(replies).some(held) ? [ts] : []))
  ]
}

/** A record's own member by its name: a name such as `constructor` finds nothing every object answers to. */
function own<T>(record: Readonly<Record<string, T>>, name: string): T | undefined {
  return Object.hasOwn(record, name) ? record[name] : undefined
}
