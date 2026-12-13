import { CHECK_PROMPT } from "../answer/prompts/check"
import { EXTRACT_PROMPT } from "../ingest/extractPrompt"
import { NOTE_SCHEMA } from "../ingest/notes"
import { VERDICT_PROMPT } from "../ingest/verdictPrompt"
import {
  asksForTools,
  ProviderError,
  TAKES_TOOLS,
  type EmbeddingProvider,
  type EmbedRequest,
  type ListedModel,
  type LlmEvent,
  type LlmProvider,
  type LlmReplay,
  type LlmRequest,
  type LlmToolCall,
  type LlmUsage,
  type ProviderName
} from "../models/types"
import type { Clock } from "../platform/clock"
import { KurokoError } from "../platform/errors"
import { HashEmbedder } from "./hashEmbedder"

type EndEvent = Extract<LlmEvent, { type: "end" }>
/** What a scripted end reports: what the reply used, or `uncounted`; why it stopped; what goes back from a turn that asked for calls. */
type EndStep = (Partial<LlmUsage> | { uncounted: true }) & { stop?: EndEvent["stop"]; replay?: LlmReplay }

/**
 * One step of a scripted reply: a piece of text, a call, a wait that lasts until the test has moved the clock past it, a failure,
 * the end event with what it reports, or `cutOff`, which closes the stream with no end event as a lost connection can.
 */
export type ReplyStep = string | { call: LlmToolCall } | { pauseMs: number } | { fail: Error } | { end: EndStep } | { cutOff: true }

/** The steps of a reply, or what makes them from the request. Steps that run out without ending are followed by a plain end event. */
export type ScriptedReply = ReplyStep[] | ((request: LlmRequest) => ReplyStep[])

/**
 * What a scripted embedding call does: wait on the clock, fail instead of answering, answer with vectors of so many numbers
 * in place of the length it was asked for, or report a count of its own.
 */
export type EmbedStep = { pauseMs: number } | { fail: Error } | { dimensions: number } | { inputTokens: number }

/** What a scripted listing of the models does before it answers: wait on the clock, or fail instead of answering. */
export type ModelListStep = { pauseMs: number } | { fail: Error }

/** Thrown by a scripted double for a call it cannot answer from its script; it names a place at most, never what was asked. */
export class UnscriptedCallError extends KurokoError {}

const NO_USAGE: LlmUsage = { inputTokens: 0, cachedInputTokens: 0, cacheWriteTokens: 0, outputTokens: 0 }
// What a check that no test scripted is answered: a stand-in confirms nothing, and takes nothing away, by itself.
const NOTHING_STATED: ReplyStep[] = [JSON.stringify({ support: [], against: [], verdict: "NOT_STATED" })]
// What a reading of a unit that no test scripted is answered: a stand-in finds no statement in anything by itself.
const NO_STATEMENT: ReplyStep[] = [JSON.stringify({ claims: [] })]
// What a verdict that no test scripted is answered: a stand-in finds no two decisions at odds by itself.
const BOTH_HOLD: ReplyStep[] = [JSON.stringify({ new_quote: "", old_quote: "", basis: "", verdict: "compatible" })]
// What a reading of a chunk for search that no test scripted is answered: a stand-in finds nothing settled by itself.
const SETTLES_NOTHING: ReplyStep[] = [JSON.stringify({ statements: [] })]

/** Whether a request puts a line of an answer to the checker: it alone asks for a reply under the checker's schema. */
export function isLineCheck(request: Pick<LlmRequest, "jsonSchema">): boolean {
  return request.jsonSchema?.name === CHECK_PROMPT.schema.name
}

/** Whether a request puts a unit to the extraction model: it alone asks for a reply under the extraction's schema. */
export function isExtraction(request: Pick<LlmRequest, "jsonSchema">): boolean {
  return request.jsonSchema?.name === EXTRACT_PROMPT.name
}

/** Whether a request puts a chunk to the reading for search: it alone asks for a reply under the reading's schema. */
export function isNoteReading(request: Pick<LlmRequest, "jsonSchema">): boolean {
  return request.jsonSchema?.name === NOTE_SCHEMA.name
}

/** Whether a request puts a pair of decisions to the verdict: it alone asks for a reply under the verdict's schema. */
export function isVerdict(request: Pick<LlmRequest, "jsonSchema">): boolean {
  return request.jsonSchema?.name === VERDICT_PROMPT.name
}

/**
 * A reply that confirms the line a check puts: SUPPORTED, pointing at every segment of the excerpts the line cites. Code
 * still holds it to those segments, so it confirms only a line whose names and numbers they hold.
 */
export function confirming(request: LlmRequest): ReplyStep[] {
  const cited = /^Cites: (.+)$/m.exec(request.messages.at(-1)?.text ?? "")?.[1]?.split(", ") ?? []
  const ids = [...(request.cachedContext ?? "").matchAll(/^\[((E\d+)\.\d+)\]/gm)]
  const support = ids.flatMap(([, id, excerpt]) => (id !== undefined && excerpt !== undefined && cited.includes(excerpt) ? [id] : []))
  return [JSON.stringify({ support, against: [], verdict: "SUPPORTED" })]
}

/**
 * A model provider whose replies the test writes, and that keeps every request it was sent. Its embedding calls answer
 * with the vectors of a HashEmbedder, after whatever the test scripted for them.
 */
export class ScriptedLlm implements LlmProvider, EmbeddingProvider {
  readonly name: ProviderName
  private readonly clock: Clock
  private readonly embedder: HashEmbedder
  private readonly replies: ScriptedReply[] = []
  private everyReply: ScriptedReply | undefined
  private readonly checkReplies: ScriptedReply[] = []
  private everyCheckReply: ScriptedReply = NOTHING_STATED
  private readonly extractReplies: ScriptedReply[] = []
  private everyExtractReply: ScriptedReply = NO_STATEMENT
  private readonly verdictReplies: ScriptedReply[] = []
  private everyVerdictReply: ScriptedReply = BOTH_HOLD
  private readonly noteReplies: ScriptedReply[] = []
  private everyNoteReply: ScriptedReply = SETTLES_NOTHING
  private readonly embedSteps: EmbedStep[][] = []
  private listed: ListedModel[] = []
  private listSteps: ModelListStep[] = []
  private readonly seen: LlmRequest[] = []
  private readonly seenExtractions: LlmRequest[] = []
  private readonly seenVerdicts: LlmRequest[] = []
  private readonly seenNotes: LlmRequest[] = []
  private readonly seenEmbeds: EmbedRequest[] = []
  private readonly seenListings: AbortSignal[] = []

  /** The clock is what a scripted pause waits on; the name is "openai" when omitted. */
  constructor({ clock, name = "openai" }: { clock: Clock; name?: ProviderName }) {
    this.clock = clock
    this.name = name
    this.embedder = new HashEmbedder(name)
  }

  /**
   * Every request `stream` was called with but an extraction, a verdict or a reading for search, in order, whether or not a reply was
   * scripted for it.
   */
  get requests(): readonly LlmRequest[] {
    return this.seen
  }

  /** Every extraction `stream` was called with, in order; `requests` holds none of them. */
  get extractRequests(): readonly LlmRequest[] {
    return this.seenExtractions
  }

  /** Every verdict `stream` was called with, in order; `requests` holds none of them. */
  get verdictRequests(): readonly LlmRequest[] {
    return this.seenVerdicts
  }

  /** Every reading of a chunk for search `stream` was called with, in order; `requests` holds none of them. */
  get noteRequests(): readonly LlmRequest[] {
    return this.seenNotes
  }

  /** Every request `embed` was called with, in order. */
  get embedRequests(): readonly EmbedRequest[] {
    return this.seenEmbeds
  }

  /** The signal each listing was handed, in order: how many there were, and whether each was called off. */
  get listings(): readonly AbortSignal[] {
    return this.seenListings
  }

  /** Scripts the reply to one call: the first that has none yet. */
  reply(reply: ScriptedReply): this {
    this.replies.push(reply)
    return this
  }

  /** Scripts the reply to every call that no reply of its own is left for. */
  replyAlways(reply: ScriptedReply): this {
    this.everyReply = reply
    return this
  }

  /** Scripts the reply to one line check: the first that has none yet. No reply scripted by `reply` goes to a line check. */
  checkReply(reply: ScriptedReply): this {
    this.checkReplies.push(reply)
    return this
  }

  /** Scripts the reply to every line check that no reply of its own is left for; until then such a check is answered NOT_STATED. */
  checkReplyAlways(reply: ScriptedReply): this {
    this.everyCheckReply = reply
    return this
  }

  /** Scripts the reply to one extraction: the first that has none yet. No reply scripted by `reply` goes to an extraction. */
  extractReply(reply: ScriptedReply): this {
    this.extractReplies.push(reply)
    return this
  }

  /** Scripts the reply to every extraction that no reply of its own is left for; until then one is answered with no statement. */
  extractReplyAlways(reply: ScriptedReply): this {
    this.everyExtractReply = reply
    return this
  }

  /** Scripts the reply to one verdict: the first that has none yet. No reply scripted by `reply` goes to a verdict. */
  verdictReply(reply: ScriptedReply): this {
    this.verdictReplies.push(reply)
    return this
  }

  /** Scripts the reply to every verdict that no reply of its own is left for; until then one is answered `compatible`. */
  verdictReplyAlways(reply: ScriptedReply): this {
    this.everyVerdictReply = reply
    return this
  }

  /** Scripts the reply to one reading for search: the first that has none yet. No reply scripted by `reply` goes to such a reading. */
  noteReply(reply: ScriptedReply): this {
    this.noteReplies.push(reply)
    return this
  }

  /** Scripts the reply to every reading for search that no reply of its own is left for; until then one is answered with no statement. */
  noteReplyAlways(reply: ScriptedReply): this {
    this.everyNoteReply = reply
    return this
  }

  /** Scripts what one embedding call does: the first that has nothing scripted yet. */
  embedReply(steps: EmbedStep[]): this {
    this.embedSteps.push(steps)
    return this
  }

  /** Scripts what every later listing of the models answers, after the steps; until then a listing answers no model. */
  listReply(models: ListedModel[], steps: ModelListStep[] = []): this {
    this.listed = models
    this.listSteps = steps
    return this
  }

  /**
   * Takes the call's reply from the script at once; like any provider's, the reply itself begins when it is first read. A call
   * that asks for tools of a provider whose adapter takes none is refused at once instead, as that adapter refuses it, and takes no reply.
   */
  stream(request: LlmRequest): AsyncIterable<LlmEvent> {
    const seen = isExtraction(request)
      ? this.seenExtractions
      : isVerdict(request)
        ? this.seenVerdicts
        : isNoteReading(request)
          ? this.seenNotes
          : this.seen
    seen.push(request)
    if (!TAKES_TOOLS.has(this.name) && asksForTools(request)) throw new ProviderError(this.name, "bad_request")
    return this.play(request, seen.length, this.scriptedFor(request))
  }

  private scriptedFor(request: LlmRequest): ScriptedReply | undefined {
    if (isExtraction(request)) return this.extractReplies.shift() ?? this.everyExtractReply
    if (isVerdict(request)) return this.verdictReplies.shift() ?? this.everyVerdictReply
    if (isNoteReading(request)) return this.noteReplies.shift() ?? this.everyNoteReply
    if (isLineCheck(request)) return this.checkReplies.shift() ?? this.everyCheckReply
    return this.replies.shift() ?? this.everyReply
  }

  async embed(request: EmbedRequest): Promise<{ vectors: Float32Array[]; inputTokens: number }> {
    this.seenEmbeds.push(request)
    this.refuseIfCancelled(request.signal)
    let { dimensions } = request
    let counted: number | undefined
    for (const step of this.embedSteps.shift() ?? []) {
      if ("fail" in step) throw step.fail
      if ("dimensions" in step) dimensions = step.dimensions
      else if ("inputTokens" in step) counted = step.inputTokens
      else await this.pause(step.pauseMs, request.signal)
    }
    const embedded = await this.embedder.embed({ ...request, dimensions })
    return { ...embedded, inputTokens: counted ?? embedded.inputTokens }
  }

  /** Plays the script; a pause the signal ends throws ProviderError `cancelled`. */
  async listModels(signal: AbortSignal): Promise<ListedModel[]> {
    this.seenListings.push(signal)
    this.refuseIfCancelled(signal)
    for (const step of this.listSteps) {
      if ("fail" in step) throw step.fail
      await this.pause(step.pauseMs, signal)
    }
    // A copy for each listing, as a provider's answers are: what one caller changes in its answer is in no later one.
    return this.listed.map((model) => ({ ...model }))
  }

  private async *play(request: LlmRequest, call: number, scripted: ScriptedReply | undefined): AsyncGenerator<LlmEvent, void, void> {
    if (scripted === undefined) throw new UnscriptedCallError(`no reply is scripted for call ${call} to stream`)
    this.refuseIfCancelled(request.signal)
    const told: LlmToolCall[] = []
    for (const step of typeof scripted === "function" ? scripted(request) : scripted) {
      if (typeof step === "string") yield { type: "text", text: step }
      else if ("call" in step) {
        told.push(step.call)
        yield { type: "tool_call", call: step.call }
      } else if ("pauseMs" in step) await this.pause(step.pauseMs, request.signal)
      else if ("fail" in step) throw step.fail
      else if ("cutOff" in step) return
      else {
        yield this.endEvent(step.end, told)
        return
      }
    }
    yield this.endEvent({}, told)
  }

  /**
   * A turn's end, which by default asks for the calls it told of and sends back a copy of each, as a provider sends items of its own.
   * Its usage is made of the step's counts alone: a replay in it would leave the turn's recording unreadable.
   */
  private endEvent({ stop, replay, ...used }: EndStep, told: readonly LlmToolCall[]): EndEvent {
    const usage = "uncounted" in used ? null : { ...NO_USAGE, ...used }
    const stopped = stop ?? (told.length === 0 ? "complete" : "tool_calls")
    if (stopped !== "tool_calls") return { type: "end", usage, stop: stopped }
    return { type: "end", usage, stop: stopped, replay: replay ?? { provider: this.name, items: told.map((call) => ({ ...call })) } }
  }

  private refuseIfCancelled(signal: AbortSignal | undefined): void {
    if (signal?.aborted) throw new ProviderError(this.name, "cancelled")
  }

  private async pause(ms: number, signal: AbortSignal | undefined): Promise<void> {
    try {
      await this.clock.sleep(ms, signal)
    } catch (err) {
      // A sleep ends early only when its call is cancelled, which a provider reports as a failure of its own kind.
      this.refuseIfCancelled(signal)
      throw err
    }
  }
}
