import type { PayloadOf, StatusCategory } from "../contract"
import { eventTime, isBot, refOf } from "./names"
import type { GithubIssue, GithubUser, TimelineEvent } from "./schemas"

export type FieldChange = PayloadOf<"issue">["changes"][number]
export type ItemKind = "issue" | "pull_request"
/** GitHub's own words for the state of an item: an issue is open or closed, a pull request also merged or a draft. */
export type Status = "open" | "closed" | "merged" | "draft"

function inWords(word: string): string {
  return word.replaceAll("_", " ")
}

/**
 * Which of the five categories a state of GitHub's is. An issue's close is done or canceled by its reason alone: with none
 * that is known, no category is guessed.
 */
export function categoryOf(kind: ItemKind, status: Status, reason: string | null | undefined): StatusCategory | null {
  if (kind === "pull_request") return status === "merged" ? "done" : status === "closed" ? "canceled" : "started"
  if (status !== "closed") return "todo"
  if (reason === "completed") return "done"
  return reason === "not_planned" || reason === "duplicate" ? "canceled" : null
}

/** The state an item is in now. */
export function statusOf(issue: GithubIssue): Status {
  if (typeof issue.pull_request?.merged_at === "string") return "merged"
  if (issue.state === "open" && issue.draft === true) return "draft"
  return issue.state
}

/** The changes a timeline records, in its own order, and the people they name. `draft` is what the item's own row says. */
export function changesOf(
  kind: ItemKind,
  events: readonly TimelineEvent[],
  draft: boolean
): { changes: FieldChange[]; people: GithubUser[] } {
  const changes: FieldChange[] = []
  const people: GithubUser[] = []
  // A pull request merged is also closed, in the same second or after it, and cannot be closed again: that close says nothing more.
  const mergedAt = new Set(events.flatMap((event) => (event.event === "merged" ? [event.created_at] : [])))
  // The state before the first change: a pull request made ready for review was a draft until then, and one whose timeline
  // says nothing of a draft has been what it is now since it was opened.
  const turned = events.find((event) => event.event === "convert_to_draft" || event.event === "ready_for_review")?.event
  let drafted = turned === undefined ? draft : turned === "ready_for_review"
  let status: Status = drafted ? "draft" : "open"
  let merged = false
  let category = categoryOf(kind, status, null)
  const moveTo = (to: Status, reason: string | null | undefined, at: string, actor: GithubUser | null | undefined): void => {
    const toCategory = categoryOf(kind, to, reason)
    // A category that cannot be placed is left out: null would say that the side itself is empty.
    const placed = { ...(category === null ? {} : { fromCategory: category }), ...(toCategory === null ? {} : { toCategory }) }
    changes.push({ field: "status", from: status, to, at: eventTime(at), actorRef: refOf(actor), ...placed })
    status = to
    category = toCategory
  }
  const add = (field: string, from: string | null, to: string | null, at: string, actor: GithubUser | null | undefined): void => {
    changes.push({ field, from, to, at: eventTime(at), actorRef: refOf(actor) })
  }
  for (const event of events) {
    if (event.event === "reviewed") {
      if (event.user !== null) people.push(event.user)
      const who = event.user?.login ?? "someone"
      if (event.state === "approved" || event.state === "changes_requested") {
        add("review", null, `${inWords(event.state)} by ${who}`, event.submitted_at, event.user)
      } else if (event.state === "dismissed") {
        add("review", null, `review by ${who}, since dismissed`, event.submitted_at, event.user)
      }
      continue
    }
    if (event.actor !== null && event.actor !== undefined) people.push(event.actor)
    switch (event.event) {
      case "assigned":
      case "unassigned": {
        const assigned = event.event === "assigned"
        people.push(event.assignee)
        changes.push({
          field: "assignee",
          from: assigned ? null : event.assignee.login,
          to: assigned ? event.assignee.login : null,
          at: eventTime(event.created_at),
          actorRef: refOf(event.actor),
          fromRef: assigned ? null : refOf(event.assignee),
          toRef: assigned ? refOf(event.assignee) : null
        })
        break
      }
      case "labeled":
        add("label", null, event.label.name, event.created_at, event.actor)
        break
      case "unlabeled":
        add("label", event.label.name, null, event.created_at, event.actor)
        break
      case "milestoned":
        add("milestone", null, event.milestone.title, event.created_at, event.actor)
        break
      case "demilestoned":
        add("milestone", event.milestone.title, null, event.created_at, event.actor)
        break
      case "renamed":
        add("title", event.rename.from, event.rename.to, event.created_at, event.actor)
        break
      case "review_requested":
      case "review_request_removed": {
        // A request made of a team names no person, and is passed over.
        const reviewer = event.requested_reviewer
        if (reviewer === null || reviewer === undefined) break
        people.push(reviewer)
        const asked = event.event === "review_requested"
        add("reviewer", asked ? null : reviewer.login, asked ? reviewer.login : null, event.created_at, event.actor)
        break
      }
      case "closed":
        if (!merged && !mergedAt.has(event.created_at)) moveTo("closed", event.state_reason, event.created_at, event.actor)
        break
      case "reopened":
        // A draft that was closed is still one: nothing in a timeline says that a reopening made it ready for review.
        moveTo(drafted ? "draft" : "open", null, event.created_at, event.actor)
        break
      case "merged":
        merged = true
        moveTo("merged", null, event.created_at, event.actor)
        break
      case "convert_to_draft":
        drafted = true
        moveTo("draft", null, event.created_at, event.actor)
        break
      case "ready_for_review":
        drafted = false
        moveTo("open", null, event.created_at, event.actor)
        break
    }
  }
  return { changes, people }
}

/** What the reviews of a pull request say, each under who wrote it, how it ended and when. A bot's is left out. */
export function reviewsText(events: readonly TimelineEvent[]): string[] {
  return events.flatMap((event) => {
    if (event.event !== "reviewed" || isBot(event.user)) return []
    const body = event.body ?? ""
    if (body.trim() === "") return []
    const when = `${event.submitted_at.slice(0, 10)} ${event.submitted_at.slice(11, 16)}`
    return [`Review by ${event.user?.login ?? "someone"} (${inWords(event.state)}, ${when}): ${body}`]
  })
}
