import { RpcError } from "@kuroko/protocol"
import type { Clock } from "../platform/clock"
import { KurokoError } from "../platform/errors"
import type { Logger } from "../platform/logger"
import type { Random } from "../platform/random"
import type { Secrets } from "../platform/secrets"
import type { Db } from "../store/database"
import { TURNED_AWAY, type ModelCallOutcome } from "../store/modelCalls"
import { admit, CLOSED, settle, type BreakerState, type CallVerdict } from "./breaker"
import { resolveEmbedding, resolveRole, type CostOf, type ModelCatalog, type ModelSettings, type RoleModel, type TextRole } from "./config"
import { createMeter, type MeteredCall } from "./meter"
import type { ProviderClient, ProviderRegistry } from "./registry"
import {
  ProviderError,
  TurnedAwayError,
  type EmbeddingProvider,
  type EmbedOptions,
  type EmbedRequest,
  type LlmEvent,
  type LlmRequest,
  type LlmUsage,
  type ModelRole,
  type ModelRunner,
  type ProviderFailure,
  type ProviderName,
  type RoleRequest
} from "./types"

export interface ModelRunnerDeps {
  db: Db
  clock: Clock
  random: Random
  logger: Logger
  secrets: Secrets
  /** The settings as they stand; asked at every call, so that a change takes effect with the next one. */
  settings(): ModelSettings
  catalog: ModelCatalog
  /** What the meter keeps as a call's cost. */
  costOf: CostOf
  providers: ProviderRegistry
}

/** How long a reply for a role may take, in milliseconds: until its first piece of text or call, and in all. */
export interface RoleLimits {
  firstTokenMs: number
  totalMs: number
}

export const ROLE_LIMITS: Readonly<Record<TextRole, RoleLimits>> = {
  "answer.fast": { firstTokenMs: 8_000, totalMs: 30_000 },
  "answer.deep": { firstTokenMs: 20_000, totalMs: 120_000 },
  classify: { firstTokenMs: 2_500, totalMs: 2_500 },
  extract: { firstTokenMs: 5_000, totalMs: 20_000 }
}
/**
 * How long a reply given room to be long (`longReply`) may take in all where its role's own limit is shorter: less than a reading's
 * run waits, so that such a reply ends as a timeout of its own.
 */
export const LONG_REPLY_MS = 35_000
/** A reply that has begun and then brings no text and no call for this long is cut off as stalled. */
export const STALL_MS = 10_000
/** The most texts one request to an embedding model carries. */
export const EMBED_BATCH = 64
/** How long one request to an embedding model may take: an adapter sets no limit of its own, and background work must not hang on one. */
export const EMBED_LIMIT_MS = 20_000
/** What a call to embed is refused with, as `not_configured`, while no embedding model is in use. */
export const NO_EMBEDDING_MODEL = "nothing can be embedded: no provider that has an embedding model is set up with its key"
/** The wait before a retry when the provider asked for none: doubled with each retry in a row a role has needed. */
export const FIRST_RETRY_MS = 250
/** No retry waits longer than this: a call whose provider asked for a longer wait is not tried again. */
export const LONGEST_RETRY_MS = 2_000

/** How a call ended: what the meter keeps of it, and what it says of the model to the role's breaker. */
interface Ending {
  outcome: ModelCallOutcome
  errorCode: string | null
  verdict: CallVerdict
}

/** An ending the runner brings about itself, with the failure the caller is told of. */
interface Cut extends Ending {
  failure: ProviderFailure
}

interface TextCall {
  role: TextRole
  /** The model the role is served by. A try goes to its backup instead while the breaker is open. */
  own: RoleModel
  client: ProviderClient
  request: RoleRequest
  purposeRef: string | undefined
}

/** Where one try of a call goes: to which model, and as which trial when the role's breaker lets it through to try the role's own. */
interface Route {
  target: RoleModel
  /** The state the breaker took when it let this try through as its trial; undefined for every other try. */
  trial: BreakerState | undefined
}

/** What a try used and what tells its cost, as the meter keeps them. */
type Used = Pick<MeteredCall, "usage" | "cost">
type EmbedReply = Awaited<ReturnType<EmbeddingProvider["embed"]>>
type Waited<T> = { settled: T } | "timed_out" | "aborted"

const NO_USAGE: LlmUsage = { inputTokens: 0, cachedInputTokens: 0, cacheWriteTokens: 0, outputTokens: 0 }
// A call that reached no provider used nothing. One that reached a provider which gave no count has a cost that cannot be told.
const NOTHING_USED: Used = { usage: NO_USAGE, cost: "priced" }
const NOT_COUNTED: Used = { usage: NO_USAGE, cost: "unknown" }
const DONE: Ending = { outcome: "ok", errorCode: null, verdict: "ok" }
const CANCELLED: Cut = { outcome: "cancelled", errorCode: null, verdict: "ignored", failure: "cancelled" }
const NO_FIRST_TOKEN: Cut = { outcome: "timeout", errorCode: "first_token", verdict: "failed", failure: "timeout" }
const TOO_LONG: Cut = { outcome: "timeout", errorCode: "overall", verdict: "failed", failure: "timeout" }
const STALLED: Cut = { outcome: "stalled", errorCode: null, verdict: "failed", failure: "stalled" }
// A reply that closed without its end event: what came of it cannot be told from a whole reply, so it is none.
const INCOMPLETE: Cut = { outcome: "error", errorCode: "incomplete", verdict: "failed", failure: "unavailable" }
// A failure that is about the request or the key says nothing of how the model is doing.
const NOT_THE_MODELS: ReadonlySet<ProviderFailure> = new Set(["auth", "bad_request", "refused", "cancelled"])
const PLAIN_NAME = /^[A-Za-z][A-Za-z0-9_]{0,63}$/

/**
 * Builds what the rest of the core calls to use a model. Every call is held to its limits and metered, a reply that stalls is cut off,
 * a call that failed before it brought anything is tried once more unless it is to be sent once, and each role that replies has a breaker.
 */
export function createModelRunner(deps: ModelRunnerDeps): ModelRunner {
  const { clock, logger, secrets, settings, catalog, providers } = deps
  const meter = createMeter(deps)
  const breakers = new Map<TextRole, { model: string; state: BreakerState }>()
  const retryRuns = new Map<ModelRole, number>()

  /** The role's breaker as it stands for the model that serves the role now: what it knew of another model says nothing of this one. */
  function breakerFor(role: TextRole, own: RoleModel): BreakerState {
    const kept = breakers.get(role)
    return kept?.model === nameOf(own) ? kept.state : CLOSED
  }

  /** Where a call's next try goes: the role's own model, or its backup while the breaker is open. Undefined when it may have neither. */
  function route(role: TextRole, own: RoleModel): Route | undefined {
    const { own: admitted, trial, state } = admit(breakerFor(role, own), clock.monotonic())
    breakers.set(role, { model: nameOf(own), state })
    if (admitted) return { target: own, trial: trial ? state : undefined }
    // A backup is the same provider's: no call goes to a provider the role was not given to.
    const backup = catalog[own.provider].backups?.[role]
    if (backup === undefined || backup.model === own.model) return undefined
    return { target: { provider: own.provider, ...backup }, trial: undefined }
  }

  function settleBreaker(role: TextRole, own: RoleModel, verdict: CallVerdict, trial: BreakerState | undefined): void {
    const kept = breakers.get(role)
    // A call that outlived a change of the role's model says nothing of the model the role has now.
    if (kept === undefined || kept.model !== nameOf(own)) return
    // The trial is the try this very state was taken for: one from before the role's model was changed and changed back is not.
    const state = settle(kept.state, { verdict, trial: kept.state === trial }, clock.monotonic())
    breakers.set(role, { model: kept.model, state })
    const fields = { role, provider: own.provider, model: own.model }
    if (verdict === "failed" && state.status === "open" && kept.state.status !== "open") logger.warn("models", "breaker_opened", fields)
    if (state.status === "closed" && kept.state.status === "trial") logger.info("models", "breaker_closed", fields)
  }

  /**
   * How long to wait before a retry: what the provider asked for, or else twice as long with each retry in a row the role has
   * needed. Undefined when the provider asked for more than a retry waits: sent sooner, the request would only be refused again.
   */
  function retryWaitMs(role: ModelRole, failure: ProviderError): number | undefined {
    if (failure.retryAfterMs !== undefined && failure.retryAfterMs > LONGEST_RETRY_MS) return undefined
    const run = (retryRuns.get(role) ?? 0) + 1
    retryRuns.set(role, run)
    return failure.retryAfterMs ?? Math.min(FIRST_RETRY_MS * 2 ** (run - 1), LONGEST_RETRY_MS)
  }

  /** Waits out the time before a retry. A call that is cancelled meanwhile ends there. */
  async function pause(ms: number, signal: AbortSignal | undefined, provider: ProviderName): Promise<void> {
    try {
      await clock.sleep(ms, signal)
    } catch (err) {
      if (signal?.aborted !== true) throw err
      throw new ProviderError(provider, "cancelled")
    }
  }

  /**
   * Reads the reply's next event, or says how the call ends when the event does not come within the limits that hold at
   * this point. A call that is already over its limits, or cancelled, is not read from at all.
   */
  async function nextEvent(
    read: () => Promise<IteratorResult<LlmEvent>>,
    at: { elapsedMs: number; begun: boolean; silentMs: number; limits: RoleLimits; signal: AbortSignal | undefined }
  ): Promise<IteratorResult<LlmEvent> | Cut> {
    const totalLeft = at.limits.totalMs - at.elapsedMs
    const silenceLeft = at.begun ? STALL_MS - at.silentMs : at.limits.firstTokenMs - at.elapsedMs
    const [ms, cut]: [number, Cut] = totalLeft <= silenceLeft ? [totalLeft, TOO_LONG] : [silenceLeft, at.begun ? STALLED : NO_FIRST_TOKEN]
    if (at.signal?.aborted === true) return CANCELLED
    if (ms <= 0) return cut
    const waited = await waitFor(clock, read(), { ms, signal: at.signal })
    if (waited === "aborted") return CANCELLED
    return waited === "timed_out" ? cut : waited.settled
  }

  /** Keeps one try at a reply as it ended, and tells the role's breaker of a try at the role's own model. */
  function endTry(
    call: TextCall,
    { target, trial }: Route,
    measured: Pick<MeteredCall, "usage" | "cost" | "startedAt" | "firstTokenMs" | "totalMs">,
    how: Ending
  ): Ending {
    const { role, own, request, purposeRef } = call
    const { provider, model } = target
    meter.record({ role, provider, model, ...measured, outcome: how.outcome, errorCode: how.errorCode, purposeRef, budget: request.budget })
    if (how.outcome === "ok") retryRuns.delete(role)
    if (model === own.model) settleBreaker(role, own, how.verdict, trial)
    return how
  }

  /** One try at a reply, from one model. However it ends, it ends once: `endTry` hears of it a single time. */
  async function* attempt(call: TextCall, routed: Route): AsyncGenerator<LlmEvent, void, void> {
    const { role, request } = call
    const { target } = routed
    const startedAt = clock.now()
    const began = clock.monotonic()
    const elapsed = (): number => clock.monotonic() - began
    const stop = new AbortController()
    let firstTokenMs: number | null = null
    // How long the reply has been waited for since its last text or call. What its reader takes over a piece is not the reply's silence.
    let silentMs = 0
    let replies: AsyncIterator<LlmEvent> | undefined
    // The provider is first reached by the first read, so a call that is cancelled before that never reaches it.
    const read = (): Promise<IteratorResult<LlmEvent>> => {
      replies ??= call.client.stream(providerRequest(request, target, stop.signal))[Symbol.asyncIterator]()
      return replies.next()
    }
    let ending: Ending | undefined
    // With no count from the provider, a try that never reached it used nothing, and what one that reached it cost cannot be told.
    const end = (how: Ending, used: Used = replies === undefined ? NOTHING_USED : NOT_COUNTED): Ending => {
      return endTry(call, routed, { ...used, startedAt, firstTokenMs, totalMs: elapsed() }, how)
    }
    try {
      for (;;) {
        const readAt = elapsed()
        const next = await nextEvent(read, {
          elapsedMs: readAt,
          begun: firstTokenMs !== null,
          silentMs,
          limits: limitsOf(role, request),
          signal: request.signal
        })
        if ("outcome" in next || next.done === true) {
          const cut = "outcome" in next ? next : INCOMPLETE
          ending = end(cut)
          throw new ProviderError(target.provider, cut.failure)
        }
        const event = next.value
        if (event.type === "end") {
          // A reply that ended with no count from its provider was made all the same: what it cost cannot be told.
          ending = end(DONE, event.usage === null ? NOT_COUNTED : { usage: event.usage, cost: "priced" })
          yield event
          return
        }
        // A piece with nothing in it is no text: it neither begins the reply nor reaches the reader, and the wait for it was silence.
        if (event.type === "text" && event.text === "") {
          silentMs += elapsed() - readAt
          continue
        }
        firstTokenMs ??= elapsed()
        silentMs = 0
        yield event
      }
    } catch (err) {
      ending ??= end(endingOf(err), usedBy(err))
      throw err
    } finally {
      // Left with no ending only when the reader stopped reading.
      ending ??= end(CANCELLED)
      if (ending.outcome !== "ok") stop.abort()
      closeQuietly(replies)
    }
  }

  /** Keeps a call the open breaker turned away, and makes the failure its caller is told of. */
  function turnedAway({ role, own, request, purposeRef }: TextCall): ProviderError {
    const { provider, model } = own
    const unreached = { ...NOTHING_USED, startedAt: clock.now(), firstTokenMs: null, totalMs: 0 }
    meter.record({ role, provider, model, ...unreached, outcome: "error", errorCode: TURNED_AWAY, purposeRef, budget: request.budget })
    return new TurnedAwayError(provider)
  }

  async function* stream(role: TextRole, request: RoleRequest, purposeRef?: string): AsyncGenerator<LlmEvent, void, void> {
    const own = resolveRole(role, settings(), secrets, catalog)
    let yielded = false
    let failed: ProviderError | undefined
    for (let tries = 1; ; tries += 1) {
      // Asked for at every try: a retry goes out with the key and to the address the provider has by then, or not at all.
      // It is asked before the breaker is, which could else give its one trial to a try that is never sent.
      const call: TextCall = { role, own, client: providers.get(own.provider), request, purposeRef }
      const routed = route(role, own)
      if (routed === undefined) {
        const away = turnedAway(call)
        // A call whose retry is turned away failed the way its own try did.
        throw failed ?? away
      }
      try {
        for await (const event of attempt(call, routed)) {
          yielded = true
          yield event
        }
        return
      } catch (err) {
        // Trying again is safe only while the reader has been handed nothing: a second reply would not go on from the first.
        if (request.once === true || tries > 1 || yielded || !(err instanceof ProviderError) || !err.retryable) throw err
        const waitMs = retryWaitMs(role, err)
        if (waitMs === undefined) throw err
        failed = err
        await pause(waitMs, request.signal, own.provider)
      }
    }
  }

  /** One request to the embedding model, held to its time limit and metered once however it ends. */
  async function embedOnce(
    send: EmbeddingProvider["embed"],
    provider: ProviderName,
    batch: Omit<EmbedRequest, "signal">,
    { signal, purposeRef, budget }: EmbedOptions
  ): Promise<Float32Array[]> {
    const startedAt = clock.now()
    const began = clock.monotonic()
    const stop = new AbortController()
    const end = ({ outcome, errorCode }: Ending, used: Used): void => {
      const measured = { ...used, startedAt, firstTokenMs: null, totalMs: clock.monotonic() - began }
      meter.record({ role: "embed", provider, model: batch.model, ...measured, outcome, errorCode, purposeRef, budget })
      if (outcome === "ok") retryRuns.delete("embed")
    }
    const cut = (how: Cut, used: Used): ProviderError => {
      stop.abort()
      end(how, used)
      return new ProviderError(provider, how.failure)
    }
    if (signal?.aborted === true) throw cut(CANCELLED, NOTHING_USED)
    let waited: Waited<EmbedReply>
    try {
      // The wait ends the moment the caller cancels, and the request with it, so the provider needs no signal but the runner's own.
      waited = await waitFor(clock, send({ ...batch, signal: stop.signal }), { ms: EMBED_LIMIT_MS, signal })
    } catch (err) {
      end(endingOf(err), usedBy(err) ?? NOT_COUNTED)
      throw err
    }
    if (typeof waited === "string") throw cut(waited === "aborted" ? CANCELLED : TOO_LONG, NOT_COUNTED)
    end(DONE, { usage: { ...NO_USAGE, inputTokens: waited.settled.inputTokens }, cost: "priced" })
    return waited.settled.vectors
  }

  /** What sends a request to the provider's embedding model, with the key and to the address the provider has now. */
  function embedderOf(provider: ProviderName): EmbeddingProvider["embed"] {
    const client = providers.get(provider)
    const send = client.embed?.bind(client)
    if (send === undefined) throw new KurokoError(`the catalog lists an embedding model for ${provider}, whose adapter cannot embed`)
    return send
  }

  async function embedBatch(provider: ProviderName, batch: Omit<EmbedRequest, "signal">, options: EmbedOptions): Promise<Float32Array[]> {
    for (let tries = 1; ; tries += 1) {
      // Asked for at every request, as a reply's client is at every try.
      const send = embedderOf(provider)
      try {
        return await embedOnce(send, provider, batch, options)
      } catch (err) {
        if (tries > 1 || options.once === true || !(err instanceof ProviderError) || !err.retryable) throw err
        const waitMs = retryWaitMs("embed", err)
        if (waitMs === undefined) throw err
        await pause(waitMs, options.signal, provider)
      }
    }
  }

  return {
    stream,
    async embed(texts, purpose, options) {
      const model = resolveEmbedding(settings(), secrets, catalog)
      if (model === null) throw new RpcError("not_configured", NO_EMBEDDING_MODEL)
      // The model is the call's own from here on, so that every vector of a call is one model's.
      const vectors: Float32Array[] = []
      for (let from = 0; from < texts.length; from += EMBED_BATCH) {
        const batch = { model: model.model, dimensions: model.dimensions, texts: texts.slice(from, from + EMBED_BATCH), purpose }
        vectors.push(...(await embedBatch(model.provider, batch, options)))
      }
      return vectors
    },
    embedding() {
      const model = resolveEmbedding(settings(), secrets, catalog)
      return model === null ? null : { model: model.model, dimensions: model.dimensions }
    }
  }
}

function nameOf({ provider, model }: RoleModel): string {
  return `${provider}/${model}`
}

/** The limits a reply is held to: the role's own, with more time in all for one given room to be long. */
function limitsOf(role: TextRole, { longReply }: RoleRequest): RoleLimits {
  const own = ROLE_LIMITS[role]
  return longReply === true ? { ...own, totalMs: Math.max(own.totalMs, LONG_REPLY_MS) } : own
}

/** The request a provider is sent for a role's call. The effort is the caller's when it names one, and the model's own otherwise. */
function providerRequest(
  { signal, effort, once: _once, budget: _budget, longReply: _longReply, ...request }: RoleRequest,
  target: RoleModel,
  stop: AbortSignal
): LlmRequest {
  // A reply may be cancelled while nobody is reading it, so the provider's request ends by the caller's signal as by the runner's.
  const ended = signal === undefined ? stop : AbortSignal.any([signal, stop])
  return { ...request, model: target.model, effort: effort ?? target.effort, signal: ended }
}

/**
 * Waits for `work` until it settles, `ms` have passed or the signal aborts, whichever comes first. Whatever `work`
 * does once the wait is over is dropped, a rejection too.
 */
function waitFor<T>(clock: Clock, work: Promise<T>, { ms, signal }: { ms?: number; signal: AbortSignal | undefined }): Promise<Waited<T>> {
  return new Promise((resolve, reject) => {
    const cancelTimer = ms === undefined ? undefined : clock.setTimeout(() => finish(() => resolve("timed_out")), ms)
    const onAbort = (): void => finish(() => resolve("aborted"))
    function finish(settleWait: () => void): void {
      cancelTimer?.()
      signal?.removeEventListener("abort", onAbort)
      settleWait()
    }
    signal?.addEventListener("abort", onAbort, { once: true })
    work.then(
      (value) => finish(() => resolve({ settled: value })),
      (err: unknown) => finish(() => reject(err))
    )
  })
}

/** How a call that threw ended: a provider's failure by its kind, anything else by its name alone. */
function endingOf(err: unknown): Ending {
  if (!(err instanceof ProviderError)) {
    // A message can quote what was sent, so of an error that is not the provider's own only a plain class name is kept.
    return { outcome: "error", errorCode: err instanceof Error && PLAIN_NAME.test(err.name) ? err.name : "unknown", verdict: "failed" }
  }
  const verdict = NOT_THE_MODELS.has(err.failure) ? "ignored" : "failed"
  if (err.failure === "cancelled" || err.failure === "stalled") return { outcome: err.failure, errorCode: null, verdict }
  if (err.failure === "timeout") return { outcome: "timeout", errorCode: "provider", verdict }
  return { outcome: "error", errorCode: err.failure, verdict }
}

/** What a call that threw had used, when its provider had counted it: a reply that is refused or cut short is counted too. */
function usedBy(err: unknown): Used | undefined {
  if (!(err instanceof ProviderError) || err.spent === undefined) return undefined
  return { usage: err.spent.usage, cost: err.spent.billed ? "priced" : "free" }
}

/** Lets a reply that is no longer read shut down. Its call has ended by then, so whatever that brings up changes nothing. */
function closeQuietly(replies: AsyncIterator<LlmEvent> | undefined): void {
  void (async () => {
    await replies?.return?.()
  })().catch(() => {})
}
