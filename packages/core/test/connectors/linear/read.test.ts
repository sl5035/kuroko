import { describe, expect, test } from "vitest"
import type { Batch, Cursor } from "../../../src/connectors/contract"
import { SecretNotHeldError, StreamGoneError } from "../../../src/connectors/errors"
import { commentEvent, personEvent } from "../../../src/connectors/linear/mapping"
import { readStream, type ReadOptions } from "../../../src/connectors/linear/read"
import type { IssueNode } from "../../../src/connectors/linear/schemas"
import { scopeOf, type StreamKind } from "../../../src/connectors/linear/streams"
import type { RecordedResponse, TestPlatform } from "../../../src/testing/index"
import { ADA, comment, entry, historyOf, idOf, issue, MEMBER, numbered, person } from "./nodes"
import { answered, askedOf, asking, budgets, clientOf, failureOf, further, NEVER, platformOn, userNames } from "./scripted"

/** The member of a query's data that a kind of stream has its items under. */
type Field = StreamKind["field"]

/** Where a read ends whose window ends where the tests' clock stands, at noon: 5,000 ms before it. */
const UNTIL = "2026-12-06T11:59:55.000Z"
const EPOCH = "1970-01-01T00:00:00.000Z"
/** Where an account's reading starts, in a test whose read takes more than one slice to its window. */
const SINCE = "2026-11-20T00:00:00.000Z"
/** Where an account's reading starts, in a test whose read reaches its window with its first slice. */
const LATELY = "2026-12-01T00:00:00.000Z"
/** When the made-up workspace was made, unless a test says another time. */
const MADE = "2026-09-15T08:00:00.000Z"
/** The cursor of a stream that was caught up two minutes before the window ends. */
const CAUGHT_UP = { v: 1, through: "2026-12-06T11:57:55.000Z", caughtUp: true }
/** The cursor of a stream whose read has reached the window. */
const AT_WINDOW = { v: 1, through: UNTIL, caughtUp: true }
/** A cursor of Linear's own, as a page that has a next one gives it. */
const AFTER = "a-cursor-of-linear"
// What a read's first request holds of its stream: an item that was changed, none in a list that ends, none in one that goes on.
const CHANGED = { nodes: [{ id: idOf(1) }], pageInfo: { hasNextPage: false } }
const UNCHANGED = { nodes: [], pageInfo: { hasNextPage: false } }
const MAY_HAVE_CHANGED = { nodes: [], pageInfo: { hasNextPage: true } }

/** A read of a stream, with the platform it asks through. */
interface Reading {
  platform: TestPlatform
  /** Reads the stream from a cursor, none unless one is given, up to the window that ends where the platform's clock stands. */
  read(cursor?: Cursor | null, signal?: AbortSignal): AsyncIterable<Batch>
}

/**
 * A read on a client that is answered with `replies` in their order: of the comments of the team t1, for an account that
 * reads that team from the start of everything, 50 items a page and with a key, unless `rest` says otherwise.
 */
function reading(
  replies: RecordedResponse[],
  rest: { stream?: string; since?: string | null; pageSize?: number; apiKey?: () => Promise<string> } = {}
): Reading {
  const { stream = "comments:t1", since = null, pageSize, apiKey } = rest
  const platform = platformOn(replies)
  const client = clientOf(platform, apiKey === undefined ? {} : { apiKey })
  const options: ReadOptions = { client, scope: scopeOf(stream, ["t1"]), since, pageSize }
  return {
    platform,
    read: (cursor = null, signal = NEVER) => readStream(options, cursor, { end: new Date(platform.clock.now()).toISOString() }, signal)
  }
}

/** The batches a read yields, and what it rejects with where it does not end by itself. With `stop`, the read is left after so many. */
async function ended(read: AsyncIterable<Batch>, stop = Infinity): Promise<{ batches: Batch[]; failure: unknown }> {
  const batches: Batch[] = []
  try {
    for await (const batch of read) {
      batches.push(batch)
      if (batches.length === stop) break
    }
    return { batches, failure: undefined }
  } catch (err) {
    return { batches, failure: err }
  }
}

/** The list a query asks for the team t1 in, as a key that shows the team sees it. */
function shown(visibility = "public"): object {
  return { nodes: [{ id: "t1", visibility }], pageInfo: { hasNextPage: false } }
}

/**
 * What a read's first request answers: something was changed among the comments of a team the key shows as public, in a
 * workspace made at MADE, unless `rest` says otherwise. The people's reply, under `users`, holds no team.
 */
function firstReply(rest: { field?: Field; list?: object; teams?: object; made?: string } = {}): RecordedResponse {
  const { field = "comments", list = CHANGED, teams = shown(), made = MADE } = rest
  return answered({ organization: { createdAt: made }, ...(field === "users" ? {} : { teams }), [field]: list })
}

/**
 * A page of a stream's items, of comments unless `rest` names another list: the last of its slice, unless `after` is the
 * cursor that the next one follows. As Linear does, a last page tells the cursor of its last item, and none when it is empty.
 */
function pageOf(
  nodes: unknown[] = [],
  after: string | null = null,
  rest: { field?: Field; headers?: Record<string, string> } = {}
): RecordedResponse {
  const { field = "comments", headers } = rest
  const endCursor = after ?? (nodes.length === 0 ? null : "the-cursor-of-the-last-item")
  return answered({ [field]: { nodes, pageInfo: { hasNextPage: after !== null, endCursor } } }, headers)
}

/** A read's first request for the comments of t1, as a test tells a request. */
function commentsChanged(from: string): string {
  return asking("CommentChanged", { team: "t1", from })
}

/** The request for a page of the comments of t1: 50 of them and the first page of its slice, unless `rest` says otherwise. */
function commentsPage(from: string, to: string, rest: { first?: number; after?: string } = {}): string {
  return asking("Comments", { team: "t1", from, to, first: rest.first ?? 50, after: rest.after ?? null })
}

describe("a stream read in time slices", () => {
  test("never asks for the newest 5 seconds", async () => {
    const atNoon = reading([firstReply(), pageOf()], { since: LATELY })
    const aMillisecondLater = reading([firstReply(), pageOf()], { since: LATELY })
    aMillisecondLater.platform.clock.advance(1)

    const read = [await ended(atNoon.read()), await ended(aMillisecondLater.read())]

    expect(askedOf(atNoon.platform)).toEqual([commentsChanged(LATELY), commentsPage(LATELY, "2026-12-06T11:59:55.000Z")])
    expect(askedOf(aMillisecondLater.platform)).toEqual([commentsChanged(LATELY), commentsPage(LATELY, "2026-12-06T11:59:55.001Z")])
    expect(read.map(({ batches }) => batches.at(-1)?.cursor)).toEqual([
      { v: 1, through: "2026-12-06T11:59:55.000Z", caughtUp: true },
      { v: 1, through: "2026-12-06T11:59:55.001Z", caughtUp: true }
    ])
  })

  test("reads a first time in slices of 7 days from since", async () => {
    const [older, newer] = [comment({ id: idOf(1), user: MEMBER }), comment({ id: idOf(2) })]
    const { platform, read } = reading([firstReply(), pageOf([older]), pageOf([newer])], { since: SINCE })

    const { batches, failure } = await ended(read())

    expect(failure).toBeUndefined()
    // The workspace was made in September: where an account says a start, its first slice is 7 days from that start.
    expect(askedOf(platform)).toEqual([
      commentsChanged(SINCE),
      commentsPage(SINCE, "2026-11-27T00:00:00.000Z"),
      commentsPage("2026-11-26T23:59:00.000Z", UNTIL)
    ])
    // Compared strictly: neither batch names a time to wait for, and the cursor at the window has three members and no more.
    expect(batches).toStrictEqual([
      {
        events: [commentEvent(older, "public", "backfill")],
        cursor: { v: 1, through: "2026-11-27T00:00:00.000Z", caughtUp: false, spanMs: 1_209_600_000 },
        failures: []
      },
      { events: [commentEvent(newer, "public", "backfill")], cursor: { v: 1, through: UNTIL, caughtUp: true }, failures: [] }
    ])
  })

  test("starts a read with no since before the workspace was made", async () => {
    const { platform, read } = reading([firstReply({ made: "2026-11-30T00:00:00.000Z" }), pageOf(), pageOf()])

    await ended(read())

    // Everything that was changed before the workspace was made is the first slice, and the next begins where it ends.
    expect(askedOf(platform)).toEqual([
      commentsChanged(EPOCH),
      commentsPage(EPOCH, "2026-11-30T00:00:00.000Z"),
      commentsPage("2026-11-29T23:59:00.000Z", UNTIL)
    ])
  })

  test("runs the first slice of a read with no since to its window, where the workspace was made at or after it", async () => {
    const asked: string[][] = []
    for (const made of ["2026-12-06T11:59:54.999Z", UNTIL, "2026-12-06T12:00:00.000Z"]) {
      const { platform, read } = reading([firstReply({ made }), pageOf(), pageOf()])
      await ended(read())
      asked.push(askedOf(platform).slice(1))
    }

    expect(asked).toEqual([
      [commentsPage(EPOCH, "2026-12-06T11:59:54.999Z"), commentsPage("2026-12-06T11:58:54.999Z", UNTIL)],
      [commentsPage(EPOCH, UNTIL)],
      [commentsPage(EPOCH, UNTIL)]
    ])
  })

  test("reads the people whole, whatever since says", async () => {
    const replies = [
      firstReply({ field: "users", made: "2026-11-30T00:00:00.000Z" }),
      pageOf([person()], null, { field: "users" }),
      pageOf([], null, { field: "users" })
    ]
    const { platform, read } = reading(replies, { stream: "people", since: "2026-11-29T12:00:00.000Z" })

    const { batches } = await ended(read())

    // No team is named, and the reading starts in 1970 though the account's starts a week ago.
    expect(askedOf(platform)).toEqual([
      asking("UserChanged", { from: EPOCH }),
      asking("Users", { from: EPOCH, to: "2026-11-30T00:00:00.000Z", first: 50, after: null }),
      asking("Users", { from: "2026-11-29T23:59:00.000Z", to: UNTIL, first: 50, after: null })
    ])
    expect(batches.map(({ events }) => events)).toEqual([[personEvent(person(), "backfill")], []])
  })

  test("asks each kind of stream its own two queries, a team's with the team before the times", async () => {
    const kinds: Array<[stream: string, field: Field]> = [
      ["issues:t1", "issues"],
      ["comments:t1", "comments"],
      ["projects:t1", "projects"],
      ["people", "users"]
    ]

    const asked: string[][] = []
    for (const [stream, field] of kinds) {
      const { platform, read } = reading([firstReply({ field, made: UNTIL }), pageOf([], null, { field })], { stream, since: LATELY })
      await ended(read())
      asked.push(askedOf(platform))
    }

    const page = { to: UNTIL, first: 50, after: null }
    expect(asked).toEqual([
      [asking("IssueChanged", { team: "t1", from: LATELY }), asking("Issues", { team: "t1", from: LATELY, ...page })],
      [asking("CommentChanged", { team: "t1", from: LATELY }), asking("Comments", { team: "t1", from: LATELY, ...page })],
      [asking("ProjectChanged", { team: "t1", from: LATELY }), asking("Projects", { team: "t1", from: LATELY, ...page })],
      [asking("UserChanged", { from: EPOCH }), asking("Users", { from: EPOCH, ...page })]
    ])
  })

  test("asks for 50 a page, or the page size it was handed", async () => {
    const plain = reading([firstReply(), pageOf()], { since: LATELY })
    const small = reading([firstReply(), pageOf()], { since: LATELY, pageSize: 3 })

    await ended(plain.read())
    await ended(small.read())

    expect(askedOf(plain.platform)[1]).toBe(commentsPage(LATELY, UNTIL, { first: 50 }))
    expect(askedOf(small.platform)[1]).toBe(commentsPage(LATELY, UNTIL, { first: 3 }))
  })

  test("halves the slice after one of 21 pages, and doubles it after one of a single page", async () => {
    const since = "2026-01-01T00:00:00.000Z"
    // Twenty pages of the first slice that each say another follows, that slice's last page, and three slices of one page each.
    const pages = [...Array.from({ length: 20 }, (_, at) => pageOf([], `after-${at + 1}`)), pageOf(), pageOf(), pageOf(), pageOf()]
    const { platform, read } = reading([firstReply(), ...pages], { since })

    const { batches } = await ended(read(), 24)

    const asked = askedOf(platform)
    const firstSlice = (after?: string): string => commentsPage(since, "2026-01-08T00:00:00.000Z", { after })
    expect(asked.slice(1, 22)).toEqual([firstSlice(), ...Array.from({ length: 20 }, (_, at) => firstSlice(`after-${at + 1}`))])
    // Three and a half days after the slice of 21 pages, then 7 days and 14 after slices of a single page.
    expect(asked.slice(22)).toEqual([
      commentsPage("2026-01-07T23:59:00.000Z", "2026-01-11T12:00:00.000Z"),
      commentsPage("2026-01-11T11:59:00.000Z", "2026-01-18T12:00:00.000Z"),
      commentsPage("2026-01-18T11:59:00.000Z", "2026-02-01T12:00:00.000Z")
    ])
    expect(batches[19]?.cursor).toEqual({
      v: 1,
      through: since,
      caughtUp: false,
      slice: { end: "2026-01-08T00:00:00.000Z", after: "after-20", pages: 20 }
    })
    expect(batches[20]?.cursor).toEqual({ v: 1, through: "2026-01-08T00:00:00.000Z", caughtUp: false, spanMs: 302_400_000 })
  })

  test("ends a poll at its first request when nothing was changed", async () => {
    const poll = reading([firstReply({ list: UNCHANGED })])
    // A stream that was never read and holds nothing is caught up the same way: there is nothing to read back.
    const firstRead = reading([firstReply({ list: UNCHANGED })], { since: SINCE })

    const [polled, readFirst] = [await ended(poll.read(CAUGHT_UP)), await ended(firstRead.read())]

    const atRest = [{ events: [], cursor: { v: 1, through: "2026-12-06T11:59:55.000Z", caughtUp: true }, failures: [] }]
    expect(askedOf(poll.platform)).toEqual([commentsChanged("2026-12-06T11:56:55.000Z")])
    expect(polled).toStrictEqual({ batches: atRest, failure: undefined })
    expect(askedOf(firstRead.platform)).toEqual([commentsChanged(SINCE)])
    expect(readFirst).toStrictEqual({ batches: atRest, failure: undefined })
  })

  test("reads the slice when the first reply holds no item and says its list goes on", async () => {
    const { platform, read } = reading([firstReply({ list: MAY_HAVE_CHANGED }), pageOf()])

    const { batches } = await ended(read(CAUGHT_UP))

    expect(askedOf(platform)).toEqual([
      commentsChanged("2026-12-06T11:56:55.000Z"),
      commentsPage("2026-12-06T11:56:55.000Z", "2026-12-06T11:59:55.000Z")
    ])
    expect(batches).toStrictEqual([{ events: [], cursor: AT_WINDOW, failures: [] }])
  })

  test("reads the slice from 60,000 ms before what is stored when something was changed", async () => {
    const changed = comment({ user: MEMBER })
    const { platform, read } = reading([firstReply(), pageOf([changed])])

    const { batches } = await ended(read(CAUGHT_UP))

    expect(askedOf(platform)).toEqual([
      commentsChanged("2026-12-06T11:56:55.000Z"),
      commentsPage("2026-12-06T11:56:55.000Z", "2026-12-06T11:59:55.000Z")
    ])
    expect(batches).toStrictEqual([{ events: [commentEvent(changed, "public", "poll")], cursor: AT_WINDOW, failures: [] }])
  })

  test("asks nothing when its window ends at or before what is stored", async () => {
    const through = (time: string): { v: number; through: string; caughtUp: boolean } => ({ v: 1, through: time, caughtUp: true })
    // A slice that an earlier read began and that ends after this window, as after the clock was set back.
    const inSlice = { ...through("2026-12-06T11:00:00.000Z"), slice: { end: "2026-12-06T12:00:00.000Z", after: AFTER, pages: 1 } }
    const cursors = [through("2026-12-06T11:59:55.000Z"), through("2026-12-06T11:59:55.001Z"), inSlice, through("2026-12-06T11:59:54.999Z")]

    const outcomes: unknown[] = []
    for (const cursor of cursors) {
      const { platform, read } = reading([firstReply({ list: UNCHANGED })])
      const { batches, failure } = await ended(read(cursor))
      outcomes.push([batches.length, platform.http.requests.length, failure])
    }

    expect(outcomes).toEqual([
      [0, 0, undefined],
      [0, 0, undefined],
      [0, 0, undefined],
      [1, 1, undefined]
    ])
  })

  test("goes on in the slice a read was cut in", async () => {
    const cut = { v: 1, through: SINCE, caughtUp: false, slice: { end: "2026-11-27T00:00:00.000Z", after: AFTER, pages: 2 } }
    // By the first reply's word nothing was changed since the slice began: its pages are read to the last all the same.
    const { platform, read } = reading([firstReply({ list: UNCHANGED }), pageOf()], { since: SINCE })

    const { batches } = await ended(read(cut), 1)

    expect(askedOf(platform)).toEqual([commentsChanged(SINCE), commentsPage(SINCE, "2026-11-27T00:00:00.000Z", { after: AFTER })])
    expect(batches.map(({ cursor }) => cursor)).toEqual([
      { v: 1, through: "2026-11-27T00:00:00.000Z", caughtUp: false, spanMs: 604_800_000 }
    ])
  })

  test("marks what it reads as backfill until a read reaches its window", async () => {
    const [early, late] = [comment({ id: idOf(1) }), comment({ id: idOf(2) })]
    const first = reading([firstReply(), pageOf([early])], { since: LATELY })
    const next = reading([firstReply(), pageOf([late])], { since: LATELY })

    const { batches } = await ended(first.read())
    // The next read, two minutes later, goes on from the cursor the first one left.
    next.platform.clock.advance(120_000)
    const polled = await ended(next.read(batches[0]?.cursor))

    // What the batch that reaches the window holds was still read back, and is marked so.
    expect(batches).toStrictEqual([{ events: [commentEvent(early, "public", "backfill")], cursor: AT_WINDOW, failures: [] }])
    expect(polled.batches.map(({ events }) => events)).toEqual([[commentEvent(late, "public", "poll")]])
  })

  test("makes one batch of each page: its items' events, what did not fit of it, and the cursor after it", async () => {
    const kept = comment({ id: idOf(1), user: MEMBER })
    const undated = { ...comment({ id: idOf(2) }), updatedAt: "yesterday" }
    const { read } = reading([firstReply(), pageOf([kept, undated], AFTER), pageOf()], { since: LATELY })

    const { batches } = await ended(read())

    expect(batches).toStrictEqual([
      {
        events: [commentEvent(kept, "public", "backfill")],
        cursor: { v: 1, through: LATELY, caughtUp: false, slice: { end: UNTIL, after: AFTER, pages: 1 } },
        failures: [{ source: "linear", kind: "comment", objectId: `comment:${idOf(2)}`, reason: "schema_drift" }]
      },
      { events: [], cursor: AT_WINDOW, failures: [] }
    ])
  })

  test("ends a batch with the time the requests' budget asks for, and reads no further", async () => {
    const short = budgets({ requests: 1_250 })
    const kept = comment({ user: MEMBER })
    const midway = reading([firstReply(), pageOf([kept], AFTER, { headers: short }), pageOf()], { since: SINCE })
    const atItsEnd = reading([firstReply(), pageOf([kept], null, { headers: short })])

    const [cut, whole] = [await ended(midway.read()), await ended(atItsEnd.read(CAUGHT_UP))]

    // One request short of half of 2,500 is back in 1,440 ms. The batch keeps its events, and its cursor the place in the slice.
    expect(cut.batches).toStrictEqual([
      {
        events: [commentEvent(kept, "public", "backfill")],
        cursor: { v: 1, through: SINCE, caughtUp: false, slice: { end: "2026-11-27T00:00:00.000Z", after: AFTER, pages: 1 } },
        failures: [],
        resumeAt: "2026-12-06T12:00:01.440Z"
      }
    ])
    expect(midway.platform.http.requests).toHaveLength(2)
    // The batch that reaches the window names no time, whatever is left: a time there would bring the next poll sooner.
    expect(whole.batches).toStrictEqual([{ events: [commentEvent(kept, "public", "poll")], cursor: AT_WINDOW, failures: [] }])
  })

  test("asks the points' budget with the next page's own cost", async () => {
    // A page of comments costs 322 points and a page of issues 3,042. Half of 3,000,000 points stay with exactly that many more.
    const cases: Array<[stream: string, field: Field, left: number]> = [
      ["comments:t1", "comments", 1_500_321],
      ["comments:t1", "comments", 1_500_322],
      ["issues:t1", "issues", 1_503_041],
      ["issues:t1", "issues", 1_503_042]
    ]

    const waits: unknown[] = []
    for (const [stream, field, complexity] of cases) {
      const headers = budgets({ requests: 2_400, complexity })
      const replies = [firstReply({ field }), pageOf([], null, { field, headers }), pageOf([], null, { field })]
      const { batches } = await ended(reading(replies, { stream, since: SINCE }).read())
      waits.push([batches.length, batches[0]?.resumeAt])
    }

    expect(waits).toEqual([
      [1, "2026-12-06T12:00:00.002Z"],
      [2, undefined],
      [1, "2026-12-06T12:00:00.002Z"],
      [2, undefined]
    ])
  })

  test("counts a read's first request with its first batch, and a later batch from its own page on", async () => {
    const late = entry({ toDueDate: "2026-10-30" })
    // Issues that each need one request more: the first page of each one's history says that another follows.
    const needy = (from: number, count: number): IssueNode[] =>
      Array.from({ length: count }, (_, at) => numbered(from + at, { history: historyOf([], `after-${from + at}`) }))
    const [first, second] = [needy(1, 17), needy(101, 18)]
    const replies = [
      firstReply({ field: "issues" }),
      pageOf(first, AFTER, { field: "issues" }),
      ...first.slice(0, 16).map(({ id }) => further(id, historyOf([late]))),
      pageOf(second, null, { field: "issues" }),
      ...second.slice(0, 17).map(({ id }) => further(id, historyOf([late])))
    ]
    const { platform, read } = reading(replies, { stream: "issues:t1", since: LATELY })

    const { batches, failure } = await ended(read())

    // Of a batch's 20 requests two are kept for names. Sixteen histories fit beside the first request and a page, seventeen beside a page.
    expect(failure).toBeUndefined()
    expect(batches.map(({ events, failures }) => [events.length, failures])).toEqual([
      [16, [{ source: "linear", kind: "issue", objectId: `issue:${idOf(17)}`, reason: "history_unread" }]],
      [17, [{ source: "linear", kind: "issue", objectId: `issue:${idOf(118)}`, reason: "history_unread" }]]
    ])
    expect(platform.http.requests).toHaveLength(36)
  })

  test("asks once in a read for a name that two of its pages hold, and again in the read after it", async () => {
    const handover = [entry({ toAssigneeId: ADA.id })]
    const [one, two, three] = [1, 2, 3].map((number) => numbered(number, { history: historyOf(handover) }))
    const replies = [
      firstReply({ field: "issues" }),
      pageOf([one], AFTER, { field: "issues" }),
      userNames([ADA]),
      pageOf([two], null, { field: "issues" }),
      firstReply({ field: "issues" }),
      pageOf([three], null, { field: "issues" }),
      userNames([ADA])
    ]
    const { platform, read } = reading(replies, { stream: "issues:t1", since: LATELY })

    const first = await ended(read())
    platform.clock.advance(120_000)
    const next = await ended(read(first.batches.at(-1)?.cursor))

    expect([first.failure, next.failure]).toEqual([undefined, undefined])
    expect(askedOf(platform).map((request) => request.split(" ")[0])).toEqual([
      "IssueChanged",
      "Issues",
      "UserNames",
      "Issues",
      "IssueChanged",
      "Issues",
      "UserNames"
    ])
    const named = { payload: { changes: [{ field: "assignee", to: "Ada Lindqvist" }] } }
    expect([...first.batches, ...next.batches].flatMap(({ events }) => events)).toMatchObject([named, named, named])
  })

  test("ends as stream_gone when the key no longer shows the team", async () => {
    const notShown = { nodes: [], pageInfo: { hasNextPage: false } }
    // Of a team that is not shown nothing is shown as changed either: the stream is gone all the same, and not at rest.
    const outcomes: unknown[] = []
    for (const list of [CHANGED, UNCHANGED]) {
      const { platform, read } = reading([firstReply({ teams: notShown, list })])
      const { batches, failure } = await ended(read(CAUGHT_UP))
      outcomes.push([failure instanceof StreamGoneError, batches, platform.http.requests.length])
    }

    expect(outcomes).toEqual([
      [true, [], 1],
      [true, [], 1]
    ])
  })

  test("ends as schema_drift, and not as stream_gone, when the list of teams is empty and says it goes on", async () => {
    const { platform, read } = reading([firstReply({ teams: { nodes: [], pageInfo: { hasNextPage: true } } })])

    const { batches, failure } = await ended(read())

    expect(failure).toMatchObject({ code: "schema_drift", path: "data.teams.pageInfo.hasNextPage" })
    expect(batches).toEqual([])
    expect(platform.http.requests).toHaveLength(1)
  })

  test("reads from the start when it is handed a cursor it did not write", async () => {
    const cursors: Array<Cursor | null> = [
      "a cursor no connector wrote",
      { ...CAUGHT_UP, v: 2 },
      { ...CAUGHT_UP, readBy: "another build" },
      null
    ]

    const asked: string[][] = []
    for (const cursor of cursors) {
      const { platform, read } = reading([firstReply(), pageOf(), pageOf()], { since: SINCE })
      await ended(read(cursor))
      asked.push(askedOf(platform))
    }

    const fromTheStart = [
      commentsChanged(SINCE),
      commentsPage(SINCE, "2026-11-27T00:00:00.000Z"),
      commentsPage("2026-11-26T23:59:00.000Z", UNTIL)
    ]
    expect(asked).toEqual([fromTheStart, fromTheStart, fromTheStart, fromTheStart])
  })

  test("ends as schema_drift at a page it cannot read, and yields nothing of it", async () => {
    const unreadable = answered({ comments: { nodes: "a text", pageInfo: { hasNextPage: false, endCursor: null } } })
    const atOnce = reading([firstReply(), unreadable], { since: SINCE })
    const later = reading([firstReply(), pageOf([comment()]), unreadable], { since: SINCE })

    const [first, second] = [await ended(atOnce.read()), await ended(later.read())]

    const drift = { code: "schema_drift", path: "data.comments.nodes" }
    expect([first.failure, second.failure]).toMatchObject([drift, drift])
    // The page before it was a batch of its own, and stays one.
    expect([first.batches.length, second.batches.length]).toEqual([0, 1])
  })

  test("ends as schema_drift when a page says there is more and its cursor does not move", async () => {
    const cut = { v: 1, through: SINCE, caughtUp: false, slice: { end: "2026-11-27T00:00:00.000Z", after: AFTER, pages: 1 } }
    const noCursor = (field: Field): RecordedResponse =>
      answered({ [field]: { nodes: [], pageInfo: { hasNextPage: true, endCursor: null } } })
    const outcomes = [
      await ended(reading([firstReply(), pageOf([comment()], AFTER)], { since: SINCE }).read(cut)),
      await ended(reading([firstReply(), noCursor("comments")], { since: SINCE }).read(cut)),
      await ended(reading([firstReply(), noCursor("comments")], { since: SINCE }).read()),
      await ended(reading([firstReply({ field: "users" }), noCursor("users")], { stream: "people" }).read())
    ]
    // A slice's last page may give any cursor, the one it was asked with too: nothing is asked with it.
    const last = answered({ comments: { nodes: [], pageInfo: { hasNextPage: false, endCursor: AFTER } } })
    const ending = await ended(reading([firstReply(), last], { since: SINCE }).read(cut), 1)

    const drift = { code: "schema_drift", path: "data.comments.pageInfo.endCursor" }
    expect(outcomes.map(({ failure }) => failure)).toMatchObject([
      drift,
      drift,
      drift,
      { code: "schema_drift", path: "data.users.pageInfo.endCursor" }
    ])
    expect(outcomes.map(({ batches }) => batches)).toEqual([[], [], [], []])
    expect(ending).toStrictEqual({
      batches: [{ events: [], cursor: { v: 1, through: "2026-11-27T00:00:00.000Z", caughtUp: false, spanMs: 604_800_000 }, failures: [] }],
      failure: undefined
    })
  })

  test("labels an issue and a comment by the team's visibility", async () => {
    const labels: unknown[] = []
    for (const visibility of ["public", "restricted", "private", "secret"]) {
      const ofIssues = [firstReply({ field: "issues", teams: shown(visibility) }), pageOf([issue()], null, { field: "issues" })]
      const ofComments = [firstReply({ teams: shown(visibility) }), pageOf([comment()])]
      const read = [
        await ended(reading(ofIssues, { stream: "issues:t1", since: LATELY }).read()),
        await ended(reading(ofComments, { since: LATELY }).read())
      ]
      labels.push([visibility, ...read.flatMap(({ batches }) => batches.flatMap(({ events }) => events.map((event) => event.visibility)))])
    }

    // A word that Linear adds for a team is taken for the closer of the two.
    expect(labels).toEqual([
      ["public", "public", "public"],
      ["restricted", "private", "private"],
      ["private", "private", "private"],
      ["secret", "private", "private"]
    ])
  })

  test("passes on that no key is held, and a stop", async () => {
    const notHeld = new SecretNotHeldError("apiKey")
    const keyless = reading([firstReply()], { apiKey: () => Promise.reject(notHeld) })
    const reason = new Error("paused")
    const stopped = new AbortController()
    const cut = reading([firstReply(), pageOf([], AFTER), pageOf()], { since: SINCE })

    const withNoKey = await ended(keyless.read())
    const batches = cut.read(null, stopped.signal)[Symbol.asyncIterator]()
    const first = await batches.next()
    stopped.abort(reason)
    const afterTheStop = await failureOf(batches.next())

    expect(withNoKey.failure).toBe(notHeld)
    expect([withNoKey.batches, keyless.platform.http.requests]).toEqual([[], []])
    // The stop came between two pages: the first was a batch, and the second is not asked for.
    expect(first.done).toBe(false)
    expect(afterTheStop).toBe(reason)
    expect(cut.platform.http.requests).toHaveLength(2)
  })

  test("is called off before its first request, and while the items of a page are read", async () => {
    const reason = new Error("paused")
    const stoppedAtOnce = new AbortController()
    stoppedAtOnce.abort(reason)
    const neverAsked = reading([firstReply()])
    // The stop comes as the key is asked for the third time: after the page, before the rest of its issue's history.
    const stoppedLater = new AbortController()
    let keysAsked = 0
    const apiKey = (): Promise<string> => {
      keysAsked += 1
      if (keysAsked === 3) stoppedLater.abort(reason)
      return Promise.resolve("made-up-key")
    }
    const long = numbered(1, { history: historyOf([], AFTER) })
    const replies = [firstReply({ field: "issues" }), pageOf([long], null, { field: "issues" }), further(long.id, historyOf())]
    const midItems = reading(replies, { stream: "issues:t1", since: LATELY, apiKey })

    const outcomes = [await ended(neverAsked.read(null, stoppedAtOnce.signal)), await ended(midItems.read(null, stoppedLater.signal))]

    expect(outcomes.map(({ failure }) => failure)).toEqual([reason, reason])
    expect(outcomes.map(({ batches }) => batches)).toEqual([[], []])
    expect([neverAsked.platform.http.requests.length, midItems.platform.http.requests.length]).toEqual([0, 2])
  })
})
