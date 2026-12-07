import type { CommentNode, HistoryEntry, IssueNode, ProjectNode, UserNode } from "../connectors/linear/schemas"

// Larkfield, a made-up company's workspace: small enough to read whole, and holding one of everything the connector tells apart.
// Nothing in it is anybody's: the people, their addresses and every id are invented, and the links lead nowhere.

/** A team as Linear lists one. */
interface Team {
  id: string
  key: string
  name: string
  visibility: string
}

/** A state of an issue, or a status of a project, as Linear names and places it. */
interface State {
  id: string
  name: string
  type: string
}

/** An issue of the made-up workspace: what Linear says of it, and what no query asks of an issue. */
export interface LinearWorkspaceIssue {
  /** The issue as the connector's queries ask for one, less its history. */
  node: Omit<IssueNode, "history">
  /** The id of the team a sync finds it in. */
  team: string
  /** Every entry of its history, newest first. */
  history: readonly HistoryEntry[]
  /** How many entries the first page of its history holds, where Linear cuts that page short and says the history goes on. */
  firstPage?: number
  /** What only asking shows afterwards: when it was put in the trash, or the id of the team it was moved to. */
  after?: { trashedAt: string } | { movedTo: string }
}

/** A comment of the made-up workspace. Whether its issue is in the trash is the issue's to say. */
export interface LinearWorkspaceComment {
  /** The comment as the connector's queries ask for one, less what they ask of its issue. */
  node: Omit<CommentNode, "issue">
  /** What only asking shows afterwards: the comment is gone. */
  after?: "deleted"
}

/** A project of the made-up workspace, with the ids of the teams it is a project of. */
export interface LinearWorkspaceProject {
  /** The project as the connector's queries ask for one, less its teams. */
  node: Omit<ProjectNode, "teams">
  teams: readonly string[]
}

/** A Linear workspace as plain data, in the words of Linear's own schema: what a stand-in answers the connector's queries from. */
export interface LinearWorkspace {
  /** When the workspace was made. */
  createdAt: string
  /** Who the key acts as: one of the users. */
  viewer: { id: string; name: string }
  teams: readonly Team[]
  users: readonly UserNode[]
  /** The states an issue can be in. */
  states: readonly State[]
  /** The statuses a project can have. */
  projectStatuses: readonly State[]
  issues: readonly LinearWorkspaceIssue[]
  comments: readonly LinearWorkspaceComment[]
  projects: readonly LinearWorkspaceProject[]
}

/** An id as Linear hands them out, told from the others by its last three digits: the first of them says what it is an id of. */
function id(last: string): string {
  return `5b0e4d1c-0000-4000-8000-000000000${last}`
}

/** A moment of a day of October 2026, in the form Linear sends a time in. */
function at(day: number, time: string): string {
  return `2026-10-${String(day).padStart(2, "0")}T${time}:00.000Z`
}

/** A member of the workspace as Linear describes a user: one whose profile never changed, unless `rest` says otherwise. */
function user(last: string, name: string, handle: string, createdAt: string, rest: Partial<UserNode> = {}): UserNode {
  const url = `https://linear.example/larkfield/profiles/${handle}`
  return {
    id: id(last),
    name,
    displayName: handle,
    email: `${handle}@example.test`,
    app: false,
    url,
    createdAt,
    updatedAt: createdAt,
    ...rest
  }
}

/** A user as an issue and a project name one. */
function named(person: UserNode): { id: string; name: string } {
  return { id: person.id, name: person.name }
}

/** A user as a comment names its author. */
function author(person: UserNode): { id: string; name: string; app: boolean } {
  return { ...named(person), app: person.app }
}

const ENG: Team = { id: id("0e1"), key: "ENG", name: "Engineering", visibility: "public" }
const OPS: Team = { id: id("0e2"), key: "OPS", name: "Operations at wren-lattice", visibility: "private" }

const ADA = user("101", "Ada Lindqvist", "ada", at(1, "08:00"))
const BRAM = user("102", "Bram Osei", "bram", at(1, "08:05"))
const CHIDI = user("103", "Chidi Varga", "chidi", at(1, "08:15"), { updatedAt: at(2, "11:00") })
/** An app's user, which an integration writes as. */
const DEPLOY_NOTES = user("104", "Deploy Notes", "deploy-notes", at(1, "08:10"), { app: true })

const BACKLOG: State = { id: id("201"), name: "Backlog", type: "backlog" }
const TODO: State = { id: id("202"), name: "Todo", type: "unstarted" }
const IN_PROGRESS: State = { id: id("203"), name: "In Progress", type: "started" }
const IN_REVIEW: State = { id: id("204"), name: "In Review", type: "started" }
const DONE: State = { id: id("205"), name: "Done", type: "completed" }
const PROJECT_IN_PROGRESS: State = { id: id("211"), name: "In Progress", type: "started" }
const PROJECT_PLANNED: State = { id: id("212"), name: "Planned", type: "planned" }

const CHECKOUT_REWRITE = { id: id("301"), name: "Checkout rewrite" }

/**
 * An issue of the first team as Linear describes one: made by Ada and never changed, with nothing set that may be unset,
 * unless `rest` says otherwise.
 */
function issue(
  number: number,
  title: string,
  createdAt: string,
  rest: Partial<LinearWorkspaceIssue["node"]> = {}
): LinearWorkspaceIssue["node"] {
  return {
    id: id(String(400 + number)),
    identifier: `ENG-${number}`,
    title,
    description: null,
    url: `https://linear.example/larkfield/issue/ENG-${number}`,
    priority: 0,
    priorityLabel: "No priority",
    dueDate: null,
    createdAt,
    updatedAt: createdAt,
    trashed: null,
    previousIdentifiers: [],
    state: TODO,
    assignee: null,
    creator: named(ADA),
    project: null,
    ...rest
  }
}

/** An entry of an issue's history in which nothing changed but what `change` says. Linear names no actor for some. */
function entry(number: number, createdAt: string, actor: UserNode | null, change: Partial<HistoryEntry>): HistoryEntry {
  return {
    id: id(String(600 + number)),
    createdAt,
    actorId: actor?.id ?? null,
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

/**
 * A comment on the issue of that number as Linear describes one: never edited, quoting nothing, with nobody named as its
 * author and no bot credited, unless `rest` says otherwise.
 */
function comment(
  number: number,
  on: number,
  body: string,
  createdAt: string,
  rest: Partial<LinearWorkspaceComment["node"]> = {}
): LinearWorkspaceComment["node"] {
  return {
    id: id(String(500 + number)),
    body,
    url: `https://linear.example/larkfield/issue/ENG-${on}#comment-${number}`,
    createdAt,
    updatedAt: createdAt,
    quotedText: null,
    issueId: id(String(400 + on)),
    user: null,
    externalUser: null,
    botActor: null,
    ...rest
  }
}

/** The made-up workspace itself: its teams, people, states, issues with their histories, comments and projects. */
export const LINEAR_WORKSPACE: LinearWorkspace = {
  createdAt: "2026-09-15T08:00:00.000Z",
  viewer: named(ADA),
  teams: [ENG, OPS],
  users: [ADA, BRAM, CHIDI, DEPLOY_NOTES],
  states: [BACKLOG, TODO, IN_PROGRESS, IN_REVIEW, DONE],
  projectStatuses: [PROJECT_IN_PROGRESS, PROJECT_PLANNED],
  issues: [
    {
      team: ENG.id,
      node: issue(1, "Checkout times out on slow networks", at(2, "10:00"), {
        description: "Seen on the wren-lattice test line: the payment step gives up after eight seconds.",
        dueDate: "2026-10-20",
        assignee: named(ADA)
      }),
      history: []
    },
    {
      team: ENG.id,
      node: issue(2, "Retry the card form once", at(2, "10:20"), {
        description: "A second try with the same card, before the form says that it failed.",
        priority: 2,
        priorityLabel: "High",
        updatedAt: at(6, "12:00"),
        state: IN_PROGRESS,
        assignee: named(BRAM),
        project: CHECKOUT_REWRITE
      }),
      history: [
        entry(2, at(6, "12:00"), ADA, { fromAssigneeId: ADA.id, toAssigneeId: BRAM.id, fromStateId: TODO.id, toStateId: IN_PROGRESS.id }),
        entry(1, at(3, "09:00"), ADA, { fromPriority: 0, toPriority: 2 })
      ]
    },
    {
      // It came from the other team, under another key, and Linear names nobody as its creator.
      team: ENG.id,
      node: issue(3, "Show the order number on the receipt", at(7, "15:00"), {
        updatedAt: at(8, "09:00"),
        previousIdentifiers: ["OPS-14"],
        state: IN_REVIEW,
        assignee: named(BRAM),
        creator: null
      }),
      history: [
        entry(4, at(8, "08:50"), null, { fromStateId: BACKLOG.id, toStateId: IN_REVIEW.id }),
        entry(3, at(7, "16:00"), CHIDI, { fromAssigneeId: CHIDI.id, toAssigneeId: BRAM.id, fromDueDate: "2026-10-30", toDueDate: null })
      ]
    },
    {
      team: ENG.id,
      node: issue(4, "Move the wren-lattice receipts to the new template", at(2, "11:00"), {
        description: "Every receipt moves to the new template, one store at a time.",
        updatedAt: at(9, "14:00"),
        state: DONE
      }),
      history: [
        entry(8, at(9, "13:59"), BRAM, { fromStateId: IN_PROGRESS.id, toStateId: DONE.id }),
        entry(7, at(8, "10:00"), BRAM, { fromAssigneeId: BRAM.id, toAssigneeId: null }),
        entry(6, at(5, "10:00"), ADA, { fromStateId: TODO.id, toStateId: IN_PROGRESS.id }),
        entry(5, at(4, "10:00"), ADA, { fromAssigneeId: null, toAssigneeId: BRAM.id })
      ],
      firstPage: 2
    },
    {
      team: ENG.id,
      node: issue(5, "Drop the old coupon field", at(3, "10:00"), { updatedAt: at(9, "16:00"), trashed: true }),
      history: []
    },
    {
      team: ENG.id,
      node: issue(6, "Round totals the same way everywhere", at(9, "09:00"), {
        description: "wren-lattice shows it first: half-cent totals differ between cart and receipt.",
        updatedAt: at(10, "09:30"),
        state: IN_PROGRESS,
        assignee: named(CHIDI)
      }),
      history: [entry(9, at(10, "09:30"), CHIDI, { fromStateId: TODO.id, toStateId: IN_PROGRESS.id })]
    },
    {
      team: ENG.id,
      node: issue(7, "Print the receipt in the store's language", at(9, "17:00")),
      history: [],
      after: { trashedAt: at(10, "09:50") }
    },
    {
      team: ENG.id,
      node: issue(8, "Send the receipt as a file", at(9, "18:00"), { priority: 3, priorityLabel: "Medium", updatedAt: at(10, "09:20") }),
      history: [entry(10, at(10, "09:20"), BRAM, { fromPriority: 0, toPriority: 3 })],
      after: { movedTo: OPS.id }
    }
  ],
  comments: [
    { node: comment(1, 1, "It also happens on the hotel network.", at(2, "10:25"), { updatedAt: at(2, "10:30"), user: author(BRAM) }) },
    { node: comment(2, 2, "Deployed to staging in build 4410.", at(6, "12:05"), { user: author(DEPLOY_NOTES) }) },
    { node: comment(3, 3, "The number is on the second line now.", at(8, "09:10"), { user: author(CHIDI) }), after: "deleted" },
    {
      // Written by a person outside the workspace, through an integration: Linear credits a bot wherever it credits no user.
      node: comment(4, 4, "A customer asked for the old layout back.", at(9, "14:10"), {
        quotedText: "the new template",
        externalUser: { id: id("109"), name: "Dana Whitcombe" },
        botActor: { type: "integration" }
      })
    },
    { node: comment(5, 6, "Rounding half up everywhere.", at(10, "09:35"), { user: author(CHIDI) }) },
    { node: comment(6, 6, "Linked from the release notes.", at(9, "09:05"), { botActor: { type: "workflow" } }) },
    { node: comment(7, 5, "The export still reads the coupon field.", at(3, "11:00"), { user: author(ADA) }) }
  ],
  projects: [
    {
      teams: [ENG.id],
      node: {
        ...CHECKOUT_REWRITE,
        description: "One payment step in place of three.",
        content: "The card form, the retry and the receipt move to one page.",
        url: "https://linear.example/larkfield/project/checkout-rewrite",
        createdAt: at(1, "09:00"),
        updatedAt: at(3, "09:00"),
        trashed: null,
        targetDate: "2026-11-30",
        status: PROJECT_IN_PROGRESS,
        lead: named(ADA),
        creator: named(ADA)
      }
    },
    {
      // A project of both teams: a private team among a project's teams makes the project private.
      teams: [ENG.id, OPS.id],
      node: {
        id: id("302"),
        name: "Billing export",
        description: "",
        content: null,
        url: "https://linear.example/larkfield/project/billing-export",
        createdAt: at(9, "15:00"),
        updatedAt: at(9, "15:00"),
        trashed: null,
        targetDate: null,
        status: PROJECT_PLANNED,
        lead: null,
        creator: named(BRAM)
      }
    }
  ]
}
