import type { ItemFailure, SourceEvent } from "../contract"
import { readBody, readItems } from "../transport"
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
import { judgeKept, labelsOf, messageFailure, SCHEMA, type Judgement } from "./history"
import type { Place } from "./mapping"
import type { ReadNames } from "./names"
import { messageSchema, repliesPageSchema, type SlackMessage } from "./schemas"
import { messageKind } from "./text"

// A first message's failure while its thread could not be read: Slack found no such thread, or refused the cursor of a page.
const THREAD_UNREAD = "thread_unread"
// A thread gone, or a cursor of its own Slack no longer takes, leaves the thread unread this time; a conversation gone or closed
// to the token ends the stream.
const REPLIES_MEANINGS: ErrorMeanings = {
  channel_not_found: "stream_gone",
  not_in_channel: "stream_gone",
  thread_not_found: "answer",
  invalid_cursor: "answer"
}
// What memory holds of a first message it does not remember, but for its name: no version yielded, no reply counted, no mark.
const NOTHING: Omit<Remembered, "version"> = {
  hash: null,
  replies: 0,
  latestReply: null,
  reread: false,
  failing: false,
  missingSince: null
}

/** How the pages of a thread ended: all of them read, one that said there was more and gave no cursor, or one Slack refused. */
type End = "listed" | "stuck" | "unread"

/** What reading one thread came to. */
export interface ThreadRead {
  events: SourceEvent[]
  failures: ItemFailure[]
  /** What the cursor remembers once the thread is read: its first message's counts and marks, and its replies beside the others'. */
  memory: Pick<ConversationCursor, "messages" | "threads">
  /** The walk without this thread among those still to read, with the remembered replies it judged and missed, and its counts. */
  walk: Walk
}

/**
 * Reads the thread of the first message `parent` whole, every page up to the walk's `latest`, each request counted by
 * `countRequest` as it goes, and judges each reply as a page of history judges a message: it deletes nothing, and leaves the
 * remembered replies it no longer shows to the walk's end.
 */
export async function readThread(
  client: SlackClient,
  names: ReadNames,
  place: Place,
  walk: Walk,
  parent: string,
  cursor: ConversationCursor,
  signal: AbortSignal,
  pageSize: number,
  countRequest: () => void
): Promise<ThreadRead> {
  const events: SourceEvent[] = []
  const failures: ItemFailure[] = []
  const known = cursor.threads[parent] ?? {}
  const replies = { ...known }
  const shown = new Set<string>()
  const judging = { place, names, walk }
  // The first message as the thread's first page shows it: the history walk owns it, and the page carries its thread's counts.
  let first: SlackMessage | undefined
  // Whether every reply shown was taken in: none left for its edit's newness, none that did not fit.
  let taken = true
  let skipped = 0

  /** The memory a judgement left, once what it yields is taken. */
  function take({ event, failure, memory }: Judgement): RememberedReply {
    if (event !== null) events.push(event)
    if (failure !== null) failures.push(failure)
    return memory
  }

  /** A reply, judged against the thread's memory as a page of history judges one also sent to the channel. */
  async function judgeReply(message: SlackMessage | undefined, ts: string): Promise<void> {
    const memory = rememberedReply(cursor, parent, ts)
    if (message?.thread_ts !== parent) {
      // One that does not fit, or names another thread, is a failure named by its ts; its next good read yields it again.
      failures.push(messageFailure(place, ts, SCHEMA))
      if (memory !== null) replies[ts] = replyMemoryOf(ts, { ...memory, failing: true })
      taken = false
    } else if (messageKind(message).kind !== "kept") skipped += 1
    else {
      const judged = await judgeKept(message, memory, judging)
      // An edit newer than the walk's `latest` is left to a later walk, which reads the thread again for it.
      if (judged === null) taken = false
      else replies[ts] = replyMemoryOf(ts, take(judged))
    }
  }

  /** Asks for one page of the thread, after Slack's cursor `after`, and judges its replies; the next page's cursor, or the end. */
  async function readOne(after: string | undefined): Promise<{ after: string } | { end: End }> {
    countRequest()
    const query = { channel: place.id, ts: parent, limit: pageSize, latest: walk.latest, inclusive: true, cursor: after }
    const { reply, body } = await client.get("conversations.replies", query, REPLIES_MEANINGS, signal)
    if (!body.ok) return { end: "unread" }
    const { messages: items, has_more: hasMore } = readBody(reply, repliesPageSchema)
    for (const [index, item] of items.entries()) {
      const [message] = readItems([item], messageSchema).items
      const { ts } = message ?? labelsOf(item, index)
      // Each page may begin with the first message: only the first page's is read, for its counts.
      if (ts !== parent) {
        shown.add(ts)
        await judgeReply(message, ts)
      } else if (after === undefined) first = message
    }
    const next = body.response_metadata?.next_cursor ?? ""
    if (hasMore === false || (hasMore === undefined && next === "")) return { end: "listed" }
    return next === "" ? { end: "stuck" } : { after: next }
  }

  let page = await readOne(undefined)
  while ("after" in page) page = await readOne(page.after)
  const { end } = page

  const held = remembered(cursor, parent)
  const stored = held !== null && held.hash !== null
  // Slack counts the whole thread as it stands, whatever `latest` says: a read that did not take in every reply its counts count
  // is not whole, and the thread is read again at the next walk.
  const counts = first === undefined ? null : { replies: first.reply_count ?? 0, latestReply: first.latest_reply ?? null }
  const whole = end === "listed" && taken && counts !== null && (counts.latestReply === null || counts.latestReply <= walk.latest)
  // A failure stored for the first message waits for a good read of it: judged again once its thread is read whole, it is
  // yielded again under its remembered name.
  const kept = first !== undefined && messageKind(first).kind === "kept" ? first : null
  const judgedAgain = whole && stored && held.failing && kept !== null ? await judgeKept(kept, held, judging) : null
  const again = judgedAgain === null ? {} : take(judgedAgain)
  const firstMemory = memoryOf(parent, {
    ...NOTHING,
    version: parent,
    ...held,
    ...again,
    ...counts,
    reread: !whole,
    ...(end === "unread" && stored ? { failing: true } : {})
  })
  if (end === "unread" && stored) failures.push(messageFailure(place, parent, THREAD_UNREAD))
  // Each remembered reply the walk's `latest` reaches is judged by what the thread showed, once every page was read and the first
  // showed the thread's first message: an answer that cannot be told for this thread's judges nothing gone.
  const judged = end === "listed" && first !== undefined ? Object.keys(known).filter((ts) => ts <= walk.latest) : []
  const missed = judged.filter((ts) => !shown.has(ts))
  return {
    events,
    failures,
    memory: {
      messages: { ...cursor.messages, [parent]: firstMemory },
      threads: Object.keys(replies).length === 0 ? cursor.threads : { ...cursor.threads, [parent]: replies }
    },
    walk: {
      ...walk,
      threads: walk.threads.filter((ts) => ts !== parent),
      missedReplies: missed.length === 0 ? walk.missedReplies : { ...walk.missedReplies, [parent]: missed },
      repliesJudged: walk.repliesJudged + judged.length,
      counts: {
        ...walk.counts,
        threads: walk.counts.threads + 1,
        upserts: walk.counts.upserts + events.length,
        skipped: walk.counts.skipped + skipped
      }
    }
  }
}
