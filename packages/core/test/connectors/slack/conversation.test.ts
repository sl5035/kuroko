import { describe, expect, test } from "vitest"
import { cursorSchema, type Batch, type Cursor, type SourceEvent } from "../../../src/connectors/contract"
import { ForbiddenError, StreamGoneError } from "../../../src/connectors/errors"
import { conversationPace } from "../../../src/connectors/slack/client"
import { syncConversation, type ConversationSeams } from "../../../src/connectors/slack/conversation"
import { readCursor, type ConversationCursor, type Walk } from "../../../src/connectors/slack/cursor"
import { contentHash, messageEvent, type Place } from "../../../src/connectors/slack/mapping"
import type { SlackMessage } from "../../../src/connectors/slack/schemas"
import type { Names } from "../../../src/connectors/slack/text"
import {
  SLACK_WORKSPACE,
  type RecordedExchange,
  type RecordedResponse,
  type SlackWorkspaceMessage,
  type TestPlatform
} from "../../../src/testing/index"
import { askedOf, authTest, clientOf, failureOf, get, json, NEVER, platformAnswering, platformOn, wordOf } from "./scripted"

// Slack's replies here are written from its reference as it stood on 2026-12-06, not recorded: auth.test, users.info, and
// conversations.info, history and replies. Made up: Maya and Theo of tallybrook.slack.com, `ledger`, and two direct messages.

/** The window's end of a run that starts where every test's clock stands, and 5,000 ms before it, where its walks stop. */
const END = "2024-12-06T12:00:00.000Z"
const TOP = "1733486395.000000"
/** The same a minute on, for the run that follows. */
const A_MINUTE_ON = "2024-12-06T12:01:00.000Z"
const TOP_A_MINUTE_ON = "1733486455.000000"
/** How far back a walk planned at END reaches: a backfill 90 days, a look-back 14 days, a poll 72 hours; and a poll a minute on. */
const BACKFILL_OLDEST = "1725710400.000000"
const LOOK_BACK_OLDEST = "1732276800.000000"
const POLL_OLDEST = "1733227200.000000"
const POLL_OLDEST_A_MINUTE_ON = "1733227260.000000"
/** A walk planned a minute before END: when, and its bounds as a poll and as a look-back. */
const A_MINUTE_BEFORE = "2024-12-06T11:59:00.000Z"
const TOP_A_MINUTE_BEFORE = "1733486335.000000"
const POLL_OLDEST_A_MINUTE_BEFORE = "1733227140.000000"
const LOOK_BACK_OLDEST_A_MINUTE_BEFORE = "1732276740.000000"
/** Where the poll under way goes on: before the post of the bot its first page held. */
const NEXT_A_MINUTE_BEFORE = "1733486325.000000"

const WORKSPACE = "https://tallybrook.slack.com/"
const MAYA = "U0123ABCD"
const THEO = "W0456EFGH"
const LEDGER: Place = { id: "C0123ABCD", name: "ledger", visibility: "private", workspaceUrl: WORKSPACE }
const WITH_THEO: Place = { id: "D0123ABCD", name: "Theo Brandt", visibility: "dm", workspaceUrl: WORKSPACE }
const AMONG_THREE: Place = { id: "G0123ABCD", name: null, visibility: "dm", workspaceUrl: WORKSPACE }

const PEOPLE = new Map([
  [MAYA, "Maya Okafor"],
  [THEO, "Theo Brandt"]
])
/** The names a read finds, for the events a test expects. */
const NAMES: Names = { user: (id) => PEOPLE.get(id) ?? null, conversation: (id) => (id === LEDGER.id ? "ledger" : null) }
/** What users.info answers of Maya, and of Theo. */
const MAYA_INFO = {
  ok: true,
  user: { id: MAYA, name: "mokafor", real_name: "Maya Okafor", profile: { real_name: "Maya Okafor", display_name: "Maya Okafor" } }
}
const THEO_INFO = { ok: true, user: { id: THEO, name: "tbrandt", profile: { real_name: "Theo Brandt", display_name: "" } } }
/** What auth.test answers for Maya's token. */
const ME = { ok: true, url: WORKSPACE, team: "Tallybrook", user: "mokafor", team_id: "T0123ABCD", user_id: MAYA }
/** What conversations.info answers of Maya's direct message with Theo, as Slack's example has one: no name, few flags. */
const WITH_THEO_INFO = {
  ok: true,
  channel: { id: WITH_THEO.id, created: 1507235627, is_im: true, is_org_shared: false, user: THEO, is_open: true, priority: 0 }
}
/** And of hers with Theo and Jonas, which Slack names by who is in it. */
const AMONG_THREE_INFO = {
  ok: true,
  channel: {
    id: AMONG_THREE.id,
    name: "mpdm-mokafor--tbrandt--jlinde-1",
    is_channel: false,
    is_group: true,
    is_im: false,
    is_mpim: true,
    is_private: true,
    is_archived: false,
    is_ext_shared: false
  }
}

// The scenario most tests walk: six first messages of `ledger` ten days before END, the newest two with a reply each, read
// two a page; and a seventh, three seconds before END, which only a walk planned after END reads.
const M1_TS = "1732622400.000100"
const M2_TS = "1732622460.000200"
const M3_TS = "1732622520.000300"
const M4_TS = "1732622580.000400"
const M5_TS = "1732622640.000500"
const R5_TS = "1732622700.000600"
const M6_TS = "1732622760.000700"
const R6_TS = "1732622820.000800"
const M7_TS = "1733486397.000900"
const M1 = message(M1_TS, THEO, "The ledger export runs nightly at two.")
const M2 = message(M2_TS, MAYA, "Can it run at one instead?")
const M3 = message(M3_TS, THEO, "Only once the backup window moves.")
const M4 = message(M4_TS, MAYA, "Then the backup window moves.")
const M5 = message(M5_TS, MAYA, "Who owns the backup window?", { thread_ts: M5_TS, reply_count: 1, latest_reply: R5_TS })
const R5 = message(R5_TS, THEO, "Platform does, since the spring.", { thread_ts: M5_TS })
const M6 = message(M6_TS, THEO, "The export moves to one from Monday.", { thread_ts: M6_TS, reply_count: 1, latest_reply: R6_TS })
const R6 = message(R6_TS, MAYA, "Thanks, I will tell finance.", { thread_ts: M6_TS })
const M7 = message(M7_TS, MAYA, "Finance agreed to the new time.")

// Thirty people no read has asked about yet, each the writer of one of thirty messages a second apart, which one page holds.
const STRANGERS = Array.from({ length: 30 }, (_, index) => `U${String(index + 1).padStart(8, "0")}`)
const BY_STRANGERS = STRANGERS.map((user, index) => message(tsAt(1733400000 + index), user, `Note ${index + 1} on the export.`))
const STRANGERS_NEWEST_FIRST = STRANGERS.toReversed()
/** The 17th message of the thirty, newest first. */
const SEVENTEENTH_TS = tsAt(1733400013)

/** The three pages of the backfill planned at END, and the page of the poll planned a minute on. */
const P1 = historyAt(BACKFILL_OLDEST, TOP, 2)
const P2 = historyAt(BACKFILL_OLDEST, M5_TS, 2)
const P3 = historyAt(BACKFILL_OLDEST, M3_TS, 2)
const Q1 = historyAt(POLL_OLDEST_A_MINUTE_ON, TOP_A_MINUTE_ON, 2)
const THREAD_M6 = repliesAt(M6_TS, TOP, 2)
const THREAD_M5 = repliesAt(M5_TS, TOP, 2)
const LOOK_UP = ["auth.test", `conversations.info?channel=${LEDGER.id}`]

/** What the backfill planned at END asks, in its order, and Slack's answers. */
const FIRST_RUN: RecordedExchange[] = [
  authTest(json(ME)),
  get(`conversations.info?channel=${LEDGER.id}`, ledgerInfo()),
  get(P1, json(page([M6, M5], true))),
  info(THEO, json(THEO_INFO)),
  info(MAYA, json(MAYA_INFO)),
  get(THREAD_M6, json(page([M6, R6]))),
  get(THREAD_M5, json(page([M5, R5]))),
  get(P2, json(page([M4, M3], true))),
  get(P3, json(page([M2, M1])))
]
/** What the poll planned a minute on asks, and Slack's answers. */
const SECOND_RUN: RecordedExchange[] = [get(Q1, json(page([M7]))), info(MAYA, json(MAYA_INFO))]

/** What memory holds of `ledger` once the backfill has walked it. */
const WALKED: Pick<ConversationCursor, "messages" | "threads"> = {
  messages: {
    [M6_TS]: { hash: hashOf(M6), replies: 1, latestReply: R6_TS },
    [M5_TS]: { hash: hashOf(M5), replies: 1, latestReply: R5_TS },
    [M4_TS]: { hash: hashOf(M4) },
    [M3_TS]: { hash: hashOf(M3) },
    [M2_TS]: { hash: hashOf(M2) },
    [M1_TS]: { hash: hashOf(M1) }
  },
  threads: { [M6_TS]: { [R6_TS]: { hash: hashOf(R6) } }, [M5_TS]: { [R5_TS]: { hash: hashOf(R5) } } }
}
/** `ledger` as the backfill planned at END looked it up. */
const LOOKED_UP_AT_END = { name: "ledger", visibility: "private" as const, workspaceUrl: WORKSPACE, at: END }

/** What a walk that looked `ledger` up an hour before END left two minutes before it: the place, and nothing remembered. */
const KNOWN: ConversationCursor = {
  v: 1,
  place: { name: "ledger", visibility: "private", workspaceUrl: WORKSPACE, at: "2024-12-06T11:00:00.000Z" },
  caughtUp: true,
  walkedAt: "2024-12-06T11:58:00.000Z",
  lookedBackAt: "2024-12-06T11:00:00.000Z",
  walk: null,
  messages: {},
  threads: {}
}

/**
 * A poll planned a minute before END, a message a page, that read its first page, a post of the bot: its run then waited, 30,000 ms
 * ahead of its clock.
 */
function pollUnderWay(): Walk {
  return {
    kind: "poll",
    oldest: POLL_OLDEST_A_MINUTE_BEFORE,
    latest: TOP_A_MINUTE_BEFORE,
    plannedAt: A_MINUTE_BEFORE,
    next: NEXT_A_MINUTE_BEFORE,
    pageCursor: null,
    read: false,
    whole: true,
    threads: [],
    seen: [],
    missedReplies: {},
    repliesJudged: 0,
    paceUntil: "2024-12-06T11:59:30.000Z",
    counts: { pages: 1, threads: 0, upserts: 0, skipped: 1 },
    names: {}
  }
}

/** A message a person wrote, as history or a thread shows it. */
function message(ts: string, user: string, text: string, members: Partial<SlackMessage> = {}): SlackMessage {
  return { ts, user, text, ...members }
}

/** A post of the export's bot, as history shows one: it is left out, and nothing of it is remembered. */
function botPost(seconds: number): unknown {
  return {
    type: "message",
    subtype: "bot_message",
    bot_id: "B0123ABCD",
    username: "ledger-export",
    text: "Export done.",
    ts: tsAt(seconds)
  }
}

/** The ts of a whole second. */
function tsAt(seconds: number): string {
  return `${seconds}.000000`
}

/** The address of a page of a conversation's history after `/api/`, asked between a walk's bounds, `limit` messages a page. */
function historyAt(oldest: string, latest: string, limit = 200, channel = LEDGER.id): string {
  return `conversations.history?channel=${channel}&limit=${limit}&oldest=${oldest}&latest=${latest}&inclusive=false`
}

/** The address of the first page of a thread of `ledger` after `/api/`, asked up to a walk's latest. */
function repliesAt(parent: string, latest: string, limit = 200): string {
  return `conversations.replies?channel=${LEDGER.id}&ts=${parent}&limit=${limit}&latest=${latest}&inclusive=true`
}

/** A page as Slack writes one, of history or of a thread; Slack gives the cursor of the next where more follow. */
function page(messages: unknown[], hasMore = false): unknown {
  return { ok: true, messages, has_more: hasMore, response_metadata: { next_cursor: hasMore ? "bmV4dF90czoxNTEyMDg1ODYxMDAwNTQz" : "" } }
}

/**
 * The pages a walk between `oldest` and `latest` asks for, `count` of them, each holding one post of the bot ten seconds older
 * than the last; the last page says more follow unless `ends`.
 */
function botPages(oldest: string, latest: string, count: number, ends = false): RecordedExchange[] {
  const newest = Number(latest.slice(0, 10))
  return Array.from({ length: count }, (_, index) => {
    const before = index === 0 ? latest : tsAt(newest - index * 10)
    const more = !ends || index < count - 1
    return get(historyAt(oldest, before, 1), json(page([botPost(newest - (index + 1) * 10)], more)))
  })
}

/** users.info of one person, and Slack's answer. */
function info(id: string, response: RecordedResponse): RecordedExchange {
  return get(`users.info?user=${id}`, response)
}

/** users.info of one of the thirty strangers, whom Slack names by their id. */
function named(user: string): RecordedExchange {
  return info(user, json({ ok: true, user: { id: user, name: user.toLowerCase(), profile: { real_name: user } } }))
}

/** The page of the backfill planned at END that holds the strangers' messages, or `messages`, older than `latest`, newest first. */
function strangersBefore(latest: string, messages = BY_STRANGERS): RecordedExchange {
  return get(historyAt(BACKFILL_OLDEST, latest), json(page(messages.filter(({ ts }) => ts < latest).toReversed())))
}

/** What conversations.info answers of `ledger`: private, with members the walk does not read, unless `members` say otherwise. */
function ledgerInfo(members: Record<string, unknown> = {}): RecordedResponse {
  const flags = { is_channel: true, is_group: false, is_im: false, is_mpim: false, is_private: true, is_archived: false, is_general: false }
  const shared = { is_shared: false, is_org_shared: false, is_pending_ext_shared: false, is_ext_shared: false }
  return json({ ok: true, channel: { id: LEDGER.id, name: "ledger", ...flags, ...shared, created: 1654868334, creator: MAYA, ...members } })
}

/** The hash of what a message carries in a conversation of `visibility`, private unless said otherwise. */
function hashOf(sent: SlackMessage, visibility: Place["visibility"] = "private"): string {
  return contentHash(sent, visibility)
}

/** The upsert a read of `place`, `ledger` unless said otherwise, yields of a message, under its ts unless `version` says otherwise. */
function upsertOf(sent: SlackMessage, via: SourceEvent["via"], { version = sent.ts, place = LEDGER } = {}): SourceEvent {
  return messageEvent(place, sent, { version, names: NAMES, via })
}

/** A cursor as the store hands it back: the JSON it was written as, read again. */
function stored(cursor: Cursor | null): Cursor | null {
  return cursor === null ? null : cursorSchema.parse(JSON.parse(JSON.stringify(cursor)))
}

interface Run {
  batches: Batch[]
  failure: unknown
}

/** How a run is made: of `ledger`, 200 messages a page, at one conversation's pace and with no direct message, unless said otherwise. */
interface RunOptions extends Partial<ConversationSeams> {
  conversation?: string
  /** Ends the run after this many batches, as a process that dies there does. */
  stop?: number
  signal?: AbortSignal
}

/** One run of a conversation from `cursor` as the store hands it back, up to the window that ends where the clock stands. */
async function run(platform: TestPlatform, cursor: Cursor | null, options: RunOptions = {}): Promise<Run> {
  const { conversation = LEDGER.id, stop = Infinity, signal = NEVER, ...rest } = options
  const seams = {
    client: clientOf(platform),
    clock: platform.clock,
    logger: platform.logger,
    since: null,
    directMessages: false,
    pace: conversationPace(1),
    ...rest
  }
  const window = { end: new Date(platform.clock.now()).toISOString() }
  const batches: Batch[] = []
  try {
    for await (const batch of syncConversation(seams, conversation, stored(cursor), window, signal)) {
      batches.push(batch)
      if (batches.length === stop) break
    }
    return { batches, failure: undefined }
  } catch (err) {
    return { batches, failure: err }
  }
}

/** The cursor of a run's last batch. */
function lastCursor({ batches }: Run): Cursor {
  const batch = batches.at(-1)
  if (batch === undefined) throw new Error("the run yielded no batch")
  return batch.cursor
}

/** Every event the runs yielded, in their order. */
function eventsOf(...runs: Run[]): SourceEvent[] {
  return runs.flatMap(({ batches }) => batches.flatMap(({ events }) => events))
}

/** The version of every event a run yielded, in their order. */
function versionsOf(run: Run): string[] {
  return eventsOf(run).map(({ sourceVersion }) => sourceVersion)
}

/** What each walk that ended on the platform told of itself, in their order. */
function walksEnded(platform: TestPlatform): unknown[] {
  return platform.logger.records.filter(({ event }) => event === "walk_ended").map(({ fields }) => fields)
}

/** The backfill of `ledger` at END, two messages a page, and the run a minute on, on one platform. */
async function backfillAndPoll(): Promise<{ first: Run; second: Run; platform: TestPlatform }> {
  const platform = platformOn([...FIRST_RUN, ...SECOND_RUN])
  const first = await run(platform, null, { pageSize: 2 })
  platform.clock.advance(60_000)
  const second = await run(platform, lastCursor(first), { pageSize: 2 })
  platform.http.assertAllUsed()
  return { first, second, platform }
}

describe("the walk of a Slack conversation", () => {
  test("reads three pages of two messages as three batches, each page with the threads it made due, and resumes after each", async () => {
    const platform = platformOn(FIRST_RUN)

    const { batches, failure } = await run(platform, null, { pageSize: 2 })

    expect(failure).toBeUndefined()
    expect(askedOf(platform)).toEqual([...LOOK_UP, P1, `users.info?user=${THEO}`, `users.info?user=${MAYA}`, THREAD_M6, THREAD_M5, P2, P3])
    expect(batches.map(({ events }) => events)).toStrictEqual([
      [upsertOf(M6, "backfill"), upsertOf(M5, "backfill"), upsertOf(R6, "backfill"), upsertOf(R5, "backfill")],
      [upsertOf(M4, "backfill"), upsertOf(M3, "backfill")],
      [upsertOf(M2, "backfill"), upsertOf(M1, "backfill")]
    ])
    expect(batches.every(({ failures, resumeAt }) => failures.length === 0 && resumeAt === undefined)).toBe(true)
    // Seven requests went before the first batch: the walk owes them, 1,500 ms each.
    expect(batches[0]?.cursor).toStrictEqual({
      v: 1,
      place: LOOKED_UP_AT_END,
      caughtUp: false,
      walkedAt: null,
      lookedBackAt: null,
      walk: {
        kind: "backfill",
        oldest: BACKFILL_OLDEST,
        latest: TOP,
        plannedAt: END,
        next: M5_TS,
        pageCursor: null,
        read: false,
        whole: true,
        threads: [],
        seen: [M6_TS, M5_TS],
        missedReplies: {},
        repliesJudged: 0,
        paceUntil: "2024-12-06T12:00:10.500Z",
        counts: { pages: 1, threads: 2, upserts: 4, skipped: 0 },
        names: { [THEO]: "Theo Brandt", [MAYA]: "Maya Okafor" }
      },
      messages: { [M6_TS]: WALKED.messages[M6_TS], [M5_TS]: WALKED.messages[M5_TS] },
      threads: WALKED.threads
    })
    // The walk that reads its range ends in the batch of its last request, and plans from when it was planned.
    expect(batches[2]?.cursor).toStrictEqual({
      v: 1,
      place: LOOKED_UP_AT_END,
      caughtUp: true,
      walkedAt: END,
      lookedBackAt: END,
      walk: null,
      ...WALKED
    })
    // Its end tells what the whole walk read, in counts alone.
    const counted = { kind: "backfill", pages: 3, threads: 2, upserts: 8, skipped: 0, deletions: 0, held: 0, whole: true }
    expect(walksEnded(platform)).toEqual([counted])

    for (const [after, rest] of [
      [0, [P2, P3]],
      [1, [P3]]
    ] as const) {
      const again = platformOn(FIRST_RUN.slice(7 + after))
      const resumed = await run(again, batches[after]?.cursor ?? null, { pageSize: 2 })
      // A run that goes on with the walk asks nothing it asked before the batch it resumes after, nor a name the walk asked.
      expect(askedOf(again)).toEqual(rest)
      expect(resumed.batches.map(({ events }) => events)).toStrictEqual(batches.slice(after + 1).map(({ events }) => events))
      expect(lastCursor(resumed)).toStrictEqual(batches[2]?.cursor)
      expect(walksEnded(again)).toEqual([counted])
    }
  })

  test("ends at one cursor whether a run is cut after any batch and the next follows a minute on, or a run goes through", async () => {
    const whole = await backfillAndPoll()

    for (const stop of [1, 2]) {
      // A run that goes on after another was cut asks for no name the walk asked; the walk planned after it asks its own.
      const platform = platformOn([...FIRST_RUN, ...SECOND_RUN])
      const cut = await run(platform, null, { pageSize: 2, stop })
      platform.clock.advance(60_000)
      const after = await run(platform, lastCursor(cut), { pageSize: 2 })

      platform.http.assertAllUsed()
      expect(cut.batches).toHaveLength(stop)
      expect(JSON.stringify(lastCursor(after))).toBe(JSON.stringify(lastCursor(whole.second)))
      expect(eventsOf(cut, after)).toStrictEqual(eventsOf(whole.first, whole.second))
    }
    expect(lastCursor(whole.second)).toStrictEqual({
      v: 1,
      place: LOOKED_UP_AT_END,
      caughtUp: true,
      walkedAt: A_MINUTE_ON,
      lookedBackAt: END,
      walk: null,
      messages: { ...WALKED.messages, [M7_TS]: { hash: hashOf(M7) } },
      threads: WALKED.threads
    })
  })

  test("yields a backfill's events as backfill and the next walk's as poll, which looks nothing up", async () => {
    const { first, second, platform } = await backfillAndPoll()

    expect(eventsOf(first).every(({ via }) => via === "backfill")).toBe(true)
    expect(eventsOf(second)).toStrictEqual([upsertOf(M7, "poll")])
    expect(askedOf(platform).slice(FIRST_RUN.length)).toEqual([Q1, `users.info?user=${MAYA}`])
  })

  test("with one conversation, ends its batch before a walk's 21st request with the time 1,500 ms on, and goes on no sooner", async () => {
    const platform = platformOn(botPages(POLL_OLDEST, TOP, 21))

    const first = await run(platform, KNOWN, { pageSize: 1 })

    // On a clock that stands, twenty requests go and the read ends: a page a batch, the last with the time it may go on.
    expect(first.failure).toBeUndefined()
    expect(askedOf(platform)).toHaveLength(20)
    expect(first.batches.map(({ resumeAt }) => resumeAt)).toEqual([...Array<undefined>(19).fill(undefined), "2024-12-06T12:00:01.500Z"])
    expect(lastCursor(first)).toMatchObject({ walk: { next: tsAt(1733486195), paceUntil: "2024-12-06T12:00:30.000Z" } })

    platform.clock.advance(1_499)
    const early = await run(platform, lastCursor(first), { pageSize: 1 })
    platform.clock.advance(1)
    const due = await run(platform, lastCursor(first), { pageSize: 1 })

    expect(early.batches).toStrictEqual([{ events: [], cursor: lastCursor(first), failures: [], resumeAt: "2024-12-06T12:00:01.500Z" }])
    expect(askedOf(platform)).toHaveLength(21)
    // At 1,500 ms the 21st goes, and the 22nd waits 1,500 ms more.
    expect(askedOf(platform).at(-1)).toBe(historyAt(POLL_OLDEST, tsAt(1733486195), 1))
    expect(due.batches.map(({ resumeAt }) => resumeAt)).toEqual(["2024-12-06T12:00:03.000Z"])
  })

  test("with three conversations, ends its batch before the 7th request with the time 4,500 ms on, and asks a name once a walk", async () => {
    const platform = platformOn(FIRST_RUN.slice(0, 7))
    const pace = conversationPace(3)

    const first = await run(platform, null, { pageSize: 2, pace })
    const askedFirst = askedOf(platform)
    platform.clock.advance(4_500)
    const second = await run(platform, lastCursor(first), { pageSize: 2, pace })

    expect(askedFirst).toEqual([...LOOK_UP, P1, `users.info?user=${THEO}`, `users.info?user=${MAYA}`, THREAD_M6])
    expect(first.batches).toHaveLength(1)
    expect(first.batches[0]).toMatchObject({
      events: [upsertOf(M6, "backfill"), upsertOf(M5, "backfill"), upsertOf(R6, "backfill")],
      resumeAt: "2024-12-06T12:00:04.500Z",
      cursor: { walk: { threads: [M5_TS], paceUntil: "2024-12-06T12:00:27.000Z", names: { [THEO]: "Theo Brandt", [MAYA]: "Maya Okafor" } } }
    })
    // The thread left over is read before the next page, with the name the walk asked in its first run, and the page then waits.
    expect(askedOf(platform).slice(askedFirst.length)).toEqual([THREAD_M5])
    expect(second.batches).toHaveLength(1)
    expect(second.batches[0]).toMatchObject({
      events: [upsertOf(R5, "backfill")],
      resumeAt: "2024-12-06T12:00:09.000Z",
      cursor: { walk: { threads: [], next: M5_TS, paceUntil: "2024-12-06T12:00:31.500Z" } }
    })
    platform.http.assertAllUsed()
  })

  test("stores what a page's names let it judge within the pace, and after a limit among them asks only for the rest", async () => {
    const limited = info(STRANGERS_NEWEST_FIRST[24] ?? "", json({ ok: false, error: "ratelimited" }, 429, { "retry-after": "30" }))
    const platform = platformOn([
      authTest(json(ME)),
      get(`conversations.info?channel=${LEDGER.id}`, ledgerInfo()),
      strangersBefore(TOP),
      ...STRANGERS_NEWEST_FIRST.slice(0, 17).map(named),
      strangersBefore(SEVENTEENTH_TS),
      ...STRANGERS_NEWEST_FIRST.slice(17, 24).map(named),
      limited,
      strangersBefore(SEVENTEENTH_TS),
      ...STRANGERS_NEWEST_FIRST.slice(17).map(named),
      // The walk that ends a minute on is followed by a poll, which finds the thirty as they were.
      get(historyAt(POLL_OLDEST_A_MINUTE_ON, TOP_A_MINUTE_ON), json(page(BY_STRANGERS.toReversed())))
    ])

    const first = await run(platform, null)
    const askedFirst = askedOf(platform).length
    platform.clock.advance(30_000)
    const limitedRun = await run(platform, lastCursor(first))
    const askedLimited = askedOf(platform).length
    platform.clock.advance(30_000)
    const last = await run(platform, lastCursor(first))

    platform.http.assertAllUsed()
    // On a clock that stands, the look-up, the page and 17 names are the 20 requests the pace lets go: the 18th message waits.
    expect(askedFirst).toBe(20)
    expect(first.batches.map(({ resumeAt }) => resumeAt)).toEqual(["2024-12-06T12:00:01.500Z"])
    expect(versionsOf(first)).toEqual(
      BY_STRANGERS.toReversed()
        .slice(0, 17)
        .map(({ ts }) => ts)
    )
    expect(lastCursor(first)).toMatchObject({ walk: { next: SEVENTEENTH_TS, read: false, counts: { pages: 1, upserts: 17 } } })
    // The 25th name meets Slack's limit, and that run stores nothing; the next asks for the page again from the 17th message.
    expect(wordOf(limitedRun.failure)).toBe("rate_limited")
    expect(limitedRun.batches).toHaveLength(0)
    expect(askedLimited - askedFirst).toBe(9)
    expect(askedOf(platform).slice(askedLimited, askedLimited + 2)).toEqual([
      historyAt(BACKFILL_OLDEST, SEVENTEENTH_TS),
      `users.info?user=${STRANGERS_NEWEST_FIRST[17] ?? ""}`
    ])
    expect(versionsOf(last)).toEqual(
      BY_STRANGERS.toReversed()
        .slice(17)
        .map(({ ts }) => ts)
    )
    expect(lastCursor(last)).toMatchObject({ caughtUp: true, walkedAt: A_MINUTE_ON, walk: null })
    expect(Object.keys(readCursor(lastCursor(last))?.messages ?? {})).toHaveLength(30)
  })

  test("judges the first message of a batch whatever its names cost, so a walk taken up at the time it asked moves on", async () => {
    const platform = platformOn([
      authTest(json(ME)),
      get(`conversations.info?channel=${LEDGER.id}`, ledgerInfo()),
      strangersBefore(TOP),
      ...STRANGERS_NEWEST_FIRST.slice(0, 18).map(named),
      strangersBefore(SEVENTEENTH_TS)
    ])

    const first = await run(platform, null)
    platform.clock.advance(1_500)
    const resumed = await run(platform, lastCursor(first))

    platform.http.assertAllUsed()
    // At 1,500 ms one request may go, the page; its first message's name goes too, and the second message waits for both.
    expect(askedOf(platform).slice(20)).toEqual([
      historyAt(BACKFILL_OLDEST, SEVENTEENTH_TS),
      `users.info?user=${STRANGERS_NEWEST_FIRST[17] ?? ""}`
    ])
    expect(resumed.batches.map(({ resumeAt }) => resumeAt)).toEqual(["2024-12-06T12:00:04.500Z"])
    expect(versionsOf(resumed)).toEqual([BY_STRANGERS[12]?.ts])
    expect(lastCursor(resumed)).toMatchObject({ walk: { next: BY_STRANGERS[12]?.ts, read: false, counts: { pages: 2, upserts: 18 } } })
  })

  test("asks for a message's names together or not at all, and where they would not all go, asks for the page again from it", async () => {
    // The 17th message also names a 31st person, so it needs two names where the pace lets one more request go.
    const newcomer = "U00000031"
    const messages = BY_STRANGERS.map((sent) => (sent.ts === SEVENTEENTH_TS ? { ...sent, text: `Note 14, for <@${newcomer}>.` } : sent))
    const fromSixteenth = tsAt(1733400014)
    const platform = platformOn([
      authTest(json(ME)),
      get(`conversations.info?channel=${LEDGER.id}`, ledgerInfo()),
      strangersBefore(TOP, messages),
      ...STRANGERS_NEWEST_FIRST.slice(0, 17).map(named),
      named(newcomer),
      strangersBefore(fromSixteenth, messages)
    ])

    const { batches, failure } = await run(platform, null)

    platform.http.assertAllUsed()
    expect(failure).toBeUndefined()
    expect(askedOf(platform).slice(19)).toEqual([
      historyAt(BACKFILL_OLDEST, fromSixteenth),
      `users.info?user=${STRANGERS_NEWEST_FIRST[16] ?? ""}`,
      `users.info?user=${newcomer}`
    ])
    // The first batch ends before the 17th message with no wait, since one request may still go: the page asked again is it.
    expect(batches.map(({ resumeAt }) => resumeAt)).toEqual([undefined, "2024-12-06T12:00:04.500Z"])
    expect(batches.map(({ events }) => events.map(({ sourceVersion }) => sourceVersion))).toEqual([
      messages
        .toReversed()
        .slice(0, 16)
        .map(({ ts }) => ts),
      [SEVENTEENTH_TS]
    ])
  })

  test("ends a walk planned before its window after 15 requests, plans the next at once on the same pace, and sends 5 more", async () => {
    const platform = platformOn([
      ...botPages(POLL_OLDEST_A_MINUTE_BEFORE, NEXT_A_MINUTE_BEFORE, 15, true),
      ...botPages(POLL_OLDEST, TOP, 5)
    ])

    const { batches, failure } = await run(platform, { ...KNOWN, walk: pollUnderWay() }, { pageSize: 1 })

    expect(failure).toBeUndefined()
    expect(askedOf(platform)).toHaveLength(20)
    expect(batches).toHaveLength(20)
    // The batch of the walk's last request ends it, a poll's end leaving the look-back's time, and holds the next.
    expect(batches[14]?.cursor).toStrictEqual({
      ...KNOWN,
      walkedAt: A_MINUTE_BEFORE,
      walk: {
        kind: "poll",
        oldest: POLL_OLDEST,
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
        paceUntil: "2024-12-06T12:00:22.500Z",
        counts: { pages: 0, threads: 0, upserts: 0, skipped: 0 },
        names: {}
      }
    })
    expect(batches.map(({ resumeAt }) => resumeAt)).toEqual([...Array<undefined>(19).fill(undefined), "2024-12-06T12:00:01.500Z"])
    expect(batches[19]?.cursor).toMatchObject({ walk: { plannedAt: END, paceUntil: "2024-12-06T12:00:30.000Z" } })
  })

  test("in a first read the pace holds after each request, asks each person's name once, and a page again only for a new name", async () => {
    // Three people take turns in 30 first messages, ten days before END; three of them have a reply by each of the other two.
    const people = [MAYA, THEO, "U0789IJKL"]
    const firsts = Array.from({ length: 30 }, (_, index): SlackWorkspaceMessage => {
      const ts = tsAt(1732622400 + index * 60)
      return { conversation: LEDGER.id, ts, user: people[index % 3] ?? MAYA, text: `Ledger note ${index}.` }
    })
    const replies = [5, 15, 25].flatMap((index) =>
      [1, 2].map((later): SlackWorkspaceMessage => {
        const first = firsts[index] ?? { ts: TOP }
        const ts = tsAt(1732622400 + index * 60 + later * 10)
        return { conversation: LEDGER.id, ts, user: people[(index + later) % 3] ?? MAYA, text: "Agreed.", threadTs: first.ts }
      })
    )
    const platform = platformAnswering({ ...SLACK_WORKSPACE, messages: [...firsts, ...replies] })
    // With twenty conversations, each request but a run's first waits 30,000 ms: every run is taken up when it asked.
    const options = { pageSize: 10, pace: conversationPace(20) }

    const runs = [await run(platform, null, options)]
    for (let last = runs[0]; last?.batches.at(-1)?.resumeAt !== undefined && runs.length < 100; last = runs.at(-1)) {
      platform.clock.advance(Date.parse(last.batches.at(-1)?.resumeAt ?? END) - platform.clock.now())
      runs.push(await run(platform, lastCursor(last), options))
    }

    const methods = askedOf(platform).map((asked) => asked.split("?")[0])
    expect(runs.map(({ failure }) => failure).filter((failure) => failure !== undefined)).toEqual([])
    expect(eventsOf(...runs)).toHaveLength(36)
    expect(lastCursor(runs.at(-1) ?? { batches: [], failure: undefined })).toMatchObject({ caughtUp: true, walk: null })
    // The backfill's three pages, its first asked again from each of the two people its first run had no name for, and the page
    // of the poll planned at once after it, which ends the read.
    expect(
      Object.fromEntries(
        ["auth.test", "conversations.info", "conversations.history", "conversations.replies", "users.info"].map((method) => [
          method,
          methods.filter((asked) => asked === method).length
        ])
      )
    ).toEqual({
      "auth.test": 1,
      "conversations.info": 1,
      "conversations.history": 6,
      "conversations.replies": 3,
      "users.info": 3
    })
  })

  test("plans a walk the pace held before its first request again for the run that sends it, which then ends read through", async () => {
    // With twenty conversations no request goes ahead of the pace: the poll under way sends its last page, and the next waits.
    const pace = conversationPace(20)
    const platform = platformOn([
      ...botPages(POLL_OLDEST_A_MINUTE_BEFORE, NEXT_A_MINUTE_BEFORE, 1, true),
      get(historyAt(POLL_OLDEST_A_MINUTE_ON, TOP_A_MINUTE_ON, 1), json(page([])))
    ])

    const ended = await run(platform, { ...KNOWN, walk: { ...pollUnderWay(), paceUntil: END } }, { pageSize: 1, pace })
    platform.clock.advance(60_000)
    const next = await run(platform, lastCursor(ended), { pageSize: 1, pace })

    // The poll planned at once after it waits 30,000 ms before its first request, and is taken up a minute on.
    expect(ended.failure).toBeUndefined()
    expect(ended.batches.map(({ resumeAt }) => resumeAt)).toEqual(["2024-12-06T12:00:30.000Z"])
    expect(lastCursor(ended)).toMatchObject({ walkedAt: A_MINUTE_BEFORE, walk: { plannedAt: END, counts: { pages: 0 } } })
    // That run plans it for its own window: its one page ends it, with no walk planned after it and no wait.
    expect(next.failure).toBeUndefined()
    platform.http.assertAllUsed()
    expect(next.batches).toStrictEqual([{ events: [], failures: [], cursor: { ...KNOWN, walkedAt: A_MINUTE_ON } }])
  })

  test("yields a walk's end before the walk planned at once looks the conversation up: after a wait the pace asks, or before a refusal", async () => {
    // The daily look-back is due at END and was not a minute before, when the walk under way was planned as a poll.
    const daily = { name: "ledger", visibility: "private" as const, workspaceUrl: WORKSPACE, at: "2024-12-05T12:00:00.000Z" }
    const underWay: ConversationCursor = { ...KNOWN, place: daily, lookedBackAt: daily.at, walk: pollUnderWay() }
    const longWalk = platformOn(botPages(POLL_OLDEST_A_MINUTE_BEFORE, NEXT_A_MINUTE_BEFORE, 20, true))
    const shortWalk = platformOn([
      ...botPages(POLL_OLDEST_A_MINUTE_BEFORE, NEXT_A_MINUTE_BEFORE, 1, true),
      authTest(json(ME)),
      get(`conversations.info?channel=${LEDGER.id}`, ledgerInfo({ is_ext_shared: true }))
    ])
    const passing = platformOn([
      ...botPages(POLL_OLDEST_A_MINUTE_BEFORE, NEXT_A_MINUTE_BEFORE, 1, true),
      ...FIRST_RUN.slice(0, 2),
      get(historyAt(LOOK_BACK_OLDEST, TOP, 1), json(page([])))
    ])

    const waited = await run(longWalk, underWay, { pageSize: 1 })
    const refused = await run(shortWalk, underWay, { pageSize: 1 })
    const passed = await run(passing, underWay, { pageSize: 1 })

    const lookingBack = (paceUntil: string): ConversationCursor => ({
      ...underWay,
      walkedAt: A_MINUTE_BEFORE,
      walk: {
        ...pollUnderWay(),
        kind: "lookBack",
        oldest: LOOK_BACK_OLDEST,
        latest: TOP,
        plannedAt: END,
        next: null,
        paceUntil,
        counts: { pages: 0, threads: 0, upserts: 0, skipped: 0 }
      }
    })
    // Twenty requests ended the walk: the look-up waits 1,500 ms, as a page would, with the end stored before it.
    expect(askedOf(longWalk)).toHaveLength(20)
    expect(waited.batches).toHaveLength(20)
    expect(waited.batches[19]).toMatchObject({ events: [], failures: [], resumeAt: "2024-12-06T12:00:01.500Z" })
    expect(waited.batches[19]?.cursor).toStrictEqual(lookingBack("2024-12-06T12:00:30.000Z"))
    expect(refused.failure).toBeInstanceOf(ForbiddenError)
    expect(refused.batches.map(({ cursor }) => cursor)).toStrictEqual([lookingBack("2024-12-06T12:00:01.500Z")])
    shortWalk.http.assertAllUsed()
    // A look-up that passes goes in one batch with the page after it.
    expect(passed.failure).toBeUndefined()
    passing.http.assertAllUsed()
    expect(passed.batches.map(({ cursor }) => cursor)).toStrictEqual([
      lookingBack("2024-12-06T12:00:01.500Z"),
      { ...underWay, place: LOOKED_UP_AT_END, walkedAt: END, lookedBackAt: END, walk: null }
    ])
  })

  test("ends a walk whose last request is a thread left from an earlier run in that thread's batch, before the next walk's page", async () => {
    // A look-back planned a minute before END, which read its one page and waited before that page's thread.
    const lookedUp = { name: "ledger", visibility: "private" as const, workspaceUrl: WORKSPACE, at: A_MINUTE_BEFORE }
    const lookBack: Walk = {
      ...pollUnderWay(),
      kind: "lookBack",
      oldest: LOOK_BACK_OLDEST_A_MINUTE_BEFORE,
      next: M6_TS,
      read: true,
      threads: [M6_TS],
      seen: [M6_TS],
      counts: { pages: 1, threads: 0, upserts: 0, skipped: 0 }
    }
    const cursor: ConversationCursor = {
      ...KNOWN,
      place: lookedUp,
      walkedAt: "2024-12-05T11:00:00.000Z",
      lookedBackAt: "2024-12-05T11:00:00.000Z",
      walk: lookBack,
      messages: { [M6_TS]: { hash: hashOf(M6) } }
    }
    const platform = platformOn([
      get(repliesAt(M6_TS, TOP_A_MINUTE_BEFORE), json(page([M6, R6]))),
      info(MAYA, json(MAYA_INFO)),
      get(historyAt(POLL_OLDEST, TOP), json(page([])))
    ])

    const { batches, failure } = await run(platform, cursor)

    expect(failure).toBeUndefined()
    platform.http.assertAllUsed()
    expect(batches.map(({ events }) => events)).toStrictEqual([[upsertOf(R6, "poll")], []])
    expect(batches[0]?.cursor).toMatchObject({ walkedAt: A_MINUTE_BEFORE, lookedBackAt: A_MINUTE_BEFORE, walk: { plannedAt: END } })
    expect(batches[1]?.cursor).toMatchObject({ walkedAt: END, lookedBackAt: A_MINUTE_BEFORE, walk: null })
  })

  test("counts each request of a look-up in the pace, a direct message's other person's name too, and its page then waits", async () => {
    // With twenty conversations a request waits for the one before it: the look-up's go together, and the page waits for them.
    const pace = conversationPace(20)
    const channel = platformOn(FIRST_RUN.slice(0, 2))
    const direct = platformOn([
      authTest(json(ME)),
      get(`conversations.info?channel=${WITH_THEO.id}`, json(WITH_THEO_INFO)),
      info(THEO, json(THEO_INFO))
    ])

    const ofChannel = await run(channel, null, { pace })
    const ofDirect = await run(direct, null, { conversation: WITH_THEO.id, directMessages: true, pace })

    channel.http.assertAllUsed()
    direct.http.assertAllUsed()
    expect(ofChannel.batches).toHaveLength(1)
    expect(ofChannel.batches[0]).toMatchObject({ events: [], resumeAt: "2024-12-06T12:01:00.000Z" })
    expect(ofDirect.batches).toHaveLength(1)
    expect(ofDirect.batches[0]).toMatchObject({ events: [], resumeAt: "2024-12-06T12:01:30.000Z" })
    // What was looked up is kept, so that the run that goes on does not look it up again.
    expect(readCursor(ofDirect.batches[0]?.cursor ?? null)?.place).toStrictEqual({
      name: "Theo Brandt",
      visibility: "dm",
      workspaceUrl: WORKSPACE,
      at: END
    })
  })

  test("passes on in the batch that read it a message it could not read, as a failure named by its ts, and in no other", async () => {
    const misfit = { type: "message", user: MAYA, text: 42, ts: "1733482800.000100" }
    const platform = platformOn([
      get(historyAt(POLL_OLDEST, TOP, 1), json(page([misfit], true))),
      get(historyAt(POLL_OLDEST, misfit.ts, 1), json(page([botPost(1733482700)])))
    ])

    const { batches } = await run(platform, KNOWN, { pageSize: 1 })

    platform.http.assertAllUsed()
    expect(batches.map(({ events, failures }) => ({ events, failures }))).toStrictEqual([
      { events: [], failures: [{ source: "slack", kind: "message", objectId: "C0123ABCD:1733482800.000100", reason: "schema" }] },
      { events: [], failures: [] }
    ])
  })

  test("labels what a private channel holds private, and a direct message's dm, named by its other person or by none", async () => {
    const theosNote = message("1733400000.000100", THEO, "Sending the numbers over now.")
    const groupNote = message("1733400100.000200", MAYA, "All three of us agree, then.")
    const ledgerNote = message("1733400200.000300", MAYA, "The backup window moved.")
    const direct = platformOn([
      authTest(json(ME)),
      get(`conversations.info?channel=${WITH_THEO.id}`, json(WITH_THEO_INFO)),
      info(THEO, json(THEO_INFO)),
      get(historyAt(BACKFILL_OLDEST, TOP, 200, WITH_THEO.id), json(page([theosNote]))),
      info(THEO, json(THEO_INFO))
    ])
    const group = platformOn([
      authTest(json(ME)),
      get(`conversations.info?channel=${AMONG_THREE.id}`, json(AMONG_THREE_INFO)),
      get(historyAt(BACKFILL_OLDEST, TOP, 200, AMONG_THREE.id), json(page([groupNote]))),
      info(MAYA, json(MAYA_INFO))
    ])
    const channel = platformOn([
      ...FIRST_RUN.slice(0, 2),
      get(historyAt(BACKFILL_OLDEST, TOP), json(page([ledgerNote]))),
      info(MAYA, json(MAYA_INFO))
    ])
    // A direct message for which Slack gives no other person: nobody is asked for a name.
    const withNobody = { ok: true, channel: { id: "D0789IJKL", created: 1507235627, is_im: true, is_org_shared: false } }
    const nobody = platformOn([
      authTest(json(ME)),
      get("conversations.info?channel=D0789IJKL", json(withNobody)),
      get(historyAt(BACKFILL_OLDEST, TOP, 200, "D0789IJKL"), json(page([])))
    ])

    const read = await Promise.all([
      run(direct, null, { conversation: WITH_THEO.id, directMessages: true }),
      run(group, null, { conversation: AMONG_THREE.id, directMessages: true }),
      run(channel, null),
      run(nobody, null, { conversation: "D0789IJKL", directMessages: true })
    ])

    for (const platform of [direct, group, channel, nobody]) platform.http.assertAllUsed()
    expect(read.map((ran) => eventsOf(ran))).toStrictEqual([
      [upsertOf(theosNote, "backfill", { place: WITH_THEO })],
      [upsertOf(groupNote, "backfill", { place: AMONG_THREE })],
      [upsertOf(ledgerNote, "backfill")],
      []
    ])
    expect(eventsOf(...read).map(({ visibility }) => visibility)).toEqual(["dm", "dm", "private"])
    expect(read.map((ran) => readCursor(lastCursor(ran))?.place)).toStrictEqual([
      { name: "Theo Brandt", visibility: "dm", workspaceUrl: WORKSPACE, at: END },
      { name: null, visibility: "dm", workspaceUrl: WORKSPACE, at: END },
      LOOKED_UP_AT_END,
      { name: null, visibility: "dm", workspaceUrl: WORKSPACE, at: END }
    ])
  })

  test("refuses a direct message while the account reads none, and a channel now shared with another company, storing nothing", async () => {
    const direct = platformOn([authTest(json(ME)), get(`conversations.info?channel=${WITH_THEO.id}`, json(WITH_THEO_INFO))])
    const group = platformOn([authTest(json(ME)), get(`conversations.info?channel=${AMONG_THREE.id}`, json(AMONG_THREE_INFO))])
    const shared = platformOn([authTest(json(ME)), get(`conversations.info?channel=${LEDGER.id}`, ledgerInfo({ is_ext_shared: true }))])
    // The daily look-back is due: the channel is looked up again before anything of it is read.
    const lookingBack = { ...KNOWN, lookedBackAt: "2024-12-05T12:00:00.000Z" }

    const refused = await Promise.all([
      run(direct, null, { conversation: WITH_THEO.id }),
      run(group, null, { conversation: AMONG_THREE.id }),
      run(shared, lookingBack)
    ])

    expect(refused.map(({ failure }) => failure instanceof ForbiddenError)).toEqual([true, true, true])
    expect(refused.map(({ batches }) => batches)).toEqual([[], [], []])
    for (const platform of [direct, group, shared]) platform.http.assertAllUsed()
  })

  test("refuses a channel waiting for a share with another company to be approved, as one that is shared, storing nothing", async () => {
    const pending = platformOn([
      authTest(json(ME)),
      get(`conversations.info?channel=${LEDGER.id}`, ledgerInfo({ is_pending_ext_shared: true }))
    ])

    const { failure, batches } = await run(pending, { ...KNOWN, lookedBackAt: "2024-12-05T12:00:00.000Z" })

    expect(failure).toBeInstanceOf(ForbiddenError)
    expect(batches).toEqual([])
    pending.http.assertAllUsed()
  })

  test("refuses a direct message it read before once the account reads them no more, asking nothing", async () => {
    const place = { name: "Theo Brandt", visibility: "dm" as const, workspaceUrl: WORKSPACE, at: "2024-12-06T11:00:00.000Z" }
    const read = platformOn([get(historyAt(POLL_OLDEST, TOP, 200, WITH_THEO.id), json(page([])))])
    const refused = platformOn([])

    const reading = await run(read, { ...KNOWN, place }, { conversation: WITH_THEO.id, directMessages: true })
    const notReading = await run(refused, { ...KNOWN, place }, { conversation: WITH_THEO.id })

    expect(reading.failure).toBeUndefined()
    read.http.assertAllUsed()
    expect(notReading.failure).toBeInstanceOf(ForbiddenError)
    expect(notReading.batches).toEqual([])
    expect(askedOf(refused)).toEqual([])
  })

  test("marks every remembered thread to be read again where a look-up finds the channel made private, and stores its replies so", async () => {
    // A first message with a thread older than the look-back reaches, and one with no thread, which has nothing to read again.
    const old = "1732276740.000100"
    const oldMemory = { hash: "0123456789abcdef", replies: 2, latestReply: "1732276790.000200" }
    const oldAlone = "1732276700.000050"
    const oldAloneMemory = { hash: "fedcba9876543210" }
    /** What the walks of `ledger` remembered while it was of `visibility`, its look-back due a day after the last. */
    const remembering = (visibility: Place["visibility"]): ConversationCursor => ({
      v: 1,
      place: { name: "ledger", visibility, workspaceUrl: WORKSPACE, at: "2024-12-05T12:00:00.000Z" },
      caughtUp: true,
      walkedAt: "2024-12-06T11:58:00.000Z",
      lookedBackAt: "2024-12-05T12:00:00.000Z",
      walk: null,
      messages: {
        [oldAlone]: oldAloneMemory,
        [old]: oldMemory,
        [M6_TS]: { hash: hashOf(M6, visibility), replies: 1, latestReply: R6_TS },
        [M5_TS]: { hash: hashOf(M5, visibility), replies: 1, latestReply: R5_TS }
      },
      threads: { [M6_TS]: { [R6_TS]: { hash: hashOf(R6, visibility) } }, [M5_TS]: { [R5_TS]: { hash: hashOf(R5, visibility) } } }
    })
    // With twenty conversations the first page waits for the look-up's two requests: the batch shows what the look-up wrote.
    const lookUpOnly = { pace: conversationPace(20) }
    const [marking, notMarking] = [platformOn(FIRST_RUN.slice(0, 2)), platformOn(FIRST_RUN.slice(0, 2))]
    const lookBack = historyAt(LOOK_BACK_OLDEST, TOP, 2)
    const madePrivate = platformOn([
      ...FIRST_RUN.slice(0, 2),
      get(lookBack, json(page([M6, M5]))),
      info(THEO, json(THEO_INFO)),
      info(MAYA, json(MAYA_INFO)),
      get(THREAD_M6, json(page([M6, R6]))),
      get(THREAD_M5, json(page([M5, R5])))
    ])
    const stillPrivate = platformOn([...FIRST_RUN.slice(0, 2), get(lookBack, json(page([M6, M5])))])

    const marked = await run(marking, remembering("public"), lookUpOnly)
    const notMarked = await run(notMarking, remembering("private"), lookUpOnly)
    const changed = await run(madePrivate, remembering("public"), { pageSize: 2 })
    const unchanged = await run(stillPrivate, remembering("private"), { pageSize: 2 })

    expect(readCursor(lastCursor(marked))?.messages).toStrictEqual({
      [oldAlone]: oldAloneMemory,
      [old]: { ...oldMemory, reread: true },
      [M6_TS]: { hash: hashOf(M6, "public"), replies: 1, latestReply: R6_TS, reread: true },
      [M5_TS]: { hash: hashOf(M5, "public"), replies: 1, latestReply: R5_TS, reread: true }
    })
    expect(readCursor(lastCursor(notMarked))?.messages).toStrictEqual(remembering("private").messages)
    for (const platform of [marking, notMarking, madePrivate, stillPrivate]) platform.http.assertAllUsed()
    // The look-back would read neither thread for its counts or its age: the marks read both.
    expect(askedOf(madePrivate).slice(-2)).toEqual([THREAD_M6, THREAD_M5])
    expect(eventsOf(changed)).toStrictEqual([M6, M5, R6, R5].map((sent) => upsertOf(sent, "poll", { version: `${sent.ts}#02` })))
    expect(eventsOf(changed).every(({ visibility }) => visibility === "private")).toBe(true)
    expect(eventsOf(unchanged)).toEqual([])
    // The look-back's end forgets the first messages that a look-back from it no longer reaches, and judges none of them.
    for (const ended of [changed, unchanged]) expect(Object.keys(readCursor(lastCursor(ended))?.messages ?? {})).toEqual([M6_TS, M5_TS])
  })

  test("takes a conversation the token is no longer in, or one Slack no longer finds, for stream_gone, storing nothing", async () => {
    const notIn = platformOn([get(historyAt(POLL_OLDEST, TOP), json({ ok: false, error: "not_in_channel" }))])
    const notFound = platformOn([
      authTest(json(ME)),
      get(`conversations.info?channel=${LEDGER.id}`, json({ ok: false, error: "channel_not_found" }))
    ])

    const gone = await Promise.all([run(notIn, KNOWN), run(notFound, null)])

    expect(gone.map(({ failure }) => failure instanceof StreamGoneError)).toEqual([true, true])
    expect(gone.map(({ batches }) => batches)).toEqual([[], []])
  })

  test("yields nothing that happened after 5,000 ms before its window's end, an edit of a message or of a reply included", async () => {
    const repliedTo = "1733482860.000200"
    // Edited a second after the walk's latest, at the latest itself, and two seconds after it.
    const lateEdit = message("1733482800.000100", MAYA, "The cutover is at one.", { edited: { user: MAYA, ts: "1733486396.000000" } })
    const atTop = message(repliedTo, THEO, "One works for the export.", {
      edited: { user: THEO, ts: TOP },
      thread_ts: repliedTo,
      reply_count: 1,
      latest_reply: "1733482920.000300"
    })
    const lateReply = message("1733482920.000300", MAYA, "Moving the export to two.", {
      thread_ts: repliedTo,
      edited: { user: MAYA, ts: "1733486397.000000" }
    })
    const platform = platformOn([
      get(historyAt(POLL_OLDEST, TOP), json(page([atTop, lateEdit]))),
      info(THEO, json(THEO_INFO)),
      get(repliesAt(repliedTo, TOP), json(page([atTop, lateReply])))
    ])

    const ran = await run(platform, KNOWN)

    expect(ran.failure).toBeUndefined()
    platform.http.assertAllUsed()
    expect(eventsOf(ran)).toStrictEqual([upsertOf(atTop, "poll", { version: `${TOP}+edited` })])
    expect(eventsOf(ran).every(({ occurredAt }) => occurredAt <= "2024-12-06T11:59:55.000Z")).toBe(true)
    // What was left is read at a later walk: the thread, since its read was not whole.
    expect(readCursor(lastCursor(ran))?.messages[repliedTo]).toMatchObject({ reread: true })
  })

  test("asks nothing and yields no batch where its last walk ended after its window's end, as after the clock was set back", async () => {
    const platform = platformOn([])

    const ahead = await run(platform, { ...KNOWN, walkedAt: A_MINUTE_ON })

    expect(ahead).toStrictEqual({ batches: [], failure: undefined })
    expect(askedOf(platform)).toEqual([])
  })

  test("reads a cursor it did not write as none, and reaches no further back than the account's since", async () => {
    const ended = { v: 1, place: LOOKED_UP_AT_END, caughtUp: true, walkedAt: END, lookedBackAt: END, walk: null, messages: {}, threads: {} }
    const unwritten = platformOn([...FIRST_RUN.slice(0, 2), get(historyAt(BACKFILL_OLDEST, TOP), json(page([])))])
    const sinceDecember = platformOn([...FIRST_RUN.slice(0, 2), get(historyAt("1733011200.000000", TOP), json(page([])))])

    const fromNone = await run(unwritten, { cursor: "of no connector" })
    const fromSince = await run(sinceDecember, null, { since: "2024-12-01T00:00:00.000Z" })

    unwritten.http.assertAllUsed()
    sinceDecember.http.assertAllUsed()
    expect(fromNone.batches).toStrictEqual([{ events: [], cursor: ended, failures: [] }])
    expect(fromSince.batches).toStrictEqual([{ events: [], cursor: ended, failures: [] }])
  })

  test("takes a workspace address that is not Slack's for schema_drift at url, asking nothing more", async () => {
    const platform = platformOn([authTest(json({ ...ME, url: "https://tallybrook.slack.com.example.test/" }))])

    const { batches, failure } = await run(platform, null)

    expect(wordOf(failure)).toBe("schema_drift at url")
    expect(batches).toEqual([])
    expect(askedOf(platform)).toEqual(["auth.test"])
  })

  test("looks a conversation up once a walk: a look-back under way that has looked it up goes on without asking again", async () => {
    const lookingBack = (lookedUpAt: string): ConversationCursor => ({
      ...KNOWN,
      place: { name: "ledger", visibility: "private", workspaceUrl: WORKSPACE, at: lookedUpAt },
      walkedAt: "2024-12-05T11:00:00.000Z",
      lookedBackAt: "2024-12-05T11:00:00.000Z",
      walk: {
        kind: "lookBack",
        oldest: LOOK_BACK_OLDEST_A_MINUTE_BEFORE,
        latest: TOP_A_MINUTE_BEFORE,
        plannedAt: A_MINUTE_BEFORE,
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
    })
    const pages = [historyAt(LOOK_BACK_OLDEST_A_MINUTE_BEFORE, TOP_A_MINUTE_BEFORE), historyAt(POLL_OLDEST, TOP)]
    const lookedUp = platformOn(pages.map((address) => get(address, json(page([])))))
    const notYet = platformOn([...FIRST_RUN.slice(0, 2), get(historyAt(LOOK_BACK_OLDEST, TOP), json(page([])))])

    const goneOn = await run(lookedUp, lookingBack(A_MINUTE_BEFORE))
    const plannedAgain = await run(notYet, lookingBack("2024-12-05T11:00:00.000Z"))

    expect(askedOf(lookedUp)).toEqual(pages)
    // The look-back ends, and the poll planned at once after it reads the window's last 72 hours and ends too.
    const ended = { ...KNOWN, place: { ...LOOKED_UP_AT_END, at: A_MINUTE_BEFORE }, walkedAt: END, lookedBackAt: A_MINUTE_BEFORE }
    expect(lastCursor(goneOn)).toStrictEqual(ended)
    // One that has not looked it up has asked Slack nothing: it is planned again for the window, and looks it up as it begins.
    expect(askedOf(notYet)).toEqual([...LOOK_UP, historyAt(LOOK_BACK_OLDEST, TOP)])
    expect(lastCursor(plannedAgain)).toStrictEqual({ ...KNOWN, place: LOOKED_UP_AT_END, walkedAt: END, lookedBackAt: END })
  })

  test("asks nothing more once its signal is aborted, and rejects with the reason", async () => {
    const platform = platformOn(FIRST_RUN)
    const stop = new AbortController()
    const reason = new Error("the account was paused")
    const seams = {
      client: clientOf(platform),
      clock: platform.clock,
      logger: platform.logger,
      since: null,
      directMessages: false,
      pace: conversationPace(1),
      pageSize: 2
    }
    const batches: Batch[] = []

    const failure = await failureOf(
      (async () => {
        for await (const batch of syncConversation(seams, LEDGER.id, null, { end: END }, stop.signal)) {
          batches.push(batch)
          stop.abort(reason)
        }
      })()
    )
    const before = await run(platformOn([]), null, { signal: stop.signal })

    expect(failure).toBe(reason)
    expect(batches).toHaveLength(1)
    expect(askedOf(platform)).toEqual([...LOOK_UP, P1, `users.info?user=${THEO}`, `users.info?user=${MAYA}`, THREAD_M6, THREAD_M5])
    expect(before).toStrictEqual({ batches: [], failure: reason })
  })
})
