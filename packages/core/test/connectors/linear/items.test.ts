import { describe, expect, test } from "vitest"
import { z } from "zod"
import type { ItemFailure, SourceEvent } from "../../../src/connectors/contract"
import { eventsOf, REQUESTS_A_BATCH, type ItemsContext, type KnownNames } from "../../../src/connectors/linear/items"
import { commentEvent, issueEvent, personEvent, projectEvent } from "../../../src/connectors/linear/mapping"
import { QUERIES } from "../../../src/connectors/linear/queries"
import type { CommentNode, HistoryEntry, IssueNode } from "../../../src/connectors/linear/schemas"
import { scopeOf } from "../../../src/connectors/linear/streams"
import { KurokoError } from "../../../src/platform/errors"
import type { RecordedResponse, TestPlatform } from "../../../src/testing/index"
import {
  ADA,
  APP,
  BACKLOG,
  BRAM,
  CHIDI,
  comment,
  CREDITED,
  DONE,
  entry,
  historyOf,
  idOf,
  IN_PROGRESS,
  issue,
  MEMBER,
  NAMELESS,
  numbered,
  OUTSIDER,
  person,
  project,
  TODO,
  type Named,
  type State
} from "./nodes"
import { answered, askedOf, asking, clientOf, failureOf, further, NEVER, platformOn, stateNames, userNames } from "./scripted"

/**
 * What `eventsOf` is handed beside a page's items: a first read of a stream of an account that reads the public team t1, on
 * a client that is answered with `replies` in their order and has sent nothing yet. `rest` says what a test has otherwise.
 */
function reading(
  stream: string,
  replies: RecordedResponse[] = [],
  rest: Partial<ItemsContext> = {}
): { platform: TestPlatform; context: ItemsContext } {
  const platform = platformOn(replies)
  const context: ItemsContext = {
    client: clientOf(platform),
    scope: scopeOf(stream, ["t1"]),
    visibility: "public",
    via: "backfill",
    names: known(),
    sentBefore: 0,
    signal: NEVER,
    ...rest
  }
  return { platform, context }
}

/** The names a read knows once it has learnt of these people and these states. */
function known(people: Named[] = [], states: State[] = []): KnownNames {
  return {
    users: new Map(people.map(({ id, name }) => [id, name])),
    states: new Map(states.map(({ id, name, type }) => [id, { name, type }]))
  }
}

/** What the mapping makes of an issue and its whole history in such a read, by the names the read knows. */
function eventOf(node: IssueNode, entries: HistoryEntry[] = [], names: KnownNames = known()): SourceEvent {
  return issueEvent(node, entries, { team: "t1", visibility: "public", via: "backfill", names })
}

/** The failure of an issue whose history could not be read whole. */
function unread({ id }: IssueNode): ItemFailure {
  return { source: "linear", kind: "issue", objectId: `issue:${id}`, reason: "history_unread" }
}

/** Sends `count` requests through a read's client: those a read has made before it hands a page's items over. */
async function spend({ client }: ItemsContext, count: number): Promise<void> {
  for (let sent = 0; sent < count; sent++) await client.ask(QUERIES.IssueChanged, {}, z.unknown(), NEVER)
}

describe("a page's items as events", () => {
  test("makes of each kind's items the events of that kind", async () => {
    const shared = project({ teams: { nodes: [{ visibility: "public" }], pageInfo: { hasNextPage: false } } })
    const pages: Array<[stream: string, node: unknown]> = [
      ["issues:t1", issue()],
      ["comments:t1", comment({ user: MEMBER })],
      ["projects:t1", shared],
      ["people", person()]
    ]

    const read: Array<Awaited<ReturnType<typeof eventsOf>>> = []
    for (const [stream, node] of pages)
      read.push(await eventsOf([node], reading(stream, [], { visibility: "private", via: "poll" }).context))

    expect(read).toEqual([
      { events: [issueEvent(issue(), [], { team: "t1", visibility: "private", via: "poll", names: known() })], failures: [] },
      { events: [commentEvent(comment({ user: MEMBER }), "private", "poll")], failures: [] },
      { events: [projectEvent(shared, "poll")], failures: [] },
      { events: [personEvent(person(), "poll")], failures: [] }
    ])
    // An issue and a comment are as visible as the stream's team. A project is as visible as its own teams, and a person is public.
    expect(read.flatMap(({ events }) => events.map(({ kind, objectId, visibility }) => [kind, objectId, visibility]))).toEqual([
      ["issue", "issue:5b0e4d1c-0000-4000-8000-000000000406", "private"],
      ["comment", "comment:5b0e4d1c-0000-4000-8000-000000000505", "private"],
      ["document", "project:5b0e4d1c-0000-4000-8000-000000000302", "public"],
      ["person", "linear:user:5b0e4d1c-0000-4000-8000-000000000101", "public"]
    ])
  })

  test("passes over a bot's comment without a word", async () => {
    const [members, apps, credited, outsiders] = [
      comment({ id: idOf(1), user: MEMBER }),
      comment({ id: idOf(2), user: APP }),
      comment({ id: idOf(3), botActor: CREDITED }),
      comment({ id: idOf(4), externalUser: OUTSIDER, botActor: CREDITED })
    ]
    const { platform, context } = reading("comments:t1")

    const read = await eventsOf([members, apps, credited, outsiders], context)

    // What a person outside the workspace wrote through an integration is theirs, whatever bot Linear credits it to.
    expect(read).toEqual({
      events: [commentEvent(members, "public", "backfill"), commentEvent(outsiders, "public", "backfill")],
      failures: []
    })
    expect(platform.http.requests).toEqual([])
    expect(platform.logger.records).toEqual([])
  })

  test("passes over a comment on a trashed issue", async () => {
    const onIssue = (trashed: boolean | null): CommentNode => comment({ user: MEMBER, issue: { trashed } })
    const { context } = reading("comments:t1")

    expect(await eventsOf([onIssue(true)], context)).toEqual({ events: [], failures: [] })
    expect(await eventsOf([onIssue(null)], context)).toEqual({ events: [commentEvent(onIssue(null), "public", "backfill")], failures: [] })
    expect(await eventsOf([onIssue(false)], context)).toEqual({
      events: [commentEvent(onIssue(false), "public", "backfill")],
      failures: []
    })
  })

  test("turns one item that does not fit into one failure that names it, and reads the rest", async () => {
    const [before, after] = [comment({ id: idOf(1), user: MEMBER }), comment({ id: idOf(3) })]
    const undated = { ...comment({ id: idOf(2) }), updatedAt: "yesterday" }
    const { platform, context } = reading("comments:t1")

    const read = await eventsOf([before, undated, 7, after], context)

    // Compared whole: a failure holds its item's id and a code, and nothing else of what the item said.
    expect(read).toEqual({
      events: [commentEvent(before, "public", "backfill"), commentEvent(after, "public", "backfill")],
      failures: [
        { source: "linear", kind: "comment", objectId: `comment:${idOf(2)}`, reason: "schema_drift" },
        { source: "linear", kind: "comment", objectId: "comment:unknown", reason: "schema_drift" }
      ]
    })
    expect(platform.logger.records).toEqual([])
  })

  test.each([
    ["issues:t1", "issue", "issue:"],
    ["comments:t1", "comment", "comment:"],
    ["projects:t1", "document", "project:"],
    ["people", "person", "linear:user:"]
  ])("names an item of %s that tells no id of its own as unknown, behind the word of its kind", async (stream, kind, word) => {
    const strays = [7, null, "an item", [], {}, { id: 7 }, { id: "" }, { id: null }, { id: ["a list"] }]

    const read = await eventsOf([...strays, { id: idOf(1) }], reading(stream).context)

    expect(read).toEqual({
      events: [],
      failures: [
        ...strays.map(() => ({ source: "linear", kind, objectId: `${word}unknown`, reason: "schema_drift" })),
        { source: "linear", kind, objectId: `${word}${idOf(1)}`, reason: "schema_drift" }
      ]
    })
  })

  // The trash is Linear's only word for a deletion, and a deletion takes an id and a time of an item: no other member may lose it.
  test.each<[string, object]>([
    ["a label of its priority that is null", { ...numbered(1, { trashed: true }), priorityLabel: null }],
    ["no state", { ...numbered(1, { trashed: true }), state: null }],
    [
      "a history that says more follows and holds an entry whose priority is a word",
      { ...numbered(1, { trashed: true }), history: { ...historyOf([], "after-1"), nodes: [{ ...entry(), fromPriority: "high" }] } }
    ],
    [
      "nothing but its id, its time in another zone and the trash's word",
      { id: idOf(1), updatedAt: "2026-10-10T11:30:00+02:00", trashed: true }
    ]
  ])("makes of a trashed issue the deletion it is, though it has %s", async (_drift, trashed) => {
    const { platform, context } = reading("issues:t1", [], { visibility: "private", via: "poll" })

    const read = await eventsOf([trashed, numbered(2)], context)

    expect(read).toStrictEqual({
      events: [
        {
          source: "linear",
          objectId: `issue:${idOf(1)}`,
          kind: "issue",
          sourceVersion: "2026-10-10T09:30:00.000Z+trashed",
          via: "poll",
          occurredAt: "2026-10-10T09:30:00.000Z",
          actorRef: null,
          visibility: "private",
          op: "tombstone",
          payload: null
        },
        issueEvent(numbered(2), [], { team: "t1", visibility: "private", via: "poll", names: known() })
      ],
      failures: []
    })
    // Nothing is asked of a trashed issue's history, whether or not the rest of it could be read.
    expect(platform.http.requests).toEqual([])
  })

  test("makes of a trashed project that does not fit otherwise its deletion, labelled by its teams where they can be read", async () => {
    const everybodys = { nodes: [{ visibility: "public" }], pageInfo: { hasNextPage: false } }
    const binned = { ...project({ trashed: true, teams: everybodys }), description: null }
    // A project that is not in the trash is to be stored: one that cannot be read is a failure.
    const kept = { ...project({ id: idOf(4), teams: everybodys }), description: null }
    const nodes = [
      { ...binned, id: idOf(1) },
      { ...binned, id: idOf(2), teams: { nodes: [{ visibility: 7 }], pageInfo: { hasNextPage: false } } },
      { id: idOf(3), updatedAt: binned.updatedAt, trashed: true },
      kept
    ]

    const read = await eventsOf(nodes, reading("projects:t1", [], { via: "poll" }).context)

    // Teams that cannot be read show no team that is public, so such a deletion is labelled as a project of no team is.
    const deletion = (number: number, visibility: string): object => ({
      source: "linear",
      objectId: `project:${idOf(number)}`,
      kind: "document",
      sourceVersion: "2026-10-09T15:00:00.000Z+trashed",
      via: "poll",
      occurredAt: "2026-10-09T15:00:00.000Z",
      actorRef: null,
      visibility,
      op: "tombstone",
      payload: null
    })
    expect(read).toStrictEqual({
      events: [deletion(1, "public"), deletion(2, "private"), deletion(3, "private")],
      failures: [{ source: "linear", kind: "document", objectId: `project:${idOf(4)}`, reason: "schema_drift" }]
    })
  })

  test("passes over a comment that is left unread, though it does not fit otherwise", async () => {
    const onTrashed = { ...comment({ id: idOf(1), user: MEMBER, issue: { trashed: true } }), body: null }
    const [apps, credited] = [
      { ...comment({ id: idOf(2), user: APP }), url: "no link" },
      { id: idOf(3), user: null, externalUser: null, botActor: CREDITED, issue: { trashed: null } }
    ]
    // A member's comment on an issue that is not in the trash is to be stored: one that cannot be read is a failure.
    const members = { ...comment({ id: idOf(4), user: MEMBER }), body: null }

    const read = await eventsOf([onTrashed, apps, credited, members], reading("comments:t1").context)

    expect(read).toStrictEqual({
      events: [],
      failures: [{ source: "linear", kind: "comment", objectId: `comment:${idOf(4)}`, reason: "schema_drift" }]
    })
  })

  test("calls no item deleted that does not say it is in the trash, or gives no time to date its deletion by", async () => {
    const drifted = { ...numbered(1), priorityLabel: null }
    const nodes = [
      { ...drifted, id: idOf(1), trashed: null },
      { ...drifted, id: idOf(2), trashed: false },
      // Linear's word for the trash is `true`, and no text that reads like it.
      { ...drifted, id: idOf(3), trashed: "true" },
      { ...drifted, id: idOf(4), trashed: true, updatedAt: "yesterday" },
      { ...drifted, id: idOf(5), trashed: true, updatedAt: null }
    ]

    const read = await eventsOf(nodes, reading("issues:t1").context)

    expect(read).toStrictEqual({
      events: [],
      failures: [1, 2, 3, 4, 5].map((number) => ({
        source: "linear",
        kind: "issue",
        objectId: `issue:${idOf(number)}`,
        reason: "schema_drift"
      }))
    })
  })

  test("asks for no name the page itself gives", async () => {
    // The first issue's history names its own assignee, creator and state, and the creator and the state of the issue after it.
    // Who made a change is told by their id alone: no name is asked for, though nobody has named them.
    const moves = [
      entry({ actorId: NAMELESS, fromAssigneeId: ADA.id, toAssigneeId: BRAM.id, fromStateId: IN_PROGRESS.id, toStateId: DONE.id }),
      entry({ createdAt: "2026-10-07T16:00:00.000Z", fromAssigneeId: CHIDI.id, toAssigneeId: ADA.id })
    ]
    const first = numbered(1, { assignee: BRAM, creator: ADA, state: DONE, history: historyOf(moves) })
    const second = numbered(2, { creator: CHIDI, state: IN_PROGRESS })
    const { platform, context } = reading("issues:t1")

    const read = await eventsOf([first, second], context)

    const names = known([ADA, BRAM, CHIDI], [DONE, IN_PROGRESS])
    expect(read).toEqual({ events: [eventOf(first, moves, names), eventOf(second, [], names)], failures: [] })
    expect(read.events[0]).toMatchObject({
      payload: {
        changes: [
          { field: "assignee", from: "Chidi Varga", to: "Ada Lindqvist" },
          { field: "assignee", from: "Ada Lindqvist", to: "Bram Osei" },
          { field: "status", from: "In Progress", to: "Done" }
        ]
      }
    })
    expect(platform.http.requests).toEqual([])
    expect(context.names).toEqual(names)
  })

  test("asks once for the names a page's histories hold, by id", async () => {
    const handover = entry({ fromAssigneeId: CHIDI.id, toAssigneeId: ADA.id })
    const start = entry({ createdAt: "2026-10-07T16:00:00.000Z", fromStateId: BACKLOG.id, toStateId: TODO.id })
    const back = entry({ fromAssigneeId: ADA.id, toAssigneeId: CHIDI.id })
    const [one, two] = [numbered(1, { history: historyOf([handover, start]) }), numbered(2, { history: historyOf([back]) })]
    const three = numbered(3, { history: historyOf([handover, start]) })
    const { platform, context } = reading("issues:t1", [userNames([ADA, CHIDI]), stateNames([BACKLOG])])

    const read = await eventsOf([one, two], context)
    const later = await eventsOf([three], context)

    // Each id once, in the order the histories name them: the side a change came from before the side it went to. The state
    // the issues are in is the page's own to tell, and is not asked for.
    expect(askedOf(platform)).toEqual([
      asking("UserNames", { ids: [CHIDI.id, ADA.id], first: 2 }),
      asking("StateNames", { ids: [BACKLOG.id], first: 1 })
    ])
    const names = known([ADA, CHIDI], [TODO, BACKLOG])
    expect(read).toEqual({ events: [eventOf(one, [handover, start], names), eventOf(two, [back], names)], failures: [] })
    expect(later).toEqual({ events: [eventOf(three, [handover, start], names)], failures: [] })
    expect(later.events[0]).toMatchObject({
      payload: {
        changes: [
          { field: "status", from: "Backlog", to: "Todo" },
          { field: "assignee", from: "Chidi Varga", to: "Ada Lindqvist" }
        ]
      }
    })
    expect(context.names).toEqual(names)
  })

  test("writes unknown for an id Linear has no name for", async () => {
    const moved = entry({ fromAssigneeId: NAMELESS, toAssigneeId: ADA.id, fromStateId: NAMELESS, toStateId: DONE.id })
    const [one, next] = [numbered(1, { history: historyOf([moved]) }), numbered(2, { history: historyOf([moved]) })]
    const { platform, context } = reading("issues:t1", [userNames([ADA]), stateNames([DONE]), userNames([]), stateNames([])])

    const read = await eventsOf([one], context)
    const later = await eventsOf([next], context)

    const names = known([ADA], [TODO, DONE])
    expect(read).toEqual({ events: [eventOf(one, [moved], names)], failures: [] })
    expect(read.events[0]).toMatchObject({
      payload: {
        changes: [
          { field: "assignee", from: "unknown", to: "Ada Lindqvist" },
          { field: "status", from: "unknown", to: "Done" }
        ]
      }
    })
    // Nothing is kept of an id that has no name: the next page that names it asks for it again, and for no name it has learnt.
    expect(askedOf(platform)).toEqual([
      asking("UserNames", { ids: [NAMELESS, ADA.id], first: 2 }),
      asking("StateNames", { ids: [NAMELESS, DONE.id], first: 2 }),
      asking("UserNames", { ids: [NAMELESS], first: 1 }),
      asking("StateNames", { ids: [NAMELESS], first: 1 })
    ])
    expect(later).toEqual({ events: [eventOf(next, [moved], names)], failures: [] })
  })

  test("writes no unknown from a list of names that says it goes on", async () => {
    // Linear has a name for the person and the state the first issue's history names, and none for those of the other two.
    const named = [entry({ toAssigneeId: ADA.id, toStateId: DONE.id })]
    const [ofNobody, ofNoState] = [[entry({ toAssigneeId: NAMELESS })], [entry({ toStateId: NAMELESS })]]
    const [first, second, third] = [
      numbered(1, { history: historyOf(named) }),
      numbered(2, { history: historyOf(ofNobody) }),
      numbered(3, { history: historyOf(ofNoState) })
    ]
    const names = known([ADA], [TODO, DONE])
    const events = [eventOf(first, named, names), eventOf(second, ofNobody, names), eventOf(third, ofNoState, names)]
    const read = (morePeople: boolean, moreStates: boolean): ReturnType<typeof eventsOf> => {
      const { context } = reading("issues:t1", [userNames([ADA], morePeople), stateNames([DONE], moreStates)])
      return eventsOf([first, second, third], context)
    }

    expect(await read(false, false)).toEqual({ events, failures: [] })
    expect(events.slice(1)).toMatchObject([{ payload: { changes: [{ to: "unknown" }] } }, { payload: { changes: [{ to: "unknown" }] } }])
    expect(await read(true, false)).toEqual({ events: [events[0], events[2]], failures: [unread(second)] })
    expect(await read(false, true)).toEqual({ events: [events[0], events[1]], failures: [unread(third)] })
    expect(await read(true, true)).toEqual({ events: [events[0]], failures: [unread(second), unread(third)] })
  })

  test("reads a long history to its end, 100 entries a request", async () => {
    // Linear sends the newest first: the entry that comes with the issue is its last change, and each further page is older.
    const [newest, middle, oldest] = [
      entry({ createdAt: "2026-10-08T08:50:00.000Z", fromDueDate: "2026-11-06", toDueDate: "2026-11-13" }),
      entry({ createdAt: "2026-10-08T08:50:00.000Z", fromDueDate: "2026-10-30", toDueDate: "2026-11-06" }),
      entry({ createdAt: "2026-10-07T16:00:00.000Z", toDueDate: "2026-10-30" })
    ]
    const long = numbered(1, { history: historyOf([newest], "after-the-first") })
    const replies = [further(long.id, historyOf([middle], "after-the-second")), further(long.id, historyOf([oldest]))]
    const { platform, context } = reading("issues:t1", replies)

    const read = await eventsOf([long], context)

    expect(askedOf(platform)).toEqual([
      asking("IssueHistory", { id: long.id, after: "after-the-first" }),
      asking("IssueHistory", { id: long.id, after: "after-the-second" })
    ])
    expect(QUERIES.IssueHistory.text).toContain("history(first: 100, after: $after,")
    expect(read).toEqual({ events: [eventOf(long, [newest, middle, oldest])], failures: [] })
    // The changes of all three pages, the oldest first. Two entries of one time keep the order Linear's pages gave them.
    expect(read.events[0]).toMatchObject({ payload: { changes: [{ to: "2026-10-30" }, { to: "2026-11-06" }, { to: "2026-11-13" }] } })
  })

  test("makes 18 requests at most before the names, and leaves the issue it could not finish as a failure", async () => {
    const late = entry({ toDueDate: "2026-10-30" })
    // Issues that each need one request more: the first page of each one's history says that another follows.
    const needy = (count: number): IssueNode[] =>
      Array.from({ length: count }, (_, at) => numbered(at + 1, { history: historyOf([], `after-${at + 1}`) }))
    // A read that has sent `spent` requests, `sentBefore` of them before this batch began; every issue's request has an answer.
    const read = async (spent: number, sentBefore: number, issues: IssueNode[]): Promise<unknown> => {
      const replies = [...Array.from({ length: spent }, () => answered({})), ...issues.map(({ id }) => further(id, historyOf([late])))]
      const { platform, context } = reading("issues:t1", replies, { sentBefore })
      await spend(context, spent)
      const { events, failures } = await eventsOf(issues, context)
      return { events, failures, sent: platform.http.requests.length }
    }
    const sixteen = needy(16)
    // A seventeenth, whose history names a person nobody has named, and after it an issue that needs no request.
    const unfinished = numbered(17, { history: historyOf([entry({ toAssigneeId: NAMELESS })], "after-17") })
    const eighteen = needy(18)

    // A read's first batch: its first request and the page are two, and sixteen more make eighteen.
    expect(await read(2, 0, sixteen)).toEqual({ events: sixteen.map((node) => eventOf(node, [late])), failures: [], sent: 18 })
    expect(await read(2, 0, [...sixteen, unfinished, numbered(18)])).toEqual({
      events: [...sixteen.map((node) => eventOf(node, [late])), eventOf(numbered(18))],
      failures: [unread(unfinished)],
      sent: 18
    })
    // A later batch: of the 21 requests the read has made, only the page is this batch's own, and seventeen more make eighteen.
    expect(await read(21, 20, eighteen)).toEqual({
      events: eighteen.slice(0, 17).map((node) => eventOf(node, [late])),
      failures: eighteen.slice(17).map(unread),
      sent: 38
    })
  })

  test("leaves an issue as a failure when the last request before the names does not end its history", async () => {
    const late = entry({ toDueDate: "2026-10-30" })
    const fifteen = Array.from({ length: 15 }, (_, at) => numbered(at + 1, { history: historyOf([], `after-${at + 1}`) }))
    const long = numbered(16, { history: historyOf([], "after-16") })
    const replies = [
      answered({}),
      answered({}),
      ...fifteen.map(({ id }) => further(id, historyOf([late]))),
      further(long.id, historyOf([late], "after-16-again")),
      further(long.id, historyOf([late]))
    ]
    const { platform, context } = reading("issues:t1", replies)
    await spend(context, 2)

    const read = await eventsOf([...fifteen, long], context)

    expect(read).toEqual({ events: fifteen.map((node) => eventOf(node, [late])), failures: [unread(long)] })
    expect(askedOf(platform).at(-1)).toBe(asking("IssueHistory", { id: long.id, after: "after-16" }))
    expect(platform.http.requests).toHaveLength(18)
  })

  test("keeps two requests of a batch's 20 for the names", async () => {
    // Sixteen issues that each need one request more, for a page of their history that names a person and a state.
    const late = entry({ toAssigneeId: ADA.id, toStateId: DONE.id })
    const sixteen = Array.from({ length: 16 }, (_, at) => numbered(at + 1, { history: historyOf([], `after-${at + 1}`) }))
    const replies = [
      answered({}),
      answered({}),
      ...sixteen.map(({ id }) => further(id, historyOf([late]))),
      userNames([ADA]),
      stateNames([DONE])
    ]
    const { platform, context } = reading("issues:t1", replies)
    await spend(context, 2)

    const read = await eventsOf(sixteen, context)

    expect(REQUESTS_A_BATCH).toBe(20)
    expect(read).toEqual({ events: sixteen.map((node) => eventOf(node, [late], known([ADA], [TODO, DONE]))), failures: [] })
    expect(askedOf(platform).slice(18)).toEqual([
      asking("UserNames", { ids: [ADA.id], first: 1 }),
      asking("StateNames", { ids: [DONE.id], first: 1 })
    ])
    expect(platform.http.requests).toHaveLength(20)
  })

  test("leaves an issue that went while its history was read as a failure", async () => {
    const [gone, swapped, stays] = [
      numbered(1, { history: historyOf([], "after-1") }),
      numbered(2, { history: historyOf([], "after-2") }),
      numbered(3)
    ]
    // The first is answered with no issue at all, and the second with the history of another issue.
    const replies = [answered({ issues: { nodes: [] } }), further(stays.id, historyOf([entry({ toDueDate: "2026-10-30" })]))]
    const { platform, context } = reading("issues:t1", replies)

    const read = await eventsOf([gone, swapped, stays], context)

    expect(read).toEqual({ events: [eventOf(stays)], failures: [unread(gone), unread(swapped)] })
    expect(askedOf(platform)).toEqual([
      asking("IssueHistory", { id: gone.id, after: "after-1" }),
      asking("IssueHistory", { id: swapped.id, after: "after-2" })
    ])
  })

  test("leaves an issue whose history says that more follows, and gives no cursor to follow, as a failure", async () => {
    const cut = { nodes: [], pageInfo: { hasNextPage: true, endCursor: null } }
    const [atOnce, later, whole] = [numbered(1, { history: cut }), numbered(2, { history: historyOf([], "after-2") }), numbered(3)]
    const { platform, context } = reading("issues:t1", [further(later.id, cut)])

    const read = await eventsOf([atOnce, later, whole], context)

    expect(read).toEqual({ events: [eventOf(whole)], failures: [unread(atOnce), unread(later)] })
    expect(askedOf(platform)).toEqual([asking("IssueHistory", { id: later.id, after: "after-2" })])
  })

  test("asks nothing of a trashed issue's history", async () => {
    // Its history says that more follows, and names a person and a state nobody has named: neither is asked for.
    const lost = entry({ toAssigneeId: NAMELESS, toStateId: NAMELESS })
    const trashed = numbered(1, { trashed: true, history: historyOf([lost], "after-1") })
    // An issue that Linear says is not in the trash is read like any other.
    const late = entry({ toDueDate: "2026-10-30" })
    const kept = numbered(2, { trashed: false, history: historyOf([], "after-2") })
    const { platform, context } = reading("issues:t1", [further(kept.id, historyOf([late]))])

    const read = await eventsOf([trashed, kept], context)

    expect(read).toEqual({ events: [eventOf(trashed), eventOf(kept, [late])], failures: [] })
    expect(read.events[0]).toMatchObject({ objectId: `issue:${trashed.id}`, op: "tombstone", payload: null })
    expect(askedOf(platform)).toEqual([asking("IssueHistory", { id: kept.id, after: "after-2" })])
  })

  test.each([
    ["people", "UserNames", "toAssigneeId"],
    ["states", "StateNames", "toStateId"]
  ] as const)("asks for 250 names of %s at once and no more", async (kind, query, side) => {
    const strangers = Array.from({ length: 251 }, (_, at) => ({ id: idOf(1_000 + at), name: `Stranger ${at}`, type: "started" }))
    const naming = (from: number, to: number): HistoryEntry[] => strangers.slice(from, to).map(({ id }) => entry({ [side]: id }))
    // The first names 249 strangers. The second names two more, which would make 251. The third names one of those two, and one again.
    const [most, twoMore, oneMore] = [naming(0, 249), naming(249, 251), [...naming(249, 250), ...naming(0, 1)]]
    const [first, second, third] = [
      numbered(1, { history: historyOf(most) }),
      numbered(2, { history: historyOf(twoMore) }),
      numbered(3, { history: historyOf(oneMore) })
    ]
    const asked = strangers.slice(0, 250)
    const { platform, context } = reading("issues:t1", [kind === "people" ? userNames(asked) : stateNames(asked)])

    const read = await eventsOf([first, second, third], context)

    const names = kind === "people" ? known(asked, [TODO]) : known([], [TODO, ...asked])
    expect(askedOf(platform)).toEqual([asking(query, { ids: asked.map(({ id }) => id), first: 250 })])
    expect(read).toEqual({ events: [eventOf(first, most, names), eventOf(third, oneMore, names)], failures: [unread(second)] })
  })

  test("ends as schema_drift when a history's cursor does not move", async () => {
    const stuck = numbered(1, { history: historyOf([], "after-1") })
    // The cursor of a page is never the one it was asked with, whether or not the page says that another follows it.
    const again = [
      [further(stuck.id, historyOf([], "after-1"))],
      [further(stuck.id, { nodes: [], pageInfo: { hasNextPage: false, endCursor: "after-1" } })],
      [further(stuck.id, historyOf([], "after-2")), further(stuck.id, historyOf([], "after-2"))]
    ]

    const failures: unknown[] = []
    for (const replies of again) failures.push(await failureOf(eventsOf([stuck], reading("issues:t1", replies).context)))

    const drift = { code: "schema_drift", path: "data.issues.nodes.0.history.pageInfo.endCursor" }
    expect(failures).toMatchObject([drift, drift, drift])
  })

  test("is called off by its signal, before it asks for a history and before it asks for a name", async () => {
    const reason = new Error("paused")
    const stopped = new AbortController()
    stopped.abort(reason)
    const pages = [
      [numbered(1, { history: historyOf([], "after-1") })],
      [numbered(2, { history: historyOf([entry({ toAssigneeId: NAMELESS })]) })],
      [numbered(3, { history: historyOf([entry({ toStateId: NAMELESS })]) })]
    ]

    const ended: unknown[] = []
    for (const page of pages) {
      const { platform, context } = reading("issues:t1", [], { signal: stopped.signal })
      ended.push(await failureOf(eventsOf(page, context)), platform.http.requests.length)
    }

    expect(ended).toEqual([reason, 0, reason, 0, reason, 0])
  })

  test("refuses to make events of issues for a stream that has no team", async () => {
    const { context } = reading("issues:t1")
    const { stream } = context.scope

    const failure = await failureOf(eventsOf([issue()], { ...context, scope: { stream, team: null } }))

    expect(failure).toBeInstanceOf(KurokoError)
    expect(failure).toMatchObject({ message: "a stream of issues has no team: an issue is stored with the team it was read in" })
  })
})
