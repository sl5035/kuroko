import { describe, expect, test } from "vitest"
import { cursorSchema, type Cursor } from "../../../src/connectors/contract"
import {
  BEHIND_LAST_MS,
  conversationCursorSchema,
  DAILY_MS,
  forget,
  GAP_MS,
  HISTORY_MS,
  LOOK_BACK_MS,
  memoryOf,
  NEWEST_UNREAD_MS,
  PAGE_SIZE,
  peopleCursorSchema,
  planWalk,
  POLL_REACH_MS,
  readCursor,
  remembered,
  rememberedReply,
  replyMemoryOf,
  walkProgress,
  type ConversationCursor,
  type Remembered,
  type RememberedReply,
  type Walk
} from "../../../src/connectors/slack/cursor"

// Made up: the private channel `ledger` of the workspace at tallybrook.slack.com, read in a run whose window ends at noon on
// 2024-12-06, 1733486400 seconds after 1970 began. A ts here is that count of seconds, a dot and six digits.

/** Where every walk here is planned, unless a test says otherwise. */
const END = "2024-12-06T12:00:00.000Z"
const WINDOW = { end: END }
/** 5,000 ms before the window's end: where every walk planned at END stops. */
const TOP = "1733486395.000000"
// How far back each walk planned at END reaches with no `since`: 90 days, 14 days and 72 hours.
const NINETY_DAYS = "1725710400.000000"
const FOURTEEN_DAYS = "1732276800.000000"
const SEVENTY_TWO_HOURS = "1733227200.000000"
const DAY_MS = 86_400_000

const PLACE: NonNullable<ConversationCursor["place"]> = {
  name: "ledger",
  visibility: "private",
  workspaceUrl: "https://tallybrook.slack.com/",
  at: "2024-12-06T00:00:00.000Z"
}
/** A first message with two replies, the second of them also sent to the channel. */
const POSTED = "1733400000.123456"
const REPLIED = "1733400050.000100"
const BROADCAST = "1733400100.000200"
/** A bot's post, left out, whose thread a person replied in. */
const BOT_POST = "1733400200.000300"
/** A message with no reply and no edit, remembered with every member at its default. */
const PLAIN = "1733400300.000400"

/** A walk planned two minutes before END, after one page of history. */
const UNDER_WAY: Walk = {
  kind: "poll",
  oldest: "1733227080.000000",
  latest: "1733486275.000000",
  plannedAt: "2024-12-06T11:58:00.000Z",
  next: POSTED,
  pageCursor: null,
  read: false,
  whole: true,
  threads: [POSTED],
  seen: [PLAIN, BOT_POST, POSTED],
  missedReplies: { [BOT_POST]: ["1733400250.000500"] },
  repliesJudged: 2,
  paceUntil: "2024-12-06T11:58:04.500Z",
  counts: { pages: 1, threads: 1, upserts: 1, skipped: 1 },
  // A person Slack shows by a name, and one it shows nobody.
  names: { U0123ABCD: "Maya Okafor", W0456EFGH: null }
}

/** A cursor that holds something in every member, written as the schema reads it. */
const FULL: ConversationCursor = {
  v: 1,
  place: PLACE,
  caughtUp: true,
  walkedAt: "2024-12-06T11:56:00.000Z",
  lookedBackAt: "2024-12-06T00:00:00.000Z",
  walk: UNDER_WAY,
  messages: {
    [POSTED]: { version: "1733400060.000000+edited", hash: "0123456789abcdef", replies: 2, latestReply: BROADCAST },
    [BOT_POST]: { version: "left", replies: 1, latestReply: "1733400250.000500", reread: true },
    [PLAIN]: {}
  },
  threads: {
    [POSTED]: {
      [REPLIED]: { hash: "fedcba9876543210" },
      [BROADCAST]: { version: `${BROADCAST}#02`, hash: "00112233445566ff", failing: true, missingSince: "1733400900.000000" }
    }
  }
}

/** A cursor as the store hands it back: the JSON it was written as, read again. */
function stored(value: unknown): Cursor {
  return cursorSchema.parse(JSON.parse(JSON.stringify(value)))
}

/** A cursor as it reads back once stored; the test fails where it does not read. */
function readBack(cursor: ConversationCursor): ConversationCursor {
  const read = readCursor(stored(cursor))
  if (read === undefined) throw new Error("the cursor written does not read back")
  return read
}

/** The part without one of its members. */
function without(part: object, member: string): object {
  return Object.fromEntries(Object.entries(part).filter(([name]) => name !== member))
}

/** For each member of a part of a cursor, what the cursor's schema takes in its place: nothing, null, either, or neither. */
function takes(cursorWith: (part: object) => unknown, part: object): Record<string, string> {
  const reads = (value: unknown): boolean => readCursor(stored(value)) !== undefined
  return Object.fromEntries(
    Object.keys(part).map((member) => {
      const leftOut = reads(cursorWith(without(part, member))) ? ["left out"] : []
      const empty = reads(cursorWith({ ...part, [member]: null })) ? ["null"] : []
      return [member, [...leftOut, ...empty].join(" or ") || "needed"]
    })
  )
}

/** The time `ms` milliseconds before the window's end. */
function before(ms: number): string {
  return new Date(Date.parse(END) - ms).toISOString()
}

/** A cursor whose last walk that ended was planned at `walkedAt`, and its last look-back at `lookedBackAt`, remembering nothing. */
function walked(walkedAt: string, lookedBackAt = walkedAt): ConversationCursor {
  return { v: 1, place: PLACE, caughtUp: true, walkedAt, lookedBackAt, walk: null, messages: {}, threads: {} }
}

/** The walk a run planned at END goes on with, as its kind and its two times; null for none. */
function bounds(cursor: ConversationCursor | undefined, since: string | null = null): Pick<Walk, "kind" | "oldest" | "latest"> | null {
  const walk = planWalk(cursor, WINDOW, since, null)
  return walk === null ? null : { kind: walk.kind, oldest: walk.oldest, latest: walk.latest }
}

/** A message remembered with every member at its default. */
function defaultsOf(ts: string): Remembered {
  return { version: ts, hash: null, replies: 0, latestReply: null, reread: false, failing: false, missingSince: null }
}

describe("a Slack conversation's cursor", () => {
  test("holds each reach, gap and page as the number it is", () => {
    expect({ PAGE_SIZE, HISTORY_MS, LOOK_BACK_MS, POLL_REACH_MS, GAP_MS, DAILY_MS, NEWEST_UNREAD_MS, BEHIND_LAST_MS }).toEqual({
      PAGE_SIZE: 200,
      HISTORY_MS: 7_776_000_000,
      LOOK_BACK_MS: 1_209_600_000,
      POLL_REACH_MS: 259_200_000,
      GAP_MS: 600_000,
      DAILY_MS: 86_400_000,
      NEWEST_UNREAD_MS: 5_000,
      BEHIND_LAST_MS: 6_000
    })
  })

  test("reads back a cursor as the store holds it, to the byte, and takes one of another version or shape for none", () => {
    const message = (memory: object): object => ({ ...FULL, messages: { ...FULL.messages, [PLAIN]: memory } })
    const walk = (members: object): object => ({ ...FULL, walk: { ...UNDER_WAY, ...members } })
    const others: unknown[] = [
      null,
      "a cursor no connector wrote",
      {},
      { ...FULL, v: 2 },
      // A member more, at every level.
      { ...FULL, readBy: "another build" },
      { ...FULL, place: { ...PLACE, team: "T0123ABCD" } },
      walk({ pages: 1 }),
      walk({ counts: { ...UNDER_WAY.counts, misfits: 0 } }),
      // A message's memory holds no text.
      message({ text: "The ledger write moves to Monday." }),
      // A reply remembers no thread of its own.
      { ...FULL, threads: { [POSTED]: { [REPLIED]: { replies: 1 } } } },
      // A time of another form, wherever one is held.
      { ...FULL, walkedAt: "2024-12-06T11:56:00Z" },
      { ...FULL, lookedBackAt: "2024-12-06" },
      { ...FULL, place: { ...PLACE, at: "2024-12-06T00:00:00Z" } },
      walk({ plannedAt: "2024-12-06T11:58:00Z" }),
      walk({ paceUntil: "2024-12-06T11:58:04Z" }),
      // A ts of another form, wherever one is held.
      walk({ oldest: "1733227080" }),
      walk({ latest: "1733486275.00000" }),
      walk({ next: "1733400000.1234567" }),
      walk({ threads: ["1733400000.12345"] }),
      walk({ seen: [PLAIN, 1733400200.0003] }),
      walk({ missedReplies: { [BOT_POST]: ["1733400250.00050"] } }),
      walk({ missedReplies: { "1733400200.00030": [] } }),
      { ...FULL, messages: { "1733400300.00040": {} } },
      { ...FULL, threads: { "1733400000.12345": {} } },
      { ...FULL, threads: { [POSTED]: { "1733400050.00010": {} } } },
      message({ latestReply: "1733400100" }),
      message({ missingSince: "2024-12-06T11:58:00.000Z" }),
      // What else a member may not hold.
      { ...FULL, place: { ...PLACE, visibility: "secret" } },
      walk({ kind: "sweep" }),
      walk({ pageCursor: "" }),
      walk({ names: { [POSTED]: "Maya Okafor" } }),
      walk({ names: { U0123ABCD: "" } }),
      walk({ repliesJudged: -1 }),
      walk({ repliesJudged: 1.5 }),
      ...["pages", "threads", "upserts", "skipped"].map((count) => walk({ counts: { ...UNDER_WAY.counts, [count]: -1 } })),
      walk({ counts: { ...UNDER_WAY.counts, pages: 0.5 } }),
      message({ version: "" }),
      message({ hash: "0123456789abcde" }),
      message({ hash: "0123456789ABCDEF" }),
      message({ replies: 1.5 }),
      // A member at its default is left out, never written: one written out makes the cursor one of another shape.
      message({ replies: 0 }),
      message({ reread: false }),
      message({ failing: false }),
      // The people's cursor.
      { v: 1, caughtUp: true, readAt: END, read: null }
    ]

    expect(readCursor(stored(FULL))).toStrictEqual(FULL)
    expect(JSON.stringify(readCursor(stored(FULL)))).toBe(JSON.stringify(FULL))
    expect(others.map((cursor) => readCursor(stored(cursor)))).toEqual(others.map(() => undefined))
  })

  // Whatever is not named here as left out or as null, a cursor has to hold: without it, it counts as none.
  test("takes a member left out, or null, exactly where the cursor may hold it so", () => {
    const remembering = { ...FULL.messages[POSTED], reread: true, failing: true, missingSince: "1733486275.000000" }
    const leftOut = (part: object): Record<string, string> => Object.fromEntries(Object.keys(part).map((member) => [member, "left out"]))

    expect(takes((cursor) => cursor, FULL)).toEqual({
      v: "needed",
      place: "null",
      caughtUp: "needed",
      walkedAt: "null",
      lookedBackAt: "null",
      walk: "null",
      messages: "needed",
      threads: "needed"
    })
    expect(takes((place) => ({ ...FULL, place }), PLACE)).toEqual({
      name: "null",
      visibility: "needed",
      workspaceUrl: "needed",
      at: "needed"
    })
    expect(takes((walk) => ({ ...FULL, walk }), UNDER_WAY)).toEqual({
      kind: "needed",
      oldest: "needed",
      latest: "needed",
      plannedAt: "needed",
      next: "null",
      pageCursor: "null",
      read: "needed",
      whole: "needed",
      threads: "needed",
      seen: "needed",
      missedReplies: "needed",
      repliesJudged: "needed",
      paceUntil: "null",
      counts: "needed",
      // A walk stored before walks kept names.
      names: "left out"
    })
    expect(takes((counts) => ({ ...FULL, walk: { ...UNDER_WAY, counts } }), UNDER_WAY.counts)).toEqual(
      Object.fromEntries(Object.keys(UNDER_WAY.counts).map((count) => [count, "needed"]))
    )
    expect(Object.keys(remembering)).toHaveLength(7)
    expect(takes((memory) => ({ ...FULL, messages: { [POSTED]: memory } }), remembering)).toEqual(leftOut(remembering))
    expect(
      takes((memory) => ({ ...FULL, threads: { [POSTED]: { [BROADCAST]: memory } } }), FULL.threads[POSTED]?.[BROADCAST] ?? {})
    ).toEqual(leftOut({ version: true, hash: true, failing: true, missingSince: true }))
  })

  test("reads the people's cursor by a schema of its own, which takes no conversation's", () => {
    const people = {
      v: 1,
      caughtUp: false,
      readAt: null,
      read: { plannedAt: END, next: "dXNlcjpVMEc5V0ZYTlo=", paceUntil: "2024-12-06T12:00:28.500Z" }
    }
    const others: unknown[] = [
      { ...people, v: 2 },
      { ...people, readBy: "another build" },
      { ...people, caughtUp: undefined },
      { ...people, readAt: "2024-12-05" },
      { ...people, read: undefined },
      { ...people, read: { ...people.read, next: "" } },
      { ...people, read: { ...people.read, next: undefined } },
      { ...people, read: { ...people.read, plannedAt: "2024-12-06" } },
      { ...people, read: { ...people.read, paceUntil: "2024-12-06T12:00:28Z" } },
      { ...people, read: { ...people.read, pages: 1 } },
      FULL
    ]

    expect(peopleCursorSchema.parse(stored(people))).toStrictEqual(people)
    expect(peopleCursorSchema.parse(stored({ ...people, caughtUp: true, readAt: END, read: null }))).toStrictEqual({
      v: 1,
      caughtUp: true,
      readAt: END,
      read: null
    })
    expect(peopleCursorSchema.parse({ ...people, read: { ...people.read, next: null, paceUntil: null } }).read).toEqual({
      plannedAt: END,
      next: null,
      paceUntil: null
    })
    expect(others.map((cursor) => peopleCursorSchema.safeParse(cursor).success)).toEqual(others.map(() => false))
    expect(conversationCursorSchema.safeParse(people).success).toBe(false)
  })
})

describe("which walk of a Slack conversation comes next", () => {
  test("plans a backfill where no walk has ended, and starts it with nothing read, to stop 5,000 ms before its window's end", () => {
    const begun = { ...walked(before(120_000)), caughtUp: false }

    expect(planWalk(undefined, WINDOW, null, null)).toStrictEqual({
      kind: "backfill",
      oldest: NINETY_DAYS,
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
    })
    expect(bounds(begun)).toEqual({ kind: "backfill", oldest: NINETY_DAYS, latest: TOP })
    expect(planWalk(undefined, { end: "2024-12-06T12:00:00.123Z" }, null, null)?.latest).toBe("1733486395.123000")
  })

  test("plans a look-back once 600,000 ms have passed since the last walk that ended was planned, and a poll at 599,999", () => {
    // The last look-back was an hour before: only the gap can make the next one a look-back.
    expect(bounds(walked(before(599_999), before(3_600_000)))).toEqual({ kind: "poll", oldest: SEVENTY_TWO_HOURS, latest: TOP })
    expect(bounds(walked(before(600_000), before(3_600_000)))).toEqual({ kind: "lookBack", oldest: FOURTEEN_DAYS, latest: TOP })
  })

  test("plans the walk a run plans at once after one it ended as a look-back only daily, or where a poll misses that walk's latest", () => {
    const atOnce = (cursor: ConversationCursor): Pick<Walk, "kind" | "oldest"> | undefined => {
      const walk = planWalk(cursor, WINDOW, null, "2024-12-06T12:00:28.500Z")
      return walk === null ? undefined : { kind: walk.kind, oldest: walk.oldest }
    }
    // The walk the run ended was planned 600,000 ms before, and the last look-back an hour before: its length is no time away.
    const long = walked(before(GAP_MS), before(3_600_000))
    expect(bounds(long)?.kind).toBe("lookBack")
    expect(atOnce(long)).toEqual({ kind: "poll", oldest: SEVENTY_TWO_HOURS })
    expect(atOnce(walked(before(GAP_MS), before(DAILY_MS)))).toEqual({ kind: "lookBack", oldest: FOURTEEN_DAYS })
    // A poll reaches the ended walk's `latest`, 5,000 ms before it was planned, only from a millisecond inside its 72 hours; the
    // last look-back an hour before is one no walk writes, so that the daily rule says nothing here.
    const edge = POLL_REACH_MS - NEWEST_UNREAD_MS
    expect(atOnce(walked(before(edge - 1), before(3_600_000)))?.kind).toBe("poll")
    expect(atOnce(walked(before(edge), before(3_600_000)))).toEqual({ kind: "lookBack", oldest: FOURTEEN_DAYS })
  })

  test("plans a look-back 86,400,000 ms after the last one, and not 86,399,999 ms after", () => {
    // The last walk ended two minutes before, as a poll every two minutes does.
    expect(bounds(walked(before(120_000), before(86_399_999)))).toEqual({ kind: "poll", oldest: SEVENTY_TWO_HOURS, latest: TOP })
    expect(bounds(walked(before(120_000), before(86_400_000)))).toEqual({ kind: "lookBack", oldest: FOURTEEN_DAYS, latest: TOP })
  })

  // A cursor is caught up only once a walk ended, which names both: these are cursors written otherwise.
  test("takes a last walk or look-back that a caught-up cursor does not name for one long past", () => {
    expect(bounds({ ...walked(before(120_000)), lookedBackAt: null })).toEqual({ kind: "lookBack", oldest: FOURTEEN_DAYS, latest: TOP })
    expect(bounds({ ...walked(before(120_000)), walkedAt: null })).toEqual({ kind: "lookBack", oldest: NINETY_DAYS, latest: TOP })
  })

  test("reaches 90 days back in a backfill, 14 days in a look-back and 72 hours in a poll, or to `since` where that is later", () => {
    const walks: [ConversationCursor | undefined, number][] = [
      [undefined, HISTORY_MS],
      [walked(before(GAP_MS)), LOOK_BACK_MS],
      [walked(before(120_000)), POLL_REACH_MS]
    ]
    const oldest = (since: (reach: number) => string | null): (string | undefined)[] =>
      walks.map(([cursor, reach]) => bounds(cursor, since(reach))?.oldest)

    expect(walks.map(([cursor]) => bounds(cursor)?.kind)).toEqual(["backfill", "lookBack", "poll"])
    expect(oldest(() => null)).toEqual([NINETY_DAYS, FOURTEEN_DAYS, SEVENTY_TWO_HOURS])
    expect(oldest((reach) => before(reach + 1))).toEqual([NINETY_DAYS, FOURTEEN_DAYS, SEVENTY_TWO_HOURS])
    expect(oldest((reach) => before(reach))).toEqual([NINETY_DAYS, FOURTEEN_DAYS, SEVENTY_TWO_HOURS])
    expect(oldest((reach) => before(reach - 1))).toEqual(["1725710400.001000", "1732276800.001000", "1733227200.001000"])
  })

  test("reaches back after a longer gap than 14 days to 6,000 ms before the last walk was planned, never past 90 days or `since`", () => {
    const after = (days: number, since: string | null = null): string | undefined => bounds(walked(before(days * DAY_MS)), since)?.oldest
    const since = "2024-11-30T00:00:00.000Z"

    expect(after(13)).toBe(FOURTEEN_DAYS)
    // The last walk was planned 20 days before, and stopped at 1731758395: a second before that.
    expect(after(20)).toBe("1731758394.000000")
    expect(after(100)).toBe(NINETY_DAYS)
    expect([13, 20, 100].map((days) => after(days, since))).toEqual(Array(3).fill("1732924800.000000"))
    // Where a second before the last walk's `latest` crosses 14 days, and where it crosses 90.
    expect([LOOK_BACK_MS - 6_001, LOOK_BACK_MS - 6_000, LOOK_BACK_MS - 5_999].map((ms) => bounds(walked(before(ms)))?.oldest)).toEqual([
      FOURTEEN_DAYS,
      FOURTEEN_DAYS,
      "1732276799.999000"
    ])
    expect([HISTORY_MS - 6_001, HISTORY_MS - 6_000, HISTORY_MS - 5_999].map((ms) => bounds(walked(before(ms)))?.oldest)).toEqual([
      "1725710400.001000",
      NINETY_DAYS,
      NINETY_DAYS
    ])
  })

  test("reaches a look-back a second before the oldest first message the brake holds, never past 90 days or `since`, and a poll no further", () => {
    // A daily look-back is due, and the last walk ended two minutes before.
    const holding = (messages: ConversationCursor["messages"], threads: ConversationCursor["threads"] = {}): ConversationCursor => ({
      ...walked(before(120_000), before(DAY_MS)),
      messages,
      threads
    })
    const held = { hash: "0123456789abcdef", failing: true as const, missingSince: "1733400900.000000" }
    // Fifteen and sixteen days before END: the brake holds the first message itself, or a reply in the older one's thread.
    const both = holding(
      { "1732190400.000000": held, "1732104000.000000": { hash: "fedcba9876543210" } },
      {
        "1732104000.000000": { "1732104100.000000": held }
      }
    )

    expect(bounds(holding({ "1732190400.000000": held }))).toEqual({ kind: "lookBack", oldest: "1732190399.000000", latest: TOP })
    expect(bounds(both)?.oldest).toBe("1732103999.000000")
    // One the brake holds 13 days before END, or nothing held, leaves the look-back at 14 days; a poll stays at 72 hours.
    expect(bounds(holding({ "1732363200.000000": held }))?.oldest).toBe(FOURTEEN_DAYS)
    expect(bounds(holding({ "1732190400.000000": { hash: "0123456789abcdef" } }))?.oldest).toBe(FOURTEEN_DAYS)
    expect(bounds({ ...both, lookedBackAt: before(3_600_000) })).toEqual({ kind: "poll", oldest: SEVENTY_TWO_HOURS, latest: TOP })
    expect(bounds(holding({ "1725000000.000000": held }))?.oldest).toBe(NINETY_DAYS)
    expect(bounds(both, "2024-11-21T00:00:00.000Z")?.oldest).toBe("1732147200.000000")
  })

  test("takes over the pace a walk that ended in the same run hands it, and starts a new run's walk with none", () => {
    const ended = walked(before(120_000))

    expect(planWalk(ended, WINDOW, null, "2024-12-06T12:00:28.500Z")?.paceUntil).toBe("2024-12-06T12:00:28.500Z")
    expect(planWalk(ended, WINDOW, null, null)?.paceUntil).toBeNull()
    expect(planWalk(undefined, WINDOW, null, "2024-12-06T12:00:28.500Z")?.paceUntil).toBe("2024-12-06T12:00:28.500Z")
  })

  test("goes on with the walk under way as it is, whatever the window, `since` and pace a later run plans with", () => {
    const cursor = { ...walked(before(2 * DAY_MS)), walk: UNDER_WAY }

    expect(planWalk(cursor, WINDOW, "2024-12-06T00:00:00.000Z", "2024-12-06T12:00:28.500Z")).toBe(UNDER_WAY)
    expect(planWalk({ ...cursor, caughtUp: false }, { end: UNDER_WAY.plannedAt }, null, null)).toBe(UNDER_WAY)
  })

  test("plans a walk under way that asked Slack nothing again for the window, as at once after the last that ended, on its pace", () => {
    // The pace held a poll planned at once before its first request. The walk before it was planned 600,000 ms before END: a
    // walk a new run plans is then a look-back, and one planned at once a poll.
    const nothingRead = { next: null, threads: [], seen: [], missedReplies: {}, repliesJudged: 0, names: {} }
    const held: Walk = { ...UNDER_WAY, ...nothingRead, counts: { pages: 0, threads: 0, upserts: 0, skipped: 0 } }
    const cursor = { ...walked(before(GAP_MS), before(3_600_000)), walk: held }
    const lookedUp = { ...cursor, place: { ...PLACE, at: held.plannedAt }, walk: { ...held, kind: "lookBack" as const } }

    expect(bounds(walked(before(GAP_MS), before(3_600_000)))?.kind).toBe("lookBack")
    expect(planWalk(cursor, WINDOW, null, null)).toStrictEqual({ ...held, oldest: SEVENTY_TWO_HOURS, latest: TOP, plannedAt: END })
    // One that read a page, or looked the conversation up for itself, goes on as it is.
    expect(planWalk({ ...cursor, walk: UNDER_WAY }, WINDOW, null, null)).toBe(UNDER_WAY)
    expect(planWalk(lookedUp, WINDOW, null, null)).toBe(lookedUp.walk)
  })

  test("plans no walk while its cursor is ahead of the window: the clock was set back", () => {
    const cursor = { ...walked(before(2 * DAY_MS)), walk: UNDER_WAY }

    expect(bounds(walked("2024-12-06T12:00:00.001Z"))).toBeNull()
    expect(bounds(walked(END))).toEqual({ kind: "poll", oldest: SEVENTY_TWO_HOURS, latest: TOP })
    expect(planWalk(cursor, { end: "2024-12-06T11:57:59.999Z" }, null, null)).toBeNull()
  })

  test("plans no walk while `since` leaves nothing before the newest 5,000 ms", () => {
    expect(bounds(undefined, "2024-12-06T11:59:54.999Z")).toEqual({ kind: "backfill", oldest: "1733486394.999000", latest: TOP })
    expect(bounds(undefined, "2024-12-06T11:59:55.000Z")).toBeNull()
    expect(bounds(walked(before(120_000)), "2024-12-07T00:00:00.000Z")).toBeNull()
  })

  test("writes a walk's members in the order a cursor holding it is read back in", () => {
    const cursor = { ...walked(before(120_000)), walk: planWalk(walked(before(120_000)), WINDOW, null, "2024-12-06T12:00:28.500Z") }

    expect(cursor.walk?.kind).toBe("poll")
    expect(JSON.stringify(readBack(cursor))).toBe(JSON.stringify(cursor))
  })
})

describe("how far a Slack conversation's first walk has got", () => {
  // From the walk's newest end back to 90 days before the window's end: 5,000 ms short of 90 days.
  const RANGE_MS = HISTORY_MS - NEWEST_UNREAD_MS
  const firstWalk = (walk: Partial<Walk>): ConversationCursor => {
    const planned = planWalk(undefined, WINDOW, null, null)
    if (planned === null) throw new Error("no first walk was planned")
    return { ...walked(END), caughtUp: false, walkedAt: null, lookedBackAt: null, walk: { ...planned, ...walk } }
  }

  test("counts the milliseconds read back from the newest end, out of the walk's whole range", () => {
    expect(walkProgress(firstWalk({}))).toEqual({ done: 0, total: RANGE_MS })
    // A page reached back 30 days and 5,000 ms before the window's end: 30 days of the range are read.
    expect(walkProgress(firstWalk({ next: "1730894395.000000" }))).toEqual({ done: 30 * DAY_MS, total: RANGE_MS })
    expect(walkProgress(firstWalk({ next: NINETY_DAYS }))).toEqual({ done: RANGE_MS, total: RANGE_MS })
  })

  test("counts the range read whole once a page said there is no more, while threads are still to be read", () => {
    expect(walkProgress(firstWalk({ next: SEVENTY_TWO_HOURS, read: true, threads: [POSTED] }))).toEqual({ done: RANGE_MS, total: RANGE_MS })
  })

  test("says nothing once a walk has ended, nor of a look-back or a poll, which are short", () => {
    expect(walkProgress(walked(END))).toBeUndefined()
    expect(walkProgress({ ...walked(END), caughtUp: false })).toBeUndefined()
    expect(walkProgress(firstWalk({ kind: "lookBack" }))).toBeUndefined()
    expect(walkProgress({ ...firstWalk({}), caughtUp: true })).toBeUndefined()
    expect(walkProgress(FULL)).toBeUndefined()
  })
})

describe("what a Slack conversation's cursor remembers", () => {
  test("forgets a first message 1,209,600,000 ms before the walk was planned, with its thread, and keeps one a microsecond later", () => {
    const cursor: ConversationCursor = {
      ...walked(before(120_000)),
      messages: { "1732276800.000000": { replies: 1, latestReply: "1732276900.000000" }, "1732276800.000001": {}, [POSTED]: {} },
      threads: { "1732276800.000000": { "1732276900.000000": {} }, "1732276800.000001": { "1732277000.000000": {} } }
    }
    const kept: ConversationCursor = {
      ...cursor,
      messages: { "1732276800.000001": {}, [POSTED]: {} },
      threads: { "1732276800.000001": { "1732277000.000000": {} } }
    }

    expect(forget(cursor, END)).toStrictEqual(kept)
    expect(JSON.stringify(readBack(forget(cursor, END)))).toBe(JSON.stringify(kept))
    expect(forget(cursor, "2024-12-06T12:00:00.001Z")).toStrictEqual({ ...kept, messages: { [POSTED]: {} }, threads: {} })
    expect(forget(FULL, END)).toStrictEqual(FULL)
  })

  test("keeps past 14 days a first message the brake holds, or one a reply of which it holds, with its thread, and forgets the rest", () => {
    const held = { hash: "0123456789abcdef", failing: true as const, missingSince: "1733400900.000000" }
    const cursor: ConversationCursor = {
      ...walked(before(120_000)),
      messages: {
        "1732190400.000000": held,
        "1732190500.000000": { hash: "fedcba9876543210", replies: 1, latestReply: "1732190600.000000", reread: true },
        "1732190700.000000": { hash: "00112233445566ff", replies: 1, latestReply: "1732190800.000000" },
        [POSTED]: {}
      },
      threads: {
        "1732190400.000000": { "1732190450.000000": { hash: "ffeeddccbbaa9988" } },
        "1732190500.000000": { "1732190600.000000": held },
        "1732190700.000000": { "1732190800.000000": { hash: "8899aabbccddeeff" } },
        // A thread whose first message memory does not hold, as one left out: its held reply keeps it.
        "1732190900.000000": { "1732190950.000000": held }
      }
    }
    const { "1732190700.000000": forgotten, ...messages } = cursor.messages
    const { "1732190700.000000": forgottenThread, ...threads } = cursor.threads

    expect([forgotten, forgottenThread]).not.toContain(undefined)
    expect(forget(cursor, END)).toStrictEqual({ ...cursor, messages, threads })
    expect(JSON.stringify(readBack(forget(cursor, END)))).toBe(JSON.stringify({ ...cursor, messages, threads }))
  })

  test("writes a message remembered with every member at its default as {}, which reads back with them", () => {
    const cursor = readBack({ ...walked(END), messages: { [PLAIN]: memoryOf(PLAIN, defaultsOf(PLAIN)) } })

    expect(memoryOf(PLAIN, defaultsOf(PLAIN))).toStrictEqual({})
    expect(remembered(cursor, PLAIN)).toStrictEqual(defaultsOf(PLAIN))
    expect(remembered(FULL, PLAIN)).toStrictEqual(defaultsOf(PLAIN))
  })

  test("writes each member not at its default, in the order the cursor is read back in, and reads each back", () => {
    const edited: Remembered = {
      version: "1733400060.000000+edited#02",
      hash: "0123456789abcdef",
      replies: 2,
      latestReply: BROADCAST,
      reread: true,
      failing: true,
      missingSince: "1733486275.000000"
    }
    const changed = Object.entries(edited).map(([member, value]) => memoryOf(POSTED, { ...defaultsOf(POSTED), [member]: value }))
    const written = { ...walked(END), messages: { [POSTED]: memoryOf(POSTED, edited) } }

    expect(changed).toStrictEqual(Object.entries(edited).map(([member, value]) => ({ [member]: value })))
    expect(JSON.stringify(readBack(written))).toBe(JSON.stringify(written))
    expect(remembered(readBack(written), POSTED)).toStrictEqual(edited)
    expect(remembered(FULL, BOT_POST)).toStrictEqual({
      ...defaultsOf(BOT_POST),
      version: "left",
      replies: 1,
      latestReply: "1733400250.000500",
      reread: true
    })
  })

  test("writes and reads a reply's memory, which holds nothing only a first message has", () => {
    const held: RememberedReply = { version: `${BROADCAST}#02`, hash: "00112233445566ff", failing: true, missingSince: "1733400900.000000" }
    const firstMessage: Remembered = { ...defaultsOf(REPLIED), version: "deleted", replies: 3, latestReply: BROADCAST, reread: true }

    expect(rememberedReply(FULL, POSTED, BROADCAST)).toStrictEqual(held)
    expect(rememberedReply(FULL, POSTED, REPLIED)).toStrictEqual({
      version: REPLIED,
      hash: "fedcba9876543210",
      failing: false,
      missingSince: null
    })
    expect(replyMemoryOf(BROADCAST, held)).toStrictEqual(FULL.threads[POSTED]?.[BROADCAST])
    expect(replyMemoryOf(REPLIED, { version: REPLIED, hash: null, failing: false, missingSince: null })).toStrictEqual({})
    // Handed all a first message remembers, it writes only what a reply holds.
    expect(replyMemoryOf(REPLIED, firstMessage)).toStrictEqual({ version: "deleted" })
  })

  test("remembers nothing of a message or a reply it does not hold, nor of a name every object answers to", () => {
    expect(remembered(FULL, "1733400000.999999")).toBeNull()
    expect(remembered(FULL, REPLIED)).toBeNull()
    expect(remembered(FULL, "constructor")).toBeNull()
    expect(rememberedReply(FULL, POSTED, "1733400000.999999")).toBeNull()
    expect(rememberedReply(FULL, BOT_POST, REPLIED)).toBeNull()
    expect(rememberedReply(FULL, REPLIED, POSTED)).toBeNull()
    expect(rememberedReply(FULL, "constructor", "toString")).toBeNull()
    expect(rememberedReply(FULL, POSTED, "constructor")).toBeNull()
  })
})
