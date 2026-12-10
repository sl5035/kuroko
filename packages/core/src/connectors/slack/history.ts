import { z } from "zod"
import type { ItemFailure, SourceEvent } from "../contract"
import { SchemaDriftError } from "../errors"
import { readBody, readItems, serverDate } from "../transport"
import type { ErrorMeanings, SlackClient } from "./client"
import {
  memoryOf,
  remembered,
  rememberedReply,
  replyMemoryOf,
  type ConversationCursor,
  type Remembered,
  type RememberedReply,
  type Walk
} from "./cursor"
import {
  baseVersion,
  contentHash,
  DELETED,
  LEFT,
  messageEvent,
  messageId,
  nextVersion,
  SOURCE,
  tombstoneEvent,
  type Place
} from "./mapping"
import type { ReadNames } from "./names"
import { historyPageSchema, messageSchema, tsSchema, type SlackMessage } from "./schemas"
import { mentionedUsers, messageKind } from "./text"
import { threadDue } from "./threadsDue"

/** Why a message that does not fit its schema is a failure: it is named by its ts, the one member that has to read. */
export const SCHEMA = "schema"
// Past `#99` a name has no counter left: the failure stands until a later edit or the deletion gives the message another name.
const TOO_MANY_VERSIONS = "too_many_versions"
// A cursor Slack no longer takes is the page's own answer; a conversation gone or closed to the token ends the stream.
const HISTORY_MEANINGS: ErrorMeanings = { channel_not_found: "stream_gone", not_in_channel: "stream_gone", invalid_cursor: "answer" }
// What a message that does not fit still says of itself: its ts, and its thread's where that reads too.
const labelsSchema = z.object({ ts: tsSchema, thread_ts: tsSchema.optional().catch(undefined) })
// What memory holds of the thread of a first message whose thread was never read.
const NO_THREAD: Pick<Remembered, "replies" | "latestReply" | "reread"> = { replies: 0, latestReply: null, reread: false }
// What judging a message comes to where the names it needs would wait for the pace and its page may stop before it.
const WAITS = "waits"

/** What reading one page of a conversation's history came to. */
export interface PageRead {
  events: SourceEvent[]
  failures: ItemFailure[]
  /** What the cursor remembers once the page is judged: its first messages, and the replies of each thread. */
  memory: Pick<ConversationCursor, "messages" | "threads">
  /**
   * The walk once the page is read: where the next page begins, whether the range is read and whole, the threads the page made
   * due after those still to read, the first messages it met that memory holds or a thread's read may, and its counts.
   */
  walk: Walk
}

/** What judging a message a person wrote came to: what is yielded of it, and what memory holds of it after. */
export interface Judgement {
  event: SourceEvent | null
  failure: ItemFailure | null
  memory: RememberedReply
}

/** Where a message is judged, by the names of which read, and in which walk. */
export interface Judging {
  place: Place
  names: ReadNames
  walk: Walk
}

/**
 * Asks Slack for the walk's next page of history and judges its messages, newest first, against memory, up to one whose names would
 * wait for the pace: what changed since it was last read is yielded, and a deleted first message's deletion once.
 */
export async function readPage(
  client: SlackClient,
  names: ReadNames,
  place: Place,
  walk: Walk,
  cursor: ConversationCursor,
  signal: AbortSignal,
  pageSize: number
): Promise<PageRead> {
  // Both bounds on every request: with `oldest` alone Slack pages forward from the oldest end, and a walk reads backward.
  const latest = walk.next ?? walk.latest
  const query = { channel: place.id, limit: pageSize, oldest: walk.oldest, latest, inclusive: false, cursor: walk.pageCursor ?? undefined }
  const { reply, body } = await client.get("conversations.history", query, HISTORY_MEANINGS, signal)
  const events: SourceEvent[] = []
  const failures: ItemFailure[] = []
  const messages = { ...cursor.messages }
  let threads = cursor.threads
  // The range cannot be gone on with: a walk that is not whole judges nothing in it missing.
  if (!body.ok) return { events, failures, memory: { messages, threads }, walk: { ...walk, pageCursor: null, read: true, whole: false } }
  const { messages: items, has_more: hasMore } = readBody(reply, historyPageSchema)
  const judging = { place, names, walk }
  const due: string[] = []
  const seen: string[] = []
  let skipped = 0

  /** The memory a judgement left, once what it yields is taken. */
  function take({ event, failure, memory }: Judgement): RememberedReply {
    if (event !== null) events.push(event)
    if (failure !== null) failures.push(failure)
    return memory
  }

  /** A message that does not fit: a failure named by its ts, which memory marks where it holds the message. */
  function misfit(ts: string, memory: RememberedReply | null, write: (next: RememberedReply) => void): void {
    failures.push(messageFailure(place, ts, SCHEMA))
    // Its next good read yields it again under its remembered name, which ends the failure stored now.
    if (memory !== null) write({ ...memory, failing: true })
  }

  /** A reply also sent to the channel, judged against its thread's memory as the thread's own read judges it; false where it waits. */
  async function judgeReply(message: SlackMessage | undefined, parent: string, ts: string, mayStop: boolean): Promise<boolean> {
    const memory = rememberedReply(cursor, parent, ts)
    const write = (next: RememberedReply): void => {
      threads = { ...threads, [parent]: { ...threads[parent], [ts]: replyMemoryOf(ts, next) } }
    }
    if (message === undefined) misfit(ts, memory, write)
    else if (messageKind(message) !== "kept") skipped += 1
    else {
      const judged = await judgeKept(message, memory, judging, mayStop)
      if (judged === WAITS) return false
      if (judged !== null) write(take(judged))
    }
    return true
  }

  /** A first message, kept, left out or a deleted one's placeholder, and its thread due or not; false where it waits. */
  async function judgeFirst(message: SlackMessage | undefined, ts: string, mayStop: boolean): Promise<boolean> {
    const memory = remembered(cursor, ts)
    const write = (next: RememberedReply & Partial<Remembered>): void => {
      messages[ts] = memoryOf(ts, { ...NO_THREAD, ...memory, ...next })
    }
    const kind = message === undefined ? null : messageKind(message)
    if (message === undefined) misfit(ts, memory, write)
    else if (kind === "deletedParent") {
      // Its deletion is yielded once, and again only to end a failure stored for it. Its text is never read.
      if (memory?.version !== DELETED || memory.failing || memory.missingSince !== null) {
        events.push(tombstoneEvent(place, ts, { at: serverDate(reply), via: viaOf(walk) }))
      }
      write({ version: DELETED, hash: null, failing: false, missingSince: null })
    } else if (kind === "left") {
      skipped += 1
      // Its thread is followed by its counts as any other, so that the people's replies in it are read and a quiet one is not.
      if ((message.reply_count ?? 0) > 0 || memory !== null) {
        const counts = { replies: message.reply_count ?? 0, latestReply: message.latest_reply ?? null, missingSince: null }
        // One stored before keeps its name, hash and failure, as a reply does: what was stored is still erased once it is gone.
        write(memory !== null && memory.hash !== null ? { ...memory, ...counts } : { version: LEFT, hash: null, ...counts, failing: false })
      }
    } else {
      const judged = await judgeKept(message, memory, judging, mayStop)
      if (judged === WAITS) return false
      if (judged !== null) write(take(judged))
    }
    const threadIsDue = message !== undefined && threadDue(message, memory, walk.kind, walk.plannedAt)
    if (threadIsDue) due.push(ts)
    // A first message whose thread is due counts as seen too: the thread's read may yet remember it.
    if (threadIsDue || Object.hasOwn(messages, ts)) seen.push(ts)
    return true
  }

  let oldestRead: string | null = null
  // Whether the page stopped before a message whose names would wait: the next batch asks for the page again from there.
  let stopped = false
  for (const [index, item] of items.entries()) {
    const [message] = readItems([item], messageSchema).items
    const { ts, thread_ts: threadTs } = message ?? labelsOf(item, index)
    // The first message a page judges goes whatever its names cost, so that a walk always moves.
    const mayStop = oldestRead !== null
    // A reply also sent to the channel shows in history with its thread's ts, and is never a first message.
    const judged =
      threadTs !== undefined && threadTs !== ts ? await judgeReply(message, threadTs, ts, mayStop) : await judgeFirst(message, ts, mayStop)
    stopped = !judged
    if (stopped) break
    if (oldestRead === null || ts < oldestRead) oldestRead = ts
  }
  const slackCursor = body.response_metadata?.next_cursor ?? ""
  // Only `has_more` ends the range: a page may hold fewer messages than asked, or none, and an empty one goes on by Slack's cursor.
  const pageCursor = items.length === 0 && hasMore && slackCursor !== "" ? slackCursor : null
  const stuck = hasMore && items.length === 0 && pageCursor === null
  const upserts = events.filter(({ op }) => op === "upsert").length
  return {
    events,
    failures,
    memory: { messages, threads },
    walk: {
      ...walk,
      next: oldestRead ?? walk.next,
      pageCursor,
      read: !stopped && (!hasMore || stuck),
      whole: walk.whole && !stuck,
      threads: [...walk.threads, ...due],
      seen: [...walk.seen, ...seen],
      counts: {
        ...walk.counts,
        pages: walk.counts.pages + 1,
        upserts: walk.counts.upserts + upserts,
        skipped: walk.counts.skipped + skipped
      }
    }
  }
}

/**
 * Judges a person's message, first or reply, against its memory: its content is yielded where memory holds no version of it or a
 * stored failure waits for a good read; null, with nothing yielded and memory as it was, where its edit lies after the walk's `latest`.
 */
export function judgeKept(message: SlackMessage, memory: RememberedReply | null, judging: Judging): Promise<Judgement | null>
/** The same; with `mayStop`, `WAITS`, and nothing asked, where the names its content needs would wait for the pace. */
export function judgeKept(
  message: SlackMessage,
  memory: RememberedReply | null,
  judging: Judging,
  mayStop: boolean
): Promise<Judgement | typeof WAITS | null>
export async function judgeKept(
  message: SlackMessage,
  memory: RememberedReply | null,
  { place, names, walk }: Judging,
  mayStop = false
): Promise<Judgement | typeof WAITS | null> {
  // Slack writes an edit's time as a whole second, of which another edit may still come: a later walk reads it.
  if (message.edited !== undefined && message.edited.ts > walk.latest) return null
  const base = baseVersion(message)
  const hash = contentHash(message, place.visibility)
  const yielded = async (version: string): Promise<Judgement | typeof WAITS> => {
    const named = await names.prepare([...(message.user === undefined ? [] : [message.user]), ...mentionedUsers(message.text)], mayStop)
    if (!named) return WAITS
    const event = messageEvent(place, message, { version, names, via: viaOf(walk) })
    return { event, failure: null, memory: { version, hash, failing: false, missingSince: null } }
  }
  // Memory names a version only beside the hash it was yielded with: a message left out, deleted or only counted has none.
  const last = memory !== null && memory.hash !== null ? memory : null
  if (last === null) return yielded(base)
  const next = nextVersion(base, last.version)
  if (next !== base && last.hash === hash) {
    // The content memory holds under a name of this base: yielded again only to end a failure stored for it.
    return last.failing || last.missingSince !== null ? yielded(last.version) : { event: null, failure: null, memory: last }
  }
  if (next === null) {
    const failure = messageFailure(place, message.ts, TOO_MANY_VERSIONS)
    return { event: null, failure, memory: { ...last, failing: true, missingSince: null } }
  }
  return yielded(next)
}

/**
 * What a message that does not fit its schema still says of itself: its ts, and its thread's where that reads too. A message
 * whose ts does not read cannot be named in a failure, so the page that holds it is not read: SchemaDriftError at its ts.
 */
export function labelsOf(item: unknown, index: number): z.output<typeof labelsSchema> {
  const labels = labelsSchema.safeParse(item)
  if (!labels.success) throw new SchemaDriftError(`messages.${index}.ts`)
  return labels.data
}

/** A message that could not be yielded, named as its event would be; `reason` is a code, never content. */
export function messageFailure(place: Place, ts: string, reason: string): ItemFailure {
  return { source: SOURCE, kind: "message", objectId: messageId(place.id, ts), reason }
}

/** How what a walk yields was come by: a backfill until a walk of the conversation has once reached its end. */
export function viaOf(walk: Walk): SourceEvent["via"] {
  return walk.kind === "backfill" ? "backfill" : "poll"
}
