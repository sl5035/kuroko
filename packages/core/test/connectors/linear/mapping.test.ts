import { describe, expect, test } from "vitest"
import { sourceEventSchema, type PayloadOf, type SourceEvent, type StatusCategory } from "../../../src/connectors/contract"
import { issueEvent, issueObjectId, SOURCE, type IssueContext } from "../../../src/connectors/linear/mapping"
import { issueSchema, type HistoryEntry, type IssueNode } from "../../../src/connectors/linear/schemas"

const TEAM = "5b0e4d1c-0000-4000-8000-0000000000e1"
const ADA = { id: "5b0e4d1c-0000-4000-8000-000000000101", name: "Ada Lindqvist" }
const BRAM = { id: "5b0e4d1c-0000-4000-8000-000000000102", name: "Bram Osei" }
const CHIDI = { id: "5b0e4d1c-0000-4000-8000-000000000103", name: "Chidi Varga" }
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

/** A read of a public team's stream that has not reached its window, with a name for every person and state above. */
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
