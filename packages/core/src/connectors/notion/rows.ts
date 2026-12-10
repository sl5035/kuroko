import { z } from "zod"
import { isoTimeSchema, type ItemFailure } from "../contract"
import { SchemaDriftError } from "../errors"
import { readBody, readItems, type Misfit } from "../transport"
import { rowsBody } from "./bodies"
import { notionId, notionIdSchema, pageObjectId, SOURCE } from "./names"
import { listSchema, pageSchema, type NotionPage } from "./schemas"
import type { Scope } from "./scope"

/** How far a query of a data source's rows by creation time has got. */
export const rowsReadSchema = z.strictObject({
  /** Notion's cursor for the next page of the query under way; null when that query starts. */
  next: z.string().min(1).nullable(),
  /** The creation time the query under way starts at, after Notion's cap of 10,000 rows ended the one before; null for the first. */
  from: isoTimeSchema.nullable(),
  /** The newest creation time among the rows taken, and the rows taken at it: a query begun again from it shows them again. */
  newest: z.strictObject({ at: isoTimeSchema, ids: z.array(notionIdSchema) }).nullable()
})
export type RowsRead = z.output<typeof rowsReadSchema>

/** A page of a data source's rows as a query showed it, or the word that Notion no longer finds the data source. */
export type RowsPage = { kind: "rows"; rows: NotionPage[]; failures: ItemFailure[]; read: RowsRead | null } | { kind: "gone" }

const INCOMPLETE = "incomplete"
const SCHEMA_DRIFT = "schema_drift"
// What a result that does not fit may still tell of itself, to name its failure by.
const labelSchema = z.object({ id: z.string() })

/** One page of a data source's rows by creation time, and how far the query then stands: null once it has ended. */
export async function nextRows(scope: Scope, dataSourceId: string, read: RowsRead, pageSize: number): Promise<RowsPage> {
  const body = rowsBody({ pageSize, startCursor: read.next, from: read.from })
  // Only a cursor Notion gave can have run out: a 400 to a query's first page is a request it does not take.
  const meanings = read.next === null ? {} : { 400: "cursor_expired" as const }
  const reply = await scope.client.ask("POST", `/v1/data_sources/${dataSourceId}/query`, scope.signal, { body, reads: [404], meanings })
  if (reply.status === 404) return { kind: "gone" }
  const list = readBody(reply, listSchema)
  const { items, misfits } = readItems(list.results, pageSchema)
  let { newest } = read
  const rows: NotionPage[] = []
  for (const row of items) {
    // A query begun again shows once more the rows of the minute it begins at: those already taken are passed over.
    if (newest !== null && row.created_time === newest.at && newest.ids.includes(row.id)) continue
    rows.push(row)
    if (newest === null || row.created_time > newest.at) newest = { at: row.created_time, ids: [row.id] }
    else if (row.created_time === newest.at) newest = { at: newest.at, ids: [...newest.ids, row.id] }
  }
  const page = { kind: "rows" as const, rows, failures: failuresOf(misfits) }
  if (list.has_more) {
    // Asked again from its start, a list that goes on and names no cursor would show its first page without end.
    if (list.next_cursor === null) throw new SchemaDriftError("next_cursor")
    return { ...page, read: { next: list.next_cursor, from: read.from, newest } }
  }
  if (list.request_status?.type !== INCOMPLETE) return { ...page, read: null }
  // Begun again where it began, a query of more rows made in one minute than Notion shows would show the same rows for ever.
  if (newest === null || newest.at === read.from) throw new SchemaDriftError("request_status")
  return { ...page, read: { next: null, from: newest.at, newest } }
}

/** A failure for each result that does not fit, named as its page's document would be; a result that tells no id names none. */
export function failuresOf(misfits: readonly Misfit[]): ItemFailure[] {
  return misfits.flatMap(({ item }) => {
    const told = labelSchema.safeParse(item)
    const id = told.success ? notionId(told.data.id) : null
    return id === null ? [] : [{ source: SOURCE, kind: "document", objectId: pageObjectId(id), reason: SCHEMA_DRIFT }]
  })
}
