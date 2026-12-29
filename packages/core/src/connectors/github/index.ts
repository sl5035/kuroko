import { z } from "zod"
import type { Clock } from "../../platform/clock"
import type { Http } from "../../platform/http"
import type { Logger } from "../../platform/logger"
import type { Connector } from "../contract"
import { StreamGoneError } from "../errors"
import { fetchItems, listIds } from "./byId"
import { checkCredential } from "./check"
import { createClient } from "./client"
import { createCodeReader } from "./code"
import { syncFeed } from "./feed"
import { SOURCE } from "./names"
import { createRowReader } from "./rows"
import { githubTime, PAGE_SIZE, placeOf, streamsOf, type Place } from "./streams"

export interface GithubConnectorOptions {
  http: Http
  clock: Clock
  logger: Logger
  /** The account's token. It is asked for before each request, and what this rejects with is passed on. */
  token(): Promise<string>
  /** The repositories to read, each by its id. */
  repositories: readonly string[]
  /** Nothing that last changed before this is read; null reads everything. */
  since: string | null
  /** The rows a page of a list holds; a hundred when omitted. */
  pageSize?: number
  /** Where requests go in place of GitHub's own address. */
  baseUrl?: string
}

/**
 * An account's own options. No user sets one: `pageSize` is for a recording of a repository too small to fill a page.
 * A token reads one owner's repositories, so each owner is an account of its own.
 */
export const githubOptionsSchema = z.strictObject({ pageSize: z.int().min(1).max(PAGE_SIZE).optional() })

/** Builds the connector to GitHub's REST API for one account: one token, and the repositories it chose. */
export function createGithubConnector(options: GithubConnectorOptions): Connector {
  const client = createClient(options)
  const rows = createRowReader(client, options.logger)
  const since = githubTime(options.since)
  const { pageSize } = options
  const streams = streamsOf(options.repositories)

  /** Where one of the account's streams reads; a name that is none of them is a stream that is not there. */
  function ownPlace(stream: string): Place {
    if (!streams.includes(stream)) throw new StreamGoneError()
    return placeOf(stream)
  }

  return {
    source: SOURCE,
    capabilities: { incremental: true, fidelity: "upsert", push: false, listed: ["issue", "pull_request", "comment"], pollSeconds: 120 },
    check: (signal) => checkCredential(client, options.repositories, signal),
    streams: () => Promise.resolve([...streams]),
    // A stream's name is read inside each read: one that is none of the account's then rejects, and nothing throws at the call.
    async *sync(stream, cursor, window, signal) {
      yield* syncFeed({ client, rows, since, pageSize }, ownPlace(stream), cursor, window, signal)
    },
    async fetch(stream, items, signal) {
      return fetchItems({ client, rows }, ownPlace(stream), items, signal)
    },
    async *listIds(stream, cursor, signal) {
      yield* listIds({ client, pageSize }, ownPlace(stream), cursor, signal)
    },
    code: createCodeReader(client)
  }
}
