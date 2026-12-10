import type { Batch, SourceEvent, SyncWindow } from "../contract"
import { SchemaDriftError, StreamGoneError } from "../errors"
import { readBody, readItems, serverDate, type Reply } from "../transport"
import { editedRowsBody, searchBody } from "./bodies"
import { READ_AFTER_MS, readableAt, tombstoneOf } from "./pages"
import { failuresOf } from "./rows"
import { listSchema, pageSchema, type NotionPage } from "./schemas"
import { pageAbove } from "./scope"
import {
  batchFull,
  cutBatch,
  failPage,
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

/** How far before `through` a poll's lists go back, in milliseconds: search's index shows an edit late, by a time Notion does not state. */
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
  const dropped = new Set<string>()
  for (;;) {
    const taken = takenOf(root, known, results, dropped)
    // A page the stream held that lies in none of its pages now moved out of it, or into a page closed to the token.
    const moved = results.filter(
      ({ id, above }) => id !== root && above !== "too_deep" && Object.hasOwn(known, id) && !taken.has(id) && !dropped.has(id)
    )
    if (moved.length === 0) return { taken: [...taken].sort(), dropped: [...dropped].sort() }
    const leaving = moved.map(({ id }) => id)
    for (const id of withHeldUnder(known, leaving)) if (id !== root) dropped.add(id)
  }
}

/** `pages`, and every page the stream holds under one of them through the pages it holds in between. */
function withHeldUnder(known: StreamCursor["known"], pages: readonly string[]): Set<string> {
  const held = new Map<string, string[]>()
  for (const [id, [, above]] of Object.entries(known)) {
    if (above === null) continue
    const under = held.get(above)
    if (under === undefined) held.set(above, [id])
    else under.push(id)
  }
  const all = new Set(pages)
  for (const id of all) for (const under of held.get(id) ?? []) all.add(under)
  return all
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
 * A poll of a stream read through: the chosen page, search, each database's query and the trash, back to ten minutes before `through`.
 * What changed is read oldest first, then `todo`; the trash's pages are deleted with what lies under them; what moved out is read no more.
 */
export async function* pollStream(
  seams: StreamSeams,
  root: string,
  cursor: StreamCursor,
  window: SyncWindow,
  signal: AbortSignal
): AsyncIterable<Batch> {
  const { through } = cursor
  if (through === null) throw new Error("through = null: a stream is not polled before its first read is through")
  const call = startCall(seams, root, cursor, window, signal, "poll")
  const stopAt = new Date(Date.parse(through) - SEARCH_OVERLAP_MS).toISOString()
  const chosen = await chosenPage(call)
  // The chosen page took the whole stream to the trash with it: nothing more is asked for while it stays there.
  if (deleteTrashed(call, chosen.shown).has(root)) {
    yield lastBatch(call, through, chosen.date)
    return
  }
  const shown = await placed(call, [...chosen.shown, ...(await searched(call, stopAt, false))])
  const { dropped } = pagesOfStream(root, call.cursor.known, placesOf(shown))
  leave(call.cursor, dropped)
  // Asked once the pages that moved out have left the stream: a database that lies in one of them is asked nothing.
  const rows = await editedRows(call, stopAt, new Set(dropped))
  const trashed = deleteTrashed(call, await searched(call, stopAt, true))
  // Put in the trash since its own reply, the chosen page took every result with it.
  const results = trashed.has(root) ? [] : joined(shown, rows).filter(({ page }) => !trashed.has(page.id))
  // Taken once what went to the trash has left the stream: a result that lies under it is read no more.
  const due = dueOf(call, results, takenOf(root, call.cursor.known, placesOf(results), new Set(dropped)))
  const left = (): boolean => due.length > 0 || readLeft(call)
  // The results first; then, as the first read reads them, `todo` before the rows a query has still to name.
  while (left()) {
    const result = due.shift()
    if (result !== undefined) await readShown(call, result.page, result.above)
    else if (todoLeft(call)) await readNext(call)
    else await readRows(call)
    if (left() && batchFull(call)) yield cutBatch(call, false)
  }
  yield lastBatch(call, through, chosen.date)
}

/** A poll's last batch, under a cursor read through to 90 seconds before `date`, its first reply's, or to the window's end. */
function lastBatch(call: StreamCall, through: string, date: string): Batch {
  // An edit less than 90 seconds old by the first reply's clock was not read: the next poll's lists show it again.
  const looked = new Date(Date.parse(date) - READ_AFTER_MS).toISOString()
  const reached = looked < call.window.end ? looked : call.window.end
  call.cursor.through = reached > through ? reached : through
  return cutBatch(call, true)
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

/** The pages search shows newest edit first, back to `stopAt`: those in the trash where `trash` is set, else those out of it. */
async function searched(call: StreamCall, stopAt: string, trash: boolean): Promise<Shown[]> {
  const { seams, scope } = call
  const shown: Shown[] = []
  let startCursor: string | null = null
  for (;;) {
    const body = searchBody({ trash, pageSize: seams.pageSize ?? PAGE_SIZE, startCursor })
    const { results, next } = listed(call, await seams.client.ask("POST", "/v1/search", scope.signal, { body }), stopAt)
    shown.push(...results)
    if (next === null) return shown
    startCursor = next
  }
}

/** The rows a data source's query shows newest edit first, back to `stopAt`; null where Notion no longer finds the data source. */
async function queried(call: StreamCall, dataSource: string, stopAt: string): Promise<Shown[] | null> {
  const { seams, scope } = call
  const shown: Shown[] = []
  let startCursor: string | null = null
  for (;;) {
    const body = editedRowsBody({ pageSize: seams.pageSize ?? PAGE_SIZE, startCursor })
    const reply = await seams.client.ask("POST", `/v1/data_sources/${dataSource}/query`, scope.signal, { body, reads: [404] })
    if (reply.status === 404) return null
    const { results, next } = listed(call, reply, stopAt)
    shown.push(...results)
    if (next === null) return shown
    startCursor = next
  }
}

/**
 * What one reply of a list newest edit first shows, each page as of its `date`, and the cursor of the next reply: none after one
 * that shows a page last edited before `stopAt`, or at the list's end. A list Notion cut short before then is no list to trust.
 */
function listed(call: StreamCall, reply: Reply, stopAt: string): { results: Shown[]; next: string | null } {
  const date = serverDate(reply)
  const list = readBody(reply, listSchema)
  const { items, misfits } = readItems(list.results, pageSchema)
  call.batch.failures.push(...failuresOf(misfits))
  const results = items.map((page) => ({ page, date }))
  if (items.some(({ last_edited_time: edited }) => edited < stopAt)) return { results, next: null }
  if (!list.has_more) {
    // Notion stops a result at 10,000 and says so on each of its pages: the edits past its cap are not shown.
    if (list.request_status?.type === INCOMPLETE) throw new SchemaDriftError("request_status")
    return { results, next: null }
  }
  // Asked again from its start, a list that goes on and names no cursor would show its first page without end.
  if (list.next_cursor === null) throw new SchemaDriftError("next_cursor")
  return { results, next: list.next_cursor }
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

/** Each result by its id, with the page it lies in. */
function placesOf(results: readonly Placed[]): { id: string; above: string | null | "too_deep" }[] {
  return results.map(({ page, above }) => ({ id: page.id, above }))
}

/** Takes the pages that left the stream out of what it holds and has to read, with the databases that lie in them. */
function leave(cursor: StreamCursor, dropped: readonly string[]): void {
  const gone = new Set(dropped)
  for (const id of gone) delete cursor.known[id]
  cursor.todo = cursor.todo.filter(([id]) => !gone.has(id))
  for (const [dataSource, { page }] of Object.entries(cursor.sources)) if (gone.has(page)) delete cursor.sources[dataSource]
}

/**
 * The rows that each database of the stream whose first read has ended shows newest edit first, back to `stopAt`, each lying in
 * its database's page; a database Notion no longer finds is followed no more. A row that moved out of the stream is not taken back.
 */
async function editedRows(call: StreamCall, stopAt: string, dropped: ReadonlySet<string>): Promise<Placed[]> {
  const { cursor } = call
  const rows: Placed[] = []
  for (const [dataSource, { page, reading }] of Object.entries(cursor.sources)) {
    if (reading !== null) continue
    const shown = await queried(call, dataSource, stopAt)
    // Deleted, or closed to the token: what was read of its rows stays until the sweep's read by id hides it.
    if (shown === null) delete cursor.sources[dataSource]
    else rows.push(...shown.filter((row) => !dropped.has(row.page.id)).map((row) => ({ ...row, above: page })))
  }
  return rows
}

/**
 * Writes the deletion of each page the stream holds that the trash shows by the window's end and of all it holds under it, which leave
 * the stream with their databases and what is left to read under them. Gives every page shown or deleted: the poll reads none.
 */
function deleteTrashed(call: StreamCall, shown: readonly Shown[]): Set<string> {
  const { root, cursor, window, via } = call
  const trashed = new Set<string>()
  const deletions: SourceEvent[] = []
  const deleted = new Set<string>()
  for (const { page } of shown) {
    // One the list shows out of the trash was taken back out after search's index saw it there.
    if (!page.in_trash || trashed.has(page.id)) continue
    trashed.add(page.id)
    // Put there after the window's end, a page is deleted by a later poll, whose list of the trash shows it again.
    if (page.last_edited_time > window.end) continue
    if (Object.hasOwn(cursor.known, page.id)) deletions.push(tombstoneOf(page, via))
    deleted.add(page.id)
  }
  // Every page the stream holds lies under the chosen page, wherever its map places it.
  const under = deleted.has(root) ? Object.keys(cursor.known) : withHeldUnder(cursor.known, [...deleted])
  for (const id of under) {
    const read = cursor.known[id]
    // It went to the trash with a page above it, which need not have moved its own last edit: named after the edit read.
    if (read !== undefined && !deleted.has(id)) deletions.push(tombstoneOf({ id, last_edited_time: read[0] }, via))
    deleted.add(id)
  }
  call.batch.events.push(...deletions)
  leave(cursor, [...deleted])
  cursor.todo = cursor.todo.filter(([, above]) => above === null || !deleted.has(above))
  return new Set([...trashed, ...deleted])
}

/** The results of search and of the queries, each page once: a row both show is taken as the showing of its later edit. */
function joined(shown: readonly Placed[], rows: readonly Placed[]): Placed[] {
  const results = new Map(shown.map((result) => [result.page.id, result]))
  for (const row of rows) {
    // Search's index lags: a query can show an edit of a row that search does not show yet.
    const before = results.get(row.page.id)
    if (before === undefined || before.page.last_edited_time < row.page.last_edited_time) results.set(row.page.id, row)
  }
  return [...results.values()]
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
      // Left to the next poll, whose lists show it again: this call does not ask for it from `todo` either.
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
