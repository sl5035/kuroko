import { describe, expect, test } from "vitest"
import type { SourceEvent } from "../../../src/connectors/contract"
import { StreamGoneError } from "../../../src/connectors/errors"
import { PAGE_SIZE, type ConversationCursor, type Walk } from "../../../src/connectors/slack/cursor"
import { readPage, type PageRead } from "../../../src/connectors/slack/history"
import { contentHash, messageEvent, type Place } from "../../../src/connectors/slack/mapping"
import { createNames } from "../../../src/connectors/slack/names"
import type { SlackMessage } from "../../../src/connectors/slack/schemas"
import type { Names } from "../../../src/connectors/slack/text"
import { readThread, type ThreadRead } from "../../../src/connectors/slack/threads"
import type { RecordedExchange, RecordedResponse, TestPlatform } from "../../../src/testing/index"
import { askedOf, clientOf, failureOf, get, json, NEVER, platformOn, wordOf } from "./scripted"

// Slack's replies here are written from its reference as it stood on 2026-12-06, not recorded: the page of
// conversations.replies (its reply, the first message first and then the replies oldest first, its paging by `next_cursor`,
// its errors), the pages of the event `thread_broadcast` and of conversations.history, and the page of users.info. Made up:
// Maya Okafor and Theo Brandt of the workspace at tallybrook.slack.com, and a thread of its private channel `ledger`, walked
// in a run whose window ends at noon on 2024-12-06.

/** The window's end every walk here was planned at unless said otherwise, and 5,000 ms before it, where each walk stops. */
const END = "2024-12-06T12:00:00.000Z"
const TOP = "1733486395.000000"
const MAYA = "U0123ABCD"
const THEO = "W0456EFGH"
const LEDGER: Place = { id: "C0123ABCD", name: "ledger", visibility: "private", workspaceUrl: "https://tallybrook.slack.com/" }
/** The thread's first message, Maya's of a day before END, and its two replies: Theo's, then Maya's. */
const POSTED = "1733400000.123456"
const FIRST_REPLY = "1733400050.000100"
const SECOND_REPLY = "1733400060.000200"
/** The thread of another first message, which a walk reads after this one. */
const OTHER_THREAD = "1733400900.000100"
/** What a walk planned at END asks for first of the thread. */
const THREAD = "conversations.replies?channel=C0123ABCD&ts=1733400000.123456&limit=200&latest=1733486395.000000&inclusive=true"
/** Slack's own example of the cursor of a thread's next page. */
const NEXT = "bmV4dF90czoxNDg0Njc4MjkwNTE3MDkx"
/** A misfit's failure is named by its ts; a thread's, by its first message's. */
const UNREAD = { source: "slack", kind: "message", objectId: `C0123ABCD:${POSTED}`, reason: "thread_unread" }

const PEOPLE = new Map([
  [MAYA, "Maya Okafor"],
  [THEO, "Theo Brandt"]
])
/** The names a read of `ledger` finds, for the events a test expects. */
const NAMES: Names = { user: (id) => PEOPLE.get(id) ?? null, conversation: (id) => (id === LEDGER.id ? "ledger" : null) }
/** What users.info answers of Maya, and of Theo. */
const MAYA_INFO = {
  ok: true,
  user: { id: MAYA, name: "mokafor", real_name: "Maya Okafor", profile: { real_name: "Maya Okafor", display_name: "Maya Okafor" } }
}
const THEO_INFO = { ok: true, user: { id: THEO, name: "tbrandt", profile: { real_name: "Theo Brandt", display_name: "" } } }

/** The first message as a page of its thread shows it, with its thread's count and last reply as they stand, and the members given. */
function first(members: Partial<SlackMessage> = {}): SlackMessage {
  const counts = { thread_ts: POSTED, reply_count: 2, latest_reply: SECOND_REPLY }
  return { ts: POSTED, user: MAYA, text: "The ledger write moves to Monday.", ...counts, ...members }
}

/** A reply in the thread, Theo's first one unless said otherwise. */
function reply(members: Partial<SlackMessage> = {}): SlackMessage {
  return { ts: FIRST_REPLY, user: THEO, text: "Monday works for the export.", thread_ts: POSTED, ...members }
}

/** Maya's reply after Theo's. */
const SECOND = reply({ ts: SECOND_REPLY, user: MAYA, text: "Then the export moves too." })

/** The hash of what a message carries, in `ledger` as it is now. */
function hashOf(sent: SlackMessage): string {
  return contentHash(sent, LEDGER.visibility)
}

/** What memory holds of the first message once it was stored and its thread read whole with both replies. */
const STORED = { hash: hashOf(first()), replies: 2, latestReply: SECOND_REPLY }
/** What memory holds of both replies once they were stored. */
const BOTH_REPLIES = { [FIRST_REPLY]: { hash: hashOf(reply()) }, [SECOND_REPLY]: { hash: hashOf(SECOND) } }

/** A walk planned at END that has read its one page of history and has the thread of POSTED to read, a poll unless said otherwise. */
function planned(kind: Walk["kind"] = "poll"): Walk {
  return {
    kind,
    oldest: kind === "backfill" ? "1725710400.000000" : "1733227200.000000",
    latest: TOP,
    plannedAt: END,
    next: POSTED,
    pageCursor: null,
    read: true,
    whole: true,
    threads: [POSTED],
    seen: [POSTED],
    missedReplies: {},
    repliesJudged: 0,
    paceUntil: null,
    counts: { pages: 1, threads: 0, upserts: 0, skipped: 0 }
  }
}

/** A cursor that has walked before and remembers the first messages and replies given, as the store hands it back. */
function remembering(messages: ConversationCursor["messages"] = {}, threads: ConversationCursor["threads"] = {}): ConversationCursor {
  const place = { name: "ledger", visibility: "private" as const, workspaceUrl: "https://tallybrook.slack.com/", at: END }
  return { v: 1, place, caughtUp: true, walkedAt: "2024-12-06T11:58:00.000Z", lookedBackAt: END, walk: null, messages, threads }
}

/** A page of a thread as Slack writes it: the first message, then the replies oldest first. */
function page(messages: unknown[], hasMore = false, nextCursor = ""): unknown {
  return { ok: true, messages, has_more: hasMore, response_metadata: { next_cursor: nextCursor } }
}

/** users.info of one person, and Slack's answer. */
function info(id: string, response: RecordedResponse): RecordedExchange {
  return get(`users.info?user=${id}`, response)
}

interface Reading {
  read: ThreadRead
  platform: TestPlatform
  /** How many requests had gone each time the read counted one in its pace. */
  counted: number[]
}

/** The thread of POSTED read for `walk` from `cursor`, on a platform that plays `recordings` back; each must be asked for. */
async function readOn(
  recordings: RecordedExchange[],
  cursor: ConversationCursor,
  walk = planned(),
  pageSize = PAGE_SIZE
): Promise<Reading> {
  const platform = platformOn(recordings)
  const client = clientOf(platform)
  const counted: number[] = []
  const count = (): void => {
    counted.push(platform.http.requests.length)
  }
  const names = createNames(client, LEDGER, NEVER, count)
  const read = await readThread(client, names, LEDGER, walk, POSTED, cursor, NEVER, pageSize, count)
  platform.http.assertAllUsed()
  return { read, platform, counted }
}

/** The cursor with the memory a read left. */
function after(cursor: ConversationCursor, { memory }: Pick<ThreadRead, "memory">): ConversationCursor {
  return { ...cursor, ...memory }
}

/** The upsert a read of `ledger` yields of a message under `version`, by a poll unless said otherwise. */
function upsertOf(sent: SlackMessage, version: string, via: SourceEvent["via"] = "poll"): SourceEvent {
  return messageEvent(LEDGER, sent, { version, names: NAMES, via })
}

describe("a Slack thread read whole", () => {
  test("yields a new reply in a remembered thread, remembers it beside the others, and takes the thread off those to read", async () => {
    // Memory of another first message and its thread stays as it was beside them.
    const other = { [OTHER_THREAD]: { hash: "0123456789abcdef", replies: 1, latestReply: "1733400950.000100" } }
    const otherThread = { [OTHER_THREAD]: { "1733400950.000100": { hash: "fedcba9876543210" } } }
    const cursor = remembering(
      { [POSTED]: { hash: hashOf(first()), replies: 1, latestReply: FIRST_REPLY }, ...other },
      { [POSTED]: { [FIRST_REPLY]: { hash: hashOf(reply()) } }, ...otherThread }
    )
    const walk = { ...planned(), threads: [POSTED, OTHER_THREAD] }

    const { read, platform } = await readOn(
      [get(THREAD, json(page([first(), reply(), SECOND]))), info(MAYA, json(MAYA_INFO))],
      cursor,
      walk
    )

    expect(read.events).toStrictEqual([upsertOf(SECOND, SECOND_REPLY)])
    expect(read.events[0]?.payload).toMatchObject({
      parentId: `C0123ABCD:${POSTED}`,
      url: `https://tallybrook.slack.com/archives/C0123ABCD/p1733400060000200?thread_ts=${POSTED}&cid=C0123ABCD`
    })
    expect(read.failures).toEqual([])
    expect(askedOf(platform)).toEqual([THREAD, `users.info?user=${MAYA}`])
    expect(read.memory).toStrictEqual({ messages: { [POSTED]: STORED, ...other }, threads: { [POSTED]: BOTH_REPLIES, ...otherThread } })
    expect(read.walk).toStrictEqual({
      ...walk,
      threads: [OTHER_THREAD],
      repliesJudged: 1,
      counts: { pages: 1, threads: 1, upserts: 1, skipped: 0 }
    })
  })

  test("notes the remembered replies it no longer shows for the walk's end, deleting none, and counts each one it judged", async () => {
    const replies = {
      ...BOTH_REPLIES,
      // At the walk's `latest` exactly, which the request takes in, and a microsecond after it, which no request of the walk asks for.
      [TOP]: { hash: "0123456789abcdef" },
      "1733486395.000001": { hash: "fedcba9876543210" }
    }
    const cursor = remembering({ [POSTED]: STORED }, { [POSTED]: replies })
    const walk = { ...planned(), missedReplies: { [OTHER_THREAD]: ["1733400950.000100"] }, repliesJudged: 4 }
    const shown = page([first({ reply_count: 1, latest_reply: FIRST_REPLY }), reply()])

    const { read } = await readOn([get(THREAD, json(shown))], cursor, walk)

    expect(read.events).toEqual([])
    expect(read.failures).toEqual([])
    expect(read.memory).toStrictEqual({
      messages: { [POSTED]: { ...STORED, replies: 1, latestReply: FIRST_REPLY } },
      threads: cursor.threads
    })
    expect(read.walk.missedReplies).toStrictEqual({ [OTHER_THREAD]: ["1733400950.000100"], [POSTED]: [SECOND_REPLY, TOP] })
    expect(read.walk.repliesJudged).toBe(7)
  })

  test("yields an edited reply under its +edited name, and the same content again not at all", async () => {
    const edited = reply({ text: "Tuesday works for the export.", edited: { user: THEO, ts: "1733400100.000000" } })
    const shown = page([first({ reply_count: 1, latest_reply: FIRST_REPLY }), edited])
    const cursor = remembering(
      { [POSTED]: { hash: hashOf(first()), replies: 1, latestReply: FIRST_REPLY } },
      { [POSTED]: { [FIRST_REPLY]: { hash: hashOf(reply()) } } }
    )

    const { read } = await readOn([get(THREAD, json(shown)), info(THEO, json(THEO_INFO))], cursor)
    const again = await readOn([get(THREAD, json(shown))], after(cursor, read))

    expect(read.events).toStrictEqual([upsertOf(edited, "1733400100.000000+edited")])
    expect(read.memory.threads[POSTED]).toStrictEqual({ [FIRST_REPLY]: { version: "1733400100.000000+edited", hash: hashOf(edited) } })
    expect(again.read.events).toEqual([])
    expect(again.read.memory).toStrictEqual(read.memory)
  })

  test("takes a reply past #99 of its name for the failure too_many_versions, keeping memory's last name and hash", async () => {
    const last = { version: "1733400100.000000+edited#99", hash: "0123456789abcdef" }
    const edited = reply({ text: "Friday works for the export.", edited: { user: THEO, ts: "1733400100.000000" } })
    const cursor = remembering({ [POSTED]: STORED }, { [POSTED]: { ...BOTH_REPLIES, [FIRST_REPLY]: last } })

    const { read } = await readOn([get(THREAD, json(page([first(), edited, SECOND])))], cursor)

    expect(read.events).toEqual([])
    expect(read.failures).toStrictEqual([
      { source: "slack", kind: "message", objectId: `C0123ABCD:${FIRST_REPLY}`, reason: "too_many_versions" }
    ])
    expect(read.memory.threads[POSTED]).toStrictEqual({ ...BOTH_REPLIES, [FIRST_REPLY]: { ...last, failing: true } })
  })

  test("reads every page of a thread in one read by Slack's cursor, counting each request as it goes, and the first page's counts", async () => {
    const third = reply({ ts: "1733400070.000300", text: "Done." })
    const counts = { reply_count: 3, latest_reply: third.ts }
    const small = THREAD.replace("limit=200", "limit=2")
    // Slack's own example of a cursor argument, whose `=` an address writes as `%3D`.
    const last = "dXNlcjpVMDYxTkZUVDI="
    const recordings = [
      get(small, json(page([first(counts), reply()], true, NEXT))),
      info(THEO, json(THEO_INFO)),
      // Slack may begin each page with the first message: on a later page it is passed over, counts and all.
      get(`${small}&cursor=${NEXT}`, json(page([first({ reply_count: 9, latest_reply: "1733400900.000900" }), SECOND], true, last))),
      info(MAYA, json(MAYA_INFO)),
      get(`${small}&cursor=dXNlcjpVMDYxTkZUVDI%3D`, json(page([first({ reply_count: 4, latest_reply: "1733400900.000900" }), third])))
    ]

    const { read, platform, counted } = await readOn(recordings, remembering({ [POSTED]: { hash: hashOf(first()) } }), planned(), 2)

    expect(read.events).toStrictEqual([upsertOf(reply(), FIRST_REPLY), upsertOf(SECOND, SECOND_REPLY), upsertOf(third, third.ts)])
    expect(askedOf(platform)).toEqual([
      small,
      `users.info?user=${THEO}`,
      `${small}&cursor=${NEXT}`,
      `users.info?user=${MAYA}`,
      `${small}&cursor=dXNlcjpVMDYxTkZUVDI%3D`
    ])
    // Each request is counted just before it goes, the names' among them.
    expect(counted).toEqual([0, 1, 2, 3, 4])
    expect(read.memory.messages[POSTED]).toStrictEqual({ hash: hashOf(first()), replies: 3, latestReply: third.ts })
  })

  test("goes on by Slack's cursor where a page says nothing of more, and ends where one says no more, whatever cursor it gives", async () => {
    const cursor = remembering({ [POSTED]: STORED }, { [POSTED]: BOTH_REPLIES })
    const counts = { reply_count: 1, latest_reply: FIRST_REPLY }
    const silent = { ok: true, messages: [first(counts), reply()], response_metadata: { next_cursor: NEXT } }

    const ended = await readOn([get(THREAD, json(page([first(counts), reply()], false, NEXT)))], cursor)
    const unsaid = await readOn([get(THREAD, json(silent)), get(`${THREAD}&cursor=${NEXT}`, json({ ok: true, messages: [] }))], cursor)

    for (const { read } of [ended, unsaid]) {
      expect(read.walk).toMatchObject({ missedReplies: { [POSTED]: [SECOND_REPLY] }, repliesJudged: 2 })
      expect(read.memory.messages[POSTED]).toStrictEqual({ ...STORED, replies: 1, latestReply: FIRST_REPLY })
    }
  })

  test("leaves a reply of 2,000 ms before the window's end to the next walk, which reads the thread again and yields it", async () => {
    const late = reply({ ts: "1733486398.000000", user: MAYA, text: "Moved again." })
    const counts = { reply_count: 2, latest_reply: late.ts }
    const cursor = remembering(
      { [POSTED]: { hash: hashOf(first()), replies: 1, latestReply: FIRST_REPLY } },
      { [POSTED]: { [FIRST_REPLY]: { hash: hashOf(reply()) } } }
    )
    // A poll planned two minutes after END stops 5,000 ms before its own window's end.
    const next = { ...planned(), oldest: "1733227320.000000", latest: "1733486515.000000", plannedAt: "2024-12-06T12:02:00.000Z" }
    const later = THREAD.replace(TOP, "1733486515.000000")

    // Slack counts the reply that the walk's `latest` leaves out of the page.
    const { read } = await readOn([get(THREAD, json(page([first(counts), reply()])))], cursor)
    const nextWalk = await readOn(
      [get(later, json(page([first(counts), reply(), late]))), info(MAYA, json(MAYA_INFO))],
      after(cursor, read),
      next
    )

    expect(read.events).toEqual([])
    expect(read.memory.messages[POSTED]).toStrictEqual({ hash: hashOf(first()), replies: 2, latestReply: late.ts, reread: true })
    expect(read.walk).toMatchObject({ missedReplies: {}, repliesJudged: 1 })
    expect(nextWalk.read.events).toStrictEqual([upsertOf(late, late.ts)])
    expect(nextWalk.read.memory.messages[POSTED]).toStrictEqual({ hash: hashOf(first()), replies: 2, latestReply: late.ts })
  })

  test("remembers Slack's counts with no reread where they count only the replies it showed, a last one at the walk's latest too", async () => {
    // The read before was not whole: its mark yields nothing of the first message by itself, since no failure waits on it.
    const cursor = remembering({ [POSTED]: { ...STORED, replies: 1, latestReply: FIRST_REPLY, reread: true } }, { [POSTED]: BOTH_REPLIES })
    const atTop = reply({ ts: TOP, user: MAYA, text: "Settled." })

    const { read } = await readOn([get(THREAD, json(page([first(), reply(), SECOND])))], cursor)
    const { read: bound } = await readOn(
      [get(THREAD, json(page([first({ reply_count: 3, latest_reply: TOP }), reply(), SECOND, atTop]))), info(MAYA, json(MAYA_INFO))],
      cursor
    )

    expect(read.events).toEqual([])
    expect(read.memory.messages[POSTED]).toStrictEqual(STORED)
    expect(bound.events).toStrictEqual([upsertOf(atTop, TOP)])
    expect(bound.memory.messages[POSTED]).toStrictEqual({ ...STORED, replies: 3, latestReply: TOP })
  })

  test("judges nothing missing where its first page shows no first message that fits, and reads it again since its counts are unknown", async () => {
    const misfit = { ...first(), reply_count: "two" }
    const cursor = remembering({ [POSTED]: STORED }, { [POSTED]: BOTH_REPLIES })

    // The second reply is not shown, by an answer that cannot be told for this thread's.
    const shownBadly = await readOn([get(THREAD, json(page([misfit, reply()])))], cursor)
    const notShown = await readOn([get(THREAD, json(page([reply()])))], cursor)

    for (const { read } of [shownBadly, notShown]) {
      // The history walk owns the first message, and says so of one that does not fit: its thread's read adds no failure.
      expect(read.failures).toEqual([])
      expect(read.memory).toStrictEqual({ messages: { [POSTED]: { ...STORED, reread: true } }, threads: cursor.threads })
      expect(read.walk).toMatchObject({ missedReplies: {}, repliesJudged: 0 })
    }
  })

  test("takes a thread Slack no longer finds, and a cursor it refuses on a later page, for thread_unread of its stored first message", async () => {
    const cursor = remembering({ [POSTED]: STORED }, { [POSTED]: BOTH_REPLIES })

    const gone = await readOn([get(THREAD, json({ ok: false, error: "thread_not_found" }))], cursor)
    const refused = await readOn(
      [
        get(THREAD, json(page([first(), reply()], true, NEXT))),
        get(`${THREAD}&cursor=${NEXT}`, json({ ok: false, error: "invalid_cursor" }))
      ],
      cursor
    )

    for (const { read } of [gone, refused]) {
      expect(read.events).toEqual([])
      expect(read.failures).toStrictEqual([UNREAD])
      // Its replies' memory is kept, that of the one the second page did not show among them: nothing is judged missing.
      expect(read.memory).toStrictEqual({ messages: { [POSTED]: { ...STORED, reread: true, failing: true } }, threads: cursor.threads })
      expect(read.walk).toMatchObject({ threads: [], missedReplies: {}, repliesJudged: 0, counts: { threads: 1 } })
    }
  })

  test("yields its stored first message again under its remembered name once a later read of its thread is whole, ending the failure", async () => {
    const edited = first({ text: "The ledger write moves to Tuesday.", edited: { user: MAYA, ts: "1733400100.000000" } })
    const name = "1733400100.000000+edited"
    const stored = { version: name, hash: hashOf(edited), replies: 2, latestReply: SECOND_REPLY }
    const cursor = remembering({ [POSTED]: stored }, { [POSTED]: BOTH_REPLIES })

    const { read: unread } = await readOn([get(THREAD, json({ ok: false, error: "thread_not_found" }))], cursor)
    const { read } = await readOn([get(THREAD, json(page([edited, reply(), SECOND]))), info(MAYA, json(MAYA_INFO))], after(cursor, unread))

    expect(unread.failures).toStrictEqual([UNREAD])
    expect(read.events).toStrictEqual([upsertOf(edited, name)])
    expect(read.failures).toEqual([])
    expect(read.memory.messages[POSTED]).toStrictEqual(stored)
    expect(read.walk.counts).toStrictEqual({ pages: 1, threads: 1, upserts: 1, skipped: 0 })
  })

  test("leaves that failure waiting after a read that is not whole, or that shows its first message deleted or edited after latest", async () => {
    const failing = { ...STORED, reread: true as const, failing: true as const }
    const cursor = remembering({ [POSTED]: failing }, { [POSTED]: BOTH_REPLIES })
    const late = reply({ ts: "1733486398.000000", user: MAYA, text: "Moved again." })
    const placeholder = { type: "message", subtype: "tombstone", user: "USLACKBOT", text: "This message was deleted.", hidden: true }
    // Edited after the walk's `latest`, it is the history walk's to yield at a later walk, which ends the failure then.
    const newer = first({ text: "The ledger write moves to Friday.", edited: { user: MAYA, ts: "1733486396.000000" } })
    const shown = [
      { firstShown: first({ reply_count: 3, latest_reply: late.ts }), whole: false },
      { firstShown: { ...first(), ...placeholder }, whole: true },
      { firstShown: newer, whole: true }
    ]

    for (const { firstShown, whole } of shown) {
      const { read } = await readOn([get(THREAD, json(page([firstShown, reply(), SECOND])))], cursor)
      const counts = whole ? {} : { replies: 3, latestReply: late.ts, reread: true }

      expect(read.events).toEqual([])
      expect(read.failures).toEqual([])
      expect(read.memory.messages[POSTED]).toStrictEqual({ ...STORED, ...counts, failing: true })
    }
  })

  test("leaves its first message to the history walk where no failure of it waits, or it was never stored, whatever the thread shows", async () => {
    // A file retitled changes what a message carries and gives it no edit mark.
    const filed = first({ files: [{ id: "F0123ABCD", name: "ledger.csv", title: "Ledger export" }] })
    const retitled = first({ files: [{ id: "F0123ABCD", name: "ledger.csv", title: "Ledger export, final" }] })
    const stored = { ...STORED, hash: hashOf(filed) }
    // One a page of history could not read while it was left for an edit newer than a walk's `latest`, so never stored.
    const counted = { replies: 2, latestReply: SECOND_REPLY, failing: true as const }
    const memories = [
      { before: { ...stored, reread: true as const }, after: stored },
      { before: counted, after: counted }
    ]

    for (const { before, after: then } of memories) {
      const cursor = remembering({ [POSTED]: before }, { [POSTED]: BOTH_REPLIES })
      const { read } = await readOn([get(THREAD, json(page([retitled, reply(), SECOND])))], cursor)

      expect(read.events).toEqual([])
      expect(read.memory.messages[POSTED]).toStrictEqual(then)
    }
  })

  test("takes a thread whose every reply was deleted for one with none: each remembered reply is missed, and memory counts none", async () => {
    const alone = first({ thread_ts: undefined, reply_count: undefined, latest_reply: undefined })

    const { read } = await readOn([get(THREAD, json(page([alone])))], remembering({ [POSTED]: STORED }, { [POSTED]: BOTH_REPLIES }))

    expect(read.events).toEqual([])
    expect(read.memory.messages[POSTED]).toStrictEqual({ hash: hashOf(first()) })
    expect(read.walk).toMatchObject({ missedReplies: { [POSTED]: [FIRST_REPLY, SECOND_REPLY] }, repliesJudged: 2 })
  })

  test("leaves a reply edited after the walk's latest to a later walk, and so reads the thread again at the next", async () => {
    const late = reply({ text: "Wednesday works for the export.", edited: { user: THEO, ts: "1733486396.000000" } })
    const cursor = remembering(
      { [POSTED]: { hash: hashOf(first()), replies: 1, latestReply: FIRST_REPLY } },
      { [POSTED]: { [FIRST_REPLY]: { hash: hashOf(reply()) } } }
    )

    const { read } = await readOn([get(THREAD, json(page([first({ reply_count: 1, latest_reply: FIRST_REPLY }), late])))], cursor)

    expect(read.events).toEqual([])
    expect(read.memory).toStrictEqual({
      messages: { [POSTED]: { hash: hashOf(first()), replies: 1, latestReply: FIRST_REPLY, reread: true } },
      threads: cursor.threads
    })
    // Shown, it is not missing.
    expect(read.walk).toMatchObject({ missedReplies: {}, repliesJudged: 1 })
  })

  test("yields a reply also sent to the channel as the history walk yields it, and nothing once either has", async () => {
    const broadcast = {
      type: "message",
      subtype: "thread_broadcast",
      user: MAYA,
      text: "Moved to Tuesday, for everyone.",
      ts: SECOND_REPLY
    }
    const inThread = { ...broadcast, thread_ts: POSTED, parent_user_id: MAYA }
    const root = { type: "message", user: MAYA, text: "The ledger write moves to Monday.", ts: POSTED, thread_ts: POSTED, reply_count: 2 }
    const inHistory = { ...broadcast, thread_ts: POSTED, root: { ...root, latest_reply: SECOND_REPLY } }
    const cursor = remembering({ [POSTED]: STORED }, { [POSTED]: { [FIRST_REPLY]: { hash: hashOf(reply()) } } })
    const historyPage = `conversations.history?channel=C0123ABCD&limit=200&oldest=1733227200.000000&latest=${TOP}&inclusive=false`
    const historyWalk = {
      ...planned(),
      next: null,
      read: false,
      threads: [],
      seen: [],
      counts: { pages: 0, threads: 0, upserts: 0, skipped: 0 }
    }

    /** One page of history holding the reply, read from `from`. */
    async function readHistory(from: ConversationCursor, recordings: RecordedExchange[] = []): Promise<PageRead> {
      const platform = platformOn([get(historyPage, json({ ok: true, messages: [inHistory], has_more: false })), ...recordings])
      const client = clientOf(platform)
      const names = createNames(client, LEDGER, NEVER, () => undefined)
      const read = await readPage(client, names, LEDGER, historyWalk, from, NEVER, PAGE_SIZE)
      platform.http.assertAllUsed()
      return read
    }

    const thread = await readOn([get(THREAD, json(page([first(), reply(), inThread]))), info(MAYA, json(MAYA_INFO))], cursor)
    const history = await readHistory(cursor, [info(MAYA, json(MAYA_INFO))])
    const threadAfterHistory = await readOn([get(THREAD, json(page([first(), reply(), inThread])))], after(cursor, history))
    const historyAfterThread = await readHistory(after(cursor, thread.read))

    expect(thread.read.events).toHaveLength(1)
    expect(thread.read.events).toStrictEqual(history.events)
    expect(thread.read.memory.threads).toStrictEqual(history.memory.threads)
    expect(threadAfterHistory.read.events).toEqual([])
    expect(historyAfterThread.events).toEqual([])
  })

  test("marks a first message that was not stored to have its thread read again, with no failure of it, when its thread is unread", async () => {
    const notFound = (): RecordedExchange[] => [get(THREAD, json({ ok: false, error: "thread_not_found" }))]
    // A bot's post a person replied to, a deleted first message, and one left for an edit newer than a walk's `latest`.
    const memories = [
      { version: "left", replies: 1, latestReply: FIRST_REPLY },
      { version: "deleted", replies: 1, latestReply: FIRST_REPLY },
      { replies: 1, latestReply: FIRST_REPLY }
    ]

    for (const memory of memories) {
      const { read } = await readOn(notFound(), remembering({ [POSTED]: memory }))

      expect(read.failures).toEqual([])
      expect(read.memory.messages[POSTED]).toStrictEqual({ ...memory, reread: true })
    }
    const unknown = await readOn(notFound(), remembering())
    expect(unknown.read.failures).toEqual([])
    expect(unknown.read.memory).toStrictEqual({ messages: { [POSTED]: { reread: true } }, threads: {} })
  })

  test("takes a reply that does not fit, or that names another thread, for a failure named by its ts; one without a ts for drift", async () => {
    const misfit = { type: "message", user: THEO, text: 42, ts: FIRST_REPLY, thread_ts: POSTED }
    const elsewhere = reply({ ts: SECOND_REPLY, user: MAYA, thread_ts: OTHER_THREAD })
    const unthreaded = reply({ ts: "1733400070.000300", thread_ts: undefined })
    const cursor = remembering({ [POSTED]: STORED }, { [POSTED]: { [FIRST_REPLY]: { hash: hashOf(reply()) } } })
    const untold = [{ type: "message", user: THEO, text: "Moved.", thread_ts: POSTED }, "Moved."]

    const { read } = await readOn([get(THREAD, json(page([first(), misfit, elsewhere, unthreaded])))], cursor)
    const drifts = await Promise.all(untold.map((item) => failureOf(readOn([get(THREAD, json(page([first(), item])))], cursor))))

    expect(read.events).toEqual([])
    expect(read.failures).toStrictEqual(
      [FIRST_REPLY, SECOND_REPLY, unthreaded.ts].map((ts) => ({
        source: "slack",
        kind: "message",
        objectId: `C0123ABCD:${ts}`,
        reason: "schema"
      }))
    )
    // Its next good read yields the reply memory held again, which ends the failure; the thread is read again for it.
    expect(read.memory).toStrictEqual({
      messages: { [POSTED]: { ...STORED, reread: true } },
      threads: { [POSTED]: { [FIRST_REPLY]: { hash: hashOf(reply()), failing: true } } }
    })
    expect(read.walk).toMatchObject({ missedReplies: {}, repliesJudged: 1 })
    expect(drifts.map(wordOf)).toEqual(Array(2).fill("schema_drift at messages.1.ts"))
  })

  test("leaves a bot's reply out, remembering and asking nothing of it", async () => {
    const posted = {
      type: "message",
      subtype: "bot_message",
      bot_id: "B0123ABCD",
      text: "Export moved.",
      ts: SECOND_REPLY,
      thread_ts: POSTED
    }
    const cursor = remembering({ [POSTED]: STORED }, { [POSTED]: { [FIRST_REPLY]: { hash: hashOf(reply()) } } })

    const { read, platform } = await readOn([get(THREAD, json(page([first(), reply(), posted])))], cursor)

    expect(read.events).toEqual([])
    expect(read.memory).toStrictEqual({ messages: { [POSTED]: STORED }, threads: cursor.threads })
    expect(askedOf(platform)).toEqual([THREAD])
    expect(read.walk.counts).toStrictEqual({ pages: 1, threads: 1, upserts: 0, skipped: 1 })
  })

  test("judges nothing missing where a page says there is more and gives no cursor, and reads the thread again", async () => {
    const cursor = remembering({ [POSTED]: STORED }, { [POSTED]: BOTH_REPLIES })

    for (const nextCursor of ["", undefined, null]) {
      const metadata = nextCursor === undefined ? {} : { response_metadata: { next_cursor: nextCursor } }
      const { read } = await readOn([get(THREAD, json({ ok: true, messages: [first(), reply()], has_more: true, ...metadata }))], cursor)

      expect(read.failures).toEqual([])
      expect(read.memory.messages[POSTED]).toStrictEqual({ ...STORED, reread: true })
      expect(read.walk).toMatchObject({ missedReplies: {}, repliesJudged: 0 })
    }
  })

  test("takes a conversation gone or closed to the token for stream_gone", async () => {
    const cursor = remembering({ [POSTED]: STORED })

    const gone = await Promise.all(
      ["channel_not_found", "not_in_channel"].map((error) => failureOf(readOn([get(THREAD, json({ ok: false, error }))], cursor)))
    )

    expect(gone.every((failure) => failure instanceof StreamGoneError)).toBe(true)
  })

  test("yields a backfill's replies as backfill, and gives a first message memory did not hold its thread's counts", async () => {
    const recordings = [get(THREAD, json(page([first(), reply(), SECOND]))), info(THEO, json(THEO_INFO)), info(MAYA, json(MAYA_INFO))]

    const { read } = await readOn(recordings, remembering(), planned("backfill"))

    expect(read.events).toStrictEqual([upsertOf(reply(), FIRST_REPLY, "backfill"), upsertOf(SECOND, SECOND_REPLY, "backfill")])
    expect(read.memory).toStrictEqual({
      messages: { [POSTED]: { replies: 2, latestReply: SECOND_REPLY } },
      threads: { [POSTED]: BOTH_REPLIES }
    })
  })
})
