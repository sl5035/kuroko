import { createHash } from "node:crypto"
import { once } from "node:events"
import http, { type IncomingMessage, type ServerResponse } from "node:http"
import type { AddressInfo } from "node:net"

/** An excerpt of the evidence a request brought: its number, the line that labels it, and its text. */
interface SentExcerpt {
  n: number
  label: string
  text: string
}

/** A segment of the evidence a line check brought: the name a verdict points at it by, and its text. */
interface SentSegment {
  id: string
  text: string
}

/**
 * A request the provider served, as a test asks after it: what a core sent, and what a text request was told. `said` is
 * the conversation so far that came with a question asked in a meeting, a line for each thing said, behind who said it.
 */
type ServedRequest =
  | { kind: "text"; model: string; question: string; excerpts: SentExcerpt[]; said: string[]; reply: string }
  // A line of an answer put to the provider: its one message whole, what that names, and every segment sent with it.
  // `sent` is the text of everything the request brought, item by item: there a test looks for what no check may carry.
  | {
      kind: "check"
      model: string
      message: string
      question: string
      line: string
      cites: number[]
      segments: SentSegment[]
      sent: string
      reply: string
    }
  // A turn of a deeper search, which offers tools: the excerpts of the first search and then those its calls showed, how
  // many results of calls it brought back, and what it was answered: a search for `searched`, or else `reply`.
  | {
      kind: "turn"
      model: string
      question: string
      excerpts: SentExcerpt[]
      results: number
      searched: string | null
      reply: string
    }
  // A line put to the classifier: the line it heard, without the lines said before it, and the verdict it was told.
  | { kind: "verdict"; model: string; heard: string; reply: string }
  | { kind: "embeddings"; model: string; dimensions: number; texts: string[] }

export interface ScriptedModelServer {
  /** The address a core is given in place of OpenAI's own. */
  url: string
  /** Every request that was served, in the order they came. One that was refused is not among them, nor is a listing of the models. */
  requests(): ServedRequest[]
  /** How many requests were refused because they came without the key. */
  refused(): number
  /** How many times it listed its models for the key. */
  listings(): number
  /** How many readings of a unit for claims it answered, each with none, at once: none is among the requests it served. */
  extractions(): number
  /** How many readings of a chunk for search it answered, each with no statement, at once: none is among the requests it served. */
  noteReadings(): number
  /**
   * Keeps back the reply to every question and every turn of a deeper search from now on, so that an answer stays in the making.
   * `arrived` resolves once one has come, and `release` sends the replies, the kept ones first. A line check and a verdict never are.
   */
  holdReplies(): { arrived: Promise<void>; release(): void }
  /**
   * Has the provider find against every line put to it from now on: it says that the first segment of an excerpt the
   * line cites says otherwise. Until a test asks for this it finds against no line.
   */
  findAgainstLines(): void
}

/** What an embeddings request asks for: vectors of `dimensions` numbers for the texts, as base64 or as lists of numbers. */
interface EmbeddingsRequest {
  model: string
  dimensions: number
  texts: string[]
  base64: boolean
}

/** The models the provider lists for the key, in its order: names no provider gives a model, one of them for vectors. */
export const LISTED_MODELS = ["made-up-wombat-2", "made-up-quoll-mini", "text-embedding-made-up"]
/** When each listed model was made, as OpenAI writes it: seconds since 1970. */
const LISTED_ON = 1_764_979_200
/** What the answer engine's model says when the excerpts do not answer the question. */
const NOT_RECORDED = "NOT_RECORDED"
/** What it says when the answer takes more than the excerpts it was sent: a deeper search follows. */
const NEEDS_DEEP = "NEEDS_DEEP"
/**
 * The questions the provider has a reply for, each with the `kind` the classifier is told it asks for and one line as the engine reads one,
 * citing the first excerpt that holds all of `holds`, what it takes from a source. A `deep` one's line is written by a deeper search alone,
 * and a `general` one's cites general knowledge, whatever the excerpts hold.
 */
const SCRIPTS: ReadonlyArray<{ asks: RegExp; kind: string; line: string; holds: readonly string[]; deep?: true; general?: true }> = [
  {
    asks: /\bwho owns\b.*\bbilling migration\b/i,
    kind: "owner",
    line: "Theo Brandt owns the billing migration (since 2026-10-10; was Maya Okafor)",
    holds: ["Theo Brandt", "Maya Okafor", "2026-10-10"]
  },
  {
    asks: /\bwho\b.*\bcard form\b/i,
    kind: "owner",
    line: "Bram Osei has the card form retry (since 2026-10-06; was Ada Lindqvist)",
    holds: ["Retry the card form once", "Bram Osei", "Ada Lindqvist", "2026-10-06"]
  },
  {
    asks: /\bwhy\b.*\bdual-write\b.*\btwo weeks\b/i,
    kind: "decision",
    line: "Dual-write runs for two weeks before cutover, as one week would not cover a full invoice cycle",
    holds: ["two weeks", "full invoice cycle"],
    deep: true
  },
  {
    asks: /\bwho owns\b.*\bpdf export\b/i,
    kind: "owner",
    line: "Sam Whitlock owns the invoice PDF export",
    holds: ["Sam Whitlock", "PDF export"]
  },
  {
    asks: /\bwhat is\b.*\bn-point jogging\b/i,
    kind: "other",
    line: "N-point jogging teaches a robot where its tool's tip is, by jogging the tip to one point from several angles",
    holds: [],
    general: true
  }
]
// How the answer engine writes its one message: the excerpts inside a wrapper, each under a numbered label line, then the question.
const OPENING = "<evidence>\n"
const CLOSING = "\n</evidence>"
const QUESTION = "\nQuestion: "
// How it writes the meeting a question was asked in: the meeting's last lines inside a wrapper of their own, after the evidence.
const SAID_OPENING = "\n<conversation>\n"
const SAID_CLOSING = "\n</conversation>"
const LABEL_LINE = /^\[E(\d+)\] (.*)$/
/** How the core names the reply it asks of a checker: a request for that reply is a line check. */
const CHECK_REPLY = "line_check"
/** How it names the classifier's, on whether the line heard asks what the records could answer or what something is. */
const VERDICT_REPLY = "question_verdict"
/** How it names the list of what a unit of the team's writing or speech states. Any other request is a question. */
const EXTRACT_REPLY = "extract_claims"
/** The list this provider gives every such reading: no statement, so that no reading changes what a test of the whole app sees. */
const NO_CLAIMS = '{"claims":[]}'
/** How it names the list of what a chunk settles, read for search. */
const NOTE_REPLY = "indexed_excerpt"
/** The list this provider gives every such reading: nothing settled, so that no reading changes what a test of the whole app sees. */
const NO_STATEMENTS = '{"statements":[]}'
// How the classifier's one message ends: the line it judges, inside a wrapper of its own, after any lines said before it.
const HEARD_LINE = /<heard>(.*)<\/heard>$/
// How a line check writes a segment of an excerpt, and its one message: the question, the line, and the excerpts the line cites.
const SEGMENT_LINE = /^\[(E\d+\.\d+)\] (.*)$/
const CHECKED = { question: "Question: ", line: "Line: ", cites: "Cites: " }
/** What a checker says of a line it finds nothing for or against. */
const NOT_STATED = { support: [], against: [], verdict: "NOT_STATED" }
const WORD = /[\p{L}\p{N}]+/gu
const JSON_TYPE = { "content-type": "application/json" }
const RESPONSE_ID = "resp_scripted"
const MESSAGE_ID = "msg_scripted"
/** Where the one part of a reply's message sits: every event about it says so. */
const AT = { item_id: MESSAGE_ID, output_index: 0, content_index: 0 }

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null
}

function wordsOf(text: string): string[] {
  return text.toLowerCase().match(WORD) ?? []
}

/** The lines of the conversation so far that a message holds after `from`; none when it brought no conversation. */
function saidIn(message: string, from: number): string[] {
  const opening = message.indexOf(SAID_OPENING, from)
  const closing = opening === -1 ? -1 : message.indexOf(SAID_CLOSING, opening)
  return closing === -1 ? [] : message.slice(opening + SAID_OPENING.length, closing).split("\n")
}

/** Reads a message of the answer engine's apart: the excerpts of its evidence, the conversation so far, and the question after them. */
function evidenceOf(message: string): { question: string; excerpts: SentExcerpt[]; said: string[] } {
  const opening = message.indexOf(OPENING)
  const closing = message.lastIndexOf(CLOSING)
  const block = opening === -1 || closing === -1 ? "" : message.slice(opening + OPENING.length, closing)
  const excerpts: SentExcerpt[] = []
  for (const line of block.split("\n")) {
    const label = LABEL_LINE.exec(line)
    const last = excerpts.at(-1)
    if (label !== null) excerpts.push({ n: Number(label[1]), label: label[2], text: "" })
    else if (last !== undefined) last.text = `${last.text}${line}\n`
  }
  const asked = message.indexOf(QUESTION, Math.max(closing, 0))
  return {
    question: asked === -1 ? "" : message.slice(asked + QUESTION.length),
    // The blank line between two excerpts belongs to neither.
    excerpts: excerpts.map((excerpt) => ({ ...excerpt, text: excerpt.text.trimEnd() })),
    said: saidIn(message, Math.max(closing, 0))
  }
}

/** What the provider says to a question, given the excerpts that came with it: as a turn of a deeper search when `deep`. */
function replyTo(question: string, excerpts: readonly SentExcerpt[], deep = false): string {
  const script = SCRIPTS.find(({ asks }) => asks.test(question))
  if (script === undefined) return NOT_RECORDED
  if (script.general === true) return `${script.line} [G]`
  // Asked before any deeper search, it says that one is needed, whatever the excerpts hold.
  if (script.deep === true && !deep) return NEEDS_DEEP
  const cited = excerpts.find(({ text }) => script.holds.every((said) => text.includes(said)))
  // Excerpts that do not hold what the line says do not answer the question either.
  return cited === undefined ? NOT_RECORDED : `${script.line} [E${cited.n}]`
}

/** What a line check asks, read out of its message and of the evidence it keeps in the provider's cache. */
function checkOf(message: string, evidence: string): { question: string; line: string; cites: number[]; segments: SentSegment[] } {
  const lines = message.split("\n")
  const told = (opening: string): string => lines.find((line) => line.startsWith(opening))?.slice(opening.length) ?? ""
  const segments = evidence.split("\n").flatMap((line) => {
    const segment = SEGMENT_LINE.exec(line)
    return segment === null ? [] : [{ id: segment[1], text: segment[2] }]
  })
  return {
    question: told(CHECKED.question),
    line: told(CHECKED.line),
    cites: (told(CHECKED.cites).match(/\d+/g) ?? []).map(Number),
    segments
  }
}

/**
 * A checker's reply on a line: SUPPORTED, pointing at each segment that holds part of it, when the excerpts the line
 * cites hold all that its script takes from a source. Else NOT_STATED, as for a line no script wrote.
 */
function verdictOn(line: string, cited: readonly SentSegment[]): string {
  const holds = SCRIPTS.find((script) => script.line === line)?.holds ?? []
  const support = cited.filter(({ text }) => holds.some((said) => text.includes(said)))
  const stated = holds.length > 0 && holds.every((said) => support.some(({ text }) => text.includes(said)))
  return JSON.stringify(stated ? { support: support.map(({ id }) => id), against: [], verdict: "SUPPORTED" } : NOT_STATED)
}

/** A checker's reply that finds against a line: the first segment of an excerpt it cites says otherwise. With none sent, NOT_STATED. */
function verdictAgainst(cited: readonly SentSegment[]): string {
  return JSON.stringify(cited.length === 0 ? NOT_STATED : { support: [], against: [cited[0].id], verdict: "CONTRADICTED" })
}

/** The classifier's reply on a line heard: an ask of its kind for a question the provider has a reply for, and no for any other. */
function judgementOn(heard: string): string {
  const script = SCRIPTS.find(({ asks }) => asks.test(heard))
  return JSON.stringify(script === undefined ? { verdict: "no", kind: "other" } : { verdict: "ask", kind: script.kind })
}

/** A count of tokens as OpenAI gives one: here the words of what was asked are the tokens in, and the pieces said those out. */
function usageOf(asked: string, pieces: number): Record<string, unknown> {
  const inputTokens = wordsOf(asked).length
  return {
    input_tokens: inputTokens,
    input_tokens_details: { cached_tokens: 0 },
    output_tokens: pieces,
    output_tokens_details: { reasoning_tokens: 0 },
    total_tokens: inputTokens + pieces
  }
}

/** An event of a streamed reply: its type, and what else it says of the reply. */
interface StreamEvent {
  type: string
  [member: string]: unknown
}

/** Events as OpenAI streams them, each under its type and numbered by its place. */
function asStream(events: readonly StreamEvent[]): string {
  return events
    .map((event, position) => `event: ${event.type}\ndata: ${JSON.stringify({ ...event, sequence_number: position })}\n\n`)
    .join("")
}

/**
 * A reply as OpenAI streams one from its text endpoint: the events of a message with one part, whose text comes a
 * word at a time, and a last event with the finished response and its count of tokens, which here is a count of words.
 */
function streamed(model: string, asked: string, text: string): string {
  const part = { type: "output_text", text, annotations: [], logprobs: [] }
  const message = { id: MESSAGE_ID, type: "message", role: "assistant", status: "completed", content: [part] }
  const response = { id: RESPONSE_ID, object: "response", status: "in_progress", model, output: [], usage: null }
  const pieces = text.match(/\S+\s*/g) ?? []
  return asStream([
    { type: "response.created", response },
    { type: "response.in_progress", response },
    { type: "response.output_item.added", output_index: 0, item: { ...message, status: "in_progress", content: [] } },
    { type: "response.content_part.added", ...AT, part: { ...part, text: "" } },
    ...pieces.map((delta) => ({ type: "response.output_text.delta", ...AT, delta, logprobs: [] })),
    { type: "response.output_text.done", ...AT, text, logprobs: [] },
    { type: "response.content_part.done", ...AT, part },
    { type: "response.output_item.done", output_index: 0, item: message },
    { type: "response.completed", response: { ...response, status: "completed", output: [message], usage: usageOf(asked, pieces.length) } }
  ])
}

/**
 * A turn as OpenAI streams one that asks for a call: the finished call, at the reply's first place, then the finished
 * response that holds it as its whole output. The call counts as one piece.
 */
function called(model: string, asked: string, query: string): string {
  // Every member the core's search tool takes: null wherever the search is to look everywhere.
  const input = { query, sources: null, since: null, until: null }
  const call = {
    id: "fc_scripted",
    type: "function_call",
    status: "completed",
    call_id: "call_scripted",
    name: "search",
    arguments: JSON.stringify(input)
  }
  return asStream([
    { type: "response.output_item.done", output_index: 0, item: call },
    {
      type: "response.completed",
      response: { id: RESPONSE_ID, object: "response", status: "completed", model, output: [call], usage: usageOf(asked, 1) }
    }
  ])
}

/** A text's vector, made of its words alone: each adds to the one place its hash names, and the whole is scaled to length 1. */
function vectorOf(text: string, dimensions: number): number[] {
  const words = wordsOf(text)
  const vector = new Array<number>(dimensions).fill(0)
  // A text with no word in it counts as one empty word: a vector that has no length points nowhere, and a core refuses it.
  for (const word of words.length === 0 ? [""] : words) vector[createHash("sha256").update(word).digest().readUInt32BE(0) % dimensions] += 1
  const length = Math.hypot(...vector)
  return vector.map((weight) => weight / length)
}

/** A text request as this provider reads one: its message, what it keeps in the provider's cache, and what it asks for. */
interface TextRequest {
  model: string
  message: string
  cached: string
  /** The text of every input item in the order sent: the instructions, each part of what is cached, and the message. */
  sent: string
  /**
   * What it wants back: an answer to a question, a line's check, the classifier's verdict on a line heard, a unit's statements, or
   * what a chunk settles.
   */
  wants: "answer" | "check" | "verdict" | "extract" | "note"
}

/** What a text request asks for, or undefined for a body that is not one as OpenAI's client sends it for a streamed reply. */
function textRequest(body: unknown): TextRequest | undefined {
  if (!isRecord(body) || typeof body.model !== "string" || body.stream !== true || !Array.isArray(body.input)) return undefined
  // The one message comes last, after the instructions and what is kept in the provider's cache.
  const last: unknown = body.input.at(-1)
  if (!isRecord(last) || typeof last.content !== "string") return undefined
  // What is kept in the provider's cache comes as a list of parts: a line check has its segments there.
  const textOf = (part: unknown): string => (isRecord(part) && typeof part.text === "string" ? part.text : "")
  const parts = body.input.flatMap((item: unknown) => (isRecord(item) && Array.isArray(item.content) ? item.content : []))
  const cached = parts.map(textOf).join("\n")
  const sent = body.input.flatMap((item: unknown) => {
    if (!isRecord(item)) return []
    return typeof item.content === "string" ? [item.content] : Array.isArray(item.content) ? item.content.map(textOf) : []
  })
  const format = isRecord(body.text) && isRecord(body.text.format) ? body.text.format.name : undefined
  const wants =
    format === CHECK_REPLY
      ? "check"
      : format === VERDICT_REPLY
        ? "verdict"
        : format === EXTRACT_REPLY
          ? "extract"
          : format === NOTE_REPLY
            ? "note"
            : "answer"
  return { model: body.model, message: last.content, cached, sent: sent.join("\n"), wants }
}

/** A turn of a deeper search as this provider reads one: the answer engine's one message, and what the turn brings back. */
interface TurnRequest {
  model: string
  message: string
  /** The output of each call it brings back, in the order sent: each holds the excerpts that call showed. */
  results: string[]
  /** Whether a call may answer it: not once it brings a round back, nor when the core asks for the answer itself. */
  mayCall: boolean
}

/** A message's text: its content when that is a string, or the text of its part when the core sent it as a list of parts. */
function messageText(content: unknown): string | undefined {
  if (typeof content === "string") return content
  const part: unknown = Array.isArray(content) ? content.find((item: unknown) => isRecord(item) && item.type === "input_text") : undefined
  return isRecord(part) && typeof part.text === "string" ? part.text : undefined
}

/** What a turn of a deeper search asks for, or undefined for a body that is not one as OpenAI's client sends it with tools. */
function turnRequest(body: Record<string, unknown>): TurnRequest | undefined {
  const { model, input } = body
  if (typeof model !== "string" || body.stream !== true || !Array.isArray(input) || !Array.isArray(body.tools)) return undefined
  // The engine's message ends the messages the input opens with, and the rounds follow it, each opened by what the model
  // sent. The question is read from that message alone: the user's notes come before it, and a note ends each round.
  const opening = input.findIndex((item: unknown) => !isRecord(item) || (item.role !== "developer" && item.role !== "user"))
  const last: unknown = input[(opening === -1 ? input.length : opening) - 1]
  const message = isRecord(last) && last.role === "user" ? messageText(last.content) : undefined
  if (message === undefined) return undefined
  const results = input.flatMap((item: unknown) =>
    isRecord(item) && item.type === "function_call_output" && typeof item.output === "string" ? [item.output] : []
  )
  return { model, message, results, mayCall: results.length === 0 && body.tool_choice !== "none" }
}

/** What an embeddings request asks for, or undefined for a body that is not one. */
function embeddingsRequest(body: unknown): EmbeddingsRequest | undefined {
  if (!isRecord(body) || typeof body.model !== "string" || !Array.isArray(body.input)) return undefined
  const { model, dimensions } = body
  const texts = body.input.filter((text): text is string => typeof text === "string")
  if (texts.length !== body.input.length || typeof dimensions !== "number" || !Number.isInteger(dimensions) || dimensions < 1)
    return undefined
  return { model, dimensions, texts, base64: body.encoding_format === "base64" }
}

/** A request's body, read to its end as JSON; undefined when it is not JSON. */
async function bodyOf(request: IncomingMessage): Promise<unknown> {
  const chunks: Buffer[] = []
  for await (const chunk of request) if (Buffer.isBuffer(chunk)) chunks.push(chunk)
  try {
    return JSON.parse(Buffer.concat(chunks).toString("utf8"))
  } catch {
    // Not JSON: the request is answered as one of a shape this provider does not take.
    return undefined
  }
}

/** What the embeddings endpoint answers: a vector for each text in the form that was asked for, and a count of words as its tokens. */
function embeddingsOf({ model, dimensions, texts, base64 }: EmbeddingsRequest): unknown {
  // OpenAI's client asks for a vector as the bytes of its 32-bit floats, the low byte first, and reads a list of numbers as well.
  const encoded = (vector: number[]): unknown => (base64 ? Buffer.from(new Float32Array(vector).buffer).toString("base64") : vector)
  const data = texts.map((text, index) => ({ object: "embedding", index, embedding: encoded(vectorOf(text, dimensions)) }))
  const tokens = texts.reduce((words, text) => words + wordsOf(text).length, 0)
  return { object: "list", data, model, usage: { prompt_tokens: tokens, total_tokens: tokens } }
}

/** What the list of models answers, as OpenAI's does: each model's id, the kind of object it is, when it was made and whose it is. */
function modelsListed(): unknown {
  return { object: "list", data: LISTED_MODELS.map((id) => ({ id, object: "model", created: LISTED_ON, owned_by: "made-up" })) }
}

function answer(response: ServerResponse, status: number, body: unknown): void {
  response.writeHead(status, JSON_TYPE).end(JSON.stringify(body))
}

/** Answers with an error as OpenAI words one: a code a client acts on, and a message that quotes nothing it was sent. */
function refuse(response: ServerResponse, status: number, code: string, message: string): void {
  answer(response, status, { error: { message, type: "invalid_request_error", param: null, code } })
}

/**
 * Plays OpenAI's part on a port of this Mac: it answers questions, a deeper search's turns, line checks and readings of a unit, makes
 * vectors and lists three made-up models. It serves only a request that brings `key`, so no test reaches a real provider.
 */
export async function scriptedModelServer(key: string): Promise<{ models: ScriptedModelServer; close(): Promise<void> }> {
  const served: ServedRequest[] = []
  let refused = 0
  let listings = 0
  let extractions = 0
  let noteReadings = 0
  // Replies are sent once this resolves, which is at once unless a test holds them.
  let released: Promise<void> = Promise.resolve()
  let release = (): void => {}
  let arrived = (): void => {}
  let findsAgainst = false

  async function reply(body: unknown, response: ServerResponse): Promise<void> {
    // A request that offers tools is a turn of a deeper search, read apart: its last item is no longer its question.
    if (isRecord(body) && body.tools !== undefined) return turn(body, response)
    const asked = textRequest(body)
    if (asked === undefined) return refuse(response, 400, "invalid_request", "This is no request for a streamed reply.")
    if (asked.wants === "check") return check(asked, response)
    if (asked.wants === "verdict") return verdict(asked, response)
    if (asked.wants === "extract") return extract(asked, response)
    if (asked.wants === "note") return note(asked, response)
    const { question, excerpts, said } = evidenceOf(asked.message)
    const text = replyTo(question, excerpts)
    served.push({ kind: "text", model: asked.model, question, excerpts, said, reply: text })
    return sendWhenReleased(response, streamed(asked.model, asked.message, text))
  }

  /**
   * Answers a turn of a deeper search: with a search for the question's words while it may take a call, and else as a
   * question is answered, from the first search's excerpts and those its calls showed, each under its own number.
   */
  async function turn(body: Record<string, unknown>, response: ServerResponse): Promise<void> {
    const asked = turnRequest(body)
    if (asked === undefined) return refuse(response, 400, "invalid_request", "This is no turn of a deeper search.")
    const { question, excerpts } = evidenceOf(asked.message)
    const shown = [...excerpts, ...asked.results.flatMap((result) => evidenceOf(result).excerpts)]
    const searched = asked.mayCall ? question : null
    const text = searched === null ? replyTo(question, shown, true) : ""
    served.push({ kind: "turn", model: asked.model, question, excerpts: shown, results: asked.results.length, searched, reply: text })
    return sendWhenReleased(
      response,
      searched === null ? streamed(asked.model, asked.message, text) : called(asked.model, asked.message, searched)
    )
  }

  /** Sends the events of a reply once replies are no longer kept back. */
  async function sendWhenReleased(response: ServerResponse, events: string): Promise<void> {
    arrived()
    await released
    // A core that went while its reply was kept back has nobody left to read it.
    if (response.destroyed) return
    response.writeHead(200, { "content-type": "text/event-stream" }).end(events)
  }

  /** Answers a line check at once, also while a test holds the replies: only an answer is kept in the making. */
  function check({ model, message, cached, sent }: TextRequest, response: ServerResponse): void {
    const { question, line, cites, segments } = checkOf(message, cached)
    // The dot keeps excerpt 1 from taking the segments of excerpt 12.
    const cited = segments.filter(({ id }) => cites.some((n) => id.startsWith(`E${n}.`)))
    const text = findsAgainst ? verdictAgainst(cited) : verdictOn(line, cited)
    served.push({ kind: "check", model, message, question, line, cites, segments, sent, reply: text })
    response.writeHead(200, { "content-type": "text/event-stream" }).end(streamed(model, message, text))
  }

  /** Answers the classifier at once too, also while a test holds the replies: a core waits 2,500 ms for a verdict and no longer. */
  function verdict({ model, message }: TextRequest, response: ServerResponse): void {
    const heard = HEARD_LINE.exec(message)?.[1] ?? ""
    const text = judgementOn(heard)
    served.push({ kind: "verdict", model, heard, reply: text })
    response.writeHead(200, { "content-type": "text/event-stream" }).end(streamed(model, message, text))
  }

  /** Answers a reading of a unit at once with no statement, also while a test holds the replies: the core reads units unasked. */
  function extract({ model, message }: TextRequest, response: ServerResponse): void {
    extractions += 1
    response.writeHead(200, { "content-type": "text/event-stream" }).end(streamed(model, message, NO_CLAIMS))
  }

  /** Answers a reading of a chunk for search at once with nothing settled, also while a test holds the replies: the core reads unasked. */
  function note({ model, message }: TextRequest, response: ServerResponse): void {
    noteReadings += 1
    response.writeHead(200, { "content-type": "text/event-stream" }).end(streamed(model, message, NO_STATEMENTS))
  }

  function embed(body: unknown, response: ServerResponse): void {
    const asked = embeddingsRequest(body)
    if (asked === undefined) return refuse(response, 400, "invalid_request", "This is no request for embeddings.")
    served.push({ kind: "embeddings", model: asked.model, dimensions: asked.dimensions, texts: asked.texts })
    answer(response, 200, embeddingsOf(asked))
  }

  async function serve(request: IncomingMessage, response: ServerResponse): Promise<void> {
    const body = await bodyOf(request)
    if (request.headers.authorization !== `Bearer ${key}`) {
      refused += 1
      return refuse(response, 401, "invalid_api_key", "The request came without the key this provider takes.")
    }
    const { pathname } = new URL(request.url ?? "/", "http://localhost")
    if (request.method === "POST" && pathname === "/v1/responses") return reply(body, response)
    if (request.method === "POST" && pathname === "/v1/embeddings") return embed(body, response)
    if (request.method === "GET" && pathname === "/v1/models") {
      listings += 1
      return answer(response, 200, modelsListed())
    }
    refuse(response, 404, "not_found", "This provider serves its text endpoint, its embeddings endpoint and its list of models alone.")
  }

  const server = http.createServer((request, response) => {
    // A request that broke off, as one of a core that was killed does, has nobody to answer.
    void serve(request, response).catch(() => response.destroy())
  })
  server.listen(0, "localhost")
  await once(server, "listening")
  const { port } = server.address() as AddressInfo
  return {
    models: {
      url: `http://localhost:${port}/v1`,
      requests: () => [...served],
      refused: () => refused,
      listings: () => listings,
      extractions: () => extractions,
      noteReadings: () => noteReadings,
      holdReplies() {
        released = new Promise((resolve) => (release = resolve))
        return { arrived: new Promise((resolve) => (arrived = resolve)), release: () => release() }
      },
      findAgainstLines() {
        findsAgainst = true
      }
    },
    close: () =>
      new Promise((resolve) => {
        release()
        server.close(() => resolve())
        server.closeAllConnections()
      })
  }
}
