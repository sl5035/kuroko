import { z } from "zod"
import { personRef, type EventKind } from "../contract"
import { StreamGoneError } from "../errors"
import { isSkippedComment, issueObjectId, SOURCE } from "./mapping"
import { QUERIES, type LinearQuery } from "./queries"
import {
  changedSchema,
  commentIdSchema,
  issueIdSchema,
  listSchema,
  organizationSchema,
  pageInfoSchema,
  pageSchema,
  teamOfStreamSchema
} from "./schemas"

/** The name of the one stream that is no team's: the people of the workspace. */
export const PEOPLE = "people"

/** One page of a stream's items as Linear sent them, and where the list goes on. */
export interface Page {
  nodes: unknown[]
  pageInfo: { hasNextPage: boolean; endCursor: string | null }
}

/** What a read's first request answers, whichever kind asked. */
export interface FirstReply {
  workspaceCreatedAt: string
  /** The stream's team as the key sees it now: undefined for one it no longer shows, null for the people, who have none. */
  team: { id: string; visibility: string } | null | undefined
  /** Whether anything was changed: the reply holds an item, or holds none and says its list goes on. */
  changed: boolean
}

/** One page of a listing: each node's id, and whether the stream stores the item. */
export interface IdsPage {
  nodes: { id: string; listed: boolean }[]
  pageInfo: { hasNextPage: boolean; endCursor: string | null }
}

/** What a query by ids answers. */
export interface ByIds {
  team: { id: string; visibility: string } | null | undefined
  nodes: unknown[]
  /** Whether the list says it goes on: an item it did not return is then not known to be gone. */
  more: boolean
}

/** What one kind of stream holds, the queries it is read by, and how each query's data is read. */
export interface StreamKind {
  kind: EventKind
  /** What an object's id begins with, before Linear's own id. */
  prefix: string
  /** The member of a query's data the stream's items are under. */
  field: "issues" | "comments" | "projects" | "users"
  /** Asks whether anything was changed since a time. */
  changed: LinearQuery
  changedData: z.ZodType<FirstReply>
  /** One page of a slice. */
  page: LinearQuery
  pageData: z.ZodType<Page>
  /** One page of ids; null for a kind nothing lists. */
  ids: LinearQuery | null
  idsData: z.ZodType<IdsPage> | null
  byIds: LinearQuery
  byIdsData: z.ZodType<ByIds>
}

/** One stream of an account: its kind, and the team it reads. */
export interface Scope {
  stream: StreamKind
  /** Null for the people, who are the workspace's. */
  team: string | null
}

// A page of a listing of issues, and of projects: each node says its id and whether it is in the trash.
const trashableIdsSchema = z.object({ nodes: z.array(issueIdSchema), pageInfo: pageInfoSchema })

// Each reader is written out for its kind: read by a computed key, a query's data would lose its type.
const ISSUES: StreamKind = {
  kind: "issue",
  prefix: issueObjectId(""),
  field: "issues",
  changed: QUERIES.IssueChanged,
  changedData: z
    .object({ organization: organizationSchema, teams: teamOfStreamSchema, issues: changedSchema })
    .transform(({ organization, teams, issues }) => firstReply(organization, teams.nodes[0], issues)),
  page: QUERIES.Issues,
  pageData: z.object({ issues: pageSchema }).transform(({ issues }) => issues),
  ids: QUERIES.IssueIds,
  idsData: z.object({ issues: trashableIdsSchema }).transform(({ issues }) => untrashed(issues)),
  byIds: QUERIES.IssuesByIds,
  byIdsData: z
    .object({ teams: teamOfStreamSchema, issues: listSchema })
    .transform(({ teams, issues }) => replyByIds(teams.nodes[0], issues))
}

const COMMENTS: StreamKind = {
  kind: "comment",
  prefix: "comment:",
  field: "comments",
  changed: QUERIES.CommentChanged,
  changedData: z
    .object({ organization: organizationSchema, teams: teamOfStreamSchema, comments: changedSchema })
    .transform(({ organization, teams, comments }) => firstReply(organization, teams.nodes[0], comments)),
  page: QUERIES.Comments,
  pageData: z.object({ comments: pageSchema }).transform(({ comments }) => comments),
  ids: QUERIES.CommentIds,
  // A bot's comment and a comment on an issue that is in the trash are left unread, so neither is an object of the stream.
  idsData: z
    .object({ comments: z.object({ nodes: z.array(commentIdSchema), pageInfo: pageInfoSchema }) })
    .transform(({ comments: { nodes, pageInfo } }) => ({
      nodes: nodes.map((node) => ({ id: node.id, listed: !isSkippedComment(node) })),
      pageInfo
    })),
  byIds: QUERIES.CommentsByIds,
  byIdsData: z
    .object({ teams: teamOfStreamSchema, comments: listSchema })
    .transform(({ teams, comments }) => replyByIds(teams.nodes[0], comments))
}

const PROJECTS: StreamKind = {
  kind: "document",
  prefix: "project:",
  field: "projects",
  changed: QUERIES.ProjectChanged,
  changedData: z
    .object({ organization: organizationSchema, teams: teamOfStreamSchema, projects: changedSchema })
    .transform(({ organization, teams, projects }) => firstReply(organization, teams.nodes[0], projects)),
  page: QUERIES.Projects,
  pageData: z.object({ projects: pageSchema }).transform(({ projects }) => projects),
  ids: QUERIES.ProjectIds,
  idsData: z.object({ projects: trashableIdsSchema }).transform(({ projects }) => untrashed(projects)),
  byIds: QUERIES.ProjectsByIds,
  byIdsData: z
    .object({ teams: teamOfStreamSchema, projects: listSchema })
    .transform(({ teams, projects }) => replyByIds(teams.nodes[0], projects))
}

// The people are the workspace's: their queries ask for no team, and nothing lists them.
const USERS: StreamKind = {
  kind: "person",
  prefix: personRef(SOURCE, ""),
  field: "users",
  changed: QUERIES.UserChanged,
  changedData: z
    .object({ organization: organizationSchema, users: changedSchema })
    .transform(({ organization, users }) => firstReply(organization, null, users)),
  page: QUERIES.Users,
  pageData: z.object({ users: pageSchema }).transform(({ users }) => users),
  ids: null,
  idsData: null,
  byIds: QUERIES.UsersByIds,
  byIdsData: z.object({ users: listSchema }).transform(({ users }) => replyByIds(null, users))
}

// The kinds of stream a team has, by the word such a stream's name begins with, in the order an account's streams are named.
const TEAM_KINDS: ReadonlyMap<string, StreamKind> = new Map([
  ["issues", ISSUES],
  ["comments", COMMENTS],
  ["projects", PROJECTS]
])

/** The streams an account reads: its workspace's people and three for each team chosen; none while no team is chosen. */
export function streamsOf(teams: readonly string[]): string[] {
  return [...scopesOf(teams).keys()]
}

/** What a stream reads, by its name; StreamGoneError for a name that is none of the account's streams. */
export function scopeOf(stream: string, teams: readonly string[]): Scope {
  const scope = scopesOf(teams).get(stream)
  if (scope === undefined) throw new StreamGoneError()
  return scope
}

/**
 * Every stream of an account by its name, in the order they are named in. A name is looked up whole and in a map: taken
 * apart and looked up in a plain record, a name such as `constructor:<team>` would find what every object answers to.
 */
function scopesOf(teams: readonly string[]): Map<string, Scope> {
  const scopes = new Map<string, Scope>()
  // Until a team is chosen nothing is read, the workspace's people included: what an account reads is its user's to choose.
  if (teams.length === 0) return scopes
  scopes.set(PEOPLE, { stream: USERS, team: null })
  for (const team of teams) {
    for (const [word, stream] of TEAM_KINDS) scopes.set(`${word}:${team}`, { stream, team })
  }
  return scopes
}

/** What a read's first request says, whichever list it asked: a list that holds no item and says it goes on counts as changed. */
function firstReply(
  organization: z.output<typeof organizationSchema>,
  team: FirstReply["team"],
  list: z.output<typeof changedSchema>
): FirstReply {
  return { workspaceCreatedAt: organization.createdAt, team, changed: list.nodes.length > 0 || list.pageInfo.hasNextPage }
}

/** A page of a listing of issues or of projects: one that is in the trash is deleted, and no object its stream stores. */
function untrashed({ nodes, pageInfo }: z.output<typeof trashableIdsSchema>): IdsPage {
  return { nodes: nodes.map(({ id, trashed }) => ({ id, listed: trashed !== true })), pageInfo }
}

/** What a query by ids says, whichever list it asked. */
function replyByIds(team: ByIds["team"], list: z.output<typeof listSchema>): ByIds {
  return { team, nodes: list.nodes, more: list.pageInfo.hasNextPage }
}
