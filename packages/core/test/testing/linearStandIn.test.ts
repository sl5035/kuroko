import { describe, expect, test } from "vitest"
import { z } from "zod"
import { QUERIES } from "../../src/connectors/linear/queries"
import { answerLinear, type LinearMoment, type LinearStandInReply } from "../../src/testing/linearStandIn"
import { LINEAR_WORKSPACE } from "../../src/testing/linearWorkspace"
import { askedAt, replyMisfits, type Names } from "../connectors/linear/support"

type QueryName = keyof typeof QUERIES

/** The first moment a time can name: where a listing starts, and a first read of the people. */
const EPOCH = "1970-01-01T00:00:00.000Z"
/** A moment after everything the workspace holds. */
const AT = "2026-10-10T10:00:00.000Z"
// The two teams of the workspace: the one a recorded file reads, and the one it only offers.
const ENG = id("0e1")
const OPS = id("0e2")
/** The variables of a page that holds everything a stream ever held. */
const WHOLE = { from: EPOCH, to: AT, first: 50, after: null }
/** The variables of a page of ids that holds everything a team's stream holds. */
const LISTED = { team: ENG, since: EPOCH, first: 250, after: null }
// What every reply says of Linear's two budgets: nearly all of each is left, and each is whole again an hour after the reply.
const BUDGETS = {
  "content-type": "application/json",
  "x-ratelimit-requests-limit": "2500",
  "x-ratelimit-requests-remaining": "2480",
  "x-ratelimit-requests-reset": String(Date.parse("2026-10-10T11:00:00.000Z")),
  "x-ratelimit-complexity-limit": "3000000",
  "x-ratelimit-complexity-remaining": "2900000",
  "x-ratelimit-complexity-reset": String(Date.parse("2026-10-10T11:00:00.000Z"))
}
const BY_ID: readonly QueryName[] = ["IssuesByIds", "CommentsByIds", "ProjectsByIds", "UsersByIds"]

// A request for each query that the workspace has items to answer, and how many items each list of the reply then holds.
const ASKED: Record<QueryName, [variables: Record<string, unknown>, holds: Record<string, number>]> = {
  Viewer: [{ after: null }, { teams: 2 }],
  IssueChanged: [
    { team: ENG, from: EPOCH },
    { teams: 1, issues: 1 }
  ],
  CommentChanged: [
    { team: ENG, from: EPOCH },
    { teams: 1, comments: 1 }
  ],
  ProjectChanged: [
    { team: ENG, from: EPOCH },
    { teams: 1, projects: 1 }
  ],
  UserChanged: [{ from: EPOCH }, { users: 1 }],
  Issues: [{ team: ENG, ...WHOLE }, { issues: 8 }],
  Comments: [{ team: ENG, ...WHOLE }, { comments: 7 }],
  Projects: [{ team: ENG, ...WHOLE }, { projects: 2 }],
  Users: [WHOLE, { users: 4 }],
  IssueHistory: [{ id: id("404"), after: cursorOf("607") }, { issues: 1 }],
  UserNames: [{ ids: idsOf("users"), first: 4 }, { users: 4 }],
  StateNames: [{ ids: idsOf("states"), first: 5 }, { workflowStates: 5 }],
  IssueIds: [LISTED, { issues: 8 }],
  CommentIds: [LISTED, { comments: 7 }],
  ProjectIds: [LISTED, { projects: 2 }],
  IssuesByIds: [
    { team: ENG, ids: idsOf("issues"), first: 8 },
    { teams: 1, issues: 8 }
  ],
  CommentsByIds: [
    { team: ENG, ids: idsOf("comments"), first: 7 },
    { teams: 1, comments: 7 }
  ],
  ProjectsByIds: [
    { team: ENG, ids: idsOf("projects"), first: 2 },
    { teams: 1, projects: 2 }
  ],
  UsersByIds: [{ ids: idsOf("users"), first: 4 }, { users: 4 }]
}

// A reply's body as a test reads it: the data, and whatever stands beside it.
const REPLY_SCHEMA = z.looseObject({ data: z.record(z.string(), z.unknown()) })
// A list of a reply: each item by its id, and what the list says of going on. A list read in one request tells no cursor.
const LIST_SCHEMA = z.object({
  nodes: z.array(z.looseObject({ id: z.string() })),
  pageInfo: z.object({ hasNextPage: z.boolean(), endCursor: z.string().nullable().optional() })
})
// What a refusal says, as the connector reads one: the two words of its first entry.
const REFUSAL_SCHEMA = z.strictObject({
  errors: z.tuple([z.strictObject({ message: z.string().min(1), extensions: z.strictObject({ code: z.string(), type: z.string() }) })])
})

/** An id of the made-up workspace, by the three digits that tell it from the others. */
function id(last: string): string {
  return `5b0e4d1c-0000-4000-8000-000000000${last}`
}

/** The cursor a page gives when the item of those digits is its last. */
function cursorOf(last: string): string {
  return `cursor-of-${id(last)}`
}

/** The id of everything the workspace holds of one kind. */
function idsOf(kind: "users" | "states" | "issues" | "comments" | "projects"): string[] {
  if (kind === "users" || kind === "states") return LINEAR_WORKSPACE[kind].map((one) => one.id)
  return LINEAR_WORKSPACE[kind].map(({ node }) => node.id)
}

/** The body of a request as the connector sends one. */
function sent(name: QueryName, variables: Record<string, unknown>): string {
  return JSON.stringify({ query: QUERIES[name].text, variables })
}

/** What the stand-in answers a query of the connector's: the reply, its body's members and the data among them. */
function ask(
  name: QueryName,
  variables: Record<string, unknown>,
  moment: LinearMoment = "before"
): { reply: LinearStandInReply; members: string[]; data: Record<string, unknown> } {
  const reply = answerLinear(sent(name, variables), moment)
  const body = REPLY_SCHEMA.parse(JSON.parse(reply.body))
  return { reply, members: Object.keys(body), data: body.data }
}

/** The data of the reply to a query of the connector's. */
function dataOf(name: QueryName, variables: Record<string, unknown>, moment: LinearMoment = "before"): Record<string, unknown> {
  return ask(name, variables, moment).data
}

/** A list of a reply: the last three digits of each id it holds, in the order they came, and what it says of going on. */
function listOf(data: Record<string, unknown>, field: string): { held: string[]; pageInfo: z.output<typeof LIST_SCHEMA>["pageInfo"] } {
  const { nodes, pageInfo } = LIST_SCHEMA.parse(data[field])
  return { held: nodes.map((node) => node.id.slice(-3)), pageInfo }
}

/** The digits of the ids that a list of a reply holds. */
function heldIn(data: Record<string, unknown>, field: string): string[] {
  return listOf(data, field).held
}

/** The item of those digits in a list of a reply, with everything the reply says of it; undefined where the list does not hold it. */
function nodeOf(data: Record<string, unknown>, field: string, last: string): unknown {
  return LIST_SCHEMA.parse(data[field]).nodes.find((node) => node.id === id(last))
}

/** How many items each list of a reply holds. */
function countsOf(data: Record<string, unknown>): Record<string, number> {
  return Object.fromEntries(
    Object.entries(data).flatMap(([field, value]) => {
      const list = z.object({ nodes: z.array(z.unknown()) }).safeParse(value)
      return list.success ? [[field, list.data.nodes.length]] : []
    })
  )
}

/**
 * Each place where a reply's members are not those its query asks for, in the order it asks for them: a GraphQL server writes
 * them as they were asked. `asked` is what `askedAt` tells of the place, a `?` after a name that may be null.
 */
function misplaced(value: unknown, asked: Names | null, place: string): string[] {
  if (Array.isArray(value)) return value.flatMap((item: unknown, index) => misplaced(item, asked, `${place}.${index}`))
  if (typeof value !== "object" || value === null || asked === null) return []
  const [held, wanted] = [Object.keys(value), Object.keys(asked).map((name) => name.replace("?", ""))]
  if (held.join(" ") !== wanted.join(" ")) return [`${place} holds { ${held.join(" ")} } and is asked { ${wanted.join(" ")} }`]
  return Object.entries(value).flatMap(([name, member]) => misplaced(member, asked[name] ?? asked[`${name}?`] ?? null, `${place}.${name}`))
}

/** Whether the stand-in refuses a body: with a 400 that tells Linear's word for a query its schema does not take, and no data. */
function refused(body: string): boolean {
  const reply = answerLinear(body, "before")
  const extensions = REFUSAL_SCHEMA.safeParse(JSON.parse(reply.body)).data?.errors[0].extensions
  return reply.status === 400 && extensions?.code === "GRAPHQL_VALIDATION_FAILED" && extensions.type === "graphql error"
}

describe("the check of a reply against Linear's schema", () => {
  test("finds nothing untrue in a reply that holds what was asked for, with null where the schema lets a field be null", () => {
    const data = {
      viewer: { id: id("101"), name: "Ada Lindqvist" },
      teams: { nodes: [], pageInfo: { hasNextPage: false, endCursor: null } }
    }

    expect(replyMisfits(QUERIES.Viewer.text, data)).toEqual([])
  })

  test.each([
    [
      "a field that was asked for and is not there",
      { issues: { nodes: [{ title: "Checkout" }] } },
      ["data.issues.nodes.0.id is asked for and not there"]
    ],
    [
      "a null where the schema says !",
      { issues: { nodes: [{ id: null, title: "Checkout" }] } },
      ["data.issues.nodes.0.id is null, and the schema says ID!"]
    ],
    ["a list of the schema that is null", { issues: { nodes: null } }, ["data.issues.nodes is null, and the schema says [Issue!]!"]],
    ["an id that is no text", { issues: { nodes: [{ id: 7, title: "Checkout" }] } }, ["data.issues.nodes.0.id is 7, which is no ID"]],
    ["a text that is none", { issues: { nodes: [{ id: "a", title: false }] } }, ["data.issues.nodes.0.title is false, which is no String"]],
    [
      "a member that was not asked for",
      { issues: { nodes: [{ id: "a", title: "Checkout", url: "x" }] } },
      ["data.issues.nodes.0.url was not asked for"]
    ],
    ["a member of the data that was not asked for", { issues: { nodes: [] }, viewer: null }, ["data.viewer was not asked for"]],
    ["a list that is none", { issues: { nodes: "Checkout" } }, ["data.issues.nodes is no list"]],
    ["an object that is none", { issues: [] }, ["data.issues is no object"]],
    ["an item that is no object", { issues: { nodes: ["a"] } }, ["data.issues.nodes.0 is no object"]],
    ["data that is no object", null, ["data is no object"]]
  ])("names %s", (_untruth, data, misfits) => {
    expect(replyMisfits("query Titles { issues(first: 2) { nodes { id title } } }", data)).toEqual(misfits)
  })

  // Every kind of value the connector's queries ask for, and a whole number, which none of them does.
  test("holds a value to the kind of its field: a time, a day, a number, a whole number, a yes or no, and a word of an enum", () => {
    const text = `query Kinds {
      organization { createdAt userCount }
      issues(first: 1) { nodes { dueDate priority trashed } }
      teams(first: 1) { nodes { visibility } }
    }`
    const kinds = (issue: object, rest: { createdAt?: unknown; userCount?: unknown; visibility?: unknown } = {}): unknown => ({
      organization: { createdAt: rest.createdAt ?? "2026-09-15T08:00:00.000Z", userCount: rest.userCount ?? 4 },
      issues: { nodes: [{ dueDate: "2026-10-20", priority: 2, trashed: null, ...issue }] },
      teams: { nodes: [{ visibility: rest.visibility ?? "public" }] }
    })

    expect(replyMisfits(text, kinds({}))).toEqual([])
    expect(replyMisfits(text, kinds({ priority: 2.5, trashed: true, dueDate: null }, { createdAt: "2026-09-15T10:00:00+02:00" }))).toEqual(
      []
    )
    expect(replyMisfits(text, kinds({}, { createdAt: "yesterday" }))).toEqual([
      `data.organization.createdAt is "yesterday", which is no DateTime`
    ])
    // A time that names no zone would be read in this Mac's own.
    expect(replyMisfits(text, kinds({}, { createdAt: "2026-09-15T08:00:00" }))).toHaveLength(1)
    expect(replyMisfits(text, kinds({}, { createdAt: 1_789_459_200_000 }))).toHaveLength(1)
    expect(replyMisfits(text, kinds({ dueDate: "2026-10-20T00:00:00.000Z" }))).toEqual([
      `data.issues.nodes.0.dueDate is "2026-10-20T00:00:00.000Z", which is no TimelessDate`
    ])
    expect(replyMisfits(text, kinds({ dueDate: "2026-02-30" }))).toHaveLength(1)
    expect(replyMisfits(text, kinds({ priority: "2" }))).toEqual([`data.issues.nodes.0.priority is "2", which is no Float`])
    expect(replyMisfits(text, kinds({}, { userCount: 2.5 }))).toEqual(["data.organization.userCount is 2.5, which is no Int"])
    expect(replyMisfits(text, kinds({ trashed: "yes" }))).toEqual([`data.issues.nodes.0.trashed is "yes", which is no Boolean`])
    expect(replyMisfits(text, kinds({}, { visibility: "secret" }))).toEqual([
      `data.teams.nodes.0.visibility is "secret", which is no TeamVisibility`
    ])
    expect(replyMisfits(text, kinds({}, { visibility: 1 }))).toHaveLength(1)
  })

  test("follows a fragment to the fields it asks for, and names every untruth of a reply and not the first alone", () => {
    const data = { issues: { nodes: [{ id: "a", title: 1 }, { id: "b" }], pageInfo: { hasNextPage: "no" } } }
    const text = `query Spread { issues(first: 2) { nodes { ...Told } pageInfo { hasNextPage } } }
      fragment Told on Issue { id title }`

    expect(replyMisfits(text, data)).toEqual([
      "data.issues.nodes.0.title is 1, which is no String",
      "data.issues.nodes.1.title is asked for and not there",
      `data.issues.pageInfo.hasNextPage is "no", which is no Boolean`
    ])
  })

  test("reads a field under the name its query gives it", () => {
    const text = "query Renamed { me: viewer { id called: name } }"

    expect(replyMisfits(text, { me: { id: "a", called: "Ada Lindqvist" } })).toEqual([])
    expect(replyMisfits(text, { viewer: { id: "a", name: "Ada Lindqvist" } })).toEqual([
      "data.me is asked for and not there",
      "data.viewer was not asked for"
    ])
    expect(replyMisfits(text, { me: { id: "a", called: 7 } })).toEqual(["data.me.called is 7, which is no String"])
  })

  // A reply the walk cannot judge must not pass for one that is true: none of the connector's queries asks for any of these.
  test("refuses to walk what it cannot hold a reply to: a field the schema lacks, a scalar of another kind, and a type that is several", () => {
    const walked = (text: string, data: unknown) => () => replyMisfits(text, data)

    expect(walked("query Bad { viewer { nope } }", { viewer: { nope: 1 } })).toThrow("User.nope is no field of Linear's schema")
    expect(walked("query Odd { organization { authSettings } }", { organization: { authSettings: {} } })).toThrow(
      "data.organization.authSettings is of the type JSONObject, which the walk cannot hold a value to"
    )
    expect(walked(`query Several { notification(id: "a") { id } }`, { notification: { id: "a" } })).toThrow(
      "data.notification is of the type Notification, which the walk cannot hold a value to"
    )
    expect(walked("query Inline { viewer { ... on User { id } } }", { viewer: { id: "a" } })).toThrow(
      "the walk cannot follow the InlineFragment of the query"
    )
    expect(walked("fragment Told on Issue { id }", {})).toThrow("the text holds no operation, or the schema no query type")
  })
})

describe("the stand-in for Linear", () => {
  test.each(Object.values(QUERIES))("answers $name with a reply that fits Linear's published schema", ({ name, text }) => {
    const [variables, holds] = ASKED[name]
    const { reply, data } = ask(name, variables)

    expect(reply.status).toBe(200)
    expect(replyMisfits(text, data)).toEqual([])
    // A reply of empty lists would fit any schema: each of these holds what the workspace has to show.
    expect(countsOf(data)).toEqual(holds)
  })

  test("returns no member a query did not ask for, but for what Linear puts beside the data", () => {
    const replies = Object.values(QUERIES).map(({ name }) => ({ name, ...ask(name, ASKED[name][0]) }))

    // At every level of the data: the members the query asks for there and no other, written in the order it asks for them.
    expect(replies.flatMap(({ name, data }) => misplaced(data, askedAt(name), name))).toEqual([])
    expect(replies.filter(({ members }) => members.join(" ") !== "data").map(({ name, members }) => [name, members])).toEqual([
      ["Viewer", ["data", "extensions"]]
    ])
    // What stands beside the data says itself that nobody saw Linear send it.
    expect(JSON.parse(ask("Viewer", { after: null }).reply.body)).toMatchObject({ extensions: { region: "made-up" } })
  })

  test("keeps to the two bounds of a slice", () => {
    // ENG-2 was changed last at noon of the sixth, and ENG-4 at two in the afternoon of the ninth.
    const [from, to] = ["2026-10-06T12:00:00.000Z", "2026-10-09T14:00:00.000Z"]
    const slice = (bounds: { from: string; to: string }): string[] => heldIn(dataOf("Issues", { team: ENG, ...WHOLE, ...bounds }), "issues")

    expect(slice({ from, to })).toEqual(["403", "402"])
    expect(slice({ from: "2026-10-06T12:00:00.001Z", to: "2026-10-09T14:00:00.001Z" })).toEqual(["404", "403"])
    // A bound is a moment, however it is written: the same slice, asked for in another zone and with no milliseconds.
    expect(slice({ from: "2026-10-06T14:00:00+02:00", to: "2026-10-09T14:00:00Z" })).toEqual(["403", "402"])
  })

  test("pages by first and after, and says when a list ends", () => {
    const pages: { held: string[]; hasNextPage: boolean }[] = []
    let after: string | null = null
    for (let page = 1; page <= 4; page++) {
      const { held, pageInfo } = listOf(dataOf("Comments", { team: ENG, ...WHOLE, first: 3, after }), "comments")
      pages.push({ held, hasNextPage: pageInfo.hasNextPage })
      // A cursor names the last item of its page, and a page of none gives none: the fourth is asked with the third's.
      expect(pageInfo.endCursor).toBe(held.length === 0 ? null : cursorOf(String(held.at(-1))))
      after = pageInfo.endCursor ?? after
    }

    expect(pages).toEqual([
      { held: ["505", "504", "506"], hasNextPage: true },
      { held: ["503", "502", "507"], hasNextPage: true },
      { held: ["501"], hasNextPage: false },
      { held: [], hasNextPage: false }
    ])
  })

  test("says that a page has a next one exactly when items remain after it", () => {
    const hasNext = (first: number): boolean => listOf(dataOf("IssueIds", { ...LISTED, first }), "issues").pageInfo.hasNextPage

    expect([7, 8, 9].map(hasNext)).toEqual([true, false, false])
  })

  // The connector lists from the first moment there is, whatever its account's start: the bound it sends is kept to all the same.
  test("lists what was changed at or after the moment a listing is asked from", () => {
    const since = (moment: string): string[] => heldIn(dataOf("IssueIds", { ...LISTED, since: moment }), "issues")

    // ENG-5 was changed last at four in the afternoon of the ninth.
    expect(since("2026-10-09T16:00:00.000Z")).toEqual(["408", "407", "406", "405"])
    expect(since("2026-10-09T16:00:00.001Z")).toEqual(["408", "407", "406"])
  })

  test("lists the newest first: a slice by its changes, and every other list by when its items were made", () => {
    const byIds = { team: ENG, ids: [id("401"), id("408"), id("404")], first: 3 }

    expect(heldIn(dataOf("Issues", { team: ENG, ...WHOLE }), "issues")).toEqual(["406", "408", "407", "405", "404", "403", "402", "401"])
    expect(heldIn(dataOf("IssueIds", LISTED), "issues")).toEqual(["408", "407", "406", "403", "405", "404", "402", "401"])
    expect(heldIn(dataOf("IssuesByIds", byIds), "issues")).toEqual(["408", "404", "401"])
    expect(heldIn(dataOf("UsersByIds", { ids: idsOf("users"), first: 4 }), "users")).toEqual(["103", "104", "102", "101"])
    expect(heldIn(dataOf("UserNames", { ids: idsOf("users"), first: 4 }), "users")).toEqual(["103", "104", "102", "101"])
  })

  test("answers a read's first request with one item that was changed since, and says where more were", () => {
    const first = (name: QueryName, from: string, field: string): unknown => {
      const data = dataOf(name, name === "UserChanged" ? { from } : { team: ENG, from })
      expect(data.organization).toEqual({ createdAt: "2026-09-15T08:00:00.000Z" })
      return [heldIn(data, field), listOf(data, field).pageInfo]
    }

    // The newest made of those changed since: a list that is asked for one item says whether another was changed too.
    expect(first("IssueChanged", EPOCH, "issues")).toEqual([["408"], { hasNextPage: true }])
    expect(first("IssueChanged", "2026-10-10T09:30:00.000Z", "issues")).toEqual([["406"], { hasNextPage: false }])
    expect(first("IssueChanged", "2026-10-10T09:30:00.001Z", "issues")).toEqual([[], { hasNextPage: false }])
    expect(first("CommentChanged", "2026-10-10T09:35:00.000Z", "comments")).toEqual([["505"], { hasNextPage: false }])
    expect(first("CommentChanged", "2026-10-10T09:35:00.001Z", "comments")).toEqual([[], { hasNextPage: false }])
    expect(first("ProjectChanged", "2026-10-03T09:00:00.000Z", "projects")).toEqual([["302"], { hasNextPage: true }])
    expect(first("ProjectChanged", "2026-10-09T15:00:00.001Z", "projects")).toEqual([[], { hasNextPage: false }])
    expect(first("UserChanged", "2026-10-02T11:00:00.000Z", "users")).toEqual([["103"], { hasNextPage: false }])
    expect(first("UserChanged", "2026-10-02T11:00:00.001Z", "users")).toEqual([[], { hasNextPage: false }])
  })

  test("says beside the items which team a query names, as the key sees it, and of a team it does not hold nothing at all", () => {
    const nowhere = id("0e9")
    const shown = (team: string, visibility: string): object => ({ nodes: [{ id: team, visibility }], pageInfo: { hasNextPage: false } })
    const none = { nodes: [], pageInfo: { hasNextPage: false } }

    expect(dataOf("IssueChanged", { team: ENG, from: EPOCH }).teams).toEqual(shown(ENG, "public"))
    expect(dataOf("CommentsByIds", { team: OPS, ids: idsOf("comments"), first: 7 }).teams).toEqual(shown(OPS, "private"))
    expect(dataOf("ProjectChanged", { team: nowhere, from: EPOCH })).toEqual({
      organization: { createdAt: "2026-09-15T08:00:00.000Z" },
      teams: none,
      projects: none
    })
    expect(dataOf("IssuesByIds", { team: nowhere, ids: idsOf("issues"), first: 8 })).toEqual({ teams: none, issues: none })
    expect(dataOf("Comments", { team: nowhere, ...WHOLE })).toEqual({
      comments: { nodes: [], pageInfo: { hasNextPage: false, endCursor: null } }
    })
  })

  test("holds for a team its own issues, the comments on them, and the projects it is one of the teams of", () => {
    expect(heldIn(dataOf("Issues", { team: OPS, ...WHOLE }), "issues")).toEqual([])
    expect(heldIn(dataOf("Comments", { team: OPS, ...WHOLE }), "comments")).toEqual([])
    expect(heldIn(dataOf("CommentIds", { ...LISTED, team: OPS }), "comments")).toEqual([])
    expect(heldIn(dataOf("Projects", { team: OPS, ...WHOLE }), "projects")).toEqual(["302"])
    expect(heldIn(dataOf("Projects", { team: ENG, ...WHOLE }), "projects")).toEqual(["302", "301"])
    expect(heldIn(dataOf("ProjectsByIds", { team: OPS, ids: idsOf("projects"), first: 2 }), "projects")).toEqual(["302"])
  })

  test("gives an issue the first page of its history as the workspace cuts it, and the rest when it is asked for", () => {
    const issues = dataOf("Issues", { team: ENG, ...WHOLE })
    const entries = (...digits: string[]): object[] => digits.map((last) => ({ id: id(last) }))

    expect(nodeOf(issues, "issues", "404")).toMatchObject({
      history: { nodes: entries("608", "607"), pageInfo: { hasNextPage: true, endCursor: cursorOf("607") } }
    })
    expect(nodeOf(issues, "issues", "402")).toMatchObject({
      history: { nodes: entries("602", "601"), pageInfo: { hasNextPage: false, endCursor: cursorOf("601") } }
    })
    expect(nodeOf(issues, "issues", "401")).toMatchObject({ history: { nodes: [], pageInfo: { hasNextPage: false, endCursor: null } } })
    // Asked by id, an issue comes with the same first page.
    expect(nodeOf(dataOf("IssuesByIds", { team: ENG, ids: [id("404")], first: 1 }), "issues", "404")).toEqual(
      nodeOf(issues, "issues", "404")
    )
    expect(dataOf("IssueHistory", { id: id("404"), after: cursorOf("607") })).toMatchObject({
      issues: {
        nodes: [{ id: id("404"), history: { nodes: entries("606", "605"), pageInfo: { hasNextPage: false, endCursor: cursorOf("605") } } }]
      }
    })
    expect(dataOf("IssueHistory", { id: id("404"), after: cursorOf("605") })).toEqual({
      issues: { nodes: [{ id: id("404"), history: { nodes: [], pageInfo: { hasNextPage: false, endCursor: null } } }] }
    })
    // An issue that is gone is a list of none and no error, which is what the connector takes a filter that finds nothing to answer.
    expect(dataOf("IssueHistory", { id: id("409"), after: cursorOf("607") })).toEqual({ issues: { nodes: [] } })
  })

  test("says of a comment whether its issue is in the trash, and of a project how visible each of its teams is", () => {
    const comments = dataOf("Comments", { team: ENG, ...WHOLE })
    const listed = dataOf("CommentIds", LISTED)
    const projects = dataOf("Projects", { team: ENG, ...WHOLE })
    const teams = (...visibilities: string[]): object => ({
      nodes: visibilities.map((visibility) => ({ visibility })),
      pageInfo: { hasNextPage: false }
    })

    expect(nodeOf(comments, "comments", "507")).toMatchObject({ issueId: id("405"), issue: { trashed: true } })
    expect(nodeOf(comments, "comments", "501")).toMatchObject({ issueId: id("401"), issue: { trashed: null } })
    // A listing asks of a comment only what says whether it is read: who wrote it, whom Linear credits, and its issue's trash.
    expect(nodeOf(listed, "comments", "507")).toEqual({
      id: id("507"),
      user: { app: false },
      externalUser: null,
      botActor: null,
      issue: { trashed: true }
    })
    expect(nodeOf(listed, "comments", "502")).toEqual({
      id: id("502"),
      user: { app: true },
      externalUser: null,
      botActor: null,
      issue: { trashed: null }
    })
    expect(nodeOf(listed, "comments", "504")).toEqual({
      id: id("504"),
      user: null,
      externalUser: { id: id("109") },
      botActor: { type: "integration" },
      issue: { trashed: null }
    })
    expect(nodeOf(dataOf("IssueIds", LISTED), "issues", "405")).toEqual({ id: id("405"), trashed: true })
    expect(nodeOf(dataOf("ProjectIds", LISTED), "projects", "301")).toEqual({ id: id("301"), trashed: null })
    expect(nodeOf(projects, "projects", "301")).toMatchObject({ teams: teams("public") })
    expect(nodeOf(projects, "projects", "302")).toMatchObject({ teams: teams("public", "private") })
  })

  test("names the people and the states that are asked for by id, and none that the workspace does not hold", () => {
    const [ada, bram, outsider] = [id("101"), id("102"), id("109")]
    const [todo, done, planned] = [id("202"), id("205"), id("212")]

    expect(dataOf("UserNames", { ids: [ada, outsider, bram], first: 3 })).toEqual({
      users: {
        nodes: [
          { id: bram, name: "Bram Osei" },
          { id: ada, name: "Ada Lindqvist" }
        ],
        pageInfo: { hasNextPage: false }
      }
    })
    // A project's status is no state of an issue: asked for among the states, it has no name.
    expect(dataOf("StateNames", { ids: [done, planned, todo], first: 3 })).toEqual({
      workflowStates: {
        nodes: [
          { id: todo, name: "Todo", type: "unstarted" },
          { id: done, name: "Done", type: "completed" }
        ],
        pageInfo: { hasNextPage: false }
      }
    })
  })

  test("answers a list by ids with as many as were asked for at most, and says where it leaves some out", () => {
    const short = (name: QueryName, variables: Record<string, unknown>, field: string): unknown => {
      const { held, pageInfo } = listOf(dataOf(name, variables), field)
      return [held, pageInfo]
    }

    expect(short("IssuesByIds", { team: ENG, ids: idsOf("issues"), first: 3 }, "issues")).toEqual([
      ["408", "407", "406"],
      { hasNextPage: true }
    ])
    expect(short("UserNames", { ids: idsOf("users"), first: 3 }, "users")).toEqual([["103", "104", "102"], { hasNextPage: true }])
    expect(short("StateNames", { ids: idsOf("states"), first: 4 }, "workflowStates")).toEqual([
      ["201", "202", "203", "204"],
      { hasNextPage: true }
    ])
  })

  test("answers by id only what the team holds", () => {
    const going = { ids: [id("407"), id("408")], first: 2 }
    const before = dataOf("IssuesByIds", { team: ENG, ...going })
    const after = dataOf("IssuesByIds", { team: ENG, ...going }, "after")

    expect(heldIn(before, "issues")).toEqual(["408", "407"])
    expect(nodeOf(before, "issues", "407")).toMatchObject({ trashed: null, updatedAt: "2026-10-09T17:00:00.000Z" })
    // Afterwards the moved issue is the other team's, and the one put in the trash says so, and when.
    expect(heldIn(after, "issues")).toEqual(["407"])
    expect(nodeOf(after, "issues", "407")).toMatchObject({ trashed: true, updatedAt: "2026-10-10T09:50:00.000Z" })
    expect(heldIn(dataOf("IssuesByIds", { team: OPS, ...going }, "after"), "issues")).toEqual(["408"])
    expect(heldIn(dataOf("IssuesByIds", { team: OPS, ...going }), "issues")).toEqual([])
    // An id of another kind, and one that nothing has, name nothing.
    expect(heldIn(dataOf("IssuesByIds", { team: ENG, ids: [id("501"), id("499")], first: 2 }), "issues")).toEqual([])
  })

  test("shows the workspace afterwards with one issue in the trash, one in the other team and one comment gone", () => {
    const after = (name: QueryName, variables: Record<string, unknown>, field: string): string[] =>
      heldIn(dataOf(name, variables, "after"), field)

    // Put in the trash at ten to ten, which is then the last change of the issue: it leads the slice.
    expect(after("Issues", { team: ENG, ...WHOLE }, "issues")).toEqual(["407", "406", "405", "404", "403", "402", "401"])
    expect(after("IssueIds", LISTED, "issues")).toEqual(["407", "406", "403", "405", "404", "402", "401"])
    expect(nodeOf(dataOf("IssueIds", LISTED, "after"), "issues", "407")).toEqual({ id: id("407"), trashed: true })
    expect(after("Issues", { team: OPS, ...WHOLE }, "issues")).toEqual(["408"])
    expect(after("IssueIds", { ...LISTED, team: OPS }, "issues")).toEqual(["408"])
    expect(after("Comments", { team: ENG, ...WHOLE }, "comments")).toEqual(["505", "504", "506", "502", "507", "501"])
    expect(after("CommentIds", LISTED, "comments")).toEqual(["505", "504", "506", "502", "507", "501"])
    expect(after("CommentsByIds", { team: ENG, ids: [id("503"), id("505")], first: 2 }, "comments")).toEqual(["505"])
    expect(heldIn(dataOf("CommentsByIds", { team: ENG, ids: [id("503"), id("505")], first: 2 }), "comments")).toEqual(["505", "503"])
    // Nothing else is another thing afterwards: the projects and the people are as a sync found them.
    expect(dataOf("Projects", { team: ENG, ...WHOLE }, "after")).toEqual(dataOf("Projects", { team: ENG, ...WHOLE }))
    expect(dataOf("Users", WHOLE, "after")).toEqual(dataOf("Users", WHOLE))
  })

  test("offers the teams the workspace holds, and leaves out none of them here", () => {
    expect(dataOf("Viewer", { after: null })).toEqual({
      viewer: { id: id("101"), name: "Ada Lindqvist" },
      teams: {
        nodes: [
          { id: ENG, key: "ENG", name: "Engineering", visibility: "public" },
          { id: OPS, key: "OPS", name: "Operations at wren-lattice", visibility: "private" }
        ],
        pageInfo: { hasNextPage: false, endCursor: cursorOf("0e2") }
      }
    })
    expect(heldIn(dataOf("Viewer", { after: cursorOf("0e1") }), "teams")).toEqual(["0e2"])
    expect(dataOf("Viewer", { after: cursorOf("0e2") }).teams).toEqual({ nodes: [], pageInfo: { hasNextPage: false, endCursor: null } })
  })

  test("answers a query it does not know as Linear answers one its schema refuses", () => {
    const { text } = QUERIES.Viewer
    const variables = { after: null }

    expect(refused(JSON.stringify({ query: text, variables }))).toBe(false)
    // A name that is none of the nineteen, a text with one letter changed, and a body that is no JSON.
    expect(refused(JSON.stringify({ query: text.replace("query Viewer(", "query Viewers("), variables }))).toBe(true)
    expect(refused(JSON.stringify({ query: text.replace("viewer { id name }", "viewer { id nane }"), variables }))).toBe(true)
    expect(refused(text)).toBe(true)
    // A text that only begins or ends as a query does, a query with nothing or a line around it, and a body of another shape.
    expect(refused(JSON.stringify({ query: "query Viewer", variables }))).toBe(true)
    expect(refused(JSON.stringify({ query: `${text}\n`, variables }))).toBe(true)
    expect(refused(JSON.stringify({ query: "", variables }))).toBe(true)
    expect(refused(JSON.stringify({ query: "constructor", variables }))).toBe(true)
    expect(refused(JSON.stringify({ variables }))).toBe(true)
    expect(refused(JSON.stringify({ query: text }))).toBe(true)
    expect(refused(JSON.stringify([{ query: text, variables }]))).toBe(true)
    expect(refused("null")).toBe(true)
    expect(refused("")).toBe(true)
  })

  // The connector sends every variable its query declares, one that may be null too: a request that leaves one out is not its own.
  test("refuses a request that lacks a variable its query declares, or holds one of another kind, and passes over one more", () => {
    const page = { team: ENG, ...WHOLE }
    const unfit: [QueryName, Record<string, unknown>][] = [
      ["Issues", { ...WHOLE }],
      ["Issues", { ...page, team: 7 }],
      ["Issues", { ...page, first: "3" }],
      ["Issues", { ...page, first: 2.5 }],
      ["Issues", { ...page, first: 0 }],
      ["Issues", { ...page, first: 251 }],
      ["Issues", { ...page, from: "last week" }],
      ["Issues", { ...page, from: "2026-10-06T12:00:00" }],
      ["Issues", { ...page, to: null }],
      ["Issues", { ...page, after: 3 }],
      ["Issues", { team: ENG, from: EPOCH, to: AT, first: 50 }],
      ["Users", { ...WHOLE, to: 7 }],
      ["IssueChanged", { team: ENG }],
      ["IssueChanged", { from: EPOCH }],
      ["UserChanged", {}],
      ["IssueIds", { ...LISTED, since: null }],
      ["IssueIds", { since: EPOCH, first: 250, after: null }],
      ["IssuesByIds", { team: ENG, ids: id("401"), first: 1 }],
      ["IssuesByIds", { team: ENG, ids: [401], first: 1 }],
      ["IssuesByIds", { ids: [id("401")], first: 1 }],
      ["UsersByIds", { ids: [id("101")] }],
      ["UserNames", { ids: [id("101")], first: -1 }],
      ["StateNames", { first: 1 }],
      ["IssueHistory", { id: id("404"), after: null }],
      ["IssueHistory", { after: cursorOf("607") }],
      ["Viewer", {}],
      ["Viewer", { after: 1 }]
    ]

    expect(unfit.filter(([name, variables]) => !refused(sent(name, variables))).map(([name, variables]) => [name, variables])).toEqual([])
    // Linear takes a page of 1 to 250 items: the two ends are taken.
    expect([1, 250].filter((first) => refused(sent("Issues", { ...page, first })))).toEqual([])
    // A variable that a query does not declare is passed over, as GraphQL has it, and so is what a body holds beside the two.
    expect(dataOf("Issues", { ...page, last: 3 })).toEqual(dataOf("Issues", page))
    expect(dataOf("Users", { ...WHOLE, team: OPS })).toEqual(dataOf("Users", WHOLE))
    expect(answerLinear(JSON.stringify({ query: QUERIES.Users.text, variables: WHOLE, operationName: "Users" }), "before")).toEqual(
      answerLinear(sent("Users", WHOLE), "before")
    )
  })

  test("follows no cursor but one that the list it is asked of gave", () => {
    const strays: [QueryName, Record<string, unknown>][] = [
      ["Issues", { team: ENG, ...WHOLE, after: "a-cursor-of-linear" }],
      // An item's id is no cursor, and neither is the cursor of an item that the list does not hold.
      ["Issues", { team: ENG, ...WHOLE, after: id("403") }],
      ["Issues", { team: ENG, ...WHOLE, after: cursorOf("501") }],
      ["Issues", { team: ENG, ...WHOLE, after: cursorOf("403"), to: "2026-10-08T00:00:00.000Z" }],
      ["Issues", { team: OPS, ...WHOLE, after: cursorOf("403") }],
      ["IssueIds", { ...LISTED, after: "" }],
      ["CommentIds", { ...LISTED, after: cursorOf("403") }],
      ["Users", { ...WHOLE, after: cursorOf("0e1") }],
      ["Viewer", { after: cursorOf("101") }],
      ["IssueHistory", { id: id("404"), after: cursorOf("601") }],
      ["IssueHistory", { id: id("404"), after: "the-cursor-of-the-last-entry" }]
    ]

    expect(strays.filter(([name, variables]) => !refused(sent(name, variables))).map(([name, variables]) => [name, variables])).toEqual([])
    // The same cursor is followed where the list holds its item: a slice's own cursor, and a listing asked from an issue it names.
    expect(heldIn(dataOf("Issues", { team: ENG, ...WHOLE, after: cursorOf("403") }), "issues")).toEqual(["402", "401"])
    expect(heldIn(dataOf("IssueIds", { ...LISTED, after: cursorOf("403") }), "issues")).toEqual(["405", "404", "402", "401"])
    // The issue that moves is the first of its team's listing. Afterwards that list does not hold it, and its cursor leads nowhere.
    expect(heldIn(dataOf("IssueIds", { ...LISTED, after: cursorOf("408") }), "issues")).toEqual([
      "407",
      "406",
      "403",
      "405",
      "404",
      "402",
      "401"
    ])
    expect(answerLinear(sent("IssueIds", { ...LISTED, after: cursorOf("408") }), "after").status).toBe(400)
  })

  test("sends the six budget headers on every reply, a date on the replies by id, and no cost", () => {
    const dated = { ...BUDGETS, date: "Sat, 10 Oct 2026 10:00:00 GMT" }
    const headers = Object.values(QUERIES).map(({ name }) => [name, ask(name, ASKED[name][0]).reply.headers] as const)
    const expected = Object.values(QUERIES).map(({ name }) => [name, BY_ID.includes(name) ? dated : BUDGETS] as const)

    expect(Object.fromEntries(headers)).toEqual(Object.fromEntries(expected))
    expect(headers.filter(([, held]) => "x-complexity" in held)).toEqual([])
    // A refusal tells the budgets like any reply, and no time: nothing is read of it but that it refused.
    expect(answerLinear("no JSON", "after").headers).toEqual(BUDGETS)
    // The resets are in milliseconds, an hour after the moment the replies by id say they were sent at.
    expect(Number(BUDGETS["x-ratelimit-requests-reset"]) - Date.parse(dated.date)).toBe(3_600_000)
  })

  test("answers the same request the same way every time, in a reply of its own", () => {
    const request = sent("IssuesByIds", ASKED.IssuesByIds[0])
    const [first, refusal] = [answerLinear(request, "before"), answerLinear("no JSON", "before")]
    for (const { headers } of [first, refusal]) headers["content-type"] = "changed by whoever was handed the reply"

    expect(answerLinear(request, "before")).toEqual({
      status: 200,
      headers: { ...BUDGETS, date: "Sat, 10 Oct 2026 10:00:00 GMT" },
      body: first.body
    })
    expect(answerLinear("no JSON", "before")).toEqual({ status: 400, headers: BUDGETS, body: refusal.body })
  })
})
