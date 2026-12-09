import { KurokoError } from "../../platform/errors"
import type { Fetch } from "../../platform/http"
import type { RecordedExchange } from "../recordedHttp"
import { recordedRequest, type RecordedRequest, recordedResponse, type RecordingRules } from "./normalize"

/** The parts of a recorded source's file that hold exchanges, and `aside` for what is asked and not written down. */
export type TapeSection = "exchanges" | "credential" | "listing" | "fetched" | "aside"

/** Thrown when a recording cannot go on: the source refused, or was asked what a recording may not hold. Nothing is written then. */
export class RecordingStoppedError extends KurokoError {}

const READ_METHODS: ReadonlySet<string> = new Set(["GET", "HEAD"])

/**
 * What a source said during one recording, by section. A request is answered from what its section already holds, as the
 * recorded double will answer it, and the source is asked only for the rest: a read sees while it is recorded what its replay will see.
 */
export class Tape {
  private readonly kept: Record<TapeSection, RecordedExchange[]> = { exchanges: [], credential: [], listing: [], fetched: [], aside: [] }
  private readonly closed = new Set<TapeSection>()
  private requests = 0
  private failure: KurokoError | undefined

  /** `reads` are the paths the connector posts a read to; `keeps` says which statuses the tape may hold, a recording's own when omitted. */
  constructor(
    private readonly options: { network: Fetch; rules: RecordingRules; reads: readonly string[]; keeps?: (status: number) => boolean }
  ) {}

  /** How many requests went to the source and were answered: one the network failed for is not known to have reached it. */
  get asked(): number {
    return this.requests
  }

  /** What stopped the recording, when something did: whatever a read made of it, the recording is void, and the source is asked no more. */
  get stopped(): KurokoError | undefined {
    return this.failure
  }

  /** The exchanges a section holds, in the order they were first asked. */
  of(section: TapeSection): readonly RecordedExchange[] {
    return this.kept[section]
  }

  /** Ends the recording for a reason no request shows, such as a connector that asks for a pause. */
  stop(reason: string): RecordingStoppedError {
    const stop = new RecordingStoppedError(reason)
    this.failure ??= stop
    return stop
  }

  /** Puts what an earlier pass recorded into a section, and closes it: the source is not asked for that section again. */
  load(section: TapeSection, exchanges: readonly RecordedExchange[]): void {
    // Each is held as an entry of its own, as the recorded double holds it: a life tells what it has used by the entry.
    this.kept[section].push(...exchanges.map((exchange) => ({ ...exchange })))
    this.closed.add(section)
  }

  /** The network of one connector's life, for the `fetch` of an HTTP seam. */
  life(section: TapeSection): Fetch {
    const used = new Set<RecordedExchange>()
    return async (input, init) => {
      const request = new Request(input, init)
      try {
        const { method, url } = request
        const written = recordedRequest({ method, url, body: await request.clone().text() }, this.options.rules)
        const held = this.kept[section].find((exchange) => !used.has(exchange) && answers(exchange.request, written))
        const exchange = held ?? (await this.ask(section, request, written))
        used.add(exchange)
        const { status, headers, body } = exchange.response
        // Built as the recorded double builds it: an empty text is no body, which is all that a status such as 304 can carry.
        return new Response(body === undefined || body === "" ? null : body, { status, headers })
      } catch (err) {
        // Kept, since a connector may catch it and read on: only the first one says why the recording is void.
        if (err instanceof KurokoError) this.failure ??= err
        throw err
      }
    }
  }

  /** Asks the source for what a section does not hold yet, and adds what it said to the section as it is written down. */
  private async ask(section: TapeSection, request: Request, written: RecordedRequest): Promise<RecordedExchange> {
    // A recording that stopped is void, so the source is asked nothing more: a read that goes on is told again why.
    if (this.failure !== undefined) throw this.failure
    // The source's own, also where a stand-in was asked: the request was written down under the source's address.
    const { host, pathname } = new URL(written.url)
    const { method, body } = written
    if (this.closed.has(section)) {
      throw new RecordingStoppedError(`a read asked ${host} for what the first pass did not record: ${method} ${pathname}`)
    }
    // The suite's own check for a write looks at its doubles, which a recording does not use: it is made here, before anything leaves.
    if (!READ_METHODS.has(method)) {
      if (method !== "POST" || !this.options.reads.includes(pathname)) {
        throw new RecordingStoppedError(`a ${method} to ${host}${pathname} was not sent: a recorder only reads`)
      }
      if (/\bmutation\b/.test(body ?? "")) {
        throw new RecordingStoppedError(`a POST to ${host}${pathname} was not sent: it holds the word mutation`)
      }
    }
    const response = await this.options.network(request)
    this.requests += 1
    if (!(this.options.keeps ?? recordable)(response.status)) {
      // The refusal is the error to report. Its body is let go unread: left so, a long one holds its connection and the process open.
      await response.body?.cancel().catch(() => {})
      throw new RecordingStoppedError(`${host} answered ${method} ${pathname} with ${response.status}: a recording holds no refusal`)
    }
    const answered = { status: response.status, headers: response.headers, body: await response.text() }
    const exchange = { request: written, response: recordedResponse(answered, this.options.rules) }
    this.kept[section].push(exchange)
    return exchange
  }
}

/** What a recording holds of a source: its answer, a redirect, and its word that an item asked for by id is gone or out of sight. */
function recordable(status: number): boolean {
  return (status >= 200 && status < 400) || status === 404 || status === 410
}

/** Whether an exchange answers a request, as the recorded double matches one: by method, by address and, where it holds one, by body. */
function answers(held: RecordedRequest, asked: RecordedRequest): boolean {
  return held.method === asked.method && held.url === asked.url && (held.body === undefined || held.body === asked.body)
}
