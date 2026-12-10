import type { Clock } from "../../platform/clock"
import { KurokoError } from "../../platform/errors"
import type { Http, RateProfile } from "../../platform/http"
import type { Logger } from "../../platform/logger"
import { AuthFailedError, ForbiddenError, SchemaDriftError } from "../errors"
import { readBody, replyError, send, type Reply, type StatusMeanings } from "../transport"
import { errorSchema } from "./schemas"

/** The one host of Notion's API. Links to pages go to app.notion.com, which only the browser opens; file addresses are never fetched. */
export const NOTION_HOSTS: readonly string[] = ["api.notion.com"]
/** Notion tells no budget in its headers: only a 429, with `retry-after` in whole seconds, refuses for asking too often. */
export const NOTION_RATE_PROFILE: RateProfile = { budgets: [], resourceHeader: null, resetUnit: "seconds", limitedUntilReset: false }
/** The dated version of Notion's API every request names. */
export const NOTION_VERSION = "2026-12-01"

export type NotionRead = "me" | "user" | "search" | "dataSource" | "query" | "page" | "markdown" | "block"

/** The only requests the connector can send, each a read. A token can also write, so every other request is refused before it is sent. */
export const NOTION_READS: Readonly<Record<NotionRead, { method: "GET" | "POST"; path: RegExp }>> = {
  me: { method: "GET", path: /^\/v1\/users\/me$/ },
  user: { method: "GET", path: /^\/v1\/users\/[0-9a-f]{32}$/ },
  search: { method: "POST", path: /^\/v1\/search$/ },
  dataSource: { method: "GET", path: /^\/v1\/data_sources\/[0-9a-f]{32}$/ },
  query: { method: "POST", path: /^\/v1\/data_sources\/[0-9a-f]{32}\/query$/ },
  page: { method: "GET", path: /^\/v1\/pages\/[0-9a-f]{32}$/ },
  markdown: { method: "GET", path: /^\/v1\/pages\/[0-9a-f]{32}\/markdown$/ },
  block: { method: "GET", path: /^\/v1\/blocks\/[0-9a-f]{32}$/ }
}

const SCOPE = "notion"
const READS = Object.keys(NOTION_READS) as NotionRead[]
// A token is visible ASCII with no space: anything else is no token, and one with a line break could not be sent at all.
const TOKEN = /^[\x21-\x7e]+$/
// The limit Notion names when it has restricted a connection's access: asking again later is answered the same.
const BLOCKED = "public_api_request_blocked"

/** Thrown for a request that is none of the eight reads. Nothing was sent, and the token was not asked for. */
export class RefusedRequestError extends KurokoError {}

export interface NotionClientOptions {
  http: Http
  clock: Clock
  logger: Logger
  /** The account's token. It is asked for before each request, and what this rejects with is passed on. */
  token(): Promise<string>
  /** Where requests go in place of Notion's own address. */
  baseUrl?: string
}

/** What a caller says of one request beside its method and its path. */
export interface Ask {
  /** What follows the path's `?`, as it is to be sent. */
  query?: string
  /** A POST's body: its members leave in the order they were written. */
  body?: Readonly<Record<string, unknown>>
  /** The statuses the caller has a reading of for this request: their replies are handed back as they are. */
  reads?: readonly number[]
  /** Which statuses mean that the stream's cursor, or the stream itself, is gone. */
  meanings?: StatusMeanings
}

/** One account's way of asking Notion: every request goes through it, and only the eight reads leave it. */
export interface NotionClient {
  /** Sends one of the eight reads and hands back a 2xx reply or one of a status the caller reads; throws the typed error of any other. */
  ask(method: string, path: string, signal: AbortSignal, ask?: Ask): Promise<Reply>
  /** How many requests the client has sent. */
  sent(): number
}

/** Which of the eight reads a request is, by its method and its path; null for any other request. */
export function readOf(method: string, path: string): NotionRead | null {
  return READS.find((read) => NOTION_READS[read].method === method && NOTION_READS[read].path.test(path)) ?? null
}

/** Whether a reply is Notion's word that it restricted this connection's access, which no wait lifts. */
function blocked(reply: Reply): boolean {
  if (reply.status !== 429) return false
  try {
    return readBody(reply, errorSchema).additional_data?.rate_limit_reason === BLOCKED
  } catch (err) {
    // A body that is no failure of Notion's names no reason: the 429 is then a limit like any other.
    if (err instanceof SchemaDriftError) return false
    throw err
  }
}

export function createNotionClient({ http, clock, logger, token, baseUrl }: NotionClientOptions): NotionClient {
  const base = (baseUrl ?? `https://${NOTION_HOSTS[0]}`).replace(/\/+$/, "")
  let sent = 0
  return {
    async ask(method, path, signal, { query, body, reads = [], meanings = {} } = {}) {
      const read = readOf(method, path)
      if (read === null) throw new RefusedRequestError("a request that is none of the eight reads of Notion was refused before it was sent")
      const secret = await token()
      if (!TOKEN.test(secret)) throw new AuthFailedError()
      const posts = NOTION_READS[read].method === "POST"
      const headers: Record<string, string> = { authorization: `Bearer ${secret}`, "notion-version": NOTION_VERSION }
      // Without the content type, a POST's body would leave as plain text.
      if (posts) headers["content-type"] = "application/json"
      const url = query === undefined ? `${base}${path}` : `${base}${path}?${query}`
      // Counted before it is known how the request ends: one that got no reply was made all the same.
      sent += 1
      const reply = await send(
        { http, clock },
        { url, method: NOTION_READS[read].method, headers, body: posts ? JSON.stringify(body) : undefined },
        signal
      )
      logger.debug(SCOPE, "request", { read, status: reply.status })
      if (blocked(reply)) throw new ForbiddenError()
      // What the seam told as a limit is one, whatever the status may be read as.
      const limited = reply.limited === null ? null : replyError(reply)
      if (limited !== null) throw limited
      if (reads.includes(reply.status)) return reply
      const failure = replyError(reply, meanings)
      if (failure !== null) throw failure
      return reply
    },
    sent: () => sent
  }
}
