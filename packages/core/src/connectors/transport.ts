import type { z } from "zod"
import type { Clock } from "../platform/clock"
import { KurokoError } from "../platform/errors"
import { httpDate, type Http, type RateLimited } from "../platform/http"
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
// A key that is not a plain name could be a source's own text, as the key of a map is: it is told as a mark.
const PLAIN_KEY = /^[A-Za-z_][A-Za-z0-9_]{0,63}$/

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

/** An item of a page that did not fit its schema. */
export interface Misfit {
  /** The item's place in the page, counted from zero. */
  index: number
  /** The item as the source sent it, for the connector to name the failure by. It is content: never logged. */
  item: unknown
  /** Where the item did not fit, in the schema's own keys and positions: never a value. */
  path: string
}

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
  if (status >= 200 && status < 300) return null
  const meaning = meanings[status]
  if (meaning === "cursor_expired") return new CursorExpiredError()
  if (meaning === "stream_gone") return new StreamGoneError()
  if (status === 401) return new AuthFailedError()
  if (status === 403) return new ForbiddenError()
  if (status >= 500) return new UnavailableError()
  return new SchemaDriftError("status")
}

/** The reply's body as the schema reads it; SchemaDriftError, with the path that did not fit, for one that is no JSON or does not fit. */
export function readBody<T>(reply: Reply, schema: z.ZodType<T>): T {
  const parsed = schema.safeParse(jsonOf(reply.body))
  if (!parsed.success) throw new SchemaDriftError(pathOf(parsed.error))
  return parsed.data
}

/** Each item of a page read by its own schema: those that fit, in their order, and apart from them each one that did not. */
export function readItems<T>(items: readonly unknown[], schema: z.ZodType<T>): { items: T[]; misfits: Misfit[] } {
  const fits: T[] = []
  const misfits: Misfit[] = []
  items.forEach((item, index) => {
    const parsed = schema.safeParse(item)
    if (parsed.success) fits.push(parsed.data)
    else misfits.push({ index, item, path: pathOf(parsed.error) })
  })
  return { items: fits, misfits }
}

/** When the source says it sent the reply, of the form every time has; SchemaDriftError for a reply with no `date` that can be read. */
export function serverDate(reply: Reply): string {
  const sentAt = httpDate(reply.headers.get("date"))
  if (sentAt === null) throw new SchemaDriftError("headers.date")
  return new Date(sentAt).toISOString()
}

/** The body as JSON; SchemaDriftError at the root for a body that is none, whatever the schema would take. */
function jsonOf(text: string): unknown {
  try {
    return JSON.parse(text)
  } catch {
    // The parser's message quotes the body, so it is not kept as the cause.
    throw new SchemaDriftError("(root)")
  }
}

/** Where a value first broke its schema, from the schema's keys and positions only: `(root)` for the value itself. */
function pathOf(error: z.ZodError): string {
  const path = error.issues[0]?.path ?? []
  return (
    path.map((part) => (typeof part === "number" || (typeof part === "string" && PLAIN_KEY.test(part)) ? String(part) : "?")).join(".") ||
    "(root)"
  )
}
