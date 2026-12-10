import { describe, expect, test } from "vitest"
import { remembered, type ConversationCursor, type Remembered, type Walk } from "../../../src/connectors/slack/cursor"
import type { SlackMessage } from "../../../src/connectors/slack/schemas"
import { threadDue } from "../../../src/connectors/slack/threadsDue"

// Made up: the private channel `ledger` of the workspace at tallybrook.slack.com, walked at noon on 2024-12-06, 1733486400
// seconds after 1970 began. A first message is shown as history shows it: its thread's count and last reply as they stand.

/** The window's end every walk here was planned at. */
const END = "2024-12-06T12:00:00.000Z"
const MAYA = "U0123ABCD"
/** A first message posted four days before END, and the bot whose post a person replied in. */
const POSTED = "1733140800.123456"
const BOT_POST = "1733140900.000300"
/** Replies in its thread: a day before END, and 259,200,000 ms and 259,200,001 ms before it. */
const LAST_DAY = "1733400000.000100"
const AT_BOUND = "1733227200.000000"
const PAST_BOUND = "1733227199.999000"
const KINDS: Walk["kind"][] = ["backfill", "poll", "lookBack"]

/** A first message of Maya's as history shows it, with the members given. */
function message(members: Partial<SlackMessage> = {}): SlackMessage {
  return { ts: POSTED, user: MAYA, text: "The ledger write moves to Monday.", ...members }
}

/** What memory holds of the first message `ts`, read as a walk reads it, from a cursor that remembers it as `stored`. */
function memoryOf(stored: object, ts = POSTED): Remembered | null {
  const cursor: ConversationCursor = {
    v: 1,
    place: null,
    caughtUp: true,
    walkedAt: null,
    lookedBackAt: null,
    walk: null,
    messages: { [ts]: stored },
    threads: {}
  }
  return remembered(cursor, ts)
}

describe("which Slack threads a walk reads", () => {
  test("in a backfill, reads the thread of every first message with a reply, and of none without", () => {
    const replied = message({ reply_count: 1, latest_reply: LAST_DAY })

    expect([replied, message({ reply_count: 0 }), message()].map((first) => threadDue(first, null, "backfill", END))).toEqual([
      true,
      false,
      false
    ])
    // Whatever memory holds of it: a backfill reads a thread whose counts would not have a later walk read it.
    expect(threadDue(replied, memoryOf({ replies: 1, latestReply: LAST_DAY }), "backfill", END)).toBe(true)
  })

  test("in a poll, reads a thread whose count or last reply moved since memory took them, and leaves an unchanged one", () => {
    const memory = memoryOf({ replies: 2, latestReply: LAST_DAY })

    expect(threadDue(message({ reply_count: 2, latest_reply: LAST_DAY }), memory, "poll", END)).toBe(false)
    expect(threadDue(message({ reply_count: 3, latest_reply: "1733400100.000200" }), memory, "poll", END)).toBe(true)
    expect(threadDue(message({ reply_count: 3, latest_reply: LAST_DAY }), memory, "poll", END)).toBe(true)
    expect(threadDue(message({ reply_count: 2, latest_reply: "1733400100.000200" }), memory, "poll", END)).toBe(true)
    // A last reply memory has not taken is one that moved, whatever the count.
    expect(threadDue(message({ reply_count: 2, latest_reply: LAST_DAY }), memoryOf({ replies: 2 }), "poll", END)).toBe(true)
  })

  test("counts a message memory does not hold as one with no reply: a new message with none is not due, one with a reply is", () => {
    expect(threadDue(message(), null, "poll", END)).toBe(false)
    expect(threadDue(message({ reply_count: 0 }), null, "poll", END)).toBe(false)
    expect(threadDue(message(), null, "lookBack", END)).toBe(false)
    expect(threadDue(message({ reply_count: 1, latest_reply: LAST_DAY }), null, "poll", END)).toBe(true)
    // A message remembered with nothing of its thread has as few replies as one not remembered at all.
    expect(threadDue(message(), memoryOf({}), "poll", END)).toBe(false)
  })

  test("reads a remembered thread whose three replies were all deleted, which Slack then shows with no count", () => {
    const memory = memoryOf({ replies: 3, latestReply: LAST_DAY })

    expect(threadDue(message(), memory, "poll", END)).toBe(true)
    expect(threadDue(message({ reply_count: 0 }), memory, "poll", END)).toBe(true)
  })

  test("reads a thread whose last read was not whole at every later walk, whatever the counts say", () => {
    const unchanged = message({ reply_count: 2, latest_reply: PAST_BOUND })
    const memory = memoryOf({ replies: 2, latestReply: PAST_BOUND, reread: true })

    expect(threadDue(unchanged, memory, "poll", END)).toBe(true)
    expect(threadDue(unchanged, memory, "lookBack", END)).toBe(true)
    expect(threadDue(message(), memoryOf({ reread: true }), "poll", END)).toBe(true)
    expect(threadDue(unchanged, memoryOf({ replies: 2, latestReply: PAST_BOUND }), "poll", END)).toBe(false)
  })

  test("in a look-back, also reads each thread whose last reply lies 259,200,000 ms before the window's end or later", () => {
    const counted = (latestReply: string): Remembered | null => memoryOf({ replies: 2, latestReply })
    const shown = (latestReply: string): SlackMessage => message({ reply_count: 2, latest_reply: latestReply })

    expect(threadDue(shown(AT_BOUND), counted(AT_BOUND), "lookBack", END)).toBe(true)
    expect(threadDue(shown(LAST_DAY), counted(LAST_DAY), "lookBack", END)).toBe(true)
    expect(threadDue(shown(PAST_BOUND), counted(PAST_BOUND), "lookBack", END)).toBe(false)
    // An edited reply moves no count: only the daily look-back reads such a thread again, a poll never does.
    expect(threadDue(shown(AT_BOUND), counted(AT_BOUND), "poll", END)).toBe(false)
    // The bound moves with the window's end, a millisecond for a millisecond.
    expect(threadDue(shown(AT_BOUND), counted(AT_BOUND), "lookBack", "2024-12-06T12:00:00.001Z")).toBe(false)
    expect(threadDue(shown(PAST_BOUND), counted(PAST_BOUND), "lookBack", "2024-12-06T11:59:59.999Z")).toBe(true)
  })

  test("reads a bot's thread a person replied in, as any other: once, and not at the next poll once its counts are remembered", () => {
    const replied: SlackMessage = {
      ts: BOT_POST,
      text: "Ledger export finished.",
      subtype: "bot_message",
      bot_id: "B0123ABCD",
      reply_count: 1,
      latest_reply: PAST_BOUND
    }

    expect(threadDue(replied, null, "poll", END)).toBe(true)
    expect(threadDue(replied, memoryOf({ version: "left", replies: 1, latestReply: PAST_BOUND }, BOT_POST), "poll", END)).toBe(false)
    expect(threadDue(replied, null, "backfill", END)).toBe(true)
  })

  test("never reads a thread for a reply also sent to the channel, which history shows with its thread's ts", () => {
    const broadcast = message({ ts: LAST_DAY, thread_ts: POSTED, subtype: "thread_broadcast" })
    // As if Slack counted it: a reply has no thread of its own whatever it carries.
    const counted = { ...broadcast, reply_count: 1, latest_reply: LAST_DAY }

    expect(KINDS.map((kind) => threadDue(counted, null, kind, END))).toEqual([false, false, false])
    expect(threadDue(broadcast, memoryOf({ reread: true }, LAST_DAY), "poll", END)).toBe(false)
    // A first message whose thread has a reply carries its own ts as its thread's.
    expect(threadDue(message({ thread_ts: POSTED, reply_count: 1, latest_reply: LAST_DAY }), null, "poll", END)).toBe(true)
  })
})
