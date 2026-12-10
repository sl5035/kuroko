import { describe, expect, test } from "vitest"
import { childrenOf } from "../../../src/connectors/notion/markdown"
import { nextRows, type RowsPage, type RowsRead } from "../../../src/connectors/notion/rows"
import {
  asked,
  cappedReply,
  databaseTag,
  errorReply,
  failureOf,
  json,
  listReply,
  notFoundReply,
  platformOn,
  queryAt,
  queryPath,
  ROADMAP,
  ROADMAP_ROWS,
  rowReply,
  scopeOn,
  wordOf
} from "./support"

// The roadmap's rows, each made a minute after the one before from 08:00 unless a test makes several in one minute, as a
// query shows them on Notion's version of 2026-12-01: with no property but the title, and every id dashed.

/** Where a query of a data source's rows starts: at its first page, with no row taken. */
const START: RowsRead = { next: null, from: null, newest: null }
/** Cursors of the form Notion gives, for the pages of a query after its first. */
const SECOND = "8b0c9f2a-3d4e-4f5a-9b6c-7d8e9f0a1b2c"
const THIRD = "1e2f3a4b-5c6d-4e7f-8a9b-0c1d2e3f4a5b"

/** The made-up id of a row of the roadmap, by its place in the order the rows were made. */
function rowId(place: number): string {
  return `ab1e${place.toString(16).padStart(28, "0")}`
}

/** A moment of the morning the rows were made, by its minute after 08:00. */
function minute(after: number): string {
  return `2026-10-10T08:${String(after).padStart(2, "0")}:00.000Z`
}

/** A row as a query shows it, made in the minute of its place unless `madeIn` names another. */
function shown(place: number, madeIn = place): Record<string, unknown> {
  return { ...rowReply(rowId(place), `Item ${place}`, {}), created_time: minute(madeIn) }
}

/** The rows a page took, by their ids. */
function taken(page: RowsPage): string[] {
  return page.kind === "rows" ? page.rows.map(({ id }) => id) : []
}

/** How far the query stood after a page of rows that did not end it. */
function readAfter(page: RowsPage): RowsRead {
  if (page.kind !== "rows" || page.read === null) throw new Error("the query was to go on after this page")
  return page.read
}

describe("a page of the rows of a Notion data source", () => {
  test("asks for each page after the first from the cursor the one before gave, until a page says that none come after it", async () => {
    // Each request's body must be the one its recording names: two rows a page, from the cursor the read was handed. The
    // last page says nothing of a cap, as Notion may leave a whole result unmarked.
    const { request_status: _, ...unmarked } = listReply([shown(4)])
    const platform = platformOn([
      queryAt(ROADMAP_ROWS, json(200, listReply([shown(0), shown(1)], SECOND)), { pageSize: 2 }),
      queryAt(ROADMAP_ROWS, json(200, listReply([shown(2), shown(3)], THIRD)), { pageSize: 2, startCursor: SECOND }),
      queryAt(ROADMAP_ROWS, json(200, unmarked), { pageSize: 2, startCursor: THIRD })
    ])
    const scope = scopeOn(platform)

    const first = await nextRows(scope, ROADMAP_ROWS, START, 2)
    const second = await nextRows(scope, ROADMAP_ROWS, readAfter(first), 2)
    const third = await nextRows(scope, ROADMAP_ROWS, readAfter(second), 2)

    expect([first, second, third].map(taken)).toEqual([[rowId(0), rowId(1)], [rowId(2), rowId(3)], [rowId(4)]])
    expect(readAfter(first)).toEqual({ next: SECOND, from: null, newest: { at: minute(1), ids: [rowId(1)] } })
    expect(readAfter(second)).toEqual({ next: THIRD, from: null, newest: { at: minute(3), ids: [rowId(3)] } })
    expect(third).toMatchObject({ kind: "rows", failures: [], read: null })
    expect(asked(platform)).toEqual([1, 2, 3].map(() => `POST ${queryPath(ROADMAP_ROWS)}`))
  })

  test("begins a query Notion capped again on or after the creation time of its newest row, taking none of that minute's rows twice", async () => {
    // The second and third rows were made in one minute, as was a fourth the capped query did not show: begun again, the
    // query shows all three on its first page, and the row made after them on its second, asked on or after that minute too.
    const platform = platformOn([
      queryAt(ROADMAP_ROWS, json(200, cappedReply([shown(0), shown(1), shown(2, 1)]))),
      queryAt(ROADMAP_ROWS, json(200, listReply([shown(1), shown(2, 1), shown(3, 1)], SECOND)), { from: minute(1) }),
      queryAt(ROADMAP_ROWS, json(200, listReply([shown(4, 2)])), { from: minute(1), startCursor: SECOND })
    ])
    const scope = scopeOn(platform)

    const capped = await nextRows(scope, ROADMAP_ROWS, START, 100)
    const again = await nextRows(scope, ROADMAP_ROWS, readAfter(capped), 100)
    const after = await nextRows(scope, ROADMAP_ROWS, readAfter(again), 100)

    expect([capped, again, after].map(taken)).toEqual([[rowId(0), rowId(1), rowId(2)], [rowId(3)], [rowId(4)]])
    expect(readAfter(capped)).toEqual({ next: null, from: minute(1), newest: { at: minute(1), ids: [rowId(1), rowId(2)] } })
    expect(readAfter(again)).toEqual({ next: SECOND, from: minute(1), newest: { at: minute(1), ids: [rowId(1), rowId(2), rowId(3)] } })
    expect(after).toMatchObject({ read: null })
  })

  test("rejects as schema_drift at request_status a capped query that could only begin again where it began, or that took no row", async () => {
    // More rows were made in the minute it was begun again at than a query shows: begun there again, it would show them again.
    const stuck = platformOn([queryAt(ROADMAP_ROWS, json(200, cappedReply([shown(1), shown(2, 1)])), { from: minute(1) })])
    const empty = platformOn([queryAt(ROADMAP_ROWS, json(200, cappedReply([])))])
    const begunAgain: RowsRead = { next: null, from: minute(1), newest: { at: minute(1), ids: [rowId(1)] } }

    const refusals = [
      await failureOf(nextRows(scopeOn(stuck), ROADMAP_ROWS, begunAgain, 100)),
      await failureOf(nextRows(scopeOn(empty), ROADMAP_ROWS, START, 100))
    ]

    expect(refusals.map(wordOf)).toEqual(["schema_drift at request_status", "schema_drift at request_status"])
  })

  test("goes on from a page that says Notion capped the query and that has more after it, as from any other page", async () => {
    const platform = platformOn([queryAt(ROADMAP_ROWS, json(200, cappedReply([shown(0)], SECOND)))])

    const page = await nextRows(scopeOn(platform), ROADMAP_ROWS, START, 100)

    expect(readAfter(page)).toEqual({ next: SECOND, from: null, newest: { at: minute(0), ids: [rowId(0)] } })
  })

  test("says that a data source whose query Notion answers 404 for is gone", async () => {
    const platform = platformOn([queryAt(ROADMAP_ROWS, notFoundReply("data source", ROADMAP_ROWS))])

    expect(await nextRows(scopeOn(platform), ROADMAP_ROWS, START, 100)).toEqual({ kind: "gone" })
  })

  test("takes a 400 to a cursor Notion gave as a cursor it no longer takes, and a 400 to a query's first page as a request it refuses", async () => {
    const refused = json(400, errorReply(400, "validation_error", "body failed validation: body.start_cursor should be a valid uuid."))
    const fromCursor = platformOn([queryAt(ROADMAP_ROWS, refused, { startCursor: SECOND })])
    const fromStart = platformOn([queryAt(ROADMAP_ROWS, refused)])
    const goingOn: RowsRead = { next: SECOND, from: null, newest: { at: minute(1), ids: [rowId(1)] } }

    const refusals = [
      await failureOf(nextRows(scopeOn(fromCursor), ROADMAP_ROWS, goingOn, 100)),
      await failureOf(nextRows(scopeOn(fromStart), ROADMAP_ROWS, START, 100))
    ]

    expect(refusals.map(wordOf)).toEqual(["cursor_expired", "schema_drift at status"])
  })

  test("fails a row that does not fit under its id, takes the rows beside it, and fails no row for a result that tells no id", async () => {
    const { in_trash: _, ...untold } = shown(1)
    const platform = platformOn([queryAt(ROADMAP_ROWS, json(200, listReply([shown(0), untold, { object: "page", id: "me" }, shown(2)])))])

    const page = await nextRows(scopeOn(platform), ROADMAP_ROWS, START, 100)

    expect(taken(page)).toEqual([rowId(0), rowId(2)])
    expect(page).toMatchObject({
      failures: [{ source: "notion", kind: "document", objectId: `page:${rowId(1)}`, reason: "schema_drift" }],
      read: null
    })
  })

  test("takes an archived row, which is a row of its database still", async () => {
    const platform = platformOn([queryAt(ROADMAP_ROWS, json(200, listReply([{ ...shown(0), is_archived: true }])))])

    expect(taken(await nextRows(scopeOn(platform), ROADMAP_ROWS, START, 100))).toEqual([rowId(0)])
  })

  test("asks for a data source that a page names dashed by its 32 digits, and keeps the rows it shows dashed in that form", async () => {
    const [named] = childrenOf(databaseTag(ROADMAP, ROADMAP_ROWS, "Roadmap"))?.dataSources ?? []
    const platform = platformOn([queryAt(ROADMAP_ROWS, json(200, listReply([shown(0)], SECOND)))])

    const page = await nextRows(scopeOn(platform), named ?? "", START, 100)

    expect(asked(platform)).toEqual([`POST /v1/data_sources/${ROADMAP_ROWS}/query`])
    expect(readAfter(page)).toEqual({ next: SECOND, from: null, newest: { at: minute(0), ids: [rowId(0)] } })
  })

  test("rejects as schema_drift a reply whose results are no list, and one that says more rows come but names no cursor", async () => {
    const noList = platformOn([queryAt(ROADMAP_ROWS, json(200, { ...listReply([]), results: { rows: [shown(0)] } }))])
    const noCursor = platformOn([queryAt(ROADMAP_ROWS, json(200, { ...listReply([shown(0)]), has_more: true }))])

    const refusals = [
      await failureOf(nextRows(scopeOn(noList), ROADMAP_ROWS, START, 100)),
      await failureOf(nextRows(scopeOn(noCursor), ROADMAP_ROWS, START, 100))
    ]

    expect(refusals.map(wordOf)).toEqual(["schema_drift at results", "schema_drift at next_cursor"])
  })
})
