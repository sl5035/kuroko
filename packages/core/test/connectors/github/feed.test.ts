import { describe, expect, test } from "vitest"
import type { Batch, Cursor, SourceEvent } from "../../../src/connectors/contract"
import { feedProgress, NEWEST_UNREAD_MS, REQUESTS_PER_BATCH, syncFeed, type FeedSeams } from "../../../src/connectors/github/feed"
import { issueCommentEvents, issueEvents, reviewCommentEvents } from "../../../src/connectors/github/mapping"
import { createRowReader } from "../../../src/connectors/github/rows"
import type { GithubIssue } from "../../../src/connectors/github/schemas"
import { githubTime, type Place } from "../../../src/connectors/github/streams"
import type { RecordedExchange, RecordedResponse, TestPlatform } from "../../../src/testing/index"
import {
  API,
  askedOf,
  clientOf,
  get,
  json,
  left,
  NEVER,
  nextPage,
  platformOn,
  REPOSITORY_PATH,
  REPOSITORY_REPLY,
  timeline,
  turns,
  wordOf
} from "./scripted"
import { commentRow, issueRow, REPOSITORY, REVIEW_HELPER, reviewCommentRow, TIDY_BOT } from "./support"

const ISSUES: Place = { repositoryId: "7001", feed: "issues" }
const COMMENTS: Place = { repositoryId: "7001", feed: "comments" }
const REVIEW_COMMENTS: Place = { repositoryId: "7001", feed: "review_comments" }
/** The address each list is asked at from its start, a hundred rows a page. */
const ISSUES_LIST = "/repositories/7001/issues?state=all&sort=updated&direction=asc&per_page=100"
const COMMENTS_LIST = "/repositories/7001/issues/comments?sort=updated&direction=asc&per_page=100"
const REVIEW_COMMENTS_LIST = "/repositories/7001/pulls/comments?sort=updated&direction=asc&per_page=100"
/** Where the window of a read ends unless a test names another moment: where the tests' clock stands. */
const END = "2026-10-10T10:00:00.000Z"
/** Until when a reply that leaves less than half the budget holds a read back: its reset, an hour after the tests' clock. */
const HELD_UNTIL = "2026-10-10T11:00:00.000Z"
/** The cursor of a stream nothing was read of yet. */
const START = { v: 1, from: null, seen: [], etag: null, caughtUp: false }
/** A made-up text, put where GitHub holds what somebody wrote: nothing of it may be repeated. */
const PLANTED = "tamarind-ferry leaves at noon"

/** A second of the made-up day, as GitHub writes a time. */
function at(clock: string): string {
  return `2026-10-10T${clock}Z`
}

/** The empty timeline of each of the issues numbered, as replies to play back. */
function timelines(...numbers: number[]): RecordedExchange[] {
  return numbers.map((number) => get(timeline(number), json(200, [])))
}

/** What a read stores of an issue whose timeline holds nothing, as its mapping gives it. */
function issueStored(issue: GithubIssue, via: SourceEvent["via"]): SourceEvent[] {
  return issueEvents(REPOSITORY, issue, { events: [], actor: null }, via)
}

/** The ids of what a batch stores, in its own order, the people left out. */
function ids(batch: Batch): string[] {
  return batch.events.filter((event) => event.kind !== "person").map((event) => event.objectId)
}

/** How each event of a batch says it was come by, each word once. */
function marks(batch: Batch): string[] {
  return [...new Set(batch.events.map((event) => event.via))]
}

interface Feed {
  platform: TestPlatform
  /** A read of `place` from `cursor`, from none when omitted, in a window that ends at `end`. */
  sync(place: Place, cursor?: Cursor | null, end?: string, signal?: AbortSignal): AsyncIterable<Batch>
  /** Every batch of such a read, in the order they came. */
  read(place: Place, cursor?: Cursor | null, end?: string): Promise<Batch[]>
  /** The batches such a read yielded until it ended, and what it ended as: a failure in a word, or undefined when it ended well. */
  cut(place: Place, cursor?: Cursor | null, signal?: AbortSignal): Promise<{ batches: Batch[]; ended: unknown }>
}

/** A feed on a platform that plays `recordings` back, whose row reader knows no repository yet; `rest` names a since or a page size. */
function feedOn(recordings: RecordedExchange[], rest: Partial<FeedSeams> = {}): Feed {
  const platform = platformOn(recordings)
  const client = clientOf(platform)
  const seams: FeedSeams = { client, rows: createRowReader(client, platform.logger), since: null, ...rest }
  const sync: Feed["sync"] = (place, cursor = null, end = END, signal = NEVER) => syncFeed(seams, place, cursor, { end }, signal)
  return {
    platform,
    sync,
    async read(place, cursor, end) {
      const batches: Batch[] = []
      for await (const batch of sync(place, cursor, end)) batches.push(batch)
      return batches
    },
    async cut(place, cursor, signal) {
      const batches: Batch[] = []
      try {
        for await (const batch of sync(place, cursor, END, signal)) batches.push(batch)
      } catch (err) {
        return { batches, ended: wordOf(err) }
      }
      return { batches, ended: undefined }
    }
  }
}

/** The batches of a first read of the issues, and how many requests had been made by the time each came. */
async function paced({ platform, sync }: Feed): Promise<{ batches: Batch[]; askedByThen: number[] }> {
  const batches: Batch[] = []
  const askedByThen: number[] = []
  for await (const batch of sync(ISSUES)) {
    batches.push(batch)
    askedByThen.push(platform.http.requests.length)
  }
  return { batches, askedByThen }
}

describe("the reading of a GitHub list from its cursor", () => {
  test("asks a list from its start with no since, and from the account's since cut to its second", async () => {
    const lists: Array<[Place, string]> = [
      [ISSUES, ISSUES_LIST],
      [COMMENTS, COMMENTS_LIST],
      [REVIEW_COMMENTS, REVIEW_COMMENTS_LIST]
    ]
    const since = githubTime("2026-06-01T12:30:45.678Z")
    const nothingYet = { v: 1, from: null, seen: [], etag: null, caughtUp: true }

    const asked: string[][] = []
    for (const [place, list] of lists) {
      const bounded = `${list}&since=2026-06-01T12:30:45Z`
      const whole = feedOn([get(list, json(200, []))])
      const fromSince = feedOn([get(bounded, json(200, [])), get(bounded, json(200, []))], { since })
      await whole.read(place)
      // Neither the window's end nor the clock is in an address: a request is built from the cursor and the account alone.
      const first = await fromSince.read(place, null, "2026-12-31T23:59:59.999Z")
      expect(first).toStrictEqual([{ events: [], cursor: nothingYet, failures: [] }])
      // A cursor that names no time yet leaves the account's own in the address.
      await fromSince.read(place, nothingYet)
      asked.push([...askedOf(whole.platform), ...askedOf(fromSince.platform)])
      expect(whole.platform.http.requests[0]?.headers).not.toHaveProperty("if-none-match")
    }

    expect(asked).toEqual(lists.map(([, list]) => [list, `${list}&since=2026-06-01T12:30:45Z`, `${list}&since=2026-06-01T12:30:45Z`]))
  })

  test("says how far a first read from the account's since has got by the newest change read, and nothing of a read of everything", () => {
    const [since, until] = ["2026-06-01T00:00:00Z", "2026-06-11T00:00:00.000Z"]
    const tenDays = 864_000_000

    expect(feedProgress({ caughtUp: false, from: null }, since, until)).toEqual({ done: 0, total: tenDays })
    expect(feedProgress({ caughtUp: false, from: "2026-06-03T12:00:00Z" }, since, until)).toEqual({ done: tenDays / 4, total: tenDays })
    expect(feedProgress({ caughtUp: false, from: "2026-06-03T12:00:00Z" }, null, until)).toBeUndefined()
    expect(feedProgress({ caughtUp: true, from: "2026-06-10T23:59:00Z" }, since, until)).toBeUndefined()
  })

  test("asks pages of the size it is handed", async () => {
    const small = "/repositories/7001/issues?state=all&sort=updated&direction=asc&per_page=3"
    const single = "/repositories/7001/pulls/comments?sort=updated&direction=asc&per_page=1"
    const issue = issueRow(1, at("09:00:00"))
    const onward = `${small}&after=Y3Vyc29yOjE&page=2`
    const { platform, read } = feedOn(
      [
        get(small, json(200, [issue], nextPage(onward))),
        REPOSITORY_REPLY,
        ...timelines(1),
        get(onward, json(200, [])),
        get(`${small}&since=${at("09:00:00")}`, json(200, [issue]))
      ],
      { pageSize: 3 }
    )
    const one = feedOn([get(single, json(200, []))], { pageSize: 1 })

    await read(ISSUES)
    await one.read(REVIEW_COMMENTS)

    // Every request of the list is of that size, the one that asks again from the cursor too; a timeline keeps its hundred.
    expect(askedOf(platform)).toEqual([small, REPOSITORY_PATH, timeline(1), onward, `${small}&since=${at("09:00:00")}`])
    expect(askedOf(one.platform)).toEqual([single])
  })

  test("yields a batch a page under a cursor that names the last row's time and id, then asks once more from there and keeps that reply's ETag", async () => {
    const [first, second, third] = [issueRow(1, at("09:01:00")), issueRow(2, at("09:02:00")), issueRow(3, at("09:03:00"))]
    const onward = `${ISSUES_LIST}&after=Y3Vyc29yOjI&page=2`
    const closing = `${ISSUES_LIST}&since=${at("09:03:00")}`
    const { platform, read } = feedOn([
      get(ISSUES_LIST, json(200, [first, second], { ...nextPage(onward), etag: 'W/"first-page"' })),
      REPOSITORY_REPLY,
      ...timelines(1, 2, 3),
      get(onward, json(200, [third], { etag: 'W/"second-page"' })),
      get(closing, json(200, [third], { etag: 'W/"from-the-cursor"' }))
    ])

    const batches = await read(ISSUES)

    expect(batches).toStrictEqual([
      {
        events: [...issueStored(first, "backfill"), ...issueStored(second, "backfill")],
        cursor: { v: 1, from: at("09:02:00"), seen: [81002], etag: null, caughtUp: false },
        failures: []
      },
      {
        events: issueStored(third, "backfill"),
        cursor: { v: 1, from: at("09:03:00"), seen: [81003], etag: null, caughtUp: false },
        failures: []
      },
      // Asked again from where it had got to, the list brought nothing new: that reply's ETag is kept, and the stream has caught up.
      { events: [], cursor: { v: 1, from: at("09:03:00"), seen: [81003], etag: 'W/"from-the-cursor"', caughtUp: true }, failures: [] }
    ])
    expect(batches.map(ids)).toEqual([["7001#1", "7001#2"], ["7001#3"], []])
    expect(askedOf(platform)).toEqual([ISSUES_LIST, REPOSITORY_PATH, timeline(1), timeline(2), onward, timeline(3), closing])
    // Only a read's first request can be told that nothing changed, and this read began with no ETag to send.
    expect(platform.http.requests.map(({ headers }) => headers["if-none-match"])).toEqual(platform.http.requests.map(() => undefined))
  })

  test("asks from the cursor's time and skips the rows of that second it has seen, and no other", async () => {
    const cursor = { v: 1, from: at("09:03:00"), seen: [81005], etag: null, caughtUp: true }
    const [known, sameSecond, later] = [issueRow(5, at("09:03:00")), issueRow(6, at("09:03:00")), issueRow(7, at("09:04:00"))]
    const fromCursor = `${ISSUES_LIST}&since=${at("09:03:00")}`
    const closing = `${ISSUES_LIST}&since=${at("09:04:00")}`
    const { platform, read } = feedOn(
      [
        get(fromCursor, json(200, [known, sameSecond, later])),
        REPOSITORY_REPLY,
        ...timelines(6, 7),
        get(closing, json(200, [later], { etag: 'W/"closing"' }))
      ],
      // The account's own time is asked for only while the cursor names none.
      { since: at("08:00:00") }
    )
    // The list ends in the cursor's own second: the row that is new there joins the ones seen.
    const grown = feedOn([
      get(fromCursor, json(200, [known, sameSecond])),
      REPOSITORY_REPLY,
      ...timelines(6),
      get(fromCursor, json(200, [known, sameSecond], { etag: 'W/"both"' }))
    ])
    // A row it has seen comes with a later time: that is another version of it, and it is read.
    const changed = { ...known, updated_at: at("09:05:00") }
    const again = feedOn([
      get(fromCursor, json(200, [changed])),
      REPOSITORY_REPLY,
      ...timelines(5),
      get(`${ISSUES_LIST}&since=${at("09:05:00")}`, json(200, [changed], { etag: 'W/"again"' }))
    ])

    const batches = await read(ISSUES, cursor)

    expect(batches.map(ids)).toEqual([["7001#6", "7001#7"], []])
    expect(batches.map(({ cursor: next }) => next)).toEqual([
      { v: 1, from: at("09:04:00"), seen: [81007], etag: null, caughtUp: true },
      { v: 1, from: at("09:04:00"), seen: [81007], etag: 'W/"closing"', caughtUp: true }
    ])
    // Nothing is asked for the row it had read before: no timeline of issue 5.
    expect(askedOf(platform)).toEqual([fromCursor, REPOSITORY_PATH, timeline(6), timeline(7), closing])
    expect((await grown.read(ISSUES, cursor)).map(({ cursor: next }) => next)).toEqual([
      { v: 1, from: at("09:03:00"), seen: [81005, 81006], etag: null, caughtUp: true },
      { v: 1, from: at("09:03:00"), seen: [81005, 81006], etag: 'W/"both"', caughtUp: true }
    ])
    expect(askedOf(grown.platform)).toEqual([fromCursor, REPOSITORY_PATH, timeline(6), fromCursor])
    expect((await again.read(ISSUES, cursor)).map(ids)).toEqual([["7001#5"], []])
  })

  test("ends a read at a 304 with no batch and one request, having sent the ETag back", async () => {
    const fromCursor = `${COMMENTS_LIST}&since=${at("09:03:00")}`
    const unchanged = feedOn([get(fromCursor, { status: 304 })])
    // A list that held nothing when it was last read is asked from its start, with the ETag of that reply.
    const stillEmpty = feedOn([get(ISSUES_LIST, { status: 304, headers: { etag: '"none-yet"' } })])

    const batches = [
      await unchanged.read(COMMENTS, { v: 1, from: at("09:03:00"), seen: [9001], etag: 'W/"kept"', caughtUp: true }),
      await stillEmpty.read(ISSUES, { v: 1, from: null, seen: [], etag: '"none-yet"', caughtUp: true })
    ]

    expect(batches).toEqual([[], []])
    expect(unchanged.platform.http.requests.map(({ url, headers }) => [url, headers["if-none-match"]])).toEqual([
      [`${API}${fromCursor}`, 'W/"kept"']
    ])
    expect(stillEmpty.platform.http.requests.map(({ url, headers }) => [url, headers["if-none-match"]])).toEqual([
      [`${API}${ISSUES_LIST}`, '"none-yet"']
    ])
  })

  test("takes a 304 it did not ask for as a reply it cannot read", async () => {
    const fromCursor = `${COMMENTS_LIST}&since=${at("09:03:00")}`
    const numbered = `${fromCursor}&page=2`
    const row = commentRow(9001, at("09:03:00"))
    const fromNone = feedOn([get(COMMENTS_LIST, { status: 304 })])
    const noEtag = feedOn([get(fromCursor, { status: 304 })])
    // The first request sent an ETag and was answered with a page; the page after it is asked with none.
    const laterPage = feedOn([get(fromCursor, json(200, [row], nextPage(numbered))), get(numbered, { status: 304 })])

    const ends = [
      await fromNone.cut(COMMENTS),
      await noEtag.cut(COMMENTS, { v: 1, from: at("09:03:00"), seen: [9001], etag: null, caughtUp: true }),
      await laterPage.cut(COMMENTS, { v: 1, from: at("09:03:00"), seen: [9001], etag: 'W/"kept"', caughtUp: true })
    ]

    // GitHub sends none, and a recording played back by its address can: ended in silence, such a read would store nothing for good.
    expect(ends).toEqual(ends.map(() => ({ batches: [], ended: "schema_drift at status" })))
    expect([fromNone, noEtag, laterPage].map(({ platform }) => askedOf(platform))).toEqual([
      [COMMENTS_LIST],
      [fromCursor],
      [fromCursor, numbered]
    ])
    expect(laterPage.platform.http.requests.map(({ headers }) => headers["if-none-match"])).toEqual(['W/"kept"', undefined])
  })

  test("yields nothing when an unchanged list answers 200 with the ETag it had, and the new ETag when it differs", async () => {
    const cursor = { v: 1, from: at("09:03:00"), seen: [9001], etag: 'W/"kept"', caughtUp: true }
    const fromCursor = `${COMMENTS_LIST}&since=${at("09:03:00")}`
    const row = commentRow(9001, at("09:03:00"))
    const same = feedOn([get(fromCursor, json(200, [row], { etag: 'W/"kept"' }))])
    const other = feedOn([get(fromCursor, json(200, [row], { etag: 'W/"newer"' }))])

    const batches = [await same.read(COMMENTS, cursor), await other.read(COMMENTS, cursor)]

    // The store holds that very cursor already: a batch would tell it nothing.
    expect(batches[0]).toEqual([])
    expect(batches[1]).toStrictEqual([{ events: [], cursor: { ...cursor, etag: 'W/"newer"' }, failures: [] }])
    // Nothing is asked for a row it has seen, and the list is not asked a second time.
    expect([askedOf(same.platform), askedOf(other.platform)]).toEqual([[fromCursor], [fromCursor]])
  })

  test("keeps a missing or an empty ETag as none", async () => {
    const row = commentRow(9001, at("09:03:00"))
    const fromCursor = `${COMMENTS_LIST}&since=${at("09:03:00")}`
    const settled = { v: 1, from: at("09:03:00"), seen: [9001], etag: null, caughtUp: true }
    const missing = feedOn([get(COMMENTS_LIST, json(200, [row])), REPOSITORY_REPLY, get(fromCursor, json(200, [row]))])
    const empty = feedOn([get(COMMENTS_LIST, json(200, [row])), REPOSITORY_REPLY, get(fromCursor, json(200, [row], { etag: "" }))])
    // The ETag the cursor had is of a reply the list no longer gives: it is not kept beside a reply that names none.
    const lost = feedOn([get(fromCursor, json(200, [row]))])
    // A poll that found a change, and then no ETag: the cursor of its batch is already the one it ends on.
    const newer = commentRow(9002, at("09:04:00"))
    const told = feedOn([
      get(fromCursor, json(200, [row, newer])),
      REPOSITORY_REPLY,
      get(`${COMMENTS_LIST}&since=${at("09:04:00")}`, json(200, [newer]))
    ])

    const cursors = [
      await missing.read(COMMENTS),
      await empty.read(COMMENTS),
      await lost.read(COMMENTS, { ...settled, etag: 'W/"kept"' })
    ].map((batches) => batches.at(-1)?.cursor)

    // An empty text in the cursor would make it one that cannot be read, and the stream would be read from its start.
    expect(cursors).toEqual([settled, settled, settled])
    expect(await told.read(COMMENTS, settled)).toStrictEqual([
      {
        events: issueCommentEvents(REPOSITORY, newer, "poll"),
        cursor: { v: 1, from: at("09:04:00"), seen: [9002], etag: null, caughtUp: true },
        failures: []
      }
    ])
  })

  test("keeps no ETag when the list from its cursor runs past the first page", async () => {
    const second = at("09:00:00")
    const rows = Array.from({ length: 101 }, (_, index) => reviewCommentRow(1000 + index, second))
    const fromCursor = `${REVIEW_COMMENTS_LIST}&since=${second}`
    const { platform, read } = feedOn([
      get(REVIEW_COMMENTS_LIST, json(200, rows.slice(0, 100), { ...nextPage(`${REVIEW_COMMENTS_LIST}&page=2`), etag: 'W/"start"' })),
      REPOSITORY_REPLY,
      get(`${REVIEW_COMMENTS_LIST}&page=2`, json(200, rows.slice(100), { etag: 'W/"start-2"' })),
      get(fromCursor, json(200, rows.slice(0, 100), { ...nextPage(`${fromCursor}&page=2`), etag: 'W/"first-page"' })),
      get(`${fromCursor}&page=2`, json(200, rows.slice(100), { etag: 'W/"last-page"' }))
    ])

    const batches = await read(REVIEW_COMMENTS)

    expect(batches.map((batch) => ids(batch).length)).toEqual([100, 1, 0])
    // The ETag of a first page says nothing of the page after it, and that of a later page is of another address.
    expect(batches.at(-1)?.cursor).toEqual({ v: 1, from: second, seen: rows.map(({ id }) => id), etag: null, caughtUp: true })
    expect(askedOf(platform)).toEqual([
      REVIEW_COMMENTS_LIST,
      REPOSITORY_PATH,
      `${REVIEW_COMMENTS_LIST}&page=2`,
      fromCursor,
      `${fromCursor}&page=2`
    ])
  })

  test("keeps no ETag of a first page that holds less than a page and has a page behind it", async () => {
    const second = at("09:00:00")
    const rows = [1000, 1001, 1002].map((id) => reviewCommentRow(id, second))
    const fromCursor = `${REVIEW_COMMENTS_LIST}&since=${second}`
    const { read } = feedOn([
      get(REVIEW_COMMENTS_LIST, json(200, rows.slice(0, 2), nextPage(`${REVIEW_COMMENTS_LIST}&page=2`))),
      REPOSITORY_REPLY,
      get(`${REVIEW_COMMENTS_LIST}&page=2`, json(200, rows.slice(2))),
      get(fromCursor, json(200, rows.slice(0, 2), { ...nextPage(`${fromCursor}&page=2`), etag: 'W/"first-page"' })),
      get(`${fromCursor}&page=2`, json(200, rows.slice(2), { etag: 'W/"last-page"' }))
    ])

    const batches = await read(REVIEW_COMMENTS)

    // Nothing says that GitHub fills every page that has one behind it: short or full, a first page is not the whole list.
    expect(batches.at(-1)?.cursor).toEqual({ v: 1, from: second, seen: [1000, 1001, 1002], etag: null, caughtUp: true })
  })

  test("reads a row a later page gained, at the poll after", async () => {
    const second = at("09:00:00")
    const rows = Array.from({ length: 101 }, (_, index) => reviewCommentRow(1000 + index, second))
    const cursor = { v: 1, from: second, seen: rows.map(({ id }) => id), etag: null, caughtUp: true }
    const gained = reviewCommentRow(2000, at("09:30:00"))
    const fromCursor = `${REVIEW_COMMENTS_LIST}&since=${second}`
    const closing = `${REVIEW_COMMENTS_LIST}&since=${at("09:30:00")}`
    const { platform, read } = feedOn([
      // The first page is what it was at the read before: with its ETag sent back, it would have answered that nothing changed.
      get(fromCursor, json(200, rows.slice(0, 100), { ...nextPage(`${fromCursor}&page=2`), etag: 'W/"first-page"' })),
      get(`${fromCursor}&page=2`, json(200, [...rows.slice(100), gained])),
      REPOSITORY_REPLY,
      get(closing, json(200, [gained], { etag: 'W/"whole"' }))
    ])

    const batches = await read(REVIEW_COMMENTS, cursor)

    expect(platform.http.requests[0]?.headers).not.toHaveProperty("if-none-match")
    expect(askedOf(platform)).toEqual([fromCursor, `${fromCursor}&page=2`, REPOSITORY_PATH, closing])
    expect(batches).toStrictEqual([
      {
        events: reviewCommentEvents(REPOSITORY, gained, "poll"),
        cursor: { v: 1, from: at("09:30:00"), seen: [2000], etag: null, caughtUp: true },
        failures: []
      },
      // From the new row on the list is one page: the ETag of that reply is one an unchanged list answers 304 to.
      { events: [], cursor: { v: 1, from: at("09:30:00"), seen: [2000], etag: 'W/"whole"', caughtUp: true }, failures: [] }
    ])
  })

  test("keeps the ETag of a whole list one row short of a page, and none of one that fills its page", async () => {
    const second = at("09:00:00")
    const rows = Array.from({ length: 100 }, (_, index) => reviewCommentRow(1000 + index, second))
    const small = "/repositories/7001/pulls/comments?sort=updated&direction=asc&per_page=3"
    /** The cursor a first read ends on where the list holds `held` and no more: asked from its start, then from where that got to. */
    const settledOn = async (list: string, held: typeof rows, rest?: Partial<FeedSeams>): Promise<Cursor | undefined> => {
      const closing = get(`${list}&since=${second}`, json(200, held, { etag: 'W/"whole"' }))
      const { read } = feedOn([get(list, json(200, held, { etag: 'W/"start"' })), REPOSITORY_REPLY, closing], rest)
      return (await read(REVIEW_COMMENTS)).at(-1)?.cursor
    }

    const cursors = [
      await settledOn(REVIEW_COMMENTS_LIST, rows.slice(0, 99)),
      await settledOn(REVIEW_COMMENTS_LIST, rows),
      await settledOn(small, rows.slice(0, 2), { pageSize: 3 }),
      await settledOn(small, rows.slice(0, 3), { pageSize: 3 })
    ]

    // A row written after a full page opens a second one and leaves the first its rows: the ETag of those would hold for good.
    expect(cursors).toEqual(
      [
        { held: 99, etag: 'W/"whole"' },
        { held: 100, etag: null },
        { held: 2, etag: 'W/"whole"' },
        { held: 3, etag: null }
      ].map(({ held, etag }) => ({ v: 1, from: second, seen: rows.slice(0, held).map(({ id }) => id), etag, caughtUp: true }))
    )
  })

  test("reads a row written after a list that filled its page, at the poll after, having sent no ETag", async () => {
    const second = at("09:00:00")
    const rows = Array.from({ length: 100 }, (_, index) => reviewCommentRow(1000 + index, second))
    const gained = reviewCommentRow(2000, at("09:30:00"))
    const fromCursor = `${REVIEW_COMMENTS_LIST}&since=${second}`
    const closing = `${REVIEW_COMMENTS_LIST}&since=${at("09:30:00")}`
    const { platform, read } = feedOn([
      get(REVIEW_COMMENTS_LIST, json(200, rows, { etag: 'W/"full-page"' })),
      REPOSITORY_REPLY,
      get(fromCursor, json(200, rows, { etag: 'W/"full-page"' })),
      // The new row lies on a second page: the first holds the rows it held, and only its link is new.
      get(fromCursor, json(200, rows, { ...nextPage(`${fromCursor}&page=2`), etag: 'W/"full-page"' })),
      get(`${fromCursor}&page=2`, json(200, [gained])),
      get(closing, json(200, [gained], { etag: 'W/"whole"' }))
    ])

    const settled = (await read(REVIEW_COMMENTS)).at(-1)?.cursor
    const batches = await read(REVIEW_COMMENTS, settled)

    // Sent the full page's ETag, a server that makes an ETag of a reply's rows would answer that nothing changed, at every poll.
    expect(platform.http.requests.map(({ headers }) => headers["if-none-match"])).toEqual(platform.http.requests.map(() => undefined))
    expect(askedOf(platform).slice(3)).toEqual([fromCursor, `${fromCursor}&page=2`, closing])
    expect(batches.map(ids)).toEqual([["review_comment:2000"], []])
    expect(batches.at(-1)?.cursor).toEqual({ v: 1, from: at("09:30:00"), seen: [2000], etag: 'W/"whole"', caughtUp: true })
  })

  test("reads a row changed exactly 5,000 ms before the window's end, and not one changed 4,999 ms before it", async () => {
    const [edge, tooNew] = [commentRow(9001, at("10:00:00")), commentRow(9002, at("10:00:01"))]
    const onTime = feedOn([get(COMMENTS_LIST, json(200, [edge, tooNew])), REPOSITORY_REPLY])
    const early = feedOn([get(COMMENTS_LIST, json(200, [edge, tooNew]))])

    const read = await onTime.read(COMMENTS, null, "2026-10-10T10:00:05.000Z")
    const nothing = await early.read(COMMENTS, null, "2026-10-10T10:00:04.999Z")

    expect(NEWEST_UNREAD_MS).toBe(5_000)
    // The read has reached its window: its cursor says so, and the row it left is the next read's.
    expect(read).toStrictEqual([
      {
        events: issueCommentEvents(REPOSITORY, edge, "backfill"),
        cursor: { v: 1, from: at("10:00:00"), seen: [9001], etag: null, caughtUp: true },
        failures: []
      }
    ])
    expect(nothing).toStrictEqual([{ events: [], cursor: { ...START, caughtUp: true }, failures: [] }])
    // The list is not asked again: what is too new now stays so for this window.
    expect([askedOf(onTime.platform), askedOf(early.platform)]).toEqual([[COMMENTS_LIST, REPOSITORY_PATH], [COMMENTS_LIST]])
  })

  test("ends before a row that is too new under a cursor that is caught up, and yields no batch, so the stored cursor stands", async () => {
    const cursor = { v: 1, from: at("09:03:00"), seen: [9001], etag: 'W/"kept"', caughtUp: true }
    const fromCursor = `${COMMENTS_LIST}&since=${at("09:03:00")}`
    const known = commentRow(9001, at("09:03:00"))
    const justOldEnough = commentRow(9003, at("09:59:55"))
    const tooNew = commentRow(9002, at("09:59:56"))
    const idle = feedOn([get(fromCursor, json(200, [known, tooNew], { etag: 'W/"newer"' }))])
    const busy = feedOn([get(fromCursor, json(200, [known, justOldEnough, tooNew])), REPOSITORY_REPLY])
    // A bot's comment is passed and not stored: the cursor that passed it is all there is to tell.
    const passed = feedOn([get(fromCursor, json(200, [known, commentRow(9004, at("09:30:00"), { user: TIDY_BOT }), tooNew]))])
    // A row that cannot be read and shows no id moves no cursor: its failure is all there is to tell.
    const failed = feedOn([get(fromCursor, json(200, [known, { updated_at: at("09:30:00"), body: PLANTED }, tooNew]))])

    expect(await idle.read(COMMENTS, cursor)).toEqual([])
    expect(askedOf(idle.platform)).toEqual([fromCursor])
    // What it read before that row is yielded, under a cursor that names it.
    expect(await busy.read(COMMENTS, cursor)).toStrictEqual([
      {
        events: issueCommentEvents(REPOSITORY, justOldEnough, "poll"),
        cursor: { v: 1, from: at("09:59:55"), seen: [9003], etag: null, caughtUp: true },
        failures: []
      }
    ])
    expect(askedOf(busy.platform)).toEqual([fromCursor, REPOSITORY_PATH])
    expect(await passed.read(COMMENTS, cursor)).toStrictEqual([
      { events: [], cursor: { v: 1, from: at("09:30:00"), seen: [9004], etag: null, caughtUp: true }, failures: [] }
    ])
    expect(askedOf(passed.platform)).toEqual([fromCursor])
    expect(await failed.read(COMMENTS, cursor)).toStrictEqual([
      { events: [], cursor, failures: [{ source: "github", kind: "unknown", objectId: "unknown", reason: "schema_drift" }] }
    ])
  })

  test("yields nothing when its cursor is ahead of its window", async () => {
    const cursor = { v: 1, from: at("09:10:00"), seen: [9004], etag: 'W/"kept"', caughtUp: true }
    const fromCursor = `${COMMENTS_LIST}&since=${at("09:10:00")}`
    // The clock was set back: the window ends before the time the cursor names.
    const end = "2026-10-10T09:04:00.000Z"
    const known = commentRow(9004, at("09:10:00"))
    const unchanged = feedOn([get(fromCursor, json(200, [known], { etag: 'W/"kept"' }))])
    // The row the cursor names is itself beyond the window: the read ends at it, whatever ETag its reply carries.
    const retagged = feedOn([get(fromCursor, json(200, [known], { etag: 'W/"other"' }))])
    const changed = feedOn([
      get(fromCursor, json(200, [known, commentRow(9005, at("09:10:00")), commentRow(9006, at("09:12:00"))], { etag: 'W/"newer"' }))
    ])
    const unmoved = feedOn([get(fromCursor, { status: 304 })])

    const batches = [
      await unchanged.read(COMMENTS, cursor, end),
      await retagged.read(COMMENTS, cursor, end),
      await changed.read(COMMENTS, cursor, end),
      await unmoved.read(COMMENTS, cursor, end)
    ]

    expect(batches).toEqual([[], [], [], []])
    // Nothing is asked for a row the window does not reach: the repository is not asked for either.
    expect([unchanged, retagged, changed, unmoved].map(({ platform }) => askedOf(platform))).toEqual([
      [fromCursor],
      [fromCursor],
      [fromCursor],
      [fromCursor]
    ])
  })

  test("marks what it reads a backfill until it has reached its window or its list's end once, and a poll after", async () => {
    const [first, second, third] = [commentRow(9001, at("09:01:00")), commentRow(9002, at("09:02:00")), commentRow(9003, at("09:03:00"))]
    const tooNew = commentRow(9009, at("09:59:58"))
    const fromFirst = `${COMMENTS_LIST}&since=${at("09:01:00")}`
    const fromSecond = `${COMMENTS_LIST}&since=${at("09:02:00")}`
    const fromThird = `${COMMENTS_LIST}&since=${at("09:03:00")}`
    const reached = { v: 1, from: at("09:02:00"), seen: [9002], etag: null, caughtUp: true }
    // A first read that reaches its list's end, and finds at its second ask what was written while it read.
    const toTheEnd = feedOn([
      get(COMMENTS_LIST, json(200, [first, second])),
      REPOSITORY_REPLY,
      get(fromSecond, json(200, [second, third])),
      get(fromThird, json(200, [third]))
    ])
    // A first read that reaches its window, and one that reaches its list's end and then its window.
    const toTheWindow = feedOn([get(COMMENTS_LIST, json(200, [first, second, tooNew])), REPOSITORY_REPLY])
    const pastTheEnd = feedOn([
      get(COMMENTS_LIST, json(200, [first, second])),
      REPOSITORY_REPLY,
      get(fromSecond, json(200, [second, tooNew]))
    ])
    // A read that goes on from a cursor that has not caught up, as after a read the budget ended, and one from a cursor that has.
    const cutShort = feedOn([get(fromFirst, json(200, [first, second])), REPOSITORY_REPLY, get(fromSecond, json(200, [second]))])
    const polled = feedOn([get(fromSecond, json(200, [second, third])), REPOSITORY_REPLY, get(fromThird, json(200, [third]))])

    const whole = await toTheEnd.read(COMMENTS)
    const windowed = await toTheWindow.read(COMMENTS)
    const ended = await pastTheEnd.read(COMMENTS)
    const resumed = await cutShort.read(COMMENTS, { v: 1, from: at("09:01:00"), seen: [9001], etag: null, caughtUp: false })
    const later = await polled.read(COMMENTS, reached)

    expect(whole.map((batch) => [ids(batch), marks(batch), batch.cursor])).toEqual([
      [["comment:9001", "comment:9002"], ["backfill"], { v: 1, from: at("09:02:00"), seen: [9002], etag: null, caughtUp: false }],
      // The list's end was reached once: what the second ask brings is a poll's.
      [["comment:9003"], ["poll"], { v: 1, from: at("09:03:00"), seen: [9003], etag: null, caughtUp: true }]
    ])
    expect(windowed.map((batch) => [ids(batch), marks(batch), batch.cursor])).toEqual([
      [["comment:9001", "comment:9002"], ["backfill"], reached]
    ])
    // The second ask met a row too new for the window and nothing else: that the stream has caught up is still to be told.
    expect(ended.map((batch) => [ids(batch), marks(batch), batch.cursor])).toEqual([
      [["comment:9001", "comment:9002"], ["backfill"], { ...reached, caughtUp: false }],
      [[], [], reached]
    ])
    expect(resumed.map((batch) => [ids(batch), marks(batch), batch.cursor])).toEqual([
      [["comment:9002"], ["backfill"], { ...reached, caughtUp: false }],
      [[], [], reached]
    ])
    expect(later.map((batch) => [ids(batch), marks(batch)])).toEqual([[["comment:9003"], ["poll"]]])
  })

  test("reads what changed while the list was read, and asks again", async () => {
    const [first, second, third] = [issueRow(1, at("09:01:00")), issueRow(2, at("09:30:00")), issueRow(3, at("09:45:00"))]
    const fromFirst = `${ISSUES_LIST}&since=${at("09:01:00")}`
    const fromSecond = `${ISSUES_LIST}&since=${at("09:30:00")}`
    const fromThird = `${ISSUES_LIST}&since=${at("09:45:00")}`
    const { platform, read } = feedOn([
      get(ISSUES_LIST, json(200, [first])),
      REPOSITORY_REPLY,
      ...timelines(1, 2, 3),
      // Each ask from where the read had got to finds one issue more, until one finds none.
      get(fromFirst, json(200, [first, second])),
      get(fromSecond, json(200, [second, third])),
      get(fromThird, json(200, [third], { etag: 'W/"quiet"' }))
    ])

    const batches = await read(ISSUES)

    expect(batches.map(ids)).toEqual([["7001#1"], ["7001#2"], ["7001#3"], []])
    expect(batches.at(-1)?.cursor).toEqual({ v: 1, from: at("09:45:00"), seen: [81003], etag: 'W/"quiet"', caughtUp: true })
    expect(askedOf(platform)).toEqual([
      ISSUES_LIST,
      REPOSITORY_PATH,
      timeline(1),
      fromFirst,
      timeline(2),
      fromSecond,
      timeline(3),
      fromThird
    ])
  })

  test("on a comment list, follows a page of several seconds by asking the list from the cursor, and a page of one second by its link", async () => {
    const numbered = `${COMMENTS_LIST}&page=2`
    const [first, second, third] = [commentRow(9001, at("09:00:00")), commentRow(9002, at("09:00:01")), commentRow(9003, at("09:00:02"))]
    const fromSecond = `${COMMENTS_LIST}&since=${at("09:00:01")}`
    const fromThird = `${COMMENTS_LIST}&since=${at("09:00:02")}`
    const mixed = feedOn([
      get(COMMENTS_LIST, json(200, [first, second], nextPage(numbered))),
      REPOSITORY_REPLY,
      get(fromSecond, json(200, [second, third])),
      get(fromThird, json(200, [third], { etag: 'W/"end"' }))
    ])
    // The comments on diffs are paged by number too.
    const [onDiff, onDiffLater] = [reviewCommentRow(9101, at("09:00:00")), reviewCommentRow(9102, at("09:00:01"))]
    const reviewFromLater = `${REVIEW_COMMENTS_LIST}&since=${at("09:00:01")}`
    const mixedOnDiffs = feedOn([
      get(REVIEW_COMMENTS_LIST, json(200, [onDiff, onDiffLater], nextPage(`${REVIEW_COMMENTS_LIST}&page=2`))),
      REPOSITORY_REPLY,
      get(reviewFromLater, json(200, [onDiffLater]))
    ])
    // Three comments of one second, two a page: `since` cannot ask for the rest of a second.
    const [alike, alikeToo, alikeAsWell] = [
      commentRow(9001, at("09:00:00")),
      commentRow(9002, at("09:00:00")),
      commentRow(9003, at("09:00:00"))
    ]
    const fromOnly = `${COMMENTS_LIST}&since=${at("09:00:00")}`
    const oneSecond = feedOn([
      get(COMMENTS_LIST, json(200, [alike, alikeToo], nextPage(numbered))),
      REPOSITORY_REPLY,
      get(numbered, json(200, [alikeAsWell])),
      get(fromOnly, json(200, [alike, alikeToo], nextPage(`${fromOnly}&page=2`))),
      get(`${fromOnly}&page=2`, json(200, [alikeAsWell]))
    ])
    // Two rows of two seconds that show no id move no cursor: asked from the cursor, the same page would come without end.
    const nameless = [
      { updated_at: at("09:00:00"), body: PLANTED },
      { updated_at: at("09:00:01"), body: PLANTED }
    ]
    const unmoved = feedOn([get(COMMENTS_LIST, json(200, nameless, nextPage(numbered))), get(numbered, json(200, []))])
    // The same page behind one that did move the cursor: what counts is whether the page itself moved it.
    const afterAMove = feedOn([
      get(COMMENTS_LIST, json(200, [alike, alikeToo], nextPage(numbered))),
      REPOSITORY_REPLY,
      get(numbered, json(200, nameless, nextPage(`${COMMENTS_LIST}&page=3`))),
      get(`${COMMENTS_LIST}&page=3`, json(200, [third])),
      get(fromThird, json(200, [third]))
    ])
    // A row the read skips is of its page's seconds too: behind it the walk can shift as behind any other.
    const skipping = feedOn([
      get(fromOnly, json(200, [first, second], nextPage(`${fromOnly}&page=2`))),
      REPOSITORY_REPLY,
      get(fromSecond, json(200, [second, third])),
      get(fromThird, json(200, [third]))
    ])

    const batches = await mixed.read(COMMENTS)

    // A numbered page shifts when a row behind it changes: the link is never asked, and the row that comes again is skipped.
    expect(askedOf(mixed.platform)).toEqual([COMMENTS_LIST, REPOSITORY_PATH, fromSecond, fromThird])
    expect(batches.map(ids)).toEqual([["comment:9001", "comment:9002"], ["comment:9003"], []])
    expect(batches.map(({ cursor }) => cursor)).toEqual([
      // The first pass ended at a page that was not the list's last: nothing says yet that the stream has caught up.
      { v: 1, from: at("09:00:01"), seen: [9002], etag: null, caughtUp: false },
      { v: 1, from: at("09:00:02"), seen: [9003], etag: null, caughtUp: false },
      { v: 1, from: at("09:00:02"), seen: [9003], etag: 'W/"end"', caughtUp: true }
    ])
    expect((await mixedOnDiffs.read(REVIEW_COMMENTS)).map(ids)).toEqual([["review_comment:9101", "review_comment:9102"], []])
    expect(askedOf(mixedOnDiffs.platform)).toEqual([REVIEW_COMMENTS_LIST, REPOSITORY_PATH, reviewFromLater])
    expect((await oneSecond.read(COMMENTS)).map(ids)).toEqual([["comment:9001", "comment:9002"], ["comment:9003"], []])
    expect(askedOf(oneSecond.platform)).toEqual([COMMENTS_LIST, REPOSITORY_PATH, numbered, fromOnly, `${fromOnly}&page=2`])
    expect((await unmoved.read(COMMENTS)).map(({ failures }) => failures.length)).toEqual([2, 0])
    expect(askedOf(unmoved.platform)).toEqual([COMMENTS_LIST, numbered])
    expect((await afterAMove.read(COMMENTS)).map((batch) => [ids(batch).length, batch.failures.length])).toEqual([
      [2, 0],
      [0, 2],
      [1, 0],
      [0, 0]
    ])
    expect(askedOf(afterAMove.platform)).toEqual([COMMENTS_LIST, REPOSITORY_PATH, numbered, `${COMMENTS_LIST}&page=3`, fromThird])
    const seenFirst = { v: 1, from: at("09:00:00"), seen: [9001], etag: null, caughtUp: true }
    expect((await skipping.read(COMMENTS, seenFirst)).map(ids)).toEqual([["comment:9002"], ["comment:9003"]])
    expect(askedOf(skipping.platform)).toEqual([fromOnly, REPOSITORY_PATH, fromSecond, fromThird])
  })

  test("follows the issues list by its link, whatever its page held", async () => {
    const [first, second, third] = [issueRow(1, at("09:00:00")), issueRow(2, at("09:00:01")), issueRow(3, at("09:00:02"))]
    // The address GitHub gives holds its own cursor, which no row behind the walk can shift.
    const onward = `${ISSUES_LIST}&after=Y3Vyc29yOjI&page=2`
    const closing = `${ISSUES_LIST}&since=${at("09:00:02")}`
    const { platform, read } = feedOn([
      get(ISSUES_LIST, json(200, [first, second], nextPage(onward))),
      REPOSITORY_REPLY,
      ...timelines(1, 2, 3),
      get(onward, json(200, [third])),
      get(closing, json(200, [third]))
    ])

    const batches = await read(ISSUES)

    expect(batches.map(ids)).toEqual([["7001#1", "7001#2"], ["7001#3"], []])
    expect(askedOf(platform)).toEqual([ISSUES_LIST, REPOSITORY_PATH, timeline(1), timeline(2), onward, timeline(3), closing])
  })

  test("ends a batch at 20 requests: 25 items come as 18, 7 and the closing batch", async () => {
    const rows = Array.from({ length: 25 }, (_, index) => issueRow(index + 1, at(`09:00:${String(index).padStart(2, "0")}`)))
    const closing = `${ISSUES_LIST}&since=${at("09:00:24")}`
    const onePage = feedOn([
      get(ISSUES_LIST, json(200, rows)),
      REPOSITORY_REPLY,
      ...timelines(...rows.map(({ number }) => number)),
      get(closing, json(200, rows.slice(24), { etag: 'W/"closing"' }))
    ])
    // The same items with the first on a page of its own: the page after it is a request of the batch its rows begin.
    const onward = `${ISSUES_LIST}&after=Y3Vyc29yOjE&page=2`
    const twoPages = feedOn([
      get(ISSUES_LIST, json(200, rows.slice(0, 1), nextPage(onward))),
      REPOSITORY_REPLY,
      ...timelines(...rows.map(({ number }) => number)),
      get(onward, json(200, rows.slice(1))),
      get(closing, json(200, rows.slice(24)))
    ])

    const { batches, askedByThen } = await paced(onePage)
    const split = await paced(twoPages)

    expect(REQUESTS_PER_BATCH).toBe(20)
    // The list, the repository and eighteen timelines are twenty requests: the batch ends there, inside its page.
    expect(batches.map((batch) => ids(batch).length)).toEqual([18, 7, 0])
    expect(askedByThen).toEqual([20, 27, 28])
    expect(batches.map(({ cursor }) => cursor)).toEqual([
      { v: 1, from: at("09:00:17"), seen: [81018], etag: null, caughtUp: false },
      { v: 1, from: at("09:00:24"), seen: [81025], etag: null, caughtUp: false },
      { v: 1, from: at("09:00:24"), seen: [81025], etag: 'W/"closing"', caughtUp: true }
    ])
    // Three requests for the first page; then the second page and nineteen timelines are twenty.
    expect(split.batches.map((batch) => ids(batch).length)).toEqual([1, 19, 5, 0])
    expect(split.askedByThen).toEqual([3, 23, 28, 29])
  })

  test("finishes an item whose timeline runs to three pages in its batch, which then made 22", async () => {
    const rows = Array.from({ length: 19 }, (_, index) => issueRow(index + 1, at(`09:00:${String(index).padStart(2, "0")}`)))
    const [second, third] = [`${timeline(18)}&page=2`, `${timeline(18)}&page=3`]
    const closing = `${ISSUES_LIST}&since=${at("09:00:18")}`
    const feed = feedOn([
      get(ISSUES_LIST, json(200, rows)),
      REPOSITORY_REPLY,
      ...timelines(...rows.map(({ number }) => number).filter((number) => number !== 18)),
      get(timeline(18), json(200, [], nextPage(second))),
      get(second, json(200, [], nextPage(third))),
      get(third, json(200, [])),
      get(closing, json(200, rows.slice(18)))
    ])

    const { batches, askedByThen } = await paced(feed)

    // An item's history is whole or it is not stored: the eighteenth item's three pages are the batch's 20th to 22nd request.
    expect(batches.map((batch) => ids(batch).length)).toEqual([18, 1, 0])
    expect(askedByThen).toEqual([22, 23, 24])
    expect(askedOf(feed.platform).slice(19, 22)).toEqual([timeline(18), second, third])
  })

  test("yields a page of comments as one batch whatever its length", async () => {
    const rows = Array.from({ length: 100 }, (_, index) => {
      const clock = `09:${String(Math.floor(index / 60)).padStart(2, "0")}:${String(index % 60).padStart(2, "0")}`
      return commentRow(9001 + index, at(clock))
    })
    const closing = `${COMMENTS_LIST}&since=${at("09:01:39")}`
    const { platform, read } = feedOn([get(COMMENTS_LIST, json(200, rows)), REPOSITORY_REPLY, get(closing, json(200, rows.slice(99)))])

    const batches = await read(COMMENTS)

    // A comment costs no request of its own, so a hundred of them are far from twenty requests.
    expect(batches.map((batch) => ids(batch).length)).toEqual([100, 0])
    expect(askedOf(platform)).toEqual([COMMENTS_LIST, REPOSITORY_PATH, closing])
  })

  test("goes on while 2,500 of 5,000 are left, and at 2,499 yields what it has with the hold as resumeAt and asks no more", async () => {
    const [first, second] = [issueRow(1, at("09:01:00")), issueRow(2, at("09:02:00"))]
    const [comment, commentToo] = [commentRow(9001, at("09:01:00")), commentRow(9002, at("09:01:00"))]
    const afterFirst = { v: 1, from: at("09:01:00"), seen: [81001], etag: null, caughtUp: false }
    const afterComments = { v: 1, from: at("09:01:00"), seen: [9001, 9002], etag: null, caughtUp: false }
    const closing = `${ISSUES_LIST}&since=${at("09:02:00")}`
    // Half is left by every reply: the read goes on to its end.
    const atHalf = feedOn([
      get(ISSUES_LIST, json(200, [first, second], left(2_500))),
      get(REPOSITORY_PATH, json(200, REPOSITORY, left(2_500))),
      get(timeline(1), json(200, [], left(2_500))),
      get(timeline(2), json(200, [], left(2_500))),
      get(closing, json(200, [second], left(2_500)))
    ])
    // The list's own reply leaves less: no row of it is asked for.
    const onTheList = feedOn([get(ISSUES_LIST, json(200, [first, second], left(2_499)))])
    // The first item's timeline leaves less: the second item is not asked for.
    const onATimeline = feedOn([
      get(ISSUES_LIST, json(200, [first, second], left(2_500))),
      get(REPOSITORY_PATH, json(200, REPOSITORY, left(2_500))),
      get(timeline(1), json(200, [], left(2_499)))
    ])
    // A page of comments costs the repository's request at most, so its rows are read; the page after it is not asked for.
    const beforeAPage = feedOn([
      get(COMMENTS_LIST, json(200, [comment, commentToo], { ...nextPage(`${COMMENTS_LIST}&page=2`), ...left(2_499) })),
      get(REPOSITORY_PATH, json(200, REPOSITORY, left(2_498)))
    ])
    // The list's last page: it is not asked again from where the read ended.
    const beforeAPass = feedOn([
      get(COMMENTS_LIST, json(200, [comment, commentToo], left(2_499))),
      get(REPOSITORY_PATH, json(200, REPOSITORY, left(2_498)))
    ])

    const whole = await atHalf.read(ISSUES)

    expect(whole.map(ids)).toEqual([["7001#1", "7001#2"], []])
    expect(whole.map((batch) => "resumeAt" in batch)).toEqual([false, false])
    expect(askedOf(atHalf.platform)).toEqual([ISSUES_LIST, REPOSITORY_PATH, timeline(1), timeline(2), closing])
    // One request, no event, and the cursor as it was.
    expect(await onTheList.read(ISSUES)).toStrictEqual([{ events: [], cursor: START, failures: [], resumeAt: HELD_UNTIL }])
    expect(askedOf(onTheList.platform)).toEqual([ISSUES_LIST])
    expect(await onATimeline.read(ISSUES)).toStrictEqual([
      { events: issueStored(first, "backfill"), cursor: afterFirst, failures: [], resumeAt: HELD_UNTIL }
    ])
    expect(askedOf(onATimeline.platform)).toEqual([ISSUES_LIST, REPOSITORY_PATH, timeline(1)])
    const page = [...issueCommentEvents(REPOSITORY, comment, "backfill"), ...issueCommentEvents(REPOSITORY, commentToo, "backfill")]
    expect(await beforeAPage.read(COMMENTS)).toStrictEqual([
      { events: page, cursor: afterComments, failures: [] },
      { events: [], cursor: afterComments, failures: [], resumeAt: HELD_UNTIL }
    ])
    expect(askedOf(beforeAPage.platform)).toEqual([COMMENTS_LIST, REPOSITORY_PATH])
    expect(await beforeAPass.read(COMMENTS)).toStrictEqual([
      { events: page, cursor: afterComments, failures: [] },
      // The pass reached the list's end, and the cursor says so: what the next read finds is a poll's.
      { events: [], cursor: { ...afterComments, caughtUp: true }, failures: [], resumeAt: HELD_UNTIL }
    ])
    expect(askedOf(beforeAPass.platform)).toEqual([COMMENTS_LIST, REPOSITORY_PATH])
  })

  test("on the issues list, asks for no further page and does not ask the list again once an item's timeline leaves 2,499 of 5,000", async () => {
    const first = issueRow(1, at("09:01:00"))
    const afterFirst = { v: 1, from: at("09:01:00"), seen: [81001], etag: null, caughtUp: false }
    const onward = `${ISSUES_LIST}&after=Y3Vyc29yOjE&page=2`
    const closing = `${ISSUES_LIST}&since=${at("09:01:00")}`
    // The item is its page's last: the page its link names is there to be asked for, and is not.
    const beforeAPage = feedOn([
      get(ISSUES_LIST, json(200, [first], { ...nextPage(onward), ...left(2_500) })),
      get(REPOSITORY_PATH, json(200, REPOSITORY, left(2_500))),
      get(timeline(1), json(200, [], left(2_499))),
      get(onward, json(200, [issueRow(2, at("09:02:00"))], left(2_498)))
    ])
    // The item is the list's last: the list is there to be asked again from where the read ended, and is not.
    const beforeAPass = feedOn([
      get(ISSUES_LIST, json(200, [first], left(2_500))),
      get(REPOSITORY_PATH, json(200, REPOSITORY, left(2_500))),
      get(timeline(1), json(200, [], left(2_499))),
      get(closing, json(200, [first], left(2_498)))
    ])

    expect(await beforeAPage.read(ISSUES)).toStrictEqual([
      { events: issueStored(first, "backfill"), cursor: afterFirst, failures: [] },
      { events: [], cursor: afterFirst, failures: [], resumeAt: HELD_UNTIL }
    ])
    expect(askedOf(beforeAPage.platform)).toEqual([ISSUES_LIST, REPOSITORY_PATH, timeline(1)])
    expect(await beforeAPass.read(ISSUES)).toStrictEqual([
      { events: issueStored(first, "backfill"), cursor: afterFirst, failures: [] },
      // The pass reached the list's end, and the cursor says so.
      { events: [], cursor: { ...afterFirst, caughtUp: true }, failures: [], resumeAt: HELD_UNTIL }
    ])
    expect(askedOf(beforeAPass.platform)).toEqual([ISSUES_LIST, REPOSITORY_PATH, timeline(1)])
  })

  test("on the comments on diffs, reads a page's rows and asks no more once the repository's reply leaves 2,499 of 5,000", async () => {
    const [comment, commentToo] = [reviewCommentRow(9101, at("09:01:00")), reviewCommentRow(9102, at("09:01:00"))]
    const afterComments = { v: 1, from: at("09:01:00"), seen: [9101, 9102], etag: null, caughtUp: false }
    const onward = `${REVIEW_COMMENTS_LIST}&page=2`
    const closing = `${REVIEW_COMMENTS_LIST}&since=${at("09:01:00")}`
    // The page after this one is there to be asked for, and is not.
    const beforeAPage = feedOn([
      get(REVIEW_COMMENTS_LIST, json(200, [comment, commentToo], { ...nextPage(onward), ...left(2_500) })),
      get(REPOSITORY_PATH, json(200, REPOSITORY, left(2_499))),
      get(onward, json(200, [reviewCommentRow(9103, at("09:01:00"))], left(2_498)))
    ])
    // The list's last page: the list is there to be asked again from where the read ended, and is not.
    const beforeAPass = feedOn([
      get(REVIEW_COMMENTS_LIST, json(200, [comment, commentToo], left(2_500))),
      get(REPOSITORY_PATH, json(200, REPOSITORY, left(2_499))),
      get(closing, json(200, [comment, commentToo], left(2_498)))
    ])

    // A comment costs no request of its own: the one behind the repository's reply is read as the one before it.
    const page = [...reviewCommentEvents(REPOSITORY, comment, "backfill"), ...reviewCommentEvents(REPOSITORY, commentToo, "backfill")]
    expect(await beforeAPage.read(REVIEW_COMMENTS)).toStrictEqual([
      { events: page, cursor: afterComments, failures: [] },
      { events: [], cursor: afterComments, failures: [], resumeAt: HELD_UNTIL }
    ])
    expect(askedOf(beforeAPage.platform)).toEqual([REVIEW_COMMENTS_LIST, REPOSITORY_PATH])
    expect(await beforeAPass.read(REVIEW_COMMENTS)).toStrictEqual([
      { events: page, cursor: afterComments, failures: [] },
      { events: [], cursor: { ...afterComments, caughtUp: true }, failures: [], resumeAt: HELD_UNTIL }
    ])
    expect(askedOf(beforeAPass.platform)).toEqual([REVIEW_COMMENTS_LIST, REPOSITORY_PATH])
  })

  test("in a poll of the issues list, asks nothing for a row, no further page and not the list again once a reply leaves 2,499 of 5,000", async () => {
    // What a stream is read from for nearly all its life: a cursor that has caught up and holds the ETag of its last reply.
    const cursor = { v: 1, from: at("09:01:00"), seen: [81001], etag: 'W/"kept"', caughtUp: true }
    const [seen, sameSecond, changed] = [issueRow(1, at("09:01:00")), issueRow(2, at("09:01:00")), issueRow(3, at("09:02:00"))]
    const after = { v: 1, from: at("09:02:00"), seen: [81003], etag: null, caughtUp: true }
    const fromCursor = `${ISSUES_LIST}&since=${at("09:01:00")}`
    const onward = `${fromCursor}&after=Y3Vyc29yOjE&page=2`
    const closing = `${ISSUES_LIST}&since=${at("09:02:00")}`
    // The list's own reply leaves less, and brings a row of the cursor's second that the cursor has not seen: the
    // repository and the row's timeline are there to be asked for, and are not.
    const beforeARow = feedOn([
      get(fromCursor, json(200, [seen, sameSecond], left(2_499))),
      get(REPOSITORY_PATH, json(200, REPOSITORY, left(2_498))),
      get(timeline(2), json(200, [], left(2_497)))
    ])
    // The changed item's timeline leaves less: the page its link names is there to be asked for, and is not.
    const beforeAPage = feedOn([
      get(fromCursor, json(200, [seen, changed], { ...nextPage(onward), ...left(2_500) })),
      get(REPOSITORY_PATH, json(200, REPOSITORY, left(2_500))),
      get(timeline(3), json(200, [], left(2_499))),
      get(onward, json(200, [issueRow(4, at("09:03:00"))], left(2_498)))
    ])
    // The same on the list's last page: the list is there to be asked again from where the read ended, and is not.
    const beforeAPass = feedOn([
      get(fromCursor, json(200, [seen, changed], left(2_500))),
      get(REPOSITORY_PATH, json(200, REPOSITORY, left(2_500))),
      get(timeline(3), json(200, [], left(2_499))),
      get(closing, json(200, [changed], left(2_498)))
    ])

    // Nothing was read, so the cursor stands as it was handed in, its ETag too.
    expect(await beforeARow.read(ISSUES, cursor)).toStrictEqual([{ events: [], cursor, failures: [], resumeAt: HELD_UNTIL }])
    expect(askedOf(beforeARow.platform)).toEqual([fromCursor])
    const stored = { events: issueStored(changed, "poll"), cursor: after, failures: [] }
    const held = { events: [], cursor: after, failures: [], resumeAt: HELD_UNTIL }
    expect(await beforeAPage.read(ISSUES, cursor)).toStrictEqual([stored, held])
    expect(askedOf(beforeAPage.platform)).toEqual([fromCursor, REPOSITORY_PATH, timeline(3)])
    expect(await beforeAPass.read(ISSUES, cursor)).toStrictEqual([stored, held])
    expect(askedOf(beforeAPass.platform)).toEqual([fromCursor, REPOSITORY_PATH, timeline(3)])
  })

  test("on a later page of the issues list, asks nothing for a row, no page after it and not the list again once a reply leaves 2,499 of 5,000", async () => {
    const [first, second] = [issueRow(1, at("09:01:00")), issueRow(2, at("09:02:00"))]
    const afterFirst = { v: 1, from: at("09:01:00"), seen: [81001], etag: null, caughtUp: false }
    const afterSecond = { v: 1, from: at("09:02:00"), seen: [81002], etag: null, caughtUp: false }
    const onward = `${ISSUES_LIST}&after=Y3Vyc29yOjE&page=2`
    const further = `${ISSUES_LIST}&after=Y3Vyc29yOjI&page=3`
    const closing = `${ISSUES_LIST}&since=${at("09:02:00")}`
    // A first page whose every reply leaves half: a backfill uses the half up by its own requests, many pages in.
    const firstPage = [
      get(ISSUES_LIST, json(200, [first], { ...nextPage(onward), ...left(2_500) })),
      get(REPOSITORY_PATH, json(200, REPOSITORY, left(2_500))),
      get(timeline(1), json(200, [], left(2_500)))
    ]
    // The second page's own reply leaves less: its row's timeline is there to be asked for, and is not.
    const beforeARow = feedOn([
      ...firstPage,
      get(onward, json(200, [second], { ...nextPage(further), ...left(2_499) })),
      get(timeline(2), json(200, [], left(2_498)))
    ])
    // The timeline of the second page's item leaves less: the third page is there to be asked for, and is not.
    const beforeAPage = feedOn([
      ...firstPage,
      get(onward, json(200, [second], { ...nextPage(further), ...left(2_500) })),
      get(timeline(2), json(200, [], left(2_499))),
      get(further, json(200, [issueRow(3, at("09:03:00"))], left(2_498)))
    ])
    // The second page is the list's last: the list is there to be asked again from where the read ended, and is not.
    const beforeAPass = feedOn([
      ...firstPage,
      get(onward, json(200, [second], left(2_500))),
      get(timeline(2), json(200, [], left(2_499))),
      get(closing, json(200, [second], left(2_498)))
    ])

    const firstRead = { events: issueStored(first, "backfill"), cursor: afterFirst, failures: [] }
    const secondRead = { events: issueStored(second, "backfill"), cursor: afterSecond, failures: [] }
    expect(await beforeARow.read(ISSUES)).toStrictEqual([firstRead, { events: [], cursor: afterFirst, failures: [], resumeAt: HELD_UNTIL }])
    expect(askedOf(beforeARow.platform)).toEqual([ISSUES_LIST, REPOSITORY_PATH, timeline(1), onward])
    expect(await beforeAPage.read(ISSUES)).toStrictEqual([
      firstRead,
      secondRead,
      { events: [], cursor: afterSecond, failures: [], resumeAt: HELD_UNTIL }
    ])
    expect(askedOf(beforeAPage.platform)).toEqual([ISSUES_LIST, REPOSITORY_PATH, timeline(1), onward, timeline(2)])
    expect(await beforeAPass.read(ISSUES)).toStrictEqual([
      firstRead,
      secondRead,
      { events: [], cursor: { ...afterSecond, caughtUp: true }, failures: [], resumeAt: HELD_UNTIL }
    ])
    expect(askedOf(beforeAPass.platform)).toEqual([ISSUES_LIST, REPOSITORY_PATH, timeline(1), onward, timeline(2)])
  })

  test("does not ask a comment list again from its cursor, behind a page of several seconds, once the repository's reply leaves 2,499 of 5,000", async () => {
    const [comment, later] = [commentRow(9001, at("09:01:00")), commentRow(9002, at("09:02:00"))]
    const afterLater = { v: 1, from: at("09:02:00"), seen: [9002], etag: null, caughtUp: false }
    const again = `${COMMENTS_LIST}&since=${at("09:02:00")}`
    // The pass ends before the list's end: the list is there to be asked again from the cursor, and is not.
    const { platform, read } = feedOn([
      get(COMMENTS_LIST, json(200, [comment, later], { ...nextPage(`${COMMENTS_LIST}&page=2`), ...left(2_500) })),
      get(REPOSITORY_PATH, json(200, REPOSITORY, left(2_499))),
      get(again, json(200, [later], left(2_498)))
    ])

    const page = [...issueCommentEvents(REPOSITORY, comment, "backfill"), ...issueCommentEvents(REPOSITORY, later, "backfill")]
    expect(await read(COMMENTS)).toStrictEqual([
      { events: page, cursor: afterLater, failures: [] },
      // Nothing says yet that the stream has caught up: the read after the hold goes on as a backfill.
      { events: [], cursor: afterLater, failures: [], resumeAt: HELD_UNTIL }
    ])
    expect(askedOf(platform)).toEqual([COMMENTS_LIST, REPOSITORY_PATH])
  })

  test("asks no more once a reply leaves 2,499 of 5,000, whatever it brought: a timeline that is gone, rows the cursor has seen, a bot's comment", async () => {
    const [first, second] = [issueRow(1, at("09:01:00")), issueRow(2, at("09:02:00"))]
    // The first item's timeline is gone and leaves less: its failure comes with the hold, and the second item's is not asked for.
    const behindAFailure = feedOn([
      get(ISSUES_LIST, json(200, [first, second], left(2_500))),
      get(REPOSITORY_PATH, json(200, REPOSITORY, left(2_500))),
      get(timeline(1), json(404, { message: "Not Found" }, left(2_499))),
      get(timeline(2), json(200, [], left(2_498)))
    ])
    const [comment, commentToo] = [commentRow(9001, at("09:01:00")), commentRow(9002, at("09:01:00"))]
    const seenBoth = { v: 1, from: at("09:01:00"), seen: [9001, 9002], etag: 'W/"kept"', caughtUp: true }
    const fromCursor = `${COMMENTS_LIST}&since=${at("09:01:00")}`
    // A poll is answered a page of rows its cursor has seen, which leaves less: the page its link names is not asked for.
    const behindSeenRows = feedOn([
      get(fromCursor, json(200, [comment, commentToo], { ...nextPage(`${fromCursor}&page=2`), ...left(2_499) })),
      get(`${fromCursor}&page=2`, json(200, [], left(2_498)))
    ])
    const byBot = commentRow(9002, at("09:02:00"), { user: TIDY_BOT })
    const numbered = `${COMMENTS_LIST}&page=2`
    // The list's last page leaves less and holds a bot's comment alone, which the cursor passes: the list is not asked again.
    const behindABot = feedOn([
      get(COMMENTS_LIST, json(200, [comment], { ...nextPage(numbered), ...left(2_500) })),
      get(REPOSITORY_PATH, json(200, REPOSITORY, left(2_500))),
      get(numbered, json(200, [byBot], left(2_499))),
      get(`${COMMENTS_LIST}&since=${at("09:02:00")}`, json(200, [byBot], left(2_498)))
    ])

    expect(await behindAFailure.read(ISSUES)).toStrictEqual([
      {
        events: [],
        cursor: { v: 1, from: at("09:01:00"), seen: [81001], etag: null, caughtUp: false },
        failures: [{ source: "github", kind: "issue", objectId: "7001#1", reason: "timeline_gone" }],
        resumeAt: HELD_UNTIL
      }
    ])
    expect(askedOf(behindAFailure.platform)).toEqual([ISSUES_LIST, REPOSITORY_PATH, timeline(1)])
    expect(await behindSeenRows.read(COMMENTS, seenBoth)).toStrictEqual([
      { events: [], cursor: seenBoth, failures: [], resumeAt: HELD_UNTIL }
    ])
    expect(askedOf(behindSeenRows.platform)).toEqual([fromCursor])
    expect(await behindABot.read(COMMENTS)).toStrictEqual([
      {
        events: issueCommentEvents(REPOSITORY, comment, "backfill"),
        cursor: { v: 1, from: at("09:01:00"), seen: [9001], etag: null, caughtUp: false },
        failures: []
      },
      { events: [], cursor: { v: 1, from: at("09:02:00"), seen: [9002], etag: null, caughtUp: true }, failures: [], resumeAt: HELD_UNTIL }
    ])
    expect(askedOf(behindABot.platform)).toEqual([COMMENTS_LIST, REPOSITORY_PATH, numbered])
  })

  test("on a first read of a comment list, asks for no further page behind a bot's comment once the list's own reply leaves 2,499 of 5,000", async () => {
    const numbered = `${COMMENTS_LIST}&page=2`
    // The page its link names is there to be asked for, and is not.
    const { platform, read } = feedOn([
      get(COMMENTS_LIST, json(200, [commentRow(9001, at("09:01:00"), { user: TIDY_BOT })], { ...nextPage(numbered), ...left(2_499) })),
      get(numbered, json(200, [], left(2_498)))
    ])

    // A bot's comment asks nothing and stores nothing: the read has yielded no batch when it looks at the budget.
    expect(await read(COMMENTS)).toStrictEqual([
      { events: [], cursor: { v: 1, from: at("09:01:00"), seen: [9001], etag: null, caughtUp: false }, failures: [], resumeAt: HELD_UNTIL }
    ])
    expect(askedOf(platform)).toEqual([COMMENTS_LIST])
  })

  test("on a first read of a comment list, does not ask the list again behind a bot's comment once the list's own reply leaves 2,499 of 5,000", async () => {
    const byBot = commentRow(9001, at("09:01:00"), { user: TIDY_BOT })
    // The list's only page: the list is there to be asked again from where the read ended, and is not.
    const { platform, read } = feedOn([
      get(COMMENTS_LIST, json(200, [byBot], left(2_499))),
      get(`${COMMENTS_LIST}&since=${at("09:01:00")}`, json(200, [byBot], left(2_498)))
    ])

    // The pass reached the list's end with no batch yielded, and the cursor says so.
    expect(await read(COMMENTS)).toStrictEqual([
      { events: [], cursor: { v: 1, from: at("09:01:00"), seen: [9001], etag: null, caughtUp: true }, failures: [], resumeAt: HELD_UNTIL }
    ])
    expect(askedOf(platform)).toEqual([COMMENTS_LIST])
  })

  test("on a first read of a comment list, asks for no further page behind a row that names neither id nor time once the list's own reply leaves 2,499 of 5,000", async () => {
    const numbered = `${COMMENTS_LIST}&page=2`
    const { platform, read } = feedOn([
      get(COMMENTS_LIST, json(200, [{ body: PLANTED }], { ...nextPage(numbered), ...left(2_499) })),
      get(numbered, json(200, [], left(2_498)))
    ])

    // The row is one failure and no progress: the cursor names no time yet when the read looks at the budget.
    expect(await read(COMMENTS)).toStrictEqual([
      { events: [], cursor: START, failures: [{ source: "github", kind: "unknown", objectId: "unknown", reason: "schema_drift" }] },
      { events: [], cursor: START, failures: [], resumeAt: HELD_UNTIL }
    ])
    expect(askedOf(platform)).toEqual([COMMENTS_LIST])
  })

  test("looks at the budget only after a reply of its own: a read's first request is made whatever the read before it was left", async () => {
    const first = issueRow(1, at("09:01:00"))
    const closing = `${ISSUES_LIST}&since=${at("09:01:00")}`
    const { platform, read } = feedOn([
      get(ISSUES_LIST, json(200, [first], left(2_499))),
      // An hour on the budget is whole again, which only a reply can tell.
      get(ISSUES_LIST, json(200, [first], left(4_999))),
      get(REPOSITORY_PATH, json(200, REPOSITORY, left(4_998))),
      get(timeline(1), json(200, [], left(4_997))),
      get(closing, json(200, [first], left(4_996)))
    ])

    const held = await read(ISSUES)
    const resumed = await read(ISSUES, held.at(-1)?.cursor)

    expect(held).toStrictEqual([{ events: [], cursor: START, failures: [], resumeAt: HELD_UNTIL }])
    expect(resumed.map(ids)).toEqual([["7001#1"], []])
    expect(askedOf(platform)).toEqual([ISSUES_LIST, ISSUES_LIST, REPOSITORY_PATH, timeline(1), closing])
  })

  test("looks at the budget only before a row it is about to read: one its cursor has seen is passed, and one too new ends the read", async () => {
    const cursor = { v: 1, from: at("09:01:00"), seen: [81001], etag: null, caughtUp: true }
    const fromCursor = `${ISSUES_LIST}&since=${at("09:01:00")}`
    // The list's reply leaves less, and brings only the row the cursor has seen.
    const idle = feedOn([get(fromCursor, json(200, [issueRow(1, at("09:01:00"))], { ...left(2_499), etag: 'W/"quiet"' }))])
    // The list's reply leaves less, and its first row is of the newest five seconds.
    const tooNew = feedOn([get(ISSUES_LIST, json(200, [issueRow(1, at("09:59:56"))], left(2_499)))])

    // Neither read has anything more to ask for, so neither is held. The idle one keeps the ETag: the poll after it costs nothing.
    expect(await idle.read(ISSUES, cursor)).toStrictEqual([{ events: [], cursor: { ...cursor, etag: 'W/"quiet"' }, failures: [] }])
    expect(askedOf(idle.platform)).toEqual([fromCursor])
    expect(await tooNew.read(ISSUES)).toStrictEqual([{ events: [], cursor: { ...START, caughtUp: true }, failures: [] }])
    expect(askedOf(tooNew.platform)).toEqual([ISSUES_LIST])
  })

  test("moves its cursor past a row that failed and shows its id and time, and leaves it before one that shows neither, without asking twice", async () => {
    const read = issueRow(1, at("09:01:00"))
    const unread = { ...issueRow(2, at("09:02:00")), title: 7, body: PLANTED }
    const historyGone = issueRow(3, at("09:03:00"))
    const closing = `${ISSUES_LIST}&since=${at("09:03:00")}`
    const named = feedOn([
      get(ISSUES_LIST, json(200, [read, unread, historyGone])),
      REPOSITORY_REPLY,
      ...timelines(1),
      get(timeline(3), json(404, { message: "Not Found" })),
      get(closing, json(200, [historyGone], { etag: 'W/"closing"' }))
    ])
    // A row that shows neither its id nor its time, one that shows its time alone, and one that shows its id alone.
    const nameless = feedOn([
      get(COMMENTS_LIST, json(200, [{ body: PLANTED }, { updated_at: at("09:01:00"), body: PLANTED }, { id: 9007, body: PLANTED }]))
    ])

    const batches = await named.read(ISSUES)

    expect(batches).toStrictEqual([
      {
        events: issueStored(read, "backfill"),
        cursor: { v: 1, from: at("09:03:00"), seen: [81003], etag: null, caughtUp: false },
        failures: [
          { source: "github", kind: "issue", objectId: "7001#2", reason: "schema_drift" },
          { source: "github", kind: "issue", objectId: "7001#3", reason: "timeline_gone" }
        ]
      },
      { events: [], cursor: { v: 1, from: at("09:03:00"), seen: [81003], etag: 'W/"closing"', caughtUp: true }, failures: [] }
    ])
    // Asked again from its time, the row that failed is one the read has seen: nothing is asked for it, and it fails no second time.
    expect(askedOf(named.platform)).toEqual([ISSUES_LIST, REPOSITORY_PATH, timeline(1), timeline(3), closing])
    // A row the cursor cannot name is no progress: the list is asked once, and the cursor stays where it was.
    const unknown = { source: "github", kind: "unknown", objectId: "unknown", reason: "schema_drift" }
    expect(await nameless.read(COMMENTS)).toStrictEqual([
      { events: [], cursor: START, failures: [unknown, unknown, { ...unknown, kind: "comment", objectId: "comment:9007" }] },
      { events: [], cursor: { ...START, caughtUp: true }, failures: [] }
    ])
    expect(askedOf(nameless.platform)).toEqual([COMMENTS_LIST])
    nameless.platform.logger.assertNoContent([PLANTED])
    named.platform.logger.assertNoContent([PLANTED])
  })

  test("reads no time from a row whose time no clock shows: the row is one failure, and the rows after it are read", async () => {
    // Both have the form of GitHub's times. As texts, the first lies inside the window and the second past its end.
    const never = [commentRow(9001, at("09:00:60")), commentRow(9002, at("09:61:00"))]
    const sound = commentRow(9003, at("09:05:00"))
    const closing = `${COMMENTS_LIST}&since=${at("09:05:00")}`
    const { platform, read } = feedOn([
      get(COMMENTS_LIST, json(200, [...never, sound])),
      REPOSITORY_REPLY,
      get(closing, json(200, [sound], { etag: 'W/"closing"' }))
    ])

    const batches = await read(COMMENTS)

    // Neither row moves the cursor or ends the read, and neither is stored under a time that is none.
    expect(batches).toStrictEqual([
      {
        events: issueCommentEvents(REPOSITORY, sound, "backfill"),
        cursor: { v: 1, from: at("09:05:00"), seen: [9003], etag: null, caughtUp: false },
        failures: [
          { source: "github", kind: "comment", objectId: "comment:9001", reason: "schema_drift" },
          { source: "github", kind: "comment", objectId: "comment:9002", reason: "schema_drift" }
        ]
      },
      { events: [], cursor: { v: 1, from: at("09:05:00"), seen: [9003], etag: 'W/"closing"', caughtUp: true }, failures: [] }
    ])
    // No request names such a time.
    expect(askedOf(platform)).toEqual([COMMENTS_LIST, REPOSITORY_PATH, closing])
  })

  test("moves its cursor past a comment a bot wrote, which it stores nothing of", async () => {
    const fromBot = `${COMMENTS_LIST}&since=${at("09:02:00")}`
    const [byBot, byQuietBot] = [
      commentRow(9001, at("09:01:00"), { user: TIDY_BOT }),
      commentRow(9002, at("09:02:00"), { user: REVIEW_HELPER })
    ]
    // No reply tells of the repository: a request for it would end the read.
    const { platform, read } = feedOn([get(COMMENTS_LIST, json(200, [byBot, byQuietBot])), get(fromBot, json(200, [byQuietBot]))])

    const batches = await read(COMMENTS)

    // A page that stored nothing is no batch: the cursor that passed it is told once the list brings nothing new.
    expect(batches).toStrictEqual([
      { events: [], cursor: { v: 1, from: at("09:02:00"), seen: [9002], etag: null, caughtUp: true }, failures: [] }
    ])
    expect(askedOf(platform)).toEqual([COMMENTS_LIST, fromBot])
  })

  test("reads from the start when its cursor is a text, of another version, or holds a member too many", async () => {
    const good = { v: 1, from: at("09:03:00"), seen: [9001], etag: 'W/"kept"', caughtUp: true }
    const unreadable: Cursor[] = [
      "a cursor no connector wrote",
      7,
      [good],
      { ...good, v: 2 },
      { ...good, extra: true },
      { ...good, from: "2026-10-10T09:03:00.000Z" },
      { ...good, seen: [9001.5] },
      { ...good, seen: [0] },
      { ...good, etag: "" },
      { v: 1, from: good.from, seen: good.seen, etag: good.etag },
      // A listing's cursor is none of a sync's.
      { v: 1, next: null }
    ]

    const asked: unknown[] = []
    for (const cursor of unreadable) {
      const { platform, read } = feedOn([get(COMMENTS_LIST, json(200, []))])
      await read(COMMENTS, cursor)
      asked.push(platform.http.requests.map(({ url, headers }) => [url, headers["if-none-match"]]))
    }
    const readable = feedOn([get(`${COMMENTS_LIST}&since=${at("09:03:00")}`, { status: 304 })])
    await readable.read(COMMENTS, good)

    // Starting over is always safe: nothing of such a cursor is sent, its ETag no more than its time.
    expect(asked).toEqual(unreadable.map(() => [[`${API}${COMMENTS_LIST}`, undefined]]))
    expect(askedOf(readable.platform)).toEqual([`${COMMENTS_LIST}&since=${at("09:03:00")}`])
  })

  test("stores nothing of a page that is no list", async () => {
    const first = issueRow(1, at("09:01:00"))
    const onward = `${ISSUES_LIST}&after=Y3Vyc29yOjE&page=2`
    const bodies = [
      JSON.stringify({ message: PLANTED }),
      JSON.stringify(PLANTED),
      "null",
      "<html>a page</html>",
      `[{"title":"${PLANTED}"`,
      ""
    ]

    const ends: unknown[] = []
    for (const body of bodies) ends.push(await feedOn([get(ISSUES_LIST, { status: 200, body })]).cut(ISSUES))
    const laterPage = feedOn([
      get(ISSUES_LIST, json(200, [first], nextPage(onward))),
      REPOSITORY_REPLY,
      ...timelines(1),
      get(onward, json(200, { message: PLANTED }))
    ])
    const { batches, ended } = await laterPage.cut(ISSUES)
    // A page whose own link cannot be read is no page either: nothing is asked for its rows.
    const brokenLink = feedOn([get(ISSUES_LIST, json(200, [first], { link: '<>; rel="next"' }))])

    expect(ends).toEqual(bodies.map(() => ({ batches: [], ended: "schema_drift at (root)" })))
    // The page before it stands, under a cursor that names its last row: the next read goes on from there.
    expect(batches.map(ids)).toEqual([["7001#1"]])
    expect(batches.at(-1)?.cursor).toEqual({ v: 1, from: at("09:01:00"), seen: [81001], etag: null, caughtUp: false })
    expect(ended).toBe("schema_drift at (root)")
    expect(await brokenLink.cut(ISSUES)).toEqual({ batches: [], ended: "schema_drift at headers.link" })
    expect(askedOf(brokenLink.platform)).toEqual([ISSUES_LIST])
    laterPage.platform.logger.assertNoContent([PLANTED])
  })

  test("ends as stream_gone when the list answers 404, 301 or 410", async () => {
    const gone: RecordedResponse[] = [
      json(404, { message: "Not Found" }),
      { status: 301, headers: { location: `${API}/repositories/7002/issues` } },
      { status: 410 }
    ]
    const first = issueRow(1, at("09:01:00"))
    const onward = `${ISSUES_LIST}&after=Y3Vyc29yOjE&page=2`
    const fromFirst = `${ISSUES_LIST}&since=${at("09:01:00")}`

    const ends: unknown[] = []
    for (const response of gone) {
      const atOnce = feedOn([get(ISSUES_LIST, response)])
      // Asked with an ETag, where a 304 has a reading: these three statuses have none there either.
      const conditional = feedOn([get(fromFirst, response)])
      const laterPage = feedOn([
        get(ISSUES_LIST, json(200, [first], nextPage(onward))),
        REPOSITORY_REPLY,
        ...timelines(1),
        get(onward, response)
      ])
      const secondAsk = feedOn([get(ISSUES_LIST, json(200, [first])), REPOSITORY_REPLY, ...timelines(1), get(fromFirst, response)])
      ends.push([
        (await atOnce.cut(ISSUES)).ended,
        (await conditional.cut(ISSUES, { v: 1, from: at("09:01:00"), seen: [81001], etag: 'W/"kept"', caughtUp: true })).ended,
        (await laterPage.cut(ISSUES)).ended,
        (await secondAsk.cut(ISSUES)).ended
      ])
    }

    // A repository that was deleted and a token that no longer reaches it answer alike, at whichever request of the read.
    expect(ends).toEqual(gone.map(() => ["stream_gone", "stream_gone", "stream_gone", "stream_gone"]))
  })

  test("hands its signal to every request", async () => {
    const reason = new Error("the account was paused")
    const [first, second] = [issueRow(1, at("09:01:00")), issueRow(2, at("09:02:00"))]
    const onward = `${ISSUES_LIST}&after=Y3Vyc29yOjE&page=2`
    const replies: Array<[string, RecordedResponse]> = [
      [ISSUES_LIST, json(200, [first], nextPage(onward))],
      [REPOSITORY_PATH, json(200, REPOSITORY)],
      [timeline(1), json(200, [])],
      [onward, json(200, [second])],
      [timeline(2), json(200, [])],
      [`${ISSUES_LIST}&since=${at("09:02:00")}`, json(200, [second])]
    ]

    const ends: unknown[] = []
    const asked: string[][] = []
    // Each read finds one reply more on its way than the one before it, and is called off while that reply has not come.
    for (const [late] of replies) {
      const feed = feedOn(replies.map(([path, response]) => get(path, path === late ? { ...response, afterMs: 1_000 } : response)))
      const read = new AbortController()
      const reading = feed.cut(ISSUES, null, read.signal)
      for (let waited = 0; waited < replies.length; waited++) await turns(feed.platform)
      read.abort(reason)
      ends.push((await reading).ended)
      asked.push(askedOf(feed.platform))
    }

    expect(ends).toEqual(replies.map(() => reason))
    expect(asked).toEqual(replies.map((_, index) => replies.slice(0, index + 1).map(([path]) => path)))
  })
})
