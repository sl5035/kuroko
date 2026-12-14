import { createHash } from "node:crypto"
import { describeIssues } from "@kuroko/protocol"
import { z } from "zod"
import { KurokoError } from "../platform/errors"
import type { ProviderAdapters, ProviderClient } from "./registry"
import {
  PROVIDER_NAMES,
  ProviderError,
  type EmbeddingProvider,
  type EmbedRequest,
  type LlmEvent,
  type LlmProvider,
  type LlmRequest,
  type ProviderName
} from "./types"

/** Receives each line of a recording, without its line end. */
export type CassetteSink = (line: string) => void

/** What a core does with a recording: writes every call to a provider into it as a line, or answers every call from its lines. */
export type Cassette = { record: CassetteSink } | { replay: Iterable<string> }

/** Thrown when a cassette cannot answer: one of its lines cannot be read, or it has no unused line for a request. */
export class CassetteError extends KurokoError {}

const USAGE_SCHEMA = z.strictObject({
  inputTokens: z.number(),
  cachedInputTokens: z.number(),
  cacheWriteTokens: z.number(),
  outputTokens: z.number()
})
const REPLAY_SCHEMA = z.strictObject({ provider: z.enum(PROVIDER_NAMES), items: z.array(z.unknown()) })
const EVENT_SCHEMA: z.ZodType<LlmEvent> = z.discriminatedUnion("type", [
  z.strictObject({ type: z.literal("text"), text: z.string() }),
  z.strictObject({
    type: z.literal("tool_call"),
    call: z.strictObject({ id: z.string(), name: z.string(), input: z.unknown().optional() })
  }),
  z
    .strictObject({
      type: z.literal("end"),
      usage: USAGE_SCHEMA.nullable(),
      stop: z.enum(["complete", "length", "tool_calls"]),
      replay: REPLAY_SCHEMA.optional()
    })
    // What goes back to the provider comes with a turn that asked for calls, and with no other.
    .refine((end) => (end.stop === "tool_calls") === (end.replay !== undefined), { path: ["replay"] })
])
const FAILURE_SCHEMA = z.strictObject({
  failure: z.enum(["auth", "rate_limited", "unavailable", "bad_request", "timeout", "stalled", "refused"]),
  status: z.number().optional(),
  retryAfterMs: z.number().optional(),
  spent: z.strictObject({ usage: USAGE_SCHEMA, billed: z.boolean() }).optional()
})
// A call's key says which request the line answers; the model is repeated in the open so that a reader can tell the lines apart.
const CALL = { key: z.string().regex(/^[0-9a-f]{64}$/), model: z.string(), failure: FAILURE_SCHEMA.optional() }
const STREAM_SCHEMA = z.strictObject({ kind: z.literal("stream"), ...CALL, events: z.array(EVENT_SCHEMA) })
const EMBED_SCHEMA = z.strictObject({ kind: z.literal("embed"), ...CALL, vectors: z.array(z.array(z.number())), inputTokens: z.number() })
const LINE_SCHEMA = z.discriminatedUnion("kind", [STREAM_SCHEMA, EMBED_SCHEMA])

type Failure = z.infer<typeof FAILURE_SCHEMA>
type StreamLine = z.infer<typeof STREAM_SCHEMA>
type EmbedLine = z.infer<typeof EMBED_SCHEMA>

/** The key a request is kept under: the SHA-256 of its canonical JSON, which is everything in it but the signal. */
export function requestKey({ signal: _signal, ...request }: LlmRequest | EmbedRequest): string {
  return createHash("sha256").update(canonicalJson(request)).digest("hex")
}

/**
 * The adapters a core builds its providers with, as a cassette has them: every client they build recorded, or every call
 * answered from the recording, whatever key and address a client is built with, so that no provider is reached.
 */
export function withCassette(adapters: ProviderAdapters, cassette: Cassette | undefined): ProviderAdapters {
  if (cassette === undefined) return adapters
  if ("record" in cassette) {
    const { record } = cassette
    return {
      openai: (options) => recording(adapters.openai(options), record),
      anthropic: (options) => recording(adapters.anthropic(options), record)
    }
  }
  // Read once and kept for the core's life: a client that is built again for a new key goes on where the recording had got to.
  const lines = [...cassette.replay]
  const replayed = { openai: replaying(lines, "openai"), anthropic: replaying(lines, "anthropic") }
  return { openai: () => replayed.openai, anthropic: () => replayed.anthropic }
}

/**
 * Passes every call through to the provider and writes each reply or embedding as one JSON line under the request's key, with
 * the failure of a call the provider failed. A call that was cancelled, or whose reply was left unread, is not kept.
 */
export function recording(provider: ProviderClient, sink: CassetteSink): ProviderClient {
  const embed = provider.embed?.bind(provider)
  return {
    name: provider.name,
    stream: (request) => recordStream(provider, request, sink),
    // A listing is kept nowhere: no answer a recording replays depends on one.
    listModels: (signal) => provider.listModels(signal),
    ...(embed === undefined ? {} : { embed: (request: EmbedRequest) => recordEmbed(embed, request, sink) })
  }
}

/**
 * Answers each reply and embedding from a recording, as the provider `name`, and reaches nothing: a call takes the next unused
 * line of its request in the order recorded, and throws CassetteError when none is left, as a listing of the models always does.
 */
export function replaying(lines: Iterable<string>, name: ProviderName): LlmProvider & EmbeddingProvider {
  const streams = new Map<string, StreamLine[]>()
  const embeds = new Map<string, EmbedLine[]>()
  let lineNumber = 0
  for (const text of lines) {
    lineNumber += 1
    if (text.trim() === "") continue
    const line = readCassetteLine(text, lineNumber)
    if (line.kind === "stream") keep(streams, line)
    else keep(embeds, line)
  }
  return {
    name,
    // A call takes its line when it is made, so that calls with the same request are answered in the order they were made in.
    stream: (request) => replayStream(name, request, take(streams, request)),
    async embed(request) {
      const line = take(embeds, request) ?? missing("embed", request)
      if (line.failure !== undefined) throw failed(name, line.failure)
      return { vectors: line.vectors.map((vector) => Float32Array.from(vector)), inputTokens: line.inputTokens }
    },
    async listModels() {
      throw new CassetteError("a recording answers no listing of models")
    }
  }
}

async function* replayStream(name: ProviderName, request: LlmRequest, line: StreamLine | undefined): AsyncGenerator<LlmEvent, void, void> {
  if (line === undefined) return missing("stream", request)
  yield* line.events
  if (line.failure !== undefined) throw failed(name, line.failure)
}

async function* recordStream(provider: LlmProvider, request: LlmRequest, sink: CassetteSink): AsyncGenerator<LlmEvent, void, void> {
  const events: LlmEvent[] = []
  let written = false
  const write = (failure?: Failure): void => {
    written = true
    sink(JSON.stringify({ kind: "stream", key: requestKey(request), model: request.model, failure, events }))
  }
  try {
    for await (const event of provider.stream(request)) {
      events.push(event)
      // Written before the end is handed on: a reader has the whole reply then, and may never ask for more.
      if (event.type === "end") write()
      yield event
    }
  } catch (err) {
    const failure = failureOf(err)
    if (!written && failure !== undefined) write(failure)
    throw err
  }
  // A stream that closed without an end event is kept as it was, to close the same way when it is replayed.
  if (!written) write()
}

async function recordEmbed(embed: EmbeddingProvider["embed"], request: EmbedRequest, sink: CassetteSink) {
  const write = (reply: { vectors: number[][]; inputTokens: number }, failure?: Failure): void =>
    sink(JSON.stringify({ kind: "embed", key: requestKey(request), model: request.model, failure, ...reply }))
  let embedded: Awaited<ReturnType<EmbeddingProvider["embed"]>>
  try {
    embedded = await embed(request)
  } catch (err) {
    const failure = failureOf(err)
    if (failure !== undefined) write({ vectors: [], inputTokens: 0 }, failure)
    throw err
  }
  write({ vectors: embedded.vectors.map((vector) => [...vector]), inputTokens: embedded.inputTokens })
  return embedded
}

/** What a provider's failure is kept as. A cancelled call is the caller's doing and not the provider's, so it is not kept. */
function failureOf(err: unknown): Failure | undefined {
  if (!(err instanceof ProviderError) || err.failure === "cancelled") return undefined
  return { failure: err.failure, status: err.status, retryAfterMs: err.retryAfterMs, spent: err.spent }
}

function failed(name: ProviderName, { failure, status, retryAfterMs, spent }: Failure): ProviderError {
  return new ProviderError(name, failure, status, retryAfterMs, spent)
}

/** A line of a recording as the call it keeps; throws CassetteError, naming the line by its number, for one that is no such call. */
export function readCassetteLine(text: string, lineNumber: number): StreamLine | EmbedLine {
  let json: unknown
  try {
    json = JSON.parse(text)
  } catch {
    // The parser's message quotes the line, which holds a reply, so it is not kept as the cause.
    throw new CassetteError(`line ${lineNumber} of the cassette is not JSON`)
  }
  const line = LINE_SCHEMA.safeParse(json)
  if (!line.success) throw new CassetteError(`line ${lineNumber} of the cassette is not a recorded call: ${describeIssues(line.error)}`)
  return line.data
}

function keep<L extends { key: string }>(lines: Map<string, L[]>, line: L): void {
  const sameRequest = lines.get(line.key)
  if (sameRequest === undefined) lines.set(line.key, [line])
  else sameRequest.push(line)
}

/** The first unused line that answers the request, which is used with that; undefined when there is none. */
function take<L>(lines: Map<string, L[]>, request: LlmRequest | EmbedRequest): L | undefined {
  return lines.get(requestKey(request))?.shift()
}

function missing(kind: "stream" | "embed", request: LlmRequest | EmbedRequest): never {
  // The key and the model are all that is said of the request: the rest of it is a prompt.
  throw new CassetteError(`the cassette has no unused line for the ${kind} request ${requestKey(request)} to the model ${request.model}`)
}

/** A value as JSON with every object's members in the order of their names, so that equal values give the same text. */
function canonicalJson(value: unknown): string {
  return JSON.stringify(value, (_name, member: unknown) =>
    isRecord(member) ? Object.fromEntries(Object.entries(member).sort(byName)) : member
  )
}

function byName([first]: [string, unknown], [second]: [string, unknown]): number {
  return first < second ? -1 : first > second ? 1 : 0
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value)
}
