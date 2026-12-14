import { describe, expect, test } from "vitest"
import { cursorSchema, type Batch, type Connector, type Cursor, type ItemFailure, type SourceEvent } from "../../../src/connectors/contract"
import { conversationPace } from "../../../src/connectors/slack/client"
import { syncConversation, type ConversationSeams } from "../../../src/connectors/slack/conversation"
import { readCursor, type ConversationCursor, type Walk } from "../../../src/connectors/slack/cursor"
import { contentHash, messageEvent, tombstoneEvent, type Place } from "../../../src/connectors/slack/mapping"
import type { SlackMessage } from "../../../src/connectors/slack/schemas"
import type { Names } from "../../../src/connectors/slack/text"
import { syncStream } from "../../../src/ingest/sync"
import { listFailures, readStream } from "../../../src/store"
import type { RecordedExchange, RecordedResponse, TestPlatform } from "../../../src/testing/index"
import { ACCOUNT, NOTHING_TO_CHECK, openBench, storedEvents } from "../../ingest/support"
import { authTest, clientOf, get, json, NEVER, platformOn, wordOf } from "./scripted"

// Slack's replies here are written from its reference as it stood on 2026-12-06, not recorded, each with the `date` an HTTP reply
// carries. Made up: Maya Okafor and Theo Brandt of the workspace at tallybrook.slack.com, and its private channel `ledger`.

/** The window's end of a run that starts where every test's clock stands, and 5,000 ms before it, where its walks stop. */
const END = "2024-12-06T12:00:00.000Z"
const TOP = "1733486395.000000"
/** How far back the poll planned at END reaches: 72 hours. */
const POLL_OLDEST = "1733227200.000000"
/** A poll planned a minute before END: when, and its bounds. */
const A_MINUTE_BEFORE = "2024-12-06T11:59:00.000Z"
const POLL_OLDEST_A_MINUTE_BEFORE = "1733227140.000000"
const TOP_A_MINUTE_BEFORE = "1733486335.000000"
/** The bounds of the backfill planned at END, and of the polls planned two and four minutes on. */
const BACKFILL_OLDEST = "1725710400.000000"
const TWO_MINUTES_ON = { oldest: "1733227320.000000", latest: "1733486515.000000" }
const FOUR_MINUTES_ON = { oldest: "1733227440.000000", latest: "1733486635.000000" }

const WORKSPACE = "https://tallybrook.slack.com/"
const MAYA = "U0123ABCD"
const THEO = "W0456EFGH"
const LEDGER: Place = { id: "C0123ABCD", name: "ledger", visibility: "private", workspaceUrl: WORKSPACE }
const PEOPLE = new Map([
  [MAYA, "Maya Okafor"],
  [THEO, "Theo Brandt"]
])
/** The names a read finds, for the events a test expects. */
const NAMES: Names = { user: (id) => PEOPLE.get(id) ?? null, conversation: (id) => (id === LEDGER.id ? "ledger" : null) }
/** What users.info answers of Maya, and of Theo. */
const MAYA_INFO = { ok: true, user: { id: MAYA, name: "mokafor", profile: { real_name: "Maya Okafor", display_name: "Maya Okafor" } } }
const THEO_INFO = { ok: true, user: { id: THEO, name: "tbrandt", profile: { real_name: "Theo Brandt", display_name: "" } } }
/** What auth.test answers for Maya's token, and conversations.info of `ledger`. */
const ME = { ok: true, url: WORKSPACE, team: "Tallybrook", user: "mokafor", team_id: "T0123ABCD", user_id: MAYA }
const LEDGER_INFO = {
  ok: true,
  channel: { id: LEDGER.id, name: "ledger", is_channel: true, is_im: false, is_mpim: false, is_private: true, is_archived: false }
}

/** When Slack sent the reply to a walk's last request, as its `date` says, and that time as every time is written. */
const SENT = { date: "Fri, 06 Dec 2024 11:59:58 GMT" }
const SENT_AT = "2024-12-06T11:59:58.000Z"

/** The ts of the first message `index` of `ledger`: a minute apart from a day before END, inside the 72 hours a poll reads. */
function firstTs(index: number): string {
  return `${1733400000 + index * 60}.000100`
}

/** The ts of a first message `index` remembered from before a poll's 72 hours: a minute apart from four days before END. */
function olderTs(index: number): string {
  return `${1733140800 + index * 60}.000100`
}

/** The first message `index`, written by Maya and Theo in turn. */
function first(index: number, members: Partial<SlackMessage> = {}): SlackMessage {
  return { ts: firstTs(index), user: index % 2 === 0 ? MAYA : THEO, text: `Ledger note ${index}: the export moves to one.`, ...members }
}

/** The ts of the reply `number` in the thread of the first message `index`, a second apart after it. */
function replyTs(index: number, number: number): string {
  return `${1733400000 + index * 60 + number}.000200`
}

/** The reply `number` in the thread of the first message `index`, by Theo. */
function reply(index: number, number: number): SlackMessage {
  return { ts: replyTs(index, number), user: THEO, text: `Reply ${number}: finance is told.`, thread_ts: firstTs(index) }
}

/** What memory holds of a message stored as it is sent. */
function storedAs(sent: SlackMessage): { hash: string } {
  return { hash: contentHash(sent, LEDGER.visibility) }
}

/** What memory holds of the replies `1` to `count` of the first message `index`, each stored as it is sent. */
function repliesOf(index: number, count: number): Record<string, { hash: string }> {
  return Object.fromEntries(Array.from({ length: count }, (_, number) => [replyTs(index, number + 1), storedAs(reply(index, number + 1))]))
}

/** What the walks of `ledger` left two minutes before END, remembering what is given: at END a poll is due, which looks nothing up. */
function polled(messages: ConversationCursor["messages"], threads: ConversationCursor["threads"] = {}): ConversationCursor {
  return {
    v: 1,
    place: { name: "ledger", visibility: "private", workspaceUrl: WORKSPACE, at: "2024-12-06T11:00:00.000Z" },
    caughtUp: true,
    walkedAt: "2024-12-06T11:58:00.000Z",
    lookedBackAt: "2024-12-06T11:00:00.000Z",
    walk: null,
    messages,
    threads
  }
}

/** A poll planned a minute before END that read one page, of the first message 2 alone. */
function pollUnderWay(): Walk {
  return {
    kind: "poll",
    oldest: POLL_OLDEST_A_MINUTE_BEFORE,
    latest: TOP_A_MINUTE_BEFORE,
    plannedAt: A_MINUTE_BEFORE,
    next: firstTs(2),
    pageCursor: null,
    read: false,
    whole: true,
    threads: [],
    seen: [firstTs(2)],
    missedReplies: {},
    repliesJudged: 0,
    paceUntil: null,
    counts: { pages: 1, threads: 0, upserts: 0, skipped: 0 },
    names: {}
  }
}

/** The address of a page of `ledger`'s history after `/api/`, asked between a walk's bounds. */
function historyAt(oldest: string, latest: string): string {
  return `conversations.history?channel=${LEDGER.id}&limit=200&oldest=${oldest}&latest=${latest}&inclusive=false`
}

/** The address of the first page of a thread of `ledger` after `/api/`, asked up to a walk's latest, TOP unless said otherwise. */
function threadAt(parent: string, latest = TOP): string {
  return `conversations.replies?channel=${LEDGER.id}&ts=${parent}&limit=200&latest=${latest}&inclusive=true`
}

/** The page of history the poll planned at END asks for. */
const POLL_PAGE = historyAt(POLL_OLDEST, TOP)

/** A page as Slack writes one, of history or of a thread, sent at SENT unless `headers` say otherwise. */
function page(messages: unknown[], { hasMore = false, headers = SENT }: { hasMore?: boolean; headers?: Record<string, string> } = {}) {
  return json({ ok: true, messages, has_more: hasMore, response_metadata: { next_cursor: "" } }, 200, headers)
}

/** users.info of one person, and Slack's answer. */
function info(id: string, response: RecordedResponse): RecordedExchange {
  return get(`users.info?user=${id}`, response)
}

/** The deletion a walk's end yields of a message, timed by the date of the reply to the walk's last request. */
function deletion(ts: string): SourceEvent {
  return tombstoneEvent(LEDGER, ts, { at: SENT_AT, via: "poll" })
}

/** The failure of a stored message the brake holds back. */
function missing(ts: string): ItemFailure {
  return { source: "slack", kind: "message", objectId: `${LEDGER.id}:${ts}`, reason: "missing" }
}

/** The upsert a poll yields of a message under its ts. */
function upsertOf(sent: SlackMessage): SourceEvent {
  return messageEvent(LEDGER, sent, { version: sent.ts, names: NAMES, via: "poll" })
}

/** Events or failures in the order of the ids they name, for a comparison that their order in a batch does not decide. */
function byId<T extends { objectId: string }>(items: readonly T[]): T[] {
  return [...items].sort((a, b) => (a.objectId < b.objectId ? -1 : 1))
}

interface Run {
  batches: Batch[]
  failure: unknown
}

/** The seams a read of `ledger` is handed: the account's one conversation, its pace, and no direct message. */
function seamsOf(platform: TestPlatform): ConversationSeams {
  return {
    client: clientOf(platform),
    clock: platform.clock,
    logger: platform.logger,
    since: null,
    directMessages: false,
    pace: conversationPace(1)
  }
}

/** One run of `ledger` from `cursor` as the store hands it back, up to the window that ends where the clock stands. */
async function run(platform: TestPlatform, cursor: Cursor | null): Promise<Run> {
  const window = { end: new Date(platform.clock.now()).toISOString() }
  const handedBack = cursor === null ? null : cursorSchema.parse(JSON.parse(JSON.stringify(cursor)))
  const batches: Batch[] = []
  try {
    for await (const batch of syncConversation(seamsOf(platform), LEDGER.id, handedBack, window, NEVER)) batches.push(batch)
    return { batches, failure: undefined }
  } catch (err) {
    return { batches, failure: err }
  }
}

/** The cursor of a run's last batch, as the connector writes it. */
function lastCursor({ batches }: Run): Cursor {
  const batch = batches.at(-1)
  if (batch === undefined) throw new Error("the run yielded no batch")
  return batch.cursor
}

/** The cursor of a run's last batch, as the connector reads it back. */
function memoryAfter(ran: Run): ConversationCursor {
  const cursor = readCursor(lastCursor(ran))
  if (cursor === undefined) throw new Error("the run's last cursor is not a conversation's")
  return cursor
}

/** Every event the run yielded, and every failure, in their order. */
function eventsOf({ batches }: Run): SourceEvent[] {
  return batches.flatMap(({ events }) => events)
}

function failuresOf({ batches }: Run): ItemFailure[] {
  return batches.flatMap(({ failures }) => failures)
}

/** What the walks that ended on the platform logged, in their order. */
function walksEnded(platform: TestPlatform): unknown[] {
  return platform.logger.records.filter(({ event }) => event === "walk_ended").map(({ level, scope, fields }) => ({ level, scope, fields }))
}

interface Scenario {
  cursor: ConversationCursor
  exchanges: RecordedExchange[]
  /** The newest of the first messages memory holds: history shows it, and its thread when memory holds replies of it unshown. */
  newest: number
  /** Every message memory holds that the poll does not find, and those of them that were stored. */
  missed: string[]
  stored: string[]
}

/**
 * A poll at END whose memory holds `firsts` first messages (the second oldest a bot's left out, the third a deletion yielded, the rest
 * stored), the oldest `gone` not in history, `repliesOfGone` replies of the oldest, and `repliesUnshown` gone from the newest's thread.
 */
function scenario({
  firsts,
  gone,
  repliesOfGone = 0,
  repliesUnshown = 0,
  older = 0
}: {
  firsts: number
  gone: number
  repliesOfGone?: number
  repliesUnshown?: number
  /** Stored first messages remembered from before the poll's 72 hours, which it does not judge. */
  older?: number
}): Scenario {
  const newest = firsts - 1
  const newestFirst = Array.from({ length: firsts }, (_, place) => newest - place)
  const memoryOf = (index: number): ConversationCursor["messages"][string] => {
    if (index === 1) return { version: "left" }
    if (index === 2) return { version: "deleted" }
    const replies = index === 0 ? repliesOfGone : index === newest ? repliesUnshown : 0
    return replies === 0 ? storedAs(first(index)) : { ...storedAs(first(index)), replies, latestReply: replyTs(index, replies) }
  }
  const threads = {
    ...(repliesOfGone === 0 ? {} : { [firstTs(0)]: repliesOf(0, repliesOfGone) }),
    ...(repliesUnshown === 0 ? {} : { [firstTs(newest)]: repliesOf(newest, repliesUnshown) })
  }
  const shown = newestFirst.filter((index) => index >= gone).map((index) => first(index))
  // The newest's replies were deleted: history shows it with no count, so its thread is read, and shows it alone.
  const thread = repliesUnshown === 0 ? [] : [get(threadAt(firstTs(newest)), page([first(newest)]))]
  const replyTimes = (index: number, count: number): string[] => Array.from({ length: count }, (_, number) => replyTs(index, number + 1))
  const missed = [
    ...newestFirst.filter((index) => index < gone).map(firstTs),
    ...replyTimes(0, repliesOfGone),
    ...replyTimes(newest, repliesUnshown)
  ]
  const olderMemory = Array.from({ length: older }, (_, index) => [olderTs(index), storedAs(first(index, { ts: olderTs(index) }))])
  return {
    cursor: polled(
      { ...Object.fromEntries(newestFirst.map((index) => [firstTs(index), memoryOf(index)])), ...Object.fromEntries(olderMemory) },
      threads
    ),
    exchanges: [get(POLL_PAGE, page(shown)), ...thread],
    newest,
    missed,
    stored: missed.filter((ts) => ts !== firstTs(1) && ts !== firstTs(2))
  }
}

/** The brake's numbers, each case with how many it misses of how many it judges. */
const DELETED_CASES = [
  { name: "20 missing of 20 judged", firsts: 20, gone: 20 },
  { name: "21 missing of 105 judged, exactly a fifth", firsts: 105, gone: 21 },
  { name: "15 first messages and 6 replies missing of 105 judged", firsts: 99, gone: 15, repliesOfGone: 3, repliesUnshown: 3 }
]
const HELD_CASES = [
  { name: "21 missing of 104 judged", firsts: 104, gone: 21 },
  { name: "15 first messages and 6 replies missing of 104 judged", firsts: 98, gone: 15, repliesOfGone: 3, repliesUnshown: 3 },
  // A fifth of all memory holds would let these 21 go: the share is of what the walk judged.
  { name: "21 missing of 21 judged, with 100 more remembered from before the poll's 72 hours", firsts: 21, gone: 21, older: 100 }
]

describe("the end of a walk of a Slack conversation", () => {
  test("deletes a first message a whole walk no longer finds in its range, timed by the date of the reply to its last request", async () => {
    // The newest is read again for its mark after the page: the page was sent a second before its thread.
    const threaded = first(2, { thread_ts: firstTs(2), reply_count: 1, latest_reply: replyTs(2, 1) })
    const cursor = polled(
      {
        [firstTs(2)]: { ...storedAs(threaded), replies: 1, latestReply: replyTs(2, 1), reread: true },
        [firstTs(1)]: storedAs(first(1)),
        [firstTs(0)]: storedAs(first(0))
      },
      { [firstTs(2)]: repliesOf(2, 1) }
    )
    const platform = platformOn([
      get(POLL_PAGE, page([threaded, first(1)], { headers: { date: "Fri, 06 Dec 2024 11:59:57 GMT" } })),
      get(threadAt(firstTs(2)), page([threaded, reply(2, 1)]))
    ])

    const ran = await run(platform, cursor)

    expect(ran.failure).toBeUndefined()
    platform.http.assertAllUsed()
    expect(ran.batches.map(({ events, failures }) => ({ events, failures }))).toStrictEqual([
      { events: [deletion(firstTs(0))], failures: [] }
    ])
    // Its hash leaves memory in the batch that stores its deletion.
    expect(memoryAfter(ran).messages).toStrictEqual({
      [firstTs(2)]: { ...storedAs(threaded), replies: 1, latestReply: replyTs(2, 1) },
      [firstTs(1)]: storedAs(first(1))
    })
  })

  test("yields what a walk planned before its window deletes in the batch of its last request, before the next walk's page", async () => {
    const remembering = { [firstTs(2)]: storedAs(first(2)), [firstTs(1)]: storedAs(first(1)), [firstTs(0)]: storedAs(first(0)) }
    const cursor = { ...polled(remembering), walk: pollUnderWay() }
    const platform = platformOn([
      get(historyAt(POLL_OLDEST_A_MINUTE_BEFORE, firstTs(2)), page([first(1)])),
      get(POLL_PAGE, page([first(2), first(1)]))
    ])

    const ran = await run(platform, cursor)

    expect(ran.failure).toBeUndefined()
    platform.http.assertAllUsed()
    expect(ran.batches.map(({ events }) => events)).toStrictEqual([[deletion(firstTs(0))], []])
    expect(ran.batches[0]?.cursor).toMatchObject({ walkedAt: A_MINUTE_BEFORE, walk: { plannedAt: END, next: null } })
  })

  test("judges a first message only inside its range: one at either bound or before it is kept, one a microsecond inside is not", async () => {
    const remembering = ["1733486395.000000", "1733486394.999999", "1733227200.000001", "1733227200.000000", "1733140800.000100"]
    const notes = remembering.map((ts) => ({ ts, user: MAYA, text: "The backup window moved." }))
    const platform = platformOn([get(POLL_PAGE, page([]))])

    const ran = await run(platform, polled(Object.fromEntries(notes.map((note) => [note.ts, storedAs(note)]))))

    expect(ran.failure).toBeUndefined()
    // TOP and POLL_OLDEST are the poll's own bounds, which Slack's history leaves out; the last is four days old.
    expect(eventsOf(ran)).toStrictEqual([deletion("1733486394.999999"), deletion("1733227200.000001")])
    expect(Object.keys(memoryAfter(ran).messages)).toEqual(["1733486395.000000", "1733227200.000000", "1733140800.000100"])
  })

  test("judges nothing at the end of a walk that could not read its whole range", async () => {
    const cursor = polled({ [firstTs(1)]: storedAs(first(1)), [firstTs(0)]: storedAs(first(0)) })
    // A page that says more follow and gives no cursor to them: the walk is read, and not whole.
    const platform = platformOn([get(POLL_PAGE, page([], { hasMore: true }))])

    const ran = await run(platform, cursor)

    expect(ran.failure).toBeUndefined()
    expect(eventsOf(ran)).toEqual([])
    expect(failuresOf(ran)).toEqual([])
    expect(memoryAfter(ran).messages).toStrictEqual(cursor.messages)
    expect(walksEnded(platform)).toEqual([
      {
        level: "info",
        scope: "slack",
        fields: { kind: "poll", pages: 1, threads: 0, upserts: 0, skipped: 0, deletions: 0, held: 0, whole: false }
      }
    ])
  })

  test.each(DELETED_CASES)(
    "deletes each stored item it misses where no more than 20 or no more than a fifth are missing: $name",
    async (sizes) => {
      const { cursor, exchanges, newest, missed, stored } = scenario(sizes)
      const platform = platformOn(exchanges)

      const ran = await run(platform, cursor)

      expect(ran.failure).toBeUndefined()
      platform.http.assertAllUsed()
      expect(byId(eventsOf(ran))).toStrictEqual(byId(stored.map(deletion)))
      expect(failuresOf(ran)).toEqual([])
      // What is deleted leaves memory, a first message with its thread; a bot's post and a deletion already yielded too.
      const { messages, threads } = memoryAfter(ran)
      expect(Object.keys(messages)).toEqual(Object.keys(cursor.messages).filter((ts) => !missed.includes(ts)))
      expect(Object.values(messages).every(({ failing, missingSince }) => failing === undefined && missingSince === undefined)).toBe(true)
      if (sizes.gone < sizes.firsts) expect(messages[firstTs(newest)]).toStrictEqual(storedAs(first(newest)))
      expect(threads).toStrictEqual({})
      expect(walksEnded(platform)).toMatchObject([{ fields: { deletions: stored.length, held: 0, whole: true } }])
    }
  )

  test.each(HELD_CASES)(
    "holds back each item it misses where more than 20 and more than a fifth are missing, erasing nothing: $name",
    async (sizes) => {
      const { cursor, exchanges, newest, missed, stored } = scenario(sizes)
      const withReplies = (sizes.repliesOfGone ?? 0) > 0
      const platform = platformOn(exchanges)

      const ran = await run(platform, cursor)

      expect(ran.failure).toBeUndefined()
      platform.http.assertAllUsed()
      expect(eventsOf(ran)).toEqual([])
      // Each that was stored is a failure: a bot's post left out and a deletion yielded already are not.
      expect(byId(failuresOf(ran))).toStrictEqual(byId(stored.map(missing)))
      // Each keeps its memory and is marked; a held reply marks its first message, whose thread is read where it is next met.
      const { messages, threads } = memoryAfter(ran)
      const markedFirsts = Object.entries(cursor.messages).map(([ts, before]) => {
        if (ts === firstTs(newest) && withReplies) return [ts, { ...storedAs(first(newest)), reread: true }]
        if (!missed.includes(ts)) return [ts, before]
        const marks = { ...(before.hash === undefined ? {} : { failing: true }), missingSince: TOP }
        return [ts, { ...before, ...marks, ...(ts === firstTs(0) && withReplies ? { reread: true } : {}) }]
      })
      expect(messages).toStrictEqual(Object.fromEntries(markedFirsts))
      expect(messages[firstTs(1)]).toStrictEqual({ version: "left", missingSince: TOP })
      expect(messages[firstTs(2)]).toStrictEqual({ version: "deleted", missingSince: TOP })
      const markedReplies = (index: number): Record<string, unknown> =>
        Object.fromEntries(Object.entries(repliesOf(index, 3)).map(([ts, kept]) => [ts, { ...kept, failing: true, missingSince: TOP }]))
      expect(threads).toStrictEqual(withReplies ? { [firstTs(0)]: markedReplies(0), [firstTs(newest)]: markedReplies(newest) } : {})
      if (withReplies) {
        // Written as the cursor's schema orders a memory's members, so that a run cut short and one that ran through store the same.
        const written = { ...storedAs(first(0)), replies: 3, latestReply: replyTs(0, 3), reread: true, failing: true, missingSince: TOP }
        expect(JSON.stringify(lastCursor(ran))).toContain(`"${firstTs(0)}":${JSON.stringify(written)}`)
      }
      expect(walksEnded(platform)).toMatchObject([{ fields: { deletions: 0, held: missed.length, whole: true } }])
    }
  )

  test("deletes a first message gone with its three remembered replies by four tombstones, its thread leaving memory with it", async () => {
    const cursor = polled(
      { [firstTs(1)]: storedAs(first(1)), [firstTs(0)]: { ...storedAs(first(0)), replies: 3, latestReply: replyTs(0, 3) } },
      { [firstTs(0)]: repliesOf(0, 3) }
    )
    const platform = platformOn([get(POLL_PAGE, page([first(1)]))])

    const ran = await run(platform, cursor)

    expect(ran.failure).toBeUndefined()
    expect(eventsOf(ran)).toStrictEqual([firstTs(0), replyTs(0, 1), replyTs(0, 2), replyTs(0, 3)].map(deletion))
    expect(memoryAfter(ran).messages).toStrictEqual({ [firstTs(1)]: storedAs(first(1)) })
    expect(memoryAfter(ran).threads).toStrictEqual({})
  })

  test("deletes a stored first message a walk saw left out, as one its admins redacted, once a later walk no longer finds it", async () => {
    // As Slack's reference of the subtype shows a message whose content the workspace's admins redacted.
    const redacted = {
      type: "message",
      subtype: "ekm_access_denied",
      ts: firstTs(0),
      text: "Your admins have suspended everyone's access to this content.",
      user: MAYA
    }
    const platform = platformOn([
      get(POLL_PAGE, page([first(1), redacted])),
      get(historyAt(TWO_MINUTES_ON.oldest, TWO_MINUTES_ON.latest), page([first(1)]))
    ])

    const shownLeft = await run(platform, polled({ [firstTs(1)]: storedAs(first(1)), [firstTs(0)]: storedAs(first(0)) }))
    platform.clock.advance(120_000)
    const gone = await run(platform, lastCursor(shownLeft))

    platform.http.assertAllUsed()
    expect(eventsOf(shownLeft)).toEqual([])
    expect(memoryAfter(shownLeft).messages[firstTs(0)]).toStrictEqual(storedAs(first(0)))
    expect(eventsOf(gone)).toStrictEqual([deletion(firstTs(0))])
    expect(memoryAfter(gone).messages).toStrictEqual({ [firstTs(1)]: storedAs(first(1)) })
  })

  test("deletes the last reply of a deleted first message's placeholder gone with it, and yields no second deletion of the first", async () => {
    const cursor = polled(
      { [firstTs(1)]: storedAs(first(1)), [firstTs(0)]: { version: "deleted", replies: 1, latestReply: replyTs(0, 1) } },
      { [firstTs(0)]: repliesOf(0, 1) }
    )
    const platform = platformOn([get(POLL_PAGE, page([first(1)]))])

    const ran = await run(platform, cursor)

    expect(ran.failure).toBeUndefined()
    expect(eventsOf(ran)).toStrictEqual([deletion(replyTs(0, 1))])
    expect(memoryAfter(ran).messages).toStrictEqual({ [firstTs(1)]: storedAs(first(1)) })
    expect(memoryAfter(ran).threads).toStrictEqual({})
  })

  test.each([
    ["holds back", "86,399,999", "1733399995.001000"],
    ["deletes", "86,400,000", "1733399995.000000"]
  ])("%s, however many are missing, what a walk whose latest lay %s ms before this one's missed first", async (verdict, _ms, since) => {
    // Twenty-one missed by an earlier walk, and one missed for the first time: twenty-two missing of twenty-two judged.
    const earlier = Array.from({ length: 21 }, (_, index) => index)
    const cursor = polled({
      [firstTs(21)]: storedAs(first(21)),
      ...Object.fromEntries(earlier.map((index) => [firstTs(index), { ...storedAs(first(index)), failing: true, missingSince: since }]))
    })
    const platform = platformOn([get(POLL_PAGE, page([]))])

    const ran = await run(platform, cursor)

    expect(ran.failure).toBeUndefined()
    const fresh = { [firstTs(21)]: { ...storedAs(first(21)), failing: true, missingSince: TOP } }
    if (verdict === "deletes") {
      expect(eventsOf(ran)).toStrictEqual(earlier.map((index) => deletion(firstTs(index))))
      expect(failuresOf(ran)).toStrictEqual([missing(firstTs(21))])
      expect(memoryAfter(ran).messages).toStrictEqual(fresh)
    } else {
      expect(eventsOf(ran)).toEqual([])
      expect(failuresOf(ran)).toStrictEqual([firstTs(21), ...earlier.map(firstTs)].map(missing))
      // Each keeps when it was first missed.
      expect(memoryAfter(ran).messages).toStrictEqual({ ...cursor.messages, ...fresh })
    }
  })

  test("deletes a first message missed for a day with every reply of it, one that no walk missed before among them", async () => {
    // A reply it gained while it was met with an edit too new to read, after it was first missed; and twenty missed now.
    const now = Array.from({ length: 20 }, (_, index) => index + 1)
    const cursor = polled(
      {
        ...Object.fromEntries(now.map((index) => [firstTs(index), storedAs(first(index))])),
        [firstTs(0)]: { ...storedAs(first(0)), replies: 1, latestReply: replyTs(0, 1), failing: true, missingSince: "1733399995.000000" }
      },
      { [firstTs(0)]: repliesOf(0, 1) }
    )
    const platform = platformOn([get(POLL_PAGE, page([]))])

    const ran = await run(platform, cursor)

    expect(ran.failure).toBeUndefined()
    expect(eventsOf(ran)).toStrictEqual([deletion(firstTs(0)), deletion(replyTs(0, 1))])
    expect(failuresOf(ran)).toStrictEqual(now.map((index) => missing(firstTs(index))))
    expect(Object.keys(memoryAfter(ran).messages)).toEqual(now.map(firstTs))
    expect(memoryAfter(ran).threads).toStrictEqual({})
  })

  test("marks the first message of a held reply, so that the next poll reads its thread though its counts are as remembered", async () => {
    const replies = Array.from({ length: 21 }, (_, number) => reply(0, number + 1))
    const threaded = first(0, { thread_ts: firstTs(0), reply_count: 21, latest_reply: replyTs(0, 21) })
    const counted = { ...storedAs(threaded), replies: 21, latestReply: replyTs(0, 21) }
    const platform = platformOn([
      // Slack answers the thread with its first message alone and its counts as they were: 21 missing of 22 judged. Nothing
      // is deleted, so no date is read: these two replies carry none.
      get(POLL_PAGE, page([threaded], { headers: {} })),
      get(threadAt(firstTs(0)), page([threaded], { headers: {} })),
      get(historyAt(TWO_MINUTES_ON.oldest, TWO_MINUTES_ON.latest), page([threaded])),
      get(threadAt(firstTs(0), TWO_MINUTES_ON.latest), page([threaded, ...replies])),
      info(THEO, json(THEO_INFO))
    ])

    const held = await run(platform, polled({ [firstTs(0)]: { ...counted, reread: true } }, { [firstTs(0)]: repliesOf(0, 21) }))
    platform.clock.advance(120_000)
    const found = await run(platform, lastCursor(held))

    platform.http.assertAllUsed()
    expect(eventsOf(held)).toEqual([])
    expect(byId(failuresOf(held))).toStrictEqual(byId(replies.map(({ ts }) => missing(ts))))
    expect(memoryAfter(held).messages).toStrictEqual({ [firstTs(0)]: { ...counted, reread: true } })
    // The next poll reads the thread for the mark alone, and yields each reply again under its name, which ends its failure.
    expect(eventsOf(found)).toStrictEqual(replies.map(upsertOf))
    expect(memoryAfter(found).messages).toStrictEqual({ [firstTs(0)]: counted })
    expect(memoryAfter(found).threads).toStrictEqual({ [firstTs(0)]: repliesOf(0, 21) })
  })

  test("through the real ingest: holds back stored messages a walk misses, erasing nothing, and ends their failures when they are seen again", async () => {
    const edited = first(20, { edited: { user: MAYA, ts: "1733401260.000000" } })
    const notes = [edited, ...Array.from({ length: 20 }, (_, place) => first(19 - place))]
    const platform = platformOn([
      authTest(json(ME)),
      get(`conversations.info?channel=${LEDGER.id}`, json(LEDGER_INFO)),
      get(historyAt(BACKFILL_OLDEST, TOP), page(notes)),
      info(MAYA, json(MAYA_INFO)),
      info(THEO, json(THEO_INFO)),
      // Two minutes on, Slack answers with none of them; two minutes later, with all of them again.
      get(historyAt(TWO_MINUTES_ON.oldest, TWO_MINUTES_ON.latest), page([])),
      get(historyAt(FOUR_MINUTES_ON.oldest, FOUR_MINUTES_ON.latest), page(notes)),
      info(MAYA, json(MAYA_INFO)),
      info(THEO, json(THEO_INFO))
    ])
    const bench = openBench(platform.clock)
    const seams = seamsOf(platform)
    const connector: Connector = {
      source: "slack",
      capabilities: { incremental: true, fidelity: "upsert", push: false, listed: [], pollSeconds: 120 },
      check: () => Promise.resolve(NOTHING_TO_CHECK),
      streams: () => Promise.resolve([LEDGER.id]),
      sync: (stream, cursor, window, signal) => syncConversation(seams, stream, cursor, window, signal)
    }
    const ref = { accountId: ACCOUNT, stream: LEDGER.id }
    const sync = () => syncStream(bench, { account: { id: ACCOUNT }, connector, stream: LEDGER.id, signal: NEVER })

    const stored = await sync()
    platform.clock.advance(120_000)
    const held = await sync()
    const failingWhileHeld = listFailures(bench.db, ref, { limit: 100 })
    const logWhileHeld = storedEvents(bench.db)
    platform.clock.advance(120_000)
    const seenAgain = await sync()

    platform.http.assertAllUsed()
    expect(stored).toEqual({ batches: 1, inserted: 21, duplicates: 0, failures: 0 })
    expect(held).toEqual({ batches: 1, inserted: 0, duplicates: 0, failures: 21 })
    expect(failingWhileHeld).toHaveLength(21)
    expect(logWhileHeld.filter(({ op }) => op !== "upsert")).toEqual([])
    // Each is yielded again under the name the log holds, the edit's among them: a duplicate, which ends its failure.
    expect(seenAgain).toEqual({ batches: 1, inserted: 0, duplicates: 21, failures: 0 })
    expect(listFailures(bench.db, ref, { limit: 100 })).toEqual([])
    expect(storedEvents(bench.db)).toStrictEqual(logWhileHeld)
    expect(logWhileHeld.find(({ objectId }) => objectId === `${LEDGER.id}:${edited.ts}`)?.sourceVersion).toBe("1733401260.000000+edited")
    const memory = readCursor(cursorSchema.parse(readStream(bench.db, ref)?.cursor ?? null))?.messages ?? {}
    expect(Object.values(memory).every(({ failing, missingSince }) => failing === undefined && missingSince === undefined)).toBe(true)
  })

  test("logs at a walk's end what it read, deleted and held back, in counts alone", async () => {
    const posted = first(3)
    const answered = first(1, { thread_ts: firstTs(1), reply_count: 1, latest_reply: replyTs(1, 1) })
    const botPost = { type: "message", subtype: "bot_message", bot_id: "B0123ABCD", text: "Ledger export done.", ts: "1733400150.000300" }
    const cursor = polled({ [firstTs(1)]: { ...storedAs(answered), reread: true }, [firstTs(0)]: storedAs(first(0)) })
    const platform = platformOn([
      get(POLL_PAGE, page([posted, botPost, answered])),
      info(THEO, json(THEO_INFO)),
      get(threadAt(firstTs(1)), page([answered, reply(1, 1)]))
    ])

    const ran = await run(platform, cursor)

    expect(ran.failure).toBeUndefined()
    platform.http.assertAllUsed()
    expect(eventsOf(ran)).toStrictEqual([upsertOf(posted), upsertOf(reply(1, 1)), deletion(firstTs(0))])
    expect(walksEnded(platform)).toEqual([
      {
        level: "info",
        scope: "slack",
        fields: { kind: "poll", pages: 1, threads: 1, upserts: 2, skipped: 1, deletions: 1, held: 0, whole: true }
      }
    ])
    const said = [posted, answered, reply(1, 1), first(0)].flatMap(({ ts, text }) => [ts, text])
    platform.logger.assertNoContent([...said, botPost.ts, botPost.text, LEDGER.id, MAYA, THEO, "ledger", "tallybrook", "Theo Brandt"])
  })

  test("takes a reply with no date to time a deletion by for schema_drift at headers.date, and stores nothing of the walk's last batch", async () => {
    const cursor = polled({ [firstTs(1)]: storedAs(first(1)), [firstTs(0)]: storedAs(first(0)) })
    const platform = platformOn([get(POLL_PAGE, page([first(1)], { headers: {} }))])

    const ran = await run(platform, cursor)

    expect(wordOf(ran.failure)).toBe("schema_drift at headers.date")
    expect(ran.batches).toEqual([])
  })
})
