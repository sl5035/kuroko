import { z } from "zod"
import type { Clock } from "./clock"
import { KurokoError } from "./errors"
import type { Logger } from "./logger"

export type Fetch = typeof globalThis.fetch

/** The hosts the core may talk to, as `host` or `host:port`; each enabled provider and source adds its own. */
export interface AllowList {
  /** `profile` says how the host's responses tell of its rate limit; allowing a host again replaces what was said of it. */
  allow(host: string, profile?: RateProfile | null): void
  revoke(host: string): void
  has(host: string): boolean
  hosts(): string[]
  /** The profile the host was allowed with, on this list or else in a part of it; null for a host that has none. */
  profile(host: string): RateProfile | null
  /**
   * A list of its own for one part of the core, whose hosts this list holds too. What the part revokes is its own
   * alone: a host that was also allowed on this list, or in another part of it, stays.
   */
  part(): AllowList
}

/** What a host's response headers last said about its rate limit; times are epoch milliseconds. */
export interface RateLimitState {
  remaining: number | null
  resetAt: number | null
  retryAt: number | null
}

/** What a response that refuses a request for asking too often says of the refusal. */
export interface RateLimited {
  /** When the host may be asked again, in epoch milliseconds; null when the response named no time that is kept. */
  retryAt: number | null
  /** The budget the response left nothing of, as the host's profile names it; null when it told of none, or named none. */
  resource: string | null
}

/** One budget a source counts requests against, and the response headers that tell of it. */
export interface RateBudget {
  /** The name the budget's state is asked for by; null when each response names it itself, in the profile's `resourceHeader`. */
  resource: string | null
  /** The header that says how much of the budget is left. */
  remainingHeader: string
  /** The header that says when the budget is whole again; null when the source sends none. */
  resetHeader: string | null
}

/** How one source's responses tell of its rate limit: plain data, declared beside the source's connector and read by the HTTP seam. */
export interface RateProfile {
  budgets: readonly RateBudget[]
  /** The header in which a response names the budget it counted against; null for a source whose budgets have fixed names. */
  resourceHeader: string | null
  /** The unit of every reset header: seconds or milliseconds since 1970. */
  resetUnit: "seconds" | "milliseconds"
  /**
   * Whether a 403 or a 429 that leaves nothing of a budget means "limited until that budget's reset". False for a
   * budget that refills all the time: its reset is stored, and never waited for.
   */
  limitedUntilReset: boolean
}

/** The only way the core makes an HTTP request. */
export interface Http {
  /** A standard fetch that refuses hosts off the allow-list and logs host, status and duration, never content. */
  readonly fetch: Fetch
  /**
   * What the host's responses last said of the budget `resource` names, as its profile names its budgets, or with none
   * named of the host itself. A host with no profile has no budgets.
   */
  rateLimit(host: string, resource?: string): RateLimitState
  /** What a response this seam returned says when, by its host's profile, it refuses for asking too often; else null. */
  limited(response: Response): RateLimited | null
  /** What the newest response that carried a Date header said of its server's clock; null before any did. */
  serverTime(): ServerTime | null
}

/** What a server's own clock said, by the Date header of the newest response that carried one. */
export interface ServerTime {
  host: string
  /** This Mac's time as the response arrived less the server's, in milliseconds: positive when this Mac's clock is ahead. */
  macAheadMs: number
  /** When the response arrived, by this Mac's clock, in epoch milliseconds. */
  at: number
}

/** The servers' clocks as responses tell of them, kept alike by the real seam and its recorded double. */
export interface ServerTimes {
  /** Takes in one response; one with no Date header of the form servers send leaves what was known. */
  record(host: string, response: Response): void
  read(): ServerTime | null
}

/** Rate-limit bookkeeping per host, shared by the real seam and its recorded double so both read responses alike. */
export interface RateLimits {
  /** Takes in one response of a host; a header that is absent or unreadable leaves what was known before. */
  record(host: string, response: Response): void
  /** The last known state, with every member null for a host or a budget never seen. */
  read(host: string, resource?: string): RateLimitState
  limited(response: Response): RateLimited | null
}

/** Thrown when a URL may not be contacted: wrong scheme, credentials in it, or a host off the allow-list. Nothing was sent. */
export class HostNotAllowedError extends KurokoError {}

const LOOPBACK_HOSTNAMES: ReadonlySet<string> = new Set(["localhost", "127.0.0.1", "[::1]"])
const UNKNOWN_RATE_LIMIT: RateLimitState = { remaining: null, resetAt: null, retryAt: null }
// A budget's name is kept only in this form: it is stored and shown, and is never content.
const RESOURCE_NAME = /^[a-z][a-z0-9_]{0,63}$/
// A limit said to end later than this after it was told is not believed: one wrong header would stop a source for good.
const LONGEST_LIMIT_MS = 24 * 60 * 60 * 1000
const WHOLE_NUMBER = z.string().regex(/^\d+$/).transform(Number)
const HTTP_DATE = z
  .string()
  .regex(/^[A-Z][a-z]{2}, \d{2} [A-Z][a-z]{2} \d{4} \d{2}:\d{2}:\d{2} GMT$/)
  .transform((text) => Date.parse(text))
  .pipe(z.number())

/** Entries match a URL's host exactly, ignoring case: there are no wildcards, and a non-default port is part of the entry. */
export function createAllowList(initial: string[] = []): AllowList {
  const entries = new Map<string, RateProfile | null>(initial.map((host) => [host.toLowerCase(), null]))
  const parts: AllowList[] = []
  return {
    allow(host, profile = null) {
      entries.set(host.toLowerCase(), profile)
    },
    revoke(host) {
      entries.delete(host.toLowerCase())
    },
    has: (host) => entries.has(host.toLowerCase()) || parts.some((part) => part.has(host)),
    hosts: () => [...new Set([...entries.keys(), ...parts.flatMap((part) => part.hosts())])].sort(),
    profile(host) {
      const own = entries.get(host.toLowerCase()) ?? null
      return own ?? parts.map((part) => part.profile(host)).find((profile) => profile !== null) ?? null
    },
    part() {
      const part = createAllowList()
      parts.push(part)
      return part
    }
  }
}

/**
 * Returns the host of a URL the core may contact, or logs the refusal and throws HostNotAllowedError.
 * `scheme` is the encrypted scheme; its plain form passes only to a loopback host that is on the list with its port.
 */
export function allowedHost(url: string, scheme: "https" | "wss", allowList: AllowList, logger: Logger): string {
  const plain = scheme === "https" ? "http" : "ws"
  const parsed = URL.parse(url)
  const host = parsed === null || parsed.host === "" ? null : parsed.host
  const refuse = (reason: string): never => {
    logger.warn(plain, "refused", { host })
    throw new HostNotAllowedError(`request to ${host ?? "an unreadable address"} refused: ${reason}`)
  }
  if (parsed === null || host === null) return refuse("the URL has no host")
  if (parsed.username !== "" || parsed.password !== "") return refuse("the URL carries a username or password")
  if (parsed.protocol === `${plain}:` && !LOOPBACK_HOSTNAMES.has(parsed.hostname)) {
    return refuse(`plain ${plain} is allowed only to a loopback host`)
  }
  if (parsed.protocol !== `${plain}:` && parsed.protocol !== `${scheme}:`) return refuse(`the URL is not ${scheme}`)
  if (!allowList.has(host)) return refuse("the host is not on the allow-list")
  return host
}

/**
 * Builds the request a fetch call describes and returns it with its host, or logs the refusal and throws HostNotAllowedError.
 * The address is read from the input once and that reading is what gets sent; the request never follows a redirect.
 */
export function allowedRequest(
  input: Parameters<Fetch>[0],
  init: Parameters<Fetch>[1],
  allowList: AllowList,
  logger: Logger
): { request: Request; host: string } {
  // A redirect could lead off the allow-list, so the caller gets the 3xx response and decides.
  const options: RequestInit = { ...init, redirect: "manual" }
  if (input instanceof Request) {
    const request = new Request(input, options)
    return { request, host: allowedHost(request.url, "https", allowList, logger) }
  }
  // Read as text the way fetch reads it: an object's own account of its address can differ from what it converts to.
  const address = String(input)
  const host = allowedHost(address, "https", allowList, logger)
  return { request: new Request(address, options), host }
}

/**
 * `profileOf` gives the profile a host's responses are read by, and is asked at each response. A host with none is read
 * by the two `x-ratelimit-` headers and by `retry-after` on any status.
 */
export function createRateLimits(clock: Clock, profileOf: (host: string) => RateProfile | null): RateLimits {
  const states = new Map<string, RateLimitState>()
  const refusals = new WeakMap<Response, RateLimited>()
  // A host holds no space and a budget's name none either, so the two never run together.
  const keyOf = (host: string, resource?: string): string =>
    resource === undefined ? host.toLowerCase() : `${host.toLowerCase()} ${resource}`
  const read = (host: string, resource?: string): RateLimitState => ({ ...(states.get(keyOf(host, resource)) ?? UNKNOWN_RATE_LIMIT) })
  // Keeps what a response said and, of what it did not say, what was known before.
  const learn = (host: string, resource: string | undefined, said: Partial<RateLimitState>): void => {
    const known = read(host, resource)
    states.set(keyOf(host, resource), {
      remaining: said.remaining ?? known.remaining,
      resetAt: said.resetAt ?? known.resetAt,
      retryAt: said.retryAt ?? known.retryAt
    })
  }

  function recordWithoutProfile(host: string, headers: Headers): void {
    const retryAfter = headers.get("retry-after")
    const delaySeconds = headerValue(WHOLE_NUMBER, retryAfter)
    const resetSeconds = headerValue(WHOLE_NUMBER, headers.get("x-ratelimit-reset"))
    learn(host, undefined, {
      remaining: headerValue(WHOLE_NUMBER, headers.get("x-ratelimit-remaining")),
      resetAt: resetSeconds === null ? null : resetSeconds * 1000,
      retryAt: delaySeconds === null ? headerValue(HTTP_DATE, retryAfter) : clock.now() + delaySeconds * 1000
    })
  }

  function recordByProfile(host: string, profile: RateProfile, response: Response): void {
    const { status, headers } = response
    const arrivedAt = clock.now()
    let spent: { resource: string | null; resetAt: number | null } | undefined
    for (const budget of profile.budgets) {
      const resource = budget.resource ?? keptResource(profile.resourceHeader === null ? null : headers.get(profile.resourceHeader))
      const remaining = headerValue(WHOLE_NUMBER, headers.get(budget.remainingHeader))
      const reset = budget.resetHeader === null ? null : headerValue(WHOLE_NUMBER, headers.get(budget.resetHeader))
      const resetAt = reset === null ? null : reset * (profile.resetUnit === "seconds" ? 1000 : 1)
      // A budget its response does not name is stored nowhere, and still counts as spent when nothing of it is left.
      if (resource !== null) learn(host, resource, { remaining, resetAt })
      if (remaining === 0) spent ??= { resource, resetAt }
    }
    const retryAfter = headers.get("retry-after")
    const delaySeconds = headerValue(WHOLE_NUMBER, retryAfter)
    const waitedUntil = keptRetryAt(delaySeconds === null ? headerValue(HTTP_DATE, retryAfter) : arrivedAt + delaySeconds * 1000, arrivedAt)
    // A budget that ran out limits until its reset only where the profile says a reset is waited for.
    const waitedFor = profile.limitedUntilReset ? spent : undefined
    const untilReset = waitedFor === undefined ? null : keptRetryAt(waitedFor.resetAt, arrivedAt)
    // Only these refuse for asking too often: a 200 that spends the last of a budget still carries what was asked for.
    if (status !== 429 && !(status === 403 && (retryAfter !== null || waitedFor !== undefined))) return
    const retryAt = waitedUntil === null || untilReset === null ? (waitedUntil ?? untilReset) : Math.max(waitedUntil, untilReset)
    const resource = spent?.resource ?? null
    refusals.set(response, { retryAt, resource })
    learn(host, undefined, { retryAt })
    if (resource !== null) learn(host, resource, { retryAt })
  }

  return {
    read,
    record(host, response) {
      const profile = profileOf(host)
      if (profile === null) recordWithoutProfile(host, response.headers)
      else recordByProfile(host, profile, response)
    },
    limited: (response) => refusals.get(response) ?? null
  }
}

/** Reads a response's Date against `clock`, this Mac's time as the response arrives. */
export function createServerTimes(clock: Clock): ServerTimes {
  let newest: ServerTime | null = null
  return {
    record(host, response) {
      const date = httpDate(response.headers.get("date"))
      if (date === null) return
      const at = clock.now()
      newest = { host, macAheadMs: at - date, at }
    },
    read: () => (newest === null ? null : { ...newest })
  }
}

/** The real HTTP seam; `fetch` stands in for the network in tests of the seam itself. */
export function createHttp(options: { allowList: AllowList; clock: Clock; logger: Logger; fetch?: Fetch }): Http {
  const { allowList, clock, logger } = options
  const send = options.fetch ?? globalThis.fetch
  const limits = createRateLimits(clock, (host) => allowList.profile(host))
  const serverTimes = createServerTimes(clock)
  // A request follows its caller's signal only while the request is held, which nothing else does once its response is
  // handed back. Each is kept for as long as that response's body, so that a call-off still ends a read under way.
  const requests = new WeakMap<ReadableStream, Request>()
  return {
    async fetch(input, init) {
      const { request, host } = allowedRequest(input, init, allowList, logger)
      const startedAt = clock.monotonic()
      const response = await send(request)
      const durationMs = Math.round(clock.monotonic() - startedAt)
      logger.info("http", "request", { host, method: request.method.toUpperCase(), status: response.status, durationMs })
      limits.record(host, response)
      serverTimes.record(host, response)
      if (response.body !== null) requests.set(response.body, request)
      return response
    },
    rateLimit: limits.read,
    limited: limits.limited,
    serverTime: serverTimes.read
  }
}

/** The moment an HTTP date names, in epoch milliseconds; null for a text that is no date of the form servers send. */
export function httpDate(text: string | null): number | null {
  return headerValue(HTTP_DATE, text)
}

/**
 * `at` when a limit can be believed to end then: after `toldAt`, the moment it was told, and at most 24 hours after it.
 * Else null, as for a limit that named no time. `at` is in epoch milliseconds, as `toldAt` is.
 */
export function keptRetryAt(at: number | null, toldAt: number): number | null {
  return at !== null && at > toldAt && at <= toldAt + LONGEST_LIMIT_MS ? at : null
}

/** `name` when it is a budget's name in the one form that is stored and shown; else null. */
export function keptResource(name: string | null): string | null {
  return name !== null && RESOURCE_NAME.test(name) ? name : null
}

function headerValue(schema: z.ZodType<number>, value: string | null): number | null {
  const parsed = schema.safeParse(value)
  return parsed.success ? parsed.data : null
}
