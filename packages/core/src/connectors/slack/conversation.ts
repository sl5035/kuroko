import type { Clock } from "../../platform/clock"
import { KurokoError } from "../../platform/errors"
import type { Logger } from "../../platform/logger"
import type { Batch, Cursor, ItemFailure, SourceEvent, SyncWindow } from "../contract"
import { ForbiddenError, SchemaDriftError } from "../errors"
import { readBody, serverDate, type Reply } from "../transport"
import { mayRead, visibilityOf, WORKSPACE_URL } from "./check"
import { paced, paceWait, type ErrorMeanings, type Pace, type SlackClient } from "./client"
import {
  forget,
  memoryOf,
  PAGE_SIZE,
  planWalk,
  readCursor,
  remembered,
  rememberedReply,
  replyMemoryOf,
  walkProgress,
  type ConversationCursor,
  type RememberedReply,
  type Walk
} from "./cursor"
import { messageFailure, readPage, viaOf, type PageRead } from "./history"
import { tombstoneEvent, tsTime, type Place } from "./mapping"
import { askName, createNames } from "./names"
import { conversationInfoSchema, type SlackConversation } from "./schemas"
import { readThread } from "./threads"

const SCOPE = "slack"
// A conversation gone, or closed to the token, ends its stream.
const INFO_MEANINGS: ErrorMeanings = { channel_not_found: "stream_gone", not_in_channel: "stream_gone" }
// A walk that misses more than BRAKE_ITEMS items, and more than one in BRAKE_SHARE of those it judged, deletes none of them yet:
// an incident that answers with too little would otherwise erase for good what is still there.
const BRAKE_ITEMS = 20
const BRAKE_SHARE = 5
// A walk this long or more after the first that missed an item deletes it if it misses it too, however much else is missing.
const HELD_MS = 86_400_000
// Why a stored message the brake holds back is a failure: no read finds it, and nothing of it is erased yet.
const MISSING = "missing"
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

/** What a walk's end did with what it no longer found: the cursor after it, what it yields, and how many it deleted and held. */
interface Absence {
  cursor: ConversationCursor
  events: SourceEvent[]
  failures: ItemFailure[]
  deletions: number
  held: number
}

/** What a read of one conversation asks Slack through, and what the account's options say of it. */
export interface ConversationSeams {
  client: SlackClient
  clock: Clock
  /** Where each walk's end is told, in counts alone. */
  logger: Logger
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
 * Reads a conversation from its cursor (the walk under way, else the one due at the window's end) in batches of a page, or of its newest
 * messages up to one whose names would wait, and their threads; a wait the pace asks for ends the read with a batch that says until when.
 */
export async function* syncConversation(
  { client: slack, clock, logger, since, directMessages, pace, pageSize = PAGE_SIZE }: ConversationSeams,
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
  // What a walk's end deletes is timed by Slack's own clock: the date of the reply to the walk's last request.
  let lastReply: Reply | null = null
  const client = keepingReplies(slack, (reply) => {
    lastReply = reply
  })

  /** Counts one more request in the pace, as it goes. */
  const countRequest = (): void => {
    paceUntil = paced(paceUntil, clock.now(), pace)
  }

  /** Whether the last of `more` requests sent one after another now would wait for the pace. */
  const wouldWait = (more: number): boolean => {
    const now = clock.now()
    let owed = paceUntil
    for (let sent = 1; sent < more; sent += 1) owed = paced(owed, now, pace)
    return paceWait(owed, now, pace) > 0
  }

  /** When Slack sent its reply to the last request: a walk ends in the run that sent its last request. */
  const lastSent = (): string => {
    if (lastReply === null) throw new KurokoError("a walk ended in a run that sent none of its requests")
    return serverDate(lastReply)
  }

  /** What was read since the last batch, under the cursor as it now stands; `wait` asks that the read is not taken up sooner. */
  function batch(wait?: number): Batch {
    const cursorNow = walk === null ? state : { ...state, walk: { ...walk, paceUntil: isoOf(paceUntil) } }
    const resumeAt = wait === undefined ? {} : { resumeAt: new Date(clock.now() + wait).toISOString() }
    const progress = walkProgress(cursorNow)
    const made = { events, cursor: cursorNow, failures, ...resumeAt, ...(progress === undefined ? {} : { progress }) }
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
    const names = createNames(client, conversation, signal, countRequest, wouldWait, walk.names)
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
      walk = { ...read.walk, names: names.held() }
    }
    const end = judgeAbsence(state, walk, conversation, lastSent)
    events.push(...end.events)
    failures.push(...end.failures)
    state = ended(end.cursor, walk)
    const { kind, counts, whole } = walk
    logger.info(SCOPE, "walk_ended", { kind, ...counts, deletions: end.deletions, held: end.held, whole })
    // A walk planned before this run's window is followed at once by the next, which goes on at the pace the two share.
    walk = walk.plannedAt < window.end ? planWalk(state, window, since, isoOf(paceUntil)) : null
    pending = true
  }
  yield batch()
}

/**
 * Asks Slack, counting each request, what a conversation is as a walk begins: its name, who may read it, and the workspace's address
 * its links open at; it refuses one shared with another company, and a direct message the account does not read.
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

/**
 * What a walk that read its range whole no longer finds there, the first messages with every reply of theirs and the replies their
 * threads no longer show: each is deleted, unless the brake holds it back, as a failure where it was stored.
 */
function judgeAbsence(state: ConversationCursor, walk: Walk, place: Place, sentAt: () => string): Absence {
  const unchanged = { cursor: state, events: [], failures: [], deletions: 0, held: 0 }
  if (!walk.whole) return unchanged
  const seen = new Set(walk.seen)
  const judged = Object.keys(state.messages).filter((ts) => ts > walk.oldest && ts < walk.latest)
  const gone = judged.filter((ts) => !seen.has(ts))
  // History shows a first message as long as a reply of it is left, a deleted one as its placeholder: one it no longer shows
  // went with its whole thread.
  const repliesOfGone = gone.flatMap((parent) => Object.keys(state.threads[parent] ?? {}).map((ts) => ({ parent, ts })))
  const unshown = Object.entries(walk.missedReplies).flatMap(([parent, replies]) => replies.map((ts) => ({ parent, ts })))
  const missing = gone.length + repliesOfGone.length + unshown.length
  if (missing === 0) return unchanged
  const braked = missing > BRAKE_ITEMS && missing * BRAKE_SHARE > judged.length + repliesOfGone.length + walk.repliesJudged
  const latest = Date.parse(tsTime(walk.latest))
  const holds = ({ missingSince }: RememberedReply): boolean =>
    braked && (missingSince === null || latest - Date.parse(tsTime(missingSince)) < HELD_MS)

  const firsts = gone.flatMap((ts) => {
    const memory = remembered(state, ts)
    return memory === null ? [] : [{ ts, memory, held: holds(memory) }]
  })
  const deleted = new Set(firsts.filter(({ held }) => !held).map(({ ts }) => ts))
  const replies = [...repliesOfGone, ...unshown].flatMap(({ parent, ts }) => {
    const memory = rememberedReply(state, parent, ts)
    // A reply goes with its first message: once that is deleted, nothing of its thread is held.
    return memory === null ? [] : [{ parent, ts, memory, held: holds(memory) && !deleted.has(parent) }]
  })
  for (const { ts, held } of replies) if (!held) deleted.add(ts)
  const missed = [...firsts, ...replies]
  // Of a message never stored, one left out or one whose deletion was yielded already, memory alone goes.
  const deletions = missed.filter(({ memory, held }) => !held && memory.hash !== null)
  const timed = deletions.length === 0 ? null : { at: sentAt(), via: viaOf(walk) }

  /** How memory marks an item held back: a stored one as failing, and each with the latest of the first walk that missed it. */
  const marks = ({ hash, failing, missingSince }: RememberedReply): Pick<RememberedReply, "failing" | "missingSince"> => ({
    failing: failing || hash !== null,
    missingSince: missingSince ?? walk.latest
  })
  const messages = { ...state.messages }
  for (const { ts, memory, held } of firsts) if (held) messages[ts] = memoryOf(ts, { ...memory, ...marks(memory) })
  const threads = { ...state.threads }
  for (const { parent, ts, memory, held } of replies) {
    if (!held) continue
    threads[parent] = { ...threads[parent], [ts]: replyMemoryOf(ts, { ...memory, ...marks(memory) }) }
    // Its thread is read again where its first message is next met: there the reply is found, or missed once more.
    const parentMemory = remembered({ ...state, messages }, parent)
    if (parentMemory !== null) messages[parent] = memoryOf(parent, { ...parentMemory, reread: true })
  }
  // What is deleted leaves memory, a first message with its thread, and a thread left with no reply goes too.
  const keptMessages = Object.fromEntries(Object.entries(messages).filter(([ts]) => !deleted.has(ts)))
  const keptThreads: ConversationCursor["threads"] = {}
  for (const [parent, thread] of Object.entries(threads)) {
    const left = Object.entries(thread).filter(([ts]) => !deleted.has(ts))
    if (left.length > 0) keptThreads[parent] = Object.fromEntries(left)
  }
  return {
    cursor: { ...state, messages: keptMessages, threads: keptThreads },
    events: timed === null ? [] : deletions.map(({ ts }) => tombstoneEvent(place, ts, timed)),
    failures: missed.filter(({ memory, held }) => held && memory.hash !== null).map(({ ts }) => messageFailure(place, ts, MISSING)),
    deletions: deletions.length,
    held: missed.filter(({ held }) => held).length
  }
}

/**
 * The cursor once a walk has read its range: nothing read after it is a backfill, the next walk is planned from its time, and
 * memory keeps only what a look-back from that time reaches.
 */
function ended(state: ConversationCursor, walk: Walk): ConversationCursor {
  // A backfill reaches as far back as a look-back, however near `since` kept either: else every walk after it would look back.
  const lookedBackAt = walk.kind === "poll" ? state.lookedBackAt : walk.plannedAt
  return forget({ ...state, caughtUp: true, walkedAt: walk.plannedAt, lookedBackAt, walk: null }, walk.plannedAt)
}

/** The client, handing `keep` the reply to each GET Slack answered: every request of a walk after its look-up is one. */
function keepingReplies(client: SlackClient, keep: (reply: Reply) => void): SlackClient {
  return {
    async get(method, query, meanings, signal) {
      const answered = await client.get(method, query, meanings, signal)
      keep(answered.reply)
      return answered
    },
    authTest: (signal) => client.authTest(signal)
  }
}

/** A time in epoch milliseconds in the form every time has; none for none. */
function isoOf(ms: number | null): string | null {
  return ms === null ? null : new Date(ms).toISOString()
}
