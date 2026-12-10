import { describe, expect, test } from "vitest"
import { fieldChangeSchema, type StatusCategory } from "../../../src/connectors/contract"
import {
  categoryOf,
  changesOf,
  reviewsText,
  statusOf,
  type FieldChange,
  type ItemKind,
  type Status
} from "../../../src/connectors/github/history"
import type { GithubIssue, TimelineEvent } from "../../../src/connectors/github/schemas"
import { ISSUE, MAYA, PULL_REQUEST, PULL_REQUEST_EVENTS, REVIEW, REVIEW_HELPER, THEO, TIDY_BOT } from "./support"

const MAYA_REF = "github:user:4101"
const THEO_REF = "github:user:4102"

/** Theo's close of an item at twelve minutes past nine, for the reason given. */
function closing(reason?: string | null): TimelineEvent {
  return { event: "closed", created_at: "2026-10-10T09:12:00Z", actor: THEO, state_reason: reason }
}

/** The changes of status a timeline records, a line each: the state on each side, then each side's category, "none" for one left out. */
function moves(kind: ItemKind, events: readonly TimelineEvent[], draft = false): string[] {
  return changesOf(kind, events, draft).changes.flatMap(({ field, from, to, fromCategory, toCategory }) =>
    field === "status" ? [`${from} to ${to}, ${fromCategory ?? "none"} to ${toCategory ?? "none"}`] : []
  )
}

describe("the reading of a GitHub item's history", () => {
  test("places every state in one of five categories, and a close with no known reason in none", () => {
    const placed: [ItemKind, Status, string | null | undefined, StatusCategory | null][] = [
      ["issue", "open", null, "todo"],
      ["issue", "open", "reopened", "todo"],
      ["issue", "closed", "completed", "done"],
      ["issue", "closed", "not_planned", "canceled"],
      ["issue", "closed", "duplicate", "canceled"],
      ["issue", "closed", "reopened", null],
      ["issue", "closed", "a reason GitHub adds", null],
      ["issue", "closed", null, null],
      ["issue", "closed", undefined, null],
      ["pull_request", "open", null, "started"],
      ["pull_request", "draft", null, "started"],
      ["pull_request", "merged", null, "done"],
      ["pull_request", "closed", null, "canceled"],
      // A pull request that was closed and not merged is canceled, whatever its close says of itself.
      ["pull_request", "closed", "completed", "canceled"]
    ]

    expect(placed.map(([kind, status, reason]) => categoryOf(kind, status, reason))).toEqual(placed.map(([, , , category]) => category))
  })

  test("says what state an item is in now", () => {
    const open: GithubIssue = { ...PULL_REQUEST, state: "open", pull_request: { merged_at: null } }
    const closed: GithubIssue = { ...open, state: "closed" }

    expect(statusOf(ISSUE)).toBe("open")
    expect(statusOf({ ...ISSUE, state: "closed", state_reason: "completed" })).toBe("closed")
    expect(statusOf(PULL_REQUEST)).toBe("merged")
    expect([open, { ...open, pull_request: {} }, { ...open, draft: true }].map(statusOf)).toEqual(["open", "open", "draft"])
    // A draft that was closed is closed: only an open pull request is still being drafted.
    expect([closed, { ...closed, pull_request: {} }, { ...closed, draft: true }].map(statusOf)).toEqual(["closed", "closed", "closed"])
  })

  test("reads the timeline of a pull request that was made ready, approved and merged as changes the contract takes", () => {
    const { changes, people } = changesOf("pull_request", PULL_REQUEST_EVENTS, false)

    expect(changes).toStrictEqual([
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
    ])
    expect(changes.map((change) => fieldChangeSchema.parse(change))).toStrictEqual(changes)
    expect(people).toEqual([THEO, THEO, MAYA, MAYA, MAYA, MAYA])
    expect(changesOf("pull_request", [], false)).toEqual({ changes: [], people: [] })
  })

  test("writes an assignment as one change a person, with the person's id on the side that names them", () => {
    const events: TimelineEvent[] = [
      { event: "assigned", created_at: "2026-10-10T09:01:00Z", actor: MAYA, assignee: THEO },
      { event: "assigned", created_at: "2026-10-10T09:01:00Z", actor: MAYA, assignee: MAYA },
      { event: "unassigned", created_at: "2026-10-10T09:02:00Z", actor: THEO, assignee: THEO }
    ]
    const changes = changesOf("issue", events, false).changes

    expect(changes).toStrictEqual([
      { field: "assignee", from: null, to: "tbrandt", at: "2026-10-10T09:01:00.000Z", actorRef: MAYA_REF, fromRef: null, toRef: THEO_REF },
      { field: "assignee", from: null, to: "mokafor", at: "2026-10-10T09:01:00.000Z", actorRef: MAYA_REF, fromRef: null, toRef: MAYA_REF },
      { field: "assignee", from: "tbrandt", to: null, at: "2026-10-10T09:02:00.000Z", actorRef: THEO_REF, fromRef: THEO_REF, toRef: null }
    ])
    expect(changes.map((change) => fieldChangeSchema.parse(change))).toStrictEqual(changes)
  })

  test("writes a label, a milestone, a rename and a review request", () => {
    const rename = { from: "Document the flag", to: "Document the ledger write flag" }
    const events: TimelineEvent[] = [
      { event: "labeled", created_at: "2026-10-10T09:00:30Z", actor: MAYA, label: { name: "bug" } },
      { event: "unlabeled", created_at: "2026-10-10T09:00:40Z", actor: MAYA, label: { name: "bug" } },
      { event: "milestoned", created_at: "2026-10-10T09:00:50Z", actor: MAYA, milestone: { title: "October release" } },
      { event: "demilestoned", created_at: "2026-10-10T09:01:00Z", actor: MAYA, milestone: { title: "October release" } },
      { event: "renamed", created_at: "2026-10-10T09:01:10Z", actor: THEO, rename },
      { event: "review_requested", created_at: "2026-10-10T09:07:00Z", actor: THEO, requested_reviewer: MAYA },
      { event: "review_request_removed", created_at: "2026-10-10T09:07:10Z", actor: THEO, requested_reviewer: MAYA }
    ]
    const changes = changesOf("pull_request", events, false).changes

    // Each names what it adds on the side after it and what it takes away on the side before; none carries an id for either side.
    expect(changes).toStrictEqual([
      { field: "label", from: null, to: "bug", at: "2026-10-10T09:00:30.000Z", actorRef: MAYA_REF },
      { field: "label", from: "bug", to: null, at: "2026-10-10T09:00:40.000Z", actorRef: MAYA_REF },
      { field: "milestone", from: null, to: "October release", at: "2026-10-10T09:00:50.000Z", actorRef: MAYA_REF },
      { field: "milestone", from: "October release", to: null, at: "2026-10-10T09:01:00.000Z", actorRef: MAYA_REF },
      { field: "title", from: rename.from, to: rename.to, at: "2026-10-10T09:01:10.000Z", actorRef: THEO_REF },
      { field: "reviewer", from: null, to: "mokafor", at: "2026-10-10T09:07:00.000Z", actorRef: THEO_REF },
      { field: "reviewer", from: "mokafor", to: null, at: "2026-10-10T09:07:10.000Z", actorRef: THEO_REF }
    ])
  })

  test("writes nothing for a review request made of a team", () => {
    const ofTeam: TimelineEvent[] = [
      { event: "review_requested", created_at: "2026-10-10T09:07:00Z", actor: THEO },
      { event: "review_requested", created_at: "2026-10-10T09:07:00Z", actor: THEO, requested_reviewer: null },
      { event: "review_request_removed", created_at: "2026-10-10T09:07:10Z", actor: THEO }
    ]

    // Who asked is still someone the timeline names.
    expect(changesOf("pull_request", ofTeam, false)).toEqual({ changes: [], people: [THEO, THEO, THEO] })
  })

  test("gives each close the category of its own reason, and leaves out one it cannot place", () => {
    const closed = { field: "status", from: "open", to: "closed", at: "2026-10-10T09:12:00.000Z", actorRef: THEO_REF, fromCategory: "todo" }
    const close = (reason?: string | null): FieldChange[] => changesOf("issue", [closing(reason)], false).changes
    const unplaced = [null, undefined, "reopened", "a reason GitHub adds"]
    const again: TimelineEvent = { event: "closed", created_at: "2026-10-10T09:13:00Z", actor: MAYA, state_reason: "not_planned" }

    expect(close("not_planned")).toStrictEqual([{ ...closed, toCategory: "canceled" }])
    expect(close("duplicate")).toStrictEqual([{ ...closed, toCategory: "canceled" }])
    expect(close("completed")).toStrictEqual([{ ...closed, toCategory: "done" }])
    // The member is left out, and not null: null would say that the side itself is empty.
    expect(unplaced.map((reason) => close(reason))).toStrictEqual(unplaced.map(() => [closed]))
    expect(close(null).map((change) => fieldChangeSchema.parse(change))).toStrictEqual([closed])
    // An issue closed a second time, for another reason, changes its category and not its state: that close is written too.
    expect(moves("issue", [closing("completed"), again])).toEqual(["open to closed, todo to done", "closed to closed, done to canceled"])
  })

  test("has a reopening leave the category of the close it undoes", () => {
    const reopened = { field: "status", from: "closed", to: "open", at: "2026-10-10T09:13:00.000Z", actorRef: MAYA_REF, toCategory: "todo" }
    const again: TimelineEvent = { event: "reopened", created_at: "2026-10-10T09:13:00Z", actor: MAYA }
    const reopen = (reason: string | null): FieldChange[] => changesOf("issue", [closing(reason), again], false).changes.slice(1)
    const twice: TimelineEvent[] = [
      closing("not_planned"),
      again,
      { event: "closed", created_at: "2026-10-10T09:14:00Z", actor: THEO, state_reason: "completed" },
      { event: "reopened", created_at: "2026-10-10T09:15:00Z", actor: MAYA },
      { event: "closed", created_at: "2026-10-10T09:16:00Z", actor: THEO }
    ]

    expect(reopen("not_planned")).toStrictEqual([{ ...reopened, fromCategory: "canceled" }])
    expect(reopen("completed")).toStrictEqual([{ ...reopened, fromCategory: "done" }])
    // A close that was placed nowhere leaves nothing to say of that side.
    expect(reopen(null)).toStrictEqual([reopened])
    expect(moves("issue", twice)).toEqual([
      "open to closed, todo to canceled",
      "closed to open, canceled to todo",
      "open to closed, todo to done",
      "closed to open, done to todo",
      "open to closed, todo to none"
    ])
    expect(moves("pull_request", twice.slice(0, 2))).toEqual(["open to closed, started to canceled", "closed to open, canceled to started"])
  })

  test("drops the close that belongs to a merge: one of the merge's second, before it or after it and adjacent or not, and one of a later second", () => {
    const merged: TimelineEvent = { event: "merged", created_at: "2026-10-10T09:10:00Z", actor: MAYA }
    const closed: TimelineEvent = { event: "closed", created_at: "2026-10-10T09:10:00Z", actor: MAYA }
    const later: TimelineEvent = { event: "closed", created_at: "2026-10-10T09:10:01Z", actor: MAYA }
    const between: TimelineEvent = { event: "unlabeled", created_at: "2026-10-10T09:10:00Z", actor: MAYA, label: { name: "ledger" } }
    const timelines = [
      [closed, merged],
      [merged, closed],
      [closed, between, merged],
      [merged, between, closed],
      [merged, later],
      [merged, between, later],
      [closed, merged, later]
    ]

    expect(timelines.map((events) => moves("pull_request", events))).toEqual(timelines.map(() => ["open to merged, started to done"]))
  })

  test("keeps the close and the reopening that came before a merge", () => {
    const events: TimelineEvent[] = [
      { event: "closed", created_at: "2026-10-10T09:09:59Z", actor: THEO },
      { event: "reopened", created_at: "2026-10-10T09:10:00Z", actor: THEO },
      { event: "merged", created_at: "2026-10-10T09:10:05Z", actor: MAYA },
      { event: "closed", created_at: "2026-10-10T09:10:07Z", actor: MAYA }
    ]

    expect(moves("pull_request", events)).toEqual([
      "open to closed, started to canceled",
      "closed to open, canceled to started",
      "open to merged, started to done"
    ])
  })

  test("starts a pull request's history at draft when it was first made ready for review, at open when it was first turned into a draft, and with neither at what its row says", () => {
    const closed: TimelineEvent = { event: "closed", created_at: "2026-10-10T09:10:00Z", actor: THEO }
    const ready: TimelineEvent = { event: "ready_for_review", created_at: "2026-10-10T09:07:00Z", actor: THEO }
    const turned: TimelineEvent = { event: "convert_to_draft", created_at: "2026-10-10T09:08:00Z", actor: THEO }
    const labeled: TimelineEvent = { event: "labeled", created_at: "2026-10-10T09:06:30Z", actor: THEO, label: { name: "ledger" } }
    const rows = [true, false]

    expect(moves("pull_request", [closed], true)).toEqual(["draft to closed, started to canceled"])
    expect(moves("pull_request", [closed], false)).toEqual(["open to closed, started to canceled"])
    // Where the timeline says how the pull request began, the row is not asked: it says what the pull request is now.
    expect(rows.map((draft) => moves("pull_request", [ready], draft))).toEqual(rows.map(() => ["draft to open, started to started"]))
    expect(rows.map((draft) => moves("pull_request", [turned], draft))).toEqual(rows.map(() => ["open to draft, started to started"]))
    // Of the two, the first says it, wherever in the timeline it stands.
    expect(rows.map((draft) => moves("pull_request", [labeled, ready, turned], draft))).toEqual(
      rows.map(() => ["draft to open, started to started", "open to draft, started to started"])
    )
    expect(rows.map((draft) => moves("pull_request", [labeled, turned, ready], draft))).toEqual(
      rows.map(() => ["open to draft, started to started", "draft to open, started to started"])
    )
    expect(moves("issue", [closed], false)).toEqual(["open to closed, todo to none"])
  })

  // A pull request stays a draft while it is closed: its row says so, and nothing in a timeline says that a reopening ends it.
  test("reopens a pull request that was closed as a draft as the draft it still is, and one made ready before as open", () => {
    const closed: TimelineEvent = { event: "closed", created_at: "2026-10-10T09:10:00Z", actor: THEO }
    const reopened: TimelineEvent = { event: "reopened", created_at: "2026-10-10T09:11:00Z", actor: THEO }
    const ready: TimelineEvent = { event: "ready_for_review", created_at: "2026-10-10T09:12:00Z", actor: THEO }
    const turned: TimelineEvent = { event: "convert_to_draft", created_at: "2026-10-10T09:09:00Z", actor: THEO }
    const early: TimelineEvent = { event: "ready_for_review", created_at: "2026-10-10T09:09:00Z", actor: THEO }

    expect(moves("pull_request", [closed, reopened], true)).toEqual([
      "draft to closed, started to canceled",
      "closed to draft, canceled to started"
    ])
    expect(moves("pull_request", [closed, reopened, ready], false)).toEqual([
      "draft to closed, started to canceled",
      "closed to draft, canceled to started",
      "draft to open, started to started"
    ])
    expect(moves("pull_request", [turned, closed, reopened], false)).toEqual([
      "open to draft, started to started",
      "draft to closed, started to canceled",
      "closed to draft, canceled to started"
    ])
    expect(moves("pull_request", [early, closed, reopened], true)).toEqual([
      "draft to open, started to started",
      "open to closed, started to canceled",
      "closed to open, canceled to started"
    ])
  })

  test("keeps two changes of one second in the timeline's order", () => {
    const on: TimelineEvent = { event: "labeled", created_at: "2026-10-10T09:01:00Z", actor: MAYA, label: { name: "bug" } }
    const off: TimelineEvent = { event: "unlabeled", created_at: "2026-10-10T09:01:00Z", actor: MAYA, label: { name: "bug" } }
    const earlier: TimelineEvent = { event: "labeled", created_at: "2026-10-10T09:00:00Z", actor: MAYA, label: { name: "ledger" } }
    const sides = (events: TimelineEvent[]): unknown[] => changesOf("issue", events, false).changes.map(({ from, to }) => [from, to])

    expect(sides([on, off])).toEqual([
      [null, "bug"],
      ["bug", null]
    ])
    expect(sides([off, on])).toEqual([
      ["bug", null],
      [null, "bug"]
    ])
    // Nothing is put in an order of its own: a change the timeline gives after a later one stays after it.
    expect(sides([off, on, earlier])).toEqual([
      ["bug", null],
      [null, "bug"],
      [null, "ledger"]
    ])
  })

  test("writes an approval and a request for changes as a review change, a dismissed review as since dismissed, and one that only comments or is of a state it does not know as none", () => {
    const events: TimelineEvent[] = [
      REVIEW,
      { ...REVIEW, user: THEO, state: "changes_requested", submitted_at: "2026-10-10T09:12:00Z" },
      { ...REVIEW, state: "dismissed", submitted_at: "2026-10-10T09:13:00Z" },
      { ...REVIEW, state: "commented", submitted_at: "2026-10-10T09:14:00Z" },
      { ...REVIEW, state: "awaiting_author", submitted_at: "2026-10-10T09:15:00Z" },
      // A bot's approval is one like any other: only what a bot wrote is left out, of the item's text.
      { ...REVIEW, user: REVIEW_HELPER, submitted_at: "2026-10-10T09:16:00Z" }
    ]
    const changes = changesOf("pull_request", events, false).changes

    expect(changes).toStrictEqual([
      { field: "review", from: null, to: "approved by mokafor", at: "2026-10-10T09:09:00.000Z", actorRef: MAYA_REF },
      { field: "review", from: null, to: "changes requested by tbrandt", at: "2026-10-10T09:12:00.000Z", actorRef: THEO_REF },
      { field: "review", from: null, to: "review by mokafor, since dismissed", at: "2026-10-10T09:13:00.000Z", actorRef: MAYA_REF },
      { field: "review", from: null, to: "approved by review-helper", at: "2026-10-10T09:16:00.000Z", actorRef: "github:user:4901" }
    ])
  })

  test("names a reviewer GitHub no longer shows as someone, in the change and in the text", () => {
    const unshown: TimelineEvent[] = [
      { ...REVIEW, user: null, body: "Fine." },
      { ...REVIEW, user: null, state: "changes_requested", body: null },
      { ...REVIEW, user: null, state: "dismissed", body: null }
    ]
    const { changes, people } = changesOf("pull_request", unshown, false)

    expect(changes.map(({ to, actorRef }) => [to, actorRef])).toEqual([
      ["approved by someone", null],
      ["changes requested by someone", null],
      ["review by someone, since dismissed", null]
    ])
    expect(people).toEqual([])
    expect(reviewsText(unshown)).toEqual(["Review by someone (approved, 2026-10-10 09:09): Fine."])
  })

  test("names everyone the events it read name, and nobody where GitHub no longer shows who did a thing", () => {
    const at = "2026-10-10T09:07:00Z"
    const events: TimelineEvent[] = [
      { event: "review_requested", created_at: at, actor: THEO, requested_reviewer: MAYA },
      { event: "assigned", created_at: at, actor: MAYA, assignee: THEO },
      { event: "labeled", created_at: at, actor: TIDY_BOT, label: { name: "ledger" } },
      // A review that only comments is no change, and whoever wrote it is still someone the item shows.
      { ...REVIEW, user: REVIEW_HELPER, state: "commented" },
      { event: "unlabeled", created_at: at, actor: null, label: { name: "ledger" } },
      { event: "renamed", created_at: at, rename: { from: "Add the write path", to: "Add the ledger write path" } },
      { event: "merged", created_at: at, actor: MAYA },
      { event: "closed", created_at: at, actor: THEO }
    ]
    const { changes, people } = changesOf("pull_request", events, false)

    // Whoever did a thing stands before whoever it was done to, and each as often as the timeline names them.
    expect(people).toEqual([THEO, MAYA, MAYA, THEO, TIDY_BOT, REVIEW_HELPER, MAYA, THEO])
    expect(changes.map(({ field, actorRef }) => [field, actorRef])).toEqual([
      ["reviewer", THEO_REF],
      ["assignee", MAYA_REF],
      ["label", "github:user:4900"],
      ["label", null],
      ["title", null],
      ["status", MAYA_REF]
    ])
  })

  test("prints a review under who wrote it, how it ended and when", () => {
    const events: TimelineEvent[] = [
      { event: "ready_for_review", created_at: "2026-10-10T09:07:00Z", actor: THEO },
      REVIEW,
      { ...REVIEW, state: "changes_requested", body: "Two things first.\n\nThe retry has no limit.", submitted_at: "2026-10-10T09:12:59Z" },
      { ...REVIEW, user: THEO, state: "commented", body: "One question on the retry.", submitted_at: "2026-10-10T23:59:59Z" },
      { event: "merged", created_at: "2026-10-10T09:10:00Z", actor: MAYA },
      { ...REVIEW, user: THEO, state: "dismissed", body: "This cannot go in as it is.", submitted_at: "2026-10-09T08:00:00Z" }
    ]

    // One text a review, in the timeline's order; the time is GitHub's own, cut to its minute.
    expect(reviewsText(events)).toEqual([
      "Review by mokafor (approved, 2026-10-10 09:09): Good to merge once the ledger write shares the transaction with the legacy write.",
      "Review by mokafor (changes requested, 2026-10-10 09:12): Two things first.\n\nThe retry has no limit.",
      "Review by tbrandt (commented, 2026-10-10 23:59): One question on the retry.",
      "Review by tbrandt (dismissed, 2026-10-09 08:00): This cannot go in as it is."
    ])
    expect(reviewsText([])).toEqual([])
  })

  test("prints a state it does not know as GitHub writes it, with spaces", () => {
    // The last is a word like any other, though every object has a member of that name.
    const states = ["awaiting_author", "awaiting_the_author", "APPROVED", "constructor"]
    const printed = states.map((state) => reviewsText([{ ...REVIEW, state, body: "Fine." }]))

    expect(printed).toEqual([
      ["Review by mokafor (awaiting author, 2026-10-10 09:09): Fine."],
      ["Review by mokafor (awaiting the author, 2026-10-10 09:09): Fine."],
      ["Review by mokafor (APPROVED, 2026-10-10 09:09): Fine."],
      ["Review by mokafor (constructor, 2026-10-10 09:09): Fine."]
    ])
  })

  test("prints no review that is empty, only spaces, or a bot's", () => {
    const silent: TimelineEvent[] = [
      { event: "reviewed", user: MAYA, state: "approved", submitted_at: "2026-10-10T09:09:00Z" },
      { ...REVIEW, body: null },
      { ...REVIEW, body: "" },
      { ...REVIEW, body: "   " },
      { ...REVIEW, body: " \n\t" },
      { ...REVIEW, user: TIDY_BOT },
      { ...REVIEW, user: REVIEW_HELPER }
    ]

    expect(reviewsText(silent)).toEqual([])
    // One that says anything is printed as it was written, with the spaces around its words.
    expect(reviewsText([{ ...REVIEW, body: " Fine.\n" }])).toEqual(["Review by mokafor (approved, 2026-10-10 09:09):  Fine.\n"])
    // A bot is told by its type alone: what a person whose login ends as an app's does wrote is printed.
    expect(reviewsText([{ ...REVIEW, user: { ...MAYA, login: "mokafor[bot]" }, body: "Fine." }])).toEqual([
      "Review by mokafor[bot] (approved, 2026-10-10 09:09): Fine."
    ])
  })
})
