import type { z } from "zod"
import type { Clock } from "../../platform/clock"
import type { Http, RateProfile } from "../../platform/http"
import type { Logger } from "../../platform/logger"
import {
  AuthFailedError,
  CursorExpiredError,
  ForbiddenError,
  RateLimitedError,
  SchemaDriftError,
  StreamGoneError,
  UnavailableError,
  type ConnectorError
} from "../errors"
import { readBody, replyError, send, type Reply } from "../transport"
import { authTestSchema, envelopeSchema } from "./schemas"

/** The one host of Slack's Web API. A message's link goes to the workspace's own address, which only the browser opens. */
export const SLACK_HOSTS: readonly string[] = ["slack.com"]
/** Slack's replies tell of no budget: a 429 alone limits, with `retry-after` in seconds. */
export const SLACK_RATE_PROFILE: RateProfile = { budgets: [], resourceHeader: null, resetUnit: "seconds", limitedUntilReset: false }
/** The average wait between two requests of an account's conversations, in milliseconds: tiers 3 and 4 allow 50 and 100 a minute. */
export const PACE_MS = 1_500
/** The same for `users.list`, of tier 2, which allows 20 a minute. */
export const SLOW_PACE_MS = 3_000
/** How many requests an account's conversations may send at once, all of them together, before they wait. */
export const REQUESTS_AHEAD = 20

/** How a read spreads its requests: what each adds to the time owed, and how much may be owed before the next one waits. */
export interface Pace {
  stepMs: number
  aheadMs: number
}

/** A conversation's pace when the account reads `conversations` of them, so that all of them at once keep within Slack's tier. */
export function conversationPace(conversations: number): Pace {
  const sharing = Math.max(1, conversations)
  const stepMs = PACE_MS * sharing
  return { stepMs, aheadMs: (Math.max(1, Math.floor(REQUESTS_AHEAD / sharing)) - 1) * stepMs }
}

/** The people's pace: one stream, and `users.list` alone. */
export const PEOPLE_PACE: Pace = {
  stepMs: SLOW_PACE_MS,
  // As much may be owed as by one conversation read alone: at the slower step, that lets 10 requests go at once.
  aheadMs: (REQUESTS_AHEAD - 1) * PACE_MS
}

/** How long the next request must wait, in milliseconds; 0 when it may go. */
export function paceWait(paceUntil: number | null, now: number, pace: Pace): number {
  return Math.max(0, (paceUntil ?? now) - now - pace.aheadMs)
}

/** Until when the requests made so far are spread out, once one more has gone. */
export function paced(paceUntil: number | null, now: number, pace: Pace): number {
  // Time a read spent idle gives it no allowance beyond the one it started with.
  return Math.max(paceUntil ?? now, now) + pace.stepMs
}

const SCOPE = "slack"
const AUTH_TEST = "auth.test"
// A user token and no other kind: a bot's, a rotating one and a browser session's never leave the Mac.
const USER_TOKEN = /^xoxp-[A-Za-z0-9-]+$/

// Slack's errors that mean the same for every request, from the error lists of its method pages as they stood on 2026-12-06.
const AUTH_FAILED: ReadonlySet<string> = new Set([
  "not_authed",
  "invalid_auth",
  "account_inactive",
  "token_revoked",
  "token_expired",
  "two_factor_setup_required"
])
const FORBIDDEN: ReadonlySet<string> = new Set([
  "missing_scope",
  "no_permission",
  "access_denied",
  "ekm_access_denied",
  "enterprise_is_restricted",
  "team_access_not_granted",
  "not_allowed_token_type",
  "method_not_supported_for_channel_type",
  "channel_is_limited_access"
])
// A move to an Enterprise organization leaves the API "intermittently unavailable", and `accesslimited` depends on the network.
const UNAVAILABLE: ReadonlySet<string> = new Set([
  "internal_error",
  "fatal_error",
  "service_unavailable",
  "request_timeout",
  "team_added_to_org",
  "org_login_required",
  "accesslimited"
])
// The errors that mean what the request that meets one says: a conversation gone, a thread, a cursor, a person unseen.
const BY_REQUEST = [
  "channel_not_found",
  "not_in_channel",
  "thread_not_found",
  "invalid_cursor",
  "user_not_found",
  "user_not_visible"
] as const

/** A method asked with a GET: its arguments go in the address, and nothing in a body. */
export type SlackMethod =
  "users.conversations" | "conversations.info" | "conversations.history" | "conversations.replies" | "users.info" | "users.list"

/** A request's arguments, sent in the order they are written; one left undefined is not sent. */
export type SlackQuery = Readonly<Record<string, string | number | boolean | undefined>>

/**
 * What a request says each error whose meaning is its own means: its answer, handed back; its stream gone; or, for `users.list`
 * alone, its cursor expired. Such an error it says nothing of is drift, and `invalid_cursor` Slack not answering.
 */
export type ErrorMeanings = Readonly<Partial<Record<(typeof BY_REQUEST)[number], "answer" | "stream_gone" | "cursor_expired">>>

/** What every reply of Slack's holds: whether it answered, the error where it did not, and the cursor of a list's next page. */
export type Envelope = z.output<typeof envelopeSchema>

/** A reply that answered: the reply itself, for its headers and for what the caller reads of its body, and the body as read here. */
export interface SlackReply<T> {
  reply: Reply
  body: T
}

export interface SlackClientOptions {
  http: Http
  clock: Clock
  logger: Logger
  /** The account's user token, which starts `xoxp-`. It is asked for before each request, and what this rejects with is passed on. */
  userToken(): Promise<string>
  /** Where requests go in place of Slack's own address. */
  baseUrl?: string
}

/** One account's way of asking Slack's Web API: every request goes through it, and its reply is read in one order. */
export interface SlackClient {
  /**
   * Sends one GET and hands back its reply where Slack answered: `ok`, or an error that `meanings` names as the request's own
   * answer. Throws the typed error of any other reply.
   */
  get(method: SlackMethod, query: SlackQuery, meanings: ErrorMeanings, signal: AbortSignal): Promise<SlackReply<Envelope>>
  /** Asks who the token acts as, and in which workspace: a POST with no body, as Slack's page has it, and a read all the same. */
  authTest(signal: AbortSignal): Promise<SlackReply<z.output<typeof authTestSchema>>>
}

export function createSlackClient({ http, clock, logger, userToken, baseUrl }: SlackClientOptions): SlackClient {
  const api = `${(baseUrl ?? `https://${SLACK_HOSTS[0]}`).replace(/\/+$/, "")}/api`

  async function ask(
    method: SlackMethod | typeof AUTH_TEST,
    url: string,
    meanings: ErrorMeanings,
    signal: AbortSignal
  ): Promise<SlackReply<Envelope>> {
    const token = await userToken()
    if (!USER_TOKEN.test(token)) throw new AuthFailedError()
    const headers = { authorization: `Bearer ${token}` }
    const reply = await send({ http, clock }, { url, method: method === AUTH_TEST ? "POST" : "GET", headers }, signal)
    logger.debug(SCOPE, "request", { method, status: reply.status })
    return { reply, body: envelopeOf(reply, meanings) }
  }

  return {
    get(method, query, meanings, signal) {
      const written = new URLSearchParams()
      for (const [name, value] of Object.entries(query)) if (value !== undefined) written.append(name, String(value))
      const search = written.toString()
      return ask(method, `${api}/${method}${search === "" ? "" : `?${search}`}`, meanings, signal)
    },
    async authTest(signal) {
      const { reply } = await ask(AUTH_TEST, `${api}/${AUTH_TEST}`, {}, signal)
      return { reply, body: readBody(reply, authTestSchema) }
    }
  }
}

/**
 * The envelope of a reply Slack answered, or throws the typed error the reply stands for. Only the body of a 2xx is read:
 * Slack answers 200 to whatever it read, its own failures among them, and a 429 to a request it limits.
 */
function envelopeOf(reply: Reply, meanings: ErrorMeanings): Envelope {
  const failed = replyError(reply)
  if (failed !== null) throw failed
  const envelope = readBody(reply, envelopeSchema)
  const failure = envelope.ok ? null : errorOf(envelope.error, meanings)
  if (failure !== null) throw failure
  return envelope
}

/** The typed error an error of Slack's stands for; null for one the request names as its own answer. The classes take no text. */
function errorOf(error: string | undefined, meanings: ErrorMeanings): ConnectorError | null {
  if (error === "ratelimited") return new RateLimitedError(null)
  if (error === undefined) return new SchemaDriftError("error")
  if (AUTH_FAILED.has(error)) return new AuthFailedError()
  if (FORBIDDEN.has(error)) return new ForbiddenError()
  if (UNAVAILABLE.has(error)) return new UnavailableError()
  const named = BY_REQUEST.find((code) => code === error)
  const meaning = named === undefined ? undefined : meanings[named]
  if (meaning === "answer") return null
  if (meaning === "stream_gone") return new StreamGoneError()
  if (meaning === "cursor_expired") return new CursorExpiredError()
  // A cursor Slack itself gave a moment ago, refused on a request with no reading of it: Slack's trouble, not the reply's shape.
  if (error === "invalid_cursor") return new UnavailableError()
  return new SchemaDriftError("error")
}
