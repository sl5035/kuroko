import type { Clock } from "../platform/clock"
import { KurokoError } from "../platform/errors"
import {
  allowedRequest,
  type AllowList,
  createRateLimits,
  createServerTimes,
  type Fetch,
  type Http,
  type RateLimited,
  type RateLimits,
  type RateLimitState,
  type ServerTime,
  type ServerTimes
} from "../platform/http"
import type { Logger } from "../platform/logger"

/** A response to play back. */
export interface RecordedResponse {
  status: number
  headers?: Record<string, string>
  /** An empty text is played back as no body, which is all that a status such as 204 or 304 can carry. */
  body?: string
  /** How long the status and headers take to arrive, on the double's clock; they arrive at once when omitted. */
  afterMs?: number
  /** How long after them the body arrives, on the double's clock; it is there with them when omitted. */
  bodyAfterMs?: number
}

/** One request and the response to play back for it. A request body, when given, must match exactly. */
export interface RecordedExchange {
  request: { method: string; url: string; body?: string }
  response: RecordedResponse
}

/** A request that fails as one does when no server can be reached: for a unit test, never for a recorded source's file. */
export interface UnreachableExchange {
  request: RecordedExchange["request"]
  response: "unreachable"
}

/** A request the code under test made to a host it may contact, kept whether or not a recording answered it. */
export interface SeenRequest {
  method: string
  url: string
  headers: Record<string, string>
  body: string
  /** The signal the call named, in its options or else on a request it handed over; null where it named none. */
  signal: AbortSignal | null
}

/** Answers a request that no unused recording answers, as a stand-in server on this Mac would; undefined leaves it unanswered. */
export type StandIn = (request: SeenRequest) => RecordedResponse | undefined

/** Thrown for a request that no unused recording answers, nor the stand-in; it names the method and the host, never the path. */
export class UnrecordedRequestError extends KurokoError {}

/**
 * Plays recorded responses back instead of reaching the network, and keeps what was asked.
 * It refuses what the real seam refuses, by the same allow-list and into the same log, before it looks for a recording or an answer.
 */
export class RecordedHttp implements Http {
  private readonly unused: Array<RecordedExchange | UnreachableExchange>
  private readonly seen: SeenRequest[] = []
  private readonly limits: RateLimits
  private readonly serverTimes: ServerTimes
  private readonly allowList: AllowList
  private readonly clock: Clock
  private readonly logger: Logger
  private readonly standIn: StandIn | undefined

  /** The clock places a `retry-after` delay in time, as the real seam does, and is what a late response waits on. */
  constructor(
    exchanges: Array<RecordedExchange | UnreachableExchange>,
    seams: { allowList: AllowList; clock: Clock; logger: Logger; standIn?: StandIn }
  ) {
    this.unused = exchanges.map((exchange) => ({
      request: { ...exchange.request, method: exchange.request.method.toUpperCase(), url: new URL(exchange.request.url).href },
      response: exchange.response
    }))
    for (const { request, response } of this.unused) {
      if (response !== "unreachable") assertPlayable("recording", request, response)
    }
    this.limits = createRateLimits(seams.clock, (host) => seams.allowList.profile(host))
    this.serverTimes = createServerTimes(seams.clock)
    this.allowList = seams.allowList
    this.clock = seams.clock
    this.logger = seams.logger
    this.standIn = seams.standIn
  }

  // A property, not a method, so it still works when handed to a library as a bare function.
  readonly fetch: Fetch = async (input, init) => {
    const { request, host } = allowedRequest(input, init, this.allowList, this.logger)
    const asked: SeenRequest = {
      method: request.method,
      url: request.url,
      headers: Object.fromEntries(request.headers),
      body: await request.text(),
      signal: namedSignal(input, init)
    }
    this.seen.push(asked)
    const index = this.unused.findIndex(({ request: recorded }) => {
      return recorded.method === asked.method && recorded.url === asked.url && (recorded.body === undefined || recorded.body === asked.body)
    })
    const [exchange] = index === -1 ? [] : this.unused.splice(index, 1)
    const played = exchange === undefined ? this.answered(asked) : exchange.response
    if (played === undefined) throw new UnrecordedRequestError(`no unused recording answers ${asked.method} ${host}`)
    if (played === "unreachable") throw new TypeError("fetch failed")
    const { status, headers, body, afterMs, bodyAfterMs } = played
    // The signal the caller named, itself: the request's own follows it only while the request is held, and nothing holds it
    // through a wait. Where the caller named none, the request's own is one that nothing aborts.
    const signal = asked.signal ?? request.signal
    // Both waits are set as the request is taken, so that one step of a test's clock passes both.
    const late = bodyAfterMs === undefined ? undefined : this.lateBody(body ?? "", (afterMs ?? 0) + bodyAfterMs, signal)
    // A request that is called off while its response is on the way fails with the signal's reason, as the network's does.
    if (afterMs !== undefined) await this.clock.sleep(afterMs, signal)
    const response = new Response(late ?? bodyOf(body), { status, headers })
    this.limits.record(host, response)
    this.serverTimes.record(host, response)
    return response
  }

  rateLimit(host: string, resource?: string): RateLimitState {
    return this.limits.read(host, resource)
  }

  limited(response: Response): RateLimited | null {
    return this.limits.limited(response)
  }

  serverTime(): ServerTime | null {
    return this.serverTimes.read()
  }

  /** What the stand-in gives a request no recording answers, held to what a recording is held to when it is built. */
  private answered(asked: SeenRequest): RecordedResponse | undefined {
    const response = this.standIn?.(asked)
    if (response !== undefined) assertPlayable("answer", asked, response)
    return response
  }

  /** A body that arrives whole after `afterMs`, or fails with the signal's reason when its request is called off first. */
  private lateBody(text: string, afterMs: number, signal: AbortSignal): ReadableStream<Uint8Array> {
    const arriving = this.clock.sleep(afterMs, signal)
    return new ReadableStream({
      start: (controller) =>
        arriving.then(
          () => {
            controller.enqueue(new TextEncoder().encode(text))
            controller.close()
          },
          (reason: unknown) => controller.error(reason)
        )
    })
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

// The signal a call names: the one in its options, which may also say none, or else the one of a request it hands over.
function namedSignal(input: Parameters<Fetch>[0], init: Parameters<Fetch>[1]): AbortSignal | null {
  if (init?.signal !== undefined) return init.signal
  return input instanceof Request ? input.signal : null
}

// An empty text is no body: a status that may carry none refuses any text, even an empty one.
function bodyOf(text: string | undefined): string | null {
  return text === undefined || text === "" ? null : text
}

/** Throws for a recording or an answer that no response can be made of, such as a 304 with a text or a late body. */
function assertPlayable(
  what: "recording" | "answer",
  request: { method: string; url: string },
  { status, headers, body, bodyAfterMs }: RecordedResponse
): void {
  try {
    // A late body is a stream, which a status that carries no body refuses as it refuses a text.
    void new Response(bodyAfterMs === undefined ? bodyOf(body) : "late", { status, headers })
  } catch {
    // What the runtime says of it may quote a header, so the refusal names the request and the status alone.
    throw new KurokoError(`the ${what} for ${request.method} ${new URL(request.url).host} cannot be played back: status ${status}`)
  }
}
