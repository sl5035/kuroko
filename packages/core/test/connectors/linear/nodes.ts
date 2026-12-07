import type { CommentNode, HistoryEntry, IssueNode, ProjectNode, UserNode } from "../../../src/connectors/linear/schemas"

// The people and the states of a made-up workspace, and one bare item of each kind as Linear sends it.

/** What Linear names a person by. */
export interface Named {
  id: string
  name: string
}
/** A state of an issue, as Linear names it and places it. */
export interface State extends Named {
  type: string
}

export const ADA = { id: "5b0e4d1c-0000-4000-8000-000000000101", name: "Ada Lindqvist" }
export const BRAM = { id: "5b0e4d1c-0000-4000-8000-000000000102", name: "Bram Osei" }
export const CHIDI = { id: "5b0e4d1c-0000-4000-8000-000000000103", name: "Chidi Varga" }
/** Bram as the author of a comment: a member of the workspace. */
export const MEMBER = { ...BRAM, app: false }
/** An app's user, which an integration writes as. */
export const APP = { id: "5b0e4d1c-0000-4000-8000-000000000104", name: "Deploy Notes", app: true }
/** A person outside the workspace, who wrote through an integration. */
export const OUTSIDER = { id: "5b0e4d1c-0000-4000-8000-000000000109", name: "Dana Whitcombe" }
/** The bot Linear credits a comment to. */
export const CREDITED = { type: "integration" }
export const BACKLOG = { id: "5b0e4d1c-0000-4000-8000-000000000201", name: "Backlog", type: "backlog" }
export const TODO = { id: "5b0e4d1c-0000-4000-8000-000000000202", name: "Todo", type: "unstarted" }
export const IN_PROGRESS = { id: "5b0e4d1c-0000-4000-8000-000000000203", name: "In Progress", type: "started" }
export const IN_REVIEW = { id: "5b0e4d1c-0000-4000-8000-000000000204", name: "In Review", type: "started" }
export const DONE = { id: "5b0e4d1c-0000-4000-8000-000000000205", name: "Done", type: "completed" }
/** An id of the form a person's and a state's have, for which Linear gives no name. */
export const NAMELESS = "5b0e4d1c-0000-4000-8000-000000000999"
/** When an entry of a history was made, unless it says another time. */
export const AT = "2026-10-08T08:50:00.000Z"

/** A bare issue: Linear names nobody as its creator or its assignee, and nothing that may be unset is set. */
export function issue(rest: Partial<IssueNode> = {}): IssueNode {
  return {
    id: "5b0e4d1c-0000-4000-8000-000000000406",
    identifier: "ENG-6",
    title: "Round totals the same way everywhere",
    description: null,
    url: "https://linear.example/larkfield/issue/ENG-6",
    priority: 0,
    priorityLabel: "No priority",
    dueDate: null,
    createdAt: "2026-10-09T09:00:00.000Z",
    updatedAt: "2026-10-10T09:30:00.000Z",
    trashed: null,
    previousIdentifiers: [],
    state: TODO,
    assignee: null,
    creator: null,
    project: null,
    history: { nodes: [], pageInfo: { hasNextPage: false, endCursor: null } },
    ...rest
  }
}

/** An entry of an issue's history in which nothing changed but what `change` says. */
export function entry(change: Partial<HistoryEntry> = {}): HistoryEntry {
  return {
    id: "5b0e4d1c-0000-4000-8000-000000000609",
    createdAt: AT,
    actorId: null,
    fromAssigneeId: null,
    toAssigneeId: null,
    fromStateId: null,
    toStateId: null,
    fromDueDate: null,
    toDueDate: null,
    fromPriority: null,
    toPriority: null,
    ...change
  }
}

/** A bare comment: Linear names nobody as its author and credits it to no bot, and it quotes nothing. */
export function comment(rest: Partial<CommentNode> = {}): CommentNode {
  return {
    id: "5b0e4d1c-0000-4000-8000-000000000505",
    body: "Rounding half up everywhere.",
    url: "https://linear.example/larkfield/issue/ENG-6#comment-5",
    createdAt: "2026-10-10T09:35:00.000Z",
    updatedAt: "2026-10-10T09:35:00.000Z",
    quotedText: null,
    issueId: "5b0e4d1c-0000-4000-8000-000000000406",
    issue: { trashed: null },
    user: null,
    externalUser: null,
    botActor: null,
    ...rest
  }
}

/** A comment as a listing reads one: a member's, on an issue that is not in the trash, unless `rest` says otherwise. */
export function commentId(id: string, rest: object = {}): object {
  return { id, user: { app: false }, externalUser: null, botActor: null, issue: { trashed: null }, ...rest }
}

/** A bare project: it says nothing of itself, Linear names nobody as its lead or its creator, and shows no team for it. */
export function project(rest: Partial<ProjectNode> = {}): ProjectNode {
  return {
    id: "5b0e4d1c-0000-4000-8000-000000000302",
    name: "Billing export",
    description: "",
    content: null,
    url: "https://linear.example/larkfield/project/billing-export",
    createdAt: "2026-10-09T15:00:00.000Z",
    updatedAt: "2026-10-09T15:00:00.000Z",
    trashed: null,
    targetDate: null,
    status: { id: "5b0e4d1c-0000-4000-8000-000000000212", name: "Planned", type: "planned" },
    lead: null,
    creator: null,
    teams: { nodes: [], pageInfo: { hasNextPage: false } },
    ...rest
  }
}

/** Ada as Linear sends a member of whom it says everything it can. */
export function person(rest: Partial<UserNode> = {}): UserNode {
  return {
    ...ADA,
    displayName: "ada",
    email: "ada@example.test",
    app: false,
    url: "https://linear.example/larkfield/profiles/ada",
    createdAt: "2026-10-01T08:00:00.000Z",
    updatedAt: "2026-10-01T08:00:00.000Z",
    ...rest
  }
}

/** The id of the item with this number: of the form Linear's ids have, and another for every number. */
export function idOf(number: number): string {
  return `5b0e4d1c-0000-4000-8000-${String(number).padStart(12, "0")}`
}

/**
 * A page of a history: these entries, and nothing after them unless `after` is the cursor that more follows. As Linear does,
 * a last page tells the cursor of its last entry, and none when it is empty.
 */
export function historyOf(entries: HistoryEntry[] = [], after: string | null = null): IssueNode["history"] {
  const endCursor = after ?? (entries.length === 0 ? null : "the-cursor-of-the-last-entry")
  return { nodes: entries, pageInfo: { hasNextPage: after !== null, endCursor } }
}

/** The issue of a page with this number. */
export function numbered(number: number, rest: Partial<IssueNode> = {}): IssueNode {
  return issue({ id: idOf(number), identifier: `ENG-${number}`, ...rest })
}
