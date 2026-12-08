import { z } from "zod"
import type { Clock } from "../../platform/clock"
import { isoTimeSchema, type Batch, type Cursor, type ItemFailure, type SourceEvent, type SyncWindow } from "../contract"
import { SchemaDriftError, StreamGoneError } from "../errors"
import { readBody, serverDate, type Reply } from "../transport"
import type { NotionClient } from "./client"
import { notionIdSchema, pageObjectId, SOURCE } from "./names"
import { readableAt, readPage, tombstoneOf, type PageContext } from "./pages"
import { rowsReadSchema } from "./rows"
import { pageSchema, type NotionPage } from "./schemas"
import { pageAbove, type Scope } from "./scope"

/** A batch ends once the requests made for it reach this, looked at after each page: one page's own requests come on top. */
export const REQUESTS_PER_BATCH = 20
/** The pause a batch that is not its read's last asks for, in milliseconds for each of its requests: two requests a second. */
export const PACE_MS = 500

const SCOPE_UNREAD = "scope_unread"
const SCHEMA_DRIFT = "schema_drift"

/** Where a stream's read has got to. The version says which build wrote it: one of another shape or version counts as none. */
export const streamCursorSchema = z.strictObject({
  v: z.literal(1),
  /**
   * Each page of the stream that was read: the last edit read, and the page it lies in (through blocks, and a row's database);
   * null for the chosen page.
   */
  known: z.record(notionIdSchema, z.tuple([isoTimeSchema, notionIdSchema.nullable()])),
  /**
   * The data sources of the databases that lie in the stream's pages: the page each lies in, and how far the first read of its
   * rows has got, null once that read has ended.
   */
  sources: z.record(notionIdSchema, z.strictObject({ page: notionIdSchema, reading: rowsReadSchema.nullable() })),
  /**
   * Pages found and not read yet, each with the page it was shown in (null for the chosen page): a child a page showed, a row
   * a query named, a page too new to read.
   */
  todo: z.array(z.tuple([notionIdSchema, notionIdSchema.nullable()])),
  /** Every change up to this moment has been looked for; null until the first read has reached its window. */
  through: isoTimeSchema.nullable(),
  /** When the first read began, by the earlier of the window's end and Notion's own clock. */
  began: isoTimeSchema.nullable()
})
export type StreamCursor = z.output<typeof streamCursorSchema>

/** What the reads of an account's streams are handed. */
export interface StreamSeams {
  client: NotionClient
  clock: Clock
  /** A page last edited before this is read for what lies under it and stored as nothing; null stores everything. */
  since: string | null
}

/** What a batch gathers until it is cut, and what its pause is reckoned from. */
interface Filling {
  events: SourceEvent[]
  failures: ItemFailure[]
  /** When the batch's first request was sent, by the clock; null before it. */
  firstAt: number | null
  /** How many requests the account's client had sent when the batch began. */
  sentBefore: number
}

/** One call of a stream's read as it goes, which the first read and the poll share. */
export interface StreamCall {
  seams: StreamSeams
  /** The chosen page, whose id names the stream. */
  root: string
  /** The cursor as it stands: each batch is yielded with a copy of it. */
  cursor: StreamCursor
  window: SyncWindow
  via: SourceEvent["via"]
  /** Where each block and data source asked for in this call lies. */
  scope: Scope
  /** What reading a page is handed, the people asked for in this call among it. */
  pages: PageContext
  /** The pages this call found too new to read: each is tried once a call. */
  tooNew: Set<string>
  batch: Filling
}

/** A stream's cursor as it was stored; one that does not fit, or none, is the start: the chosen page, still to be read. */
export function readStreamCursor(raw: Cursor | null, root: string): StreamCursor {
  return streamCursorSchema.safeParse(raw).data ?? { v: 1, known: {}, sources: {}, todo: [[root, null]], through: null, began: null }
}

/** A call's state, on a copy of the cursor it was handed: what the call does to it leaves the caller's as it was. */
export function startCall(
  seams: StreamSeams,
  root: string,
  cursor: StreamCursor,
  window: SyncWindow,
  signal: AbortSignal,
  via: SourceEvent["via"]
): StreamCall {
  const { client, since } = seams
  return {
    seams,
    root,
    cursor: copyOf(cursor),
    window,
    via,
    scope: { client, signal, above: new Map() },
    pages: { client, since, users: new Map(), signal },
    tooNew: new Set(),
    batch: emptyBatch(client)
  }
}

/** Whether `todo` holds a page this call has not found too new to read. */
export function todoLeft(call: StreamCall): boolean {
  return call.cursor.todo.some(([id]) => !call.tooNew.has(id))
}

/**
 * Asks afresh for the first page of `todo` this call has not found too new, and reads it where it still lies in a page the
 * stream holds, once its last edit is 90 seconds old by Notion's clock and within the window.
 */
export async function readNext(call: StreamCall): Promise<void> {
  const { seams, root, cursor, window } = call
  const at = cursor.todo.findIndex(([id]) => !call.tooNew.has(id))
  const entry = at === -1 ? undefined : cursor.todo.splice(at, 1)[0]
  if (entry === undefined) return
  const [id] = entry
  call.batch.firstAt ??= seams.clock.now()
  const reply = await seams.client.ask("GET", `/v1/pages/${id}`, call.scope.signal, { reads: [404] })
  if (reply.status === 404) {
    // The chosen page is the stream itself. Any other page went, or was closed to the token, since a page showed it.
    if (id === root) throw new StreamGoneError()
    return
  }
  const date = serverDate(reply)
  cursor.began ??= date < window.end ? date : window.end
  const page = pageOf(reply, id)
  if (page === undefined) {
    failPage(call, id, SCHEMA_DRIFT)
    return
  }
  if (page.in_trash) {
    if (!Object.hasOwn(cursor.known, id)) return
    call.batch.events.push(tombstoneOf(page, call.via))
    delete cursor.known[id]
    return
  }
  const above = id === root ? null : await pageAbove(call.scope, page.parent)
  if (above === "too_deep") {
    failPage(call, id, SCOPE_UNREAD)
    return
  }
  // Under a page the stream holds, whichever page showed it: a tag can show a page that lies in another tree, or in none.
  if (id !== root && (above === null || above === "trashed" || !Object.hasOwn(cursor.known, above))) return
  if (page.last_edited_time > window.end || !readableAt(page.last_edited_time, date)) {
    cursor.todo.push(entry)
    call.tooNew.add(id)
    return
  }
  await takePage(call, page, above)
}

/**
 * Reads a page a reply showed into the batch, and keeps it with its last edit and the page it lies in, null for the chosen
 * page. Each page it shows that the stream has neither read nor yet to read joins `todo`, as shown in it.
 */
export async function takePage(call: StreamCall, page: NotionPage, above: string | null): Promise<void> {
  const { cursor } = call
  const outcome = await readPage(call.pages, page, call.via)
  if (outcome.kind === "failed") {
    call.batch.failures.push(outcome.failure)
    return
  }
  if (outcome.kind === "read") call.batch.events.push(...outcome.events)
  cursor.known[page.id] = [page.last_edited_time, above]
  for (const child of outcome.children.pages) {
    if (!Object.hasOwn(cursor.known, child) && !cursor.todo.some(([id]) => id === child)) cursor.todo.push([child, page.id])
  }
}

/** Whether the batch being filled has made the requests a batch ends at. */
export function batchFull(call: StreamCall): boolean {
  return call.seams.client.sent() - call.batch.sentBefore >= REQUESTS_PER_BATCH
}

/**
 * The batch filled so far, under the cursor as it stands. One that is not its call's last asks for a pause of 500 ms for each
 * request it made, counted from its first, while that is still ahead of the clock.
 */
export function cutBatch(call: StreamCall, last: boolean): Batch {
  const { client, clock } = call.seams
  const { events, failures, firstAt, sentBefore } = call.batch
  const until = firstAt === null ? null : firstAt + PACE_MS * (client.sent() - sentBefore)
  const pause = !last && until !== null && until > clock.now() ? { resumeAt: new Date(until).toISOString() } : {}
  call.batch = emptyBatch(client)
  return { events, cursor: copyOf(call.cursor), failures, ...pause }
}

/**
 * The first read of a stream, down from the chosen page: each page in the order found, until `todo` holds none this call
 * may read. Its last batch marks the stream read through the moment the read began, and asks for no pause.
 */
export async function* firstRead(
  seams: StreamSeams,
  root: string,
  cursor: StreamCursor,
  window: SyncWindow,
  signal: AbortSignal
): AsyncIterable<Batch> {
  const call = startCall(seams, root, cursor, window, signal, "backfill")
  while (todoLeft(call)) {
    await readNext(call)
    if (todoLeft(call) && batchFull(call)) yield cutBatch(call, false)
  }
  call.cursor.through = call.cursor.began
  // A run that ended on a pause would never show its stream as read through.
  yield cutBatch(call, true)
}

/** A copy of a cursor, which later changes to the cursor leave alone: a batch's cursor stays as it was when the batch was cut. */
function copyOf(cursor: StreamCursor): StreamCursor {
  return { ...cursor, known: { ...cursor.known }, sources: { ...cursor.sources }, todo: [...cursor.todo] }
}

/** A batch with nothing in it yet. Its requests are counted on the account's client, whose reads run one at a time. */
function emptyBatch(client: NotionClient): Filling {
  return { events: [], failures: [], firstAt: null, sentBefore: client.sent() }
}

/** The page a reply shows; undefined for one that does not fit, or that is of another page than the one asked for. */
function pageOf(reply: Reply, id: string): NotionPage | undefined {
  try {
    const page = readBody(reply, pageSchema)
    // Stored, a reply of another page would pass for an answer about the one asked for.
    return page.id === id ? page : undefined
  } catch (err) {
    // A page that cannot be read fails alone, and the read goes on.
    if (err instanceof SchemaDriftError) return undefined
    throw err
  }
}

/** Keeps a page that could not be read as a failure of the batch, named as its document would be. */
function failPage(call: StreamCall, id: string, reason: string): void {
  call.batch.failures.push({ source: SOURCE, kind: "document", objectId: pageObjectId(id), reason })
}
