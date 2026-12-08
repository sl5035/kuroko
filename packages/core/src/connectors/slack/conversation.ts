import type { Clock } from "../../platform/clock"
import type { Batch, Cursor, ItemFailure, SourceEvent, SyncWindow } from "../contract"
import { ForbiddenError, SchemaDriftError } from "../errors"
import { readBody } from "../transport"
import { mayRead, visibilityOf, WORKSPACE_URL } from "./check"
import { paced, paceWait, type ErrorMeanings, type Pace, type SlackClient } from "./client"
import { memoryOf, PAGE_SIZE, planWalk, readCursor, remembered, type ConversationCursor, type Walk } from "./cursor"
import { readPage, type PageRead } from "./history"
import type { Place } from "./mapping"
import { askName, createNames } from "./names"
import { conversationInfoSchema, type SlackConversation } from "./schemas"
import { readThread } from "./threads"

// A conversation gone, or closed to the token, ends its stream.
const INFO_MEANINGS: ErrorMeanings = { channel_not_found: "stream_gone", not_in_channel: "stream_gone" }
// What the cursor of a conversation never read holds: its first walk is a backfill, which looks the conversation up.
const NEVER_READ: ConversationCursor = {
  v: 1,
  place: null,
  caughtUp: false,
  walkedAt: null,
  lookedBackAt: null,
  walk: null,
  messages: {},
  threads: {}
}

/** A conversation as a walk looked it up, and the time that walk was planned at. */
type LookedUp = NonNullable<ConversationCursor["place"]>

/** What a read of one conversation asks Slack through, and what the account's options say of it. */
export interface ConversationSeams {
  client: SlackClient
  clock: Clock
  /** Nothing older than this is read, nor anything older than 90 days before the walk that reads it. */
  since: string | null
  /** Whether a direct message, with one person or with several, may be read. */
  directMessages: boolean
  /** The conversation's share of the pace that all the account's conversations keep together. */
  pace: Pace
  /** The messages a page of history or of a thread holds; 200 when omitted. */
  pageSize?: number
}

/**
 * Reads a conversation from its cursor: the walk under way, else the one due at the window's end, a page at a time with the
 * threads each page made due, at the account's pace. A batch is a page with its threads; where the pace asks for a wait, the
 * batch says until when, and the read ends there.
 */
export async function* syncConversation(
  { client, clock, since, directMessages, pace, pageSize = PAGE_SIZE }: ConversationSeams,
  id: string,
  cursor: Cursor | null,
  window: SyncWindow,
  signal: AbortSignal
): AsyncIterable<Batch> {
  let state = readCursor(cursor) ?? NEVER_READ
  // A direct message looked up while the account read them is not read once it reads them no more, whatever walk comes.
  if (!directMessages && state.place?.visibility === "dm") throw new ForbiddenError()
  let walk = planWalk(state, window, since, null)
  if (walk === null) return
  let paceUntil = walk.paceUntil === null ? null : Date.parse(walk.paceUntil)
  let events: SourceEvent[] = []
  let failures: ItemFailure[] = []
  // A page read, or a walk ended, since the last batch: the next page or look-up begins another batch.
  let pending = false

  /** Counts one more request in the pace, as it goes. */
  const countRequest = (): void => {
    paceUntil = paced(paceUntil, clock.now(), pace)
  }

  /** What was read since the last batch, under the cursor as it now stands; `wait` asks that the read is not taken up sooner. */
  function batch(wait?: number): Batch {
    const cursorNow = walk === null ? state : { ...state, walk: { ...walk, paceUntil: isoOf(paceUntil) } }
    const resumeAt = wait === undefined ? {} : { resumeAt: new Date(clock.now() + wait).toISOString() }
    const made = { events, cursor: cursorNow, failures, ...resumeAt }
    events = []
    failures = []
    pending = false
    return made
  }

  while (walk !== null) {
    let { place } = state
    // Every walk but a poll looks the conversation up as it begins: it may have been renamed, made private or shared since.
    if (place === null || (walk.kind !== "poll" && place.at !== walk.plannedAt)) {
      const wait = paceWait(paceUntil, clock.now(), pace)
      if (wait > 0) {
        yield batch(wait)
        return
      }
      if (pending) yield batch()
      place = await lookUp(client, id, { directMessages, at: walk.plannedAt, countRequest }, signal)
      state = placed(state, place)
    }
    const conversation: Place = { id, name: place.name, visibility: place.visibility, workspaceUrl: place.workspaceUrl }
    const names = createNames(client, conversation, signal, countRequest)
    while (!walk.read || walk.threads.length > 0) {
      const wait = paceWait(paceUntil, clock.now(), pace)
      if (wait > 0) {
        yield batch(wait)
        return
      }
      const [parent] = walk.threads
      let read: PageRead
      if (parent === undefined) {
        // The threads a page made due went in its batch, one at a time: the next page begins another.
        if (pending) yield batch()
        countRequest()
        read = await readPage(client, names, conversation, walk, state, signal, pageSize)
        pending = true
      } else read = await readThread(client, names, conversation, walk, parent, state, signal, pageSize, countRequest)
      events.push(...read.events)
      failures.push(...read.failures)
      state = { ...state, ...read.memory }
      walk = read.walk
    }
    state = ended(state, walk)
    // A walk planned before this run's window is followed at once by the next, which goes on at the pace the two share.
    walk = walk.plannedAt < window.end ? planWalk(state, window, since, isoOf(paceUntil)) : null
    pending = true
  }
  yield batch()
}

/**
 * Asks Slack what a conversation is as a walk begins: the workspace's address its links open at, who may read it, and its
 * name, each request counted as it goes. One shared with another company, and a direct message the account does not read,
 * are refused.
 */
async function lookUp(
  client: SlackClient,
  id: string,
  { directMessages, at, countRequest }: { directMessages: boolean; at: string; countRequest: () => void },
  signal: AbortSignal
): Promise<LookedUp> {
  countRequest()
  const { body } = await client.authTest(signal)
  if (!WORKSPACE_URL.test(body.url)) throw new SchemaDriftError("url")
  countRequest()
  const { reply } = await client.get("conversations.info", { channel: id }, INFO_MEANINGS, signal)
  const { channel } = readBody(reply, conversationInfoSchema)
  if (!mayRead(channel, directMessages)) throw new ForbiddenError()
  const name = await nameOf(client, channel, countRequest, signal)
  return { name, visibility: visibilityOf(channel), workspaceUrl: body.url, at }
}

/** A channel's name, the other person's for a direct message, and none for a direct message among several. */
async function nameOf(
  client: SlackClient,
  { name, is_im, is_mpim, user }: SlackConversation,
  countRequest: () => void,
  signal: AbortSignal
): Promise<string | null> {
  if (is_mpim) return null
  if (!is_im) return name ?? null
  if (user === undefined) return null
  countRequest()
  return askName(client, user, signal)
}

/**
 * The cursor with the conversation as it was looked up. Where it is seen otherwise than before, each remembered thread is read
 * again, so that its replies are stored again marked as the conversation now is.
 */
function placed(state: ConversationCursor, place: LookedUp): ConversationCursor {
  if (state.place === null || state.place.visibility === place.visibility) return { ...state, place }
  const messages = Object.fromEntries(
    Object.entries(state.messages).map(([ts, kept]) => {
      const memory = remembered(state, ts)
      return [ts, memory === null || memory.replies === 0 ? kept : memoryOf(ts, { ...memory, reread: true })]
    })
  )
  return { ...state, place, messages }
}

/** The cursor once a walk has read its range: nothing read after it is a backfill, and the next walk is planned from its time. */
function ended(state: ConversationCursor, walk: Walk): ConversationCursor {
  // A backfill reaches as far back as a look-back, however near `since` kept either: else every walk after it would look back.
  const lookedBackAt = walk.kind === "poll" ? state.lookedBackAt : walk.plannedAt
  return { ...state, caughtUp: true, walkedAt: walk.plannedAt, lookedBackAt, walk: null }
}

/** A time in epoch milliseconds in the form every time has; none for none. */
function isoOf(ms: number | null): string | null {
  return ms === null ? null : new Date(ms).toISOString()
}
