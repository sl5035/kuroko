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
  rateLimit(host: string): RateLimitState
}

/** Rate-limit bookkeeping per host, shared by the real seam and its recorded double so both read headers alike. */
export interface RateLimits {
  /** Takes in one response's headers; a header that is absent or unreadable leaves what was known before. */
  record(host: string, headers: Headers): void
  /** The last known state, with every member null for a host never seen. */
  read(host: string): RateLimitState
}

/** Thrown when a URL may not be contacted: wrong scheme, credentials in it, or a host off the allow-list. Nothing was sent. */
export class HostNotAllowedError extends KurokoError {}

const LOOPBACK_HOSTNAMES: ReadonlySet<string> = new Set(["localhost", "127.0.0.1", "[::1]"])
const UNKNOWN_RATE_LIMIT: RateLimitState = { remaining: null, resetAt: null, retryAt: null }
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

export function createRateLimits(clock: Clock): RateLimits {
  const states = new Map<string, RateLimitState>()
  const read = (host: string): RateLimitState => ({ ...(states.get(host.toLowerCase()) ?? UNKNOWN_RATE_LIMIT) })
  return {
    read,
    record(host, headers) {
      const known = read(host)
      const retryAfter = headers.get("retry-after")
      const delaySeconds = headerValue(WHOLE_NUMBER, retryAfter)
      const resetSeconds = headerValue(WHOLE_NUMBER, headers.get("x-ratelimit-reset"))
      states.set(host.toLowerCase(), {
        remaining: headerValue(WHOLE_NUMBER, headers.get("x-ratelimit-remaining")) ?? known.remaining,
        resetAt: resetSeconds === null ? known.resetAt : resetSeconds * 1000,
        retryAt: delaySeconds === null ? (headerValue(HTTP_DATE, retryAfter) ?? known.retryAt) : clock.now() + delaySeconds * 1000
      })
    }
  }
}

/** The real HTTP seam; `fetch` stands in for the network in tests of the seam itself. */
export function createHttp(options: { allowList: AllowList; clock: Clock; logger: Logger; fetch?: Fetch }): Http {
  const { allowList, clock, logger } = options
  const send = options.fetch ?? globalThis.fetch
  const limits = createRateLimits(clock)
  return {
    async fetch(input, init) {
      const { request, host } = allowedRequest(input, init, allowList, logger)
      const startedAt = clock.monotonic()
      const response = await send(request)
      const durationMs = Math.round(clock.monotonic() - startedAt)
      logger.info("http", "request", { host, method: request.method.toUpperCase(), status: response.status, durationMs })
      limits.record(host, response.headers)
      return response
    },
    rateLimit: limits.read
  }
}

function headerValue(schema: z.ZodType<number>, value: string | null): number | null {
  const parsed = schema.safeParse(value)
  return parsed.success ? parsed.data : null
}
