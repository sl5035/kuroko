import type { Logger } from "../../platform/logger"
import type { ItemFailure, SourceEvent } from "../contract"
import { SchemaDriftError } from "../errors"
import { readBody, readItems } from "../transport"
import type { Client } from "./client"
import { issueCommentEvents, issueEvents, reviewCommentEvents, type Timeline } from "./mapping"
import { commentId, isBot, itemId, SOURCE } from "./names"
import {
  issueCommentSchema,
  issueSchema,
  repositorySchema,
  reviewCommentSchema,
  rowLabelsSchema,
  rowsSchema,
  timelineActSchema,
  timelineEventSchema,
  type GithubRepository,
  type RowLabels
} from "./schemas"
import { GONE, repositoryPath, STREAM_GONE, timelinePath, type Place } from "./streams"

/** What reading one row of a list came to. */
export interface RowRead {
  /** The row's event after those of the people it shows; none for a comment a bot wrote, which is not stored. */
  events: SourceEvent[]
  failures: ItemFailure[]
  /** How many requests the row took. */
  requests: number
}

export interface RowReader {
  /** One row of a stream's list, or one item asked for by id, as its events; a row that cannot be read is one failure. */
  read(place: Place, row: unknown, via: SourceEvent["via"], signal: AbortSignal): Promise<RowRead>
}

const SCHEMA_DRIFT = "schema_drift"
const TIMELINE_GONE = "timeline_gone"
const TIMELINE_UNREAD = "timeline_unread"
const UNKNOWN = "unknown"
// The names of the timeline events this connector reads: one of them in a shape it cannot read is counted.
const READ_EVENTS: ReadonlySet<string> = new Set(timelineEventSchema.options.flatMap((option) => option.shape.event.options))
// The events whose actor did what the event records. In others, such as a mention, the actor is who it was done to.
const ACTS: ReadonlySet<string> = new Set([...READ_EVENTS, "commented"])

/** What a row still says of itself, whatever else of it cannot be read. */
export function labelsOf(row: unknown): RowLabels {
  return rowLabelsSchema.safeParse(row).data ?? {}
}

/** Names a row that could not be read as its event would be named; with no number or id to go by, under no event kind. */
function failureOf({ repositoryId, feed }: Place, row: unknown, reason: string): ItemFailure {
  const { id, number, pull_request: pullRequest } = labelsOf(row)
  // An event ends a failure of its own kind alone, so the kind is told as the mapping tells it: by the member, whatever it holds.
  if (feed === "issues" && number !== undefined) {
    return { source: SOURCE, kind: pullRequest === undefined ? "issue" : "pull_request", objectId: itemId(repositoryId, number), reason }
  }
  if (feed !== "issues" && id !== undefined) return { source: SOURCE, kind: "comment", objectId: commentId(feed, id), reason }
  return { source: SOURCE, kind: UNKNOWN, objectId: UNKNOWN, reason }
}

/** Builds what turns a row into events. It asks for each repository once, for as long as the connector that holds it lives. */
export function createRowReader(client: Client, logger: Logger): RowReader {
  const repositories = new Map<string, GithubRepository>()

  /** The repository as it answered this reader: its name, and whether it is private. One that could not be read is asked for again. */
  async function repositoryOf(repositoryId: string, signal: AbortSignal): Promise<{ repository: GithubRepository; requests: number }> {
    const known = repositories.get(repositoryId)
    if (known !== undefined) return { repository: known, requests: 0 }
    const repository = readBody(await client.get(repositoryPath(repositoryId), signal, { meanings: STREAM_GONE }), repositorySchema)
    // An item is named by the id its repository answers with: under another repository's it would be stored as that one's.
    if (String(repository.id) !== repositoryId) throw new SchemaDriftError("id")
    repositories.set(repositoryId, repository)
    return { repository, requests: 1 }
  }

  /** An item's timeline, read to its end; or, where GitHub will not give it, the reason the item is set aside for. */
  async function timelineOf(
    place: Place,
    number: number,
    version: string,
    signal: AbortSignal
  ): Promise<{ timeline: Timeline; requests: number } | { failed: string; requests: number }> {
    const timeline: Timeline = { events: [], actor: null }
    let requests = 0
    let unread = 0
    let path: string | null = timelinePath(place.repositoryId, number)
    while (path !== null) {
      requests += 1
      const reply = await client.get(path, signal, { item: true })
      // A timeline GitHub will not give is its item's own trouble: the list goes on without the item.
      if (reply.status !== 200) return { failed: GONE[reply.status] === undefined ? TIMELINE_UNREAD : TIMELINE_GONE, requests }
      for (const entry of readBody(reply, rowsSchema)) {
        const event = timelineEventSchema.safeParse(entry)
        const act = timelineActSchema.safeParse(entry).data
        if (event.success) timeline.events.push(event.data)
        else if (READ_EVENTS.has(act?.event ?? "")) unread += 1
        // Whoever did the last thing recorded at the moment of the item's version made that version.
        if (act !== undefined && ACTS.has(act.event ?? "") && (act.created_at ?? act.submitted_at) === version) {
          timeline.actor = act.actor ?? act.user ?? timeline.actor
        }
      }
      path = client.next(reply)
    }
    // An event of a known name and another shape is passed over: the item's fields still hold, and its history lacks an entry.
    if (unread > 0) logger.warn("github", "timeline_events_passed_over", { repository: place.repositoryId, count: unread })
    return { timeline, requests }
  }

  return {
    async read(place, row, via, signal) {
      const failed = (reason: string, requests = 0): RowRead => ({ events: [], failures: [failureOf(place, row, reason)], requests })
      if (place.feed === "issues") {
        const [issue] = readItems([row], issueSchema).items
        if (issue === undefined) return failed(SCHEMA_DRIFT)
        // One request at a time: the repository has answered before the timeline is asked for.
        const { repository, requests } = await repositoryOf(place.repositoryId, signal)
        // What a bot opened is stored, and its history is not asked for: that costs a request an item.
        if (issue.pull_request !== undefined && isBot(issue.user)) {
          return { events: issueEvents(repository, issue, null, via), failures: [], requests }
        }
        const history = await timelineOf(place, issue.number, issue.updated_at, signal)
        if ("failed" in history) return failed(history.failed, requests + history.requests)
        return { events: issueEvents(repository, issue, history.timeline, via), failures: [], requests: requests + history.requests }
      }
      const [comment] = place.feed === "comments" ? readItems([row], issueCommentSchema).items : readItems([row], reviewCommentSchema).items
      if (comment === undefined) return failed(SCHEMA_DRIFT)
      // A bot's comment is not stored, and nothing is asked for it.
      if (isBot(comment.user)) return { events: [], failures: [], requests: 0 }
      const { repository, requests } = await repositoryOf(place.repositoryId, signal)
      const events = "path" in comment ? reviewCommentEvents(repository, comment, via) : issueCommentEvents(repository, comment, via)
      return { events, failures: [], requests }
    }
  }
}
