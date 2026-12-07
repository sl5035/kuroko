import { describe, expect, test } from "vitest"
import type { ItemFailure } from "../../../src/connectors/contract"
import { issueCommentEvents, issueEvents, reviewCommentEvents } from "../../../src/connectors/github/mapping"
import { createRowReader, labelsOf, type RowRead, type RowReader } from "../../../src/connectors/github/rows"
import type { GithubIssue, GithubUser, TimelineEvent } from "../../../src/connectors/github/schemas"
import type { Place } from "../../../src/connectors/github/streams"
import type { RecordedExchange, RecordedResponse, TestPlatform } from "../../../src/testing/index"
import {
  API,
  askedOf,
  clientOf,
  failureOf,
  get,
  json,
  NEVER,
  platformOn,
  REPOSITORY_PATH,
  REPOSITORY_REPLY,
  timeline,
  turns,
  wordOf
} from "./scripted"
import {
  ISSUE,
  ISSUE_COMMENT,
  MAYA,
  PULL_REQUEST,
  PULL_REQUEST_EVENTS,
  REPOSITORY,
  REVIEW,
  REVIEW_COMMENT,
  REVIEW_HELPER,
  THEO,
  TIDY_BOT
} from "./support"

const ISSUES: Place = { repositoryId: "7001", feed: "issues" }
const COMMENTS: Place = { repositoryId: "7001", feed: "comments" }
const REVIEW_COMMENTS: Place = { repositoryId: "7001", feed: "review_comments" }
/** A made-up text, put where GitHub holds what somebody wrote: nothing of it may reach a log. */
const PLANTED = "sorrel-anchor drifts by night"
/** The second the issue's version is of: its `updated_at`. */
const VERSION = ISSUE.updated_at

/** The two things the issue's timeline holds before its version's second: a label, and Theo assigned by Maya. */
const LABELED = { event: "labeled", created_at: "2026-10-10T09:00:30Z", actor: MAYA, label: { name: "bug" } } satisfies TimelineEvent
const ASSIGNED = { event: "assigned", created_at: "2026-10-10T09:01:00Z", actor: MAYA, assignee: THEO } satisfies TimelineEvent
/** A second issue, which nobody touched since it was opened. */
const UNTOUCHED: GithubIssue = {
  id: 81005,
  number: 5,
  html_url: "https://github.example/tallybrook/ledger-service/issues/5",
  title: "Document the ledger's retry policy",
  body: null,
  state: "open",
  user: THEO,
  labels: [],
  created_at: "2026-10-10T09:03:00Z",
  updated_at: "2026-10-10T09:03:00Z"
}
/** A pull request a bot opened and nobody merged. */
const BOT_PULL_REQUEST: GithubIssue = {
  ...PULL_REQUEST,
  id: 81002,
  number: 2,
  html_url: "https://github.example/tallybrook/ledger-service/pull/2",
  title: "Bump the ledger client",
  state: "open",
  user: TIDY_BOT,
  pull_request: { merged_at: null },
  created_at: "2026-10-10T09:02:00Z",
  updated_at: "2026-10-10T09:02:40Z"
}

/** A comment as a timeline holds one: GitHub names whoever wrote it twice, and gives it the second it was made in. */
function commented(user: GithubUser, at: string): object {
  return { event: "commented", id: 9001, actor: user, user, created_at: at, updated_at: at, body: PLANTED }
}

/** An event the connector reads nothing of but who it names and when: a mention, a subscription, a card on a project's board. */
function other(event: string, actor: GithubUser | null, at: string): object {
  return { event, actor, created_at: at, note: PLANTED }
}

/** A row reader on a platform that plays `recordings` back, with that platform, to see what was asked and what was logged. */
function readerOn(recordings: RecordedExchange[]): { rows: RowReader; platform: TestPlatform } {
  const platform = platformOn(recordings)
  return { rows: createRowReader(clientOf(platform), platform.logger), platform }
}

/** What reading an item comes to when its timeline is one page that holds `entries`, on a reader that knows no repository yet. */
async function readWith(issue: GithubIssue, entries: unknown[]): Promise<RowRead> {
  const { rows } = readerOn([REPOSITORY_REPLY, get(timeline(issue.number), json(200, entries))])
  return rows.read(ISSUES, issue, "backfill", NEVER)
}

/** Who a read names as having made the item's version: the `actorRef` of the item's own event, which comes last. */
function actorOf(read: RowRead): string | null | undefined {
  return read.events.at(-1)?.actorRef
}

/** A row that could not be read, as the one failure it is: nothing stored, and so many requests made. */
function failed(kind: string, objectId: string, reason: string, requests = 0): RowRead {
  const failure: ItemFailure = { source: "github", kind, objectId, reason }
  return { events: [], failures: [failure], requests }
}

/** What reading the issue ends as when the repository, or else the issue's timeline, is answered with `response`: a failure in a word. */
async function endOf(path: string, response: RecordedResponse): Promise<unknown> {
  const before = path === REPOSITORY_PATH ? [] : [REPOSITORY_REPLY]
  const { rows } = readerOn([...before, get(path, response)])
  return wordOf(await failureOf(rows.read(ISSUES, ISSUE, "backfill", NEVER)))
}

describe("the reading of one row of a GitHub list", () => {
  test("asks for the repository once for two rows, and counts the requests each row took", async () => {
    const elsewhere = "/repositories/7002/issues/5/timeline?per_page=100"
    const { rows, platform } = readerOn([
      REPOSITORY_REPLY,
      get(timeline(1), json(200, [LABELED, ASSIGNED])),
      get(timeline(3), json(200, PULL_REQUEST_EVENTS)),
      get("/repositories/7002", json(200, { id: 7002, full_name: "tallybrook/billing-web", private: false })),
      get(elsewhere, json(200, []))
    ])

    const first = await rows.read(ISSUES, ISSUE, "backfill", NEVER)
    const second = await rows.read(ISSUES, PULL_REQUEST, "backfill", NEVER)
    const comments = [
      await rows.read(COMMENTS, ISSUE_COMMENT, "backfill", NEVER),
      await rows.read(REVIEW_COMMENTS, REVIEW_COMMENT, "backfill", NEVER)
    ]
    const others = [
      await rows.read({ repositoryId: "7002", feed: "comments" }, ISSUE_COMMENT, "backfill", NEVER),
      await rows.read({ repositoryId: "7002", feed: "issues" }, UNTOUCHED, "backfill", NEVER),
      await rows.read({ repositoryId: "7002", feed: "review_comments" }, REVIEW_COMMENT, "backfill", NEVER)
    ]

    // The repository and the timeline, then the timeline alone: one request for each changed item from then on.
    expect([first.requests, second.requests]).toEqual([2, 1])
    // A comment costs nothing more once its repository was read, in whichever of the three lists that was.
    expect(comments.map((read) => read.requests)).toEqual([0, 0])
    // Each repository is asked for by its own id and is kept by it, and what a row is stored under is its stream's own.
    expect(others.map((read) => read.requests)).toEqual([1, 1, 0])
    expect(askedOf(platform)).toEqual([REPOSITORY_PATH, timeline(1), timeline(3), "/repositories/7002", elsewhere])
    expect(others.map((read) => read.events.at(-1))).toMatchObject([
      { objectId: "comment:9001", visibility: "public", payload: { parentId: "7002#1" } },
      { objectId: "7002#5", visibility: "public", payload: { containerId: "tallybrook/billing-web" } },
      { objectId: "review_comment:9101", visibility: "public", payload: { parentId: "7002#3" } }
    ])
  })

  test("asks for no timeline before the repository has answered", async () => {
    const { rows, platform } = readerOn([
      get(REPOSITORY_PATH, { ...json(200, REPOSITORY), afterMs: 1_000 }),
      get(timeline(1), json(200, [LABELED, ASSIGNED]))
    ])

    const reading = rows.read(ISSUES, ISSUE, "backfill", NEVER)
    await turns(platform)
    const atOnce = askedOf(platform)
    platform.clock.advance(999)
    await turns(platform)
    const before = askedOf(platform)
    platform.clock.advance(1)
    const read = await reading

    // A double that answers at once shows one order whether or not a request waited for the one before it: this one is late.
    expect([atOnce, before]).toEqual([[REPOSITORY_PATH], [REPOSITORY_PATH]])
    expect(askedOf(platform)).toEqual([REPOSITORY_PATH, timeline(1)])
    expect(read.requests).toBe(2)
  })

  test("reads an item as the events its mapping gives of the row, the repository and the timeline, marked as it is told", async () => {
    const entries = [LABELED, ASSIGNED, commented(THEO, VERSION)]

    const backfilled = await readWith(ISSUE, entries)
    const polled = await readerOn([REPOSITORY_REPLY, get(timeline(1), json(200, entries))]).rows.read(ISSUES, ISSUE, "poll", NEVER)

    expect(backfilled).toEqual({
      events: issueEvents(REPOSITORY, ISSUE, { events: [LABELED, ASSIGNED], actor: THEO }, "backfill"),
      failures: [],
      requests: 2
    })
    expect(polled).toEqual({
      events: issueEvents(REPOSITORY, ISSUE, { events: [LABELED, ASSIGNED], actor: THEO }, "poll"),
      failures: [],
      requests: 2
    })
    // The two people the issue shows come first, then the issue: named by its repository's id, with the history its timeline gave.
    expect(backfilled.events.map((event) => [event.kind, event.objectId, event.via])).toEqual([
      ["person", "github:user:4101", "backfill"],
      ["person", "github:user:4102", "backfill"],
      ["issue", "7001#1", "backfill"]
    ])
    expect(backfilled.events.at(-1)).toMatchObject({
      visibility: "private",
      actorRef: "github:user:4102",
      payload: { containerId: "tallybrook/ledger-service", changes: [{ field: "label" }, { field: "assignee" }] }
    })
  })

  test("reads a timeline of two pages by the link the first gave", async () => {
    const second = `${timeline(3)}&page=2`
    const link = `<${API}${second}>; rel="next", <${API}${second}>; rel="last"`
    const { rows, platform } = readerOn([
      REPOSITORY_REPLY,
      get(timeline(3), json(200, PULL_REQUEST_EVENTS.slice(0, 3), { link })),
      get(second, json(200, PULL_REQUEST_EVENTS.slice(3)))
    ])

    const read = await rows.read(ISSUES, PULL_REQUEST, "poll", NEVER)

    expect(askedOf(platform)).toEqual([REPOSITORY_PATH, timeline(3), second])
    // The history is whole and in the timeline's order, and whoever merged, on the second page, made the version.
    expect(read).toEqual({
      events: issueEvents(REPOSITORY, PULL_REQUEST, { events: PULL_REQUEST_EVENTS, actor: MAYA }, "poll"),
      failures: [],
      requests: 3
    })
    expect(read.events.at(-1)).toMatchObject({
      objectId: "7001#3",
      actorRef: "github:user:4101",
      payload: { changes: [{ field: "status" }, { field: "reviewer" }, { field: "review" }, { field: "status", to: "merged" }] }
    })
  })

  test("asks for no timeline of a pull request a bot opened, and stores it with no history", async () => {
    // The second bot's login does not say what it is: GitHub's type does.
    const quiet: GithubIssue = { ...BOT_PULL_REQUEST, id: 81007, number: 7, user: REVIEW_HELPER }
    // No timeline is recorded here: a request for one would end the read.
    const { rows, platform } = readerOn([REPOSITORY_REPLY])

    const read = await rows.read(ISSUES, BOT_PULL_REQUEST, "backfill", NEVER)
    const next = await rows.read(ISSUES, quiet, "poll", NEVER)

    expect(read).toEqual({ events: issueEvents(REPOSITORY, BOT_PULL_REQUEST, null, "backfill"), failures: [], requests: 1 })
    expect(next).toEqual({ events: issueEvents(REPOSITORY, quiet, null, "poll"), failures: [], requests: 0 })
    expect(askedOf(platform)).toEqual([REPOSITORY_PATH])
    // It is stored as it is now, under the bot that opened it, and nobody is named as having made the version.
    expect(read.events.map((event) => [event.kind, event.objectId])).toEqual([
      ["person", "github:user:4900"],
      ["pull_request", "7001#2"]
    ])
    expect(read.events.at(-1)).toMatchObject({
      actorRef: null,
      payload: { fields: { status: "open" }, changes: [], statusCategory: "started" }
    })
  })

  test("asks for the timeline of an issue a bot opened", async () => {
    const byBot: GithubIssue = { ...ISSUE, user: TIDY_BOT }
    // What only passes through a bot's hands is read as well: a pull request a person opened and a bot is assigned to,
    // and one whose author GitHub no longer shows.
    const assignedToBot: GithubIssue = { ...PULL_REQUEST, assignees: [TIDY_BOT] }
    const byNobody: GithubIssue = { ...PULL_REQUEST, id: 81008, number: 8, user: null }
    const { rows, platform } = readerOn([
      REPOSITORY_REPLY,
      get(timeline(1), json(200, [LABELED, ASSIGNED])),
      get(timeline(3), json(200, PULL_REQUEST_EVENTS)),
      get(timeline(8), json(200, PULL_REQUEST_EVENTS))
    ])

    const read = await rows.read(ISSUES, byBot, "backfill", NEVER)
    const others = [await rows.read(ISSUES, assignedToBot, "backfill", NEVER), await rows.read(ISSUES, byNobody, "backfill", NEVER)]

    const merged = { events: PULL_REQUEST_EVENTS, actor: MAYA }
    expect(read).toEqual({
      events: issueEvents(REPOSITORY, byBot, { events: [LABELED, ASSIGNED], actor: null }, "backfill"),
      failures: [],
      requests: 2
    })
    expect(others).toEqual([
      { events: issueEvents(REPOSITORY, assignedToBot, merged, "backfill"), failures: [], requests: 1 },
      { events: issueEvents(REPOSITORY, byNobody, merged, "backfill"), failures: [], requests: 1 }
    ])
    expect(askedOf(platform)).toEqual([REPOSITORY_PATH, timeline(1), timeline(3), timeline(8)])
  })

  test("passes over an event it does not know without a word, and counts a known one it cannot read in a log record that holds no content", async () => {
    // Three events of names it reads, each in a shape it cannot: a label that is no text, a time that is none, a review never submitted.
    const unreadable = [
      { event: "labeled", created_at: "2026-10-10T09:00:40Z", actor: MAYA, label: { name: 7, description: PLANTED } },
      { event: "renamed", created_at: "soon", actor: MAYA, rename: { from: PLANTED, to: PLANTED } },
      { event: "reviewed", user: MAYA, state: "approved", body: PLANTED }
    ]
    // What it reads nothing of: events of other names, and entries that are no event at all.
    const unknown = [
      other("added_to_project_v2", MAYA, "2026-10-10T09:00:50Z"),
      other("cross-referenced", THEO, "2026-10-10T09:00:55Z"),
      commented(THEO, "2026-10-10T09:00:58Z"),
      { event: "committed", sha: "0f3e1d", message: PLANTED },
      { event: 7, created_at: "2026-10-10T09:00:56Z", actor: MAYA },
      { created_at: "2026-10-10T09:00:57Z", actor: MAYA, body: PLANTED },
      PLANTED,
      [PLANTED],
      null,
      7
    ]
    const { rows, platform } = readerOn([
      REPOSITORY_REPLY,
      get(timeline(1), json(200, [LABELED, ...unreadable, ...unknown, ASSIGNED])),
      get(timeline(5), json(200, unknown)),
      get(timeline(3), json(200, [unreadable[0], ...PULL_REQUEST_EVENTS]))
    ])

    const read = await rows.read(ISSUES, ISSUE, "backfill", NEVER)
    const untouched = await rows.read(ISSUES, UNTOUCHED, "backfill", NEVER)
    const merged = await rows.read(ISSUES, PULL_REQUEST, "backfill", NEVER)

    // The item is stored with the history that could be read: what was passed over fails nothing.
    expect(read).toEqual({
      events: issueEvents(REPOSITORY, ISSUE, { events: [LABELED, ASSIGNED], actor: null }, "backfill"),
      failures: [],
      requests: 2
    })
    expect(untouched).toEqual({
      events: issueEvents(REPOSITORY, UNTOUCHED, { events: [], actor: null }, "backfill"),
      failures: [],
      requests: 1
    })
    expect(merged.failures).toEqual([])
    // One record for each item that had such an event, with the repository's id and how many: an unknown event leaves none.
    expect(platform.logger.records).toEqual([
      { level: "warn", scope: "github", event: "timeline_events_passed_over", fields: { repository: "7001", count: 3 } },
      { level: "warn", scope: "github", event: "timeline_events_passed_over", fields: { repository: "7001", count: 1 } }
    ])
    platform.logger.assertNoContent([PLANTED, "sorrel", "0f3e1d"])
  })

  test("counts the events it passed over across the pages of a timeline, in one record", async () => {
    const second = `${timeline(1)}&page=2`
    const unreadable = {
      event: "milestoned",
      created_at: "2026-10-10T09:00:40Z",
      actor: MAYA,
      milestone: { title: null, description: PLANTED }
    }
    const { rows, platform } = readerOn([
      REPOSITORY_REPLY,
      get(timeline(1), json(200, [LABELED, unreadable], { link: `<${API}${second}>; rel="next"` })),
      get(second, json(200, [unreadable, ASSIGNED, unreadable]))
    ])

    const read = await rows.read(ISSUES, ISSUE, "backfill", NEVER)

    expect(read.requests).toBe(3)
    expect(platform.logger.records).toEqual([
      { level: "warn", scope: "github", event: "timeline_events_passed_over", fields: { repository: "7001", count: 3 } }
    ])
    platform.logger.assertNoContent([PLANTED])
  })

  test("names as the actor whoever acted last at the version's second, a commenter too", async () => {
    const labeledByMaya = { ...LABELED, created_at: VERSION }
    const closedByTheo = { event: "closed", created_at: VERSION, actor: THEO, state_reason: "completed" }
    const reviewed: GithubIssue = { ...PULL_REQUEST, state: "open", pull_request: { merged_at: null }, updated_at: REVIEW.submitted_at }

    // Theo commented in the second the issue's version is of, after Maya had labelled it and assigned him.
    expect(actorOf(await readWith(ISSUE, [LABELED, ASSIGNED, commented(THEO, VERSION)]))).toBe("github:user:4102")
    // Of two who acted in that second, the one the timeline names last.
    expect(actorOf(await readWith(ISSUE, [labeledByMaya, closedByTheo]))).toBe("github:user:4102")
    expect(actorOf(await readWith(ISSUE, [closedByTheo, labeledByMaya]))).toBe("github:user:4101")
    expect(actorOf(await readWith(ISSUE, [commented(THEO, VERSION), labeledByMaya]))).toBe("github:user:4101")
    // A bot that acted last is named like anyone, and is among the people of the version: only what a bot wrote is left out.
    const byBot = await readWith(ISSUE, [LABELED, ASSIGNED, commented(TIDY_BOT, VERSION)])
    expect(byBot.events.map((event) => `${event.kind} ${event.objectId} by ${event.actorRef}`)).toEqual([
      "person github:user:4101 by null",
      "person github:user:4102 by null",
      "person github:user:4900 by null",
      "issue 7001#1 by github:user:4900"
    ])
    // Where an event names both an actor and a user, the actor is who did it.
    expect(actorOf(await readWith(ISSUE, [{ ...commented(THEO, VERSION), actor: MAYA }]))).toBe("github:user:4101")
    // A review names its writer as its user, and its second as the one it was submitted in.
    expect(actorOf(await readWith(reviewed, [PULL_REQUEST_EVENTS[0], REVIEW]))).toBe("github:user:4101")
    // An event of that second that shows nobody leaves whoever was named before it, and names nobody by itself.
    expect(actorOf(await readWith(ISSUE, [labeledByMaya, { ...closedByTheo, actor: null }]))).toBe("github:user:4101")
    expect(actorOf(await readWith(ISSUE, [{ ...closedByTheo, actor: null }]))).toBeNull()
    // An event of a name it reads still says who did it and when, where the rest of it cannot be read.
    expect(actorOf(await readWith(ISSUE, [{ event: "labeled", created_at: VERSION, actor: THEO, label: { name: 7 } }]))).toBe(
      "github:user:4102"
    )
    // What happened in another second made another version: nobody is named, since the issue did change after it was opened.
    expect(actorOf(await readWith(ISSUE, [LABELED, ASSIGNED]))).toBeNull()
    expect(actorOf(await readWith(ISSUE, [LABELED, ASSIGNED, commented(THEO, "2026-10-10T09:01:31Z")]))).toBeNull()
    expect(actorOf(await readWith(ISSUE, [LABELED, ASSIGNED, commented(THEO, "2026-10-10T09:01:29Z")]))).toBeNull()
  })

  test("does not take the person a mention or a subscription names for whoever made the version, nor the actor of an event it does not know", async () => {
    const neverChanged: GithubIssue = { ...ISSUE, updated_at: ISSUE.created_at }
    const assignedNow = { ...ASSIGNED, created_at: VERSION }

    // GitHub names as the actor of a mention whoever was mentioned, and whoever is assigned is subscribed in the same second.
    expect(
      actorOf(await readWith(ISSUE, [commented(MAYA, VERSION), other("mentioned", THEO, VERSION), other("subscribed", THEO, VERSION)]))
    ).toBe("github:user:4101")
    expect(actorOf(await readWith(ISSUE, [assignedNow, other("subscribed", THEO, VERSION)]))).toBe("github:user:4101")
    // An issue nobody changed was made by its author, whoever its text mentions.
    expect(
      actorOf(await readWith(neverChanged, [other("mentioned", THEO, ISSUE.created_at), other("subscribed", THEO, ISSUE.created_at)]))
    ).toBe("github:user:4101")
    // Of an event it does not know, it does not know who the actor is.
    expect(actorOf(await readWith(ISSUE, [other("added_to_project_v2", THEO, VERSION)]))).toBeNull()
    expect(actorOf(await readWith(ISSUE, [other("cross-referenced", THEO, VERSION), other("unsubscribed", THEO, VERSION)]))).toBeNull()
  })

  test("turns a timeline that is gone into one failure named as the item, for each of 301, 404 and 410", async () => {
    const gone: RecordedResponse[] = [
      { status: 301, headers: { location: `${API}/repositories/7002/issues/1/timeline` } },
      json(404, { message: "Not Found" }),
      json(410, { message: PLANTED })
    ]

    const reads: RowRead[] = []
    for (const response of gone) {
      const { rows } = readerOn([REPOSITORY_REPLY, get(timeline(1), response), get(timeline(3), response)])
      reads.push(await rows.read(ISSUES, ISSUE, "backfill", NEVER), await rows.read(ISSUES, PULL_REQUEST, "backfill", NEVER))
    }

    // The item is set aside under its own name and kind, to be asked for again by id: nothing of it is stored.
    const issue = failed("issue", "7001#1", "timeline_gone", 2)
    const pullRequest = failed("pull_request", "7001#3", "timeline_gone", 1)
    expect(reads).toStrictEqual([issue, pullRequest, issue, pullRequest, issue, pullRequest])
  })

  test("sets an item aside whose timeline is gone at a later page, with nothing of the pages before it", async () => {
    const second = `${timeline(3)}&page=2`
    const { rows, platform } = readerOn([
      REPOSITORY_REPLY,
      get(timeline(3), json(200, PULL_REQUEST_EVENTS.slice(0, 3), { link: `<${API}${second}>; rel="next"` })),
      get(second, json(404, { message: "Not Found" }))
    ])

    expect(await rows.read(ISSUES, PULL_REQUEST, "backfill", NEVER)).toStrictEqual(failed("pull_request", "7001#3", "timeline_gone", 3))
    expect(askedOf(platform)).toEqual([REPOSITORY_PATH, timeline(3), second])
  })

  test("turns a timeline that answers a status nobody reads into one failure named as the item, and goes on with the next row", async () => {
    const statuses = [400, 422, 451, 302, 304, 409, 204, 201]

    const reads: RowRead[] = []
    const stored: Array<string | undefined> = []
    for (const status of statuses) {
      const { rows } = readerOn([REPOSITORY_REPLY, get(timeline(1), { status }), get(timeline(5), json(200, []))])
      reads.push(await rows.read(ISSUES, ISSUE, "backfill", NEVER))
      const next = await rows.read(ISSUES, UNTOUCHED, "backfill", NEVER)
      stored.push(next.events.at(-1)?.objectId)
    }

    // GitHub documents a 400 for a timeline and does not say when: one item's trouble must not stop its stream for good.
    expect(reads).toStrictEqual(statuses.map(() => failed("issue", "7001#1", "timeline_unread", 2)))
    expect(stored).toEqual(statuses.map(() => "7001#5"))
  })

  test("throws what a timeline's 500 is, and stores nothing of the row", async () => {
    const ends = [
      await endOf(timeline(1), { status: 500, body: "<html>" }),
      await endOf(timeline(1), { status: 503 }),
      await endOf(timeline(1), { status: 401 }),
      await endOf(timeline(1), json(403, { message: "Resource not accessible by personal access token" })),
      await endOf(timeline(1), { status: 403, headers: { "retry-after": "30" } }),
      await endOf(timeline(1), { status: 429 })
    ]

    // These say something of the token, of the budget or of GitHub itself, and nothing of the one item: the read ends.
    expect(ends).toEqual(["unavailable", "unavailable", "auth_failed", "forbidden", "rate_limited", "rate_limited"])
    // The repository that answered before stays known: the row read after such a failure asks for its timeline alone.
    const { rows, platform } = readerOn([REPOSITORY_REPLY, get(timeline(1), { status: 500 }), get(timeline(5), json(200, []))])
    await failureOf(rows.read(ISSUES, ISSUE, "backfill", NEVER))
    expect((await rows.read(ISSUES, UNTOUCHED, "backfill", NEVER)).requests).toBe(1)
    expect(askedOf(platform)).toEqual([REPOSITORY_PATH, timeline(1), timeline(5)])
  })

  test("ends as schema_drift on a timeline that is no list", async () => {
    const second = `${timeline(1)}&page=2`
    const bodies = [
      JSON.stringify({ message: PLANTED }),
      JSON.stringify(PLANTED),
      "null",
      "7",
      "<html>a page</html>",
      '[{"event":"labeled"'
    ]

    const ends: unknown[] = []
    for (const body of bodies) ends.push(await endOf(timeline(1), { status: 200, body }))

    // Such a body is the API's shape and no trouble of the one item: nothing of the page is taken.
    expect(ends).toEqual(bodies.map(() => "schema_drift at (root)"))
    expect(await endOf(timeline(1), { status: 200 })).toBe("schema_drift at (root)")
    // A later page that is no list ends the read as well, and so does a next page that cannot be asked for.
    const paged = readerOn([
      REPOSITORY_REPLY,
      get(timeline(1), json(200, [LABELED], { link: `<${API}${second}>; rel="next"` })),
      get(second, json(200, { message: PLANTED }))
    ])
    expect(wordOf(await failureOf(paged.rows.read(ISSUES, ISSUE, "backfill", NEVER)))).toBe("schema_drift at (root)")
    expect(await endOf(timeline(1), json(200, [LABELED], { link: '<>; rel="next"' }))).toBe("schema_drift at headers.link")
  })

  test("turns a row it cannot read into one failure named by what the row still shows, and asks nothing for it", async () => {
    // No reply is recorded: a request for any of these rows would end the read.
    const { rows, platform } = readerOn([])
    const read = (place: Place, row: unknown): Promise<RowRead> => rows.read(place, row, "backfill", NEVER)
    const unknown = failed("unknown", "unknown", "schema_drift")

    // An issue and a pull request, by the number each shows; a pull request is told by the member itself, whatever it holds.
    expect(await read(ISSUES, { ...ISSUE, title: 7 })).toStrictEqual(failed("issue", "7001#1", "schema_drift"))
    expect(await read(ISSUES, { ...PULL_REQUEST, html_url: "no address" })).toStrictEqual(failed("pull_request", "7001#3", "schema_drift"))
    expect(await read(ISSUES, { ...ISSUE, state: "held", pull_request: null })).toStrictEqual(
      failed("pull_request", "7001#1", "schema_drift")
    )
    expect(await read(ISSUES, { number: 12, title: PLANTED })).toStrictEqual(failed("issue", "7001#12", "schema_drift"))
    // The repository in an issue's name is the stream's own.
    expect(await read({ repositoryId: "7002", feed: "issues" }, { ...ISSUE, title: 7 })).toStrictEqual(
      failed("issue", "7002#1", "schema_drift")
    )
    // A comment of each list, by its id and its list.
    expect(await read(COMMENTS, { ...ISSUE_COMMENT, body: 7 })).toStrictEqual(failed("comment", "comment:9001", "schema_drift"))
    expect(await read(COMMENTS, { id: 9007 })).toStrictEqual(failed("comment", "comment:9007", "schema_drift"))
    expect(await read(REVIEW_COMMENTS, { ...REVIEW_COMMENT, path: null })).toStrictEqual(
      failed("comment", "review_comment:9101", "schema_drift")
    )
    // A comment on a number that no number holds exactly, and one on nought: read, each would name a parent that is not its own.
    expect(await read(COMMENTS, { ...ISSUE_COMMENT, issue_url: `${API}/repositories/7001/issues/9007199254740993` })).toStrictEqual(
      failed("comment", "comment:9001", "schema_drift")
    )
    expect(await read(REVIEW_COMMENTS, { ...REVIEW_COMMENT, pull_request_url: `${API}/repositories/7001/pulls/0` })).toStrictEqual(
      failed("comment", "review_comment:9101", "schema_drift")
    )
    // A row that shows no number, or no id, has no name to fail under, and what is no row has none either.
    const nameless: Array<[Place, unknown]> = [
      [ISSUES, { ...ISSUE, number: "1" }],
      [ISSUES, { ...ISSUE, number: 0 }],
      [ISSUES, { id: 81001, title: PLANTED }],
      [COMMENTS, { ...ISSUE_COMMENT, id: "9001" }],
      [COMMENTS, { number: 1, body: PLANTED }],
      [REVIEW_COMMENTS, { ...REVIEW_COMMENT, id: -9101 }],
      [ISSUES, PLANTED],
      [COMMENTS, null],
      [REVIEW_COMMENTS, [REVIEW_COMMENT]],
      [ISSUES, 7]
    ]
    for (const [place, row] of nameless) expect(await read(place, row)).toStrictEqual(unknown)
    expect(platform.http.requests).toEqual([])
    expect(platform.logger.records).toEqual([])
  })

  test("yields nothing for a bot's comment of either list and asks nothing for it", async () => {
    const { rows, platform } = readerOn([])

    const reads = [
      await rows.read(COMMENTS, { ...ISSUE_COMMENT, user: TIDY_BOT }, "backfill", NEVER),
      await rows.read(REVIEW_COMMENTS, { ...REVIEW_COMMENT, user: REVIEW_HELPER }, "backfill", NEVER),
      await rows.read(COMMENTS, { ...ISSUE_COMMENT, user: REVIEW_HELPER }, "poll", NEVER),
      await rows.read(REVIEW_COMMENTS, { ...REVIEW_COMMENT, user: TIDY_BOT }, "poll", NEVER)
    ]

    // Neither an event nor a failure: the comment is not stored, and the cursor passes it.
    expect(reads).toStrictEqual(reads.map(() => ({ events: [], failures: [], requests: 0 })))
    expect(platform.http.requests).toEqual([])
  })

  test("reads a comment of either list by that list's own shape, and asks for nothing but the repository", async () => {
    const { rows, platform } = readerOn([REPOSITORY_REPLY])
    // A row that holds what a row of either list holds is read as a row of the list it came in.
    const both = { ...REVIEW_COMMENT, ...ISSUE_COMMENT }

    const comment = await rows.read(COMMENTS, ISSUE_COMMENT, "poll", NEVER)
    const reviewComment = await rows.read(REVIEW_COMMENTS, REVIEW_COMMENT, "backfill", NEVER)
    const marked = [
      await rows.read(COMMENTS, ISSUE_COMMENT, "backfill", NEVER),
      await rows.read(REVIEW_COMMENTS, REVIEW_COMMENT, "poll", NEVER)
    ]

    expect(comment).toEqual({ events: issueCommentEvents(REPOSITORY, ISSUE_COMMENT, "poll"), failures: [], requests: 1 })
    expect(reviewComment).toEqual({ events: reviewCommentEvents(REPOSITORY, REVIEW_COMMENT, "backfill"), failures: [], requests: 0 })
    // Each is marked as the read was told, a backfill or a poll.
    expect(marked).toEqual([
      { events: issueCommentEvents(REPOSITORY, ISSUE_COMMENT, "backfill"), failures: [], requests: 0 },
      { events: reviewCommentEvents(REPOSITORY, REVIEW_COMMENT, "poll"), failures: [], requests: 0 }
    ])
    expect(comment.events.map((event) => [event.kind, event.objectId, event.via])).toEqual([
      ["person", "github:user:4102", "poll"],
      ["comment", "comment:9001", "poll"]
    ])
    expect(reviewComment.events.at(-1)).toMatchObject({
      objectId: "review_comment:9101",
      payload: { parentId: "7001#3", text: "src/ledger/write.ts:42\nThis insert should take the invoice id as its idempotency key." }
    })
    expect((await rows.read(COMMENTS, both, "poll", NEVER)).events.at(-1)?.objectId).toBe("comment:9001")
    expect((await rows.read(REVIEW_COMMENTS, both, "poll", NEVER)).events.at(-1)?.objectId).toBe("review_comment:9001")
    // A comment on a diff that names no line is one of its list all the same: its text opens with the file alone.
    const { line: _line, ...lineless } = REVIEW_COMMENT
    expect(await rows.read(REVIEW_COMMENTS, lineless, "poll", NEVER)).toEqual({
      events: reviewCommentEvents(REPOSITORY, lineless, "poll"),
      failures: [],
      requests: 0
    })
    // A row of the other list lacks what this list's rows hold: it does not fit.
    expect(await rows.read(COMMENTS, REVIEW_COMMENT, "poll", NEVER)).toStrictEqual(failed("comment", "comment:9101", "schema_drift"))
    expect(await rows.read(REVIEW_COMMENTS, ISSUE_COMMENT, "poll", NEVER)).toStrictEqual(
      failed("comment", "review_comment:9001", "schema_drift")
    )
    expect(askedOf(platform)).toEqual([REPOSITORY_PATH])
  })

  test("asks for the repository again after a request for it failed", async () => {
    const { rows, platform } = readerOn([
      get(REPOSITORY_PATH, { status: 500, body: "<html>" }),
      // A reply that does not fit, or that is of another repository, is kept no more than one that never came.
      get(REPOSITORY_PATH, json(200, { id: 7001, full_name: "tallybrook/ledger-service" })),
      get(REPOSITORY_PATH, json(200, { ...REPOSITORY, id: 7002 })),
      REPOSITORY_REPLY,
      get(timeline(1), json(200, [LABELED, ASSIGNED]))
    ])

    const failures = [
      await failureOf(rows.read(ISSUES, ISSUE, "backfill", NEVER)),
      await failureOf(rows.read(COMMENTS, ISSUE_COMMENT, "backfill", NEVER)),
      await failureOf(rows.read(REVIEW_COMMENTS, REVIEW_COMMENT, "backfill", NEVER))
    ]
    const read = await rows.read(ISSUES, ISSUE, "backfill", NEVER)
    const comment = await rows.read(COMMENTS, ISSUE_COMMENT, "backfill", NEVER)

    expect(failures.map(wordOf)).toEqual(["unavailable", "schema_drift at private", "schema_drift at id"])
    // The fourth request for it is answered: the row is read, and the repository is asked for no more.
    expect([read.requests, comment.requests]).toEqual([2, 0])
    expect(comment.events.at(-1)).toMatchObject({ objectId: "comment:9001", payload: { parentId: "7001#1" } })
    expect(askedOf(platform)).toEqual([REPOSITORY_PATH, REPOSITORY_PATH, REPOSITORY_PATH, REPOSITORY_PATH, timeline(1)])
  })

  test("ends as stream_gone when the repository is not there, and as schema_drift when its reply does not fit or names another", async () => {
    const gone: RecordedResponse[] = [
      { status: 301, headers: { location: `${API}/repositories/7002` } },
      json(404, { message: "Not Found" }),
      { status: 410 }
    ]

    const ends: unknown[] = []
    for (const response of gone) ends.push(await endOf(REPOSITORY_PATH, response))

    // A repository that was deleted and a token that no longer reaches it answer alike.
    expect(ends).toEqual(["stream_gone", "stream_gone", "stream_gone"])
    expect(await endOf(REPOSITORY_PATH, json(200, { ...REPOSITORY, private: "yes" }))).toBe("schema_drift at private")
    expect(await endOf(REPOSITORY_PATH, json(200, { ...REPOSITORY, full_name: "" }))).toBe("schema_drift at full_name")
    expect(await endOf(REPOSITORY_PATH, { status: 200, body: "<html>a page</html>" })).toBe("schema_drift at (root)")
    expect(await endOf(REPOSITORY_PATH, { status: 304 })).toBe("schema_drift at status")
    expect(await endOf(REPOSITORY_PATH, { status: 401 })).toBe("auth_failed")
    // An item is named by the id its repository answers with: under another repository's it would be stored as that one's.
    expect(await endOf(REPOSITORY_PATH, json(200, { ...REPOSITORY, id: 7002 }))).toBe("schema_drift at id")
    expect(await endOf(REPOSITORY_PATH, json(200, { ...REPOSITORY, id: 70010 }))).toBe("schema_drift at id")
    expect(await endOf(REPOSITORY_PATH, json(200, { ...REPOSITORY, id: 700 }))).toBe("schema_drift at id")
    // A comment's row ends the same way: it is stored under its repository too.
    const { rows } = readerOn([
      get(REPOSITORY_PATH, json(404, { message: "Not Found" })),
      get(REPOSITORY_PATH, json(200, { ...REPOSITORY, id: 7002 }))
    ])
    const comments = [
      await failureOf(rows.read(COMMENTS, ISSUE_COMMENT, "backfill", NEVER)),
      await failureOf(rows.read(REVIEW_COMMENTS, REVIEW_COMMENT, "backfill", NEVER))
    ]
    expect(comments.map(wordOf)).toEqual(["stream_gone", "schema_drift at id"])
  })

  test("hands its signal to each request it makes", async () => {
    const reason = new Error("the account was paused")
    const late = (response: RecordedResponse): RecordedResponse => ({ ...response, afterMs: 1_000 })
    const waiting = [
      readerOn([get(REPOSITORY_PATH, late(json(200, REPOSITORY)))]),
      readerOn([REPOSITORY_REPLY, get(timeline(1), late(json(200, [LABELED, ASSIGNED])))])
    ]

    const ends: unknown[] = []
    for (const { rows, platform } of waiting) {
      const read = new AbortController()
      const reading = failureOf(rows.read(ISSUES, ISSUE, "backfill", read.signal))
      await turns(platform)
      read.abort(reason)
      ends.push(await reading)
    }

    // The read was called off while the repository had not answered, and then while the timeline had not.
    expect(ends).toEqual([reason, reason])
    expect(waiting.map(({ platform }) => askedOf(platform))).toEqual([[REPOSITORY_PATH], [REPOSITORY_PATH, timeline(1)]])
  })

  test("reads what a row still says of itself, and nothing from what is no row", () => {
    expect(labelsOf(ISSUE)).toStrictEqual({ id: 81001, number: 1, updated_at: "2026-10-10T09:01:30Z" })
    expect(labelsOf(PULL_REQUEST)).toStrictEqual({
      id: 81003,
      number: 3,
      updated_at: "2026-10-10T09:10:00Z",
      pull_request: { merged_at: "2026-10-10T09:10:00Z" }
    })
    expect(labelsOf(ISSUE_COMMENT)).toStrictEqual({ id: 9001, updated_at: "2026-10-10T09:01:30Z" })
    // Each member is read by itself: one that cannot be read is left out, and the others stand.
    expect(labelsOf({ ...ISSUE, title: 7, state: "held" })).toEqual({ id: 81001, number: 1, updated_at: "2026-10-10T09:01:30Z" })
    expect(labelsOf({ ...ISSUE, id: "81001", updated_at: "2026-10-10 09:01:30" })).toEqual({ number: 1 })
    expect(labelsOf({ ...ISSUE, number: 0 })).toEqual({ id: 81001, updated_at: "2026-10-10T09:01:30Z" })
    // Whatever stands under `pull_request` is handed on as it is: that the member is there tells a pull request.
    expect(labelsOf({ number: 3, pull_request: null })).toEqual({ number: 3, pull_request: null })
    expect([PLANTED, null, undefined, 7, [ISSUE]].map((row) => labelsOf(row))).toEqual([{}, {}, {}, {}, {}])
  })
})
