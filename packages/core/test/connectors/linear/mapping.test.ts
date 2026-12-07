import { describe, expect, test } from "vitest"
import { sourceEventSchema, type PayloadOf, type SourceEvent, type StatusCategory, type Visibility } from "../../../src/connectors/contract"
import {
  commentEvent,
  isBotComment,
  isSkippedComment,
  issueEvent,
  issueObjectId,
  personEvent,
  projectEvent,
  SOURCE,
  type IssueContext
} from "../../../src/connectors/linear/mapping"
import {
  commentIdSchema,
  commentSchema,
  issueSchema,
  projectSchema,
  userSchema,
  type CommentNode,
  type HistoryEntry,
  type IssueNode,
  type ProjectNode,
  type UserNode
} from "../../../src/connectors/linear/schemas"

const TEAM = "5b0e4d1c-0000-4000-8000-0000000000e1"
const ADA = { id: "5b0e4d1c-0000-4000-8000-000000000101", name: "Ada Lindqvist" }
const BRAM = { id: "5b0e4d1c-0000-4000-8000-000000000102", name: "Bram Osei" }
const CHIDI = { id: "5b0e4d1c-0000-4000-8000-000000000103", name: "Chidi Varga" }
/** Bram as the author of a comment: a member of the workspace. */
const MEMBER = { ...BRAM, app: false }
/** An app's user, which an integration writes as. */
const APP = { id: "5b0e4d1c-0000-4000-8000-000000000104", name: "Deploy Notes", app: true }
/** A person outside the workspace, who wrote through an integration. */
const OUTSIDER = { id: "5b0e4d1c-0000-4000-8000-000000000109", name: "Dana Whitcombe" }
/** The bot Linear credits a comment to. */
const CREDITED = { type: "integration" }
const BACKLOG = { id: "5b0e4d1c-0000-4000-8000-000000000201", name: "Backlog", type: "backlog" }
const TODO = { id: "5b0e4d1c-0000-4000-8000-000000000202", name: "Todo", type: "unstarted" }
const IN_PROGRESS = { id: "5b0e4d1c-0000-4000-8000-000000000203", name: "In Progress", type: "started" }
const IN_REVIEW = { id: "5b0e4d1c-0000-4000-8000-000000000204", name: "In Review", type: "started" }
const DONE = { id: "5b0e4d1c-0000-4000-8000-000000000205", name: "Done", type: "completed" }
/** An id of the form a person's and a state's have, for which Linear gives no name. */
const NAMELESS = "5b0e4d1c-0000-4000-8000-000000000999"
/** When an entry of a history was made, unless it says another time. */
const AT = "2026-10-08T08:50:00.000Z"
/** What a change carries of an entry made at that time, for which Linear names no actor. */
const RECORDED = { at: AT, actorRef: null }

/** A read of a public team's stream that has not reached its window, with the names of the three members and the five states. */
const CONTEXT: IssueContext = {
  team: TEAM,
  visibility: "public",
  via: "backfill",
  names: {
    users: new Map([ADA, BRAM, CHIDI].map(({ id, name }) => [id, name])),
    states: new Map([BACKLOG, TODO, IN_PROGRESS, IN_REVIEW, DONE].map((state) => [state.id, state]))
  }
}

/** The issue ENG-3 of a made-up workspace as Linear sends it: it came from another team, and Linear names nobody as its creator. */
const ENG_3 = {
  id: "5b0e4d1c-0000-4000-8000-000000000403",
  identifier: "ENG-3",
  title: "Show the order number on the receipt",
  description: null,
  url: "https://linear.example/larkfield/issue/ENG-3",
  priority: 0,
  priorityLabel: "No priority",
  dueDate: null,
  createdAt: "2026-10-07T15:00:00.000Z",
  updatedAt: "2026-10-08T09:00:00.000Z",
  trashed: null,
  previousIdentifiers: ["OPS-14"],
  state: IN_REVIEW,
  assignee: BRAM,
  creator: null,
  project: null,
  history: {
    nodes: [
      {
        id: "5b0e4d1c-0000-4000-8000-000000000604",
        createdAt: "2026-10-08T08:50:00.000Z",
        actorId: null,
        fromAssigneeId: null,
        toAssigneeId: null,
        fromStateId: BACKLOG.id,
        toStateId: IN_REVIEW.id,
        fromDueDate: null,
        toDueDate: null,
        fromPriority: null,
        toPriority: null
      },
      {
        id: "5b0e4d1c-0000-4000-8000-000000000603",
        createdAt: "2026-10-07T16:00:00.000Z",
        actorId: CHIDI.id,
        fromAssigneeId: CHIDI.id,
        toAssigneeId: BRAM.id,
        fromStateId: null,
        toStateId: null,
        fromDueDate: "2026-10-30",
        toDueDate: null,
        fromPriority: null,
        toPriority: null
      }
    ],
    pageInfo: { hasNextPage: false, endCursor: "a-cursor-of-linear" }
  }
}

/** A bare issue: Linear names nobody as its creator or its assignee, and nothing that may be unset is set. */
function issue(rest: Partial<IssueNode> = {}): IssueNode {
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
function entry(change: Partial<HistoryEntry> = {}): HistoryEntry {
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

/** What the event of a live issue carries, as the event holds it. */
function payloadOf(event: SourceEvent): PayloadOf<"issue"> {
  if (event.payload === null || !("changes" in event.payload)) throw new Error("the event is no version of an issue")
  return event.payload
}

/** The changes in the event of a bare issue whose history is these entries, handed over in this order. */
function changesOf(...entries: HistoryEntry[]): PayloadOf<"issue">["changes"] {
  return payloadOf(issueEvent(issue(), entries, CONTEXT)).changes
}

/** The comment, the project and the person of the made-up workspace that the documents show as events, as Linear sends them. */
const WORKED = {
  comment: {
    id: "5b0e4d1c-0000-4000-8000-000000000501",
    body: "It also happens on the hotel network.",
    url: "https://linear.example/larkfield/issue/ENG-1#comment-1",
    createdAt: "2026-10-02T10:25:00.000Z",
    updatedAt: "2026-10-02T10:30:00.000Z",
    quotedText: null,
    issueId: "5b0e4d1c-0000-4000-8000-000000000401",
    issue: { trashed: null },
    user: MEMBER,
    externalUser: null,
    botActor: null
  },
  project: {
    id: "5b0e4d1c-0000-4000-8000-000000000301",
    name: "Checkout rewrite",
    description: "One payment step in place of three.",
    content: "The card form, the retry and the receipt move to one page.",
    url: "https://linear.example/larkfield/project/checkout-rewrite",
    createdAt: "2026-10-01T09:00:00.000Z",
    updatedAt: "2026-10-03T09:00:00.000Z",
    trashed: null,
    targetDate: "2026-11-30",
    status: { id: "5b0e4d1c-0000-4000-8000-000000000211", name: "In Progress", type: "started" },
    lead: ADA,
    creator: ADA,
    teams: { nodes: [{ visibility: "public" }], pageInfo: { hasNextPage: false } }
  },
  person: {
    ...CHIDI,
    displayName: "chidi",
    email: "chidi@example.test",
    app: false,
    url: "https://linear.example/larkfield/profiles/chidi",
    createdAt: "2026-10-01T08:15:00.000Z",
    updatedAt: "2026-10-02T11:00:00.000Z"
  }
}

/** A bare comment: Linear names nobody as its author and credits it to no bot, and it quotes nothing. */
function comment(rest: Partial<CommentNode> = {}): CommentNode {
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

/** A bare project: it says nothing of itself, Linear names nobody as its lead or its creator, and shows no team for it. */
function project(rest: Partial<ProjectNode> = {}): ProjectNode {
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
function person(rest: Partial<UserNode> = {}): UserNode {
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

/** The text an event carries; undefined for an event with no content, and for a person's. */
function textOf(event: SourceEvent): string | undefined {
  return event.payload !== null && "text" in event.payload ? event.payload.text : undefined
}

describe("the mapping of an issue", () => {
  test("makes of the worked issue the event the documents show", () => {
    const node = issueSchema.parse(ENG_3)
    const event = issueEvent(node, node.history.nodes, CONTEXT)

    expect([SOURCE, issueObjectId(ENG_3.id)]).toEqual(["linear", "issue:5b0e4d1c-0000-4000-8000-000000000403"])
    // Compared strictly: a member the documents do not show is not there at all, where it could be there and undefined.
    expect(event).toStrictEqual({
      source: "linear",
      objectId: "issue:5b0e4d1c-0000-4000-8000-000000000403",
      kind: "issue",
      sourceVersion: "2026-10-08T09:00:00.000Z",
      via: "backfill",
      occurredAt: "2026-10-08T09:00:00.000Z",
      actorRef: null,
      visibility: "public",
      op: "upsert",
      payload: {
        url: "https://linear.example/larkfield/issue/ENG-3",
        createdAt: "2026-10-07T15:00:00.000Z",
        authorName: null,
        key: "ENG-3",
        title: "Show the order number on the receipt",
        text: "",
        containerId: "5b0e4d1c-0000-4000-8000-0000000000e1",
        fields: { status: "In Review", assignee: "Bram Osei", dueDate: null, previousKeys: "OPS-14" },
        changes: [
          {
            field: "assignee",
            from: "Chidi Varga",
            to: "Bram Osei",
            at: "2026-10-07T16:00:00.000Z",
            actorRef: "linear:user:5b0e4d1c-0000-4000-8000-000000000103",
            fromRef: "linear:user:5b0e4d1c-0000-4000-8000-000000000103",
            toRef: "linear:user:5b0e4d1c-0000-4000-8000-000000000102"
          },
          {
            field: "dueDate",
            from: "2026-10-30",
            to: null,
            at: "2026-10-07T16:00:00.000Z",
            actorRef: "linear:user:5b0e4d1c-0000-4000-8000-000000000103"
          },
          {
            field: "status",
            from: "Backlog",
            to: "In Review",
            at: "2026-10-08T08:50:00.000Z",
            actorRef: null,
            fromRef: "5b0e4d1c-0000-4000-8000-000000000201",
            toRef: "5b0e4d1c-0000-4000-8000-000000000204",
            fromCategory: "backlog",
            toCategory: "started"
          }
        ],
        refs: { assignee: ["linear:user:5b0e4d1c-0000-4000-8000-000000000102"], status: "5b0e4d1c-0000-4000-8000-000000000204" },
        statusCategory: "started"
      }
    })
    expect(sourceEventSchema.parse(event)).toStrictEqual(event)
  })

  test("writes a trashed issue as a deletion with no content", () => {
    const trashed = issue({ trashed: true, creator: ADA, assignee: BRAM, description: "Half-cent totals differ between cart and receipt." })
    // Of an issue that is not in the trash, this entry's actor is the version's: the entry is at the version's own time.
    const entries = [entry({ createdAt: trashed.updatedAt, actorId: BRAM.id, fromStateId: TODO.id, toStateId: DONE.id })]
    const event = issueEvent(trashed, entries, CONTEXT)
    const kept = [null, false].map((inTrash) => issueEvent({ ...trashed, trashed: inTrash }, entries, CONTEXT))

    expect(event).toStrictEqual({
      source: "linear",
      objectId: "issue:5b0e4d1c-0000-4000-8000-000000000406",
      kind: "issue",
      sourceVersion: "2026-10-10T09:30:00.000Z",
      via: "backfill",
      occurredAt: "2026-10-10T09:30:00.000Z",
      actorRef: null,
      visibility: "public",
      op: "tombstone",
      payload: null
    })
    expect(sourceEventSchema.parse(event)).toStrictEqual(event)
    expect(kept.map(({ op, actorRef }) => [op, actorRef])).toEqual(Array(2).fill(["upsert", `linear:user:${BRAM.id}`]))
  })

  test("places each of Linear's seven state types, and no other word", () => {
    const places: [string, StatusCategory | null][] = [
      ["triage", "backlog"],
      ["backlog", "backlog"],
      ["unstarted", "todo"],
      ["started", "started"],
      ["completed", "done"],
      ["canceled", "canceled"],
      ["duplicate", "canceled"],
      ["review", null],
      // A word every object answers to is a type like any other that is none of the seven.
      ["constructor", null],
      ["toString", null],
      ["__proto__", null],
      ["hasOwnProperty", null]
    ]
    // An issue in a state of the type, which it moved into and, a minute later, out of: one table places all three.
    const placed = (type: string): unknown[] => {
      const state = { id: "5b0e4d1c-0000-4000-8000-000000000209", name: "A state of that type", type }
      const names = { users: CONTEXT.names.users, states: new Map([[state.id, state]]) }
      const moves = [entry({ toStateId: state.id }), entry({ createdAt: "2026-10-08T08:51:00.000Z", fromStateId: state.id })]
      const { statusCategory, changes } = payloadOf(issueEvent(issue({ state }), moves, { ...CONTEXT, names }))
      return [statusCategory, changes[0]?.toCategory, changes[1]?.fromCategory]
    }

    expect(places.map(([type]) => [type, ...placed(type)])).toEqual(places.map(([type, category]) => [type, category, category, category]))
  })

  // Null in an entry means unset or unchanged: a field changed only where its two sides differ.
  test("writes no change for a field whose two sides are the same", () => {
    const same = entry({
      actorId: ADA.id,
      fromAssigneeId: BRAM.id,
      toAssigneeId: BRAM.id,
      fromStateId: TODO.id,
      toStateId: TODO.id,
      fromDueDate: "2026-10-30",
      toDueDate: "2026-10-30",
      fromPriority: 2,
      toPriority: 2
    })

    expect(changesOf(entry({ actorId: ADA.id }))).toEqual([])
    expect(changesOf(same)).toEqual([])
  })

  test("writes an assignment from no one and to no one, and a status from no state and to none", () => {
    const [bram, todo] = [`linear:user:${BRAM.id}`, TODO.id]

    expect(changesOf(entry({ toAssigneeId: BRAM.id, toStateId: TODO.id }))).toStrictEqual([
      { field: "assignee", from: null, to: "Bram Osei", ...RECORDED, fromRef: null, toRef: bram },
      { field: "status", from: null, to: "Todo", ...RECORDED, fromRef: null, toRef: todo, fromCategory: null, toCategory: "todo" }
    ])
    expect(changesOf(entry({ fromAssigneeId: BRAM.id, fromStateId: TODO.id }))).toStrictEqual([
      { field: "assignee", from: "Bram Osei", to: null, ...RECORDED, fromRef: bram, toRef: null },
      { field: "status", from: "Todo", to: null, ...RECORDED, fromRef: todo, toRef: null, fromCategory: "todo", toCategory: null }
    ])
  })

  test("keeps the id of a person or a state it has no name for", () => {
    const [nameless, bram] = [`linear:user:${NAMELESS}`, `linear:user:${BRAM.id}`]
    const from = entry({ fromAssigneeId: NAMELESS, toAssigneeId: BRAM.id, fromStateId: NAMELESS, toStateId: DONE.id })
    const to = entry({ fromAssigneeId: BRAM.id, toAssigneeId: NAMELESS, fromStateId: DONE.id, toStateId: NAMELESS })

    // Compared strictly: the category of a state with no name is left out. Written as null, it would say the state has none.
    expect(changesOf(from)).toStrictEqual([
      { field: "assignee", from: "unknown", to: "Bram Osei", ...RECORDED, fromRef: nameless, toRef: bram },
      { field: "status", from: "unknown", to: "Done", ...RECORDED, fromRef: NAMELESS, toRef: DONE.id, toCategory: "done" }
    ])
    expect(changesOf(to)).toStrictEqual([
      { field: "assignee", from: "Bram Osei", to: "unknown", ...RECORDED, fromRef: bram, toRef: nameless },
      { field: "status", from: "Done", to: "unknown", ...RECORDED, fromRef: DONE.id, toRef: NAMELESS, fromCategory: "done" }
    ])
  })

  test("writes one change for each field an entry holds, in the order owner, status, due date, priority, all at the entry's time and by its actor", () => {
    const recorded = { at: "2026-10-07T16:00:00.000Z", actorRef: `linear:user:${ADA.id}` }
    const whole = entry({
      createdAt: recorded.at,
      actorId: ADA.id,
      fromAssigneeId: ADA.id,
      toAssigneeId: BRAM.id,
      fromStateId: BACKLOG.id,
      toStateId: IN_REVIEW.id,
      fromDueDate: "2026-10-30",
      toDueDate: "2026-11-06",
      fromPriority: 0,
      toPriority: 2
    })

    expect(changesOf(whole)).toStrictEqual([
      {
        field: "assignee",
        from: "Ada Lindqvist",
        to: "Bram Osei",
        ...recorded,
        fromRef: `linear:user:${ADA.id}`,
        toRef: `linear:user:${BRAM.id}`
      },
      {
        field: "status",
        from: "Backlog",
        to: "In Review",
        ...recorded,
        fromRef: BACKLOG.id,
        toRef: IN_REVIEW.id,
        fromCategory: "backlog",
        toCategory: "started"
      },
      { field: "dueDate", from: "2026-10-30", to: "2026-11-06", ...recorded },
      { field: "priority", from: "No priority", to: "High", ...recorded }
    ])
  })

  // An entry holds a priority as its number alone.
  test("names a priority by Linear's five labels", () => {
    const raised = (priority: number): unknown => changesOf(entry({ toPriority: priority }))[0]?.to

    expect([0, 1, 2, 3, 4].map(raised)).toEqual(["No priority", "Urgent", "High", "Medium", "Low"])
    expect([7, 5, -1, 1.5].map(raised)).toEqual(Array(4).fill("unknown"))
    expect(changesOf(entry({ fromPriority: 1 }))).toStrictEqual([{ field: "priority", from: "Urgent", to: null, ...RECORDED }])
  })

  test("writes the history oldest first, however it was sent", () => {
    const first = entry({ createdAt: "2026-10-02T09:00:00.000Z", toDueDate: "2026-10-16" })
    const second = entry({ createdAt: "2026-10-03T09:00:00.000Z", fromDueDate: "2026-10-16", toDueDate: "2026-10-23" })
    const third = entry({ createdAt: "2026-10-03T09:00:00.001Z", fromDueDate: "2026-10-23", toDueDate: "2026-10-30" })
    // Two changes of one time, the second of which Linear sends first: it sends the newest first.
    const begun = entry({ createdAt: "2026-10-05T09:00:00.000Z", fromStateId: TODO.id, toStateId: IN_PROGRESS.id })
    const ended = entry({ createdAt: "2026-10-05T09:00:00.000Z", fromStateId: IN_PROGRESS.id, toStateId: DONE.id })
    const written = (...entries: HistoryEntry[]): unknown[] => changesOf(...entries).map((change) => change.to)

    expect(written(third, second, first)).toEqual(["2026-10-16", "2026-10-23", "2026-10-30"])
    expect(written(first, second, third)).toEqual(["2026-10-16", "2026-10-23", "2026-10-30"])
    expect(written(second, third, first)).toEqual(["2026-10-16", "2026-10-23", "2026-10-30"])
    expect(written(ended, begun)).toEqual(["In Progress", "Done"])
    expect(written(ended, first, begun, third)).toEqual(["2026-10-16", "2026-10-30", "In Progress", "Done"])
  })

  test("names the actor of a version only when Linear ties one to it", () => {
    const [before, version, after] = ["2026-10-08T08:59:59.999Z", "2026-10-08T09:00:00.000Z", "2026-10-08T09:00:00.001Z"]
    const [ada, bram] = [`linear:user:${ADA.id}`, `linear:user:${BRAM.id}`]
    // An issue that Ada made and that was updated a millisecond later, and the same issue never updated.
    const updated = issue({ creator: ADA, createdAt: before, updatedAt: version })
    const made = { ...updated, createdAt: version }
    const by = (actorId: string | null, createdAt: string): HistoryEntry => entry({ createdAt, actorId, toDueDate: "2026-10-30" })
    const actorOf = (node: IssueNode, ...entries: HistoryEntry[]): string | null => issueEvent(node, entries, CONTEXT).actorRef

    // The actor of the newest entry, where that entry is at the version's own time: a millisecond before or after it is not.
    expect(actorOf(updated, by(BRAM.id, version))).toBe(bram)
    expect([before, after].map((createdAt) => actorOf(updated, by(BRAM.id, createdAt)))).toEqual([null, null])
    expect(actorOf(updated, by(null, version))).toBeNull()
    expect(actorOf(updated, by(CHIDI.id, before), by(BRAM.id, version))).toBe(bram)
    expect(actorOf(updated, by(BRAM.id, version), by(CHIDI.id, version))).toBe(bram)
    // The creator, of an issue that has no history and was never updated: its version is at the time it was made.
    expect(actorOf(made)).toBe(ada)
    expect([before, after].map((createdAt) => actorOf({ ...made, createdAt }))).toEqual([null, null])
    expect(actorOf({ ...made, creator: null })).toBeNull()
    expect(actorOf(made, by(BRAM.id, before))).toBeNull()
  })

  test("names the creator as the author and takes the description as the text, where Linear gives either", () => {
    const told = issue({ creator: ADA, description: "Half-cent totals differ between cart and receipt." })

    expect(payloadOf(issueEvent(told, [], CONTEXT))).toMatchObject({ authorName: "Ada Lindqvist", text: told.description })
    expect(payloadOf(issueEvent(issue(), [], CONTEXT))).toMatchObject({ authorName: null, text: "" })
  })

  // An item's text prints its fields in the order they are written in.
  test("prints the three fields always and the others only when set, in one order", () => {
    const full = issue({
      assignee: BRAM,
      dueDate: "2026-11-06",
      priority: 2,
      priorityLabel: "High",
      project: { id: "5b0e4d1c-0000-4000-8000-000000000301", name: "Checkout rewrite" },
      previousIdentifiers: ["OPS-14", "WEB-3"]
    })
    const fieldsOf = (node: IssueNode): [string, unknown][] => Object.entries(payloadOf(issueEvent(node, [], CONTEXT)).fields)

    expect(fieldsOf(issue())).toEqual([
      ["status", "Todo"],
      ["assignee", null],
      ["dueDate", null]
    ])
    expect(fieldsOf(full)).toEqual([
      ["status", "Todo"],
      ["assignee", "Bram Osei"],
      ["dueDate", "2026-11-06"],
      ["priority", "High"],
      ["project", "Checkout rewrite"],
      ["previousKeys", "OPS-14 WEB-3"]
    ])
    // What an issue's priority is called is Linear's own word for it, also where the five labels of a history have none.
    expect(fieldsOf(issue({ priority: 5, priorityLabel: "Critical" })).at(-1)).toEqual(["priority", "Critical"])
  })

  test("lists nobody for an issue assigned to no one", () => {
    expect(payloadOf(issueEvent(issue(), [], CONTEXT)).refs).toStrictEqual({ assignee: [], status: TODO.id })
    expect(payloadOf(issueEvent(issue({ assignee: BRAM }), [], CONTEXT)).refs?.assignee).toEqual([`linear:user:${BRAM.id}`])
  })

  test("carries the team it was read in, that team's visibility and how the read came by it", () => {
    const team = "5b0e4d1c-0000-4000-8000-0000000000e2"
    const context: IssueContext = { ...CONTEXT, team, visibility: "private", via: "poll" }
    const [live, trashed] = [issue(), issue({ trashed: true })].map((node) => issueEvent(node, [], context))

    expect(live).toMatchObject({ visibility: "private", via: "poll", payload: { containerId: team } })
    expect(trashed).toMatchObject({ visibility: "private", via: "poll", op: "tombstone" })
  })
})

describe("the mapping of a comment, a project and a person", () => {
  test("tells a bot's comment by Linear's marks", () => {
    // By an app's user, alone and beside an external person; credited to a bot with no external person, alone and beside a member.
    const bots = [
      { user: APP, externalUser: null, botActor: null },
      { user: APP, externalUser: OUTSIDER, botActor: null },
      { user: null, externalUser: null, botActor: CREDITED },
      { user: MEMBER, externalUser: null, botActor: CREDITED }
    ]
    // A member's, an external person's, an external person's that Linear also credits to a bot, and one that bears no mark.
    const people = [
      { user: MEMBER, externalUser: null, botActor: null },
      { user: null, externalUser: OUTSIDER, botActor: null },
      { user: null, externalUser: OUTSIDER, botActor: CREDITED },
      { user: null, externalUser: null, botActor: null }
    ]

    expect(bots.map((marks) => isBotComment(marks))).toEqual([true, true, true, true])
    expect(people.map((marks) => isBotComment(marks))).toEqual([false, false, false, false])
  })

  test("leaves a bot's comment and a comment on a trashed issue unread", () => {
    const onIssue = (trashed: boolean | null): CommentNode => comment({ user: MEMBER, issue: { trashed } })
    // A listing reads these four members of a comment and no other, and asks the same question of them.
    const listed = commentIdSchema.parse({
      id: onIssue(true).id,
      user: { app: false },
      externalUser: null,
      botActor: null,
      issue: { trashed: true }
    })

    expect([comment({ user: APP }), comment({ botActor: CREDITED })].map((node) => isSkippedComment(node))).toEqual([true, true])
    expect([true, null, false].map((trashed) => isSkippedComment(onIssue(trashed)))).toEqual([true, false, false])
    expect([listed, { ...listed, issue: { trashed: null } }].map((node) => isSkippedComment(node))).toEqual([true, false])
  })

  test("makes of the worked comment, project and person the events the documents show", () => {
    const events = [
      commentEvent(commentSchema.parse(WORKED.comment), "public", "backfill"),
      projectEvent(projectSchema.parse(WORKED.project), "backfill"),
      personEvent(userSchema.parse(WORKED.person), "backfill")
    ]

    // Compared strictly, as the worked issue is. The comment's version is its last edit, at 10:30, and not its creation, at 10:25.
    expect(events).toStrictEqual([
      {
        source: "linear",
        objectId: "comment:5b0e4d1c-0000-4000-8000-000000000501",
        kind: "comment",
        sourceVersion: "2026-10-02T10:30:00.000Z",
        via: "backfill",
        occurredAt: "2026-10-02T10:30:00.000Z",
        actorRef: "linear:user:5b0e4d1c-0000-4000-8000-000000000102",
        visibility: "public",
        op: "upsert",
        payload: {
          url: "https://linear.example/larkfield/issue/ENG-1#comment-1",
          createdAt: "2026-10-02T10:25:00.000Z",
          authorName: "Bram Osei",
          parentId: "issue:5b0e4d1c-0000-4000-8000-000000000401",
          text: "It also happens on the hotel network."
        }
      },
      {
        source: "linear",
        objectId: "project:5b0e4d1c-0000-4000-8000-000000000301",
        kind: "document",
        sourceVersion: "2026-10-03T09:00:00.000Z",
        via: "backfill",
        occurredAt: "2026-10-03T09:00:00.000Z",
        actorRef: null,
        visibility: "public",
        op: "upsert",
        payload: {
          url: "https://linear.example/larkfield/project/checkout-rewrite",
          createdAt: "2026-10-01T09:00:00.000Z",
          authorName: "Ada Lindqvist",
          title: "Checkout rewrite",
          text: "One payment step in place of three.\n\nThe card form, the retry and the receipt move to one page.",
          containerId: null,
          fields: { status: "In Progress", lead: "Ada Lindqvist", targetDate: "2026-11-30" },
          refs: { status: "5b0e4d1c-0000-4000-8000-000000000211" },
          statusCategory: "started"
        }
      },
      {
        source: "linear",
        objectId: "linear:user:5b0e4d1c-0000-4000-8000-000000000103",
        kind: "person",
        sourceVersion: "2026-10-02T11:00:00.000Z",
        via: "backfill",
        occurredAt: "2026-10-02T11:00:00.000Z",
        actorRef: null,
        visibility: "public",
        op: "upsert",
        payload: {
          url: "https://linear.example/larkfield/profiles/chidi",
          createdAt: "2026-10-01T08:15:00.000Z",
          displayName: "Chidi Varga",
          handle: "chidi",
          email: "chidi@example.test",
          bot: false
        }
      }
    ])
  })

  // Labelled by the team of the stream that read it, a project of two teams would carry the label of whichever stored it first.
  test("labels a project by its own teams", () => {
    const labelOf = (visibilities: string[], hasNextPage = false): Visibility => {
      const teams = { nodes: visibilities.map((visibility) => ({ visibility })), pageInfo: { hasNextPage } }
      return projectEvent(project({ teams }), "poll").visibility
    }

    expect(labelOf(["public"])).toBe("public")
    expect(labelOf(["public", "public"])).toBe("public")
    expect(labelOf(["public", "private"])).toBe("private")
    expect(labelOf(["private", "public"])).toBe("private")
    expect(labelOf(["public", "secret"])).toBe("private")
    expect(labelOf([])).toBe("private")
    // A list that goes on does not say that every team is public.
    expect(labelOf(["public"], true)).toBe("private")
  })

  test("names a comment's author and parent", () => {
    const bram = `linear:user:${BRAM.id}`
    const written = (rest: Partial<CommentNode>): SourceEvent => commentEvent(comment(rest), "private", "poll")

    expect(written({ user: MEMBER })).toMatchObject({
      actorRef: bram,
      visibility: "private",
      via: "poll",
      payload: { authorName: "Bram Osei", parentId: "issue:5b0e4d1c-0000-4000-8000-000000000406" }
    })
    // An external person is no user of the workspace: there is a name to show, and no id to name them by.
    expect(written({ externalUser: OUTSIDER })).toMatchObject({ actorRef: null, payload: { authorName: "Dana Whitcombe" } })
    expect(written({ user: MEMBER, externalUser: OUTSIDER })).toMatchObject({ actorRef: bram, payload: { authorName: "Bram Osei" } })
    expect(written({})).toMatchObject({ actorRef: null, payload: { authorName: null } })
  })

  test("puts the passage a comment quotes before it", () => {
    const written = (quotedText: string | null): string | undefined => textOf(commentEvent(comment({ quotedText }), "public", "poll"))

    expect(written("new template")).toBe("> new template\n\nRounding half up everywhere.")
    expect(written(null)).toBe("Rounding half up everywhere.")
    expect(written("")).toBe("Rounding half up everywhere.")
  })

  test("writes a project's summary and its overview as one text", () => {
    const [summary, overview] = ["One payment step in place of three.", "The card form, the retry and the receipt move to one page."]
    const written = (description: string, content: string | null): string | undefined =>
      textOf(projectEvent(project({ description, content }), "poll"))

    expect(written(summary, overview)).toBe(`${summary}\n\n${overview}`)
    expect([written(summary, null), written(summary, "")]).toEqual([summary, summary])
    expect(written("", overview)).toBe(overview)
    expect([written("", null), written("", "")]).toEqual(["", ""])
  })

  // An item's text prints a document's fields too, in the order they are written in.
  test("carries a project's status, lead and target date as fields, with the status's id and category", () => {
    const fieldsOf = (node: ProjectNode): [string, unknown][] => {
      const { payload } = projectEvent(node, "poll")
      return payload !== null && "fields" in payload ? Object.entries(payload.fields ?? {}) : []
    }

    expect(fieldsOf(projectSchema.parse(WORKED.project))).toEqual([
      ["status", "In Progress"],
      ["lead", "Ada Lindqvist"],
      ["targetDate", "2026-11-30"]
    ])
    // Compared strictly: a project is assigned to nobody, so beside its fields there is the id of its status and no list of people.
    expect(projectEvent(project(), "poll").payload).toStrictEqual({
      url: "https://linear.example/larkfield/project/billing-export",
      createdAt: "2026-10-09T15:00:00.000Z",
      authorName: null,
      title: "Billing export",
      text: "",
      containerId: null,
      fields: { status: "Planned", lead: null, targetDate: null },
      refs: { status: "5b0e4d1c-0000-4000-8000-000000000212" },
      statusCategory: "todo"
    })
  })

  test("places each of Linear's project status types, and not the deprecated one", () => {
    const places: [string, StatusCategory | null][] = [
      ["backlog", "backlog"],
      ["planned", "todo"],
      ["started", "started"],
      ["completed", "done"],
      ["canceled", "canceled"],
      ["paused", null],
      // What the state of an issue can be and the status of a project cannot, and two words every object answers to.
      ["triage", null],
      ["unstarted", null],
      ["duplicate", null],
      ["constructor", null],
      ["__proto__", null]
    ]
    const placed = (type: string): unknown => {
      const status = { id: "5b0e4d1c-0000-4000-8000-000000000219", name: "A status of that type", type }
      const { payload } = projectEvent(project({ status }), "poll")
      return payload !== null && "statusCategory" in payload ? payload.statusCategory : undefined
    }

    expect(places.map(([type]) => [type, placed(type)])).toEqual(places)
  })

  test("writes a trashed project as a deletion, with no actor", () => {
    // Never updated: were it not in the trash, its creator would be the actor of this version.
    const teams = { nodes: [{ visibility: "public" }], pageInfo: { hasNextPage: false } }
    const trashed = project({ trashed: true, creator: ADA, description: "The month's invoices as one file.", teams })
    const event = projectEvent(trashed, "poll")
    const kept = [null, false].map((inTrash) => projectEvent({ ...trashed, trashed: inTrash }, "poll"))

    expect(event).toStrictEqual({
      source: "linear",
      objectId: "project:5b0e4d1c-0000-4000-8000-000000000302",
      kind: "document",
      sourceVersion: "2026-10-09T15:00:00.000Z",
      via: "poll",
      occurredAt: "2026-10-09T15:00:00.000Z",
      actorRef: null,
      visibility: "public",
      op: "tombstone",
      payload: null
    })
    expect(kept.map(({ op, actorRef }) => [op, actorRef])).toEqual(Array(2).fill(["upsert", `linear:user:${ADA.id}`]))
  })

  test("names a project's creator as its actor only while it was never updated", () => {
    const [before, made, after] = ["2026-10-09T14:59:59.999Z", "2026-10-09T15:00:00.000Z", "2026-10-09T15:00:00.001Z"]
    // A version of a project that Bram leads, made by Ada unless by somebody Linear does not name.
    const versionAt = (updatedAt: string, creator: ProjectNode["creator"] = ADA): SourceEvent =>
      projectEvent(project({ creator, lead: BRAM, createdAt: made, updatedAt }), "poll")

    expect(versionAt(made).actorRef).toBe(`linear:user:${ADA.id}`)
    expect([before, after].map((updatedAt) => versionAt(updatedAt).actorRef)).toEqual([null, null])
    expect(versionAt(made, null).actorRef).toBeNull()
    // Its creator stays its author, whoever leads it and whenever it was updated.
    expect(versionAt(after)).toMatchObject({ payload: { authorName: "Ada Lindqvist", fields: { lead: "Bram Osei" } } })
  })

  test("writes a person under the id every other event names them by", () => {
    const id = "linear:user:5b0e4d1c-0000-4000-8000-000000000102"
    const event = personEvent(person({ ...BRAM, displayName: "bram", email: "bram@example.test" }), "poll")
    // Bram as the author of a comment, the creator of a project, the assignee of an issue, and the actor and one side of a change.
    const assigned = entry({ actorId: BRAM.id, toAssigneeId: BRAM.id })
    const { refs, changes } = payloadOf(issueEvent(issue({ assignee: BRAM }), [assigned], CONTEXT))
    const named = [
      commentEvent(comment({ user: MEMBER }), "public", "poll").actorRef,
      projectEvent(project({ creator: BRAM }), "poll").actorRef,
      refs?.assignee?.[0],
      changes[0]?.actorRef,
      changes[0]?.toRef
    ]

    expect(event.objectId).toBe(id)
    expect(named).toEqual(Array(5).fill(id))
    // The event schema refuses a person under any other form of id.
    expect(sourceEventSchema.parse(event)).toStrictEqual(event)
  })

  test("gives a person Linear's full name, its nick name as the handle and the address Linear vouches for", () => {
    const joined = person({ updatedAt: "2026-10-02T11:00:00.000Z" })

    expect(personEvent(joined, "poll")).toStrictEqual({
      source: "linear",
      objectId: "linear:user:5b0e4d1c-0000-4000-8000-000000000101",
      kind: "person",
      sourceVersion: "2026-10-02T11:00:00.000Z",
      via: "poll",
      occurredAt: "2026-10-02T11:00:00.000Z",
      actorRef: null,
      visibility: "public",
      op: "upsert",
      payload: {
        url: "https://linear.example/larkfield/profiles/ada",
        createdAt: "2026-10-01T08:00:00.000Z",
        displayName: "Ada Lindqvist",
        handle: "ada",
        email: "ada@example.test",
        bot: false
      }
    })
  })

  test("keeps an app's address out, and says it is a bot", () => {
    const app = person({ ...APP, displayName: "deploy-notes", email: "deploy-notes@example.test" })

    expect(personEvent(app, "poll").payload).toMatchObject({ displayName: "Deploy Notes", handle: "deploy-notes", email: null, bot: true })
  })

  // The event schema takes null for a handle and for an address, and no empty text.
  test("leaves out a handle or an address that is empty", () => {
    expect(personEvent(person({ displayName: "" }), "poll").payload).toMatchObject({ handle: null, email: "ada@example.test" })
    expect(personEvent(person({ email: "" }), "poll").payload).toMatchObject({ handle: "ada", email: null })
  })

  // Each kind at its fullest and at its barest, and what is written of an item in the trash.
  test("writes only events the event schema takes", () => {
    const worked = issueSchema.parse(ENG_3)
    const events = [
      issueEvent(worked, worked.history.nodes, CONTEXT),
      issueEvent(issue(), [], CONTEXT),
      issueEvent(issue({ trashed: true }), [], CONTEXT),
      commentEvent(commentSchema.parse(WORKED.comment), "public", "backfill"),
      commentEvent(comment({ body: "" }), "private", "poll"),
      commentEvent(comment({ externalUser: OUTSIDER, botActor: CREDITED, quotedText: "new template" }), "private", "poll"),
      projectEvent(projectSchema.parse(WORKED.project), "backfill"),
      projectEvent(project({ name: "" }), "poll"),
      projectEvent(project({ trashed: true }), "poll"),
      personEvent(userSchema.parse(WORKED.person), "backfill"),
      personEvent(person({ displayName: "", email: "" }), "poll"),
      personEvent(person({ ...APP, displayName: "", email: "deploy-notes@example.test" }), "poll")
    ]

    expect(events.map((event) => sourceEventSchema.parse(event))).toStrictEqual(events)
  })
})
