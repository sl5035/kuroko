import type { Batch, SyncWindow } from "../contract"
import { SchemaDriftError, StreamGoneError } from "../errors"
import { readBody, readItems, serverDate } from "../transport"
import { searchBody } from "./bodies"
import { READ_AFTER_MS, readableAt } from "./pages"
import { failuresOf } from "./rows"
import { listSchema, pageSchema, type NotionPage } from "./schemas"
import { pageAbove } from "./scope"
import {
  batchFull,
  cutBatch,
  failPage,
  firstRead,
  PAGE_SIZE,
  pageOf,
  readLeft,
  readNext,
  readRows,
  startCall,
  takePage,
  todoLeft,
  type StreamCall,
  type StreamCursor,
  type StreamSeams
} from "./stream"

/** How far before `through` a poll's search reads back, in milliseconds: Notion's index shows an edit late, by a time it does not state. */
export const SEARCH_OVERLAP_MS = 600_000

const SCHEMA_DRIFT = "schema_drift"
const INCOMPLETE = "incomplete"

/** A page a reply of the poll showed, as of that reply's `date`. */
interface Shown {
  page: NotionPage
  date: string
}

/** A page the poll showed, and the page it lies in: null for none, "too_deep" where that could not be followed. */
interface Placed extends Shown {
  above: string | null | "too_deep"
}

/**
 * Which results of a poll lie in the stream, and which pages it held have moved out of it, each with every page the stream
 * held under it, decided to a fixed point whatever the order of the results. The chosen page is always the stream's.
 */
export function pagesOfStream(
  root: string,
  known: StreamCursor["known"],
  results: readonly { id: string; above: string | null | "too_deep" }[]
): { taken: string[]; dropped: string[] } {
  const held = new Map<string, string[]>()
  for (const [id, [, above]] of Object.entries(known)) {
    if (above === null) continue
    const pages = held.get(above)
    if (pages === undefined) held.set(above, [id])
    else pages.push(id)
  }
  const dropped = new Set<string>()
  for (;;) {
    const taken = takenOf(root, known, results, dropped)
    // A page the stream held that lies in none of its pages now moved out of it, or into a page closed to the token.
    const moved = results.filter(
      ({ id, above }) => id !== root && above !== "too_deep" && Object.hasOwn(known, id) && !taken.has(id) && !dropped.has(id)
    )
    if (moved.length === 0) return { taken: [...taken].sort(), dropped: [...dropped].sort() }
    const leaving = new Set(moved.map(({ id }) => id))
    for (const id of leaving) for (const under of held.get(id) ?? []) leaving.add(under)
    for (const id of leaving) if (id !== root) dropped.add(id)
  }
}

/** The results that lie in the stream while `dropped` is out of it: the chosen page, and each whose page above it holds. */
function takenOf(
  root: string,
  known: StreamCursor["known"],
  results: readonly { id: string; above: string | null | "too_deep" }[],
  dropped: ReadonlySet<string>
): Set<string> {
  const taken = new Set<string>()
  const holds = (page: string): boolean => page === root || taken.has(page) || (Object.hasOwn(known, page) && !dropped.has(page))
  // A result may lie in one listed after it: the stream grows until a pass takes nothing more.
  for (let grew = true; grew;) {
    grew = false
    for (const { id, above } of results) {
      if (taken.has(id) || dropped.has(id) || (id !== root && (above === null || above === "too_deep" || !holds(above)))) continue
      taken.add(id)
      grew = true
    }
  }
  return taken
}

/**
 * A poll of a stream its first read has read through, by the poll: the chosen page, then search newest first back to ten
 * minutes before `through`. Each page shown that lies in the stream and was edited since it was read is read, oldest first,
 * then what `todo` holds; each page the stream held that lies outside it now is read no more, with all it held under it.
 */
export async function* pollStream(
  seams: StreamSeams,
  root: string,
  cursor: StreamCursor,
  window: SyncWindow,
  signal: AbortSignal
): AsyncIterable<Batch> {
  const { through } = cursor
  if (through === null) {
    // Nothing is looked for by search before the first read is through: it reads on from where it got to.
    yield* firstRead(seams, root, cursor, window, signal)
    return
  }
  const call = startCall(seams, root, cursor, window, signal, "poll")
  const chosen = await chosenPage(call)
  const shown = await placed(call, [...chosen.shown, ...(await searched(call, through))])
  const { taken, dropped } = pagesOfStream(
    root,
    call.cursor.known,
    shown.map(({ page, above }) => ({ id: page.id, above }))
  )
  leave(call.cursor, dropped)
  const due = dueOf(call, shown, new Set(taken))
  const left = (): boolean => due.length > 0 || readLeft(call)
  // The results first; then, as the first read reads them, `todo` before the rows a query has still to name.
  while (left()) {
    const result = due.shift()
    if (result !== undefined) await readShown(call, result.page, result.above)
    else if (todoLeft(call)) await readNext(call)
    else await readRows(call)
    if (left() && batchFull(call)) yield cutBatch(call, false)
  }
  // An edit less than 90 seconds old by the first reply's clock was not read: search shows it to the next poll again.
  const looked = new Date(Date.parse(chosen.date) - READ_AFTER_MS).toISOString()
  const reached = looked < window.end ? looked : window.end
  call.cursor.through = reached > through ? reached : through
  yield cutBatch(call, true)
}

/** The chosen page as Notion answers for it now, as a result of the poll, and the `date` of that answer, the poll's first. */
async function chosenPage(call: StreamCall): Promise<{ shown: Shown[]; date: string }> {
  const { seams, root, scope } = call
  call.batch.firstAt ??= seams.clock.now()
  const reply = await seams.client.ask("GET", `/v1/pages/${root}`, scope.signal, { reads: [404] })
  if (reply.status === 404) throw new StreamGoneError()
  const date = serverDate(reply)
  const page = pageOf(reply, root)
  if (page === undefined) failPage(call, root, SCHEMA_DRIFT)
  return { shown: page === undefined ? [] : [{ page, date }], date }
}

/**
 * The pages search shows, newest edit first, each as of its reply's `date`: reply after reply until one shows a page last
 * edited ten minutes before `through`, or the list ends. A list Notion cut short before then is no list a poll can trust.
 */
async function searched(call: StreamCall, through: string): Promise<Shown[]> {
  const { seams, scope } = call
  const stopAt = new Date(Date.parse(through) - SEARCH_OVERLAP_MS).toISOString()
  const shown: Shown[] = []
  let startCursor: string | null = null
  for (;;) {
    const body = searchBody({ pageSize: seams.pageSize ?? PAGE_SIZE, startCursor })
    const reply = await seams.client.ask("POST", "/v1/search", scope.signal, { body })
    const date = serverDate(reply)
    const list = readBody(reply, listSchema)
    const { items, misfits } = readItems(list.results, pageSchema)
    call.batch.failures.push(...failuresOf(misfits))
    shown.push(...items.map((page) => ({ page, date })))
    if (items.some(({ last_edited_time: edited }) => edited < stopAt)) return shown
    if (!list.has_more) {
      // Notion stops a result at 10,000 and says so on each of its pages: the edits past its cap are not shown.
      if (list.request_status?.type === INCOMPLETE) throw new SchemaDriftError("request_status")
      return shown
    }
    // Asked again from its start, a list that goes on and names no cursor would show its first page without end.
    if (list.next_cursor === null) throw new SchemaDriftError("next_cursor")
    startCursor = list.next_cursor
  }
}

/** Each page shown, once, as the first reply that showed it, with the page it lies in; the chosen page lies in none, unasked. */
async function placed(call: StreamCall, shown: readonly Shown[]): Promise<Placed[]> {
  const first = new Map<string, Shown>()
  for (const result of shown) if (!first.has(result.page.id)) first.set(result.page.id, result)
  const placed: Placed[] = []
  for (const result of first.values()) {
    const above = result.page.id === call.root ? null : await pageAbove(call.scope, result.page.parent)
    // Under a page, block or data source in the trash, a page lies in none of the stream's.
    placed.push({ ...result, above: above === "trashed" ? null : above })
  }
  return placed
}

/** Takes the pages that left the stream out of what it holds and has to read, with the databases that lie in them. */
function leave(cursor: StreamCursor, dropped: readonly string[]): void {
  const gone = new Set(dropped)
  for (const id of gone) delete cursor.known[id]
  cursor.todo = cursor.todo.filter(([id]) => !gone.has(id))
  for (const [dataSource, { page }] of Object.entries(cursor.sources)) if (gone.has(page)) delete cursor.sources[dataSource]
}

/**
 * The results the poll reads, oldest edit first: each in the stream and out of the trash, edited later than the stream read
 * it, within the window and 90 seconds before the reply that showed it.
 */
function dueOf(call: StreamCall, shown: readonly Placed[], taken: ReadonlySet<string>): { page: NotionPage; above: string | null }[] {
  const due: { page: NotionPage; above: string | null }[] = []
  for (const { page, date, above } of shown) {
    if (above === "too_deep" || !taken.has(page.id) || page.in_trash) continue
    // Search's index may show an edit older than the one read: read then, today's text would go under that older version.
    const read = call.cursor.known[page.id]?.[0]
    if (read !== undefined && read >= page.last_edited_time) continue
    if (page.last_edited_time > call.window.end || !readableAt(page.last_edited_time, date)) {
      // Left to the next poll's search, which shows it again: this call does not ask for it from `todo` either.
      call.tooNew.add(page.id)
      continue
    }
    due.push({ page, above })
  }
  return due.sort((one, other) => Date.parse(one.page.last_edited_time) - Date.parse(other.page.last_edited_time))
}

/** Reads a result: a row by its id, as a page of `todo` is, for the properties search leaves out; any other page as shown. */
async function readShown(call: StreamCall, page: NotionPage, above: string | null): Promise<void> {
  const { cursor } = call
  if (page.parent.type === "data_source") {
    cursor.todo = [[page.id, above], ...cursor.todo.filter(([id]) => id !== page.id)]
    await readNext(call)
    return
  }
  // A page found too new by an earlier read, which search shows now, is read once.
  cursor.todo = cursor.todo.filter(([id]) => id !== page.id)
  await takePage(call, page, above)
}
