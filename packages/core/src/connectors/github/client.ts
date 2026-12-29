import { z } from "zod"
import type { Clock } from "../../platform/clock"
import type { Http, RateProfile } from "../../platform/http"
import {
  AuthFailedError,
  ForbiddenError,
  RateLimitedError,
  SchemaDriftError,
  StreamGoneError,
  UnavailableError,
  type ConnectorError
} from "../errors"
import { readBody, replyError, send, type Reply, type SourceRequest, type StatusMeanings } from "../transport"
import { messageSchema, queryErrorsSchema } from "./schemas"

/** The one host of GitHub's own address. */
export const GITHUB_HOSTS: readonly string[] = ["api.github.com"]
/** How GitHub's replies tell of its rate limit: one budget for each resource a reply names, reset in seconds and waited for. */
export const GITHUB_RATE_PROFILE: RateProfile = {
  budgets: [{ resource: null, remainingHeader: "x-ratelimit-remaining", resetHeader: "x-ratelimit-reset" }],
  resourceHeader: "x-ratelimit-resource",
  resetUnit: "seconds",
  limitedUntilReset: true
}
/** The dated version of the REST API every request names. */
export const GITHUB_API_VERSION = "2026-03-10"
/** Where queries are posted: the one address of GitHub's that Kuroko sends anything but a GET. */
export const QUERY_PATH = "/graphql"
/** The shortest time a read holds back for its budget, in milliseconds: a reset that is past or cannot be read waits this long. */
export const SHORTEST_HOLD_MS = 60_000
/** The longest time a read holds back for its budget, in milliseconds: GitHub's budget is whole again within the hour. */
export const LONGEST_HOLD_MS = 3_600_000

// A token is visible ASCII with no space: anything else is no token, and one with a line break could not be sent at all.
const TOKEN = /^[\x21-\x7e]+$/
// The mark a link header puts on the page that follows, and the address before it, read apart: a mark with no address is no list's end.
const NEXT = /rel="?next\b/
const NEXT_LINK = /<([^<>]*)>\s*;\s*rel="?next\b/
// At most 15 digits: a number holds every such value exactly.
const WHOLE_NUMBER = /^\d{1,15}$/

export interface ClientOptions {
  http: Http
  clock: Clock
  /** The account's token. It is asked for before each request, and what this rejects with is passed on. */
  token(): Promise<string>
  /** Where requests go in place of GitHub's own address. */
  baseUrl?: string
}

/** What a caller says of one request beside its address: how a reply of each status is to be read. */
export interface Ask {
  /** The statuses the caller has a reading of for this request: their replies are handed back as they are. */
  reads?: readonly number[]
  /** Which statuses mean that the stream itself is gone. */
  meanings?: StatusMeanings
  /** The ETag of an earlier reply to the same address: an unchanged list then answers 304. */
  etag?: string | null
  /** Whether the request is about one item: a status nobody has a reading of is then handed back, for the item to be set aside. */
  item?: boolean
}

/** One account's way of asking GitHub: every request goes through it, and it keeps what the last reply said of the budget. */
export interface Client {
  /** Sends one GET and hands back a 2xx reply or one of a status the caller reads; throws the typed error of any other. */
  get(path: string, signal: AbortSignal, ask?: Ask): Promise<Reply>
  /** Sends one GraphQL query, which reads and never changes anything, and hands back its data; throws the typed error of a reply that failed. */
  query<T>(text: string, variables: Record<string, unknown>, schema: z.ZodType<T>, signal: AbortSignal): Promise<T>
  /** The path and query of the page a list reply says comes next, as `get` takes one; null at the list's end. */
  next(reply: Reply): string | null
  /** Until when the last reply asks this connector to hold back, by the rule of half the budget; null when it does not. */
  holdUntil(): string | null
}

function numberIn(reply: Reply, header: string): number | null {
  const text = reply.headers.get(header) ?? ""
  return WHOLE_NUMBER.test(text) ? Number(text) : null
}

/**
 * When a read may go on, if the reply left less than half its budget: the other half is the user's own tools'. It is the
 * budget's reset, held between a minute and an hour after `now`, whatever the header says.
 */
export function budgetHold(reply: Reply, now: number): string | null {
  const limit = numberIn(reply, "x-ratelimit-limit")
  const remaining = numberIn(reply, "x-ratelimit-remaining")
  if (limit === null || remaining === null || remaining * 2 >= limit) return null
  const reset = (numberIn(reply, "x-ratelimit-reset") ?? 0) * 1000
  return new Date(Math.min(Math.max(reset, now + SHORTEST_HOLD_MS), now + LONGEST_HOLD_MS)).toISOString()
}

// A secondary limit may come as a 403 that says so only in its message.
function saysRateLimit(reply: Reply): boolean {
  try {
    return /rate limit/i.test(readBody(reply, messageSchema).message)
  } catch (err) {
    // A body that is no such message says nothing: the status then decides.
    if (err instanceof SchemaDriftError) return false
    throw err
  }
}

/** The typed error of a query that failed, by the one word GitHub gives for why. */
function queryError(type: string): ConnectorError {
  if (type === "RATE_LIMITED" || type === "RATE_LIMIT") return new RateLimitedError(null)
  if (type === "FORBIDDEN" || type === "INSUFFICIENT_SCOPES") return new ForbiddenError()
  if (type === "NOT_FOUND") return new StreamGoneError()
  // A query GitHub gave up on says so with no such word: it may be answered when it is asked again.
  return new UnavailableError()
}

export function createClient({ http, clock, token, baseUrl }: ClientOptions): Client {
  const base = (baseUrl ?? `https://${GITHUB_HOSTS[0]}`).replace(/\/+$/, "")
  // What an address the server gives carries before the part `get` takes: nothing for GitHub's own address.
  const basePath = new URL(base).pathname.replace(/\/+$/, "")
  let hold: string | null = null

  async function headersOf(): Promise<Record<string, string>> {
    const secret = await token()
    if (!TOKEN.test(secret)) throw new AuthFailedError()
    return {
      accept: "application/vnd.github+json",
      authorization: `Bearer ${secret}`,
      "x-github-api-version": GITHUB_API_VERSION,
      "user-agent": "kuroko"
    }
  }

  /** The reply to one request, whatever its status, but for one that refuses it for asking too often. */
  async function ask(request: SourceRequest, signal: AbortSignal): Promise<Reply> {
    const reply = await send({ http, clock }, request, signal)
    hold = budgetHold(reply, clock.now())
    // What the seam told as a limit is one, whatever the status may be read as and whatever the body says.
    const limited = reply.limited === null ? null : replyError(reply)
    if (limited !== null) throw limited
    if (reply.status === 403 && saysRateLimit(reply)) throw new RateLimitedError(null)
    return reply
  }

  return {
    async get(path, signal, { reads = [], meanings = {}, etag = null, item = false } = {}) {
      const headers = await headersOf()
      if (etag !== null) headers["if-none-match"] = etag
      const reply = await ask({ url: `${base}${path}`, headers }, signal)
      if (reads.includes(reply.status)) return reply
      const failure = replyError(reply, meanings)
      // One item's own trouble is no reason to end a read: the caller sets that item aside.
      if (failure === null || (item && failure instanceof SchemaDriftError)) return reply
      throw failure
    },
    async query(text, variables, schema, signal) {
      const headers = { ...(await headersOf()), "content-type": "application/json" }
      const body = JSON.stringify({ query: text, variables })
      const reply = await ask({ url: `${base}${QUERY_PATH}`, method: "POST", headers, body }, signal)
      const failure = replyError(reply)
      if (failure !== null) throw failure
      // A query that failed answers 200 all the same, and says why beside its data or in its place.
      const [error] = readBody(reply, queryErrorsSchema).errors ?? []
      if (error !== undefined) throw queryError(error.type)
      return readBody(reply, z.object({ data: schema })).data
    },
    next(reply) {
      const link = reply.headers.get("link") ?? ""
      if (!NEXT.test(link)) return null
      const address = URL.parse(NEXT_LINK.exec(link)?.[1] ?? "")
      // A next page that cannot be asked for is no end of the list: a list cut short would look whole.
      if (address === null || !address.pathname.startsWith(`${basePath}/`)) throw new SchemaDriftError("headers.link")
      return `${address.pathname.slice(basePath.length)}${address.search}`
    },
    holdUntil: () => hold
  }
}
