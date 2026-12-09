import { z } from "zod"
import { KurokoError } from "../../platform/errors"
import type { ItemFailure, SourceEvent, Visibility } from "../contract"
import { SchemaDriftError } from "../errors"
import { readItems, type Misfit } from "../transport"
import type { LinearClient } from "./client"
import {
  commentEvent,
  isSkippedComment,
  issueDeletion,
  issueEvent,
  issueObjectId,
  personEvent,
  projectDeletion,
  projectEvent,
  SOURCE
} from "./mapping"
import { LISTING_SIZE, QUERIES } from "./queries"
import {
  commentIdSchema,
  commentSchema,
  issueSchema,
  moreHistorySchema,
  projectSchema,
  stateNamesSchema,
  trashedProjectSchema,
  trashedSchema,
  userNamesSchema,
  userSchema,
  type HistoryEntry,
  type IssueNode
} from "./schemas"
import type { Scope } from "./streams"

/** The most requests one batch makes, the first request of a read counted with its first batch. */
export const REQUESTS_A_BATCH = 20
// The requests of a batch that are kept for the names its histories hold: one for the people, and one for the states.
const NAME_REQUESTS = 2
const UNKNOWN = "unknown"

// What an item that does not fit still says of itself, to name its failure by: one that is no object, or tells no id, says nothing.
const labelSchema = z.object({ id: z.string().min(1) }).catch({ id: UNKNOWN })

/** The names a read has learnt, kept for the length of one call so that no id is asked for twice. */
export interface KnownNames {
  users: Map<string, string>
  states: Map<string, { name: string; type: string }>
}

export interface ItemsContext {
  client: LinearClient
  scope: Scope
  /** The visibility of the stream's team, which an issue and a comment carry. A project carries its own. */
  visibility: Visibility
  via: SourceEvent["via"]
  names: KnownNames
  /** What the client had sent when the batch began. */
  sentBefore: number
  signal: AbortSignal
}

/** What the items of one reply become. */
interface Read {
  events: SourceEvent[]
  failures: ItemFailure[]
}

/** An issue of a page with its whole history. `entries` is null once the issue is left unread: it is then a failure, and no event. */
interface ReadIssue {
  node: IssueNode
  entries: HistoryEntry[] | null
}

/** Turns the items of one reply into events and failures. Issues may take more requests: the rest of a long history, and names. */
export async function eventsOf(nodes: readonly unknown[], context: ItemsContext): Promise<Read> {
  const { stream, team } = context.scope
  const { visibility, via } = context
  switch (stream.field) {
    case "issues":
      // A scope's type lets any stream be without a team, and an issue's event names the team it was read in.
      if (team === null) throw new KurokoError("a stream of issues has no team: an issue is stored with the team it was read in")
      return issueEvents(nodes, team, context)
    case "comments":
      // A bot's comment and a comment on an issue that is in the trash are left unread: neither an event nor a failure.
      return eventsBy(nodes, commentSchema, context, (node) => (isSkippedComment(node) ? [] : [commentEvent(node, visibility, via)]))
    case "projects":
      return eventsBy(nodes, projectSchema, context, (node) => [projectEvent(node, via)])
    case "users":
      return eventsBy(nodes, userSchema, context, (node) => [personEvent(node, via)])
  }
}

/** Reads each item by its schema: the events of those that fit, and what `unfitOf` makes of those that do not. */
function eventsBy<T>(
  nodes: readonly unknown[],
  schema: z.ZodType<T>,
  context: ItemsContext,
  eventsOfOne: (node: T) => SourceEvent[]
): Read {
  const { items, misfits } = readItems(nodes, schema)
  const unfit = unfitOf(misfits, context)
  return { events: [...unfit.events, ...items.flatMap(eventsOfOne)], failures: unfit.failures }
}

/**
 * What the items that do not fit become. One that says it is gone is heard first, by the few members that say so, so that
 * nothing else of it can keep that from being told. Any other is one failure, named as its event would be.
 */
function unfitOf(misfits: readonly Misfit[], context: ItemsContext): Read {
  const { kind, prefix } = context.scope.stream
  const read: Read = { events: [], failures: [] }
  for (const { item } of misfits) {
    const gone = goneOf(item, context)
    if (gone !== null) read.events.push(...gone)
    else read.failures.push({ source: SOURCE, kind, objectId: `${prefix}${labelSchema.parse(item).id}`, reason: "schema_drift" })
  }
  return read
}

/**
 * What an item says of being gone, whatever else of it fits: the deletion of an issue or a project that is in the trash, and
 * nothing for a comment that is left unread. Null where it says neither.
 */
function goneOf(item: unknown, { scope, visibility, via }: ItemsContext): SourceEvent[] | null {
  switch (scope.stream.field) {
    case "issues": {
      const trashed = trashedSchema.safeParse(item)
      return trashed.success ? [issueDeletion(trashed.data, visibility, via)] : null
    }
    case "projects": {
      const trashed = trashedProjectSchema.safeParse(item)
      return trashed.success ? [projectDeletion(trashed.data, via)] : null
    }
    case "comments": {
      const told = commentIdSchema.safeParse(item)
      return told.success && isSkippedComment(told.data) ? [] : null
    }
    case "users":
      return null
  }
}

/**
 * The issues of a page as events, in three steps: each one's history is read to its end, the ids the histories hold are
 * given names, and each issue becomes its event. One whose history is not whole, or not named whole, is a failure instead.
 */
async function issueEvents(nodes: readonly unknown[], team: string, context: ItemsContext): Promise<Read> {
  const { visibility, via, names } = context
  const { stream } = context.scope
  const { items, misfits } = readItems(nodes, issueSchema)
  const issues: ReadIssue[] = []
  for (const node of items) issues.push({ node, entries: await wholeHistory(node, context) })
  await learnNames(issues, context)
  const { events, failures } = unfitOf(misfits, context)
  for (const { node, entries } of issues) {
    // An event with a history cut short would later give a wrong first value, so there is none: the item is read again by id.
    if (entries === null) failures.push({ source: SOURCE, kind: stream.kind, objectId: issueObjectId(node.id), reason: "history_unread" })
    else events.push(issueEvent(node, entries, { team, visibility, via, names }))
  }
  return { events, failures }
}

/**
 * An issue's whole history: the page that came with it and every further one, asked for while the batch has a request to
 * spare beside those kept for the names. Null where the history could not be read to its end.
 */
async function wholeHistory(node: IssueNode, { client, sentBefore, signal }: ItemsContext): Promise<HistoryEntry[] | null> {
  // A trashed issue becomes a deletion, which takes nothing of a history: none is asked for.
  if (node.trashed === true) return []
  let page = node.history
  const entries = [...page.nodes]
  while (page.pageInfo.hasNextPage) {
    const after = page.pageInfo.endCursor
    if (after === null || client.sent() - sentBefore >= REQUESTS_A_BATCH - NAME_REQUESTS) return null
    const { issues } = await client.ask(QUERIES.IssueHistory, { id: node.id, after }, moreHistorySchema, signal)
    const [found] = issues.nodes
    // An issue that went while its history was read is an empty list and no error: a read by id says what became of it.
    if (found === undefined || found.id !== node.id) return null
    // A cursor that does not move would bring the same entries again.
    if (found.history.pageInfo.endCursor === after) throw new SchemaDriftError("data.issues.nodes.0.history.pageInfo.endCursor")
    page = found.history
    entries.push(...page.nodes)
  }
  return entries
}

/**
 * Learns the names the histories ask for. Every issue first teaches what the page says of it; what is still unknown is asked
 * for by one request for the people and one for the states. An issue whose ids could not all be asked for is left unread.
 */
async function learnNames(issues: ReadIssue[], { client, names, signal }: ItemsContext): Promise<void> {
  for (const { node } of issues) {
    for (const person of [node.assignee, node.creator]) if (person !== null) names.users.set(person.id, person.name)
    names.states.set(node.state.id, { name: node.state.name, type: node.state.type })
  }
  const users = new Set<string>()
  const states = new Set<string>()
  for (const issue of issues) {
    if (issue.entries === null) continue
    const unnamed = unnamedIn(issue.entries, names)
    // One request takes so many ids and no more: an issue whose ids would not all fit asks for none of them.
    if (new Set([...users, ...unnamed.users]).size > LISTING_SIZE || new Set([...states, ...unnamed.states]).size > LISTING_SIZE) {
      issue.entries = null
      continue
    }
    for (const id of unnamed.users) users.add(id)
    for (const id of unnamed.states) states.add(id)
  }
  // An id that a whole list does not return has no name, and the mapping says so. A list that goes on may still hold it.
  if (users.size > 0) {
    const found = (await client.ask(QUERIES.UserNames, { ids: [...users], first: users.size }, userNamesSchema, signal)).users
    for (const { id, name } of found.nodes) names.users.set(id, name)
    if (found.pageInfo.hasNextPage) leaveUnread(issues, (entries) => unnamedIn(entries, names).users.length > 0)
  }
  if (states.size > 0) {
    const found = (await client.ask(QUERIES.StateNames, { ids: [...states], first: states.size }, stateNamesSchema, signal)).workflowStates
    for (const { id, name, type } of found.nodes) names.states.set(id, { name, type })
    if (found.pageInfo.hasNextPage) leaveUnread(issues, (entries) => unnamedIn(entries, names).states.length > 0)
  }
}

/** Leaves unread every issue whose history `lacks` a name. */
function leaveUnread(issues: ReadIssue[], lacks: (entries: readonly HistoryEntry[]) => boolean): void {
  for (const issue of issues) if (issue.entries !== null && lacks(issue.entries)) issue.entries = null
}

/** The ids a history holds that no name is known for: of the people it was assigned from and to, and of the states it moved between. */
function unnamedIn(entries: readonly HistoryEntry[], names: KnownNames): { users: string[]; states: string[] } {
  const users = entries.flatMap((entry) => [entry.fromAssigneeId, entry.toAssigneeId])
  const states = entries.flatMap((entry) => [entry.fromStateId, entry.toStateId])
  return {
    users: users.flatMap((id) => (id === null || names.users.has(id) ? [] : [id])),
    states: states.flatMap((id) => (id === null || names.states.has(id) ? [] : [id]))
  }
}
