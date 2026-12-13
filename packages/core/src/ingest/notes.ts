import { RpcError } from "@kuroko/protocol"
import { z } from "zod"
import { ProviderError, type ModelRunner, type RoleRequest } from "../models/types"
import type { Clock } from "../platform/clock"
import type { Logger } from "../platform/logger"
import type { Random } from "../platform/random"
import type { Db } from "../store/database"
import {
  dueReadings,
  nextReadingAt,
  queueOwedReadings,
  writeReading,
  type DueReading,
  type NewNote,
  type ReadingDue,
  type ReadingScope
} from "../store/notes"
import { vectorIndexInUse } from "./embed"
import { isoTime, sha256 } from "./encoding"
import { enqueue, type JobHandlers } from "./jobs"

/** The kind of the job that has the model that serves the `extract` role read the chunks that are due, a batch at once. */
export const NOTE_JOB = "note"
/** Names the instructions a chunk is read with: with the model, it names a reading. */
export const NOTE_VERSION = "find-1"
/** The most chunks one run reads, all asked at once. */
export const NOTE_BATCH_SIZE = 24
/** The room a reply is given, and the room it is given once more when it was cut off there or could not be read. */
export const FIRST_OUTPUT_TOKENS = 600
export const LONG_OUTPUT_TOKENS = 4_000
/** How long a meeting's stretches wait after its latest line before they are read, so that none is read while it is still said. */
export const STRETCH_QUIET_MS = 60_000

/** What a chunk is sent with: the instructions a small model was measured with, word for word. */
export const NOTE_INSTRUCTIONS = `You index one excerpt of a software team's chat, meeting or document so that it can be found later. You do not judge what is true or current, and you add nothing the excerpt does not say.

List every statement in the excerpt that settles or changes something a person could later ask the value of: a number, a limit, a duration, a date, an owner, a vendor, a choice between options, a rule.
- For each, write "says": one plain sentence that names the thing and gives its value, complete enough to be understood without the excerpt. Where the excerpt says "it" or "that", name what is meant, if the excerpt itself tells. Keep the value word for word.
- Then write "answers": the question that sentence answers, in general words, as someone who has not read the excerpt would ask it. Do not put the value in the question.
- A statement for a narrower case than the general rule is listed with that case named.

Do not list a question, a guess, a proposal nobody accepts, a reminder, a request for help, small talk, or talk that names a thing without settling a value of it.

Example. Excerpt:
#design-system: Can we revisit the body font? It reads badly on small screens.
Dana Whitlock (2026-03-02 10:15): Can we revisit the body font? It reads badly on small screens.
Lee Marchetti (2026-03-02 10:17): Fine, go with Inter.
Reply: {"statements": [{"says": "The body font is changed to Inter.", "answers": "Which typeface is used for body text?"}]}

Example. Excerpt:
#design-system, 2026-03-04 09:30
Dana Whitlock (2026-03-04 09:31): Does anyone have the specimen sheet for the body font handy?
Reply: {"statements": []}

Reply with JSON only, in this form: {"statements": [{"says": "...", "answers": "..."}]}. An excerpt that settles nothing gets {"statements": []}.`

/** The JSON Schema a reply is held to, strictly. */
export const NOTE_SCHEMA = {
  name: "indexed_excerpt",
  schema: {
    type: "object",
    additionalProperties: false,
    required: ["statements"],
    properties: {
      statements: {
        type: "array",
        items: {
          type: "object",
          additionalProperties: false,
          required: ["says", "answers"],
          properties: { says: { type: "string" }, answers: { type: "string" } }
        }
      }
    }
  }
} as const satisfies { name: string; schema: Record<string, unknown> }

/** A statement of a reply: the sentence that gives a value, and the question it answers. */
export interface NoteStatement {
  says: string
  answers: string
}

/** What the reading needs. */
export interface NoteSeams {
  db: Db
  clock: Clock
  random: Random
  logger: Logger
  models: ModelRunner
  /** The model that serves the `extract` role now, or null while none does: then nothing is read, and every chunk keeps its place. */
  readingModel(): string | null
}

/** What became of one chunk put to the model: what it settles, or that no reply could be had; undefined while no model serves the role. */
type Read = { outcome: "read"; statements: NoteStatement[] } | { outcome: "unanswered" } | undefined

// How many chunks a pass that queues those owed a reading looks at before the event loop gets its turn.
const OWED_PAGE_SIZE = 1_000
const REPLY_SCHEMA = z.object({ statements: z.array(z.object({ says: z.string(), answers: z.string() })) })
const UNANSWERED = { outcome: "unanswered" } as const

/** The request a chunk is read with: the instructions, then its title and text, under the schema; `room` is the reply's tokens. */
export function noteRequest(chunk: { title: string; text: string }, room: number, signal?: AbortSignal): RoleRequest {
  return {
    system: NOTE_INSTRUCTIONS,
    messages: [{ role: "user", text: `${chunk.title}\n${chunk.text}` }],
    maxOutputTokens: room,
    jsonSchema: NOTE_SCHEMA,
    ...(room > FIRST_OUTPUT_TOKENS ? { longReply: true } : {}),
    budget: "unprompted",
    signal
  }
}

/** A reply's text as the statements it lists; undefined when it is no such reply. It never throws. */
export function readNoteReply(text: string): NoteStatement[] | undefined {
  let json: unknown
  try {
    json = JSON.parse(text)
  } catch {
    // A reply that is no JSON is no list of statements; it is asked for again, or the chunk goes unanswered.
    return undefined
  }
  const reply = REPLY_SCHEMA.safeParse(json)
  return reply.success ? reply.data.statements : undefined
}

/**
 * The notes of a reply's statements: for each statement whose sentence has a word in it, that sentence, then the question it answers
 * when that has one. A statement with no sentence says nothing and is left out.
 */
export function notesOf(statements: readonly NoteStatement[]): NewNote[] {
  return statements.flatMap(({ says, answers }, place) => {
    if (says.trim() === "") return []
    const sides: [NewNote["side"], string][] = [
      ["says", says],
      ["answers", answers]
    ]
    return sides.filter(([, text]) => text.trim() !== "").map(([side, text]) => ({ place, side, text, textHash: sha256(text) }))
  })
}

/** What a job runner needs to read the chunks that wait, a batch to a run, each as work Kuroko starts unasked. */
export function noteHandlers(seams: NoteSeams): JobHandlers {
  return {
    [NOTE_JOB]: async (_payload, signal) => {
      // With no model to read, the run is asked for again once a key or a setting may have given the role one.
      if (await readDue(seams, signal)) notesMayWait(seams)
    }
  }
}

/**
 * Asks for the reading when a model serves the role and a chunk waits: at once when one is due, else when the first will be. Returns
 * whether it asked.
 */
export function notesMayWait(seams: Pick<NoteSeams, "db" | "clock" | "random" | "readingModel">): boolean {
  const { db, clock } = seams
  if (seams.readingModel() === null) return false
  const next = nextReadingAt(db)
  if (next === undefined) return false
  enqueue(seams, { kind: NOTE_JOB, key: NOTE_JOB, payload: {}, delayMs: Math.max(0, Date.parse(next) - clock.now()) })
  return true
}

/** When a chunk queued now is due: at once, or a meeting's stretch once the meeting has been quiet. */
export function readingDue(clock: Clock): ReadingDue {
  const now = clock.now()
  return { dueAt: isoTime(now), meetingDueAt: isoTime(now + STRETCH_QUIET_MS) }
}

/**
 * Queues every chunk that is read and has no reading of its text as it is, a page at a time with a turn of the event loop after each,
 * and returns how many: for a start, and for when a key or a setting may have given the role a model.
 */
export async function queueReadingsOwed(seams: { db: Db; clock: Clock }, scope: ReadingScope): Promise<number> {
  const { db, clock } = seams
  let queued = 0
  let afterRowid = 0
  for (;;) {
    const page = queueOwedReadings(db, { afterRowid, limit: OWED_PAGE_SIZE }, readingDue(clock), scope)
    if (page === undefined) return queued
    queued += page.queued
    afterRowid = page.lastRowid
    // One page, then the event loop gets its turn: live work never waits for more than a page of this.
    await clock.turn()
  }
}

/**
 * Reads the chunks that are due, at most 24, all at once, and stores what each came to; returns whether a model served the role. A
 * failure that another try may mend leaves its chunk queued and fails the run once the others are stored, so that the job is tried
 * again; a run called off stores what it has.
 */
async function readDue(seams: NoteSeams, signal: AbortSignal | undefined): Promise<boolean> {
  const { db, clock, logger } = seams
  const model = seams.readingModel()
  if (model === null) return false
  const startedAt = clock.monotonic()
  const due = dueReadings(db, { now: isoTime(clock.now()), limit: NOTE_BATCH_SIZE })
  if (due.length === 0) return true
  const settled = await Promise.allSettled(due.map((chunk) => readChunk(seams, chunk, signal)))
  // Asked once the replies are in: a key or a setting may have given the core an embedding model meanwhile.
  const index = vectorIndexInUse(seams)
  const counts = { chunks: due.length, read: 0, unanswered: 0, notes: 0, stale: 0, failed: 0, unconfigured: 0 }
  let failure: unknown
  due.forEach((chunk, place) => {
    const outcome = settled[place]
    if (outcome === undefined || outcome.status === "rejected") {
      counts.failed += 1
      failure ??= outcome?.reason
      return
    }
    const read = outcome.value
    if (read === undefined) {
      counts.unconfigured += 1
      return
    }
    const notes = read.outcome === "read" ? notesOf(read.statements) : []
    const at = isoTime(clock.now())
    const reading = { chunkRowid: chunk.chunkRowid, textHash: chunk.textHash, version: NOTE_VERSION, model, notes, readAt: at }
    if (!writeReading(db, { ...reading, outcome: read.outcome }, index)) counts.stale += 1
    else if (read.outcome === "read") {
      counts.read += 1
      counts.notes += notes.length
    } else counts.unanswered += 1
  })
  logger.info("ingest", "notes_read", { ...counts, model, durationMs: Math.round(clock.monotonic() - startedAt) })
  if (failure !== undefined && signal?.aborted !== true) throw failure
  return counts.unconfigured === 0
}

/**
 * Puts one chunk to the model, and once more with room for a long reply when the first was cut off or could not be read. A chunk the
 * provider refuses, or whose second reply cannot be read either, goes unanswered.
 */
async function readChunk(seams: NoteSeams, chunk: DueReading, signal: AbortSignal | undefined): Promise<Read> {
  const first = await ask(seams, chunk, FIRST_OUTPUT_TOKENS, signal)
  if (first === undefined || "refused" in first) return first === undefined ? undefined : UNANSWERED
  const statements = first.cutOff ? undefined : readNoteReply(first.text)
  if (statements !== undefined) return { outcome: "read", statements }
  const long = await ask(seams, chunk, LONG_OUTPUT_TOKENS, signal)
  if (long === undefined || "refused" in long) return long === undefined ? undefined : UNANSWERED
  const longStatements = long.cutOff ? undefined : readNoteReply(long.text)
  return longStatements === undefined ? UNANSWERED : { outcome: "read", statements: longStatements }
}

/** Gathers the text of a reply and whether it was cut off at its room; undefined where no model serves the role any more. */
async function ask(
  { models }: NoteSeams,
  chunk: DueReading,
  room: number,
  signal: AbortSignal | undefined
): Promise<{ text: string; cutOff: boolean } | { refused: true } | undefined> {
  let text = ""
  let cutOff = false
  try {
    for await (const event of models.stream("extract", noteRequest(chunk, room, signal), chunk.chunkId)) {
      if (event.type === "text") text += event.text
      else if (event.type === "end") cutOff = event.stop === "length"
    }
  } catch (err) {
    // A chunk the provider will not take would be refused again: it waits for its text to change.
    if (err instanceof ProviderError && (err.failure === "refused" || err.failure === "bad_request")) return { refused: true }
    if (err instanceof RpcError && err.code === "not_configured") return undefined
    throw err
  }
  return { text, cutOff }
}
