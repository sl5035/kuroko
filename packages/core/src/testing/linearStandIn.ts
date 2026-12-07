import { z } from "zod"
import { HISTORY_MORE_SIZE, HISTORY_SIZE, LISTING_SIZE, PROJECT_TEAMS_SIZE, QUERIES } from "../connectors/linear/queries"
import type { CommentNode, commentIdSchema, issueIdSchema, IssueNode, ProjectNode, UserNode } from "../connectors/linear/schemas"
import { LINEAR_WORKSPACE, type LinearWorkspaceComment, type LinearWorkspaceIssue } from "./linearWorkspace"

// Linear as the connector meets it, with no server behind it: a request's body in, a reply out. It knows the connector's own
// queries by their whole texts and no other, so it parses no GraphQL: nothing under `src/` may import the library that could.

/** Which state of the made-up workspace is answered from: as a sync finds it, or after the removals only asking shows. */
export type LinearMoment = "before" | "after"

/** What the stand-in answers one request with. */
export interface LinearStandInReply {
  status: number
  headers: Record<string, string>
  body: string
}

/** What an item of any kind says of itself that a list is filtered, ordered and paged by. */
interface Dated {
  id: string
  createdAt: string
  updatedAt: string
}

/** A page of a list that is read page by page. */
interface Page<Item> {
  nodes: Item[]
  pageInfo: { hasNextPage: boolean; endCursor: string | null }
}

/** The issues and the comments as a moment finds them: nothing else of the workspace is another thing afterwards. */
interface Standing {
  issues: readonly LinearWorkspaceIssue[]
  comments: readonly LinearWorkspaceComment[]
}

/** One kind of item the connector reads. */
interface Kind<Node extends Dated = Dated> {
  /** The member of a query's data that the kind's items are under. */
  field: "issues" | "comments" | "projects" | "users"
  /** Every item of the kind in the team a request's variables name, each as the kind's fragment asks for one. */
  nodes(standing: Standing, variables: unknown): Node[]
  /** What the kind's first request and its query by ids ask for beside the items: the team, and nothing for the people. */
  beside(variables: unknown): object
}

/** A query's answer: the data of its reply, from a request's variables and the workspace as it stands. */
type Answer = (variables: unknown, standing: Standing) => object

/** Thrown for a request that is not the connector's own: a text that is none of its queries, variables that are not that query's. */
class RefusedRequestError extends Error {}

/** The moment the stand-in's replies are sent at: after everything the workspace holds. */
const SENT_AT = Date.parse("2026-10-10T10:00:00.000Z")
const HOUR_MS = 3_600_000
/**
 * What every reply says of Linear's two budgets: nearly all of each is left, so that no read is held back, and each is whole
 * again an hour after the reply, in milliseconds. No reply says what its query cost: nothing here can count that.
 */
const BUDGETS = {
  "content-type": "application/json",
  "x-ratelimit-requests-limit": "2500",
  "x-ratelimit-requests-remaining": "2480",
  "x-ratelimit-requests-reset": String(SENT_AT + HOUR_MS),
  "x-ratelimit-complexity-limit": "3000000",
  "x-ratelimit-complexity-remaining": "2900000",
  "x-ratelimit-complexity-reset": String(SENT_AT + HOUR_MS)
}
// A reading by id is timed by Linear's clock and never by this Mac's, so the replies to these four say when they were sent.
const BY_ID: ReadonlySet<string> = new Set<keyof typeof QUERIES>(["IssuesByIds", "CommentsByIds", "ProjectsByIds", "UsersByIds"])
// How Linear was seen to refuse a query that its schema does not take: with a 400, and these two words in its first error.
const REFUSAL = {
  errors: [
    {
      message: "This is none of the connector's queries to the letter, with the variables it declares and a cursor its list gave.",
      extensions: { code: "GRAPHQL_VALIDATION_FAILED", type: "graphql error" }
    }
  ]
}

// What every request of the connector holds: a query's whole text, and its variables.
const requestSchema = z.object({ query: z.string(), variables: z.record(z.string(), z.unknown()) })
// A time as a request names one, read as the moment it is: two texts can name the same one.
const momentSchema = z.iso.datetime({ offset: true }).transform((text) => Date.parse(text))
// Linear's schema says of how many items a list is asked for: "Between 1 and 250".
const firstSchema = z.int().min(1).max(250)
// Null asks for a list's first page.
const afterSchema = z.string().nullable()
const teamSchema = z.object({ team: z.string() })
const changedSchema = z.object({ from: momentSchema })
const sliceSchema = z.object({ from: momentSchema, to: momentSchema, first: firstSchema, after: afterSchema })
const listingSchema = z.object({ since: momentSchema, first: firstSchema, after: afterSchema })
const byIdsSchema = z.object({ ids: z.array(z.string()), first: firstSchema })
const viewerSchema = z.object({ after: afterSchema })
const historySchema = z.object({ id: z.string(), after: z.string() })

const ISSUES: Kind<IssueNode> = { field: "issues", nodes: issuesOf, beside: teamAsked }
const COMMENTS: Kind<CommentNode> = { field: "comments", nodes: commentsOf, beside: teamAsked }
const PROJECTS: Kind<ProjectNode> = { field: "projects", nodes: projectsOf, beside: teamAsked }
// The people are the workspace's: their queries name no team, and nothing lists them.
const PEOPLE: Kind<UserNode> = { field: "users", nodes: () => [...LINEAR_WORKSPACE.users], beside: () => ({}) }

const ANSWERS: Readonly<Record<keyof typeof QUERIES, Answer>> = {
  Viewer: viewer,
  IssueChanged: changed(ISSUES),
  CommentChanged: changed(COMMENTS),
  ProjectChanged: changed(PROJECTS),
  UserChanged: changed(PEOPLE),
  Issues: slice(ISSUES),
  Comments: slice(COMMENTS),
  Projects: slice(PROJECTS),
  Users: slice(PEOPLE),
  IssueHistory: furtherHistory,
  UserNames: userNames,
  StateNames: stateNames,
  IssueIds: listing(ISSUES, trashable),
  CommentIds: listing(COMMENTS, marked),
  ProjectIds: listing(PROJECTS, trashable),
  IssuesByIds: byIds(ISSUES),
  CommentsByIds: byIds(COMMENTS),
  ProjectsByIds: byIds(PROJECTS),
  UsersByIds: byIds(PEOPLE)
}

/** Answers one request to Linear's GraphQL address from the made-up workspace, by the query's name. */
export function answerLinear(body: string, moment: LinearMoment): LinearStandInReply {
  try {
    const { query, variables } = read(requestSchema, jsonOf(body))
    const asked = Object.values(QUERIES).find(({ text }) => text === query)
    if (asked === undefined) throw new RefusedRequestError()
    const data = ANSWERS[asked.name](variables, standingAt(moment))
    // One member beside the data that no query asks for and nothing reads: a reply of Linear's may grow.
    const said = asked.name === "Viewer" ? { data, extensions: { region: "made-up" } } : { data }
    const dated: Record<string, string> = BY_ID.has(asked.name) ? { date: new Date(SENT_AT).toUTCString() } : {}
    return { status: 200, headers: { ...BUDGETS, ...dated }, body: JSON.stringify(said) }
  } catch (err) {
    if (!(err instanceof RefusedRequestError)) throw err
    return { status: 400, headers: { ...BUDGETS }, body: JSON.stringify(REFUSAL) }
  }
}

/** A body as JSON, or undefined, which no JSON text gives, for a body that is not JSON. */
function jsonOf(body: string): unknown {
  try {
    return JSON.parse(body)
  } catch {
    // The parser's message quotes the body, so it is dropped: what is undefined then fits no schema and is refused.
    return undefined
  }
}

/** A part of a request as its schema reads it; RefusedRequestError for one that does not fit. */
function read<T>(schema: z.ZodType<T>, part: unknown): T {
  const result = schema.safeParse(part)
  if (!result.success) throw new RefusedRequestError()
  return result.data
}

/** The issues and the comments at a moment. Afterwards one issue is in the trash, one is another team's, and one comment is gone. */
function standingAt(moment: LinearMoment): Standing {
  const { issues, comments } = LINEAR_WORKSPACE
  if (moment === "before") return { issues, comments }
  return { issues: issues.map(afterwards), comments: comments.filter(({ after }) => after === undefined) }
}

/** An issue as asking finds it afterwards: in the team it moved to, or in the trash since the moment that then changed it last. */
function afterwards(issue: LinearWorkspaceIssue): LinearWorkspaceIssue {
  const { node, after } = issue
  if (after === undefined) return issue
  if ("movedTo" in after) return { ...issue, team: after.movedTo }
  return { ...issue, node: { ...node, trashed: true, updatedAt: after.trashedAt } }
}

/** A team's issues, each with the first page of its history: as long as the workspace cuts it, or as long as an issue's query asks. */
function issuesOf({ issues }: Standing, variables: unknown): IssueNode[] {
  const { team } = read(teamSchema, variables)
  return issues
    .filter((issue) => issue.team === team)
    .map(({ node, history, firstPage = HISTORY_SIZE }) => ({ ...node, history: paged(history, firstPage, null) }))
}

/** The comments on a team's issues. Each says of its issue what the issue says of itself at this moment: whether it is in the trash. */
function commentsOf({ issues, comments }: Standing, variables: unknown): CommentNode[] {
  const { team } = read(teamSchema, variables)
  return comments.flatMap(({ node: { user, externalUser, botActor, ...own } }) => {
    const issue = issues.find(({ node }) => node.id === own.issueId)
    return issue?.team === team ? [{ ...own, issue: { trashed: issue.node.trashed }, user, externalUser, botActor }] : []
  })
}

/** The projects a team is one of the teams of, each with how visible every team of it is. */
function projectsOf(_standing: Standing, variables: unknown): ProjectNode[] {
  const { team } = read(teamSchema, variables)
  return LINEAR_WORKSPACE.projects
    .filter(({ teams }) => teams.includes(team))
    .map(({ node, teams }) => {
      const visibilities = LINEAR_WORKSPACE.teams.filter(({ id }) => teams.includes(id)).map(({ visibility }) => ({ visibility }))
      return { ...node, teams: listed(visibilities, PROJECT_TEAMS_SIZE) }
    })
}

/** The team a request names, as the key sees it: a list of none, and no error, for a team the workspace does not hold. */
function teamAsked(variables: unknown): object {
  const { team } = read(teamSchema, variables)
  const shown = LINEAR_WORKSPACE.teams.filter(({ id }) => id === team).map(({ id, visibility }) => ({ id, visibility }))
  return { teams: listed(shown, 1) }
}

/** Answers `Viewer`: who the key acts as, and a page of the teams it shows. */
function viewer(variables: unknown): object {
  const { after } = read(viewerSchema, variables)
  return { viewer: LINEAR_WORKSPACE.viewer, teams: paged(LINEAR_WORKSPACE.teams, LISTING_SIZE, after) }
}

/** Answers a read's first request for a kind: one item that was changed at or after a moment, and whether another was. */
function changed(kind: Kind): Answer {
  return (variables, standing) => {
    const { from } = read(changedSchema, variables)
    const since = newestFirst(kind.nodes(standing, variables)).filter(({ updatedAt }) => Date.parse(updatedAt) >= from)
    const ids = since.map(({ id }) => ({ id }))
    return { organization: { createdAt: LINEAR_WORKSPACE.createdAt }, ...kind.beside(variables), [kind.field]: listed(ids, 1) }
  }
}

/** Answers a page of a slice for a kind: the items last changed at or after its start and before its end. */
function slice(kind: Kind): Answer {
  return (variables, standing) => {
    const { from, to, first, after } = read(sliceSchema, variables)
    const within = kind.nodes(standing, variables).filter(({ updatedAt }) => Date.parse(updatedAt) >= from && Date.parse(updatedAt) < to)
    return { [kind.field]: paged(newestFirst(within, "updatedAt"), first, after) }
  }
}

/** Answers a page of a listing for a kind: of each item, what `named` tells of it. */
function listing<Node extends Dated>(kind: Kind<Node>, named: (node: Node) => { id: string }): Answer {
  return (variables, standing) => {
    const { since, first, after } = read(listingSchema, variables)
    const held = newestFirst(kind.nodes(standing, variables)).filter(({ updatedAt }) => Date.parse(updatedAt) >= since)
    return { [kind.field]: paged(held.map(named), first, after) }
  }
}

/** Answers a query by ids for a kind: those of the items asked for that the team holds. */
function byIds(kind: Kind): Answer {
  return (variables, standing) => {
    const { ids, first } = read(byIdsSchema, variables)
    const found = newestFirst(kind.nodes(standing, variables)).filter(({ id }) => ids.includes(id))
    return { ...kind.beside(variables), [kind.field]: listed(found, first) }
  }
}

/** Answers `IssueHistory`: the entries after a cursor, in a list of the one issue, which is empty for an issue that is gone. */
function furtherHistory(variables: unknown, { issues }: Standing): object {
  const { id, after } = read(historySchema, variables)
  const nodes = issues
    .filter(({ node }) => node.id === id)
    .map(({ history }) => ({ id, history: paged(history, HISTORY_MORE_SIZE, after) }))
  return { issues: { nodes } }
}

/** Answers `UserNames`: the names of the people asked for. */
function userNames(variables: unknown): object {
  const { ids, first } = read(byIdsSchema, variables)
  const names = newestFirst(LINEAR_WORKSPACE.users).flatMap(({ id, name }) => (ids.includes(id) ? [{ id, name }] : []))
  return { users: listed(names, first) }
}

/** Answers `StateNames`: the states asked for, of those an issue can be in. */
function stateNames(variables: unknown): object {
  const { ids, first } = read(byIdsSchema, variables)
  const states = LINEAR_WORKSPACE.states.filter(({ id }) => ids.includes(id))
  return { workflowStates: listed(states, first) }
}

/** What a listing asks of an issue, and of a project. */
function trashable({ id, trashed }: z.output<typeof issueIdSchema>): z.output<typeof issueIdSchema> {
  return { id, trashed }
}

/** What a listing asks of a comment: what says whether it is a bot's, and whether its issue is in the trash. */
function marked({ id, user, externalUser, botActor, issue }: CommentNode): z.output<typeof commentIdSchema> {
  return { id, user: user && { app: user.app }, externalUser: externalUser && { id: externalUser.id }, botActor, issue }
}

/** Linear lists the newest first: by when each item was made, unless a query asks for the order of their last changes. */
function newestFirst<Node extends Dated>(nodes: readonly Node[], by: "createdAt" | "updatedAt" = "createdAt"): Node[] {
  return nodes.toSorted((one, other) => Date.parse(other[by]) - Date.parse(one[by]))
}

/** A cursor as a page gives one: a made-up text that names the last item of the page. */
function cursorOf(id: string): string {
  return `cursor-of-${id}`
}

/** A page of a list: the items after the one that `after` names, as many as `first` at most, and whether any remain after them. */
function paged<Item extends { id: string }>(items: readonly Item[], first: number, after: string | null): Page<Item> {
  const start = after === null ? 0 : items.findIndex(({ id }) => cursorOf(id) === after) + 1
  // Nobody has seen what Linear makes of a cursor that its list did not give, so none is followed here.
  if (after !== null && start === 0) throw new RefusedRequestError()
  const nodes = items.slice(start, start + first)
  const last = nodes.at(-1)
  return { nodes, pageInfo: { hasNextPage: start + first < items.length, endCursor: last === undefined ? null : cursorOf(last.id) } }
}

/** A list that is read in one request: its first items, and whether any remain after them. */
function listed<Item>(items: readonly Item[], first: number): { nodes: Item[]; pageInfo: { hasNextPage: boolean } } {
  return { nodes: items.slice(0, first), pageInfo: { hasNextPage: items.length > first } }
}
