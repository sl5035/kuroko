import type { z } from "zod"
import { personRef, type fieldChangeSchema, type PayloadOf, type SourceEvent, type StatusCategory, type Visibility } from "../contract"
import type { HistoryEntry, IssueNode } from "./schemas"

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

type Change = z.output<typeof fieldChangeSchema>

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

/** The id of an issue as an object, made of Linear's own id of it and never of its key, which changes when it moves to another team. */
export function issueObjectId(id: string): string {
  return `issue:${id}`
}

/** An issue with its whole history as an event; a trashed one as the deletion it is. `entries` come as Linear sent them. */
export function issueEvent(node: IssueNode, entries: readonly HistoryEntry[], { team, visibility, via, names }: IssueContext): SourceEvent {
  const version = {
    source: SOURCE,
    objectId: issueObjectId(node.id),
    kind: "issue" as const,
    sourceVersion: node.updatedAt,
    via,
    occurredAt: node.updatedAt
  }
  // A trashed issue's history is not read whole, so nothing of it is taken: nothing says whose act the deletion was.
  if (node.trashed === true) return { ...version, actorRef: null, visibility, op: "tombstone", payload: null }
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
  return { ...version, actorRef: personOf(actorOf(node, history)), visibility, op: "upsert", payload }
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
