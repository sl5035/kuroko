import { z } from "zod"
import type { Clock } from "../../platform/clock"
import type { Http } from "../../platform/http"
import type { Logger } from "../../platform/logger"
import { personRef, type Connector, type Container } from "../contract"
import { AuthFailedError, ForbiddenError, SchemaDriftError } from "../errors"
import { createLinearClient } from "./client"
import { REQUESTS_A_BATCH } from "./items"
import { SOURCE } from "./mapping"
import { PAGE_SIZE, QUERIES } from "./queries"
import { readStream } from "./read"
import { viewerSchema } from "./schemas"
import { scopeOf, streamsOf } from "./streams"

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
    }
  }
}
