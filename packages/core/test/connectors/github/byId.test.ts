import { describe, expect, test } from "vitest"
import type { Cursor, EventKind, IdPage, ItemRef, Reading, SourceEvent } from "../../../src/connectors/contract"
import { RateLimitedError } from "../../../src/connectors/errors"
import { fetchItems, listIds } from "../../../src/connectors/github/byId"
import { syncFeed } from "../../../src/connectors/github/feed"
import { issueCommentEvents, issueEvents, reviewCommentEvents } from "../../../src/connectors/github/mapping"
import { createRowReader } from "../../../src/connectors/github/rows"
import { commentRef, type Place } from "../../../src/connectors/github/streams"
import type { RecordedExchange, RecordedResponse, TestPlatform } from "../../../src/testing/index"
import {
  API,
  askedOf,
  clientOf,
  failureOf,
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
import {
  commentRow,
  ISSUE,
  ISSUE_COMMENT,
  issueRow,
  MAYA,
  PULL_REQUEST,
  PULL_REQUEST_EVENTS,
  REPOSITORY,
  REVIEW_COMMENT,
  REVIEW_HELPER,
  reviewCommentRow,
  THEO,
  TIDY_BOT
} from "./support"

const ISSUES: Place = { repositoryId: "7001", feed: "issues" }
const COMMENTS: Place = { repositoryId: "7001", feed: "comments" }
const REVIEW_COMMENTS: Place = { repositoryId: "7001", feed: "review_comments" }
/** The address each list is asked at when its stream is listed: oldest first by creation, a hundred rows a page. */
const ISSUES_LISTING = "/repositories/7001/issues?state=all&sort=created&direction=asc&per_page=100"
const COMMENTS_LISTING = "/repositories/7001/issues/comments?sort=created&direction=asc&per_page=100"
const REVIEW_COMMENTS_LISTING = "/repositories/7001/pulls/comments?sort=created&direction=asc&per_page=100"
/** The time of a reading that took none from any reply. */
const NO_TIME = "1970-01-01T00:00:00.000Z"
/** Until when a reply that leaves less than half the budget holds a read back: its reset, an hour after the tests' clock. */
const HELD_UNTIL = "2026-10-10T11:00:00.000Z"
/** A made-up text, put where GitHub holds what somebody wrote: nothing of it may be repeated. */
const PLANTED = "persimmon-quay floods at dusk"

/** The header in which GitHub says when it sent a reply, at a second of the made-up day. */
function sentAt(clock: string): Record<string, string> {
  return { date: `Sat, 10 Oct 2026 ${clock} GMT` }
}

/** Where an issue or a pull request is asked for by id. */
function issueAt(number: number): string {
  return `/repositories/7001/issues/${number}`
}

/** Where a comment on an issue or a pull request is asked for by id. */
function commentAt(id: number): string {
  return `/repositories/7001/issues/comments/${id}`
}

/** Where a comment on a diff is asked for by id. */
function reviewCommentAt(id: number): string {
  return `/repositories/7001/pulls/comments/${id}`
}

/** An issue of the made-up repository as a read by id is handed it, or a pull request when `kind` says so. */
function item(number: number, kind: EventKind = "issue"): ItemRef {
  return { objectId: `7001#${number}`, kind }
}

/** A reply to a request for one item that is still there, sent at ten. */
function found(row: unknown): RecordedResponse {
  return json(200, row, sentAt("10:00:00"))
}

/** The same reply as sent at ten and leaving 2,499 of the hour's 5,000: one less than half. */
function underHalf(response: RecordedResponse): RecordedResponse {
  return { ...response, headers: { ...response.headers, ...sentAt("10:00:00"), ...left(2_499) } }
}

/** Two items asked for by id, and the replies to the requests of the first: the last of them leaves less than half, and stores nothing. */
type Unstored = [label: string, place: Place, items: ItemRef[], answers: Array<[path: string, response: RecordedResponse]>]

/** The `kind` and id of each event of a reading, a line each, with the version a person's event names. */
function told(reading: Reading): string[] {
  return reading.events.map((event) => `${event.kind} ${event.objectId}${event.kind === "person" ? ` @${event.sourceVersion}` : ""}`)
}

interface ById {
  platform: TestPlatform
  /** What asking for `items` of `place` by id comes to. */
  fetch(place: Place, items: ItemRef[], signal?: AbortSignal): Promise<Reading>
  /** Every page of a listing of `place` from `cursor`, from its start when omitted; it rejects with what the listing ends as. */
  list(place: Place, cursor?: Cursor | null): Promise<IdPage[]>
  /** The pages such a listing yielded until it ended, and what it ended as: a failure in a word, or undefined when it ended well. */
  cut(place: Place, cursor?: Cursor | null, signal?: AbortSignal): Promise<{ pages: IdPage[]; ended: unknown }>
}

/** The two reads on a platform that plays `recordings` back, with one client and one row reader, which knows no repository yet. */
function askOn(recordings: RecordedExchange[], pageSize?: number): ById {
  const platform = platformOn(recordings)
  const client = clientOf(platform)
  const rows = createRowReader(client, platform.logger)
  return {
    platform,
    fetch: (place, items, signal = NEVER) => fetchItems({ client, rows }, place, items, signal),
    async list(place, cursor = null) {
      const pages: IdPage[] = []
      for await (const page of listIds({ client, pageSize }, place, cursor, NEVER)) pages.push(page)
      return pages
    },
    async cut(place, cursor = null, signal = NEVER) {
      const pages: IdPage[] = []
      try {
        for await (const page of listIds({ client, pageSize }, place, cursor, signal)) pages.push(page)
      } catch (err) {
        return { pages, ended: wordOf(err) }
      }
      return { pages, ended: undefined }
    }
  }
}

describe("the asking of GitHub for items by id", () => {
  test("answers for an item still there with the event a sync would store, marked as a poll", async () => {
    const { platform, fetch } = askOn([
      get(issueAt(1), found(ISSUE)),
      REPOSITORY_REPLY,
      get(timeline(1), json(200, [])),
      get(issueAt(3), found(PULL_REQUEST)),
      get(timeline(3), json(200, PULL_REQUEST_EVENTS))
    ])
    // The same issue as a first read of its list brings it.
    const list = "/repositories/7001/issues?state=all&sort=updated&direction=asc&per_page=100"
    const feed = platformOn([
      get(list, json(200, [ISSUE])),
      REPOSITORY_REPLY,
      get(timeline(1), json(200, [])),
      get(`${list}&since=${ISSUE.updated_at}`, json(200, [ISSUE]))
    ])
    const seams = { client: clientOf(feed), rows: createRowReader(clientOf(feed), feed.logger), since: null }
    const synced: SourceEvent[] = []
    for await (const batch of syncFeed(seams, ISSUES, null, { end: "2026-10-10T10:00:00.000Z" }, NEVER)) synced.push(...batch.events)

    const issue = await fetch(ISSUES, [item(1)])
    const pullRequest = await fetch(ISSUES, [item(3, "pull_request")])

    expect(issue).toStrictEqual({
      events: issueEvents(REPOSITORY, ISSUE, { events: [], actor: null }, "poll"),
      gone: [],
      failures: [],
      at: "2026-10-10T10:00:00.000Z"
    })
    expect(synced.map((event) => event.via)).toEqual(["backfill", "backfill", "backfill"])
    expect(issue.events).toEqual(synced.map((event) => ({ ...event, via: "poll" })))
    // A pull request is asked for at the address of the issues, and comes with the history its timeline gives.
    expect(pullRequest).toStrictEqual({
      events: issueEvents(REPOSITORY, PULL_REQUEST, { events: PULL_REQUEST_EVENTS, actor: MAYA }, "poll"),
      gone: [],
      failures: [],
      at: "2026-10-10T10:00:00.000Z"
    })
    expect(askedOf(platform)).toEqual([issueAt(1), REPOSITORY_PATH, timeline(1), issueAt(3), timeline(3)])
  })

  test("says deleted for a 410, and hidden for a 404 and for a 301, which it does not follow", async () => {
    const elsewhere = "/repositories/7002/issues/6"
    const { platform, fetch } = askOn([
      get(issueAt(5), json(410, { message: PLANTED }, sentAt("10:00:00"))),
      get(issueAt(6), { status: 301, headers: { location: `${API}${elsewhere}`, ...sentAt("10:00:00") } }),
      get(issueAt(7), json(404, { message: "Not Found" }, sentAt("10:00:00"))),
      // Where the transferred issue went: a request for it would be answered, and none is made.
      get(elsewhere, found(issueRow(6, "2026-10-10T09:03:00Z"))),
      get(commentAt(9003), json(404, { message: "Not Found" }, sentAt("10:00:00"))),
      get(reviewCommentAt(9103), { status: 410, headers: sentAt("10:00:00") })
    ])

    const items = await fetch(ISSUES, [item(5), item(6), item(7, "pull_request")])
    const comment = await fetch(COMMENTS, [commentRef("comments", 9003)])
    const reviewComment = await fetch(REVIEW_COMMENTS, [commentRef("review_comments", 9103)])

    // 410 is GitHub's own word for deleted. A transfer and a 404 only say that the item is not shown here.
    expect(items).toStrictEqual({
      events: [],
      gone: [
        { objectId: "7001#5", kind: "issue", how: "deleted" },
        { objectId: "7001#6", kind: "issue", how: "hidden" },
        { objectId: "7001#7", kind: "pull_request", how: "hidden" }
      ],
      failures: [],
      at: "2026-10-10T10:00:00.000Z"
    })
    expect(comment.gone).toEqual([{ objectId: "comment:9003", kind: "comment", how: "hidden" }])
    expect(reviewComment.gone).toEqual([{ objectId: "review_comment:9103", kind: "comment", how: "deleted" }])
    expect(askedOf(platform)).toEqual([issueAt(5), issueAt(6), issueAt(7), commentAt(9003), reviewCommentAt(9103)])
  })

  test("asks each stream's items at their own address", async () => {
    // One number under both lists of comments: each stream asks at its own list's address.
    const onDiff = reviewCommentRow(9001, "2026-10-10T09:08:00Z")
    const { platform, fetch } = askOn([
      get(issueAt(12), found(issueRow(12, "2026-10-10T09:05:00Z"))),
      REPOSITORY_REPLY,
      get(timeline(12), json(200, [])),
      get(commentAt(9001), found(ISSUE_COMMENT)),
      get(reviewCommentAt(9101), found(REVIEW_COMMENT)),
      get(reviewCommentAt(9001), found(onDiff))
    ])

    const readings = [
      await fetch(ISSUES, [item(12)]),
      await fetch(COMMENTS, [commentRef("comments", 9001)]),
      await fetch(REVIEW_COMMENTS, [commentRef("review_comments", 9101), commentRef("review_comments", 9001)])
    ]

    expect(askedOf(platform)).toEqual([
      issueAt(12),
      REPOSITORY_PATH,
      timeline(12),
      commentAt(9001),
      reviewCommentAt(9101),
      reviewCommentAt(9001)
    ])
    expect(readings.map(told)).toEqual([
      ["person github:user:4101 @2026-10-10T09:05:00.000Z", "issue 7001#12"],
      ["person github:user:4102 @2026-10-10T09:01:30.000Z", "comment comment:9001"],
      ["person github:user:4101 @2026-10-10T09:08:00.000Z", "comment review_comment:9101", "comment review_comment:9001"]
    ])
    expect(readings[1]?.events).toEqual(issueCommentEvents(REPOSITORY, ISSUE_COMMENT, "poll"))
    expect(readings[2]?.events.slice(0, 2)).toEqual(reviewCommentEvents(REPOSITORY, REVIEW_COMMENT, "poll"))
  })

  test("says hidden for a comment that turns out to be a bot's", async () => {
    // No reply tells of the repository: a request for it would end the read.
    const { platform, fetch } = askOn([
      get(commentAt(9002), found(commentRow(9002, "2026-10-10T09:02:30Z", { user: TIDY_BOT }))),
      get(reviewCommentAt(9102), found(reviewCommentRow(9102, "2026-10-10T09:02:40Z", { user: REVIEW_HELPER })))
    ])

    const readings = [
      await fetch(COMMENTS, [commentRef("comments", 9002)]),
      await fetch(REVIEW_COMMENTS, [commentRef("review_comments", 9102)])
    ]

    // What a bot wrote is not stored, so asked for by id it is as a comment that cannot be seen: nothing says that it was deleted.
    expect(readings).toStrictEqual([
      { events: [], gone: [{ objectId: "comment:9002", kind: "comment", how: "hidden" }], failures: [], at: "2026-10-10T10:00:00.000Z" },
      {
        events: [],
        gone: [{ objectId: "review_comment:9102", kind: "comment", how: "hidden" }],
        failures: [],
        at: "2026-10-10T10:00:00.000Z"
      }
    ])
    expect(askedOf(platform)).toEqual([commentAt(9002), reviewCommentAt(9102)])
  })

  test("names a failure as the item was asked for, whatever the row says of itself", async () => {
    const { platform, fetch } = askOn([
      // A row that does not fit, and that says it is a pull request: the row reader would name it as one.
      get(issueAt(1), found({ ...ISSUE, title: 7, body: PLANTED, pull_request: {} })),
      // A row that fits, whose timeline is gone, and one whose timeline answers a status nobody reads.
      get(issueAt(3), found(PULL_REQUEST)),
      REPOSITORY_REPLY,
      get(timeline(3), json(404, { message: "Not Found" })),
      get(issueAt(5), found(issueRow(5, "2026-10-10T09:03:00Z"))),
      get(timeline(5), json(400, { message: PLANTED })),
      // A row that shows nothing to name it by.
      get(issueAt(8), found({ title: PLANTED })),
      get(commentAt(9001), found({ ...ISSUE_COMMENT, body: 7 }))
    ])

    // Each is asked for under the kind the log holds it as, which need not be the kind its row shows now.
    const items = await fetch(ISSUES, [item(1), item(3, "issue"), item(5), item(8, "pull_request")])
    const comment = await fetch(COMMENTS, [commentRef("comments", 9001)])

    // A later answer ends a failure only under the very name it was recorded with.
    expect(items).toStrictEqual({
      events: [],
      gone: [],
      failures: [
        { source: "github", kind: "issue", objectId: "7001#1", reason: "schema_drift" },
        { source: "github", kind: "issue", objectId: "7001#3", reason: "timeline_gone" },
        { source: "github", kind: "issue", objectId: "7001#5", reason: "timeline_unread" },
        { source: "github", kind: "pull_request", objectId: "7001#8", reason: "schema_drift" }
      ],
      at: "2026-10-10T10:00:00.000Z"
    })
    expect(comment.failures).toEqual([{ source: "github", kind: "comment", objectId: "comment:9001", reason: "schema_drift" }])
    platform.logger.assertNoContent([PLANTED])
  })

  test("takes a reply of another item as no answer for the one asked for: one failure, nothing stored and nothing more asked", async () => {
    // Neither the repository nor a timeline has a reply here: a request for the item a reply names would end the read.
    const { platform, fetch } = askOn([
      get(issueAt(12), found(issueRow(13, "2026-10-10T09:05:00Z"))),
      get(commentAt(9001), found(commentRow(9004, "2026-10-10T09:05:00Z"))),
      get(reviewCommentAt(9101), found(reviewCommentRow(9102, "2026-10-10T09:05:00Z", { user: REVIEW_HELPER }))),
      // A comment's row at the address of a comment on a diff, under the very number that was asked for.
      get(reviewCommentAt(9001), found(ISSUE_COMMENT))
    ])

    const readings = [
      await fetch(ISSUES, [item(12)]),
      await fetch(COMMENTS, [commentRef("comments", 9001)]),
      // Not even a bot's comment says anything of another comment: the one asked for is not called hidden.
      await fetch(REVIEW_COMMENTS, [commentRef("review_comments", 9101)]),
      await fetch(REVIEW_COMMENTS, [commentRef("review_comments", 9001)])
    ]

    // Stored, such an answer would pass for an item nobody asked about, and the item asked for would have none at all.
    expect(readings.map(({ events, gone, failures }) => [events, gone, failures])).toStrictEqual([
      [[], [], [{ source: "github", kind: "issue", objectId: "7001#12", reason: "schema_drift" }]],
      [[], [], [{ source: "github", kind: "comment", objectId: "comment:9001", reason: "schema_drift" }]],
      [[], [], [{ source: "github", kind: "comment", objectId: "review_comment:9101", reason: "schema_drift" }]],
      [[], [], [{ source: "github", kind: "comment", objectId: "review_comment:9001", reason: "schema_drift" }]]
    ])
    expect(askedOf(platform)).toEqual([issueAt(12), commentAt(9001), reviewCommentAt(9101), reviewCommentAt(9001)])
  })

  test("sets aside an item whose time is of GitHub's form and no moment, and answers for the rest", async () => {
    // Second 60, as a leap second is written: no reading can be timed by it.
    const never = commentRow(9001, "2026-10-10T09:00:60Z")
    const sound = commentRow(9002, "2026-10-10T09:05:00Z")
    const { platform, fetch } = askOn([get(commentAt(9001), found(never)), get(commentAt(9002), found(sound)), REPOSITORY_REPLY])

    const reading = await fetch(COMMENTS, [commentRef("comments", 9001), commentRef("comments", 9002)])

    expect(reading).toStrictEqual({
      events: issueCommentEvents(REPOSITORY, sound, "poll"),
      gone: [],
      failures: [{ source: "github", kind: "comment", objectId: "comment:9001", reason: "schema_drift" }],
      at: "2026-10-10T10:00:00.000Z"
    })
    // Nothing is asked for the row that does not fit: the repository is asked for at the comment after it.
    expect(askedOf(platform)).toEqual([commentAt(9001), commentAt(9002), REPOSITORY_PATH])
  })

  test("sets aside an item whose own request answers a status nobody reads, and answers for the rest", async () => {
    const four = [9001, 9002, 9003, 9004].map((id) => commentRef("comments", id))
    const { platform, fetch } = askOn([
      get(commentAt(9001), json(451, { message: PLANTED })),
      get(commentAt(9002), { status: 302, headers: { location: `${API}/elsewhere` } }),
      get(commentAt(9003), found(commentRow(9003, "2026-10-10T09:11:30Z"))),
      REPOSITORY_REPLY,
      get(commentAt(9004), json(404, { message: "Not Found" }, sentAt("10:00:00")))
    ])
    const statuses = [400, 422, 409, 304, 204, 201]

    const reading = await fetch(COMMENTS, four)
    const alone: Reading[] = []
    for (const status of statuses) alone.push(await askOn([get(issueAt(1), { status })]).fetch(ISSUES, [item(1)]))
    const ends: unknown[] = []
    for (const response of [
      json(403, { message: "Resource not accessible by personal access token" }),
      { status: 401 },
      { status: 500, body: "<html>" },
      { status: 429 },
      { status: 403, headers: left(0) }
    ]) {
      ends.push(wordOf(await failureOf(askOn([get(issueAt(1), response)]).fetch(ISSUES, [item(1)]))))
    }

    // One item's own trouble is one failure: the two are asked for again later, and the two after them are answered.
    expect(reading).toStrictEqual({
      events: issueCommentEvents(REPOSITORY, commentRow(9003, "2026-10-10T09:11:30Z"), "poll"),
      gone: [{ objectId: "comment:9004", kind: "comment", how: "hidden" }],
      failures: [
        { source: "github", kind: "comment", objectId: "comment:9001", reason: "item_unread" },
        { source: "github", kind: "comment", objectId: "comment:9002", reason: "item_unread" }
      ],
      at: "2026-10-10T10:00:00.000Z"
    })
    expect(askedOf(platform)).toHaveLength(5)
    // Such a reply is asked for no date, and with no other reply the reading has no time of GitHub's.
    const unread = {
      events: [],
      gone: [],
      failures: [{ source: "github", kind: "issue", objectId: "7001#1", reason: "item_unread" }],
      at: NO_TIME
    }
    expect(alone).toStrictEqual(statuses.map(() => unread))
    // What says something of the token, of GitHub itself or of the budget is no one item's trouble: the call ends.
    expect(ends).toEqual(["forbidden", "auth_failed", "unavailable", "rate_limited", "rate_limited"])
    platform.logger.assertNoContent([PLANTED])
  })

  test("refuses an id that is not of the stream's form, or of another repository, as one failure, with no request", async () => {
    const { platform, fetch } = askOn([])
    const unknown = (ref: ItemRef): unknown => ({ source: "github", kind: ref.kind, objectId: ref.objectId, reason: "unknown_id" })
    const inIssues: ItemRef[] = [
      commentRef("comments", 9001),
      { objectId: "7002#12", kind: "issue" },
      { objectId: "7001#0", kind: "issue" },
      { objectId: "70010#12", kind: "pull_request" },
      { objectId: "tallybrook/ledger-service#12", kind: "issue" },
      { objectId: "", kind: "issue" }
    ]
    const inComments: ItemRef[] = [commentRef("review_comments", 9101), item(12), { objectId: "comment:9001/../..", kind: "comment" }]

    const readings = [
      await fetch(ISSUES, inIssues),
      await fetch(COMMENTS, inComments),
      await fetch(REVIEW_COMMENTS, [commentRef("comments", 9001)])
    ]

    // Only an id this stream gives is turned into an address: nothing else of one ever reaches a request.
    expect(readings).toStrictEqual([
      { events: [], gone: [], failures: inIssues.map(unknown), at: NO_TIME },
      { events: [], gone: [], failures: inComments.map(unknown), at: NO_TIME },
      { events: [], gone: [], failures: [unknown(commentRef("comments", 9001))], at: NO_TIME }
    ])
    expect(platform.http.requests).toEqual([])
  })

  test("takes its time from the newest date among the replies to the items' own requests", async () => {
    const three = [9001, 9002, 9003].map((id) => commentRef("comments", id))
    const dated = askOn([
      get(commentAt(9001), json(200, commentRow(9001, "2026-10-10T09:01:30Z"), sentAt("10:00:07"))),
      // The repository's reply and a timeline's say later times, and neither is the time of an item's own reply.
      get(REPOSITORY_PATH, json(200, REPOSITORY, sentAt("10:30:00"))),
      get(commentAt(9002), json(404, { message: "Not Found" }, sentAt("10:00:09"))),
      get(commentAt(9003), json(200, commentRow(9003, "2026-10-10T09:11:30Z"), sentAt("10:00:08"))),
      get(issueAt(1), json(200, ISSUE, sentAt("10:00:00"))),
      get(timeline(1), json(200, [], sentAt("10:45:00")))
    ])

    const comments = await dated.fetch(COMMENTS, three)
    const issue = await dated.fetch(ISSUES, [item(1)])

    // A reply that says an item is gone is one to an item's own request too.
    expect([comments.at, issue.at]).toEqual(["2026-10-10T10:00:09.000Z", "2026-10-10T10:00:00.000Z"])
  })

  test("reads an item that last changed 5 seconds before its own reply, and leaves one that changed a second later to a later read", async () => {
    // GitHub's times have whole seconds: of a reply sent at ten, 09:59:55 is the newest second that is read.
    const [settled, fresh] = ["2026-10-10T09:59:55Z", "2026-10-10T09:59:56Z"]
    const read = askOn([
      get(issueAt(1), found(issueRow(1, "2026-10-10T09:00:00Z", { updated_at: settled }))),
      REPOSITORY_REPLY,
      get(timeline(1), json(200, [])),
      get(commentAt(9001), found(commentRow(9001, settled))),
      get(reviewCommentAt(9101), found(reviewCommentRow(9101, settled)))
    ])
    // Neither the repository nor a timeline has a reply here: a request for either would end the read.
    const unread = askOn([
      get(issueAt(1), found(issueRow(1, "2026-10-10T09:00:00Z", { updated_at: fresh, body: PLANTED }))),
      get(commentAt(9001), found(commentRow(9001, fresh, { body: PLANTED }))),
      get(reviewCommentAt(9101), found(reviewCommentRow(9101, fresh, { body: PLANTED }))),
      // Changed in the second its reply was sent in, and after it: a second change of that second would be named as the first.
      get(commentAt(9002), found(commentRow(9002, "2026-10-10T10:00:00Z", { body: PLANTED }))),
      get(commentAt(9003), found(commentRow(9003, "2026-10-10T10:00:30Z", { body: PLANTED })))
    ])
    const comments = [9001, 9002, 9003].map((id) => commentRef("comments", id))
    const onDiff = [commentRef("review_comments", 9101)]
    // A reading that holds nothing but a failure an item, timed by the replies sent at ten.
    const unreadOf = (items: ItemRef[]): Reading => ({
      events: [],
      gone: [],
      failures: items.map(({ kind, objectId }) => ({ source: "github", kind, objectId, reason: "item_unread" })),
      at: "2026-10-10T10:00:00.000Z"
    })

    const stored = [
      await read.fetch(ISSUES, [item(1)]),
      await read.fetch(COMMENTS, comments.slice(0, 1)),
      await read.fetch(REVIEW_COMMENTS, onDiff)
    ]
    const setAside = [
      await unread.fetch(ISSUES, [item(1)]),
      await unread.fetch(COMMENTS, comments),
      await unread.fetch(REVIEW_COMMENTS, onDiff)
    ]

    expect(stored.map(told)).toEqual([
      ["person github:user:4101 @2026-10-10T09:59:55.000Z", "issue 7001#1"],
      ["person github:user:4102 @2026-10-10T09:59:55.000Z", "comment comment:9001"],
      ["person github:user:4101 @2026-10-10T09:59:55.000Z", "comment review_comment:9101"]
    ])
    expect(stored.map(({ failures }) => failures)).toEqual([[], [], []])
    // Each is asked for again later, as an item whose request nobody could read: by then its second is over.
    expect(setAside).toStrictEqual([unreadOf([item(1)]), unreadOf(comments), unreadOf(onDiff)])
    expect(askedOf(unread.platform)).toEqual([issueAt(1), commentAt(9001), commentAt(9002), commentAt(9003), reviewCommentAt(9101)])
    unread.platform.logger.assertNoContent([PLANTED])
  })

  test("judges how new an item is by its own reply alone, and only once that reply is of the item", async () => {
    const fresh = "2026-10-10T09:59:56Z"
    // The first reply of the call was sent half a minute after the second: the newest time of a call ages no item of it.
    const two = askOn([
      get(commentAt(9004), json(404, { message: "Not Found" }, sentAt("10:00:30"))),
      get(commentAt(9005), found(commentRow(9005, fresh)))
    ])
    const another = askOn([get(issueAt(12), found(issueRow(13, fresh)))])

    const reading = await two.fetch(COMMENTS, [commentRef("comments", 9004), commentRef("comments", 9005)])
    const misnamed = await another.fetch(ISSUES, [item(12)])

    expect(reading).toStrictEqual({
      events: [],
      gone: [{ objectId: "comment:9004", kind: "comment", how: "hidden" }],
      failures: [{ source: "github", kind: "comment", objectId: "comment:9005", reason: "item_unread" }],
      at: "2026-10-10T10:00:30.000Z"
    })
    // A reply of another item says nothing of the one asked for, however new that other is.
    expect(misnamed.failures).toEqual([{ source: "github", kind: "issue", objectId: "7001#12", reason: "schema_drift" }])
  })

  test("ends as schema_drift at headers.date for an item's reply with no date, and asks no date of a timeline's or the repository's", async () => {
    const undated: RecordedResponse[] = [
      json(404, { message: "Not Found" }),
      json(200, ISSUE_COMMENT),
      { status: 410 },
      { status: 301, headers: { location: `${API}/repositories/7002/issues/comments/9001` } },
      // A date in another form than servers send is none.
      json(200, ISSUE_COMMENT, { date: "2026-10-10T10:00:00Z" }),
      json(404, { message: "Not Found" }, { date: "soon" })
    ]

    const ends: unknown[] = []
    for (const response of undated) {
      ends.push(wordOf(await failureOf(askOn([get(commentAt(9001), response)]).fetch(COMMENTS, [commentRef("comments", 9001)]))))
    }
    // The repository's reply and the timeline's carry no date here, and the reading has the time of the item's own.
    const { fetch } = askOn([get(issueAt(1), found(ISSUE)), REPOSITORY_REPLY, get(timeline(1), json(200, []))])

    // A reading is timed by GitHub's clock and never by this Mac's: with no time of GitHub's there is none.
    expect(ends).toEqual(undated.map(() => "schema_drift at headers.date"))
    expect((await fetch(ISSUES, [item(1)])).at).toBe("2026-10-10T10:00:00.000Z")
    // A reply that is no JSON is no item's row: nothing can be said of the item, and the call ends.
    const noJson = askOn([get(issueAt(1), { status: 200, headers: sentAt("10:00:00"), body: "<html>a page</html>" })])
    expect(wordOf(await failureOf(noJson.fetch(ISSUES, [item(1)])))).toBe("schema_drift at (root)")
  })

  test("asks nothing for no items", async () => {
    const { platform, fetch } = askOn([])

    expect(await fetch(ISSUES, [])).toStrictEqual({ events: [], gone: [], failures: [], at: NO_TIME })
    expect(platform.http.requests).toEqual([])
  })

  test("asks in the order given, each request after the one before it has answered", async () => {
    const late = (response: RecordedResponse): RecordedResponse => ({ ...response, afterMs: 1_000 })
    const { platform, fetch } = askOn([
      get(issueAt(3), late(found(PULL_REQUEST))),
      REPOSITORY_REPLY,
      get(timeline(3), late(json(200, PULL_REQUEST_EVENTS))),
      get(issueAt(1), found(ISSUE)),
      get(timeline(1), json(200, []))
    ])

    const reading = fetch(ISSUES, [item(3, "pull_request"), item(1)])
    await turns(platform)
    const atOnce = askedOf(platform)
    platform.clock.advance(999)
    await turns(platform)
    const before = askedOf(platform)
    platform.clock.advance(1)
    await turns(platform)
    const between = askedOf(platform)
    platform.clock.advance(1_000)
    const read = await reading

    // A double that answers at once shows one order whether or not a request waited for the one before it: these two are late.
    expect([atOnce, before]).toEqual([[issueAt(3)], [issueAt(3)]])
    // The second item is not asked for while the first item's timeline has not answered.
    expect(between).toEqual([issueAt(3), REPOSITORY_PATH, timeline(3)])
    expect(askedOf(platform)).toEqual([issueAt(3), REPOSITORY_PATH, timeline(3), issueAt(1), timeline(1)])
    expect(told(read).filter((line) => !line.startsWith("person"))).toEqual(["pull_request 7001#3", "issue 7001#1"])
  })

  test("holds one version of an object, its newest, where two items of one call show the same person", async () => {
    const issue = issueEvents(REPOSITORY, ISSUE, { events: [], actor: null }, "poll")
    const pullRequest = issueEvents(REPOSITORY, PULL_REQUEST, { events: PULL_REQUEST_EVENTS, actor: MAYA }, "poll")
    const replies = [
      get(issueAt(1), found(ISSUE)),
      REPOSITORY_REPLY,
      get(timeline(1), json(200, [])),
      get(issueAt(3), found(PULL_REQUEST)),
      get(timeline(3), json(200, PULL_REQUEST_EVENTS))
    ]
    // Two comments of one second by one person, who is named anew when the second is read.
    const renamed = { ...THEO, login: "theo-brandt" }
    const [first, second] = [commentRow(9001, "2026-10-10T09:01:30Z"), commentRow(9005, "2026-10-10T09:01:30Z", { user: renamed })]
    const comments = askOn([get(commentAt(9001), found(first)), REPOSITORY_REPLY, get(commentAt(9005), found(second))])

    const olderFirst = await askOn(replies).fetch(ISSUES, [item(1), item(3, "pull_request")])
    const newerFirst = await askOn(replies).fetch(ISSUES, [item(3, "pull_request"), item(1)])
    const sameSecond = await comments.fetch(COMMENTS, [commentRef("comments", 9001), commentRef("comments", 9005)])

    // The issue shows Maya and Theo at 09:01:30, the pull request at 09:10:00. Ingest takes an event of a reading as the object
    // as it is now, so the older showing of each is left out, whichever item was asked for first.
    expect(told(olderFirst)).toEqual([
      "person github:user:4101 @2026-10-10T09:10:00.000Z",
      "person github:user:4102 @2026-10-10T09:10:00.000Z",
      "issue 7001#1",
      "pull_request 7001#3"
    ])
    expect(told(newerFirst)).toEqual([
      "person github:user:4102 @2026-10-10T09:10:00.000Z",
      "person github:user:4101 @2026-10-10T09:10:00.000Z",
      "pull_request 7001#3",
      "issue 7001#1"
    ])
    // Each event is one an item gave, whole: the newer person's from the pull request, each item's own from its row.
    expect(olderFirst.events).toEqual([pullRequest[1], pullRequest[0], issue[2], pullRequest[2]])
    expect(newerFirst.events).toEqual([pullRequest[0], pullRequest[1], pullRequest[2], issue[2]])
    // Of two versions of one moment the one read last stands: it is how GitHub names the person now.
    expect(told(sameSecond)).toEqual(["person github:user:4102 @2026-10-10T09:01:30.000Z", "comment comment:9001", "comment comment:9005"])
    expect(sameSecond.events[0]).toMatchObject({ payload: { displayName: "theo-brandt", handle: "theo-brandt" } })
  })

  test("ends as limited before the next item once a reply leaves less than half the budget", async () => {
    const two = [commentRef("comments", 9001), commentRef("comments", 9002)]
    const [first, second] = [commentRow(9001, "2026-10-10T09:01:30Z"), commentRow(9002, "2026-10-10T09:02:30Z")]
    const dated = sentAt("10:00:00")
    const low = askOn([
      get(commentAt(9001), json(200, first, { ...dated, ...left(2_499) })),
      get(REPOSITORY_PATH, json(200, REPOSITORY, left(2_498)))
    ])
    const half = askOn([
      get(commentAt(9001), json(200, first, { ...dated, ...left(2_500) })),
      get(REPOSITORY_PATH, json(200, REPOSITORY, left(2_500))),
      get(commentAt(9002), json(200, second, { ...dated, ...left(2_500) }))
    ])
    // One client through three calls: what the last reply of a call left is no word on the first request of the next.
    const again = askOn([
      get(commentAt(9001), json(200, first, { ...dated, ...left(2_499) })),
      get(REPOSITORY_PATH, json(200, REPOSITORY, left(2_498))),
      get(commentAt(9002), json(200, second, { ...dated, ...left(2_497) })),
      get(commentAt(9001), json(200, first, { ...dated, ...left(2_496) }))
    ])

    const limited = await failureOf(low.fetch(COMMENTS, two))
    const whole = await half.fetch(COMMENTS, two)
    const one = await again.fetch(COMMENTS, two.slice(0, 1))
    // An id that asks nothing is no request to hold back. The item after one is still the call's first, and one that
    // follows a reply under the floor is one failure more: the reading stands.
    const next = await again.fetch(COMMENTS, [item(12), ...two.slice(1), item(13)])
    const third = await failureOf(again.fetch(COMMENTS, two))

    // Half is the user's own tools': the call ends as GitHub's own limit would end it, and what it had read is not handed back.
    expect(limited).toBeInstanceOf(RateLimitedError)
    expect(limited).toMatchObject({ retryAt: Date.parse(HELD_UNTIL), resource: null })
    expect(askedOf(low.platform)).toEqual([commentAt(9001), REPOSITORY_PATH])
    expect(told(whole).filter((line) => line.startsWith("comment"))).toEqual(["comment comment:9001", "comment comment:9002"])
    // A call for one item is answered whatever is left.
    expect(told(one)).toEqual(["person github:user:4102 @2026-10-10T09:01:30.000Z", "comment comment:9001"])
    expect(next.events.at(-1)?.objectId).toBe("comment:9002")
    expect(next.failures).toEqual([
      { source: "github", kind: "issue", objectId: "7001#12", reason: "unknown_id" },
      { source: "github", kind: "issue", objectId: "7001#13", reason: "unknown_id" }
    ])
    expect(third).toMatchObject({ code: "rate_limited", retryAt: Date.parse(HELD_UNTIL) })
    expect(askedOf(again.platform)).toEqual([commentAt(9001), REPOSITORY_PATH, commentAt(9002), commentAt(9001)])
  })

  // A sweep asks by id for what a listing no longer names, so most of its replies store nothing: the floor holds after each.
  test.each<Unstored>([
    ["a deleted issue's 410", ISSUES, [item(5), item(6)], [[issueAt(5), underHalf({ status: 410 })]]],
    ["a hidden issue's 404", ISSUES, [item(5), item(6)], [[issueAt(5), underHalf({ status: 404 })]]],
    [
      "a transferred issue's 301",
      ISSUES,
      [item(5), item(6)],
      [[issueAt(5), underHalf({ status: 301, headers: { location: `${API}/repositories/7002/issues/5` } })]]
    ],
    ["a status nobody reads", ISSUES, [item(5), item(6)], [[issueAt(5), underHalf({ status: 422 })]]],
    ["a reply of another issue", ISSUES, [item(5), item(6)], [[issueAt(5), underHalf(json(200, issueRow(7, "2026-10-10T09:05:00Z")))]]],
    [
      "a row that does not fit",
      ISSUES,
      [item(5), item(6)],
      [[issueAt(5), underHalf(json(200, { ...issueRow(5, "2026-10-10T09:05:00Z"), title: 7 }))]]
    ],
    [
      // The item's own reply and the repository's leave half: the last reply is the one that counts, whatever it answered.
      "a timeline that is gone",
      ISSUES,
      [item(5), item(6)],
      [
        [issueAt(5), json(200, issueRow(5, "2026-10-10T09:05:00Z"), { ...sentAt("10:00:00"), ...left(2_500) })],
        [REPOSITORY_PATH, json(200, REPOSITORY, left(2_500))],
        [timeline(5), json(404, { message: "Not Found" }, left(2_499))]
      ]
    ],
    [
      "a bot's comment",
      COMMENTS,
      [commentRef("comments", 9001), commentRef("comments", 9002)],
      [[commentAt(9001), underHalf(json(200, commentRow(9001, "2026-10-10T09:05:00Z", { user: TIDY_BOT })))]]
    ],
    [
      "the 404 of a hidden comment on a diff",
      REVIEW_COMMENTS,
      [commentRef("review_comments", 9101), commentRef("review_comments", 9102)],
      [[reviewCommentAt(9101), underHalf({ status: 404 })]]
    ]
  ])(
    "ends as limited before the next item also where the reply that leaves less than half stores nothing: %s",
    async (_label, place, items, answers) => {
      const { platform, fetch } = askOn(answers.map(([path, response]) => get(path, response)))

      const limited = await failureOf(fetch(place, items))

      expect(limited).toBeInstanceOf(RateLimitedError)
      expect(limited).toMatchObject({ retryAt: Date.parse(HELD_UNTIL), resource: null })
      // The second item is not asked for.
      expect(askedOf(platform)).toEqual(answers.map(([path]) => path))
    }
  )

  test("ends as limited before a later item as before the second: once the fourth's reply leaves less than half, the fifth is not asked for", async () => {
    // What a sweep asks for is mostly gone or cannot be read. Half is left by every reply but the last.
    const atHalf = { ...sentAt("10:00:00"), ...left(2_500) }
    const { platform, fetch } = askOn([
      get(issueAt(5), { status: 410, headers: atHalf }),
      get(issueAt(6), { status: 422, headers: atHalf }),
      get(issueAt(7), { status: 410, headers: atHalf }),
      get(issueAt(8), underHalf({ status: 422 }))
    ])

    const limited = await failureOf(fetch(ISSUES, [item(5), item(6), item(7), item(8), item(9)]))

    expect(limited).toBeInstanceOf(RateLimitedError)
    expect(limited).toMatchObject({ retryAt: Date.parse(HELD_UNTIL), resource: null })
    expect(askedOf(platform)).toEqual([5, 6, 7, 8].map(issueAt))
  })

  test("hands its signal to every request of a read by id", async () => {
    const reason = new Error("the account was removed")
    const replies: Array<[string, RecordedResponse]> = [
      [issueAt(1), found(ISSUE)],
      [REPOSITORY_PATH, json(200, REPOSITORY)],
      [timeline(1), json(200, [])],
      [issueAt(5), found(issueRow(5, "2026-10-10T09:03:00Z"))],
      [timeline(5), json(200, [])]
    ]

    const ends: unknown[] = []
    const asked: string[][] = []
    // Each call finds one reply more on its way than the one before it, and is called off while that reply has not come.
    for (const [late] of replies) {
      const { platform, fetch } = askOn(
        replies.map(([path, response]) => get(path, path === late ? { ...response, afterMs: 1_000 } : response))
      )
      const read = new AbortController()
      const reading = failureOf(fetch(ISSUES, [item(1), item(5)], read.signal))
      for (let waited = 0; waited < replies.length; waited++) await turns(platform)
      read.abort(reason)
      ends.push(await reading)
      asked.push(askedOf(platform))
    }

    expect(ends).toEqual(replies.map(() => reason))
    expect(asked).toEqual(replies.map((_, index) => replies.slice(0, index + 1).map(([path]) => path)))
  })
})

describe("the listing of what a GitHub stream holds", () => {
  test("names each issue and pull request of a list by its kind", async () => {
    const byBot = { ...PULL_REQUEST, number: 2, user: TIDY_BOT }
    // A row is read for what names it and no more: one a sync could not read is listed all the same.
    const rows = [ISSUE, byBot, PULL_REQUEST, { number: 4, title: 7 }, { number: 5, pull_request: null }]
    const { platform, list } = askOn([get(ISSUES_LISTING, json(200, rows))])

    const pages = await list(ISSUES)

    // What a bot opened is stored and so is listed, and a pull request is told by the member itself, whatever it holds.
    expect(pages).toStrictEqual([
      {
        ids: [
          { objectId: "7001#1", kind: "issue" },
          { objectId: "7001#2", kind: "pull_request" },
          { objectId: "7001#3", kind: "pull_request" },
          { objectId: "7001#4", kind: "issue" },
          { objectId: "7001#5", kind: "pull_request" }
        ],
        cursor: { v: 1, next: null }
      }
    ])
    expect(askedOf(platform)).toEqual([ISSUES_LISTING])
    // A list that holds nothing is one page that names nothing.
    expect(await askOn([get(COMMENTS_LISTING, json(200, []))]).list(COMMENTS)).toStrictEqual([{ ids: [], cursor: { v: 1, next: null } }])
  })

  test("follows the list page by page and gives each page the rest of the next one's address as its cursor, and none after the last", async () => {
    const second = `${ISSUES_LISTING}&after=Y3Vyc29yOjI&page=2`
    const third = `${ISSUES_LISTING}&after=Y3Vyc29yOjQ&page=3`
    const row = (number: number): unknown => issueRow(number, "2026-10-10T09:00:00Z")
    const { platform, list } = askOn([
      get(ISSUES_LISTING, json(200, [row(1), row(2)], nextPage(second))),
      get(second, json(200, [row(3), row(4)], nextPage(third))),
      get(third, json(200, [row(5)]))
    ])

    const pages = await list(ISSUES)

    expect(pages.map(({ ids, cursor }) => [ids.map(({ objectId }) => objectId), cursor])).toEqual([
      [["7001#1", "7001#2"], { v: 1, next: second }],
      [["7001#3", "7001#4"], { v: 1, next: third }],
      [["7001#5"], { v: 1, next: null }]
    ])
    expect(askedOf(platform)).toEqual([ISSUES_LISTING, second, third])
  })

  test("goes on from a page's cursor, and yields nothing from the last page's", async () => {
    const second = `${COMMENTS_LISTING}&page=2`
    const { platform, list } = askOn([get(second, json(200, [commentRow(9003, "2026-10-10T09:11:30Z")]))])
    const done = askOn([])

    const rest = await list(COMMENTS, { v: 1, next: second })
    const nothing = await done.list(COMMENTS, { v: 1, next: null })

    // The page whose cursor it was handed is not asked for again: a listing goes on after it.
    expect(rest).toStrictEqual([{ ids: [{ objectId: "comment:9003", kind: "comment" }], cursor: { v: 1, next: null } }])
    expect(askedOf(platform)).toEqual([second])
    // After the last page there is none, and GitHub is not asked for one.
    expect(nothing).toEqual([])
    expect(done.platform.http.requests).toEqual([])
  })

  test("starts over from a cursor that leads to another stream's list, and from one it cannot read", async () => {
    const notOurs: Cursor[] = [
      // The list of another stream of the repository, of another repository, and of one whose id only begins as this one's.
      { v: 1, next: `${COMMENTS_LISTING}&page=2` },
      { v: 1, next: "/repositories/7002/issues?state=all&sort=created&direction=asc&per_page=100&page=2" },
      { v: 1, next: "/repositories/70010/issues?state=all&sort=created&direction=asc&per_page=100&page=2" },
      { v: 1, next: "/repositories/7001/issues" },
      { v: 1, next: "/user/repos?per_page=100" },
      { v: 1, next: `https://elsewhere.example${ISSUES_LISTING}&page=2` },
      { v: 1, next: "" },
      { v: 2, next: `${ISSUES_LISTING}&page=2` },
      { v: 1, next: `${ISSUES_LISTING}&page=2`, more: true },
      { v: 1 },
      "a cursor no connector wrote",
      // A sync's cursor is none of a listing's.
      { v: 1, from: "2026-10-10T09:16:00Z", seen: [81006], etag: null, caughtUp: true }
    ]

    const asked: string[][] = []
    for (const cursor of notOurs) {
      const { platform, list } = askOn([get(ISSUES_LISTING, json(200, [ISSUE]))])
      await list(ISSUES, cursor)
      asked.push(askedOf(platform))
    }
    // The comments' own stream takes the cursor the issues' stream would not, and refuses the issues' in its turn.
    const comments = askOn([get(`${COMMENTS_LISTING}&page=2`, json(200, [])), get(COMMENTS_LISTING, json(200, []))])
    await comments.list(COMMENTS, { v: 1, next: `${COMMENTS_LISTING}&page=2` })
    await comments.list(COMMENTS, { v: 1, next: `${ISSUES_LISTING}&page=2` })

    // Starting over is always safe: a listing that went on in another list would name that list's objects as this stream's.
    expect(asked).toEqual(notOurs.map(() => [ISSUES_LISTING]))
    expect(askedOf(comments.platform)).toEqual([`${COMMENTS_LISTING}&page=2`, COMMENTS_LISTING])
  })

  test("leaves a bot's comment out, of either list", async () => {
    const at = "2026-10-10T09:02:30Z"
    const { list } = askOn([
      get(
        COMMENTS_LISTING,
        json(200, [
          commentRow(9001, at),
          commentRow(9002, at, { user: TIDY_BOT }),
          commentRow(9003, at, { user: null }),
          commentRow(9004, at, { user: REVIEW_HELPER })
        ])
      ),
      get(REVIEW_COMMENTS_LISTING, json(200, [reviewCommentRow(9101, at), reviewCommentRow(9102, at, { user: REVIEW_HELPER })]))
    ])

    const pages = [...(await list(COMMENTS)), ...(await list(REVIEW_COMMENTS))]

    // A sync stores nothing of what a bot wrote, so a listing that named it would name what the log never held. A comment whose
    // author GitHub no longer shows is stored, and is listed.
    expect(pages.map(({ ids }) => ids)).toStrictEqual([
      [
        { objectId: "comment:9001", kind: "comment" },
        { objectId: "comment:9003", kind: "comment" }
      ],
      [{ objectId: "review_comment:9101", kind: "comment" }]
    ])
  })

  test("lists the whole stream, whatever the account's since", async () => {
    const lists: Array<[Place, string]> = [
      [ISSUES, ISSUES_LISTING],
      [COMMENTS, COMMENTS_LISTING],
      [REVIEW_COMMENTS, REVIEW_COMMENTS_LISTING]
    ]

    const asked: string[][] = []
    for (const [place, listing] of lists) {
      const platform = platformOn([get(listing, json(200, []))])
      // The seams a sync is handed name the account's `since`: a listing handed the same reads none of it.
      const seams = { client: clientOf(platform), since: "2026-06-01T00:00:00Z" }
      for await (const page of listIds(seams, place, null, NEVER)) expect(page.ids).toEqual([])
      asked.push(askedOf(platform))
    }

    // A stored object the listing left out would look missing: every row of the list is asked for, oldest first by creation.
    expect(asked).toEqual(lists.map(([, listing]) => [listing]))
  })

  test("asks pages of the size it is handed", async () => {
    const small = "/repositories/7001/pulls/comments?sort=created&direction=asc&per_page=3"
    const second = `${small}&page=2`
    const { platform, list } = askOn([get(small, json(200, [REVIEW_COMMENT], nextPage(second))), get(second, json(200, []))], 3)

    await list(REVIEW_COMMENTS)

    expect(askedOf(platform)).toEqual([small, second])
  })

  test("fails a page that holds a row it cannot read, at that row's place", async () => {
    const second = `${ISSUES_LISTING}&after=Y3Vyc29yOjE&page=2`
    const pages: Array<[Place, string, unknown]> = [
      [ISSUES, ISSUES_LISTING, [{ title: PLANTED }]],
      [ISSUES, ISSUES_LISTING, [ISSUE, { ...ISSUE, number: "2" }]],
      [ISSUES, ISSUES_LISTING, [ISSUE, PULL_REQUEST, PLANTED]],
      // A number that no issue has names none.
      [ISSUES, ISSUES_LISTING, [{ ...ISSUE, number: 0 }]],
      [ISSUES, ISSUES_LISTING, [{ ...ISSUE, number: 1.5 }]],
      [COMMENTS, COMMENTS_LISTING, [{ user: MAYA, body: PLANTED }]],
      [COMMENTS, COMMENTS_LISTING, [{ ...ISSUE_COMMENT, id: -9001 }]],
      [REVIEW_COMMENTS, REVIEW_COMMENTS_LISTING, [{ ...REVIEW_COMMENT, id: 9101.5 }]],
      // A comment that does not say who wrote it may be a bot's: whether it is stored cannot be told.
      [COMMENTS, COMMENTS_LISTING, [ISSUE_COMMENT, { id: 9002, body: PLANTED }]],
      [REVIEW_COMMENTS, REVIEW_COMMENTS_LISTING, [{ ...REVIEW_COMMENT, user: { login: "mokafor" } }]],
      [ISSUES, ISSUES_LISTING, { message: PLANTED }],
      [COMMENTS, COMMENTS_LISTING, null]
    ]

    const ends: unknown[] = []
    for (const [place, listing, body] of pages) ends.push(await askOn([get(listing, json(200, body))]).cut(place))
    const later = askOn([get(ISSUES_LISTING, json(200, [ISSUE], nextPage(second))), get(second, json(200, [{ title: PLANTED }]))])

    // A listing that named less than its page holds would make what it left out look missing: nothing of such a page is named.
    expect(ends).toEqual(
      ["0.number", "1.number", "2", "0.number", "0.number", "0.id", "0.id", "0.id", "1.user", "0.user.id", "(root)", "(root)"].map(
        (path) => ({
          pages: [],
          ended: `schema_drift at ${path}`
        })
      )
    )
    // The page before it stands, with the cursor a listing goes on from.
    expect(await later.cut(ISSUES)).toEqual({
      pages: [{ ids: [{ objectId: "7001#1", kind: "issue" }], cursor: { v: 1, next: second } }],
      ended: "schema_drift at 0.number"
    })
    later.platform.logger.assertNoContent([PLANTED])
  })

  test("ends as stream_gone when the list is not there", async () => {
    const gone: RecordedResponse[] = [
      json(404, { message: "Not Found" }),
      { status: 301, headers: { location: `${API}/repositories/7002/issues` } },
      { status: 410 }
    ]
    const second = `${ISSUES_LISTING}&after=Y3Vyc29yOjE&page=2`

    const ends: unknown[] = []
    for (const response of gone) {
      const atOnce = await askOn([get(ISSUES_LISTING, response)]).cut(ISSUES)
      const later = await askOn([get(ISSUES_LISTING, json(200, [ISSUE], nextPage(second))), get(second, response)]).cut(ISSUES)
      ends.push([atOnce.pages.length, atOnce.ended, later.pages.length, later.ended])
    }

    expect(ends).toEqual(gone.map(() => [0, "stream_gone", 1, "stream_gone"]))
    // Any other status nobody reads is a reply that does not fit, an address GitHub no longer takes among them.
    expect((await askOn([get(ISSUES_LISTING, { status: 422 })]).cut(ISSUES)).ended).toBe("schema_drift at status")
    expect((await askOn([get(ISSUES_LISTING, { status: 304 })]).cut(ISSUES)).ended).toBe("schema_drift at status")
  })

  test("ends as limited before a further page once a reply leaves less than half the budget, and keeps the page it yielded", async () => {
    const second = `${COMMENTS_LISTING}&page=2`
    const [first, last] = [commentRow(9001, "2026-10-10T09:01:30Z"), commentRow(9002, "2026-10-10T09:02:30Z")]
    const low = askOn([get(COMMENTS_LISTING, json(200, [first], { ...nextPage(second), ...left(2_499) }))])
    const half = askOn([
      get(COMMENTS_LISTING, json(200, [first], { ...nextPage(second), ...left(2_500) })),
      get(second, json(200, [last], left(2_499)))
    ])
    // One client through two listings: what the last reply of one left is no word on the first page of the next.
    const again = askOn([
      get(COMMENTS_LISTING, json(200, [first], { ...nextPage(second), ...left(2_499) })),
      get(second, json(200, [last], left(2_498)))
    ])

    const held = await low.cut(COMMENTS)
    const whole = await half.cut(COMMENTS)
    const stopped = await failureOf(again.list(COMMENTS))
    const resumed = await again.cut(COMMENTS, { v: 1, next: second })

    // The page that came stands with its cursor: a sweep goes on from there once the budget is whole again.
    expect(held).toEqual({
      pages: [{ ids: [{ objectId: "comment:9001", kind: "comment" }], cursor: { v: 1, next: second } }],
      ended: "rate_limited"
    })
    expect(askedOf(low.platform)).toEqual([COMMENTS_LISTING])
    // The list's last page may leave what it will: no page follows it.
    expect([whole.pages.length, whole.ended]).toEqual([2, undefined])
    expect(stopped).toBeInstanceOf(RateLimitedError)
    expect(stopped).toMatchObject({ retryAt: Date.parse(HELD_UNTIL), resource: null })
    expect(resumed).toEqual({
      pages: [{ ids: [{ objectId: "comment:9002", kind: "comment" }], cursor: { v: 1, next: null } }],
      ended: undefined
    })
    expect(askedOf(again.platform)).toEqual([COMMENTS_LISTING, second])
  })

  test.each<[string, Place, string, unknown[], ItemRef[]]>([
    ["of the issues", ISSUES, ISSUES_LISTING, [ISSUE], [{ objectId: "7001#1", kind: "issue" }]],
    [
      "of the comments on diffs",
      REVIEW_COMMENTS,
      REVIEW_COMMENTS_LISTING,
      [REVIEW_COMMENT],
      [{ objectId: "review_comment:9101", kind: "comment" }]
    ],
    // A bot's comment is not listed: the page has cost its request all the same.
    ["behind a page that names nothing", COMMENTS, COMMENTS_LISTING, [commentRow(9001, "2026-10-10T09:01:30Z", { user: TIDY_BOT })], []]
  ])("ends as limited before a further page also %s", async (_label, place, listing, rows, ids) => {
    const second = `${listing}&page=2`
    const { platform, cut } = askOn([get(listing, json(200, rows, { ...nextPage(second), ...left(2_499) }))])

    const held = await cut(place)

    expect(held).toStrictEqual({ pages: [{ ids, cursor: { v: 1, next: second } }], ended: "rate_limited" })
    expect(askedOf(platform)).toEqual([listing])
  })

  test("ends as limited before a further page also where it goes on from a cursor, and behind a later page of its call", async () => {
    const [second, third, fourth] = [`${COMMENTS_LISTING}&page=2`, `${COMMENTS_LISTING}&page=3`, `${COMMENTS_LISTING}&page=4`]
    // A sweep that goes on after a hold: the page it goes on at leaves half, and the one behind it leaves less.
    const { platform, cut } = askOn([
      get(second, json(200, [commentRow(9002, "2026-10-10T09:02:30Z")], { ...nextPage(third), ...left(2_500) })),
      get(third, json(200, [commentRow(9003, "2026-10-10T09:03:30Z")], { ...nextPage(fourth), ...left(2_499) })),
      get(fourth, json(200, [commentRow(9004, "2026-10-10T09:04:30Z")], left(2_498)))
    ])

    const held = await cut(COMMENTS, { v: 1, next: second })

    expect(held).toStrictEqual({
      pages: [
        { ids: [{ objectId: "comment:9002", kind: "comment" }], cursor: { v: 1, next: third } },
        { ids: [{ objectId: "comment:9003", kind: "comment" }], cursor: { v: 1, next: fourth } }
      ],
      ended: "rate_limited"
    })
    expect(askedOf(platform)).toEqual([second, third])
  })

  test("hands its signal to every request of a listing", async () => {
    const reason = new Error("the account was removed")
    const second = `${ISSUES_LISTING}&after=Y3Vyc29yOjE&page=2`
    const replies: Array<[string, RecordedResponse]> = [
      [ISSUES_LISTING, json(200, [ISSUE], nextPage(second))],
      [second, json(200, [PULL_REQUEST])]
    ]

    const ends: unknown[] = []
    for (const [late] of replies) {
      const { platform, cut } = askOn(
        replies.map(([path, response]) => get(path, path === late ? { ...response, afterMs: 1_000 } : response))
      )
      const listing = new AbortController()
      const pages = cut(ISSUES, null, listing.signal)
      for (let waited = 0; waited < replies.length; waited++) await turns(platform)
      listing.abort(reason)
      ends.push([(await pages).pages.length, (await pages).ended, askedOf(platform).length])
    }

    expect(ends).toEqual([
      [0, reason, 1],
      [1, reason, 2]
    ])
  })
})
