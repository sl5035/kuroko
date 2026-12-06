import type { Clock } from "../platform/clock"
import { KurokoError } from "../platform/errors"
import type { Http, RateLimited } from "../platform/http"
import {
  AuthFailedError,
  CursorExpiredError,
  ForbiddenError,
  RateLimitedError,
  SchemaDriftError,
  StreamGoneError,
  UnavailableError,
  type ConnectorError
} from "./errors"

/** The longest one request to a source may take from its start to the end of its reply's body, in milliseconds. */
export const REQUEST_LIMIT_MS = 30_000

/** One request to a source. Every request is a read, so there is no method that writes. */
export interface SourceRequest {
  /** The whole address, built on the connector's `baseUrl` or else on its source's own. */
  url: string
  /** GET when omitted. A POST goes only to an address the connector declares as a read. */
  method?: "GET" | "POST"
  headers?: Record<string, string>
  body?: string
}

/** A source's reply, read whole inside its request's time limit. */
export interface Reply {
  status: number
  headers: Headers
  /** The body as text; empty when the reply has none. */
  body: string
  /** What the HTTP seam made of the reply when, by its host's rate profile, it refuses the request for asking too often. */
  limited: RateLimited | null
}

/** What a connector says a status means for the request it made, where no status says so by itself. */
export type StatusMeanings = Readonly<Partial<Record<number, "cursor_expired" | "stream_gone">>>

/**
 * Sends one request and resolves with its reply once the body is read, whatever its status. Rejects with the signal's reason
 * when the read is called off, and with UnavailableError when the source is not reached or its reply is not whole in time.
 */
export async function send(seams: { http: Http; clock: Clock }, request: SourceRequest, signal: AbortSignal): Promise<Reply> {
  signal.throwIfAborted()
  const { http, clock } = seams
  const { url, method = "GET", headers, body } = request
  // Built before anything is sent: a request that cannot be written is the connector's mistake, never the source's failure.
  const asked = new Request(url, { method, headers, body })
  const limit = new AbortController()
  const cancelLimit = clock.setTimeout(() => limit.abort(), REQUEST_LIMIT_MS)
  try {
    const response = await http.fetch(asked, { signal: AbortSignal.any([signal, limit.signal]) })
    return { status: response.status, headers: response.headers, body: await response.text(), limited: http.limited(response) }
  } catch (err) {
    // Being called off is no failure of the source, and what Kuroko itself refused never reached it.
    signal.throwIfAborted()
    if (err instanceof KurokoError) throw err
    throw new UnavailableError()
  } finally {
    cancelLimit()
  }
}

/**
 * The typed error a reply stands for, or null for a 2xx. `meanings` is the connector's word on which status means that its
 * cursor or its stream is gone; a status nobody has a reading of is SchemaDriftError at `status`.
 */
export function replyError(reply: Reply, meanings: StatusMeanings = {}): ConnectorError | null {
  const { status, limited } = reply
  if (limited !== null) return new RateLimitedError(limited.retryAt, limited.resource)
  if (status === 429) return new RateLimitedError(null)
  const meaning = meanings[status]
  if (meaning === "cursor_expired") return new CursorExpiredError()
  if (meaning === "stream_gone") return new StreamGoneError()
  if (status === 401) return new AuthFailedError()
  if (status === 403) return new ForbiddenError()
  if (status >= 500) return new UnavailableError()
  if (status >= 200 && status < 300) return null
  return new SchemaDriftError("status")
}
