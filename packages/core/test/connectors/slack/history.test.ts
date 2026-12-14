import { describe, expect, test } from "vitest"
import type { SourceEvent } from "../../../src/connectors/contract"
import { StreamGoneError } from "../../../src/connectors/errors"
import { PAGE_SIZE, type ConversationCursor, type Walk } from "../../../src/connectors/slack/cursor"
import { readPage, type PageRead } from "../../../src/connectors/slack/history"
import { contentHash, messageEvent, tombstoneEvent, type Place } from "../../../src/connectors/slack/mapping"
import { createNames } from "../../../src/connectors/slack/names"
import type { SlackMessage } from "../../../src/connectors/slack/schemas"
import type { Names } from "../../../src/connectors/slack/text"
import type { RecordedExchange, RecordedResponse, TestPlatform } from "../../../src/testing/index"
import { askedOf, clientOf, failureOf, get, json, NEVER, neverWaits, platformOn, wordOf } from "./scripted"

// Slack's replies here are written from its reference as it stood on 2026-12-06, not recorded: conversations.history, the events
// `message` and `thread_broadcast`, and users.info. Made up: Maya and Theo of tallybrook.slack.com, and its private channel `ledger`.

/** The window's end every walk here was planned at, and 5,000 ms before it, where each walk stops. */
const END = "2024-12-06T12:00:00.000Z"
const TOP = "1733486395.000000"
/** How far back a poll planned at END reaches, 72 hours, and a backfill, 90 days. */
const POLL_OLDEST = "1733227200.000000"
const BACKFILL_OLDEST = "1725710400.000000"
const MAYA = "U0123ABCD"
const THEO = "W0456EFGH"
const LEDGER: Place = { id: "C0123ABCD", name: "ledger", visibility: "private", workspaceUrl: "https://tallybrook.slack.com/" }
/** What a poll planned at END asks for first. */
const FIRST_PAGE = "conversations.history?channel=C0123ABCD&limit=200&oldest=1733227200.000000&latest=1733486395.000000&inclusive=false"
/** When Slack sent a page, as its `date` says, which a deletion the page shows is timed by. */
const SENT = { date: "Fri, 06 Dec 2024 11:59:58 GMT" }
const SENT_AT = "2024-12-06T11:59:58.000Z"
/** A first message of Maya's a day before END, and a reply in its thread. */
const POSTED = "1733400000.123456"
const REPLIED = "1733400050.000100"
/** A bot's post, whose thread a person replied in. */
const BOT_POST = "1733400200.000300"
/** An edit of Maya's, a whole second as Slack writes one. */
const EDITED = { user: MAYA, ts: "1733400100.000000" }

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

/** A walk planned at END that has read nothing yet, a poll unless said otherwise. */
function planned(kind: Walk["kind"] = "poll"): Walk {
  return {
    kind,
    oldest: kind === "backfill" ? BACKFILL_OLDEST : POLL_OLDEST,
    latest: TOP,
    plannedAt: END,
    next: null,
    pageCursor: null,
    read: false,
    whole: true,
    threads: [],
    seen: [],
    missedReplies: {},
    repliesJudged: 0,
    paceUntil: null,
    counts: { pages: 0, threads: 0, upserts: 0, skipped: 0 },
    names: {}
  }
}

/** A cursor that has walked before and remembers the first messages and replies given, as the store hands it back. */
function remembering(messages: ConversationCursor["messages"] = {}, threads: ConversationCursor["threads"] = {}): ConversationCursor {
  const place = { name: "ledger", visibility: "private" as const, workspaceUrl: "https://tallybrook.slack.com/", at: END }
  return { v: 1, place, caughtUp: true, walkedAt: "2024-12-06T11:58:00.000Z", lookedBackAt: END, walk: null, messages, threads }
}

/** A message of Maya's as history shows it, with the members given. */
function message(members: Partial<SlackMessage> = {}): SlackMessage {
  return { ts: POSTED, user: MAYA, text: "The ledger write moves to Monday.", ...members }
}

/** A page of history as Slack writes it, newest first. */
function page(messages: unknown[], hasMore = false, nextCursor = ""): unknown {
  return { ok: true, messages, has_more: hasMore, pin_count: 0, response_metadata: { next_cursor: nextCursor } }
}

/** users.info of one person, and Slack's answer. */
function info(id: string, response: RecordedResponse): RecordedExchange {
  return get(`users.info?user=${id}`, response)
}

/** The hash of what a message carries, in `ledger` as it is now unless said otherwise. */
function hashOf(sent: SlackMessage, visibility = LEDGER.visibility): string {
  return contentHash(sent, visibility)
}

interface Reading {
  read: PageRead
  platform: TestPlatform
  /** How many requests had gone each time the read counted one of its names in its pace. */
  counted: number[]
}

/** One page of `ledger` read for `walk` from `cursor`, on a platform that plays `recordings` back; each must be asked for. */
async function readOn(
  recordings: RecordedExchange[],
  cursor: ConversationCursor,
  walk = planned(),
  pageSize = PAGE_SIZE
): Promise<Reading> {
  const platform = platformOn(recordings)
  const client = clientOf(platform)
  const counted: number[] = []
  const names = createNames(client, LEDGER, NEVER, () => counted.push(platform.http.requests.length), neverWaits)
  const read = await readPage(client, names, LEDGER, walk, cursor, NEVER, pageSize)
  platform.http.assertAllUsed()
  return { read, platform, counted }
}

/** The cursor with the memory a page read left. */
function after(cursor: ConversationCursor, { memory }: PageRead): ConversationCursor {
  return { ...cursor, ...memory }
}

/** The upsert a read of `ledger` yields of a message under `version`, by a poll unless said otherwise. */
function upsertOf(sent: SlackMessage, version: string, via: SourceEvent["via"] = "poll"): SourceEvent {
  return messageEvent(LEDGER, sent, { version, names: NAMES, via })
}

describe("a page of a Slack conversation's history", () => {
  test("yields nothing of a message whose name and content memory holds, and asks no name for it", async () => {
    const cursor = remembering({ [POSTED]: { hash: hashOf(message()) } })

    const { read, platform } = await readOn([get(FIRST_PAGE, json(page([message()])))], cursor)

    expect(read.events).toEqual([])
    expect(read.failures).toEqual([])
    expect(askedOf(platform)).toEqual([FIRST_PAGE])
    expect(read.memory).toStrictEqual({ messages: cursor.messages, threads: {} })
    expect(read.walk.seen).toEqual([POSTED])
  })

  test("yields an edit under its +edited name, after asking for its author, and remembers that name with the new content's hash", async () => {
    const thread = { thread_ts: POSTED, reply_count: 1, latest_reply: REPLIED }
    const edited = message({ text: "The ledger write moves to Tuesday.", edited: EDITED, ...thread })
    const cursor = remembering({ [POSTED]: { hash: hashOf(message(thread)), replies: 1, latestReply: REPLIED } })

    const { read, platform } = await readOn([get(FIRST_PAGE, json(page([edited]))), info(MAYA, json(MAYA_INFO))], cursor)

    expect(read.events).toStrictEqual([upsertOf(edited, "1733400100.000000+edited")])
    expect(askedOf(platform)).toEqual([FIRST_PAGE, `users.info?user=${MAYA}`])
    // The thread's counts are its read's to take: the page leaves them as they were.
    expect(read.memory.messages[POSTED]).toStrictEqual({
      version: "1733400100.000000+edited",
      hash: hashOf(edited),
      replies: 1,
      latestReply: REPLIED
    })
  })

  test("yields a message under a name memory holds no version of, whatever its content: an edit of no word, one only counted", async () => {
    const unchanged = message({ edited: EDITED })
    const cursor = remembering({ [POSTED]: { hash: hashOf(message()) } })
    // Its thread was read while the message itself was left for an edit too new: memory holds its counts and no version.
    const counted = remembering({ [POSTED]: { replies: 1, latestReply: REPLIED } })

    const edit = await readOn([get(FIRST_PAGE, json(page([unchanged]))), info(MAYA, json(MAYA_INFO))], cursor)
    const first = await readOn([get(FIRST_PAGE, json(page([message()]))), info(MAYA, json(MAYA_INFO))], counted)

    expect(edit.read.events).toStrictEqual([upsertOf(unchanged, "1733400100.000000+edited")])
    expect(first.read.events).toStrictEqual([upsertOf(message(), POSTED)])
    expect(first.read.memory.messages[POSTED]).toStrictEqual({ hash: hashOf(message()), replies: 1, latestReply: REPLIED })
  })

  test("yields another content under a name memory holds as #02, which memory then holds, and the same content again not at all", async () => {
    const first = message({ text: "The ledger write moves to Tuesday.", edited: EDITED })
    const second = message({ text: "The ledger write moves to Wednesday.", edited: EDITED })
    const cursor = remembering({ [POSTED]: { version: "1733400100.000000+edited", hash: hashOf(first) } })

    const { read } = await readOn([get(FIRST_PAGE, json(page([second]))), info(MAYA, json(MAYA_INFO))], cursor)
    const again = await readOn([get(FIRST_PAGE, json(page([second])))], after(cursor, read))

    expect(read.events).toStrictEqual([upsertOf(second, "1733400100.000000+edited#02")])
    expect(read.memory.messages[POSTED]).toStrictEqual({ version: "1733400100.000000+edited#02", hash: hashOf(second) })
    expect(again.read.events).toEqual([])
    expect(again.read.memory).toStrictEqual(read.memory)
  })

  test("leaves an edit made 4,000 ms before the window's end to a later walk, counted as seen, and yields one made 5,000 ms before", async () => {
    const late = message({ ts: "1733486000.000100", text: "Moved to Friday.", edited: { user: MAYA, ts: "1733486396.000000" } })
    const due = message({ ts: "1733486000.000200", text: "Moved to Thursday.", edited: { user: MAYA, ts: TOP } })
    const cursor = remembering({
      [late.ts]: { hash: hashOf(message({ ts: late.ts })) },
      [due.ts]: { hash: hashOf(message({ ts: due.ts })) }
    })

    const { read } = await readOn([get(FIRST_PAGE, json(page([due, late]))), info(MAYA, json(MAYA_INFO))], cursor)

    expect(read.events).toStrictEqual([upsertOf(due, `${TOP}+edited`)])
    expect(read.memory.messages[late.ts]).toStrictEqual(cursor.messages[late.ts])
    expect(read.walk.seen).toEqual([due.ts, late.ts])
  })

  test("counts as seen a first message memory does not hold whose thread is due, since the thread's read may remember it", async () => {
    const late = message({ ts: "1733486000.000100", edited: { user: MAYA, ts: "1733486396.000000" }, reply_count: 1, latest_reply: TOP })
    const quiet = message({ ts: "1733486000.000200", edited: { user: MAYA, ts: "1733486396.000000" } })

    const { read } = await readOn([get(FIRST_PAGE, json(page([quiet, late])))], remembering())

    expect(read.events).toEqual([])
    expect(read.memory.messages).toStrictEqual({})
    expect(read.walk.threads).toEqual([late.ts])
    expect(read.walk.seen).toEqual([late.ts])
  })

  test("yields a deleted first message's deletion once, timed by the date of the page that showed it, and never reads its text", async () => {
    // Slack does not document the placeholder of a first message deleted while replies stay: either form taken for it.
    const placeholders = [
      { type: "message", subtype: "tombstone", user: "USLACKBOT", text: "This message was deleted.", hidden: true },
      { type: "message", user: "USLACKBOT", text: "This message was deleted." }
    ].map((shown) => ({ ...shown, ts: POSTED, thread_ts: POSTED, reply_count: 2, latest_reply: REPLIED }))

    for (const placeholder of placeholders) {
      const cursor = remembering({ [POSTED]: { hash: hashOf(message()), replies: 2, latestReply: REPLIED, failing: true } })
      const { read } = await readOn([get(FIRST_PAGE, json(page([placeholder]), 200, SENT))], cursor)
      const again = await readOn([get(FIRST_PAGE, json(page([placeholder]), 200, SENT))], after(cursor, read))

      expect(read.events).toStrictEqual([tombstoneEvent(LEDGER, POSTED, { at: SENT_AT, via: "poll" })])
      // Its hash goes with the deletion, as does the mark of a failure the deletion ends; its thread is still followed.
      expect(read.memory.messages[POSTED]).toStrictEqual({ version: "deleted", replies: 2, latestReply: REPLIED })
      expect(read.walk.seen).toEqual([POSTED])
      // A deletion is no upsert, and nothing left out.
      expect(read.walk.counts).toStrictEqual({ pages: 1, threads: 0, upserts: 0, skipped: 0 })
      expect(again.read.events).toEqual([])
    }
  })

  test("yields a deletion memory holds again where a failure stored for it waits, which ends it, and drops the mark", async () => {
    const placeholder = { type: "message", subtype: "tombstone", user: "USLACKBOT", text: "This message was deleted.", ts: POSTED }

    for (const mark of [{ failing: true as const }, { missingSince: "1733400900.000000" }]) {
      const cursor = remembering({ [POSTED]: { version: "deleted", ...mark } })
      const { read } = await readOn([get(FIRST_PAGE, json(page([placeholder]), 200, SENT))], cursor)

      expect(read.events).toStrictEqual([tombstoneEvent(LEDGER, POSTED, { at: SENT_AT, via: "poll" })])
      expect(read.memory.messages[POSTED]).toStrictEqual({ version: "deleted" })
    }
  })

  test("yields nothing of a bot's message or a person's joining, and remembers neither", async () => {
    const shown = [
      { type: "message", subtype: "bot_message", bot_id: "B0123ABCD", text: "Ledger export finished.", ts: "1733400300.000400" },
      { type: "message", subtype: "channel_join", user: THEO, text: `<@${THEO}> has joined the channel`, ts: "1733400250.000500" }
    ]

    const { read } = await readOn([get(FIRST_PAGE, json(page(shown)))], remembering())

    expect(read.events).toEqual([])
    expect(read.memory.messages).toStrictEqual({})
    expect(read.walk.seen).toEqual([])
    expect(read.walk.counts).toStrictEqual({ pages: 1, threads: 0, upserts: 0, skipped: 2 })
  })

  test("remembers a bot's post with replies as left, with its thread's counts, and reads its thread", async () => {
    const posted = {
      type: "message",
      subtype: "bot_message",
      bot_id: "B0123ABCD",
      text: "Ledger export failed.",
      ts: BOT_POST,
      thread_ts: BOT_POST,
      reply_count: 1,
      latest_reply: "1733400250.000500"
    }

    const { read } = await readOn([get(FIRST_PAGE, json(page([posted])))], remembering())
    // Its one reply deleted since: Slack shows no count, and memory still follows the thread, to find that reply gone.
    const quiet = { ...posted, thread_ts: undefined, reply_count: undefined, latest_reply: undefined }
    const emptied = await readOn([get(FIRST_PAGE, json(page([quiet])))], after(remembering(), read))

    expect(read.events).toEqual([])
    expect(read.memory.messages).toStrictEqual({ [BOT_POST]: { version: "left", replies: 1, latestReply: "1733400250.000500" } })
    expect(read.walk.threads).toEqual([BOT_POST])
    expect(read.walk.seen).toEqual([BOT_POST])
    expect(emptied.read.memory.messages).toStrictEqual({ [BOT_POST]: { version: "left" } })
    expect(emptied.read.walk.threads).toEqual([BOT_POST])
    expect(emptied.read.walk.seen).toEqual([BOT_POST])
  })

  test("keeps the name, hash and failure of a stored first message a page shows left out, as one its admins redacted", async () => {
    // As Slack's reference of the subtype shows a message whose content the workspace's admins redacted, here with a thread.
    const redacted = {
      type: "message",
      subtype: "ekm_access_denied",
      ts: POSTED,
      text: "Your admins have suspended everyone's access to this content.",
      user: MAYA,
      thread_ts: POSTED,
      reply_count: 2,
      latest_reply: "1733400250.000500"
    }
    const stored = { version: `${POSTED}#02`, hash: hashOf(message()), replies: 1, latestReply: REPLIED, failing: true as const }
    const cursor = remembering({ [POSTED]: { ...stored, missingSince: "1733400900.000000" } })

    const { read } = await readOn([get(FIRST_PAGE, json(page([redacted])))], cursor)

    expect(read.events).toEqual([])
    expect(read.failures).toEqual([])
    // Its later absence still erases what was stored. It was seen, so it is missing no more, and its failure waits for its next good read.
    expect(read.memory.messages[POSTED]).toStrictEqual({ ...stored, replies: 2, latestReply: "1733400250.000500" })
    expect(read.walk.seen).toEqual([POSTED])
    expect(read.walk.counts).toStrictEqual({ pages: 1, threads: 0, upserts: 0, skipped: 1 })
  })

  test("yields a message memory marks failing or missing again under its remembered name, and drops the mark", async () => {
    const edited = message({ text: "The ledger write moves to Tuesday.", edited: EDITED })
    const name = "1733400100.000000+edited#02"

    for (const mark of [{ failing: true as const }, { missingSince: "1733400900.000000" }]) {
      const cursor = remembering({ [POSTED]: { version: name, hash: hashOf(edited), ...mark } })
      const { read } = await readOn([get(FIRST_PAGE, json(page([edited]))), info(MAYA, json(MAYA_INFO))], cursor)

      expect(read.events).toStrictEqual([upsertOf(edited, name)])
      expect(read.memory.messages[POSTED]).toStrictEqual({ version: name, hash: hashOf(edited) })
    }
  })

  test("takes a message that does not fit for a failure named by its ts, which memory marks; one without a ts for drift", async () => {
    const misfit = { type: "message", user: MAYA, text: 42, ts: POSTED }
    // A thread's ts that does not read either: it is named all the same, as a first message.
    const unseen = { type: "message", user: MAYA, text: ["The ledger write"], ts: "1733400010.000700", thread_ts: "1733400010" }
    const reply = { type: "message", subtype: "thread_broadcast", user: MAYA, text: 42, ts: REPLIED, thread_ts: POSTED }
    const cursor = remembering({ [POSTED]: { hash: hashOf(message()) } }, { [POSTED]: { [REPLIED]: { hash: "0123456789abcdef" } } })
    const untold = [{ type: "message", text: "Moved." }, { type: "message", text: "Moved.", ts: "1733400010" }, "Moved."]

    const { read } = await readOn([get(FIRST_PAGE, json(page([reply, unseen, misfit])))], cursor)
    const drifts = await Promise.all(untold.map((item) => failureOf(readOn([get(FIRST_PAGE, json(page([message(), item])))], cursor))))

    expect(read.events).toEqual([])
    expect(read.failures).toStrictEqual(
      [REPLIED, unseen.ts, POSTED].map((ts) => ({ source: "slack", kind: "message", objectId: `C0123ABCD:${ts}`, reason: "schema" }))
    )
    expect(read.memory).toStrictEqual({
      messages: { [POSTED]: { hash: hashOf(message()), failing: true } },
      threads: { [POSTED]: { [REPLIED]: { hash: "0123456789abcdef", failing: true } } }
    })
    expect(read.walk.seen).toEqual([POSTED])
    expect(drifts.map(wordOf)).toEqual(Array(3).fill("schema_drift at messages.1.ts"))
  })

  test("gives a message another hash once its channel was made private, so it yields #02 marked private", async () => {
    const cursor = remembering({ [POSTED]: { hash: hashOf(message(), "public") } })

    const { read } = await readOn([get(FIRST_PAGE, json(page([message()]))), info(MAYA, json(MAYA_INFO))], cursor)

    expect(read.events).toStrictEqual([upsertOf(message(), `${POSTED}#02`)])
    expect(read.events.map(({ visibility }) => visibility)).toEqual(["private"])
    expect(read.memory.messages[POSTED]).toStrictEqual({ version: `${POSTED}#02`, hash: hashOf(message()) })
  })

  test("judges a reply also sent to the channel against its thread's memory, never as a first message", async () => {
    const broadcast = {
      type: "message",
      subtype: "thread_broadcast",
      user: MAYA,
      text: "Moved to Tuesday, for everyone.",
      ts: REPLIED,
      thread_ts: POSTED,
      root: { type: "message", user: MAYA, text: "The ledger write moves to Monday.", ts: POSTED, reply_count: 1 }
    }
    const asRead = message({ ts: REPLIED, thread_ts: POSTED, subtype: "thread_broadcast", text: broadcast.text })
    const other = { "1733400030.000100": { hash: "fedcba9876543210" } }
    const known = remembering({}, { [POSTED]: { ...other, [REPLIED]: { hash: hashOf(asRead) } } })
    const bots = { ...broadcast, user: undefined, bot_id: "B0123ABCD", ts: "1733400040.000100", text: "Export moved too." }
    const late = { ...broadcast, ts: "1733486000.000300", edited: { user: MAYA, ts: "1733486396.000000" } }

    const unknown = await readOn(
      [get(FIRST_PAGE, json(page([broadcast]))), info(MAYA, json(MAYA_INFO))],
      remembering({}, { [POSTED]: other })
    )
    const unchanged = await readOn([get(FIRST_PAGE, json(page([late, broadcast, bots])))], known)

    expect(unknown.read.events).toStrictEqual([upsertOf(asRead, REPLIED)])
    expect(unknown.read.events[0]?.payload).toMatchObject({
      parentId: `C0123ABCD:${POSTED}`,
      url: `https://tallybrook.slack.com/archives/C0123ABCD/p1733400050000100?thread_ts=${POSTED}&cid=C0123ABCD`
    })
    // Memory of the thread's other replies stays as it was beside it.
    expect(unknown.read.memory).toStrictEqual({ messages: {}, threads: known.threads })
    expect(unknown.read.walk.threads).toEqual([])
    expect(unknown.read.walk.seen).toEqual([])
    // A reply edited after the walk's `latest` is left to a later walk, as a first message is: memory holds nothing of it yet.
    expect(unchanged.read.events).toEqual([])
    expect(unchanged.read.memory).toStrictEqual({ messages: {}, threads: known.threads })
    // A bot's reply also sent to the channel is left out as any bot's message.
    expect(unchanged.read.walk.counts.skipped).toBe(1)
  })

  test("asks Slack once for the author and each person a message names before its text is made, and counts each request", async () => {
    const asked = message({ text: `<@${THEO}> can you check the ledger write? <@${MAYA}> and <@${THEO}> again.` })
    const replied = message({ ts: "1733400060.000100", user: THEO, text: `<@${MAYA}> yes.` })
    const recordings = [get(FIRST_PAGE, json(page([replied, asked]))), info(THEO, json(THEO_INFO)), info(MAYA, json(MAYA_INFO))]

    const { read, platform, counted } = await readOn(recordings, remembering())

    expect(read.events.map(({ payload }) => payload)).toMatchObject([
      { authorName: "Theo Brandt", text: "@Maya Okafor yes." },
      { authorName: "Maya Okafor", text: "@Theo Brandt can you check the ledger write? @Maya Okafor and @Theo Brandt again." }
    ])
    expect(askedOf(platform)).toEqual([FIRST_PAGE, `users.info?user=${THEO}`, `users.info?user=${MAYA}`])
    expect(counted).toEqual([1, 2])
  })

  test("yields a backfill's events as backfill, and counts what it yields and leaves out", async () => {
    const backfill = planned("backfill")
    const asked = `conversations.history?channel=C0123ABCD&limit=200&oldest=${BACKFILL_OLDEST}&latest=${TOP}&inclusive=false`
    const shown = [message(), { type: "message", subtype: "channel_join", user: THEO, text: "joined", ts: "1733399000.000100" }]

    const { read } = await readOn([get(asked, json(page(shown))), info(MAYA, json(MAYA_INFO))], remembering(), backfill)

    expect(read.events).toStrictEqual([upsertOf(message(), POSTED, "backfill")])
    expect(read.memory.messages).toStrictEqual({ [POSTED]: { hash: hashOf(message()) } })
    expect(read.walk.counts).toStrictEqual({ pages: 1, threads: 0, upserts: 1, skipped: 1 })
  })

  test("in a look-back, reads again a thread active in the 72 hours before the walk was planned, and yields as a poll", async () => {
    const lookBack = { ...planned("lookBack"), oldest: "1732276800.000000" }
    const asked = `conversations.history?channel=C0123ABCD&limit=200&oldest=1732276800.000000&latest=${TOP}&inclusive=false`
    // Posted four days before END, its last reply exactly 72 hours before it; and a message not read before.
    const active = message({ ts: "1733140800.123456", thread_ts: "1733140800.123456", reply_count: 2, latest_reply: "1733227200.000000" })
    const cursor = remembering({ [active.ts]: { hash: hashOf(active), replies: 2, latestReply: "1733227200.000000" } })
    const recordings = (): RecordedExchange[] => [get(asked, json(page([message(), active]))), info(MAYA, json(MAYA_INFO))]

    const { read } = await readOn(recordings(), cursor, lookBack)
    // The bound is the walk's own, kept across runs: one planned a millisecond later reaches a millisecond less far.
    const later = await readOn(recordings(), cursor, { ...lookBack, plannedAt: "2024-12-06T12:00:00.001Z" })

    expect(read.walk.threads).toEqual([active.ts])
    expect(later.read.walk.threads).toEqual([])
    expect(read.events).toStrictEqual([upsertOf(message(), POSTED, "poll")])
  })

  test("past #99 of a name, keeps memory's last name and hash, marked failing, and yields the failure too_many_versions", async () => {
    const edited = message({ text: "The ledger write moves to Friday.", edited: EDITED })
    const last = { version: "1733400100.000000+edited#99", hash: "0123456789abcdef" }
    // Seen again, it is missing no more: the failure of a name with no counter left takes the place of that one.
    const cursor = remembering({ [POSTED]: { ...last, missingSince: "1733400900.000000" } })

    const { read } = await readOn([get(FIRST_PAGE, json(page([edited])))], cursor)

    expect(read.events).toEqual([])
    expect(read.failures).toStrictEqual([
      { source: "slack", kind: "message", objectId: `C0123ABCD:${POSTED}`, reason: "too_many_versions" }
    ])
    expect(read.memory.messages[POSTED]).toStrictEqual({ ...last, failing: true })
  })

  test("notes, after those still to read, the threads its first messages make due, newest first, and what it saw", async () => {
    const quiet = message({ ts: "1733400400.000100", reply_count: 2, latest_reply: "1733400500.000100" })
    const moved = message({ reply_count: 3, latest_reply: "1733400600.000100" })
    const cursor = remembering({
      [quiet.ts]: { hash: hashOf(quiet), replies: 2, latestReply: "1733400500.000100" },
      [POSTED]: { hash: hashOf(moved), replies: 2, latestReply: "1733400500.000200" }
    })
    const walk = { ...planned(), threads: ["1733400900.000100"], seen: ["1733400900.000100"] }

    const { read } = await readOn([get(FIRST_PAGE, json(page([quiet, moved])))], cursor, walk)

    expect(read.walk.threads).toEqual(["1733400900.000100", POSTED])
    expect(read.walk.seen).toEqual(["1733400900.000100", quiet.ts, POSTED])
  })
})

describe("where a Slack walk goes after a page of history", () => {
  test("goes on after a page of one message while has_more is true, asking for those before it", async () => {
    const cursor = remembering({ [POSTED]: { hash: hashOf(message()) } })
    const { read } = await readOn([get(FIRST_PAGE, json(page([message()], true, "bmV4dF90czoxNTEyMDg1ODYxMDAwNTQz")))], cursor)
    const before = `conversations.history?channel=C0123ABCD&limit=200&oldest=${POLL_OLDEST}&latest=${POSTED}&inclusive=false`

    const next = await readOn([get(before, json(page([])))], after(cursor, read), read.walk)

    expect(read.walk).toMatchObject({ next: POSTED, pageCursor: null, read: false, whole: true })
    expect(next.read.walk).toMatchObject({ next: POSTED, pageCursor: null, read: true, whole: true })
    expect(next.read.walk.counts.pages).toBe(2)
  })

  test("asks next for the messages before the oldest the page held, whatever their order on it", async () => {
    const newer = message({ ts: "1733400900.000100" })
    const cursor = remembering({ [POSTED]: { hash: hashOf(message()) }, [newer.ts]: { hash: hashOf(newer) } })

    const newestFirst = await readOn([get(FIRST_PAGE, json(page([newer, message()], true)))], cursor)
    const oldestFirst = await readOn([get(FIRST_PAGE, json(page([message(), newer], true)))], cursor)

    expect([newestFirst.read.walk.next, oldestFirst.read.walk.next]).toEqual([POSTED, POSTED])
  })

  test("asks for as many messages a page as the account's options say", async () => {
    const cursor = remembering({ [POSTED]: { hash: hashOf(message()) } })
    const small = FIRST_PAGE.replace("limit=200", "limit=2")

    const { read } = await readOn([get(small, json(page([message()], true)))], cursor, planned(), 2)

    expect(read.walk).toMatchObject({ next: POSTED, read: false })
  })

  test("keeps a walk that was not whole so, whatever its later pages say", async () => {
    const cursor = remembering({ [POSTED]: { hash: hashOf(message()) } })
    const broken = { ...planned(), whole: false }

    const { read } = await readOn([get(FIRST_PAGE, json(page([message()])))], cursor, broken)

    expect(read.walk).toMatchObject({ read: true, whole: false })
  })

  test("goes on after an empty page while has_more is true by Slack's cursor, with the same latest", async () => {
    const empty = await readOn([get(FIRST_PAGE, json(page([], true, "dXNlcjpVMEc5V0ZYTlo=")))], remembering())
    const byCursor = `${FIRST_PAGE}&cursor=dXNlcjpVMEc5V0ZYTlo%3D`

    const next = await readOn([get(byCursor, json(page([message()]))), info(MAYA, json(MAYA_INFO))], remembering(), empty.read.walk)

    expect(empty.read.walk).toMatchObject({ next: null, pageCursor: "dXNlcjpVMEc5V0ZYTlo=", read: false, whole: true })
    expect(next.read.events).toStrictEqual([upsertOf(message(), POSTED)])
    expect(next.read.walk).toMatchObject({ next: POSTED, pageCursor: null, read: true, whole: true })
  })

  test("takes an empty page that says there is more and gives no cursor for a range that cannot be read whole", async () => {
    for (const nextCursor of ["", undefined, null]) {
      const metadata = nextCursor === undefined ? {} : { response_metadata: { next_cursor: nextCursor } }
      const reply = { ok: true, messages: [], has_more: true, ...metadata }
      const { read } = await readOn([get(FIRST_PAGE, json(reply))], remembering())

      expect(read.walk).toMatchObject({ next: null, pageCursor: null, read: true, whole: false })
    }
  })

  test("ends the range where has_more is false, whole, whatever cursor Slack gives", async () => {
    const cursor = remembering({ [POSTED]: { hash: hashOf(message()) } })
    const ended = await readOn([get(FIRST_PAGE, json(page([message()], false, "bmV4dF90czoxNTEyMDg1ODYxMDAwNTQz")))], cursor)
    const empty = await readOn([get(FIRST_PAGE, json(page([], false, "bmV4dF90czoxNTEyMDg1ODYxMDAwNTQz")))], cursor)

    expect(ended.read.walk).toMatchObject({ next: POSTED, pageCursor: null, read: true, whole: true })
    expect(empty.read.walk).toMatchObject({ next: null, pageCursor: null, read: true, whole: true })
  })

  test("takes a cursor Slack no longer takes for a range read but not whole, and a conversation gone for stream_gone", async () => {
    const byCursor = `${FIRST_PAGE}&cursor=dXNlcjpVMEc5V0ZYTlo%3D`
    const walk = { ...planned(), pageCursor: "dXNlcjpVMEc5V0ZYTlo=" }
    const cursor = remembering({ [POSTED]: { hash: hashOf(message()) } })

    const { read } = await readOn([get(byCursor, json({ ok: false, error: "invalid_cursor" }))], cursor, walk)
    const gone = await Promise.all(
      ["channel_not_found", "not_in_channel"].map((error) => failureOf(readOn([get(FIRST_PAGE, json({ ok: false, error }))], cursor)))
    )

    expect(read).toStrictEqual({
      events: [],
      failures: [],
      memory: { messages: cursor.messages, threads: {} },
      walk: { ...walk, pageCursor: null, read: true, whole: false }
    })
    expect(gone.every((failure) => failure instanceof StreamGoneError)).toBe(true)
  })
})
