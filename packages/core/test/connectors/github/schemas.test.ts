import { describe, expect, test } from "vitest"
import type { z } from "zod"
import * as schemas from "../../../src/connectors/github/schemas"
import {
  contentsSchema,
  GITHUB_TIME,
  issueCommentSchema,
  issueSchema,
  meSchema,
  messageSchema,
  repositorySchema,
  reviewCommentSchema,
  rowLabelsSchema,
  rowsSchema,
  timelineActSchema,
  timelineEventSchema,
  treeSchema,
  userSchema,
  type TimelineEvent
} from "../../../src/connectors/github/schemas"
import { readItems } from "../../../src/connectors/transport"
import { ISSUE, ISSUE_COMMENT, MAYA, PULL_REQUEST, REPOSITORY, REVIEW_COMMENT, THEO } from "./support"

// A page's rows are handed on as they came, so `rowsSchema` drops no member: the test of a page says what it does. The members of
// `contentsSchema` are the names a query gave them, so a reply never has one more: a test of its own reads one.
type SchemaName = Exclude<keyof typeof schemas, "GITHUB_TIME" | "rowsSchema" | "contentsSchema">

/** Where the addresses of the made-up repository begin at GitHub's API. */
const API = "https://api.github.com/repos/tallybrook/ledger-service"
const AT = "2026-10-10T09:07:00Z"

/** One event of each name this connector reads, in the order the schema names them, each with every member it reads of it. */
const EVENTS: TimelineEvent[] = [
  { event: "assigned", created_at: AT, actor: MAYA, assignee: THEO },
  { event: "unassigned", created_at: AT, actor: MAYA, assignee: THEO },
  { event: "labeled", created_at: AT, actor: MAYA, label: { name: "bug" } },
  { event: "unlabeled", created_at: AT, actor: MAYA, label: { name: "bug" } },
  { event: "milestoned", created_at: AT, actor: MAYA, milestone: { title: "October release" } },
  { event: "demilestoned", created_at: AT, actor: MAYA, milestone: { title: "October release" } },
  { event: "renamed", created_at: AT, actor: MAYA, rename: { from: "Document the flag", to: "Document the ledger write flag" } },
  { event: "closed", created_at: AT, actor: THEO, state_reason: "not_planned" },
  { event: "reopened", created_at: AT, actor: THEO },
  { event: "merged", created_at: AT, actor: MAYA },
  { event: "convert_to_draft", created_at: AT, actor: THEO },
  { event: "ready_for_review", created_at: AT, actor: THEO },
  { event: "review_requested", created_at: AT, actor: THEO, requested_reviewer: MAYA },
  { event: "review_request_removed", created_at: AT, actor: THEO, requested_reviewer: MAYA },
  { event: "reviewed", user: MAYA, state: "approved", body: "Good to merge once both writes share a transaction.", submitted_at: AT }
]

const GIT_ID = "0123456789abcdef0123456789abcdef01234567"

/** For each schema of the file, values it reads that hold no member but those it reads: read, each comes out as it went in. */
const SAMPLES: Record<SchemaName, readonly unknown[]> = {
  userSchema: [MAYA, THEO],
  issueSchema: [ISSUE, PULL_REQUEST],
  issueCommentSchema: [ISSUE_COMMENT],
  reviewCommentSchema: [REVIEW_COMMENT],
  rowLabelsSchema: [{ id: ISSUE.id, number: ISSUE.number, updated_at: ISSUE.updated_at }],
  repositorySchema: [REPOSITORY],
  codeRepositorySchema: [
    { ...REPOSITORY, node_id: "R_5501", html_url: "https://github.example/tallybrook/ledger-service", default_branch: "main" }
  ],
  branchSchema: [{ commit: { sha: GIT_ID, commit: { committer: { date: AT }, tree: { sha: GIT_ID } } } }],
  treeSchema: [
    {
      truncated: false,
      tree: [
        { path: "src", mode: "040000", type: "tree", sha: GIT_ID },
        { path: "src/ledger.ts", mode: "100644", type: "blob", sha: GIT_ID, size: 412 }
      ]
    }
  ],
  queryErrorsSchema: [{}, { errors: [{ type: "FORBIDDEN" }] }],
  meSchema: [{ id: MAYA.id, login: MAYA.login }],
  messageSchema: [{ message: "Not Found" }],
  timelineEventSchema: EVENTS,
  timelineActSchema: [
    { event: "commented", created_at: AT, actor: THEO, user: THEO },
    { event: "reviewed", submitted_at: AT, user: MAYA }
  ]
}
const NAMES = Object.keys(SAMPLES) as SchemaName[]

/** Where a value does not fit a schema, as the connector tells a misfit; undefined for a value that fits. */
function misfitAt(schema: z.ZodType, value: unknown): string | undefined {
  return readItems([value], schema).misfits[0]?.path
}

/** The value with a member more in every object it holds, as a reply has them the day GitHub's API grows. */
function grown(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(grown)
  if (typeof value !== "object" || value === null) return value
  return { ...Object.fromEntries(Object.entries(value).map(([name, member]) => [name, grown(member)])), something_new: 1 }
}

/** What every schema of the file makes of its samples, once each went through `written`. */
function readAll(written: (sample: unknown) => unknown): Record<string, unknown[]> {
  return Object.fromEntries(NAMES.map((name) => [name, SAMPLES[name].map((sample) => schemas[name].parse(written(sample)))]))
}

/** The sample without one of its members. */
function without(sample: object, member: string): object {
  return Object.fromEntries(Object.entries(sample).filter(([name]) => name !== member))
}

/** For each member of a sample, what its schema takes in the member's place: nothing, null, either, or neither. */
function leniency(schema: z.ZodType, sample: object): Record<string, string> {
  return Object.fromEntries(
    Object.keys(sample).map((member) => {
      const leftOut = misfitAt(schema, without(sample, member)) === undefined ? ["left out"] : []
      const empty = misfitAt(schema, { ...sample, [member]: null }) === undefined ? ["null"] : []
      return [member, [...leftOut, ...empty].join(" or ") || "needed"]
    })
  )
}

describe("the reading of GitHub's replies", () => {
  test("takes an issue as the reference shows one, and passes a member it does not read", () => {
    const listed = {
      ...ISSUE,
      node_id: "I_81001",
      url: `${API}/issues/1`,
      repository_url: API,
      labels_url: `${API}/issues/1/labels{/name}`,
      comments_url: `${API}/issues/1/comments`,
      events_url: `${API}/issues/1/events`,
      timeline_url: `${API}/issues/1/timeline`,
      user: { ...MAYA, node_id: "U_4101", avatar_url: "https://github.example/avatars/4101", site_admin: false },
      labels: [{ id: 501, node_id: "LA_501", url: `${API}/labels/bug`, name: "bug", description: null, color: "d73a4a", default: true }],
      assignees: [{ ...THEO, node_id: "U_4102", site_admin: false }],
      milestone: { id: 301, number: 1, state: "open", title: "October release", open_issues: 4, closed_issues: 8, due_on: null },
      type: { id: 201, name: "Bug", description: null, color: "red" },
      locked: false,
      active_lock_reason: null,
      comments: 1,
      closed_at: null,
      closed_by: null,
      author_association: "MEMBER",
      reactions: { total_count: 0 },
      sub_issues_summary: { total: 0, completed: 0, percent_completed: 0 },
      performed_via_github_app: null
    }

    expect(issueSchema.parse(listed)).toEqual(ISSUE)
    // The version before `2026-03-10` named the first assignee a second time: a row reads the same with that member and without.
    expect(issueSchema.parse({ ...listed, assignee: listed.assignees[0] })).toEqual(ISSUE)
  })

  test("reads each row and each reply as it is written, also with a member more at every level", () => {
    expect(readAll((sample) => sample)).toEqual(SAMPLES)
    expect(readAll(grown)).toEqual(SAMPLES)
  })

  test("reads the contents a query asked for under the names it gave them: a text, one that is no text, one too long and one not there", () => {
    const node = {
      b0: { text: "export {}\n", isTruncated: false },
      b1: { text: null, isTruncated: false },
      b2: { text: "export", isTruncated: true },
      b3: null
    }

    expect(contentsSchema.parse({ node })).toEqual({ node })
    // An object that is no file has neither member.
    expect(contentsSchema.parse({ node: { b0: {} } })).toEqual({ node: { b0: {} } })
    expect(misfitAt(contentsSchema, { node: null })).toBe("node")
  })

  // An id that is not one never reaches a query, whose text it is written into.
  test("takes no id of git's that is anything but its 40 or 64 digits", () => {
    const entry = (sha: string): unknown => ({ truncated: false, tree: [{ path: "a.ts", mode: "100644", type: "blob", sha, size: 1 }] })
    const wrong = [GIT_ID.slice(1), `${GIT_ID}0`, GIT_ID.toUpperCase(), `${GIT_ID.slice(1)}"`, ""]

    expect([GIT_ID, "a".repeat(64)].map((sha) => misfitAt(treeSchema, entry(sha)))).toEqual([undefined, undefined])
    expect(wrong.map((sha) => misfitAt(treeSchema, entry(sha)))).toEqual(wrong.map(() => "tree.0.sha"))
  })

  test("takes a pull request, merged or not, and a draft", () => {
    const open = { ...PULL_REQUEST, state: "open", pull_request: { merged_at: null } }
    const unsaid = { ...open, pull_request: {} }
    const draft = { ...open, draft: true }
    const address = PULL_REQUEST.html_url
    const listed = { url: `${API}/pulls/3`, html_url: address, diff_url: `${address}.diff`, patch_url: `${address}.patch` }

    expect([PULL_REQUEST, open, unsaid, draft].map((row) => issueSchema.parse(row))).toEqual([PULL_REQUEST, open, unsaid, draft])
    // Of what the list says of the pull request itself, only when it was merged is read.
    expect(issueSchema.parse({ ...open, pull_request: { ...listed, merged_at: AT } }).pull_request).toEqual({ merged_at: AT })
    expect(misfitAt(issueSchema, { ...open, draft: "yes" })).toBe("draft")
    expect(misfitAt(issueSchema, { ...open, pull_request: true })).toBe("pull_request")
    expect(misfitAt(issueSchema, { ...open, pull_request: { merged_at: "yesterday" } })).toBe("pull_request.merged_at")
  })

  test("takes labels as texts and as objects, and assignees that are null or left out", () => {
    const labels = ["bug", { name: "ledger" }]
    const neither = [7, null, { title: "bug" }, { name: 7 }]

    expect(issueSchema.parse({ ...ISSUE, labels }).labels).toEqual(labels)
    expect(issueSchema.parse({ ...ISSUE, assignees: null }).assignees).toBeNull()
    expect(issueSchema.parse(without(ISSUE, "assignees")).assignees).toBeUndefined()
    // A label that is neither, and an assignee who is no person, are told by their place in the list.
    expect(neither.map((label) => misfitAt(issueSchema, { ...ISSUE, labels: ["bug", label] }))).toEqual(neither.map(() => "labels.1"))
    expect(misfitAt(issueSchema, { ...ISSUE, assignees: [THEO, "mokafor"] })).toBe("assignees.1")
  })

  test("takes an item whose author GitHub no longer shows", () => {
    const rows: [z.ZodType, object][] = [
      [issueSchema, ISSUE],
      [issueSchema, PULL_REQUEST],
      [issueCommentSchema, ISSUE_COMMENT],
      [reviewCommentSchema, REVIEW_COMMENT]
    ]

    expect(rows.map(([schema, row]) => schema.parse({ ...row, user: null }))).toEqual(rows.map(([, row]) => ({ ...row, user: null })))
    // A row says who wrote it, or that nobody is shown: one that says neither does not fit.
    expect(rows.map(([schema, row]) => misfitAt(schema, without(row, "user")))).toEqual(rows.map(() => "user"))
  })

  // Whatever is not named here as left out or as null, a row has to hold: without it the row is one failure.
  test("takes a row without a member, or with null for it, exactly where GitHub may leave that member empty", () => {
    const whole = { ...ISSUE, draft: true, pull_request: { merged_at: null } }
    const comment = { id: "needed", html_url: "needed", user: "null", body: "left out or null", created_at: "needed", updated_at: "needed" }

    expect(leniency(issueSchema, whole)).toEqual({
      id: "needed",
      number: "needed",
      html_url: "needed",
      title: "needed",
      body: "left out or null",
      state: "needed",
      state_reason: "left out or null",
      user: "null",
      assignees: "left out or null",
      labels: "needed",
      milestone: "left out or null",
      type: "left out or null",
      draft: "left out",
      pull_request: "left out",
      created_at: "needed",
      updated_at: "needed"
    })
    expect(leniency(issueCommentSchema, ISSUE_COMMENT)).toEqual({ ...comment, issue_url: "needed" })
    expect(leniency(reviewCommentSchema, REVIEW_COMMENT)).toEqual({
      ...comment,
      pull_request_url: "needed",
      path: "needed",
      line: "left out or null"
    })
    expect(leniency(userSchema, MAYA)).toEqual({ id: "needed", login: "needed", type: "left out", html_url: "left out" })
    expect(leniency(repositorySchema, REPOSITORY)).toEqual({ id: "needed", full_name: "needed", private: "needed" })
  })

  test("refuses a time that is not GitHub's whole seconds", () => {
    const times: [z.ZodType, object, string][] = [
      [issueSchema, ISSUE, "created_at"],
      [issueSchema, ISSUE, "updated_at"],
      [issueCommentSchema, ISSUE_COMMENT, "created_at"],
      [issueCommentSchema, ISSUE_COMMENT, "updated_at"],
      [reviewCommentSchema, REVIEW_COMMENT, "created_at"],
      [reviewCommentSchema, REVIEW_COMMENT, "updated_at"]
    ]
    const misfits = (time: string): unknown[] => times.map(([schema, row, member]) => misfitAt(schema, { ...row, [member]: time }))
    const each = times.map(([, , member]) => member)

    expect(misfits("2026-10-10T09:00:00Z")).toEqual(each.map(() => undefined))
    expect(misfits("2026-10-10T09:00:00.000Z")).toEqual(each)
    expect(misfits("2026-10-10T09:00:00+00:00")).toEqual(each)
    // The time is the whole text: nothing stands before it or after it, a line break included.
    expect(misfits(" 2026-10-10T09:00:00Z")).toEqual(each)
    expect(misfits("2026-10-10T09:00:00Z\n")).toEqual(each)
    // An event's time and its version's name are made from this text, so no other spelling of a moment is taken for it.
    expect(["2026-10-10 09:00:00Z", "2026-10-10T09:00:00z", "12026-10-10T09:00:00Z"].map(misfits)).toEqual([each, each, each])
    expect(["2026-10-10T09:00:00Z", "2026-10-10T09:00:00.000Z"].map((time) => GITHUB_TIME.test(time))).toEqual([true, false])
  })

  test("takes no time of GitHub's form that no clock shows, wherever it reads a time", () => {
    // A row's own two times, a merge's, an event's and a review's, then what a row and a timeline's entry say of themselves.
    const taken = (time: string): boolean[] => [
      issueSchema.safeParse({ ...ISSUE, created_at: time }).success,
      issueSchema.safeParse({ ...ISSUE, updated_at: time }).success,
      issueSchema.safeParse({ ...PULL_REQUEST, pull_request: { merged_at: time } }).success,
      issueCommentSchema.safeParse({ ...ISSUE_COMMENT, created_at: time }).success,
      issueCommentSchema.safeParse({ ...ISSUE_COMMENT, updated_at: time }).success,
      reviewCommentSchema.safeParse({ ...REVIEW_COMMENT, updated_at: time }).success,
      timelineEventSchema.safeParse({ event: "reopened", created_at: time, actor: THEO }).success,
      timelineEventSchema.safeParse({ event: "reviewed", user: MAYA, state: "approved", submitted_at: time }).success,
      rowLabelsSchema.parse({ updated_at: time }).updated_at === time,
      timelineActSchema.parse({ created_at: time }).created_at === time,
      timelineActSchema.parse({ submitted_at: time }).submitted_at === time
    ]
    const everywhere = [true, true, true, true, true, true, true, true, true, true, true]
    const nowhere = everywhere.map(() => false)
    // Second 60, minute 60, hour 24, month 13, month nought, day nought, day 32, and a day its month lacks, in a leap year or not.
    const never = [
      "2026-10-10T09:00:60Z",
      "2026-10-10T09:60:00Z",
      "2026-10-10T24:00:00Z",
      "2026-13-10T09:00:00Z",
      "2026-00-10T09:00:00Z",
      "2026-10-00T09:00:00Z",
      "2026-10-32T09:00:00Z",
      "2028-02-30T09:00:00Z",
      "2026-02-29T09:00:00Z"
    ]
    // The last second of an hour, of a day and of a year, the last day of a month, and the 29th of February in a year that has one.
    const shown = ["2026-10-10T09:59:59Z", "2026-10-10T23:59:59Z", "2026-12-31T23:59:59Z", "2026-10-31T09:00:00Z", "2028-02-29T09:00:00Z"]

    expect(shown.map(taken)).toEqual(shown.map(() => everywhere))
    expect(never.map(taken)).toEqual(never.map(() => nowhere))
  })

  test("refuses an id of 0 and takes 1", () => {
    const ids: [z.ZodType, object, string][] = [
      [userSchema, MAYA, "id"],
      [issueSchema, ISSUE, "id"],
      [issueSchema, ISSUE, "number"],
      [issueCommentSchema, ISSUE_COMMENT, "id"],
      [reviewCommentSchema, REVIEW_COMMENT, "id"],
      [repositorySchema, REPOSITORY, "id"],
      [meSchema, MAYA, "id"]
    ]
    const misfits = (id: unknown): unknown[] => ids.map(([schema, sample, member]) => misfitAt(schema, { ...sample, [member]: id }))
    const each = ids.map(([, , member]) => member)

    expect(misfits(1)).toEqual(each.map(() => undefined))
    expect(misfits(0)).toEqual(each)
    // An id is a whole number: half of one is none, and neither is a text of digits.
    expect(misfits(1.5)).toEqual(each)
    expect(misfits("7001")).toEqual(each)
  })

  test("takes an issue that is open or closed, whatever reason its close gives, and of no third state", () => {
    const closed = (reason: string | null): object => ({ ...ISSUE, state: "closed", state_reason: reason })
    const reasons = ["completed", "not_planned", "duplicate", "a reason GitHub adds", null]

    expect(reasons.map((reason) => issueSchema.parse(closed(reason)))).toEqual(reasons.map(closed))
    expect(misfitAt(issueSchema, { ...ISSUE, state: "merged" })).toBe("state")
  })

  test("refuses a body, a reason, a milestone's title and a type's name that are no text", () => {
    const wrong: [z.ZodType, object, string][] = [
      [issueSchema, { ...ISSUE, body: 7 }, "body"],
      [issueSchema, { ...ISSUE, state_reason: 7 }, "state_reason"],
      [issueSchema, { ...ISSUE, milestone: { title: 7 } }, "milestone.title"],
      [issueSchema, { ...ISSUE, type: { name: 7 } }, "type.name"],
      [issueCommentSchema, { ...ISSUE_COMMENT, body: 7 }, "body"],
      [reviewCommentSchema, { ...REVIEW_COMMENT, body: 7 }, "body"]
    ]

    expect(wrong.map(([schema, row]) => misfitAt(schema, row))).toEqual(wrong.map(([, , path]) => path))
  })

  // An event carries a link or none: a row whose address is none is one failure here, and no event that ingest refuses.
  test("refuses a row and a person whose address is no address", () => {
    const shown: [z.ZodType, object][] = [
      [issueSchema, ISSUE],
      [issueCommentSchema, ISSUE_COMMENT],
      [reviewCommentSchema, REVIEW_COMMENT],
      [userSchema, MAYA]
    ]

    expect(shown.map(([schema, one]) => misfitAt(schema, { ...one, html_url: "not an address" }))).toEqual(shown.map(() => "html_url"))
    expect(misfitAt(issueSchema, { ...ISSUE, user: { ...MAYA, html_url: "not an address" } })).toBe("user.html_url")
  })

  test("takes a person of whom a row says an id and a login alone, of whatever type, and none whose login is empty", () => {
    const bare = { id: 4900, login: "tidy-bot[bot]" }
    const types = ["Bot", "Organization", "a type GitHub adds"]

    expect(userSchema.parse(bare)).toEqual(bare)
    expect(types.map((type) => userSchema.parse({ ...bare, type }).type)).toEqual(types)
    expect(misfitAt(userSchema, { ...bare, login: "" })).toBe("login")
    expect(misfitAt(issueCommentSchema, { ...ISSUE_COMMENT, user: { ...bare, login: "" } })).toBe("user.login")
  })

  test("takes a comment only when the address of what it was made on ends in a number", () => {
    const listed = {
      ...ISSUE_COMMENT,
      node_id: "IC_9001",
      url: `${API}/issues/comments/9001`,
      user: { ...THEO, node_id: "U_4102", site_admin: false },
      author_association: "MEMBER",
      reactions: { total_count: 0 },
      performed_via_github_app: null
    }
    const made: [z.ZodType, object, string][] = [
      [issueCommentSchema, ISSUE_COMMENT, "issue_url"],
      [reviewCommentSchema, REVIEW_COMMENT, "pull_request_url"]
    ]
    const misfits = (address: unknown): unknown[] => made.map(([schema, row, member]) => misfitAt(schema, { ...row, [member]: address }))
    const each = made.map(([, , member]) => member)
    const elsewhere = [`${API}/issues/`, `${API}/issues/2969/comments`, `${API}/issues/latest`, `${API}/issues/v2`, "", 2969]

    expect(issueCommentSchema.parse(listed)).toEqual(ISSUE_COMMENT)
    expect(misfits(`${API}/issues/2969`)).toEqual(each.map(() => undefined))
    expect(elsewhere.map(misfits)).toEqual(elsewhere.map(() => each))
  })

  test("takes a parent's number of 15 digits, and none of 16, of nought, or written with a nought before it", () => {
    const made: [z.ZodType, object, string][] = [
      [issueCommentSchema, ISSUE_COMMENT, "issue_url"],
      [reviewCommentSchema, REVIEW_COMMENT, "pull_request_url"]
    ]
    const misfits = (number: string): unknown[] =>
      made.map(([schema, row, member]) => misfitAt(schema, { ...row, [member]: `${API}/issues/${number}` }))
    const each = made.map(([, , member]) => member)
    const none = each.map(() => undefined)

    // The parent's id is built from the number, and a number holds every value of 15 digits exactly.
    expect(["1", "999999999999999"].map(misfits)).toEqual([none, none])
    expect(["1000000000000000", "9007199254740993", "99999999999999999999999"].map(misfits)).toEqual([each, each, each])
    // No item has the number nought, and an item's own row writes no nought before its number.
    expect(["0", "012"].map(misfits)).toEqual([each, each])
  })

  test("takes a review comment with no line", () => {
    const listed = {
      ...REVIEW_COMMENT,
      node_id: "PRRC_9101",
      url: `${API}/pulls/comments/9101`,
      pull_request_review_id: 9201,
      diff_hunk: "@@ -40,3 +40,5 @@",
      original_line: 42,
      side: "RIGHT",
      subject_type: "line",
      user: { ...MAYA, node_id: "U_4101", site_admin: false },
      author_association: "MEMBER"
    }
    const onFile = { ...REVIEW_COMMENT, line: null }

    expect(reviewCommentSchema.parse(listed)).toEqual(REVIEW_COMMENT)
    expect(reviewCommentSchema.parse({ ...listed, line: null, subject_type: "file" })).toEqual(onFile)
    expect(reviewCommentSchema.parse(without(REVIEW_COMMENT, "line"))).toEqual(without(REVIEW_COMMENT, "line"))
    // A line is a whole number, and the file it lies in a text.
    expect([4.5, "42"].map((line) => misfitAt(reviewCommentSchema, { ...REVIEW_COMMENT, line }))).toEqual(["line", "line"])
    expect(misfitAt(reviewCommentSchema, { ...REVIEW_COMMENT, path: 42 })).toBe("path")
  })

  test("reads what a row says of itself from a row that is otherwise wrong, and nothing from what is no row", () => {
    const wrong = { ...PULL_REQUEST, title: 7, labels: null }
    const said = { id: PULL_REQUEST.id, number: PULL_REQUEST.number, updated_at: PULL_REQUEST.updated_at }
    const none = [0, 1.5, "7", null]
    const noId = { number: said.number, updated_at: said.updated_at }
    const noNumber = { id: said.id, updated_at: said.updated_at }

    expect(misfitAt(issueSchema, wrong)).toBe("title")
    expect(rowLabelsSchema.parse(wrong)).toEqual({ ...said, pull_request: PULL_REQUEST.pull_request })
    // Each of the three is read by itself: one that is no id, no number or no time of GitHub's takes no other with it.
    expect(none.map((id) => rowLabelsSchema.parse({ ...said, id }))).toEqual(none.map(() => noId))
    expect(none.map((number) => rowLabelsSchema.parse({ ...said, number }))).toEqual(none.map(() => noNumber))
    expect(rowLabelsSchema.parse({ ...said, updated_at: "2026-10-10T09:10:00.000Z" })).toEqual({ id: said.id, number: said.number })
    expect(rowLabelsSchema.parse({ id: "7" })).toEqual({})
    // What marks a pull request is handed on whatever it is, and an issue has no such mark.
    expect([null, true, {}].map((mark) => rowLabelsSchema.parse({ pull_request: mark }).pull_request)).toEqual([null, true, {}])
    expect(rowLabelsSchema.parse(ISSUE).pull_request).toBeUndefined()
    expect(["a row", null, [ISSUE], 7].map((row) => rowLabelsSchema.safeParse(row).success)).toEqual([false, false, false, false])
  })

  // A row that does not fit is one failure, and the rest of its page is read: so a page is read without its rows.
  test("leaves the rows of a page as they came, to be read one by one, and takes no page that is no list", () => {
    const rows = [grown(ISSUE), { ...ISSUE, title: 7 }, "a row", null]
    const none = [{ message: "Not Found" }, "[]", null]

    expect(rowsSchema.parse(rows)).toEqual(rows)
    expect(rowsSchema.parse([])).toEqual([])
    expect(none.map((page) => misfitAt(rowsSchema, page))).toEqual(none.map(() => "(root)"))
  })

  test("reads of a repository its id, its whole name and whether it is private, and of a token's owner the id and the login", () => {
    const repository = { ...REPOSITORY, node_id: "R_7001", name: "ledger-service", visibility: "private", archived: false }
    const owner = { ...MAYA, name: "Maya Okafor", email: null }

    expect(repositorySchema.parse(repository)).toEqual(REPOSITORY)
    expect(repositorySchema.parse({ ...repository, private: false }).private).toBe(false)
    expect(misfitAt(repositorySchema, { ...repository, full_name: "" })).toBe("full_name")
    expect(misfitAt(repositorySchema, { ...repository, private: "yes" })).toBe("private")
    expect(meSchema.parse(owner)).toEqual({ id: MAYA.id, login: MAYA.login })
    expect(misfitAt(meSchema, { ...owner, login: "" })).toBe("login")
    expect(leniency(meSchema, { id: MAYA.id, login: MAYA.login })).toEqual({ id: "needed", login: "needed" })
  })

  test("reads what a failure's body says, and nothing of a body that says nothing", () => {
    const body = { message: "API rate limit exceeded for user ID 4101.", documentation_url: "https://docs.github.example/rate-limits" }
    const silent = [{ documentation_url: body.documentation_url }, { message: 403 }, { message: null }]

    expect(messageSchema.parse(body)).toEqual({ message: body.message })
    expect(silent.map((said) => misfitAt(messageSchema, said))).toEqual(silent.map(() => "message"))
    expect(misfitAt(messageSchema, "Bad credentials")).toBe("(root)")
  })

  test("reads each of the fifteen events it knows", () => {
    const names = EVENTS.map(({ event }) => event)
    const actor = { ...MAYA, node_id: "U_4101", site_admin: false }
    const labeled = {
      id: 60030,
      node_id: "LE_60030",
      url: `${API}/issues/events/60030`,
      actor,
      event: "labeled",
      commit_id: null,
      commit_url: null,
      created_at: AT,
      label: { name: "bug", color: "d73a4a" },
      performed_via_github_app: null
    }
    const reviewed = {
      id: 9201,
      node_id: "PRR_9201",
      user: actor,
      body: "Good to merge once both writes share a transaction.",
      state: "approved",
      html_url: "https://github.example/tallybrook/ledger-service/pull/3#pullrequestreview-9201",
      pull_request_url: `${API}/pulls/3`,
      author_association: "MEMBER",
      submitted_at: AT,
      event: "reviewed"
    }

    expect(names).toHaveLength(15)
    expect(new Set(names).size).toBe(15)
    // The names are read off the schema, as the reader of a timeline reads them to tell a known event that does not fit.
    expect(timelineEventSchema.options.flatMap((option) => option.shape.event.options)).toEqual(names)
    expect(EVENTS.map((event) => timelineEventSchema.parse(event))).toEqual(EVENTS)
    expect([labeled, reviewed].map((event) => timelineEventSchema.parse(event))).toEqual(
      EVENTS.filter(({ event }) => event === "labeled" || event === "reviewed")
    )
  })

  test("does not read an event it does not know, nor a known one that lacks what it needs", () => {
    const unknown = [
      "added_to_project_v2",
      "mentioned",
      "subscribed",
      "commented",
      "cross-referenced",
      "committed",
      "transferred",
      "Closed"
    ]
    const plain = { event: "needed", created_at: "needed", actor: "left out or null" }
    const event = { created_at: AT, actor: MAYA }
    const review = { event: "reviewed", user: MAYA, state: "approved", submitted_at: AT }
    const misshapen = [
      { ...event, event: "assigned", assignee: { login: "tbrandt" } },
      { ...event, event: "labeled", label: "bug" },
      { ...event, event: "labeled", label: { name: { text: "bug" } } },
      { ...event, event: "milestoned", milestone: { number: 1 } },
      { ...event, event: "milestoned", milestone: { title: 7 } },
      { ...event, event: "renamed", rename: { from: "Document the flag" } },
      { ...event, event: "renamed", rename: { to: "Document the ledger write flag" } },
      { ...event, event: "renamed", rename: { from: 7, to: "Document the ledger write flag" } },
      { ...event, event: "renamed", rename: { from: "Document the flag", to: 7 } },
      { ...event, event: "closed", state_reason: 7 },
      { ...event, event: "review_requested", requested_reviewer: "mokafor" },
      { ...event, event: "reopened", created_at: "2026-10-10T09:07:00.000Z" },
      { ...event, event: "reopened", actor: "mokafor" },
      { ...review, user: "mokafor" },
      { ...review, state: 7 },
      { ...review, body: 7 },
      { ...review, submitted_at: "2026-10-10T09:07:00.000Z" }
    ]

    expect(unknown.map((name) => timelineEventSchema.safeParse({ ...event, event: name, assignee: THEO }).success)).toEqual(
      unknown.map(() => false)
    )
    expect(Object.fromEntries(EVENTS.map((known) => [known.event, leniency(timelineEventSchema, known)]))).toEqual({
      assigned: { ...plain, assignee: "needed" },
      unassigned: { ...plain, assignee: "needed" },
      labeled: { ...plain, label: "needed" },
      unlabeled: { ...plain, label: "needed" },
      milestoned: { ...plain, milestone: "needed" },
      demilestoned: { ...plain, milestone: "needed" },
      renamed: { ...plain, rename: "needed" },
      closed: { ...plain, state_reason: "left out or null" },
      reopened: plain,
      merged: plain,
      convert_to_draft: plain,
      ready_for_review: plain,
      review_requested: { ...plain, requested_reviewer: "left out or null" },
      review_request_removed: { ...plain, requested_reviewer: "left out or null" },
      reviewed: { event: "needed", user: "null", state: "needed", body: "left out or null", submitted_at: "needed" }
    })
    expect(misshapen.map((one) => timelineEventSchema.safeParse(one).success)).toEqual(misshapen.map(() => false))
  })

  test("does not read a review that was never submitted, and reads one of a state it does not know", () => {
    const pending = { event: "reviewed", user: MAYA, state: "pending", body: "Not sent yet." }
    const strange = { event: "reviewed", user: MAYA, state: "awaiting_author", submitted_at: AT }

    expect(timelineEventSchema.safeParse(pending).success).toBe(false)
    expect(timelineEventSchema.safeParse({ ...pending, submitted_at: null }).success).toBe(false)
    expect(timelineEventSchema.parse(strange)).toEqual(strange)
  })

  test("takes a review request made of a team, which names no reviewer", () => {
    const asked = { event: "review_requested", created_at: AT, actor: THEO }
    const ofTeam = { ...asked, review_requester: THEO, requested_team: { id: 31, name: "Ledger", slug: "ledger" } }

    expect(timelineEventSchema.parse(ofTeam)).toEqual(asked)
    expect(timelineEventSchema.parse({ ...ofTeam, event: "review_request_removed" })).toEqual({ ...asked, event: "review_request_removed" })
  })

  test("reads who did any event and when, also of one it knows nothing else of", () => {
    const unlisted = { id: 60100, event: "added_to_project_v2", created_at: AT, actor: MAYA, project_id: 12 }
    const comment = { ...ISSUE_COMMENT, event: "commented", actor: THEO }
    const review = { id: 9201, event: "reviewed", user: MAYA, state: "approved", submitted_at: AT }
    const said = { event: "added_to_project_v2", created_at: AT, actor: MAYA }

    expect(timelineActSchema.parse(unlisted)).toEqual(said)
    expect(timelineActSchema.parse(comment)).toEqual({ event: "commented", created_at: ISSUE_COMMENT.created_at, actor: THEO, user: THEO })
    expect(timelineActSchema.parse(review)).toEqual({ event: "reviewed", user: MAYA, submitted_at: AT })
    // Each of the five is read by itself: one that cannot be read is left out, and takes no other with it.
    expect(timelineActSchema.parse({ ...unlisted, event: 7 })).toEqual({ created_at: AT, actor: MAYA })
    expect(timelineActSchema.parse({ ...unlisted, created_at: "yesterday" })).toEqual({ event: said.event, actor: MAYA })
    expect(timelineActSchema.parse({ ...unlisted, actor: "mokafor" })).toEqual({ event: said.event, created_at: AT })
    expect(timelineActSchema.parse({ ...review, submitted_at: "yesterday" })).toEqual({ event: "reviewed", user: MAYA })
    expect(timelineActSchema.parse({ ...review, user: { login: "mokafor" } })).toEqual({ event: "reviewed", submitted_at: AT })
    // An account GitHub no longer shows is null, which is not the same as nothing said.
    expect(timelineActSchema.parse({ ...unlisted, actor: null, user: null })).toEqual({ ...said, actor: null, user: null })
    expect(["an event", null, [unlisted]].map((entry) => timelineActSchema.safeParse(entry).success)).toEqual([false, false, false])
  })
})
