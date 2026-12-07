import { describe, expect, test } from "vitest"
import { PAYLOAD_SCHEMAS, sourceEventSchema, type PayloadOf, type SourceEvent, type StatusCategory } from "../../../src/connectors/contract"
import { issueCommentEvents, issueEvents, reviewCommentEvents, type Timeline } from "../../../src/connectors/github/mapping"
import type { GithubIssue, GithubRepository, GithubUser, TimelineEvent } from "../../../src/connectors/github/schemas"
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

const MAYA_REF = "github:user:4101"
const THEO_REF = "github:user:4102"

/** An issue nobody changed, as a row that says only what every row must: each member that may be left out is. */
const BARE: GithubIssue = {
  id: 81005,
  number: 5,
  html_url: "https://github.example/tallybrook/ledger-service/issues/5",
  title: "Rotate the ledger signing key",
  state: "open",
  user: THEO,
  labels: [],
  created_at: "2026-10-10T09:14:00Z",
  updated_at: "2026-10-10T09:14:00Z"
}

/** The pull request of the support file before it was merged. */
const OPEN_PULL_REQUEST: GithubIssue = { ...PULL_REQUEST, state: "open", pull_request: { merged_at: null } }

/** The issue of the support file once it was closed, for the reason given or for none. */
function closed(reason?: string | null): GithubIssue {
  return { ...ISSUE, state: "closed", state_reason: reason }
}

/** A timeline of these events that names nobody as whoever made the item's version. */
function timelineOf(...events: TimelineEvent[]): Timeline {
  return { events, actor: null }
}

/** What the event of an item itself carries: it comes last, after the events of the people the item shows. */
function payloadOf(events: readonly SourceEvent[]): PayloadOf<"issue"> {
  const item = events.at(-1)
  if (item === undefined || item.payload === null || !("changes" in item.payload)) {
    throw new Error("the last event is no version of an issue or a pull request")
  }
  return item.payload
}

/** What the event of an item carries when the item is read with this timeline, or with none. */
function mapped(issue: GithubIssue, timeline: Timeline | null = null): PayloadOf<"issue"> {
  return payloadOf(issueEvents(REPOSITORY, issue, timeline, "poll"))
}

/** What the event of a comment carries, read as the contract reads a comment: it comes last, after its author's. */
function commentOf(events: readonly SourceEvent[]): PayloadOf<"comment"> {
  return PAYLOAD_SCHEMAS.comment.parse(events.at(-1)?.payload)
}

/** A person's event as the version of an item of the made-up repository shows them, read as a backfill. */
function person(user: GithubUser, version: string, bot = false): SourceEvent {
  return {
    source: "github",
    objectId: `github:user:${user.id}`,
    kind: "person",
    op: "upsert",
    sourceVersion: version,
    via: "backfill",
    occurredAt: version,
    actorRef: null,
    visibility: "private",
    payload: { url: user.html_url ?? null, createdAt: null, displayName: user.login, handle: user.login, email: null, bot }
  }
}

describe("the mapping of GitHub's rows to events", () => {
  test("maps an issue to the event the contract takes", () => {
    const timeline: Timeline = {
      events: [
        { event: "labeled", created_at: "2026-10-10T09:00:30Z", actor: MAYA, label: { name: "bug" } },
        { event: "assigned", created_at: "2026-10-10T09:01:00Z", actor: MAYA, assignee: THEO }
      ],
      // Theo commented in the second of the issue's version: a comment is no change, and it is what made the version.
      actor: THEO
    }
    const events = issueEvents(REPOSITORY, ISSUE, timeline, "backfill")

    expect(events.at(-1)).toStrictEqual({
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
        title: "Ledger writes fail when an invoice has no lines",
        text: "An invoice with no lines makes the ledger write fail with a null total.",
        containerId: "tallybrook/ledger-service",
        fields: { status: "open", assignee: "tbrandt", labels: "bug", milestone: "October release", type: "Bug" },
        changes: [
          { field: "label", from: null, to: "bug", at: "2026-10-10T09:00:30.000Z", actorRef: MAYA_REF },
          {
            field: "assignee",
            from: null,
            to: "tbrandt",
            at: "2026-10-10T09:01:00.000Z",
            actorRef: MAYA_REF,
            fromRef: null,
            toRef: THEO_REF
          }
        ],
        refs: { assignee: [THEO_REF] },
        statusCategory: "todo"
      }
    })
    expect(events.map(({ kind }) => kind)).toEqual(["person", "person", "issue"])
    expect(events.map((event) => sourceEventSchema.parse(event))).toStrictEqual(events)
  })

  test("maps a merged pull request to its event, with its history, what its reviewer wrote and who merged it", () => {
    const events = issueEvents(REPOSITORY, PULL_REQUEST, { events: PULL_REQUEST_EVENTS, actor: MAYA }, "poll")
    const started = { fromCategory: "started", toCategory: "started" }

    expect(events.at(-1)).toStrictEqual({
      source: "github",
      objectId: "7001#3",
      kind: "pull_request",
      op: "upsert",
      sourceVersion: "2026-10-10T09:10:00.000Z",
      via: "poll",
      occurredAt: "2026-10-10T09:10:00.000Z",
      actorRef: MAYA_REF,
      visibility: "private",
      payload: {
        url: "https://github.example/tallybrook/ledger-service/pull/3",
        createdAt: "2026-10-10T09:06:00.000Z",
        authorName: "tbrandt",
        key: "#3",
        title: "Add the ledger write path",
        text: `${PULL_REQUEST.body}\n\nReview by mokafor (approved, 2026-10-10 09:09): ${REVIEW.body}`,
        containerId: "tallybrook/ledger-service",
        fields: { status: "merged", assignee: null },
        changes: [
          { field: "status", from: "draft", to: "open", at: "2026-10-10T09:07:00.000Z", actorRef: THEO_REF, ...started },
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
    })
    expect(events.map((event) => sourceEventSchema.parse(event))).toStrictEqual(events)
  })

  test("names an item by its repository's id and its number, and tells a pull request by its key", () => {
    const renamed: GithubRepository = { ...REPOSITORY, full_name: "tallybrook/ledger" }
    const other: GithubRepository = { ...REPOSITORY, id: 123456789012345 }
    const item = (repository: GithubRepository, issue: GithubIssue): SourceEvent | undefined =>
      issueEvents(repository, issue, null, "poll").at(-1)

    expect(item(REPOSITORY, ISSUE)).toMatchObject({ kind: "issue", objectId: "7001#1", payload: { key: "#1" } })
    expect(item(REPOSITORY, PULL_REQUEST)).toMatchObject({ kind: "pull_request", objectId: "7001#3", payload: { key: "#3" } })
    expect(item(other, { ...ISSUE, number: 2969 })).toMatchObject({ objectId: "123456789012345#2969", payload: { key: "#2969" } })
    // The id holds nothing of the repository's name, which can change: the name is where the item is said to live at this read.
    expect(item(renamed, ISSUE)).toMatchObject({ objectId: "7001#1", payload: { containerId: "tallybrook/ledger" } })
    // A row is a pull request when it has the member, whatever the member holds, and what a row says of a draft makes it none.
    expect(item(REPOSITORY, { ...ISSUE, pull_request: {} })).toMatchObject({ kind: "pull_request", objectId: "7001#1" })
    expect(item(REPOSITORY, { ...ISSUE, draft: true })).toMatchObject({ kind: "issue", objectId: "7001#1" })
  })

  test("writes times in the fixed form, as the version's name too", () => {
    const edges: GithubIssue = { ...ISSUE, created_at: "2026-01-01T00:00:00Z", updated_at: "2026-12-31T23:59:59Z" }
    const edited = { created_at: "2026-10-10T09:08:30Z", updated_at: "2026-10-10T09:08:40Z" }
    const readings = [
      issueEvents(REPOSITORY, edges, null, "poll"),
      issueCommentEvents(REPOSITORY, { ...ISSUE_COMMENT, ...edited }, "poll"),
      reviewCommentEvents(REPOSITORY, { ...REVIEW_COMMENT, ...edited }, "poll")
    ]
    const times = (events: SourceEvent[]): string[] => events.flatMap(({ sourceVersion, occurredAt }) => [sourceVersion, occurredAt])

    // A version is named by the time it happened, and the author's as the item's: each reading holds one time, and no other.
    expect(readings.map((events) => [...new Set(times(events))])).toEqual([
      ["2026-12-31T23:59:59.000Z"],
      ["2026-10-10T09:08:40.000Z"],
      ["2026-10-10T09:08:40.000Z"]
    ])
    // When a thing first appeared stays what it was, whatever happened to the thing since.
    expect(readings.map((events) => events.at(-1)?.payload?.createdAt)).toEqual([
      "2026-01-01T00:00:00.000Z",
      "2026-10-10T09:08:30.000Z",
      "2026-10-10T09:08:30.000Z"
    ])
  })

  test("says private for a private repository", () => {
    const open: GithubRepository = { ...REPOSITORY, private: false }
    const visibilities = (repository: GithubRepository): string[][] =>
      [
        issueEvents(repository, ISSUE, null, "poll"),
        issueCommentEvents(repository, ISSUE_COMMENT, "poll"),
        reviewCommentEvents(repository, REVIEW_COMMENT, "poll")
      ].map((events) => events.map(({ visibility }) => visibility))

    // The people an item shows are seen where the item is.
    expect(visibilities(REPOSITORY)).toEqual([
      ["private", "private", "private"],
      ["private", "private"],
      ["private", "private"]
    ])
    expect(visibilities(open)).toEqual([
      ["public", "public", "public"],
      ["public", "public"],
      ["public", "public"]
    ])
  })

  test("puts the fields in one order and leaves out those with nothing to say", () => {
    const full: GithubIssue = { ...closed("not_planned"), assignees: [THEO, MAYA], labels: ["bug", { name: "ledger" }] }
    const unassigned = { status: "open", assignee: null }

    // An item's text prints its fields in the order they stand in.
    expect(Object.entries(mapped(full).fields)).toEqual([
      ["status", "closed"],
      ["closedAs", "not planned"],
      ["assignee", "tbrandt, mokafor"],
      ["labels", "bug, ledger"],
      ["milestone", "October release"],
      ["type", "Bug"]
    ])
    // Who is assigned is said also when it is nobody; a label, a milestone and a type only where there is one.
    expect(mapped(BARE).fields).toStrictEqual(unassigned)
    expect(mapped({ ...BARE, assignees: null, milestone: null, type: null }).fields).toStrictEqual(unassigned)
    expect(mapped({ ...BARE, labels: [{ name: "bug" }] }).fields).toStrictEqual({ ...unassigned, labels: "bug" })
    expect(mapped({ ...BARE, milestone: { title: "October release" } }).fields).toStrictEqual({
      ...unassigned,
      milestone: "October release"
    })
    expect(mapped({ ...BARE, type: { name: "Bug" } }).fields).toStrictEqual({ ...unassigned, type: "Bug" })
  })

  test("says who is assigned by login and by id, and an empty list of ids for nobody", () => {
    const owned = (assignees?: GithubUser[] | null): unknown[] => {
      const { fields, refs } = mapped({ ...ISSUE, assignees })
      return [fields.assignee, refs]
    }
    const nobody = [[], null, undefined]

    expect(owned([THEO])).toStrictEqual(["tbrandt", { assignee: [THEO_REF] }])
    expect(owned([THEO, MAYA])).toStrictEqual(["tbrandt, mokafor", { assignee: [THEO_REF, MAYA_REF] }])
    // The id is GitHub's own for the account, and says nothing of a login: a login can change.
    expect(owned([{ ...THEO, login: "theo-brandt" }])).toStrictEqual(["theo-brandt", { assignee: [THEO_REF] }])
    // The list of ids is there also when it is empty, and nothing beside it: GitHub has no id for a state.
    expect(nobody.map((assignees) => owned(assignees))).toStrictEqual(nobody.map(() => [null, { assignee: [] }]))
  })

  test("says how an issue was closed in words, and never of a pull request", () => {
    const reasons = ["completed", "duplicate", "not_planned", "a_reason_github_adds"]
    const unsaid = [null, undefined]
    const pulls: GithubIssue[] = [
      { ...PULL_REQUEST, state_reason: "completed" },
      { ...OPEN_PULL_REQUEST, state: "closed", state_reason: "not_planned" }
    ]

    expect(reasons.map((reason) => mapped(closed(reason)).fields.closedAs)).toEqual([
      "completed",
      "duplicate",
      "not planned",
      "a reason github adds"
    ])
    expect(mapped({ ...BARE, state: "closed", state_reason: "not_planned" }).fields).toStrictEqual({
      status: "closed",
      closedAs: "not planned",
      assignee: null
    })
    // A close that names no reason says nothing of how: the member is left out.
    expect(unsaid.map((reason) => mapped({ ...BARE, state: "closed", state_reason: reason }).fields)).toStrictEqual(
      unsaid.map(() => ({ status: "closed", assignee: null }))
    )
    // GitHub gives an issue that was reopened a reason too, and that is no close.
    expect(mapped({ ...BARE, state_reason: "reopened" }).fields).toStrictEqual({ status: "open", assignee: null })
    expect(pulls.map((pull) => mapped(pull).fields)).toStrictEqual([
      { status: "merged", assignee: null },
      { status: "closed", assignee: null }
    ])
  })

  test("leaves the category out where the close's reason is none it knows", () => {
    const unplaced = [null, undefined, "reopened", "a reason GitHub adds"]
    const placed: [GithubIssue, string, StatusCategory][] = [
      [ISSUE, "open", "todo"],
      [closed("completed"), "closed", "done"],
      [closed("not_planned"), "closed", "canceled"],
      [closed("duplicate"), "closed", "canceled"],
      [OPEN_PULL_REQUEST, "open", "started"],
      [{ ...OPEN_PULL_REQUEST, draft: true }, "draft", "started"],
      [PULL_REQUEST, "merged", "done"],
      [{ ...OPEN_PULL_REQUEST, state: "closed" }, "closed", "canceled"]
    ]
    const stated = placed.map(([issue]) => mapped(issue)).map(({ fields, statusCategory }) => [fields.status, statusCategory])

    expect(stated).toEqual(placed.map(([, status, category]) => [status, category]))
    // The member is left out, and not null: no category is guessed, and the state itself is still said.
    expect(unplaced.map((reason) => "statusCategory" in mapped(closed(reason)))).toEqual(unplaced.map(() => false))
    expect(unplaced.map((reason) => mapped(closed(reason)).fields.status)).toEqual(unplaced.map(() => "closed"))
  })

  test("gives the close that stands the item's own category, and an earlier one none", () => {
    const first = { field: "status", from: "open", to: "closed", at: "2026-10-10T09:12:00.000Z", actorRef: THEO_REF, fromCategory: "todo" }
    const reopened = { field: "status", from: "closed", to: "open", at: "2026-10-10T09:13:00.000Z", actorRef: MAYA_REF, toCategory: "todo" }
    const last = { ...first, at: "2026-10-10T09:14:00.000Z" }
    const again: TimelineEvent = { event: "reopened", created_at: "2026-10-10T09:13:00Z", actor: MAYA }
    const closing = (at: string, reason?: string | null): TimelineEvent => ({
      event: "closed",
      created_at: at,
      actor: THEO,
      state_reason: reason
    })
    // Neither close's own event says why: GitHub showed a close as completed with no reason on its event.
    const twice = timelineOf(closing("2026-10-10T09:12:00Z", null), again, closing("2026-10-10T09:14:00Z"))
    const changes = (issue: GithubIssue, timeline: Timeline): unknown[] => mapped(issue, timeline).changes

    expect(changes(closed("completed"), twice)).toStrictEqual([first, reopened, { ...last, toCategory: "done" }])
    expect(changes(closed("not_planned"), twice)).toStrictEqual([first, reopened, { ...last, toCategory: "canceled" }])
    // An item whose own reason places it nowhere has nothing to give its close.
    expect(changes(closed(null), twice)).toStrictEqual([first, reopened, last])
    // A close keeps the category of its own reason, whatever the item says now.
    expect(changes(closed("completed"), timelineOf(closing("2026-10-10T09:12:00Z", "not_planned")))).toStrictEqual([
      { ...first, toCategory: "canceled" }
    ])
    // Only an item that is closed now has a close that stands: the timeline is read after the row, and may be ahead of it.
    expect(changes(ISSUE, timelineOf(closing("2026-10-10T09:12:00Z")))).toStrictEqual([first])
    // What stands is the last change of status: a close that was undone since is none, and another kind of change after it hides none.
    expect(changes(closed("completed"), timelineOf(closing("2026-10-10T09:12:00Z"), again))).toStrictEqual([first, reopened])
    expect(
      changes(
        closed("completed"),
        timelineOf(closing("2026-10-10T09:12:00Z"), {
          event: "labeled",
          created_at: "2026-10-10T09:12:30Z",
          actor: THEO,
          label: { name: "bug" }
        })
      )
    ).toStrictEqual([
      { ...first, toCategory: "done" },
      { field: "label", from: null, to: "bug", at: "2026-10-10T09:12:30.000Z", actorRef: THEO_REF }
    ])
  })

  test("starts the history of a pull request closed as a draft at draft", () => {
    const closing: TimelineEvent = { event: "closed", created_at: "2026-10-10T09:10:00Z", actor: THEO }
    const pull: GithubIssue = { ...OPEN_PULL_REQUEST, state: "closed" }
    const { draft: _draft, ...silent } = pull
    const began = (issue: GithubIssue): unknown => mapped(issue, timelineOf(closing)).changes.map(({ from, to }) => [from, to])

    expect(mapped({ ...pull, draft: true }, timelineOf(closing))).toMatchObject({
      fields: { status: "closed" },
      changes: [
        {
          field: "status",
          from: "draft",
          to: "closed",
          at: "2026-10-10T09:10:00.000Z",
          actorRef: THEO_REF,
          fromCategory: "started",
          toCategory: "canceled"
        }
      ]
    })
    // A row that says it is no draft, and one that says nothing of it, began as open.
    expect([pull, silent].map(began)).toEqual([[["open", "closed"]], [["open", "closed"]]])
  })

  test("prints each review after the description, a blank line apart", () => {
    const second: TimelineEvent = {
      ...REVIEW,
      user: THEO,
      state: "changes_requested",
      body: "The retry has no limit.",
      submitted_at: "2026-10-10T09:12:00Z"
    }
    const reviewed = timelineOf(
      REVIEW,
      { event: "merged", created_at: "2026-10-10T09:10:00Z", actor: MAYA },
      second,
      // A bot's review and one with nothing written under it are no part of the text.
      { ...REVIEW, user: REVIEW_HELPER },
      { ...REVIEW, body: null }
    )
    const reviews = [
      `Review by mokafor (approved, 2026-10-10 09:09): ${REVIEW.body}`,
      "Review by tbrandt (changes requested, 2026-10-10 09:12): The retry has no limit."
    ]
    const undescribed = [null, undefined, ""]
    const text = (body: string | null | undefined, timeline: Timeline | null): string => mapped({ ...PULL_REQUEST, body }, timeline).text

    expect(text("Both writes share one transaction.", reviewed)).toBe(
      `Both writes share one transaction.\n\n${reviews[0]}\n\n${reviews[1]}`
    )
    // With no description the text opens with the first review, and with neither it is empty.
    expect(undescribed.map((body) => text(body, reviewed))).toEqual(undescribed.map(() => `${reviews[0]}\n\n${reviews[1]}`))
    expect(undescribed.map((body) => text(body, timelineOf()))).toEqual(["", "", ""])
    expect(text("Both writes share one transaction.", timelineOf())).toBe("Both writes share one transaction.")
  })

  test("carries no history where no timeline was read", () => {
    const opened: GithubIssue = {
      ...OPEN_PULL_REQUEST,
      user: TIDY_BOT,
      created_at: "2026-10-10T09:02:00Z",
      updated_at: "2026-10-10T09:02:30Z"
    }
    const events = issueEvents(REPOSITORY, opened, null, "backfill")

    // What a bot opened is stored as it is now: its fields and its description, and nobody is said to have made the version.
    expect(events.at(-1)).toMatchObject({
      kind: "pull_request",
      actorRef: null,
      payload: { text: PULL_REQUEST.body, fields: { status: "open", assignee: null }, changes: [], statusCategory: "started" }
    })
    expect(events.slice(0, -1)).toStrictEqual([person(TIDY_BOT, "2026-10-10T09:02:30.000Z", true)])
    // A closed item has its category, and no close to give it to.
    expect(mapped(closed("completed"), null)).toMatchObject({ fields: { status: "closed" }, changes: [], statusCategory: "done" })
    expect(mapped(closed("completed"), timelineOf())).toMatchObject({ changes: [], statusCategory: "done" })
  })

  test("names as the actor whoever the timeline says made the version, the author of an item never changed, and else nobody", () => {
    const changed: GithubIssue = { ...BARE, updated_at: "2026-10-10T09:14:01Z" }
    const actor = (issue: GithubIssue, timeline: Timeline | null): unknown =>
      issueEvents(REPOSITORY, issue, timeline, "poll").at(-1)?.actorRef

    expect(actor(changed, { events: [], actor: MAYA })).toBe(MAYA_REF)
    // The timeline's word stands before the author's: another may have labelled an item in the second it was opened.
    expect(actor(BARE, { events: [], actor: MAYA })).toBe(MAYA_REF)
    expect([timelineOf(), null].map((timeline) => actor(BARE, timeline))).toEqual([THEO_REF, THEO_REF])
    // An item that changed since it was opened was changed by someone, and nothing says by whom.
    expect([timelineOf(), null].map((timeline) => actor(changed, timeline))).toEqual([null, null])
    expect(actor({ ...BARE, user: null }, null)).toBeNull()
  })

  test("yields one event for each person an item shows, before the item, named and timed as the item's version", () => {
    const version = "2026-10-10T09:01:30.000Z"
    // Each of the four is shown in one place alone: the author, who is assigned, whom the timeline names, and who made the version.
    const timeline: Timeline = {
      events: [{ event: "labeled", created_at: "2026-10-10T09:00:30Z", actor: REVIEW_HELPER, label: { name: "bug" } }],
      actor: TIDY_BOT
    }
    const events = issueEvents(REPOSITORY, ISSUE, timeline, "backfill")
    const again: Timeline = {
      events: [
        { event: "assigned", created_at: "2026-10-10T09:01:00Z", actor: MAYA, assignee: THEO },
        { event: "review_requested", created_at: "2026-10-10T09:01:10Z", actor: THEO, requested_reviewer: MAYA },
        { ...REVIEW, user: THEO }
      ],
      actor: MAYA
    }
    const renamed: GithubUser = { ...MAYA, login: "maya-okafor", html_url: "https://github.example/maya-okafor" }
    const shown = (issue: GithubIssue, read: Timeline | null): SourceEvent[] =>
      issueEvents(REPOSITORY, issue, read, "backfill").slice(0, -1)

    expect(events.slice(0, -1)).toStrictEqual([
      {
        source: "github",
        objectId: MAYA_REF,
        kind: "person",
        op: "upsert",
        sourceVersion: version,
        via: "backfill",
        occurredAt: version,
        actorRef: null,
        visibility: "private",
        payload: {
          url: "https://github.example/mokafor",
          createdAt: null,
          displayName: "mokafor",
          handle: "mokafor",
          email: null,
          bot: false
        }
      },
      person(THEO, version),
      // A bot that acted on an item is someone the item shows, whatever its login says.
      person(REVIEW_HELPER, version, true),
      person(TIDY_BOT, version, true)
    ])
    expect(events.at(-1)).toMatchObject({ kind: "issue", objectId: "7001#1", sourceVersion: version, occurredAt: version })
    expect(events.map((event) => sourceEventSchema.parse(event))).toStrictEqual(events)
    // Someone shown more than once comes once, where they were first shown.
    expect(shown(ISSUE, again)).toStrictEqual([person(MAYA, version), person(THEO, version)])
    expect(shown({ ...ISSUE, assignees: [THEO, MAYA, THEO] }, null)).toStrictEqual([person(MAYA, version), person(THEO, version)])
    // The timeline is read after the row: where the two name one account differently, the later reading stands.
    expect(shown(ISSUE, { events: [], actor: renamed })).toStrictEqual([person(renamed, version), person(THEO, version)])
    // An account GitHub says no address and no type of is a person with no address, and no bot.
    expect(shown({ ...BARE, user: { id: 4102, login: "tbrandt" } }, null)).toMatchObject([
      { objectId: THEO_REF, sourceVersion: "2026-10-10T09:14:00.000Z", payload: { url: null, displayName: "tbrandt", bot: false } }
    ])
    // How the item's version was come by is said of each person too.
    expect(issueEvents(REPOSITORY, ISSUE, again, "poll").map(({ via }) => via)).toEqual(["poll", "poll", "poll"])
  })

  test("yields no person for an author GitHub no longer shows", () => {
    const readings = [
      issueEvents(REPOSITORY, { ...BARE, user: null }, timelineOf(), "poll"),
      issueCommentEvents(REPOSITORY, { ...ISSUE_COMMENT, user: null }, "poll"),
      reviewCommentEvents(REPOSITORY, { ...REVIEW_COMMENT, user: null }, "poll")
    ]
    const events = readings.flat()

    // Each is one event, the thing's own: nobody is named as its author, and nobody as whoever made its version.
    expect(readings).toMatchObject([
      [{ kind: "issue", objectId: "7001#5", actorRef: null, payload: { authorName: null } }],
      [{ kind: "comment", objectId: "comment:9001", actorRef: null, payload: { authorName: null } }],
      [{ kind: "comment", objectId: "review_comment:9101", actorRef: null, payload: { authorName: null } }]
    ])
    expect(events.map((event) => sourceEventSchema.parse(event))).toStrictEqual(events)
  })

  test("maps a comment with its parent's id from the address of what it was made on", () => {
    const events = issueCommentEvents(REPOSITORY, ISSUE_COMMENT, "backfill")
    const api = "https://api.github.com"
    const parent = (address: string, repository = REPOSITORY): string =>
      commentOf(issueCommentEvents(repository, { ...ISSUE_COMMENT, issue_url: address }, "poll")).parentId

    expect(events).toStrictEqual([
      person(THEO, "2026-10-10T09:01:30.000Z"),
      {
        source: "github",
        objectId: "comment:9001",
        kind: "comment",
        op: "upsert",
        sourceVersion: "2026-10-10T09:01:30.000Z",
        via: "backfill",
        occurredAt: "2026-10-10T09:01:30.000Z",
        actorRef: THEO_REF,
        visibility: "private",
        payload: {
          url: "https://github.example/tallybrook/ledger-service/issues/1#issuecomment-9001",
          createdAt: "2026-10-10T09:01:30.000Z",
          authorName: "tbrandt",
          parentId: "7001#1",
          text: "I can reproduce it: the total is null when the lines are empty."
        }
      }
    ])
    expect(events.map((event) => sourceEventSchema.parse(event))).toStrictEqual(events)
    // A comment on a pull request names it at the address of an issue: the two share one series of numbers.
    expect(parent(`${api}/repos/tallybrook/ledger-service/issues/2969`)).toBe("7001#2969")
    expect(parent(`${api}/repositories/7001/issues/12`)).toBe("7001#12")
    // The number is read as a number, as the parent's own row gives it.
    expect(parent(`${api}/repositories/7001/issues/0012`)).toBe("7001#12")
    // The parent is named as its own event names it: by the id of the repository that was read, and by the address's number alone.
    expect(parent(`${api}/repos/tallybrook/ledger-service/issues/1`, { ...REPOSITORY, id: 7002 })).toBe("7002#1")
    expect(issueCommentEvents(REPOSITORY, ISSUE_COMMENT, "poll").map(({ via }) => via)).toEqual(["poll", "poll"])
  })

  test("opens a review comment's text with the file and the line, and with the file alone when it has no line", () => {
    const events = reviewCommentEvents(REPOSITORY, REVIEW_COMMENT, "backfill")
    const { line: _line, ...unplaced } = REVIEW_COMMENT
    const body = "This insert should take the invoice id as its idempotency key."

    expect(events).toStrictEqual([
      person(MAYA, "2026-10-10T09:08:00.000Z"),
      {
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
          text: `src/ledger/write.ts:42\n${body}`
        }
      }
    ])
    expect(events.map((event) => sourceEventSchema.parse(event))).toStrictEqual(events)
    // Where GitHub names no line, by null or by leaving the member out, the file alone says where the comment stands.
    expect(
      [{ ...REVIEW_COMMENT, line: null }, unplaced].map((comment) => commentOf(reviewCommentEvents(REPOSITORY, comment, "poll")).text)
    ).toEqual([`src/ledger/write.ts\n${body}`, `src/ledger/write.ts\n${body}`])
    expect(reviewCommentEvents(REPOSITORY, REVIEW_COMMENT, "poll").map(({ via }) => via)).toEqual(["poll", "poll"])
  })

  test("takes a comment with no body as an empty text", () => {
    const unsaid = [null, undefined, ""]

    expect(unsaid.map((body) => commentOf(issueCommentEvents(REPOSITORY, { ...ISSUE_COMMENT, body }, "poll")).text)).toEqual(["", "", ""])
    // Where a comment on a diff says nothing, its text is where it was made.
    expect(unsaid.map((body) => commentOf(reviewCommentEvents(REPOSITORY, { ...REVIEW_COMMENT, body }, "poll")).text)).toEqual(
      unsaid.map(() => "src/ledger/write.ts:42\n")
    )
  })
})
