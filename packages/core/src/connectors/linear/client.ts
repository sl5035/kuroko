import { z } from "zod"
import type { Clock } from "../../platform/clock"
import type { Http, RateProfile } from "../../platform/http"
import type { Logger } from "../../platform/logger"
import { AuthFailedError, ForbiddenError, RateLimitedError, SchemaDriftError, UnavailableError, type ConnectorError } from "../errors"
import { readBody, replyError, send, type Reply } from "../transport"
import type { LinearQuery } from "./queries"

/** The one host of Linear's API. Links to items go to linear.app, which only the browser opens. */
export const LINEAR_HOSTS: readonly string[] = ["api.linear.app"]

/** Linear counts requests and complexity points; both refill all the time, so their resets are stored and never waited for. */
export const LINEAR_RATE_PROFILE: RateProfile = {
  budgets: [
    { resource: "requests", remainingHeader: "x-ratelimit-requests-remaining", resetHeader: "x-ratelimit-requests-reset" },
    { resource: "complexity", remainingHeader: "x-ratelimit-complexity-remaining", resetHeader: "x-ratelimit-complexity-reset" }
  ],
  resourceHeader: null,
  resetUnit: "milliseconds",
  limitedUntilReset: false
}

const SCOPE = "linear"
const HOUR_MS = 3_600_000
// Linear's two budgets, by the names the rate profile gives them. A reply tells the size of each in a header of that name.
const BUDGETS = ["requests", "complexity"] as const
/** The requests Linear's page on rate limiting gives a personal key in an hour: the budget's size until a reply tells another. */
export const PUBLISHED_REQUESTS_AN_HOUR = 2_500
/** The complexity points that page gives a personal key in an hour. */
export const PUBLISHED_POINTS_AN_HOUR = 3_000_000
const PUBLISHED_SIZES = { requests: PUBLISHED_REQUESTS_AN_HOUR, complexity: PUBLISHED_POINTS_AN_HOUR }
// What `extensions.type` holds when Linear says that it failed itself: the same query may be answered when it is asked again.
const OWN_FAILURES: ReadonlySet<string> = new Set(["internal error", "network error", "lock timeout", "bootstrap error"])

// One of the two words Linear tells a failure by. A member that is missing, or is no text, is read as no word.
const wordSchema = z.string().catch("")
/**
 * What a reply's body says of a failure, beside its data or in its place. An entry of another shape is read as one that tells
 * no word, and nothing else of an entry is read: its messages are Linear's own text.
 */
const errorsSchema = z.object({
  errors: z
    .array(z.object({ extensions: z.object({ code: wordSchema, type: wordSchema }) }).catch({ extensions: { code: "", type: "" } }))
    .optional()
})

export interface LinearClientOptions {
  http: Http
  clock: Clock
  logger: Logger
  /** The account's API key. Every request asks for it first, and passes on what this rejects with. */
  apiKey(): Promise<string>
  /** Where requests go in place of Linear's own address. */
  baseUrl?: string
}

/** One read's way of asking Linear: it sends one query at a time and counts what it sent. */
export interface LinearClient {
  /** Sends one query and returns the reply's `data` as the schema reads it; throws the typed error of a reply that failed. */
  ask<T>(query: LinearQuery, variables: Record<string, unknown>, schema: z.ZodType<T>, signal: AbortSignal): Promise<T>
  /** The reply that came last, whatever it said; null before the first. */
  lastReply(): Reply | null
  /** How many requests the client has sent. */
  sent(): number
  /** When a query of `points` may be sent with half of each budget left, in the form every time has; null when it may be sent now. */
  resumeAt(points: number): string | null
}

export function createLinearClient({ http, clock, logger, apiKey, baseUrl }: LinearClientOptions): LinearClient {
  const url = `${(baseUrl ?? `https://${LINEAR_HOSTS[0]}`).replace(/\/+$/, "")}/graphql`
  // The seam keeps what is left of a budget by the host that said it: a stand-in's when the requests go to one.
  const host = new URL(url).host
  // The size of each budget as the replies to this client said it: Linear gives a workspace on a larger plan more.
  const limits = new Map<(typeof BUDGETS)[number], number>()
  let sent = 0
  let last: Reply | null = null
  return {
    async ask(query, variables, schema, signal) {
      // Linear takes a key as it is, with no `Bearer` before it. Without the content type the body would leave as plain text.
      const headers = { authorization: await apiKey(), "content-type": "application/json" }
      // Counted before it is known how the request ends: one that got no reply was made all the same.
      sent += 1
      const reply = await send(
        { http, clock },
        { url, method: "POST", headers, body: JSON.stringify({ query: query.text, variables }) },
        signal
      )
      last = reply
      for (const budget of BUDGETS) {
        const limit = wholeNumber(reply.headers.get(`x-ratelimit-${budget}-limit`))
        // A reply that tells no size, or a size of nought, leaves what was known: nothing is a half of nought.
        if (limit !== null && limit > 0) limits.set(budget, limit)
      }
      // What Linear counted for the query stands beside what the connector counted for it, to be compared by hand.
      const complexity = wholeNumber(reply.headers.get("x-complexity"))
      logger.debug(SCOPE, "request", { query: query.name, status: reply.status, points: query.points, complexity })
      return dataOf(reply, schema)
    },
    lastReply: () => last,
    sent: () => sent,
    resumeAt(points) {
      const needs = { requests: 1, complexity: points }
      const now = clock.now()
      const waits = BUDGETS.map((budget) => {
        const { remaining, resetAt } = http.rateLimit(host, budget)
        if (remaining === null) return 0
        const told = limits.get(budget)
        if (told !== undefined) return waitMs(told / 2 - (remaining - needs[budget]), told)
        // Before a reply told this client a size, what is left may be what an earlier call was told. Linear dates a reset an
        // hour after the request it answers, so the wait is counted from then: counted anew, a held call would never go.
        if (resetAt === null) return 0
        const size = PUBLISHED_SIZES[budget]
        return waitMs(size / 2 - (remaining - needs[budget]), size) - Math.max(now - (resetAt - HOUR_MS), 0)
      })
      const wait = Math.max(...waits)
      return wait > 0 ? new Date(now + wait).toISOString() : null
    }
  }
}

/**
 * The reply's `data` as the schema reads it, or throws the typed error the reply stands for. Of a failure, only the body of
 * a 2xx and of a 400 is read: any other reply is told by the seam's word on a limit, and then by its status.
 */
function dataOf<T>(reply: Reply, schema: z.ZodType<T>): T {
  const { status } = reply
  // Linear writes these two bodies, and the seam tells neither status as a limit. A gateway's page, read first, would be drift.
  if ((status >= 200 && status < 300) || status === 400) {
    const first = readBody(reply, errorsSchema).errors?.[0]
    if (first !== undefined) throw errorOf(first.extensions)
  }
  const failed = replyError(reply)
  if (failed !== null) throw failed
  return readBody(reply, z.object({ data: schema })).data
}

/** The typed error the first entry of a reply's `errors` stands for. The classes take no text, so nothing Linear said is in it. */
function errorOf({ code, type }: { code: string; type: string }): ConnectorError {
  if (code === "RATELIMITED" || type === "ratelimited") return new RateLimitedError(null)
  if (code === "AUTHENTICATION_ERROR" || type === "authentication error") return new AuthFailedError()
  if (code === "FORBIDDEN" || type === "forbidden") return new ForbiddenError()
  if (OWN_FAILURES.has(type)) return new UnavailableError()
  // A query that Linear's schema refuses ends here: the connector's query no longer fits, which is never an empty page.
  return new SchemaDriftError("errors.0.extensions.code")
}

/**
 * How long a budget takes to gain `short`, in milliseconds: it refills evenly, all of `limit` in an hour. The product comes
 * first: divided first, a wait of a whole number of milliseconds can come out a hair above itself and be rounded up.
 */
function waitMs(short: number, limit: number): number {
  return Math.ceil((short * HOUR_MS) / limit)
}

/** The whole number a header holds; null for no header, and for one that holds anything else or more digits than a number keeps exactly. */
function wholeNumber(text: string | null): number | null {
  return text !== null && /^\d{1,15}$/.test(text) ? Number(text) : null
}
