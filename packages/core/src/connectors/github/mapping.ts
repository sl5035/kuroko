import { personRef, type SourceEvent, type Visibility } from "../contract"
import { categoryOf, changesOf, reviewsText, statusOf, type ItemKind } from "./history"
import { commentId, eventTime, isBot, itemId, refOf, SOURCE } from "./names"
import type { GithubIssue, GithubIssueComment, GithubRepository, GithubReviewComment, GithubUser, TimelineEvent } from "./schemas"

type Via = SourceEvent["via"]

/** What was read of an item's timeline. */
export interface Timeline {
  /** The events this connector reads, in the timeline's own order. */
  events: TimelineEvent[]
  /** Who did the last thing the timeline records at the moment of the item's version; null when nothing says. */
  actor: GithubUser | null
}

function visibilityOf(repository: GithubRepository): Visibility {
  return repository.private ? "private" : "public"
}

/** The people an envelope's time and version are lent to: each as an event of their own, named and timed as the item that showed them. */
function peopleEvents(users: readonly (GithubUser | null)[], shownBy: SourceEvent): SourceEvent[] {
  const shown = new Map<number, GithubUser>()
  for (const user of users) if (user !== null) shown.set(user.id, user)
  return [...shown.values()].map((user) => ({
    source: SOURCE,
    objectId: personRef(SOURCE, String(user.id)),
    kind: "person",
    op: "upsert",
    sourceVersion: shownBy.sourceVersion,
    via: shownBy.via,
    occurredAt: shownBy.occurredAt,
    actorRef: null,
    visibility: shownBy.visibility,
    payload: { url: user.html_url ?? null, createdAt: null, displayName: user.login, handle: user.login, email: null, bot: isBot(user) }
  }))
}

/**
 * An issue or a pull request as its event, after the events of the people it shows. `timeline` is null where none was
 * read, as for a pull request a bot opened: the item then carries no history.
 */
export function issueEvents(repository: GithubRepository, issue: GithubIssue, timeline: Timeline | null, via: Via): SourceEvent[] {
  const kind: ItemKind = issue.pull_request === undefined ? "issue" : "pull_request"
  const events = timeline?.events ?? []
  const { changes, people } = changesOf(kind, events, issue.draft === true)
  const status = statusOf(issue)
  const statusCategory = categoryOf(kind, status, issue.state_reason)
  // The timeline may give a close no reason where the item itself has one: the close that stands is the item's own.
  const standing = issue.state === "closed" ? changes.findLast((change) => change.field === "status") : undefined
  if (standing?.to === "closed" && standing.toCategory === undefined && statusCategory !== null) standing.toCategory = statusCategory
  const assignees = issue.assignees ?? []
  const closedAs =
    kind === "issue" && status === "closed" && typeof issue.state_reason === "string" ? issue.state_reason.replaceAll("_", " ") : undefined
  const labels = issue.labels.map((label) => (typeof label === "string" ? label : label.name))
  const version = eventTime(issue.updated_at)
  const actor = timeline?.actor ?? (issue.updated_at === issue.created_at ? issue.user : null)
  const item: SourceEvent = {
    source: SOURCE,
    objectId: itemId(String(repository.id), issue.number),
    kind,
    op: "upsert",
    sourceVersion: version,
    via,
    occurredAt: version,
    actorRef: refOf(actor),
    visibility: visibilityOf(repository),
    payload: {
      url: issue.html_url,
      createdAt: eventTime(issue.created_at),
      authorName: issue.user?.login ?? null,
      key: `#${issue.number}`,
      title: issue.title,
      text: [issue.body ?? "", ...reviewsText(events)].filter((part) => part !== "").join("\n\n"),
      containerId: repository.full_name,
      fields: {
        status,
        ...(closedAs === undefined ? {} : { closedAs }),
        assignee: assignees.length === 0 ? null : assignees.map((user) => user.login).join(", "),
        ...(labels.length === 0 ? {} : { labels: labels.join(", ") }),
        ...(issue.milestone === null || issue.milestone === undefined ? {} : { milestone: issue.milestone.title }),
        ...(issue.type === null || issue.type === undefined ? {} : { type: issue.type.name })
      },
      changes,
      refs: { assignee: assignees.map((user) => personRef(SOURCE, String(user.id))) },
      ...(statusCategory === null ? {} : { statusCategory })
    }
  }
  return [...peopleEvents([issue.user, ...assignees, ...people, actor], item), item]
}

/** A comment as its event, after its author's. `parent` is the address of what it was made on, which ends in that item's number. */
function commentEvents(
  repository: GithubRepository,
  comment: GithubIssueComment | GithubReviewComment,
  named: { objectId: string; parent: string; text: string },
  via: Via
): SourceEvent[] {
  const version = eventTime(comment.updated_at)
  const event: SourceEvent = {
    source: SOURCE,
    objectId: named.objectId,
    kind: "comment",
    op: "upsert",
    sourceVersion: version,
    via,
    occurredAt: version,
    actorRef: refOf(comment.user),
    visibility: visibilityOf(repository),
    payload: {
      url: comment.html_url,
      createdAt: eventTime(comment.created_at),
      authorName: comment.user?.login ?? null,
      parentId: itemId(String(repository.id), Number(named.parent.slice(named.parent.lastIndexOf("/") + 1))),
      text: named.text
    }
  }
  return [...peopleEvents([comment.user], event), event]
}

/** A comment on an issue or a pull request as its event. */
export function issueCommentEvents(repository: GithubRepository, comment: GithubIssueComment, via: Via): SourceEvent[] {
  return commentEvents(
    repository,
    comment,
    { objectId: commentId("comments", comment.id), parent: comment.issue_url, text: comment.body ?? "" },
    via
  )
}

/** A comment on a line of a pull request's diff as its event: its text opens with the file and the line. */
export function reviewCommentEvents(repository: GithubRepository, comment: GithubReviewComment, via: Via): SourceEvent[] {
  const place = typeof comment.line === "number" ? `${comment.path}:${comment.line}` : comment.path
  const text = `${place}\n${comment.body ?? ""}`
  return commentEvents(
    repository,
    comment,
    { objectId: commentId("review_comments", comment.id), parent: comment.pull_request_url, text },
    via
  )
}
