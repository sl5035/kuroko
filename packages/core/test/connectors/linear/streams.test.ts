import { describe, expect, test } from "vitest"
import { z } from "zod"
import { ConnectorError, SchemaDriftError } from "../../../src/connectors/errors"
import { commentEvent, issueEvent, personEvent, projectEvent, type IssueContext } from "../../../src/connectors/linear/mapping"
import { commentSchema, issueSchema, projectSchema, userSchema } from "../../../src/connectors/linear/schemas"
import { PEOPLE, scopeOf, streamsOf, type IdsPage, type StreamKind } from "../../../src/connectors/linear/streams"
import { readBody } from "../../../src/connectors/transport"
import { askedAt, partings } from "./support"

/** The four kinds of stream, each by the word its streams' names begin with. */
const NAMES = ["people", "issues", "comments", "projects"] as const
type KindName = (typeof NAMES)[number]

const ENDS = { hasNextPage: false }
const GOES_ON = { hasNextPage: true, endCursor: "a-cursor-of-linear" }
// The team t1 as a key that shows it sees it, and the list a query asks for it in.
const TEAM = { id: "t1", visibility: "public" }
const SHOWN = { nodes: [TEAM], pageInfo: ENDS }
/** What a read's first request holds of its stream when something was changed. */
const CHANGED = { nodes: [{ id: "5b0e4d1c-0000-4000-8000-000000000403" }], pageInfo: ENDS }
// The workspace as Linear sends it, its time with no milliseconds, and that time in the form every time has.
const WORKSPACE = { createdAt: "2026-09-15T08:00:00Z" }
const WORKSPACE_MADE = "2026-09-15T08:00:00.000Z"

// One item of each kind, of a made-up workspace, as Linear sends it: with the fields its fragment asks for.
const ISSUE = {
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
  previousIdentifiers: [],
  state: { id: "5b0e4d1c-0000-4000-8000-000000000204", name: "In Review", type: "started" },
  assignee: null,
  creator: null,
  project: null,
  history: { nodes: [], pageInfo: { hasNextPage: false, endCursor: null } }
}
const COMMENT = {
  id: "5b0e4d1c-0000-4000-8000-000000000501",
  body: "It also happens on the hotel network.",
  url: "https://linear.example/larkfield/issue/ENG-1#comment-1",
  createdAt: "2026-10-02T10:25:00.000Z",
  updatedAt: "2026-10-02T10:30:00.000Z",
  quotedText: null,
  issueId: "5b0e4d1c-0000-4000-8000-000000000401",
  issue: { trashed: null },
  user: { id: "5b0e4d1c-0000-4000-8000-000000000102", name: "Bram Osei", app: false },
  externalUser: null,
  botActor: null
}
const PROJECT = {
  id: "5b0e4d1c-0000-4000-8000-000000000301",
  name: "Checkout rewrite",
  description: "One payment step in place of three.",
  content: null,
  url: "https://linear.example/larkfield/project/checkout-rewrite",
  createdAt: "2026-10-01T09:00:00.000Z",
  updatedAt: "2026-10-03T09:00:00.000Z",
  trashed: null,
  targetDate: null,
  status: { id: "5b0e4d1c-0000-4000-8000-000000000211", name: "In Progress", type: "started" },
  lead: null,
  creator: null,
  teams: { nodes: [{ visibility: "public" }], pageInfo: ENDS }
}
const USER = {
  id: "5b0e4d1c-0000-4000-8000-000000000103",
  name: "Chidi Varga",
  displayName: "chidi",
  email: "chidi@example.test",
  app: false,
  url: "https://linear.example/larkfield/profiles/chidi",
  createdAt: "2026-10-01T08:15:00.000Z",
  updatedAt: "2026-10-02T11:00:00.000Z"
}
const NODES = { people: USER, issues: ISSUE, comments: COMMENT, projects: PROJECT }

/** A comment as a listing reads one: a member's, on an issue that is not in the trash, unless `rest` says otherwise. */
function commentId(id: string, rest: object = {}): object {
  return { id, user: { app: false }, externalUser: null, botActor: null, issue: { trashed: null }, ...rest }
}

/** What each kind's four queries answer, each reply written with the fields its query asks for; the people have no listing. */
const REPLIES: Record<KindName, { changed: object; page: object; ids: object | null; byIds: object }> = {
  people: {
    changed: { organization: WORKSPACE, users: CHANGED },
    page: { users: { nodes: [USER], pageInfo: GOES_ON } },
    ids: null,
    byIds: { users: { nodes: [USER], pageInfo: ENDS } }
  },
  issues: {
    changed: { organization: WORKSPACE, teams: SHOWN, issues: CHANGED },
    page: { issues: { nodes: [ISSUE], pageInfo: GOES_ON } },
    ids: { issues: { nodes: [{ id: ISSUE.id, trashed: null }], pageInfo: GOES_ON } },
    byIds: { teams: SHOWN, issues: { nodes: [ISSUE], pageInfo: ENDS } }
  },
  comments: {
    changed: { organization: WORKSPACE, teams: SHOWN, comments: CHANGED },
    page: { comments: { nodes: [COMMENT], pageInfo: GOES_ON } },
    ids: { comments: { nodes: [commentId(COMMENT.id)], pageInfo: GOES_ON } },
    byIds: { teams: SHOWN, comments: { nodes: [COMMENT], pageInfo: ENDS } }
  },
  projects: {
    changed: { organization: WORKSPACE, teams: SHOWN, projects: CHANGED },
    page: { projects: { nodes: [PROJECT], pageInfo: GOES_ON } },
    ids: { projects: { nodes: [{ id: PROJECT.id, trashed: null }], pageInfo: GOES_ON } },
    byIds: { teams: SHOWN, projects: { nodes: [PROJECT], pageInfo: ENDS } }
  }
}

/** A kind of stream, as an account that reads the team t1 finds it by the name of a stream of that kind. */
function kindOf(name: KindName): StreamKind {
  return scopeOf(name === "people" ? PEOPLE : `${name}:t1`, ["t1"]).stream
}

/** A query's `data` as the client reads it out of a reply: by the query's reader, under `data`. */
function read<T>(reader: z.ZodType<T>, data: unknown): T {
  const reply = { status: 200, headers: new Headers(), body: JSON.stringify({ data }), limited: null }
  return readBody(reply, z.object({ data: reader })).data
}

/** Where a query's `data` does not fit its reader, as the client tells it; undefined for data that fits. */
function misfitAt(reader: z.ZodType, data: unknown): string | undefined {
  try {
    read(reader, data)
    return undefined
  } catch (err) {
    if (err instanceof SchemaDriftError) return err.path
    throw err
  }
}

/** The reader of a kind's listing. The people's kind has none, and a test that asks for it is mistaken. */
function listingOf({ idsData }: StreamKind): z.ZodType<IdsPage> {
  if (idsData === null) throw new Error("nothing lists the items of this kind")
  return idsData
}

/** The code of the typed error that looking a name up throws, or whatever else it throws; null for a name that is found. */
function refusal(stream: string, teams: readonly string[]): unknown {
  try {
    scopeOf(stream, teams)
    return null
  } catch (err) {
    return err instanceof ConnectorError ? err.code : err
  }
}

describe("the streams of an account", () => {
  test("gives an account with no team no stream at all", () => {
    expect(streamsOf([])).toEqual([])
  })

  test("names the people first, then three streams a team in the order the teams were chosen", () => {
    const teams = ["t1", "t2"]
    const named = ["people", "issues:t1", "comments:t1", "projects:t1", "issues:t2", "comments:t2", "projects:t2"]

    expect(PEOPLE).toBe("people")
    expect(streamsOf(teams)).toEqual(named)
    expect(streamsOf(["t2", "t1"])).toEqual([
      "people",
      "issues:t2",
      "comments:t2",
      "projects:t2",
      "issues:t1",
      "comments:t1",
      "projects:t1"
    ])
    // A stream has one cursor: a team that is named twice is read once.
    expect(streamsOf(["t1", "t2", "t1"])).toEqual(named)
    expect(streamsOf(teams).map((name) => scopeOf(name, teams).team)).toEqual([null, "t1", "t1", "t1", "t2", "t2", "t2"])
  })

  test("finds each stream's kind and team by its name", () => {
    const found = ["people", "issues:t1", "comments:t2", "projects:t1"].map((name) => {
      const { stream, team } = scopeOf(name, ["t1", "t2"])
      const queries = [stream.changed.name, stream.page.name, stream.ids?.name ?? null, stream.byIds.name]
      return [team, stream.kind, stream.prefix, stream.field, ...queries]
    })

    expect(found).toEqual([
      [null, "person", "linear:user:", "users", "UserChanged", "Users", null, "UsersByIds"],
      ["t1", "issue", "issue:", "issues", "IssueChanged", "Issues", "IssueIds", "IssuesByIds"],
      ["t2", "comment", "comment:", "comments", "CommentChanged", "Comments", "CommentIds", "CommentsByIds"],
      ["t1", "document", "project:", "projects", "ProjectChanged", "Projects", "ProjectIds", "ProjectsByIds"]
    ])
  })

  test("takes a name that is none of the account's for a stream that is gone", () => {
    const strays = [
      "issues:t3",
      "issues",
      "issues:",
      "issues:t1:x",
      "labels:t1",
      "",
      ":t1",
      "t1",
      "people:t1",
      "people:",
      // The word an object's id begins with, and Linear's own word for its people, are no names of a stream.
      "issue:t1",
      "users:t1",
      // The names every object answers to, as a stream's whole name and as the word before a team.
      "constructor",
      "toString",
      "__proto__",
      "hasOwnProperty",
      "constructor:t1",
      "toString:t1",
      "__proto__:t1",
      "hasOwnProperty:t1"
    ]

    expect(strays.map((name) => [name, refusal(name, ["t1"])])).toEqual(strays.map((name) => [name, "stream_gone"]))
    // An account that has chosen no team reads nobody either.
    expect(["people", "issues:t1"].map((name) => refusal(name, []))).toEqual(["stream_gone", "stream_gone"])
    expect(["people", "issues:t1"].map((name) => refusal(name, ["t1"]))).toEqual([null, null])
  })

  test("lists every kind but the people", () => {
    const listed = NAMES.filter((name) => kindOf(name).ids !== null)

    expect(listed.map((name) => kindOf(name).kind)).toEqual(["issue", "comment", "document"])
    // A query to list by and its reader go together.
    expect(NAMES.filter((name) => kindOf(name).idsData !== null)).toEqual(listed)
  })

  test("reads each kind's four replies into the one shape", () => {
    const shaped = NAMES.map((name) => {
      const { changedData, pageData, idsData, byIdsData } = kindOf(name)
      const { changed, page, ids, byIds } = REPLIES[name]
      return {
        first: read(changedData, changed),
        page: read(pageData, page),
        ids: idsData === null ? null : read(idsData, ids),
        byIds: read(byIdsData, byIds)
      }
    })

    // The people have no team: null, where a team that is not shown would be undefined.
    expect(shaped).toStrictEqual(
      NAMES.map((name) => ({
        first: { workspaceCreatedAt: WORKSPACE_MADE, team: name === "people" ? null : TEAM, changed: true },
        page: { nodes: [NODES[name]], pageInfo: GOES_ON },
        ids: name === "people" ? null : { nodes: [{ id: NODES[name].id, listed: true }], pageInfo: GOES_ON },
        byIds: { team: name === "people" ? null : TEAM, nodes: [NODES[name]], more: false }
      }))
    )
  })

  // A reader that read a field its query does not ask for would fit no reply of Linear's, and every read would end as drift.
  test("reads exactly the fields each of its queries asks for, and takes null exactly where Linear's schema lets a field be null", () => {
    const readers = NAMES.flatMap((name) => {
      const { changed, changedData, page, pageData, ids, idsData, byIds, byIdsData } = kindOf(name)
      const listing = ids === null || idsData === null ? [] : [[ids, idsData] as const]
      return [[changed, changedData] as const, [page, pageData] as const, ...listing, [byIds, byIdsData] as const]
    })

    expect(readers).toHaveLength(15)
    expect(readers.flatMap(([query, reader]) => partings(reader, askedAt(query.name), `the reader of ${query.name}`))).toEqual([])
  })

  test("says something was changed when the reply holds an item, or none in a list that goes on", () => {
    const lists = [
      { nodes: [{ id: ISSUE.id }], pageInfo: { hasNextPage: false } },
      { nodes: [], pageInfo: { hasNextPage: false } },
      { nodes: [], pageInfo: { hasNextPage: true } },
      { nodes: [{ id: ISSUE.id }], pageInfo: { hasNextPage: true } }
    ]
    const changed = (name: KindName): boolean[] =>
      lists.map((list) => read(kindOf(name).changedData, { ...REPLIES[name].changed, [kindOf(name).field]: list }).changed)

    expect(NAMES.map(changed)).toEqual(NAMES.map(() => [true, false, true, true]))
  })

  test("tells a team that is not shown from a list of teams that is not whole", () => {
    // What the two readers of each kind that has a team make of a list of teams: the team, or where the reply does not fit.
    const teamIn = (teams: object): unknown[] =>
      NAMES.filter((name) => name !== "people").flatMap((name) => {
        const { changedData, byIdsData } = kindOf(name)
        const [first, byIds] = [
          { ...REPLIES[name].changed, teams },
          { ...REPLIES[name].byIds, teams }
        ]
        return [misfitAt(changedData, first) ?? read(changedData, first).team, misfitAt(byIdsData, byIds) ?? read(byIdsData, byIds).team]
      })

    expect(teamIn({ nodes: [], pageInfo: { hasNextPage: false } })).toStrictEqual(Array(6).fill(undefined))
    expect(teamIn({ nodes: [], pageInfo: { hasNextPage: true } })).toEqual(Array(6).fill("data.teams.pageInfo.hasNextPage"))
    // A team that is shown is there, whatever its list says of going on.
    expect(teamIn({ nodes: [TEAM], pageInfo: { hasNextPage: true } })).toEqual(Array(6).fill(TEAM))
  })

  test("marks what a stream does not store as not listed", () => {
    const trashable = [
      { id: "kept", trashed: null },
      { id: "in-the-trash", trashed: true },
      { id: "restored", trashed: false }
    ]
    const comments = [
      commentId("a-member's"),
      commentId("an-app's", { user: { app: true } }),
      commentId("credited-to-a-bot", { user: null, botActor: { type: "integration" } }),
      commentId("an-outsider's", {
        user: null,
        externalUser: { id: "5b0e4d1c-0000-4000-8000-000000000109" },
        botActor: { type: "integration" }
      }),
      commentId("on-a-trashed-issue", { issue: { trashed: true } }),
      commentId("on-a-restored-issue", { issue: { trashed: false } })
    ]
    const listed = (name: KindName, nodes: object[]): string[] =>
      read(listingOf(kindOf(name)), { [kindOf(name).field]: { nodes, pageInfo: GOES_ON } })
        .nodes.filter((node) => node.listed)
        .map((node) => node.id)

    expect(listed("issues", trashable)).toEqual(["kept", "restored"])
    expect(listed("projects", trashable)).toEqual(["kept", "restored"])
    expect(listed("comments", comments)).toEqual(["a-member's", "an-outsider's", "on-a-restored-issue"])
    // What is not listed is still told: a page that holds such items alone is no empty page, and has a cursor to go on from.
    expect(read(listingOf(kindOf("issues")), { issues: { nodes: trashable, pageInfo: GOES_ON } })).toStrictEqual({
      nodes: [
        { id: "kept", listed: true },
        { id: "in-the-trash", listed: false },
        { id: "restored", listed: true }
      ],
      pageInfo: GOES_ON
    })
  })

  test("says whether a list by ids goes on, and leaves its items and a page's as they came", () => {
    const nodes = [ISSUE, { ...ISSUE, identifier: 14 }, 7]
    const cut = { nodes: [], pageInfo: { hasNextPage: true } }
    const more = NAMES.map((name) => read(kindOf(name).byIdsData, { ...REPLIES[name].byIds, [kindOf(name).field]: cut }).more)

    expect(more).toEqual([true, true, true, true])
    expect(read(kindOf("issues").byIdsData, { teams: SHOWN, issues: { nodes, pageInfo: ENDS } }).nodes).toEqual(nodes)
    expect(read(kindOf("issues").pageData, { issues: { nodes, pageInfo: { hasNextPage: false, endCursor: null } } })).toStrictEqual({
      nodes,
      pageInfo: { hasNextPage: false, endCursor: null }
    })
  })

  test("says where a reply did not fit from the data on", () => {
    const [people, issues, comments] = [kindOf("people"), kindOf("issues"), kindOf("comments")]

    expect(misfitAt(comments.pageData, { comments: { nodes: "none", pageInfo: GOES_ON } })).toBe("data.comments.nodes")
    expect(misfitAt(listingOf(issues), { issues: { nodes: [{ id: 7, trashed: null }], pageInfo: GOES_ON } })).toBe("data.issues.nodes.0.id")
    expect(misfitAt(issues.changedData, { teams: SHOWN, issues: CHANGED })).toBe("data.organization")
    expect(misfitAt(people.byIdsData, { users: { nodes: [USER], pageInfo: {} } })).toBe("data.users.pageInfo.hasNextPage")
    expect(misfitAt(issues.pageData, { issues: { nodes: [ISSUE], pageInfo: { hasNextPage: true, endCursor: "" } } })).toBe(
      "data.issues.pageInfo.endCursor"
    )
    expect(misfitAt(issues.pageData, null)).toBe("data")
  })

  // A read by id finds what it was handed among what Linear returned by these ids, and a failure is named by them.
  test("names an object of each kind as the mapping names its event", () => {
    const context: IssueContext = { team: TEAM.id, visibility: "public", via: "poll", names: { users: new Map(), states: new Map() } }
    const events = {
      people: personEvent(userSchema.parse(USER), "poll"),
      issues: issueEvent(issueSchema.parse(ISSUE), [], context),
      comments: commentEvent(commentSchema.parse(COMMENT), "public", "poll"),
      projects: projectEvent(projectSchema.parse(PROJECT), "poll")
    }

    expect(NAMES.map((name) => [events[name].kind, events[name].objectId])).toEqual(
      NAMES.map((name) => [kindOf(name).kind, `${kindOf(name).prefix}${NODES[name].id}`])
    )
  })
})
