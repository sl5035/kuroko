import { z } from "zod"
import type { Clock } from "../../platform/clock"
import type { Http } from "../../platform/http"
import type { Logger } from "../../platform/logger"
import type { Connector } from "../contract"
import { StreamGoneError } from "../errors"
import { fetchPages } from "./byId"
import { checkCredential } from "./check"
import { createNotionClient } from "./client"
import { listPages } from "./listing"
import { notionId, SOURCE } from "./names"
import { pollStream } from "./poll"
import { firstRead, PAGE_SIZE, readStreamCursor, type StreamSeams } from "./stream"

// The shortest wait between two polls of a stream, in seconds: while the chosen page is out of the trash, a poll asks three times
// at least, and once more for each database.
const POLL_SECONDS = 300

/** An account's own options. No user sets one: `pageSize` is for a recording of a workspace too small to fill a page. */
export const notionOptionsSchema = z.strictObject({ pageSize: z.int().min(1).max(PAGE_SIZE).optional() })

export interface NotionConnectorOptions {
  http: Http
  clock: Clock
  logger: Logger
  /** The account's token. It is asked for before each request, and what this rejects with is passed on. */
  token(): Promise<string>
  /** The pages to read, each by its id: the containers the account chose. */
  pages: readonly string[]
  /** A page last edited before this is read for what lies under it and stored as nothing; null stores everything. */
  since: string | null
  /** The results a page of a search or a query holds, and the most ids a page of a listing names; a hundred when omitted. */
  pageSize?: number
  /** Where requests go in place of Notion's own address. */
  baseUrl?: string
}

/** Builds the connector to Notion's API for one account: one token, and the pages it chose. */
export function createNotionConnector(options: NotionConnectorOptions): Connector {
  const client = createNotionClient(options)
  const { clock, since, pageSize } = options
  const seams: StreamSeams = { client, clock, since, pageSize }
  // A page is a stream by its id in the one form kept: any other text could never be put in an address.
  const streams = options.pages.filter((page) => notionId(page) === page)

  /** The chosen page a stream reads; a name that is none of the account's streams is a stream that is not there. */
  function ownRoot(stream: string): string {
    if (!streams.includes(stream)) throw new StreamGoneError()
    return stream
  }

  return {
    source: SOURCE,
    capabilities: { incremental: true, fidelity: "upsert", push: false, listed: ["document"], pollSeconds: POLL_SECONDS },
    check: (signal) => checkCredential(client, options.pages, signal),
    streams: () => Promise.resolve([...streams]),
    // A stream's name is read inside each read: one that is none of the account's then rejects, and nothing throws at the call.
    async *sync(stream, cursor, window, signal) {
      const root = ownRoot(stream)
      const read = readStreamCursor(cursor, root)
      yield* read.through === null ? firstRead(seams, root, read, window, signal) : pollStream(seams, root, read, window, signal)
    },
    async fetch(stream, items, signal) {
      return fetchPages(seams, ownRoot(stream), items, signal)
    },
    async *listIds(stream, cursor, signal) {
      yield* listPages(seams, ownRoot(stream), cursor, signal)
    }
  }
}
