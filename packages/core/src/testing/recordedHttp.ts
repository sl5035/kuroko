import type { Clock } from "../platform/clock"
import { KurokoError } from "../platform/errors"
import {
  allowedRequest,
  type AllowList,
  createRateLimits,
  type Fetch,
  type Http,
  type RateLimited,
  type RateLimits,
  type RateLimitState
} from "../platform/http"
import type { Logger } from "../platform/logger"

/** One request and the response to play back for it. A request body, when given, must match exactly. */
export interface RecordedExchange {
  request: { method: string; url: string; body?: string }
  response: { status: number; headers?: Record<string, string>; body?: string }
}

/** A request the code under test made to a host it may contact, kept whether or not a recording answered it. */
export interface SeenRequest {
  method: string
  url: string
  headers: Record<string, string>
  body: string
}

/** Thrown for a request no unused recording answers; it names the method and the host, never the path. */
export class UnrecordedRequestError extends KurokoError {}

/**
 * Plays recorded responses back instead of reaching the network, and keeps what was asked.
 * It refuses what the real seam refuses, by the same allow-list and into the same log, before it looks for a recording.
 */
export class RecordedHttp implements Http {
  private readonly unused: RecordedExchange[]
  private readonly seen: SeenRequest[] = []
  private readonly limits: RateLimits
  private readonly allowList: AllowList
  private readonly logger: Logger

  /** The clock places a `retry-after` delay in time, as the real seam does. */
  constructor(exchanges: RecordedExchange[], seams: { allowList: AllowList; clock: Clock; logger: Logger }) {
    this.unused = exchanges.map((exchange) => ({
      request: { ...exchange.request, method: exchange.request.method.toUpperCase(), url: new URL(exchange.request.url).href },
      response: exchange.response
    }))
    this.limits = createRateLimits(seams.clock, (host) => seams.allowList.profile(host))
    this.allowList = seams.allowList
    this.logger = seams.logger
  }

  // A property, not a method, so it still works when handed to a library as a bare function.
  readonly fetch: Fetch = async (input, init) => {
    const { request, host } = allowedRequest(input, init, this.allowList, this.logger)
    const asked: SeenRequest = {
      method: request.method,
      url: request.url,
      headers: Object.fromEntries(request.headers),
      body: await request.text()
    }
    this.seen.push(asked)
    const index = this.unused.findIndex(({ request: recorded }) => {
      return recorded.method === asked.method && recorded.url === asked.url && (recorded.body === undefined || recorded.body === asked.body)
    })
    const [exchange] = index === -1 ? [] : this.unused.splice(index, 1)
    if (exchange === undefined) throw new UnrecordedRequestError(`no unused recording answers ${asked.method} ${host}`)
    const response = new Response(exchange.response.body ?? null, { status: exchange.response.status, headers: exchange.response.headers })
    this.limits.record(host, response)
    return response
  }

  rateLimit(host: string, resource?: string): RateLimitState {
    return this.limits.read(host, resource)
  }

  limited(response: Response): RateLimited | null {
    return this.limits.limited(response)
  }

  /** Every request made so far that was not refused, in order. */
  get requests(): readonly SeenRequest[] {
    return this.seen
  }

  /** Throws if any recording was never requested. */
  assertAllUsed(): void {
    if (this.unused.length === 0) return
    const left = this.unused.map(({ request }) => `${request.method} ${new URL(request.url).host}`).join(", ")
    throw new Error(`${this.unused.length} recordings were never requested: ${left}`)
  }
}
