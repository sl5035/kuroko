import {
  getNamedType,
  isEnumType,
  isObjectType,
  Kind,
  NoDeprecatedCustomRule,
  parse,
  specifiedRules,
  TypeInfo,
  validate,
  visit,
  visitWithTypeInfo,
  type FieldNode,
  type GraphQLObjectType,
  type SelectionSetNode,
  type ValidationRule
} from "graphql"
import { describe, expect, test } from "vitest"
import {
  HISTORY_MORE_SIZE,
  HISTORY_SIZE,
  LISTING_SIZE,
  PAGE_SIZE,
  PROJECT_TEAMS_SIZE,
  QUERIES,
  QUERY_CEILING,
  type LinearQuery
} from "../../../src/connectors/linear/queries"
import { SCHEMA } from "./support"

// What a field of an enum type counts, in tenths of a point: a property's tenth by Linear's documented rule, and the
// whole point its server was once seen to count for one.
const ENUM_AS_DOCUMENTED = 1
const ENUM_AS_SEEN = 10
// The page Linear counts for a list that is asked for with none.
const DEFAULT_PAGE = 50
// The three listings and the two queries of names are sent a page of ids at most; every other query a page of changes.
const LISTED: ReadonlySet<string> = new Set(["UserNames", "StateNames", "IssueIds", "CommentIds", "ProjectIds"])
// What each query costs at its largest page: by Linear's documented rule, and with a field of an enum type as a whole point.
const COSTS: Readonly<Record<string, readonly [number, number]>> = {
  Viewer: [353, 578],
  IssueChanged: [6, 7],
  CommentChanged: [6, 7],
  ProjectChanged: [6, 7],
  UserChanged: [4, 4],
  Issues: [2_982, 2_982],
  Comments: [322, 322],
  Projects: [887, 1_382],
  Users: [92, 92],
  IssueHistory: [213, 213],
  UserNames: [302, 302],
  StateNames: [327, 327],
  IssueIds: [302, 302],
  CommentIds: [1_377, 1_377],
  ProjectIds: [302, 302],
  IssuesByIds: [2_984, 2_985],
  CommentsByIds: [324, 325],
  ProjectsByIds: [889, 1_385],
  UsersByIds: [92, 92]
}
// Every field a query asks with arguments, set down here by hand: the recorded responses are written from the queries' own
// texts and answered by a query's name, so the tests on them pass whatever a list is filtered or ordered by.
const ARGUMENTS: Readonly<Record<string, readonly string[]>> = {
  Viewer: ["teams(first: 250, after: $after)"],
  IssueChanged: [
    "teams(first: 1, includeArchived: true, filter: { id: { eq: $team } })",
    "issues(first: 1, includeArchived: true, filter: { team: { id: { eq: $team } }, updatedAt: { gte: $from } })"
  ],
  CommentChanged: [
    "teams(first: 1, includeArchived: true, filter: { id: { eq: $team } })",
    "comments(first: 1, includeArchived: true, filter: { issue: { team: { id: { eq: $team } } }, updatedAt: { gte: $from } })"
  ],
  ProjectChanged: [
    "teams(first: 1, includeArchived: true, filter: { id: { eq: $team } })",
    "projects(first: 1, includeArchived: true, filter: { accessibleTeams: { some: { id: { eq: $team } } }, updatedAt: { gte: $from } })"
  ],
  UserChanged: ["users(first: 1, includeArchived: true, includeDisabled: true, filter: { updatedAt: { gte: $from } })"],
  Issues: [
    "issues(first: $first, after: $after, includeArchived: true, orderBy: updatedAt, filter: { team: { id: { eq: $team } }, updatedAt: { gte: $from, lt: $to } })",
    "history(first: 25, includeArchived: true, orderBy: createdAt)"
  ],
  Comments: [
    "comments(first: $first, after: $after, includeArchived: true, orderBy: updatedAt, filter: { issue: { team: { id: { eq: $team } } }, updatedAt: { gte: $from, lt: $to } })"
  ],
  Projects: [
    "projects(first: $first, after: $after, includeArchived: true, orderBy: updatedAt, filter: { accessibleTeams: { some: { id: { eq: $team } } }, updatedAt: { gte: $from, lt: $to } })",
    "teams(first: 10, includeArchived: true)"
  ],
  Users: [
    "users(first: $first, after: $after, includeArchived: true, includeDisabled: true, orderBy: updatedAt, filter: { updatedAt: { gte: $from, lt: $to } })"
  ],
  IssueHistory: [
    "issues(first: 1, includeArchived: true, filter: { id: { eq: $id } })",
    "history(first: 100, after: $after, includeArchived: true, orderBy: createdAt)"
  ],
  UserNames: ["users(first: $first, includeArchived: true, includeDisabled: true, filter: { id: { in: $ids } })"],
  StateNames: ["workflowStates(first: $first, includeArchived: true, filter: { id: { in: $ids } })"],
  IssueIds: ["issues(first: $first, after: $after, includeArchived: true, orderBy: createdAt, filter: { team: { id: { eq: $team } } })"],
  CommentIds: [
    "comments(first: $first, after: $after, includeArchived: true, orderBy: createdAt, filter: { issue: { team: { id: { eq: $team } } } })"
  ],
  ProjectIds: [
    "projects(first: $first, after: $after, includeArchived: true, orderBy: createdAt, filter: { accessibleTeams: { some: { id: { eq: $team } } } })"
  ],
  IssuesByIds: [
    "teams(first: 1, includeArchived: true, filter: { id: { eq: $team } })",
    "issues(first: $first, includeArchived: true, filter: { id: { in: $ids }, team: { id: { eq: $team } } })",
    "history(first: 25, includeArchived: true, orderBy: createdAt)"
  ],
  CommentsByIds: [
    "teams(first: 1, includeArchived: true, filter: { id: { eq: $team } })",
    "comments(first: $first, includeArchived: true, filter: { id: { in: $ids }, issue: { team: { id: { eq: $team } } } })"
  ],
  ProjectsByIds: [
    "teams(first: 1, includeArchived: true, filter: { id: { eq: $team } })",
    "projects(first: $first, includeArchived: true, filter: { id: { in: $ids }, accessibleTeams: { some: { id: { eq: $team } } } })",
    "teams(first: 10, includeArchived: true)"
  ],
  UsersByIds: ["users(first: $first, includeArchived: true, includeDisabled: true, filter: { id: { in: $ids } })"]
}

/** What Linear's schema refuses of a query, each refusal in the library's words; a deprecated field is one unless `rules` leave it out. */
function refusals(text: string, rules: readonly ValidationRule[] = [...specifiedRules, NoDeprecatedCustomRule]): string[] {
  return validate(SCHEMA, parse(text), rules).map((error) => error.message)
}

/** How many items a list is asked for: the number its `first` or `last` names, `first` where a variable holds it, or Linear's own page. */
function pageOf(list: FieldNode, first: number): number {
  const asked = list.arguments?.find((argument) => /^(first|last)$/.test(argument.name.value))?.value
  if (asked === undefined) return DEFAULT_PAGE
  return asked.kind === Kind.INT ? Number(asked.value) : first
}

/**
 * What Linear's documented rule counts for a query, in points: 0.1 a property, 1 an object, a list its children times its
 * page, and the sum rounded up. `first` is the page a variable asks for, and `enumTenths` what a field of an enum type counts.
 */
function pointsOf(text: string, first: number, enumTenths: number): number {
  const document = parse(text)
  const fragments = new Map(
    document.definitions.flatMap((one) => (one.kind === Kind.FRAGMENT_DEFINITION ? [[one.name.value, one.selectionSet] as const] : []))
  )
  // In whole tenths: 0.1 added up in floats can land a hair above a whole number, which rounding up makes a point more.
  // `page` is how many items the list holds whose selections these are: all of them but its `pageInfo` are counted so many times.
  const tenths = (selections: SelectionSetNode, parent: GraphQLObjectType, page: number): number => {
    let total = 0
    for (const selection of selections.selections) {
      if (selection.kind !== Kind.FIELD) {
        const fragment = selection.kind === Kind.FRAGMENT_SPREAD ? fragments.get(selection.name.value) : undefined
        if (fragment === undefined) throw new Error(`the rule cannot follow the ${selection.kind} under ${parent.name}`)
        total += tenths(fragment, parent, page)
        continue
      }
      const type = getNamedType(parent.getFields()[selection.name.value]?.type)
      if (selection.selectionSet === undefined) total += isEnumType(type) ? enumTenths : 1
      else if (!isObjectType(type)) throw new Error(`${parent.name}.${selection.name.value} is asked for fields and is no object`)
      else if (type.name.endsWith("Connection")) total += tenths(selection.selectionSet, type, pageOf(selection, first))
      else total += (selection.name.value === "pageInfo" ? 1 : page) * (10 + tenths(selection.selectionSet, type, 1))
    }
    return total
  }
  const operation = document.definitions.find((one) => one.kind === Kind.OPERATION_DEFINITION)
  const root = SCHEMA.getQueryType()
  if (operation === undefined || !isObjectType(root)) throw new Error("the text holds no operation, or the schema no query type")
  return Math.ceil(tenths(operation.selectionSet, root, 1) / 10)
}

interface AskedList {
  /** The query and the list's field, as `Issues.history`. */
  name: string
  /** Whether archived items are asked for too. */
  archived: boolean
  /** Whether the list's `pageInfo` is asked for. */
  paged: boolean
}

/** Every list a query asks for, those nested in another list and those of its fragments among them. */
function listsOf({ name, text }: LinearQuery): AskedList[] {
  const types = new TypeInfo(SCHEMA)
  const lists: AskedList[] = []
  const visitor = visitWithTypeInfo(types, {
    Field(field) {
      if (!getNamedType(types.getType())?.name.endsWith("Connection")) return
      const archived = field.arguments?.find((argument) => argument.name.value === "includeArchived")?.value
      const asked = field.selectionSet?.selections ?? []
      lists.push({
        name: `${name}.${field.name.value}`,
        archived: archived?.kind === Kind.BOOLEAN && archived.value,
        paged: asked.some((selection) => selection.kind === Kind.FIELD && selection.name.value === "pageInfo")
      })
    }
  })
  visit(parse(text), visitor)
  return lists
}

/** The fields a query asks of Linear's type `Issue`, wherever an issue stands in it, those of its fragments among them. */
function askedOfIssue({ text }: LinearQuery): string[] {
  const types = new TypeInfo(SCHEMA)
  const asked: string[] = []
  const visitor = visitWithTypeInfo(types, {
    Field(field) {
      if (types.getParentType()?.name === "Issue") asked.push(field.name.value)
    }
  })
  visit(parse(text), visitor)
  return asked
}

/** Every field a query asks with arguments, those of its fragments among them, each as the text writes it. */
function argumentsOf({ text }: LinearQuery): string[] {
  const written: string[] = []
  visit(parse(text), {
    Field(field) {
      const told = (field.arguments ?? []).map(({ loc }) => loc?.source.body.slice(loc.start, loc.end))
      if (told.length > 0) written.push(`${field.name.value}(${told.join(", ")})`)
    }
  })
  return written
}

describe("the check against Linear's schema", () => {
  test("refuses a field the schema does not have, and one it has marked deprecated", () => {
    expect(refusals("query Bad { viewer { nope } }")).toHaveLength(1)
    const deprecated = "query Old { teams { nodes { private } } }"
    expect(refusals(deprecated)).toHaveLength(1)
    expect(refusals(deprecated, specifiedRules)).toEqual([])
  })
})

describe("the cost rule", () => {
  // From linear.app/developers/rate-limiting as read on 2026-12-06, which works out 2, 66 and 14. It gives the second as a
  // table and not as a query: the third's, at the page Linear takes when none is asked for.
  test("counts Linear's three worked examples as Linear does", () => {
    const examples = [
      `query WhoAmI { user(id: "me") { name } }`,
      `query MyCreatedIssues { user(id: "me") { createdIssues { nodes { id title createdAt } } } }`,
      `query MyCreatedIssues { user(id: "me") { createdIssues(first: 10) { nodes { id title createdAt } } } }`
    ]
    expect(examples.map((text) => pointsOf(text, PAGE_SIZE, ENUM_AS_DOCUMENTED))).toEqual([2, 66, 14])
  })
})

describe("QUERIES", () => {
  test.each(Object.values(QUERIES))("$name fits Linear's published schema and asks for no deprecated field", ({ text }) => {
    expect(refusals(text)).toEqual([])
  })

  test("names every query by the word after `query`, and files it under that name", () => {
    const misnamed = Object.entries(QUERIES).filter(([key, { name, text }]) => key !== name || !text.startsWith(`query ${name}(`))
    expect(misnamed.map(([key]) => key)).toEqual([])
  })

  test("holds no query that writes", () => {
    const writing = Object.values(QUERIES).filter(({ text }) => /mutation/i.test(text))
    expect(writing.map(({ name }) => name)).toEqual([])
  })

  test("costs what Linear's rule counts, at the largest page each is sent with", () => {
    const counted = Object.values(QUERIES).map(({ name, text }) => {
      const first = LISTED.has(name) ? LISTING_SIZE : PAGE_SIZE
      return [name, [pointsOf(text, first, ENUM_AS_DOCUMENTED), pointsOf(text, first, ENUM_AS_SEEN)]] as const
    })
    expect(Object.fromEntries(counted)).toEqual(COSTS)
  })

  test("declares for each query the points of that table's second number", () => {
    const declared = Object.values(QUERIES).map(({ name, points }) => [name, points] as const)
    const second = Object.entries(COSTS).map(([name, [, asSeen]]) => [name, asSeen] as const)
    expect(Object.fromEntries(declared)).toEqual(Object.fromEntries(second))
  })

  test.each(Object.values(QUERIES))("$name costs no more than the ceiling", ({ points }) => {
    expect(points).toBeLessThanOrEqual(QUERY_CEILING)
  })

  test("holds the ceiling at 5,000 points, with the dearest query at 2,985", () => {
    expect(QUERY_CEILING).toBe(5_000)
    const dearest = Object.values(QUERIES).reduce((one, other) => (other.points > one.points ? other : one))
    expect([dearest.name, dearest.points]).toEqual(["IssuesByIds", 2_985])
  })

  test("asks for 50 issues by 25 entries of history, and writes every size from its constant", () => {
    expect({ PAGE_SIZE, HISTORY_SIZE, HISTORY_MORE_SIZE, LISTING_SIZE, PROJECT_TEAMS_SIZE }).toEqual({
      PAGE_SIZE: 50,
      HISTORY_SIZE: 25,
      HISTORY_MORE_SIZE: 100,
      LISTING_SIZE: 250,
      PROJECT_TEAMS_SIZE: 10
    })
    for (const { text } of [QUERIES.Issues, QUERIES.IssuesByIds]) expect(text).toContain("history(first: 25,")
    expect(QUERIES.IssueHistory.text).toContain("history(first: 100,")
    expect(QUERIES.Viewer.text).toContain("teams(first: 250,")
    for (const { text } of [QUERIES.Projects, QUERIES.ProjectsByIds]) expect(text).toContain("teams(first: 10,")
  })

  test("asks every list for archived items too, nested ones included, but the teams a check offers", () => {
    const lists = Object.values(QUERIES).flatMap(listsOf)
    // Five of the thirty are inside another list's items: a walk that stopped at a query's own lists would count 25.
    expect(lists).toHaveLength(30)
    expect(lists.filter((list) => !list.archived).map((list) => list.name)).toEqual(["Viewer.teams"])
  })

  test("asks every list it reads in one request whether it goes on", () => {
    const lists = Object.values(QUERIES).flatMap(listsOf)
    expect(lists.filter((list) => !list.paged).map((list) => list.name)).toEqual(["IssueHistory.issues"])
  })

  // A project's deletion erases the project's own object alone: a copy of its name in an issue would outlast it.
  test("asks no issue for its project", () => {
    const asked = Object.values(QUERIES).map((query) => [query.name, askedOfIssue(query)] as const)
    const ofProjects = asked.flatMap(([name, fields]) =>
      fields.filter((field) => /project/i.test(field)).map((field) => `${name}.${field}`)
    )

    // The walk meets an issue wherever a query asks one for a field: in a list of issues, and under a comment.
    expect(asked.flatMap(([name, fields]) => (fields.length > 0 ? [name] : []))).toEqual([
      "IssueChanged",
      "Issues",
      "Comments",
      "IssueHistory",
      "IssueIds",
      "CommentIds",
      "IssuesByIds",
      "CommentsByIds"
    ])
    expect(ofProjects).toEqual([])
  })

  test("asks each list by the page, the order and the filter that are set down for it by hand, and no other field by anything", () => {
    const written = Object.values(QUERIES).map((query) => [query.name, argumentsOf(query)] as const)
    expect(Object.fromEntries(written)).toEqual(ARGUMENTS)
  })
})
