import type { GoneItem, ItemFailure, ItemRef, Reading, SourceEvent } from "../contract"
import { serverDate } from "../transport"
import { pageIdOf, SOURCE } from "./names"
import { readableAt, readPage, type PageContext } from "./pages"
import { liesUnder, type Scope } from "./scope"
import { pageOf, type StreamSeams } from "./stream"

const NOT_OF_STREAM = "not_of_stream"
const SCHEMA_DRIFT = "schema_drift"
const SCOPE_UNREAD = "scope_unread"
const ITEM_UNREAD = "item_unread"

/** A failure named as the item was asked for, whatever its reply says of itself: a later answer then ends what this one began. */
function failureOf({ kind, objectId }: ItemRef, reason: string): ItemFailure {
  return { source: SOURCE, kind, objectId, reason }
}

/**
 * Asks Notion for each page as it is now, one at a time, and reads one still under the chosen page as a poll does, following
 * nothing it shows. 404 is hidden, and so is a page now elsewhere; one in the trash, or under something there, is deleted.
 */
export async function fetchPages(seams: StreamSeams, root: string, items: readonly ItemRef[], signal: AbortSignal): Promise<Reading> {
  const { client, since } = seams
  // One read: a block, a data source or a person that several of its pages meet is asked for once.
  const scope: Scope = { client, signal, above: new Map() }
  const context: PageContext = { client, since, users: new Map(), signal }
  // A reading holds one version of an object, its newest: two pages of one call can name one person.
  const newest = new Map<string, SourceEvent>()
  const gone: GoneItem[] = []
  const failures: ItemFailure[] = []
  let at = 0
  for (const item of items) {
    const id = item.kind === "document" ? pageIdOf(item.objectId) : null
    if (id === null) {
      failures.push(failureOf(item, NOT_OF_STREAM))
      continue
    }
    const reply = await client.ask("GET", `/v1/pages/${id}`, signal, { reads: [404] })
    // A removal is timed by Notion's clock: a reply that says a page is gone is one to its own request too.
    const date = serverDate(reply)
    at = Math.max(at, Date.parse(date))
    // Notion answers so for a page deleted for good and for one closed to the token alike: it is only out of sight.
    if (reply.status === 404) {
      gone.push({ ...item, how: "hidden" })
      continue
    }
    const page = pageOf(reply, id)
    if (page === undefined) {
      failures.push(failureOf(item, SCHEMA_DRIFT))
      continue
    }
    const under = page.in_trash ? "trashed" : await liesUnder(scope, page, root)
    if (under === "too_deep") {
      failures.push(failureOf(item, SCOPE_UNREAD))
      continue
    }
    if (under !== true) {
      // Moved out of the chosen page, or under a page closed to the token, it may still be there: only the trash deletes.
      gone.push({ ...item, how: under === "trashed" ? "deleted" : "hidden" })
      continue
    }
    if (!readableAt(page.last_edited_time, date)) {
      // Left to a later read, as a list leaves it: a further edit of its minute would come under this version's name.
      failures.push(failureOf(item, ITEM_UNREAD))
      continue
    }
    const outcome = await readPage(context, page, "poll")
    if (outcome.kind === "failed") failures.push(failureOf(item, outcome.failure.reason))
    // A page last edited before `since` is stored as nothing, and nothing of it is removed.
    if (outcome.kind !== "read") continue
    for (const event of outcome.events) {
      const held = newest.get(event.objectId)
      // A version's name is its last edit, so its time orders it: of two of one moment, the one read last stands.
      if (held === undefined || event.occurredAt >= held.occurredAt) newest.set(event.objectId, event)
    }
  }
  // Notion's own time: every version read here is at least 90 seconds older than the reply that showed it.
  return { events: [...newest.values()], gone, failures, at: new Date(at).toISOString() }
}
