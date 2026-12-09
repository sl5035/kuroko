import type { Clock } from "../../platform/clock"
import type { Http, RateProfile } from "../../platform/http"
import { AuthFailedError, RateLimitedError, SchemaDriftError } from "../errors"
import { readBody, replyError, send, type Reply, type StatusMeanings } from "../transport"
import { messageSchema } from "./schemas"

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

export function createClient({ http, clock, token, baseUrl }: ClientOptions): Client {
  const base = (baseUrl ?? `https://${GITHUB_HOSTS[0]}`).replace(/\/+$/, "")
  // What an address the server gives carries before the part `get` takes: nothing for GitHub's own address.
  const basePath = new URL(base).pathname.replace(/\/+$/, "")
  let hold: string | null = null
  return {
    async get(path, signal, { reads = [], meanings = {}, etag = null, item = false } = {}) {
      const secret = await token()
      if (!TOKEN.test(secret)) throw new AuthFailedError()
      const headers: Record<string, string> = {
        accept: "application/vnd.github+json",
        authorization: `Bearer ${secret}`,
        "x-github-api-version": GITHUB_API_VERSION,
        "user-agent": "kuroko"
      }
      if (etag !== null) headers["if-none-match"] = etag
      const reply = await send({ http, clock }, { url: `${base}${path}`, headers }, signal)
      hold = budgetHold(reply, clock.now())
      // What the seam told as a limit is one, whatever the status may be read as and whatever the body says.
      const limited = reply.limited === null ? null : replyError(reply)
      if (limited !== null) throw limited
      if (reply.status === 403 && saysRateLimit(reply)) throw new RateLimitedError(null)
      if (reads.includes(reply.status)) return reply
      const failure = replyError(reply, meanings)
      // One item's own trouble is no reason to end a read: the caller sets that item aside.
      if (failure === null || (item && failure instanceof SchemaDriftError)) return reply
      throw failure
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
