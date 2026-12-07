import type {
  GithubIssue,
  GithubIssueComment,
  GithubRepository,
  GithubReviewComment,
  GithubUser,
  TimelineEvent
} from "../../../src/connectors/github/schemas"

// Two people, two bots and a repository of a made-up owner, a row of each list and a timeline: what is read of each, and no other member.
// Under them, what makes further rows of each list for a test that needs many.

export const MAYA: GithubUser = { id: 4101, login: "mokafor", type: "User", html_url: "https://github.example/mokafor" }
export const THEO: GithubUser = { id: 4102, login: "tbrandt", type: "User", html_url: "https://github.example/tbrandt" }

/** A bot whose login says that it is one. */
export const TIDY_BOT: GithubUser = { id: 4900, login: "tidy-bot[bot]", type: "Bot", html_url: "https://github.example/apps/tidy-bot" }
/** A bot whose login does not say so: only its type does. */
export const REVIEW_HELPER: GithubUser = {
  id: 4901,
  login: "review-helper",
  type: "Bot",
  html_url: "https://github.example/apps/review-helper"
}

export const REPOSITORY: GithubRepository = { id: 7001, full_name: "tallybrook/ledger-service", private: true }

/** An open issue with something in every member an issue has. */
export const ISSUE: GithubIssue = {
  id: 81001,
  number: 1,
  html_url: "https://github.example/tallybrook/ledger-service/issues/1",
  title: "Ledger writes fail when an invoice has no lines",
  body: "An invoice with no lines makes the ledger write fail with a null total.",
  state: "open",
  state_reason: null,
  user: MAYA,
  assignees: [THEO],
  labels: [{ name: "bug" }],
  milestone: { title: "October release" },
  type: { name: "Bug" },
  created_at: "2026-10-10T09:00:00Z",
  updated_at: "2026-10-10T09:01:30Z"
}

/** A pull request that was merged, as the issues list shows one. */
export const PULL_REQUEST: GithubIssue = {
  id: 81003,
  number: 3,
  html_url: "https://github.example/tallybrook/ledger-service/pull/3",
  title: "Add the ledger write path",
  body: "Invoice and payment writes now go to the ledger service as well as the legacy tables.",
  state: "closed",
  state_reason: null,
  user: THEO,
  assignees: [],
  labels: [],
  milestone: null,
  draft: false,
  pull_request: { merged_at: "2026-10-10T09:10:00Z" },
  created_at: "2026-10-10T09:06:00Z",
  updated_at: "2026-10-10T09:10:00Z"
}

/** Maya's approval of the pull request, with what she wrote under it. */
export const REVIEW: Extract<TimelineEvent, { event: "reviewed" }> = {
  event: "reviewed",
  user: MAYA,
  state: "approved",
  body: "Good to merge once the ledger write shares the transaction with the legacy write.",
  submitted_at: "2026-10-10T09:09:00Z"
}

/** What the pull request's timeline holds of the events that are read: made ready, approved, then merged and closed in one second. */
export const PULL_REQUEST_EVENTS: TimelineEvent[] = [
  { event: "ready_for_review", created_at: "2026-10-10T09:07:00Z", actor: THEO },
  { event: "review_requested", created_at: "2026-10-10T09:07:00Z", actor: THEO, requested_reviewer: MAYA },
  REVIEW,
  { event: "merged", created_at: "2026-10-10T09:10:00Z", actor: MAYA },
  { event: "closed", created_at: "2026-10-10T09:10:00Z", actor: MAYA, state_reason: null }
]

/** A comment on the issue. */
export const ISSUE_COMMENT: GithubIssueComment = {
  id: 9001,
  html_url: "https://github.example/tallybrook/ledger-service/issues/1#issuecomment-9001",
  user: THEO,
  body: "I can reproduce it: the total is null when the lines are empty.",
  created_at: "2026-10-10T09:01:30Z",
  updated_at: "2026-10-10T09:01:30Z",
  issue_url: "https://api.github.com/repos/tallybrook/ledger-service/issues/1"
}

/** A comment on a line of the pull request's diff. */
export const REVIEW_COMMENT: GithubReviewComment = {
  id: 9101,
  html_url: "https://github.example/tallybrook/ledger-service/pull/3#discussion_r9101",
  user: MAYA,
  body: "This insert should take the invoice id as its idempotency key.",
  created_at: "2026-10-10T09:08:00Z",
  updated_at: "2026-10-10T09:08:00Z",
  pull_request_url: "https://api.github.com/repos/tallybrook/ledger-service/pulls/3",
  path: "src/ledger/write.ts",
  line: 42
}

/** A row of the issues list: an issue Maya opened at `at` and nobody touched since, but for what `rest` says of it. */
export function issueRow(number: number, at: string, rest: Partial<GithubIssue> = {}): GithubIssue {
  return {
    id: 81000 + number,
    number,
    html_url: `https://github.example/tallybrook/ledger-service/issues/${number}`,
    title: `Reconcile the ledger's batch ${number}`,
    body: null,
    state: "open",
    user: MAYA,
    labels: [],
    created_at: at,
    updated_at: at,
    ...rest
  }
}

/** A row of the list of comments: one Theo wrote on the issue at `at` and never edited, but for what `rest` says of it. */
export function commentRow(id: number, at: string, rest: Partial<GithubIssueComment> = {}): GithubIssueComment {
  const address = `https://github.example/tallybrook/ledger-service/issues/1#issuecomment-${id}`
  return { ...ISSUE_COMMENT, id, html_url: address, created_at: at, updated_at: at, ...rest }
}

/** A row of the list of comments on diffs: one Maya wrote on the pull request at `at`, but for what `rest` says of it. */
export function reviewCommentRow(id: number, at: string, rest: Partial<GithubReviewComment> = {}): GithubReviewComment {
  const address = `https://github.example/tallybrook/ledger-service/pull/3#discussion_r${id}`
  return { ...REVIEW_COMMENT, id, html_url: address, created_at: at, updated_at: at, ...rest }
}
