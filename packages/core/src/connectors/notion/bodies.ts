// What each POST asks Notion, in one place for the connector and for the script that writes its recorded file: the file
// answers a POST by the exact text of its body, so each body is built here alone, its members always in one order.

/** A search for pages, the newest edit first: `trash` asks for those in the trash. */
export function searchBody(options: { trash: boolean; pageSize: number; startCursor: string | null }): Record<string, unknown> {
  const { trash, pageSize, startCursor } = options
  return {
    // Search shows the data sources of databases beside pages unless it is asked for one kind, and the trash only when asked.
    filter: { property: "object", value: "page", ...(trash ? { in_trash: true } : {}) },
    // Search takes no time to start from: a poll reads the newest edits first and stops once it reaches those it has read.
    sort: { timestamp: "last_edited_time", direction: "descending" },
    page_size: pageSize,
    ...(startCursor === null ? {} : { start_cursor: startCursor })
  }
}

/** A query of a data source's rows by creation time, oldest first, archived rows too; from `from` on where it is held. */
export function rowsBody(options: { pageSize: number; startCursor: string | null; from: string | null }): Record<string, unknown> {
  const { pageSize, startCursor, from } = options
  return {
    ...(from === null ? {} : { filter: { timestamp: "created_time", created_time: { on_or_after: from } } }),
    // A row's creation time never changes: an edit while a query goes on moves no row from one of its pages to another.
    sorts: [{ timestamp: "created_time", direction: "ascending" }],
    // An archived row is still one of its database's rows; Notion leaves it out of a query that does not ask for it.
    archive_status: "all",
    // A wiki's data source holds data sources beside its pages, and they are no rows.
    result_type: "page",
    page_size: pageSize,
    ...(startCursor === null ? {} : { start_cursor: startCursor })
  }
}

/** A query of a data source's rows, the newest edit first, archived rows too. */
export function editedRowsBody(options: { pageSize: number; startCursor: string | null }): Record<string, unknown> {
  const { pageSize, startCursor } = options
  return {
    // As search is read: a poll stops once a page of the query reaches the edits it has read.
    sorts: [{ timestamp: "last_edited_time", direction: "descending" }],
    archive_status: "all",
    result_type: "page",
    page_size: pageSize,
    ...(startCursor === null ? {} : { start_cursor: startCursor })
  }
}
