import { z } from "zod"
import type { Clock } from "../../platform/clock"
import type { Http } from "../../platform/http"
import type { Logger } from "../../platform/logger"
import { personRef, type Connector, type Container, type GoneItem, type ItemFailure, type ItemRef, type Reading } from "../contract"
import { AuthFailedError, ForbiddenError, RateLimitedError, SchemaDriftError } from "../errors"
import { readItems, serverDate } from "../transport"
import { createLinearClient, type LinearClient } from "./client"
import { eventsOf, REQUESTS_A_BATCH, type KnownNames } from "./items"
import { SOURCE } from "./mapping"
import { LISTING_SIZE, PAGE_SIZE, QUERIES, type LinearQuery } from "./queries"
import { readStream } from "./read"
import { viewerSchema } from "./schemas"
import { EPOCH } from "./slices"
import { scopeOf, streamsOf, type Scope } from "./streams"

/** The account's own options. No user sets one: `pageSize` is for a recording of a workspace too small to fill a page. */
export const linearOptionsSchema = z.strictObject({
  /** How many items a page holds, in place of 50 for a page of changes and 250 for a page of ids. */
  pageSize: z.int().min(1).max(PAGE_SIZE).optional()
})

export interface LinearConnectorOptions {
  http: Http
  clock: Clock
  logger: Logger
  /** The account's API key. A read asks for it before its first request, and passes on what this rejects with. */
  apiKey(): Promise<string>
  /** The ids of the teams to read: the containers the account chose. */
  teams: readonly string[]
  /** Nothing changed before this is read of issues, comments and projects; null reads everything. */
  since: string | null
  pageSize?: number
  /** Where requests go in place of Linear's own address. */
  baseUrl?: string
}

/** The shortest wait between two polls of a stream, in seconds. */
export const POLL_SECONDS = 120
/** The most requests an hour that polling alone may take: a quarter of what Linear gives a key. */
export const IDLE_REQUESTS_AN_HOUR = 625
const HOUR_SECONDS = 3_600

/** A listing's cursor: the cursor Linear gave for the page it is yielded with. One of another shape or version counts as none. */
const listCursorSchema = z.strictObject({ v: z.literal(1), after: z.string().min(1) })
// The id an item of a reply tells, whether or not the item fits its schema: what says that Linear returned the item at all.
const returnedSchema = z.object({ id: z.string().min(1) })

/** What a read by id asks through, and what it keeps for the length of its call. */
interface ByIdContext {
  client: LinearClient
  scope: Scope
  names: KnownNames
  signal: AbortSignal
}

/**
 * Reads a Linear workspace with a personal API key: its people and, of each team chosen, the issues with their history, the
 * comments on them and the projects. Every call asks through a client of its own, so nothing is kept between two but a cursor.
 */
export function createLinearConnector(options: LinearConnectorOptions): Connector {
  const { teams, since, pageSize } = options
  return {
    source: SOURCE,
    capabilities: {
      incremental: true,
      fidelity: "upsert",
      push: false,
      listed: ["issue", "comment", "document"],
      // A poll of a stream is a request at least, whatever it finds: an account of many teams polls each stream less often.
      pollSeconds: Math.max(POLL_SECONDS, Math.ceil((streamsOf(teams).length * HOUR_SECONDS) / IDLE_REQUESTS_AN_HOUR))
    },
    async check(signal) {
      const client = createLinearClient(options)
      const containers: Container[] = []
      let after: string | null = null
      try {
        for (let pages = 1; ; pages++) {
          // Typed by hand: the compiler cannot infer a page whose cursor the request for the next page is made of.
          const page: z.output<typeof viewerSchema> = await client.ask(QUERIES.Viewer, { after }, viewerSchema, signal)
          for (const { id, key, name, visibility } of page.teams.nodes) {
            containers.push({ id, name: `${name} (${key})`, visibility: visibility === "public" ? "public" : "private" })
          }
          const { hasNextPage, endCursor } = page.teams.pageInfo
          if (!hasNextPage) {
            const identity = { ref: personRef(SOURCE, page.viewer.id), name: page.viewer.name }
            return { problem: null, identity, missing: [], containers, expiresAt: null }
          }
          // A list cut short is never offered as the whole: not where its walk does not move, and not where it still goes on
          // after as many requests as a batch may make, which are 5,000 teams.
          if (endCursor === null || endCursor === after) throw new SchemaDriftError("data.teams.pageInfo.endCursor")
          if (pages === REQUESTS_A_BATCH) throw new SchemaDriftError("data.teams.pageInfo.hasNextPage")
          after = endCursor
        }
      } catch (err) {
        // A key Linear refuses, and one that may not read, are answers. Linear names no permission, so none is called missing.
        const nothing = { identity: null, missing: [], containers: [], expiresAt: null }
        if (err instanceof AuthFailedError) return { problem: "auth_failed", ...nothing }
        if (err instanceof ForbiddenError) return { problem: "forbidden", ...nothing }
        throw err
      }
    },
    streams: () => Promise.resolve(streamsOf(teams)),
    async *sync(stream, cursor, window, signal) {
      // The name is judged before anything is asked for, the key included.
      const scope = scopeOf(stream, teams)
      yield* readStream({ client: createLinearClient(options), scope, since, pageSize }, cursor, window, signal)
    },
    async fetch(stream, items, signal) {
      const scope = scopeOf(stream, teams)
      const { kind, prefix, byIds } = scope.stream
      const context: ByIdContext = { client: createLinearClient(options), scope, names: { users: new Map(), states: new Map() }, signal }
      // A call that asks Linear nothing holds nothing to time.
      const reading: Reading = { events: [], gone: [], failures: [], at: EPOCH }
      const asked: ItemRef[] = []
      for (const item of items) {
        if (item.kind === kind && item.objectId.startsWith(prefix) && item.objectId.length > prefix.length) asked.push(item)
        // An item of another stream is not asked for: only its own stream's scope says what became of it.
        else reading.failures.push({ source: SOURCE, kind: item.kind, objectId: item.objectId, reason: "not_of_stream" })
      }
      for (let start = 0; start < asked.length; start += PAGE_SIZE) {
        keepHalf(context.client, byIds)
        const part = await readByIds(asked.slice(start, start + PAGE_SIZE), context)
        reading.events.push(...part.events)
        reading.gone.push(...part.gone)
        reading.failures.push(...part.failures)
        if (part.at > reading.at) reading.at = part.at
      }
      return reading
    },
    async *listIds(stream, cursor, signal) {
      const scope = scopeOf(stream, teams)
      const { ids, idsData, field, prefix, kind } = scope.stream
      // Nothing lists the people: nobody is taken for gone when Linear stops showing them.
      if (ids === null || idsData === null) return
      const client = createLinearClient(options)
      let after = listCursorSchema.safeParse(cursor).data?.after ?? null
      for (;;) {
        keepHalf(client, ids)
        // Every object the stream holds now is listed, whatever the account's `since`: one left out would count as gone.
        const variables = { team: scope.team, since: EPOCH, first: pageSize ?? LISTING_SIZE, after }
        const { nodes, pageInfo } = await client.ask(ids, variables, idsData, signal)
        const { hasNextPage, endCursor } = pageInfo
        // A team that holds nothing, or a listing asked to go on after its last page: there is no page to yield.
        if (nodes.length === 0 && !hasNextPage) return
        // A page is yielded with the cursor Linear gave for it and no other, and a walk that does not move would never end.
        if (endCursor === null || (hasNextPage && endCursor === after)) throw new SchemaDriftError(`data.${field}.pageInfo.endCursor`)
        yield {
          ids: nodes.flatMap(({ id, listed }) => (listed ? [{ objectId: `${prefix}${id}`, kind }] : [])),
          cursor: { v: 1, after: endCursor }
        }
        if (!hasNextPage) return
        after = endCursor
      }
    }
  }
}

/**
 * Ends a listing or a read by id as `rate_limited` where its next query would leave less than half of a budget. Neither hands
 * back a time to wait until, as a batch does: each says it the way a limit of Linear's own is said.
 */
function keepHalf(client: LinearClient, next: LinearQuery): void {
  const resumeAt = client.resumeAt(next.points)
  if (resumeAt !== null) throw new RateLimitedError(Date.parse(resumeAt))
}

/**
 * Asks for up to 50 items of a stream by their ids and says what became of each: an event for one Linear shows, a deletion
 * only for one in its trash, and for one that is missing a hiding, or a failure where the reply is not known to be whole.
 */
async function readByIds(items: readonly ItemRef[], { client, scope, names, signal }: ByIdContext): Promise<Reading> {
  const { prefix, byIds, byIdsData } = scope.stream
  const ids = items.map(({ objectId }) => objectId.slice(prefix.length))
  // Counted from here: the request by id is the first of the twenty that the items of its reply may take.
  const sentBefore = client.sent()
  const variables = { ...(scope.team === null ? {} : { team: scope.team }), ids, first: ids.length }
  const { team, nodes, more } = await client.ask(byIds, variables, byIdsData, signal)
  const reply = client.lastReply()
  // A reading is timed by Linear's clock and never by this Mac's: with no time of Linear's there is none.
  if (reply === null) throw new SchemaDriftError("headers.date")
  const sentAt = serverDate(reply)
  const hidden = (item: ItemRef): GoneItem => ({ objectId: item.objectId, kind: item.kind, how: "hidden" })
  // A team the key no longer shows has none of its items to show either.
  if (team === undefined) return { events: [], gone: items.map(hidden), failures: [], at: sentAt }
  const visibility = team?.visibility === "public" ? "public" : "private"
  const read = await eventsOf(nodes, { client, scope, visibility, via: "poll", names, sentBefore, signal })
  // The trash is Linear's only word for a deletion: an id it does not return may have moved, or gone out of the key's reach.
  const gone: GoneItem[] = read.events.flatMap((event) =>
    event.op === "upsert" ? [] : [{ objectId: event.objectId, kind: event.kind, how: "deleted" }]
  )
  const failures: ItemFailure[] = [...read.failures]
  const answered = new Set([...read.events, ...read.failures].map(({ objectId }) => objectId))
  const told = readItems(nodes, returnedSchema)
  const returned = new Set(told.items.map(({ id }) => `${prefix}${id}`))
  // A list that says it goes on, or holds an item that tells no id, is not known to lack what it does not show.
  const whole = !more && told.misfits.length === 0
  for (const item of items) {
    if (answered.has(item.objectId)) continue
    // Returned, and nothing made of it: a bot's comment, or a comment on an issue that is in the trash.
    if (returned.has(item.objectId) || whole) gone.push(hidden(item))
    else failures.push({ source: SOURCE, kind: item.kind, objectId: item.objectId, reason: "unanswered" })
  }
  // An item can be newer than the second its reply was sent in: the reading is no earlier than anything it shows.
  const at = read.events.reduce((latest, { occurredAt }) => (occurredAt > latest ? occurredAt : latest), sentAt)
  return { events: read.events.filter((event) => event.op === "upsert"), gone, failures, at }
}
