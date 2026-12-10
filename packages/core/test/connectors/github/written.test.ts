import { describe, expect, test } from "vitest"
import { PAYLOAD_SCHEMAS, type SourceEvent } from "../../../src/connectors/contract"
import { allowSource, CONNECTORS, createConnector } from "../../../src/connectors/registry"
import { createAllowList } from "../../../src/platform/http"
import { createTestPlatform, FakeClock, loadRecordedSource, type TestPlatform } from "../../../src/testing/index"
import { askedOf, NEVER, timeline, TOKEN } from "./scripted"

// The shared suite compares the names of versions and never a payload, and every other test of the mapping runs on rows a
// helper makes up. This one holds what the connector makes of the rows written from GitHub's reference: a worked example.

/** GitHub's responses as they are written from its REST reference: the file the shared suite runs on. */
const WRITTEN = loadRecordedSource("github", "written")
/** The two people and the one bot of the written repository whom a read shows, each by the id every event names them by. */
const MAYA_REF = "github:user:4101"
const THEO_REF = "github:user:4102"
const TIDY_BOT_REF = "github:user:4900"
/** What the merged pull request's description says, and what its reviewer wrote as she approved it. */
const DESCRIPTION = "Invoice and payment writes now go to the ledger service as well as the legacy tables."
const REVIEW = "Good to merge once the ledger write shares the transaction with the legacy write."

/** The issue that was labelled, assigned and commented on: Theo's comment made its version, so he is its actor. */
const LABELLED_ISSUE: SourceEvent = {
  source: "github",
  objectId: "7001#1",
  kind: "issue",
  op: "upsert",
  sourceVersion: "2026-10-10T09:01:30.000Z",
  via: "backfill",
  occurredAt: "2026-10-10T09:01:30.000Z",
  actorRef: THEO_REF,
  visibility: "private",
  payload: {
    url: "https://github.example/tallybrook/ledger-service/issues/1",
    createdAt: "2026-10-10T09:00:00.000Z",
    authorName: "mokafor",
    key: "#1",
    title: "Ledger writes fail on okapi-harbor when an invoice has no lines",
    text: "An invoice with no lines makes the ledger write fail with a null total. Seen on the okapi-harbor tenant.",
    containerId: "tallybrook/ledger-service",
    fields: { status: "open", assignee: "tbrandt", labels: "bug" },
    changes: [
      { field: "label", from: null, to: "bug", at: "2026-10-10T09:00:30.000Z", actorRef: MAYA_REF },
      { field: "assignee", from: null, to: "tbrandt", at: "2026-10-10T09:01:00.000Z", actorRef: MAYA_REF, fromRef: null, toRef: THEO_REF }
    ],
    refs: { assignee: [THEO_REF] },
    statusCategory: "todo"
  }
}

/** The pull request opened as a draft, made ready, approved with a body, then merged and closed in one second. */
const MERGED_PULL_REQUEST: SourceEvent = {
  source: "github",
  objectId: "7001#3",
  kind: "pull_request",
  op: "upsert",
  sourceVersion: "2026-10-10T09:10:00.000Z",
  via: "backfill",
  occurredAt: "2026-10-10T09:10:00.000Z",
  actorRef: MAYA_REF,
  visibility: "private",
  payload: {
    url: "https://github.example/tallybrook/ledger-service/pull/3",
    createdAt: "2026-10-10T09:06:00.000Z",
    authorName: "tbrandt",
    key: "#3",
    title: "Add the ledger write path",
    text: `${DESCRIPTION}\n\nReview by mokafor (approved, 2026-10-10 09:09): ${REVIEW}`,
    containerId: "tallybrook/ledger-service",
    fields: { status: "merged", assignee: null },
    changes: [
      {
        field: "status",
        from: "draft",
        to: "open",
        at: "2026-10-10T09:07:00.000Z",
        actorRef: THEO_REF,
        fromCategory: "started",
        toCategory: "started"
      },
      { field: "reviewer", from: null, to: "mokafor", at: "2026-10-10T09:07:00.000Z", actorRef: THEO_REF },
      { field: "review", from: null, to: "approved by mokafor", at: "2026-10-10T09:09:00.000Z", actorRef: MAYA_REF },
      {
        field: "status",
        from: "open",
        to: "merged",
        at: "2026-10-10T09:10:00.000Z",
        actorRef: MAYA_REF,
        fromCategory: "started",
        toCategory: "done"
      }
    ],
    refs: { assignee: [] },
    statusCategory: "done"
  }
}

/** The issue closed as not planned. Its timeline holds a label event in a shape that cannot be read, which leaves no change. */
const UNPLANNED_ISSUE: SourceEvent = {
  source: "github",
  objectId: "7001#4",
  kind: "issue",
  op: "upsert",
  sourceVersion: "2026-10-10T09:12:00.000Z",
  via: "backfill",
  occurredAt: "2026-10-10T09:12:00.000Z",
  actorRef: THEO_REF,
  visibility: "private",
  payload: {
    url: "https://github.example/tallybrook/ledger-service/issues/4",
    createdAt: "2026-10-10T09:11:00.000Z",
    authorName: "mokafor",
    key: "#4",
    title: "Export invoices as CSV",
    text: "Finance asked for a CSV export of the invoice list.",
    containerId: "tallybrook/ledger-service",
    fields: { status: "closed", closedAs: "not planned", assignee: null },
    changes: [
      {
        field: "status",
        from: "open",
        to: "closed",
        at: "2026-10-10T09:12:00.000Z",
        actorRef: THEO_REF,
        fromCategory: "todo",
        toCategory: "canceled"
      }
    ],
    refs: { assignee: [] },
    statusCategory: "canceled"
  }
}

/** The pull request a bot opened: no timeline is asked for it, so it has no history and nothing says who made its version. */
const BOT_PULL_REQUEST: SourceEvent = {
  source: "github",
  objectId: "7001#2",
  kind: "pull_request",
  op: "upsert",
  sourceVersion: "2026-10-10T09:02:30.000Z",
  via: "backfill",
  occurredAt: "2026-10-10T09:02:30.000Z",
  actorRef: null,
  visibility: "private",
  payload: {
    url: "https://github.example/tallybrook/ledger-service/pull/2",
    createdAt: "2026-10-10T09:02:00.000Z",
    authorName: "tidy-bot[bot]",
    key: "#2",
    title: "Bump the ledger client to 2.4.1",
    text: "Bumps the ledger client from 2.4.0 to 2.4.1.",
    containerId: "tallybrook/ledger-service",
    fields: { status: "open", assignee: null },
    changes: [],
    refs: { assignee: [] },
    statusCategory: "started"
  }
}

/** Maya's comment on a line of the merged pull request's diff. */
const REVIEW_COMMENT: SourceEvent = {
  source: "github",
  objectId: "review_comment:9101",
  kind: "comment",
  op: "upsert",
  sourceVersion: "2026-10-10T09:08:00.000Z",
  via: "backfill",
  occurredAt: "2026-10-10T09:08:00.000Z",
  actorRef: MAYA_REF,
  visibility: "private",
  payload: {
    url: "https://github.example/tallybrook/ledger-service/pull/3#discussion_r9101",
    createdAt: "2026-10-10T09:08:00.000Z",
    authorName: "mokafor",
    parentId: "7001#3",
    text: "src/ledger/write.ts:42\nThis insert should take the invoice id as its idempotency key."
  }
}

/** A person as the version of an item shows them: a login under both names and where their page is, with no time of their own. */
function person(ref: string, login: string, url: string, version: string, bot = false): SourceEvent {
  return {
    source: "github",
    objectId: ref,
    kind: "person",
    op: "upsert",
    sourceVersion: version,
    via: "backfill",
    occurredAt: version,
    actorRef: null,
    visibility: "private",
    payload: { url, createdAt: null, displayName: login, handle: login, email: null, bot }
  }
}

interface WholeRead {
  /** Every event of every batch, stream by stream in the order the connector names its streams. */
  events: SourceEvent[]
  platform: TestPlatform
}

/**
 * One read of each stream of the written file from no cursor, in a window that ends at the file's own moment. The connector is
 * built by the registry from the file's configuration on the file's responses, as the shared suite builds it.
 */
async function readWhole(): Promise<WholeRead> {
  const allowList = createAllowList()
  allowSource(allowList, CONNECTORS.github, undefined)
  const platform = createTestPlatform({ clock: new FakeClock(Date.parse(WRITTEN.at)), allowList, recordings: WRITTEN.exchanges })
  const { files, http, sockets, workers, clock, logger } = platform
  const secret = (): Promise<string> => Promise.resolve(TOKEN)
  const connector = createConnector(CONNECTORS, "github", { config: WRITTEN.config, files, http, sockets, workers, clock, logger, secret })
  const events: SourceEvent[] = []
  for (const stream of await connector.streams()) {
    for await (const batch of connector.sync(stream, null, { end: WRITTEN.at }, NEVER)) events.push(...batch.events)
  }
  return { events, platform }
}

/** The events a read yielded for one object: one for an issue, a pull request or a comment, and one for each showing of a person. */
function eventsOf(events: readonly SourceEvent[], objectId: string): SourceEvent[] {
  return events.filter((event) => event.objectId === objectId)
}

/** What the comments among some events say, each in a line: its id, what it was made on, and its text. */
function commentsOf(events: readonly SourceEvent[]): [objectId: string, parentId: string, text: string][] {
  return events
    .filter(({ kind }) => kind === "comment")
    .map(({ objectId, payload }) => {
      const { parentId, text } = PAYLOAD_SCHEMAS.comment.parse(payload)
      return [objectId, parentId, text]
    })
}

describe("what the GitHub connector makes of the responses written from its reference", () => {
  test("maps a written issue, a merged pull request and an issue closed as not planned to their whole events", async () => {
    const { events } = await readWhole()

    // An assignment names its person by login and by id, and whoever commented in the version's second made the version.
    expect(eventsOf(events, "7001#1")).toStrictEqual([LABELLED_ISSUE])
    // Made ready, so the history starts at draft; what the reviewer wrote follows the description; the merge's own close is dropped.
    expect(eventsOf(events, "7001#3")).toStrictEqual([MERGED_PULL_REQUEST])
    // The close carries the category of its own reason, and the label event that cannot be read leaves no change.
    expect(eventsOf(events, "7001#4")).toStrictEqual([UNPLANNED_ISSUE])
  })

  test("stores the bot's pull request with its fields and no history, and names nobody as its actor", async () => {
    const { events, platform } = await readWhole()

    expect(eventsOf(events, "7001#2")).toStrictEqual([BOT_PULL_REQUEST])
    // The history is not left out of a timeline that was read: none is asked for, which saves a request for each such item.
    expect(askedOf(platform)).toContain(timeline(1))
    expect(askedOf(platform)).not.toContain(timeline(2))
  })

  test("maps the written comments to their parents, and yields nothing for either bot's", async () => {
    const { events } = await readWhole()

    expect(commentsOf(events)).toEqual([
      ["comment:9001", "7001#1", "Okapi-harbor is where I can reproduce it: the total is null when the lines are empty."],
      ["comment:9004", "7001#3", "The backfill runs after this merges, not before."],
      ["comment:9003", "7001#4", "Parked: finance uses the saffron-anvil report instead."],
      ["review_comment:9101", "7001#3", "src/ledger/write.ts:42\nThis insert should take the invoice id as its idempotency key."]
    ])
    expect(eventsOf(events, "review_comment:9101")).toStrictEqual([REVIEW_COMMENT])
    // The written lists hold both: a bot's comment on a pull request, and one on a diff by a bot whose login does not say so.
    expect(eventsOf(events, "comment:9002")).toEqual([])
    expect(eventsOf(events, "review_comment:9102")).toEqual([])
  })

  test("yields each person an item shows before that item, under its version, as a login and an id, and a bot as one", async () => {
    const { events } = await readWhole()

    // The issue shows its author, who also labelled and assigned it, and its assignee, who commented.
    expect(events.slice(0, 3)).toStrictEqual([
      person(MAYA_REF, "mokafor", "https://github.example/mokafor", "2026-10-10T09:01:30.000Z"),
      person(THEO_REF, "tbrandt", "https://github.example/tbrandt", "2026-10-10T09:01:30.000Z"),
      LABELLED_ISSUE
    ])
    // GitHub marks a bot by its type. This one opened a pull request, so that pull request's version shows it.
    expect(eventsOf(events, TIDY_BOT_REF)).toStrictEqual([
      person(TIDY_BOT_REF, "tidy-bot[bot]", "https://github.example/apps/tidy-bot", "2026-10-10T09:02:30.000Z", true)
    ])
    // The other bot wrote one comment and nothing else: with the comment left out, nothing shows it.
    expect(eventsOf(events, "github:user:4901")).toEqual([])
  })

  test("yields 23 events in 13 requests, the repository asked for before the first timeline", async () => {
    const { events, platform } = await readWhole()

    // Theo comes twice under one version: the issue and his comment on it changed in one second, and the log stores him once.
    expect(events.map(({ objectId, sourceVersion }) => [objectId, sourceVersion])).toEqual([
      [MAYA_REF, "2026-10-10T09:01:30.000Z"],
      [THEO_REF, "2026-10-10T09:01:30.000Z"],
      ["7001#1", "2026-10-10T09:01:30.000Z"],
      [TIDY_BOT_REF, "2026-10-10T09:02:30.000Z"],
      ["7001#2", "2026-10-10T09:02:30.000Z"],
      [THEO_REF, "2026-10-10T09:10:00.000Z"],
      [MAYA_REF, "2026-10-10T09:10:00.000Z"],
      ["7001#3", "2026-10-10T09:10:00.000Z"],
      [MAYA_REF, "2026-10-10T09:12:00.000Z"],
      [THEO_REF, "2026-10-10T09:12:00.000Z"],
      ["7001#4", "2026-10-10T09:12:00.000Z"],
      [THEO_REF, "2026-10-10T09:14:00.000Z"],
      ["7001#5", "2026-10-10T09:14:00.000Z"],
      [MAYA_REF, "2026-10-10T09:16:00.000Z"],
      ["7001#6", "2026-10-10T09:16:00.000Z"],
      [THEO_REF, "2026-10-10T09:01:30.000Z"],
      ["comment:9001", "2026-10-10T09:01:30.000Z"],
      [MAYA_REF, "2026-10-10T09:08:40.000Z"],
      ["comment:9004", "2026-10-10T09:08:40.000Z"],
      [MAYA_REF, "2026-10-10T09:11:30.000Z"],
      ["comment:9003", "2026-10-10T09:11:30.000Z"],
      [MAYA_REF, "2026-10-10T09:08:00.000Z"],
      ["review_comment:9101", "2026-10-10T09:08:00.000Z"]
    ])
    // A list, the repository, then a timeline for each item no bot opened; each list is asked once more from where it ended.
    expect(askedOf(platform)).toEqual([
      "/repositories/7001/issues?state=all&sort=updated&direction=asc&per_page=100",
      "/repositories/7001",
      "/repositories/7001/issues/1/timeline?per_page=100",
      "/repositories/7001/issues?state=all&sort=updated&direction=asc&per_page=100&after=Y3Vyc29yOnYyOpK5&page=2",
      "/repositories/7001/issues/3/timeline?per_page=100",
      "/repositories/7001/issues/4/timeline?per_page=100",
      "/repositories/7001/issues/5/timeline?per_page=100",
      "/repositories/7001/issues/6/timeline?per_page=100",
      "/repositories/7001/issues?state=all&sort=updated&direction=asc&per_page=100&since=2026-10-10T09:16:00Z",
      "/repositories/7001/issues/comments?sort=updated&direction=asc&per_page=100",
      "/repositories/7001/issues/comments?sort=updated&direction=asc&per_page=100&since=2026-10-10T09:11:30Z",
      "/repositories/7001/pulls/comments?sort=updated&direction=asc&per_page=100",
      "/repositories/7001/pulls/comments?sort=updated&direction=asc&per_page=100&since=2026-10-10T09:08:00Z"
    ])
  })

  test("writes one log record for the timeline event it passed over, with a count and no content", async () => {
    const { platform } = await readWhole()

    expect(platform.logger.records).toStrictEqual([
      { level: "warn", scope: "github", event: "timeline_events_passed_over", fields: { repository: "7001", count: 1 } }
    ])
    // The event it passed over holds one of the file's planted texts where a label's name belongs.
    platform.logger.assertNoContent(WRITTEN.planted ?? [])
  })
})
