import { CHECK_PROMPT } from "../answer/prompts/check"
import {
  ProviderError,
  type EmbeddingProvider,
  type EmbedRequest,
  type LlmEvent,
  type LlmProvider,
  type LlmRequest,
  type LlmUsage,
  type ProviderName
} from "../models/types"
import type { Clock } from "../platform/clock"
import { KurokoError } from "../platform/errors"
import { HashEmbedder } from "./hashEmbedder"

type EndEvent = Extract<LlmEvent, { type: "end" }>
/** What a scripted end event reports: what the reply used, or `uncounted`, as an end comes whose provider gave no count. */
type EndStep = (Partial<LlmUsage> | { uncounted: true }) & { stop?: EndEvent["stop"] }

/**
 * One step of a scripted reply: a piece of text, a wait that lasts until the test has moved the clock past it, a failure,
 * the end event with what it reports, or `cutOff`, which closes the stream with no end event as a lost connection can.
 */
export type ReplyStep = string | { pauseMs: number } | { fail: Error } | { end: EndStep } | { cutOff: true }

/** The steps of a reply, or what makes them from the request. Steps that run out without ending are followed by a plain end event. */
export type ScriptedReply = ReplyStep[] | ((request: LlmRequest) => ReplyStep[])

/**
 * What a scripted embedding call does: wait on the clock, fail instead of answering, or answer with vectors of so many numbers
 * in place of the length it was asked for.
 */
export type EmbedStep = { pauseMs: number } | { fail: Error } | { dimensions: number }

/** Thrown by a scripted double for a call it cannot answer from its script; it names a place at most, never what was asked. */
export class UnscriptedCallError extends KurokoError {}

const NO_USAGE: LlmUsage = { inputTokens: 0, cachedInputTokens: 0, cacheWriteTokens: 0, outputTokens: 0 }
// What a check that no test scripted is answered: a stand-in confirms nothing, and takes nothing away, by itself.
const NOTHING_STATED: ReplyStep[] = [JSON.stringify({ support: [], against: [], verdict: "NOT_STATED" })]

/** Whether a request puts a line of an answer to the checker: it alone asks for a reply under the checker's schema. */
export function isLineCheck(request: Pick<LlmRequest, "jsonSchema">): boolean {
  return request.jsonSchema?.name === CHECK_PROMPT.schema.name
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
  private readonly embedSteps: EmbedStep[][] = []
  private readonly seen: LlmRequest[] = []
  private readonly seenEmbeds: EmbedRequest[] = []

  /** The clock is what a scripted pause waits on; the name is "openai" when omitted. */
  constructor({ clock, name = "openai" }: { clock: Clock; name?: ProviderName }) {
    this.clock = clock
    this.name = name
    this.embedder = new HashEmbedder(name)
  }

  /** Every request `stream` was called with, in order, whether or not a reply was scripted for it. */
  get requests(): readonly LlmRequest[] {
    return this.seen
  }

  /** Every request `embed` was called with, in order. */
  get embedRequests(): readonly EmbedRequest[] {
    return this.seenEmbeds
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

  /** Scripts what one embedding call does: the first that has nothing scripted yet. */
  embedReply(steps: EmbedStep[]): this {
    this.embedSteps.push(steps)
    return this
  }

  /** Takes the call's reply from the script at once; like any provider's, the reply itself begins when it is first read. */
  stream(request: LlmRequest): AsyncIterable<LlmEvent> {
    this.seen.push(request)
    const scripted = isLineCheck(request) ? (this.checkReplies.shift() ?? this.everyCheckReply) : (this.replies.shift() ?? this.everyReply)
    return this.play(request, this.seen.length, scripted)
  }

  async embed(request: EmbedRequest): Promise<{ vectors: Float32Array[]; inputTokens: number }> {
    this.seenEmbeds.push(request)
    this.refuseIfCancelled(request.signal)
    let { dimensions } = request
    for (const step of this.embedSteps.shift() ?? []) {
      if ("fail" in step) throw step.fail
      if ("dimensions" in step) dimensions = step.dimensions
      else await this.pause(step.pauseMs, request.signal)
    }
    return this.embedder.embed({ ...request, dimensions })
  }

  private async *play(request: LlmRequest, call: number, scripted: ScriptedReply | undefined): AsyncGenerator<LlmEvent, void, void> {
    if (scripted === undefined) throw new UnscriptedCallError(`no reply is scripted for call ${call} to stream`)
    this.refuseIfCancelled(request.signal)
    for (const step of typeof scripted === "function" ? scripted(request) : scripted) {
      if (typeof step === "string") yield { type: "text", text: step }
      else if ("pauseMs" in step) await this.pause(step.pauseMs, request.signal)
      else if ("fail" in step) throw step.fail
      else if ("cutOff" in step) return
      else {
        yield endEvent(step.end)
        return
      }
    }
    yield endEvent({})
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

function endEvent({ stop = "complete", ...used }: EndStep): EndEvent {
  return { type: "end", usage: "uncounted" in used ? null : { ...NO_USAGE, ...used }, stop }
}
