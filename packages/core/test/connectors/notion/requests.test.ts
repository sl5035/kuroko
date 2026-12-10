import { describe, expect, test } from "vitest"
import { editedRowsBody, rowsBody, searchBody } from "../../../src/connectors/notion/bodies"

// What each kind of POST the connector sends asks Notion for, set down by hand from Notion's reference on searching and on
// querying a data source. The written file plays the connector's own bodies back, so it cannot tell a body that asks for the wrong thing.

/** What a query of a data source asks for, in the reference's terms. */
interface Asked {
  /** The filter, as the reference writes one; null where the query takes every row. */
  filter: Record<string, unknown> | null
  /** The time the rows come in the order of, and which way. */
  orderBy: "created_time" | "last_edited_time"
  direction: "ascending" | "descending"
  /** The archived states of the rows taken: Notion takes the active ones alone unless asked for more. */
  archiveStatus: "active" | "archived" | "all"
  /** The kind of result taken: a wiki's data source holds data sources beside its pages. */
  resultType: "page" | "data_source"
  pageSize: number
  /** Where a page after the first starts, as Notion gave it; null for the first. */
  startCursor: string | null
}

/** What a search asks for, in the reference's terms. */
interface SearchAsked {
  /** The kind of object taken: a search shows data sources beside pages unless it is asked for one kind. */
  objects: "page" | "data_source"
  /** Whether what is taken is in the trash: a search shows what is out of it unless it is asked for the trash. */
  inTrash: boolean
  /** A search is ordered by last edit alone, one way or the other. */
  orderBy: "last_edited_time"
  direction: "ascending" | "descending"
  pageSize: number
  /** Where a page after the first starts, as Notion gave it; null for the first. */
  startCursor: string | null
}

/** Where a query begun again past Notion's cap starts, and a cursor of the form Notion gives. */
const FROM = "2026-10-10T08:01:00.000Z"
const CURSOR = "3f4a1c2e-8b7d-4e6f-9a0b-1c2d3e4f5a6b"

/** Each kind of query the connector sends: its body as the connector builds it, and what it asks Notion for. */
const POSTS: ReadonlyArray<{ what: string; built: Record<string, unknown>; asked: Asked }> = [
  {
    what: "the first read's and the listing's query of a data source's rows, from its start",
    built: rowsBody({ pageSize: 100, startCursor: null, from: null }),
    asked: {
      filter: null,
      orderBy: "created_time",
      direction: "ascending",
      archiveStatus: "all",
      resultType: "page",
      pageSize: 100,
      startCursor: null
    }
  },
  {
    what: "the same query begun again past Notion's cap, on or after its newest row's creation time, on a page after its first",
    built: rowsBody({ pageSize: 2, startCursor: CURSOR, from: FROM }),
    asked: {
      filter: { timestamp: "created_time", created_time: { on_or_after: FROM } },
      orderBy: "created_time",
      direction: "ascending",
      archiveStatus: "all",
      resultType: "page",
      pageSize: 2,
      startCursor: CURSOR
    }
  },
  {
    what: "the poll's query of a data source's rows, the newest edit first, from its start",
    built: editedRowsBody({ pageSize: 100, startCursor: null }),
    asked: {
      filter: null,
      orderBy: "last_edited_time",
      direction: "descending",
      archiveStatus: "all",
      resultType: "page",
      pageSize: 100,
      startCursor: null
    }
  },
  {
    what: "the poll's query of a data source's rows, the newest edit first, on a page after its first",
    built: editedRowsBody({ pageSize: 2, startCursor: CURSOR }),
    asked: {
      filter: null,
      orderBy: "last_edited_time",
      direction: "descending",
      archiveStatus: "all",
      resultType: "page",
      pageSize: 2,
      startCursor: CURSOR
    }
  }
]

/** Each kind of search the connector sends: its body as the connector builds it, and what it asks Notion for. */
const SEARCHES: ReadonlyArray<{ what: string; built: Record<string, unknown>; asked: SearchAsked }> = [
  {
    what: "the poll's search of pages, the newest edit first, from its start",
    built: searchBody({ trash: false, pageSize: 100, startCursor: null }),
    asked: { objects: "page", inTrash: false, orderBy: "last_edited_time", direction: "descending", pageSize: 100, startCursor: null }
  },
  {
    what: "the poll's search of pages, the newest edit first, on a page after its first",
    built: searchBody({ trash: false, pageSize: 2, startCursor: CURSOR }),
    asked: { objects: "page", inTrash: false, orderBy: "last_edited_time", direction: "descending", pageSize: 2, startCursor: CURSOR }
  },
  {
    what: "the poll's search of the pages in the trash, the newest edit first, from its start",
    built: searchBody({ trash: true, pageSize: 100, startCursor: null }),
    asked: { objects: "page", inTrash: true, orderBy: "last_edited_time", direction: "descending", pageSize: 100, startCursor: null }
  },
  {
    what: "the poll's search of the pages in the trash, the newest edit first, on a page after its first",
    built: searchBody({ trash: true, pageSize: 2, startCursor: CURSOR }),
    asked: { objects: "page", inTrash: true, orderBy: "last_edited_time", direction: "descending", pageSize: 2, startCursor: CURSOR }
  },
  {
    what: "the check's search of pages, the newest edit first, a hundred a page, from its start",
    built: searchBody({ trash: false, pageSize: 100, startCursor: null }),
    asked: { objects: "page", inTrash: false, orderBy: "last_edited_time", direction: "descending", pageSize: 100, startCursor: null }
  },
  {
    what: "the check's search of pages, the newest edit first, a hundred a page, on a page after its first",
    built: searchBody({ trash: false, pageSize: 100, startCursor: CURSOR }),
    asked: { objects: "page", inTrash: false, orderBy: "last_edited_time", direction: "descending", pageSize: 100, startCursor: CURSOR }
  }
]

/** The body the reference has a query send for what it asks: Notion refuses a body with a member its schema does not name. */
function queryBody({ filter, orderBy, direction, archiveStatus, resultType, pageSize, startCursor }: Asked): Record<string, unknown> {
  return {
    ...(filter === null ? {} : { filter }),
    sorts: [{ timestamp: orderBy, direction }],
    archive_status: archiveStatus,
    result_type: resultType,
    page_size: pageSize,
    ...(startCursor === null ? {} : { start_cursor: startCursor })
  }
}

/**
 * The body the reference has a search send for what it asks: its order is one object, and its filter names the kind of object
 * and, where it is asked for, the trash.
 */
function searchedBody({ objects, inTrash, orderBy, direction, pageSize, startCursor }: SearchAsked): Record<string, unknown> {
  return {
    filter: { property: "object", value: objects, ...(inTrash ? { in_trash: true } : {}) },
    sort: { timestamp: orderBy, direction },
    page_size: pageSize,
    ...(startCursor === null ? {} : { start_cursor: startCursor })
  }
}

describe("what each POST of the Notion connector asks for, by Notion's reference", () => {
  test.each(POSTS)("$what", ({ built, asked }) => {
    expect(built).toStrictEqual(queryBody(asked))
  })

  test.each(SEARCHES)("$what", ({ built, asked }) => {
    expect(built).toStrictEqual(searchedBody(asked))
  })
})
