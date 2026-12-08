import { z } from "zod"
import type { Cursor, IdPage, ItemRef } from "../contract"
import { SchemaDriftError, StreamGoneError } from "../errors"
import { readBody } from "../transport"
import { childrenOf } from "./markdown"
import { notionIdSchema, pageIdOf, pageObjectId } from "./names"
import { MARKDOWN_VERSION } from "./pages"
import { nextRows, rowsReadSchema } from "./rows"
import { markdownSchema } from "./schemas"
import { pageAbove, type Scope } from "./scope"
import { PAGE_SIZE, type StreamSeams } from "./stream"

/**
 * A page of a listing is yielded once its requests reach this, looked at after each page's Markdown and each query: the
 * requests that place the databases one page shows come on top.
 */
export const LISTING_REQUESTS = 20

/** Where a listing has got to. The version says which build wrote it: one of another shape or version counts as none. */
export const listCursorSchema = z.strictObject({
  v: z.literal(1),
  /** Pages named or to be named whose Markdown is still to be read for what lies under them. */
  todo: z.array(z.strictObject({ id: notionIdSchema, named: z.boolean() })),
  /** Data sources whose rows are still to be named, each with how far its query has got. */
  sources: z.array(z.strictObject({ id: notionIdSchema, read: rowsReadSchema })),
  /** Data sources already taken up, so a database shown twice is listed once. */
  seen: z.array(notionIdSchema)
})
type ListCursor = z.output<typeof listCursorSchema>

/**
 * Names the chosen page and each page under it, a database's rows among them, walking down as the first read does but asking
 * for no page object, only each page's Markdown: what a sweep compares the stream with, whatever `since` says.
 */
export async function* listPages(seams: StreamSeams, root: string, cursor: Cursor | null, signal: AbortSignal): AsyncIterable<IdPage> {
  const { client } = seams
  const pageSize = seams.pageSize ?? PAGE_SIZE
  const listing: ListCursor = listCursorSchema.safeParse(cursor).data ?? { v: 1, todo: [{ id: root, named: false }], sources: [], seen: [] }
  // Handed the cursor of its last page, a listing has named everything.
  if (!leftToList(listing)) return
  const scope: Scope = { client, signal, above: new Map() }
  let named: ItemRef[] = []
  let sentBefore = client.sent()
  const cut = (): IdPage => {
    const page = { ids: named, cursor: copyOf(listing) }
    named = []
    sentBefore = client.sent()
    return page
  }
  while (leftToList(listing)) {
    // A query names up to a page of rows at once: a page of the listing that names anything already is yielded before one,
    // so that none names more than `pageSize`.
    if (listing.todo.length === 0 && named.length > 0) yield cut()
    const ids = listing.todo.length > 0 ? await walkNext(scope, root, listing) : await nameRows(scope, listing, pageSize)
    named.push(...ids.map(documentOf))
    if (leftToList(listing) && (client.sent() - sentBefore >= LISTING_REQUESTS || named.length >= pageSize)) yield cut()
  }
  yield cut()
}

/**
 * Reads the Markdown of the first page of `todo`, and takes up what it shows lying under it: each subpage, to be read in its
 * turn, and each database that lies in it, to be queried. It gives the page's id where nothing named the page before.
 */
async function walkNext(scope: Scope, root: string, listing: ListCursor): Promise<string[]> {
  const entry = listing.todo.shift()
  if (entry === undefined) return []
  const reply = await scope.client.ask("GET", `/v1/pages/${entry.id}/markdown`, scope.signal, { query: MARKDOWN_VERSION, reads: [404] })
  if (reply.status === 404) {
    // The chosen page is the stream itself. Any other went, or was closed to the token: asked for by id, it says which.
    if (entry.id === root) throw new StreamGoneError()
    return []
  }
  const children = childrenOf(readBody(reply, markdownSchema).markdown)
  // Taken for a page with nothing under it, a tag that cannot be read would have each page it hides judged missing.
  if (children === null) throw new SchemaDriftError("markdown")
  for (const child of children.pages) listing.todo.push({ id: child, named: false })
  for (const dataSource of children.dataSources) {
    if (listing.seen.includes(dataSource)) continue
    // A database shown in a page it does not lie in is a linked view of one kept elsewhere, whose rows were not chosen.
    if ((await pageAbove(scope, { type: "data_source", id: dataSource })) !== entry.id) continue
    listing.sources.push({ id: dataSource, read: { next: null, from: null, newest: null } })
    listing.seen.push(dataSource)
  }
  return entry.named ? [] : [entry.id]
}

/**
 * Asks the first database whose query has not ended for its next page of rows, and gives their ids, each row to be read in its
 * turn for what lies under it. A database Notion no longer finds is queried no more, and its rows still to come go unnamed.
 */
async function nameRows(scope: Scope, listing: ListCursor, pageSize: number): Promise<string[]> {
  const [source] = listing.sources
  if (source === undefined) return []
  const answer = await nextRows(scope, source.id, source.read, pageSize)
  if (answer.kind === "gone") {
    listing.sources.shift()
    return []
  }
  // A row that does not fit its schema is one the query shows all the same: left unnamed, it would look missing.
  const unfit = answer.failures.map(({ objectId }) => pageIdOf(objectId)).filter((id) => id !== null)
  const rows = [...answer.rows.map(({ id }) => id), ...unfit]
  for (const id of rows) listing.todo.push({ id, named: true })
  if (answer.read === null) listing.sources.shift()
  else listing.sources[0] = { id: source.id, read: answer.read }
  return rows
}

/** Whether a listing has a page whose Markdown is still to be read, or a database whose rows are still to be named. */
function leftToList({ todo, sources }: ListCursor): boolean {
  return todo.length > 0 || sources.length > 0
}

/** A copy of a listing's cursor, which its later steps leave as it was when its page was yielded. */
function copyOf({ todo, sources, seen }: ListCursor): ListCursor {
  return { v: 1, todo: [...todo], sources: [...sources], seen: [...seen] }
}

/** How a listing names a page, and a database's row, which is a page. */
function documentOf(id: string): ItemRef {
  return { objectId: pageObjectId(id), kind: "document" }
}
