import { z } from "zod"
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
// Of the keys a schema names, a path tells only a plain name: its parts are joined by dots, and it is logged.
const PLAIN_KEY = /^[A-Za-z_][A-Za-z0-9_]{0,63}$/
// A position in a list: the greatest a list has is a number of ten digits.
const POSITION = /^\d{1,10}$/

/** One request to a source. Every request reads, but one: the revocation of Kuroko's own Google grant when its account is removed. */
export interface SourceRequest {
  /** The whole address, built on the connector's `baseUrl` or else on its source's own. */
  url: string
  /** GET when omitted. A POST goes only to an address the connector declares as a read, or to that revocation. */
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
  // Built before anything is sent: a request that cannot be written is the connector's mistake, never the source's failure.
  const asked = requestOf(request)
  const limit = new AbortController()
  const cancelLimit = clock.setTimeout(() => limit.abort(), REQUEST_LIMIT_MS)
  try {
    const response = await http.fetch(asked, { signal: AbortSignal.any([signal, limit.signal]) })
    const body = await response.text()
    // A reply that is whole when the call-off comes is no seam's to end, and a read that was called off hands nothing back.
    signal.throwIfAborted()
    return { status: response.status, headers: response.headers, body, limited: http.limited(response) }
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

/**
 * The reply's body as the schema reads it; SchemaDriftError, with the path that did not fit, for one that is no JSON or does not fit.
 * The path tells a key only where the schema itself names it, and a position in a list: the key of a map is told as `?`.
 */
export function readBody<T>(reply: Reply, schema: z.ZodType<T>): T {
  const parsed = schema.safeParse(jsonOf(reply.body))
  if (!parsed.success) throw new SchemaDriftError(pathOf(schema, parsed.error))
  return parsed.data
}

/**
 * Each item of a page read by its own schema: those that fit, in their order, and apart from them each one that did not.
 * A misfit's path is told as `readBody` tells one: the key of a map, which is a source's own text, is never in it.
 */
export function readItems<T>(items: readonly unknown[], schema: z.ZodType<T>): { items: T[]; misfits: Misfit[] } {
  const fits: T[] = []
  const misfits: Misfit[] = []
  items.forEach((item, index) => {
    const parsed = schema.safeParse(item)
    if (parsed.success) fits.push(parsed.data)
    else misfits.push({ index, item, path: pathOf(schema, parsed.error) })
  })
  return { items: fits, misfits }
}

/**
 * `path` when it has the form a misfit's path is told in: plain keys, positions and `?` joined by dots, or `(root)`. Else null:
 * a SchemaDriftError carries its path by its thrower's word alone, and whoever logs one keeps it only in this form.
 */
export function keptPath(path: string): string | null {
  if (path === "(root)") return path
  return path.split(".").every((part) => part === "?" || POSITION.test(part) || PLAIN_KEY.test(part)) ? path : null
}

/** When the source says it sent the reply, of the form every time has; SchemaDriftError for a reply with no `date` that can be read. */
export function serverDate(reply: Reply): string {
  const sentAt = httpDate(reply.headers.get("date"))
  if (sentAt === null) throw new SchemaDriftError("headers.date")
  return new Date(sentAt).toISOString()
}

/** A text read as JSON; undefined, which no JSON text gives, for one that is none. */
export function jsonOrNothing(text: string): unknown {
  try {
    return JSON.parse(text)
  } catch {
    // The parser's message quotes the text, which may be a source's: what is no JSON is read as nothing, and none of it is kept.
    return undefined
  }
}

/** The request as the runtime writes it; KurokoError, in words that quote nothing of it, for one the runtime cannot write. */
function requestOf({ url, method = "GET", headers, body }: SourceRequest): Request {
  try {
    return new Request(url, { method, headers, body })
  } catch {
    // The runtime's message quotes a header's value, which may be the credential, or the address: it is not kept as the cause.
    throw new KurokoError("the request cannot be written: its address, its method, a header or its body is not what a request can hold")
  }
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

/** A schema that reads one member of a value, and whether the schema of that value names the member itself. */
interface Member {
  named: boolean
  schema: z.core.$ZodType
}

/**
 * Where a value first broke its schema: a key where the schema itself names it, a position in a list, and `?` for any
 * other part, which may be a source's own text. `(root)` for the value itself.
 */
function pathOf(schema: z.core.$ZodType, error: z.ZodError): string {
  const told: string[] = []
  let readers = [schema]
  for (const part of error.issues[0]?.path ?? []) {
    const members = readers.flatMap((reader) => membersOf(reader, part))
    const plain = typeof part === "number" || (typeof part === "string" && PLAIN_KEY.test(part))
    told.push(plain && members.some((member) => member.named) ? String(part) : "?")
    readers = members.map((member) => member.schema)
  }
  return told.join(".") || "(root)"
}

/** What reads the member that `part` names of the value a schema reads; nothing where the schema says nothing of such a member. */
function membersOf(schema: z.core.$ZodType, part: PropertyKey): Member[] {
  if (schema instanceof z.core.$ZodObject) {
    const { shape, catchall } = schema._zod.def
    const own = typeof part === "string" && Object.hasOwn(shape, part) ? shape[part] : undefined
    if (own !== undefined) return [{ named: true, schema: own }]
    return catchall === undefined ? [] : [{ named: false, schema: catchall }]
  }
  if (schema instanceof z.core.$ZodRecord) return [{ named: false, schema: schema._zod.def.valueType }]
  if (schema instanceof z.core.$ZodArray) return typeof part === "number" ? [{ named: true, schema: schema._zod.def.element }] : []
  if (schema instanceof z.core.$ZodTuple) {
    const item = typeof part === "number" ? (schema._zod.def.items[part] ?? schema._zod.def.rest) : null
    return item === null ? [] : [{ named: true, schema: item }]
  }
  return innerOf(schema).flatMap((inner) => membersOf(inner, part))
}

/** The schemas that read the very value a schema reads: what it wraps, joins or chooses among. */
function innerOf(schema: z.core.$ZodType): readonly z.core.$ZodType[] {
  if (schema instanceof z.core.$ZodUnion) return schema._zod.def.options
  if (schema instanceof z.core.$ZodIntersection) return [schema._zod.def.left, schema._zod.def.right]
  if (schema instanceof z.core.$ZodPipe) return [schema._zod.def.in, schema._zod.def.out]
  if (schema instanceof z.core.$ZodLazy) return [schema._zod.def.getter()]
  const { def } = schema._zod
  return "innerType" in def && def.innerType instanceof z.core.$ZodType ? [def.innerType] : []
}
