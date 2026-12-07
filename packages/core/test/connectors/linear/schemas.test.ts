import { getNamedType, isNonNullType, isObjectType, Kind, parse, type GraphQLObjectType, type SelectionSetNode } from "graphql"
import { describe, expect, test } from "vitest"
import { z } from "zod"
import { QUERIES } from "../../../src/connectors/linear/queries"
import * as schemas from "../../../src/connectors/linear/schemas"
import {
  commentIdSchema,
  commentSchema,
  historyEntrySchema,
  issueIdSchema,
  issueSchema,
  listSchema,
  pageSchema,
  projectSchema,
  stateNamesSchema,
  teamOfStreamSchema,
  userSchema,
  viewerSchema
} from "../../../src/connectors/linear/schemas"
import { readItems } from "../../../src/connectors/transport"
import { SCHEMA } from "./support"

type SchemaName = keyof typeof schemas

const ADA = { id: "5b0e4d1c-0000-4000-8000-000000000101", name: "Ada Lindqvist" }
const BRAM = { id: "5b0e4d1c-0000-4000-8000-000000000102", name: "Bram Osei" }
const BACKLOG = { id: "5b0e4d1c-0000-4000-8000-000000000201", name: "Backlog", type: "backlog" }
const IN_REVIEW = { id: "5b0e4d1c-0000-4000-8000-000000000204", name: "In Review", type: "started" }
const TEAM = { id: "5b0e4d1c-0000-4000-8000-0000000000e1", key: "ENG", name: "Engineering", visibility: "public" }
const ENDS = { hasNextPage: false }
const GOES_ON = { hasNextPage: true, endCursor: "a-cursor-of-linear" }

/** An entry of an issue's history in which every field changed. */
const ENTRY = {
  id: "5b0e4d1c-0000-4000-8000-000000000603",
  createdAt: "2026-10-07T16:00:00.000Z",
  actorId: ADA.id,
  fromAssigneeId: ADA.id,
  toAssigneeId: BRAM.id,
  fromStateId: BACKLOG.id,
  toStateId: IN_REVIEW.id,
  fromDueDate: "2026-10-30",
  toDueDate: "2026-11-06",
  fromPriority: 0,
  toPriority: 2
}
const HISTORY = { nodes: [ENTRY], pageInfo: GOES_ON }

// One item of each kind, of a made-up workspace: each holds every field its query asks for, and none of them is null.
const ISSUE = {
  id: "5b0e4d1c-0000-4000-8000-000000000403",
  identifier: "ENG-3",
  title: "Show the order number on the receipt",
  description: "Under the total, where the old receipt had it.",
  url: "https://linear.example/larkfield/issue/ENG-3",
  priority: 2,
  priorityLabel: "High",
  dueDate: "2026-11-06",
  createdAt: "2026-10-07T15:00:00.000Z",
  updatedAt: "2026-10-08T09:00:00.000Z",
  trashed: false,
  previousIdentifiers: ["OPS-14"],
  state: IN_REVIEW,
  assignee: BRAM,
  creator: ADA,
  project: { id: "5b0e4d1c-0000-4000-8000-000000000301", name: "Checkout rewrite" },
  history: HISTORY
}
const COMMENT = {
  id: "5b0e4d1c-0000-4000-8000-000000000504",
  body: "A customer asked for the old layout back.",
  url: "https://linear.example/larkfield/issue/ENG-4#comment-4",
  createdAt: "2026-10-09T14:10:00.000Z",
  updatedAt: "2026-10-09T14:15:00.000Z",
  quotedText: "new template",
  issueId: "5b0e4d1c-0000-4000-8000-000000000404",
  issue: { trashed: false },
  user: { ...BRAM, app: false },
  externalUser: { id: "5b0e4d1c-0000-4000-8000-000000000109", name: "Dana Whitcombe" },
  botActor: { type: "integration" }
}
const PROJECT = {
  id: "5b0e4d1c-0000-4000-8000-000000000301",
  name: "Checkout rewrite",
  description: "One payment step in place of three.",
  content: "The card form, the retry and the receipt move to one page.",
  url: "https://linear.example/larkfield/project/checkout-rewrite",
  createdAt: "2026-10-01T09:00:00.000Z",
  updatedAt: "2026-10-03T09:00:00.000Z",
  trashed: false,
  targetDate: "2026-11-30",
  status: { id: "5b0e4d1c-0000-4000-8000-000000000211", name: "In Progress", type: "started" },
  lead: ADA,
  creator: ADA,
  teams: { nodes: [{ visibility: "public" }], pageInfo: ENDS }
}
const USER = {
  ...ADA,
  displayName: "ada",
  email: "ada@example.test",
  app: false,
  url: "https://linear.example/larkfield/profiles/ada",
  createdAt: "2026-10-01T08:00:00.000Z",
  updatedAt: "2026-10-02T11:00:00.000Z"
}
const COMMENT_ID = {
  id: COMMENT.id,
  user: { app: false },
  externalUser: { id: COMMENT.externalUser.id },
  botActor: COMMENT.botActor,
  issue: COMMENT.issue
}

/** For each schema of the file, what it reads, with every member set and every time in the one form: it is read as it is written. */
const SAMPLES: Record<SchemaName, unknown> = {
  pageInfoSchema: GOES_ON,
  pageSchema: { nodes: [], pageInfo: GOES_ON },
  listSchema: { nodes: [], pageInfo: ENDS },
  historyEntrySchema: ENTRY,
  historySchema: HISTORY,
  issueSchema: ISSUE,
  commentSchema: COMMENT,
  projectSchema: PROJECT,
  userSchema: USER,
  changedSchema: { nodes: [{ id: ISSUE.id }], pageInfo: ENDS },
  organizationSchema: { createdAt: "2026-09-15T08:00:00.000Z" },
  teamOfStreamSchema: { nodes: [{ id: TEAM.id, visibility: TEAM.visibility }], pageInfo: ENDS },
  viewerSchema: { viewer: ADA, teams: { nodes: [TEAM], pageInfo: GOES_ON } },
  userNamesSchema: { users: { nodes: [ADA, BRAM], pageInfo: ENDS } },
  stateNamesSchema: { workflowStates: { nodes: [BACKLOG], pageInfo: ENDS } },
  moreHistorySchema: { issues: { nodes: [{ id: ISSUE.id, history: HISTORY }] } },
  issueIdSchema: { id: ISSUE.id, trashed: false },
  commentIdSchema: COMMENT_ID
}
const NAMES = Object.keys(SAMPLES) as SchemaName[]

/** Where each schema is put to a reply: the query's name, then the fields that lead to what the schema reads of its data. */
const READS: Record<SchemaName, readonly string[]> = {
  pageInfoSchema: ["IssueIds.issues.pageInfo", "CommentIds.comments.pageInfo", "ProjectIds.projects.pageInfo"],
  pageSchema: ["Issues.issues", "Comments.comments", "Projects.projects", "Users.users"],
  listSchema: ["IssuesByIds.issues", "CommentsByIds.comments", "ProjectsByIds.projects", "UsersByIds.users"],
  historyEntrySchema: ["Issues.issues.nodes.history.nodes", "IssueHistory.issues.nodes.history.nodes"],
  historySchema: ["Issues.issues.nodes.history", "IssueHistory.issues.nodes.history"],
  issueSchema: ["Issues.issues.nodes", "IssuesByIds.issues.nodes"],
  commentSchema: ["Comments.comments.nodes", "CommentsByIds.comments.nodes"],
  projectSchema: ["Projects.projects.nodes", "ProjectsByIds.projects.nodes"],
  userSchema: ["Users.users.nodes", "UsersByIds.users.nodes"],
  changedSchema: ["IssueChanged.issues", "CommentChanged.comments", "ProjectChanged.projects", "UserChanged.users"],
  organizationSchema: [
    "IssueChanged.organization",
    "CommentChanged.organization",
    "ProjectChanged.organization",
    "UserChanged.organization"
  ],
  teamOfStreamSchema: [
    "IssueChanged.teams",
    "CommentChanged.teams",
    "ProjectChanged.teams",
    "IssuesByIds.teams",
    "CommentsByIds.teams",
    "ProjectsByIds.teams"
  ],
  viewerSchema: ["Viewer"],
  userNamesSchema: ["UserNames"],
  stateNamesSchema: ["StateNames"],
  moreHistorySchema: ["IssueHistory"],
  issueIdSchema: ["IssueIds.issues.nodes", "ProjectIds.projects.nodes"],
  commentIdSchema: ["CommentIds.comments.nodes"]
}
// What Linear's schema lets be null and the connector takes no null for: a comment on no issue has no parent to name.
const NEVER_NULL: ReadonlySet<string> = new Set(["Comment.issue", "Comment.issueId"])

/** The names at one level of a reply, each with the names under it; null under a name that has none. */
interface Names {
  [name: string]: Names | null
}

/**
 * What a query asks for at a place, level by level, a fragment's fields among those of the field it is spread in. A name
 * ends in `?` where Linear's schema lets the field be null.
 */
function askedAt(place: string): Names {
  const [name, ...fields] = place.split(".")
  const query = Object.values(QUERIES).find((one) => one.name === name)
  const root = SCHEMA.getQueryType()
  if (query === undefined || !isObjectType(root)) throw new Error(`${place} names no query, or the schema has no query type`)
  const document = parse(query.text)
  const fragments = new Map(
    document.definitions.flatMap((one) => (one.kind === Kind.FRAGMENT_DEFINITION ? [[one.name.value, one.selectionSet] as const] : []))
  )
  const under = (asked: SelectionSetNode, parent: GraphQLObjectType): Names => {
    const names: Names = {}
    for (const selection of asked.selections) {
      if (selection.kind !== Kind.FIELD) {
        const fragment = selection.kind === Kind.FRAGMENT_SPREAD ? fragments.get(selection.name.value) : undefined
        if (fragment === undefined) throw new Error(`the walk cannot follow the ${selection.kind} under ${parent.name}`)
        Object.assign(names, under(fragment, parent))
        continue
      }
      const told = `${parent.name}.${selection.name.value}`
      const field = parent.getFields()[selection.name.value]
      if (field === undefined) throw new Error(`${told} is no field of Linear's schema`)
      const type = getNamedType(field.type)
      const marked = isNonNullType(field.type) || NEVER_NULL.has(told) ? field.name : `${field.name}?`
      if (selection.selectionSet === undefined) names[marked] = null
      else if (isObjectType(type)) names[marked] = under(selection.selectionSet, type)
      else throw new Error(`${told} is asked for fields and is no object`)
    }
    return names
  }
  const operation = document.definitions.find((one) => one.kind === Kind.OPERATION_DEFINITION)
  if (operation === undefined) throw new Error(`the text of ${query.name} holds no operation`)
  return fields.reduce(
    (names, field) => {
      const below = names[field]
      if (below === undefined || below === null) throw new Error(`${place} is no place of its query that holds fields`)
      return below
    },
    under(operation.selectionSet, root)
  )
}

/**
 * Each level at which a schema does not read what is asked for there, told with the names on both sides, a `?` on one that
 * may be null. What a schema reads as unknown is read apart, by a schema of its own, and is not followed.
 */
function partings(schema: z.core.$ZodType, asked: Names | null, at: string): string[] {
  if (schema instanceof z.ZodUnknown) return []
  if (schema instanceof z.ZodArray) return partings(schema.element, asked, at)
  if (schema instanceof z.ZodNullable) return partings(schema.unwrap(), asked, at)
  if (schema instanceof z.ZodPipe) return partings(schema.in, asked, at)
  const members = schema instanceof z.ZodObject ? Object.entries<z.core.$ZodType>(schema.shape) : []
  const marked = members.map(([name, member]) => [z.safeParse(member, null).success ? `${name}?` : name, member] as const)
  const [read, wanted] = [marked.map(([name]) => name).sort(), Object.keys(asked ?? {}).sort()]
  if (read.join(" ") !== wanted.join(" ")) return [`${at} reads { ${read.join(" ")} } and is asked { ${wanted.join(" ")} }`]
  return marked.flatMap(([name, member]) => partings(member, asked?.[name] ?? null, `${at}.${name}`))
}

/** The value with a member more in every object it holds, as a reply has them the day Linear's schema grows. */
function grown(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(grown)
  if (typeof value !== "object" || value === null) return value
  return { ...Object.fromEntries(Object.entries(value).map(([name, member]) => [name, grown(member)])), somethingNew: 1 }
}

/** What every schema of the file makes of its sample, once the sample went through `written`. */
function readAll(written: (sample: unknown) => unknown): Record<string, unknown> {
  return Object.fromEntries(NAMES.map((name) => [name, schemas[name].parse(written(SAMPLES[name]))]))
}

/** Where a value does not fit a schema, as the connector tells a misfit; undefined for a value that fits. */
function misfitAt(schema: z.ZodType, value: unknown): string | undefined {
  return readItems([value], schema).misfits[0]?.path
}

describe("the reading of Linear's replies", () => {
  test("reads each part of a reply written with the fields its query asks for, and with a member more at every level", () => {
    expect(readAll((sample) => sample)).toEqual(SAMPLES)
    expect(readAll(grown)).toEqual(SAMPLES)
  })

  // A field read and not asked for would make every item a misfit, and so would a null where the schema wants a value.
  test("reads exactly the fields each query asks for, and takes null exactly where Linear's schema lets a field be null", () => {
    const places = NAMES.flatMap((name) => READS[name].map((place) => [name, place] as const))

    expect(new Set(places.map(([, place]) => place.split(".")[0]))).toEqual(new Set(Object.keys(QUERIES)))
    expect(places.flatMap(([name, place]) => partings(schemas[name], askedAt(place), `${name}, put to ${place},`))).toEqual([])
  })

  test("puts a time in the one form, and takes no text for a time that is none or names no zone", () => {
    const read = (updatedAt: string): string => issueSchema.parse({ ...ISSUE, updatedAt }).updatedAt

    expect(["2026-10-08T09:00:00Z", "2026-10-08T11:00:00.000+02:00"].map(read)).toEqual(Array(2).fill("2026-10-08T09:00:00.000Z"))
    expect(misfitAt(issueSchema, { ...ISSUE, updatedAt: "yesterday" })).toBe("updatedAt")
    // Read in this Mac's own zone, as a text with none is, one reply would be stored under another time on another Mac.
    expect(misfitAt(issueSchema, { ...ISSUE, updatedAt: "2026-10-08T09:00:00" })).toBe("updatedAt")
  })

  // A millisecond earlier or later, the year is written with a sign and six digits, which is not the one form.
  test("takes the first and the last moment the one form can write, and none outside them", () => {
    const edges = [
      "0000-01-01T00:01:00+00:01",
      "0000-01-01T00:00:59.999+00:01",
      "9999-12-31T23:58:59.999-00:01",
      "9999-12-31T23:59:00-00:01"
    ]
    const read = (updatedAt: string): string | undefined => issueSchema.safeParse({ ...ISSUE, updatedAt }).data?.updatedAt

    expect(edges.map(read)).toEqual(["0000-01-01T00:00:00.000Z", undefined, "9999-12-31T23:59:59.999Z", undefined])
    expect(misfitAt(issueSchema, { ...ISSUE, updatedAt: edges[3] })).toBe("updatedAt")
  })

  // Every time of the samples ends in `.000Z`: written without it, each is the same moment in a form that is not the one.
  test("puts every time it reads in that form, whichever schema reads it", () => {
    const terse = (sample: unknown): unknown => JSON.parse(JSON.stringify(sample).replaceAll(".000Z", "Z"))

    expect(terse(SAMPLES)).not.toEqual(SAMPLES)
    expect(readAll(terse)).toEqual(SAMPLES)
  })

  test("takes a date without a time, and no other", () => {
    const days: [z.ZodType, object, string][] = [
      [issueSchema, ISSUE, "dueDate"],
      [historyEntrySchema, ENTRY, "fromDueDate"],
      [historyEntrySchema, ENTRY, "toDueDate"],
      [projectSchema, PROJECT, "targetDate"]
    ]
    const misfits = (text: string): unknown[] => days.map(([schema, sample, member]) => misfitAt(schema, { ...sample, [member]: text }))
    const each = days.map(([, , member]) => member)

    expect(misfits("2026-10-30")).toEqual(each.map(() => undefined))
    expect(misfits("2026-10-30T00:00:00.000Z")).toEqual(each)
    // A day its month lacks has the form of a date and is none.
    expect(misfits("2026-02-30")).toEqual(each)
  })

  test("takes null wherever Linear's schema does: each kind of item with every such member null", () => {
    const unchanged = {
      ...ENTRY,
      actorId: null,
      fromAssigneeId: null,
      toAssigneeId: null,
      fromStateId: null,
      toStateId: null,
      fromDueDate: null,
      toDueDate: null,
      fromPriority: null,
      toPriority: null
    }
    const bare: [z.ZodType, unknown][] = [
      [historyEntrySchema, unchanged],
      [issueSchema, { ...ISSUE, description: null, dueDate: null, trashed: null, assignee: null, creator: null, project: null }],
      [commentSchema, { ...COMMENT, quotedText: null, user: null, externalUser: null, botActor: null, issue: { trashed: null } }],
      [projectSchema, { ...PROJECT, content: null, trashed: null, targetDate: null, lead: null, creator: null }],
      [issueIdSchema, { id: ISSUE.id, trashed: null }],
      [commentIdSchema, { id: COMMENT.id, user: null, externalUser: null, botActor: null, issue: { trashed: null } }]
    ]

    expect(bare.map(([schema, node]) => schema.parse(node))).toEqual(bare.map(([, node]) => node))
  })

  test("refuses an issue whose identifier is no text, a comment on no issue and a person with no name", () => {
    expect(misfitAt(issueSchema, { ...ISSUE, identifier: 14 })).toBe("identifier")
    expect(misfitAt(commentSchema, { ...COMMENT, issueId: null })).toBe("issueId")
    expect(misfitAt(commentSchema, { ...COMMENT, issue: null })).toBe("issue")
    expect(misfitAt(commentIdSchema, { ...COMMENT_ID, issue: null })).toBe("issue")
    expect(misfitAt(userSchema, { ...USER, name: "" })).toBe("name")
  })

  // An object's id, its key and what a change refers to are made of these: empty, each would name nothing.
  test("refuses an empty text where an id or a key is made of it", () => {
    expect(misfitAt(issueSchema, { ...ISSUE, id: "" })).toBe("id")
    expect(misfitAt(issueSchema, { ...ISSUE, identifier: "" })).toBe("identifier")
    expect(misfitAt(issueSchema, { ...ISSUE, previousIdentifiers: ["OPS-14", ""] })).toBe("previousIdentifiers.1")
    expect(misfitAt(historyEntrySchema, { ...ENTRY, toStateId: "" })).toBe("toStateId")
    expect(misfitAt(commentSchema, { ...COMMENT, issueId: "" })).toBe("issueId")
  })

  // An event carries a link or none: one that held a text which is no link would not be stored.
  test("refuses an item whose link is no link", () => {
    const items: [z.ZodType, object][] = [
      [issueSchema, ISSUE],
      [commentSchema, COMMENT],
      [projectSchema, PROJECT],
      [userSchema, USER]
    ]

    expect(items.map(([schema, item]) => misfitAt(schema, { ...item, url: "not a link" }))).toEqual(items.map(() => "url"))
  })

  // An event needs a name to show a person by, and nothing else of what Linear says of one.
  test("takes a person with no nick name and no address", () => {
    const quiet = { ...USER, displayName: "", email: "" }

    expect(userSchema.parse(quiet)).toEqual(quiet)
  })

  test("refuses a list of teams that is empty and says it goes on", () => {
    const ended = { nodes: [], pageInfo: { hasNextPage: false } }
    const begun = { nodes: [{ id: TEAM.id, visibility: TEAM.visibility }], pageInfo: { hasNextPage: true } }

    expect(misfitAt(teamOfStreamSchema, { nodes: [], pageInfo: { hasNextPage: true } })).toBe("pageInfo.hasNextPage")
    expect([ended, begun].map((list) => teamOfStreamSchema.parse(list))).toEqual([ended, begun])
  })

  test("takes a state type and a visibility it does not know", () => {
    const review = { ...IN_REVIEW, type: "review" }
    const secret = { ...TEAM, visibility: "secret" }
    const strange: [z.ZodType, unknown][] = [
      [issueSchema, { ...ISSUE, state: review }],
      [projectSchema, { ...PROJECT, status: review, teams: { nodes: [{ visibility: secret.visibility }], pageInfo: ENDS } }],
      [stateNamesSchema, { workflowStates: { nodes: [review], pageInfo: ENDS } }],
      [teamOfStreamSchema, { nodes: [{ id: secret.id, visibility: secret.visibility }], pageInfo: ENDS }],
      [viewerSchema, { viewer: ADA, teams: { nodes: [secret], pageInfo: GOES_ON } }]
    ]

    expect(strange.map(([schema, value]) => schema.parse(value))).toEqual(strange.map(([, value]) => value))
  })

  test("takes a page with no cursor, and none with an empty one", () => {
    const page = (endCursor: string | null): unknown => ({ nodes: [], pageInfo: { hasNextPage: false, endCursor } })

    expect(pageSchema.parse(page(null))).toEqual(page(null))
    expect(misfitAt(pageSchema, page(""))).toBe("pageInfo.endCursor")
  })

  // An item that does not fit is one failure, and the rest of its page is read: so a page is read without its items.
  test("leaves the items of a page and of a list as they came, to be read one by one", () => {
    const nodes = [ISSUE, { ...ISSUE, identifier: 14 }, 7]

    expect(pageSchema.parse({ nodes, pageInfo: GOES_ON }).nodes).toEqual(nodes)
    expect(listSchema.parse({ nodes, pageInfo: ENDS }).nodes).toEqual(nodes)
  })
})
