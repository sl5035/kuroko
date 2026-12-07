import type { z } from "zod"
import {
  personRef,
  type EventKind,
  type fieldChangeSchema,
  type PayloadOf,
  type SourceEvent,
  type StatusCategory,
  type Visibility
} from "../contract"
import type { CommentNode, HistoryEntry, IssueNode, ProjectNode, UserNode } from "./schemas"

export const SOURCE = "linear"

/** What the ids in an issue's history stand for: a person's name, and a state's name and type. */
export interface Names {
  users: ReadonlyMap<string, string>
  states: ReadonlyMap<string, { name: string; type: string }>
}

/** What an issue's event takes from the read it was met in. */
export interface IssueContext {
  /** The id of the team whose stream read the issue. */
  team: string
  visibility: Visibility
  via: SourceEvent["via"]
  names: Names
}

/** All that a deletion takes of an item that is in the trash: Linear's own id of it, and when Linear last updated it. */
interface Trashed {
  id: string
  updatedAt: string
}

type Change = z.output<typeof fieldChangeSchema>
type Version = Pick<SourceEvent, "source" | "objectId" | "kind" | "sourceVersion" | "via" | "occurredAt">

// Written for an id Linear gives no name for and for a priority that is none of its five: nothing is made up for either.
const UNKNOWN = "unknown"
// Linear's labels for the priorities 0 to 4. An entry of a history holds a priority as its number alone.
const PRIORITY_LABELS: readonly string[] = ["No priority", "Urgent", "High", "Medium", "Low"]
// The category of each type of state Linear has. A map, where a plain record would answer to a type named `constructor` too.
const ISSUE_CATEGORIES: ReadonlyMap<string, StatusCategory> = new Map([
  ["triage", "backlog"],
  ["backlog", "backlog"],
  ["unstarted", "todo"],
  ["started", "started"],
  ["completed", "done"],
  ["canceled", "canceled"],
  ["duplicate", "canceled"]
])
// The category of each type of status a project has. `paused`, which Linear marks as deprecated, has none.
const PROJECT_CATEGORIES: ReadonlyMap<string, StatusCategory> = new Map([
  ["backlog", "backlog"],
  ["planned", "todo"],
  ["started", "started"],
  ["completed", "done"],
  ["canceled", "canceled"]
])

/** The id of an issue as an object, made of Linear's own id of it and never of its key, which changes when it moves to another team. */
export function issueObjectId(id: string): string {
  return `issue:${id}`
}

/** An issue with its whole history as an event; a trashed one as the deletion it is. `entries` come as Linear sent them. */
export function issueEvent(node: IssueNode, entries: readonly HistoryEntry[], { team, visibility, via, names }: IssueContext): SourceEvent {
  // A trashed issue's history is not read whole, so nothing of it is taken: nothing says whose act the deletion was.
  if (node.trashed === true) return issueDeletion(node, visibility, via)
  const history = oldestFirst(entries)
  const payload: PayloadOf<"issue"> = {
    url: node.url,
    createdAt: node.createdAt,
    authorName: node.creator?.name ?? null,
    key: node.identifier,
    title: node.title,
    text: node.description ?? "",
    containerId: team,
    fields: {
      status: node.state.name,
      assignee: node.assignee?.name ?? null,
      dueDate: node.dueDate,
      ...(node.priority === 0 ? {} : { priority: node.priorityLabel }),
      ...(node.project === null ? {} : { project: node.project.name }),
      ...(node.previousIdentifiers.length === 0 ? {} : { previousKeys: node.previousIdentifiers.join(" ") })
    },
    changes: history.flatMap((entry) => changesOf(entry, names)),
    refs: { assignee: node.assignee === null ? [] : [personRef(SOURCE, node.assignee.id)], status: node.state.id },
    statusCategory: ISSUE_CATEGORIES.get(node.state.type) ?? null
  }
  const version = versionOf("issue", issueObjectId(node.id), node, via)
  return { ...version, actorRef: personOf(actorOf(node, history)), visibility, op: "upsert", payload }
}

/** The deletion of an issue that is in the trash. It takes the issue's id and its time, and nothing else of it has to fit. */
export function issueDeletion(node: Trashed, visibility: Visibility, via: SourceEvent["via"]): SourceEvent {
  return deletionOf(versionOf("issue", issueObjectId(node.id), node, via), visibility)
}

/** Whether a comment is a bot's: its author is an app's user, or Linear credits it to a bot and names no external person. */
export function isBotComment(node: {
  botActor: { type: string } | null
  externalUser: { id: string } | null
  user: { app: boolean } | null
}): boolean {
  return node.user?.app === true || (node.botActor !== null && node.externalUser === null)
}

/** Whether a comment is left unread: a bot's, or one on an issue that is in the trash. */
export function isSkippedComment(node: Parameters<typeof isBotComment>[0] & { issue: { trashed: boolean | null } }): boolean {
  return isBotComment(node) || node.issue.trashed === true
}

/** A comment on an issue as an event, whoever wrote it: a comment that is left unread is the caller's to pass over. */
export function commentEvent(node: CommentNode, visibility: Visibility, via: SourceEvent["via"]): SourceEvent {
  const payload: PayloadOf<"comment"> = {
    url: node.url,
    createdAt: node.createdAt,
    authorName: node.user?.name ?? node.externalUser?.name ?? null,
    parentId: issueObjectId(node.issueId),
    text: node.quotedText === null || node.quotedText === "" ? node.body : `> ${node.quotedText}\n\n${node.body}`
  }
  // An external person is no user of the workspace: there is a name to show, and no id to name them by.
  const actorRef = personOf(node.user?.id ?? null)
  return { ...versionOf("comment", `comment:${node.id}`, node, via), actorRef, visibility, op: "upsert", payload }
}

/** A project as a document that carries fields, labelled by its own teams; a trashed one as the deletion it is. */
export function projectEvent(node: ProjectNode, via: SourceEvent["via"]): SourceEvent {
  if (node.trashed === true) return projectDeletion(node, via)
  const payload: PayloadOf<"document"> = {
    url: node.url,
    createdAt: node.createdAt,
    authorName: node.creator?.name ?? null,
    title: node.name,
    text: [node.description, node.content ?? ""].filter((part) => part !== "").join("\n\n"),
    containerId: null,
    fields: { status: node.status.name, lead: node.lead?.name ?? null, targetDate: node.targetDate },
    refs: { status: node.status.id },
    statusCategory: PROJECT_CATEGORIES.get(node.status.type) ?? null
  }
  // No history of a project is read, so an actor is known only for the version that is the project's creation.
  const actorRef = node.updatedAt === node.createdAt ? personOf(node.creator?.id ?? null) : null
  const version = versionOf("document", `project:${node.id}`, node, via)
  return { ...version, actorRef, visibility: projectVisibility(node.teams), op: "upsert", payload }
}

/** The deletion of a project that is in the trash, labelled by its own teams as the project is. Nothing else of it has to fit. */
export function projectDeletion(node: Trashed & Pick<ProjectNode, "teams">, via: SourceEvent["via"]): SourceEvent {
  return deletionOf(versionOf("document", `project:${node.id}`, node, via), projectVisibility(node.teams))
}

/** A person of the workspace as an event, under the id every other event names them by. */
export function personEvent(node: UserNode, via: SourceEvent["via"]): SourceEvent {
  const payload: PayloadOf<"person"> = {
    url: node.url,
    createdAt: node.createdAt,
    displayName: node.name,
    handle: node.displayName === "" ? null : node.displayName,
    // Only an address Linear vouches for as a person's is written, and an app's user is no person.
    email: node.app || node.email === "" ? null : node.email,
    bot: node.app
  }
  return { ...versionOf("person", personRef(SOURCE, node.id), node, via), actorRef: null, visibility: "public", op: "upsert", payload }
}

/**
 * What a version of an item carries whatever its kind. Its name and its time are when Linear last updated the item: named by
 * its creation, an edited comment would be a version the log already holds.
 */
function versionOf(kind: EventKind, objectId: string, node: { updatedAt: string }, via: SourceEvent["via"]): Version {
  return { source: SOURCE, objectId, kind, sourceVersion: node.updatedAt, via, occurredAt: node.updatedAt }
}

/**
 * A deletion at its item's time, named apart from the version it deletes: an event's identity holds no `op`, and under that
 * version's name the log would take it for the version where trashing left the item's time as it was. It names no actor.
 */
function deletionOf(version: Version, visibility: Visibility): SourceEvent {
  return { ...version, sourceVersion: `${version.sourceVersion}+trashed`, actorRef: null, visibility, op: "tombstone", payload: null }
}

/** The id a person has in every event, for Linear's own id of them; null for nobody. */
function personOf(id: string | null): string | null {
  return id === null ? null : personRef(SOURCE, id)
}

/** The entries from the oldest to the newest. Linear sends the newest first, so those of one time are turned around too. */
function oldestFirst(entries: readonly HistoryEntry[]): HistoryEntry[] {
  return entries.toReversed().sort((a, b) => (a.createdAt < b.createdAt ? -1 : a.createdAt > b.createdAt ? 1 : 0))
}

/**
 * Whose act a version of an issue was, by Linear's own id of them, where Linear ties one to it: the actor of the newest entry
 * when that entry is at the version's own time, and the creator of an issue that has no entry and was never updated.
 */
function actorOf(node: IssueNode, history: readonly HistoryEntry[]): string | null {
  const newest = history.at(-1)
  if (newest === undefined) return node.updatedAt === node.createdAt ? (node.creator?.id ?? null) : null
  return newest.createdAt === node.updatedAt ? newest.actorId : null
}

/** What one entry records: a change for each of four fields whose two sides differ, all at the entry's time and by its actor. */
function changesOf(entry: HistoryEntry, names: Names): Change[] {
  const recorded = { at: entry.createdAt, actorRef: personOf(entry.actorId) }
  const changes: Change[] = []
  if (entry.fromAssigneeId !== entry.toAssigneeId) {
    changes.push({
      field: "assignee",
      from: personName(entry.fromAssigneeId, names),
      to: personName(entry.toAssigneeId, names),
      ...recorded,
      fromRef: personOf(entry.fromAssigneeId),
      toRef: personOf(entry.toAssigneeId)
    })
  }
  if (entry.fromStateId !== entry.toStateId) {
    const [from, to] = [stateSide(entry.fromStateId, names), stateSide(entry.toStateId, names)]
    changes.push({
      field: "status",
      from: from.name,
      to: to.name,
      ...recorded,
      fromRef: entry.fromStateId,
      toRef: entry.toStateId,
      ...(from.category === undefined ? {} : { fromCategory: from.category }),
      ...(to.category === undefined ? {} : { toCategory: to.category })
    })
  }
  if (entry.fromDueDate !== entry.toDueDate) changes.push({ field: "dueDate", from: entry.fromDueDate, to: entry.toDueDate, ...recorded })
  if (entry.fromPriority !== entry.toPriority) {
    changes.push({ field: "priority", from: priorityLabel(entry.fromPriority), to: priorityLabel(entry.toPriority), ...recorded })
  }
  return changes
}

/** The name of the person an id stands for; null for nobody. */
function personName(id: string | null, { users }: Names): string | null {
  return id === null ? null : (users.get(id) ?? UNKNOWN)
}

/** The state on one side of a change, by its name and its category. A state Linear gives no name for has no category said. */
function stateSide(id: string | null, { states }: Names): { name: string | null; category?: StatusCategory | null } {
  if (id === null) return { name: null, category: null }
  const state = states.get(id)
  return state === undefined ? { name: UNKNOWN } : { name: state.name, category: ISSUE_CATEGORIES.get(state.type) ?? null }
}

/** Linear's label for a priority; null for none. */
function priorityLabel(priority: number | null): string | null {
  return priority === null ? null : (PRIORITY_LABELS[priority] ?? UNKNOWN)
}

/**
 * A project's label, from its own teams and never from its stream's: two teams' streams read a project they share as one
 * version, and the first to store it would label it. Public only where a team is shown, each is public and the list ends.
 */
function projectVisibility({ nodes, pageInfo }: ProjectNode["teams"]): Visibility {
  return nodes.length > 0 && !pageInfo.hasNextPage && nodes.every((team) => team.visibility === "public") ? "public" : "private"
}
