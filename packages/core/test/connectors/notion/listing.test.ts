import { describe, expect, test } from "vitest"
import type { Cursor, IdPage, ItemRef } from "../../../src/connectors/contract"
import { readOf } from "../../../src/connectors/notion/client"
import { LISTING_REQUESTS, listCursorSchema, listPages } from "../../../src/connectors/notion/listing"
import { PAGE_SIZE, readStreamCursor, type StreamSeams } from "../../../src/connectors/notion/stream"
import type { RecordedExchange, RecordedResponse, TestPlatform } from "../../../src/testing/index"
import {
  asked,
  cappedReply,
  clientOf,
  dashed,
  databaseTag,
  dataSourceReply,
  errorReply,
  failureOf,
  get,
  HANDBOOK,
  json,
  listReply,
  markdownOf,
  markdownPath,
  markdownReply,
  NEVER,
  notFound,
  notFoundReply,
  pageAt,
  pageReply,
  platformOn,
  queryAt,
  queryPath,
  RELEASE,
  ROADMAP,
  roadmapIn,
  ROADMAP_ROWS,
  ROW,
  ROW_PROPERTIES,
  rowReply,
  subpage,
  TOMAS,
  turns,
  underPage,
  wordOf
} from "./support"

// The handbook is the chosen page. Its Markdown shows the release process, the incident notes and the roadmap, a database
// whose query shows three rows; the planning page, another page at the top of the workspace, keeps a board.

const INCIDENTS = "f037aa3c1a03428b9e90a2f9d976896b"
/** The second and third rows of the roadmap, made a minute after the one before. */
const SECOND_ROW = "97ee2181853442b4896352c9a55e5de1"
const THIRD_ROW = "0e748f21e10d40288f331d2473a684d5"
/** Another page at the top of the workspace, and a board kept in it with its data source. */
const PLANNING = "fa334846add74aac963cf20f8b79deab"
const BOARD = "55ff1d5a711640bf9fb99c69a839b903"
const BOARD_ROWS = "1b9d85fba7624a0895b39e7d43213033"
/** A database of bugs, its data source and one of its rows. */
const BUGS = "fdc8df95b8594f1295d58a77a2ede8c9"
const BUGS_ROWS = "f55578b3aab84ee49594ea92bedb12b2"
const BUG = "d64996cf6a704301ae182d9a52b5d24b"
/** The bug as a query of its database shows it. */
const BUG_ROW = pageReply(BUG, "Sign-in fails after an update", {
  type: "data_source_id",
  data_source_id: dashed(BUGS_ROWS),
  database_id: dashed(BUGS)
})
/** A page Notion no longer answers for: deleted, or closed to the token. */
const RETIRED = "964f696027c2447d9cec4a718b276336"
/** The release checklist, a page in a row of the roadmap. */
const CHECKLIST = "a08c39479b9745fabdd88a84b8b594b6"
/** Steps another page holds, which the handbook shows through a synced block. */
const SHARED = "634cccf26a514fe880ff39fd43ef7136"
/** Later than every made-up page's last edit: an account that reads from then stores none of them. */
const SINCE = "2026-10-10T09:30:00.000Z"
/** The roadmap's rows, in the order they were made. */
const ROWS = [ROW, SECOND_ROW, THIRD_ROW]
/** Where a query of a data source's rows starts: at its first page, with no row taken. */
const QUERY_START = { next: null, from: null, newest: null }

/** What a listing is handed on a platform, and the account's `since`, which a listing never reads. */
function seamsOn(platform: TestPlatform, since: string | null = null): StreamSeams {
  return { client: clientOf(platform), clock: platform.clock, since }
}

/** How a listing names a page, and a database's row, which is a page. */
function document(id: string): ItemRef {
  return { objectId: `page:${id}`, kind: "document" }
}

/** A page's Markdown as Notion answers for it: a line of its own text, then each of `shown` in the order given. */
function showing(id: string, ...shown: string[]): RecordedExchange {
  return markdownOf(id, ["What the team keeps here.", ...shown].join("\n\n"))
}

/** A moment of the morning the rows were made, by its minute after 08:00. */
function minute(after: number): string {
  return `2026-10-10T08:${String(after).padStart(2, "0")}:00.000Z`
}

/** A row of the roadmap as a query shows it, made in the minute of its place unless `madeIn` names another. */
function rowAt(id: string, place: number, madeIn = place): Record<string, unknown> {
  return { ...rowReply(id, `Item ${place}`, {}), created_time: minute(madeIn) }
}

/** A cursor of the form Notion gives, for the page of a query that comes after its `page`th, counted from 0. */
function cursorAfter(page: number): string {
  return `5d1f3b7e-2c4a-4e6f-8a0b-${page.toString(16).padStart(12, "0")}`
}

/** The made-up id of a note of the handbook, or of a row of the roadmap, by its place in a long list of them. */
function noteId(place: number): string {
  return `ba5e${place.toString(16).padStart(28, "0")}`
}

/** The handbook's Markdown when it shows the release process, the incident notes and the roadmap. */
const HANDBOOK_SHOWING = showing(
  HANDBOOK,
  subpage(RELEASE, "Release process"),
  subpage(INCIDENTS, "Incident notes"),
  databaseTag(ROADMAP, ROADMAP_ROWS, "Roadmap")
)

/**
 * Notion's answers for a listing of the handbook: its Markdown, the roadmap's data source, the query of the roadmap's rows
 * `pageSize` a page, and the Markdown of each other page and row, which shows nothing under it.
 */
function handbook(pageSize = PAGE_SIZE): RecordedExchange[] {
  const shown = ROWS.map((id, place) => rowAt(id, place))
  const pages = Math.ceil(shown.length / pageSize)
  const query = (page: number): RecordedExchange => {
    const rows = shown.slice(page * pageSize, (page + 1) * pageSize)
    const startCursor = page === 0 ? null : cursorAfter(page - 1)
    return queryAt(ROADMAP_ROWS, json(200, listReply(rows, page + 1 < pages ? cursorAfter(page) : null)), { pageSize, startCursor })
  }
  return [
    HANDBOOK_SHOWING,
    roadmapIn(underPage(HANDBOOK)),
    showing(RELEASE),
    showing(INCIDENTS),
    ...Array.from({ length: pages }, (_, page) => query(page)),
    ...ROWS.map((id) => showing(id))
  ]
}

/** Every page of a listing of the handbook's stream from `cursor`, and how many requests had been made by the time each came. */
async function listed(
  platform: TestPlatform,
  seams: StreamSeams,
  cursor: Cursor | null = null
): Promise<{ pages: IdPage[]; askedByThen: number[] }> {
  const pages: IdPage[] = []
  const askedByThen: number[] = []
  for await (const page of listPages(seams, HANDBOOK, cursor, NEVER)) {
    // A request the listing had sent for its next page would have reached the seam by now.
    await turns(platform)
    pages.push(page)
    askedByThen.push(platform.http.requests.length)
  }
  return { pages, askedByThen }
}

/** The pages a listing of the handbook's stream yielded until it ended, and what it ended as: a failure in a word, or undefined. */
async function cut(seams: StreamSeams, cursor: Cursor | null = null, signal = NEVER): Promise<{ pages: IdPage[]; ended: unknown }> {
  const pages: IdPage[] = []
  const failure = await failureOf(
    (async () => {
      for await (const page of listPages(seams, HANDBOOK, cursor, signal)) pages.push(page)
    })()
  )
  return { pages, ended: wordOf(failure) }
}

/** The ids each page of a listing names. */
function idsOf(pages: readonly IdPage[]): ItemRef[][] {
  return pages.map(({ ids }) => ids)
}

/** The method and the path of the request an exchange answers, as `asked` writes them. */
function pathOf({ request }: RecordedExchange): string {
  const { pathname, search } = new URL(request.url)
  return `${request.method} ${pathname}${search}`
}

describe("the listing of what a Notion stream holds", () => {
  test("names the chosen page, each page under it and its database's rows once, as documents, from Markdown and the query", async () => {
    const platform = platformOn(handbook())

    const { pages } = await listed(platform, seamsOn(platform))

    // A query is asked by a page of the listing that names nothing yet, so that the rows it names fit that page.
    expect(pages).toStrictEqual([
      {
        ids: [HANDBOOK, RELEASE, INCIDENTS].map(document),
        cursor: {
          v: 2,
          todo: [],
          sources: [{ id: ROADMAP_ROWS, read: QUERY_START }],
          seen: [ROADMAP_ROWS],
          walked: [HANDBOOK, RELEASE, INCIDENTS]
        }
      },
      {
        ids: ROWS.map(document),
        cursor: { v: 2, todo: [], sources: [], seen: [ROADMAP_ROWS], walked: [HANDBOOK, RELEASE, INCIDENTS, ...ROWS] }
      }
    ])
    // No page is asked for by its id, and nobody it names: a page's Markdown says what lies under it, and a row is read for that too.
    expect(asked(platform)).toEqual([
      `GET ${markdownPath(HANDBOOK)}`,
      `GET /v1/data_sources/${ROADMAP_ROWS}`,
      `GET ${markdownPath(RELEASE)}`,
      `GET ${markdownPath(INCIDENTS)}`,
      `POST ${queryPath(ROADMAP_ROWS)}`,
      ...ROWS.map((id) => `GET ${markdownPath(id)}`)
    ])
    expect(platform.http.requests.map(({ method, url }) => readOf(method, new URL(url).pathname))).toEqual([
      ...["markdown", "dataSource", "markdown", "markdown", "query"],
      ...["markdown", "markdown", "markdown"]
    ])
  })

  test("names at most pageSize ids a page, the rows a query names starting a page of their own", async () => {
    const platform = platformOn(handbook(2))

    const { pages } = await listed(platform, { ...seamsOn(platform), pageSize: 2 })

    expect(idsOf(pages)).toEqual([[HANDBOOK, RELEASE], [INCIDENTS], [ROW, SECOND_ROW], [THIRD_ROW]].map((ids) => ids.map(document)))
    expect(pages[2]?.cursor).toStrictEqual({
      v: 2,
      todo: [
        { id: ROW, named: true },
        { id: SECOND_ROW, named: true }
      ],
      sources: [{ id: ROADMAP_ROWS, read: { next: cursorAfter(0), from: null, newest: { at: minute(1), ids: [SECOND_ROW] } } }],
      seen: [ROADMAP_ROWS],
      walked: [HANDBOOK, RELEASE, INCIDENTS, ROW, SECOND_ROW]
    })
  })

  test("goes on from the cursor of any of its pages to the end of one whole listing, naming and asking nothing again", async () => {
    const whole = platformOn(handbook(2))
    const { pages, askedByThen } = await listed(whole, { ...seamsOn(whole), pageSize: 2 })

    expect(pages).toHaveLength(4)
    for (const [index, stopped] of pages.slice(0, -1).entries()) {
      const handed = structuredClone(stopped.cursor)
      const resumed = platformOn(handbook(2))

      const rest = await listed(resumed, { ...seamsOn(resumed), pageSize: 2 }, stopped.cursor)

      expect(rest.pages).toStrictEqual(pages.slice(index + 1))
      expect(asked(resumed)).toEqual(asked(whole).slice(askedByThen[index]))
      expect(stopped.cursor).toStrictEqual(handed)
    }
  })

  test("yields each cursor in the form its schema reads back, every id in its 32 digits though Notion's replies dash them", async () => {
    const platform = platformOn(handbook(2))

    const { pages } = await listed(platform, { ...seamsOn(platform), pageSize: 2 })

    expect(pages.map(({ cursor }) => listCursorSchema.parse(cursor))).toStrictEqual(pages.map(({ cursor }) => cursor))
  })

  test("asks nothing and yields nothing from the cursor of its last page", async () => {
    const whole = platformOn(handbook())
    const { pages } = await listed(whole, seamsOn(whole))
    const after = platformOn(handbook())

    const beyond = await listed(after, seamsOn(after), pages.at(-1)?.cursor ?? null)

    expect(pages.at(-1)?.cursor).toStrictEqual({
      v: 2,
      todo: [],
      sources: [],
      seen: [ROADMAP_ROWS],
      walked: [HANDBOOK, RELEASE, INCIDENTS, ...ROWS]
    })
    expect(beyond.pages).toEqual([])
    expect(after.http.requests).toEqual([])
  })

  test("begins at the chosen page from no cursor, and from one of another shape or version", async () => {
    const unfit: (Cursor | null)[] = [
      null,
      "a cursor no connector wrote",
      { v: 3, todo: [{ id: RELEASE, named: false }], sources: [], seen: [], walked: [] },
      { v: 2, todo: [{ id: RELEASE, named: false }], sources: [], seen: [] },
      { v: 1, todo: [{ id: RELEASE, named: false }], sources: [], seen: [], walked: [] },
      { v: 1, todo: [{ id: dashed(RELEASE), named: false }], sources: [], seen: [] },
      { v: 1, todo: [{ id: RELEASE }], sources: [], seen: [] },
      { v: 1, todo: [], sources: [{ id: ROADMAP_ROWS, read: { next: null } }], seen: [ROADMAP_ROWS] },
      { v: 1, todo: [{ id: RELEASE, named: false }], sources: [], seen: [], more: true },
      { v: 1, todo: [{ id: RELEASE, named: false }], sources: [] },
      // A sync's cursor is none of a listing's.
      readStreamCursor(null, HANDBOOK)
    ]

    const listings: IdPage[][] = []
    for (const cursor of unfit) {
      const platform = platformOn([showing(HANDBOOK)])
      listings.push((await listed(platform, seamsOn(platform), cursor)).pages)
    }

    const fromTheStart = [{ ids: [document(HANDBOOK)], cursor: { v: 2, todo: [], sources: [], seen: [], walked: [HANDBOOK] } }]
    expect(listings).toStrictEqual(unfit.map(() => fromTheStart))
  })

  test("names no page whose Markdown answers 404 and goes on, while a row its query showed stays named", async () => {
    const platform = platformOn([
      showing(
        HANDBOOK,
        subpage(RETIRED, "Retired notes"),
        subpage(INCIDENTS, "Incident notes"),
        databaseTag(ROADMAP, ROADMAP_ROWS, "Roadmap")
      ),
      roadmapIn(underPage(HANDBOOK)),
      notFound(markdownPath(RETIRED), "page", RETIRED),
      showing(INCIDENTS),
      queryAt(ROADMAP_ROWS, json(200, listReply([rowAt(ROW, 0)]))),
      notFound(markdownPath(ROW), "page", ROW)
    ])

    const { pages } = await listed(platform, seamsOn(platform))

    // Deleted, or closed to the token: the sweep finds the page missing, and asking Notion for it by its id says which.
    expect(idsOf(pages)).toEqual([[document(HANDBOOK), document(INCIDENTS)], [document(ROW)]])
    expect(pages.at(-1)?.cursor).toStrictEqual({
      v: 2,
      todo: [],
      sources: [],
      seen: [ROADMAP_ROWS],
      walked: [HANDBOOK, RETIRED, INCIDENTS, ROW]
    })
    expect(asked(platform)).toContain(`GET ${markdownPath(RETIRED)}`)
  })

  test("ends as stream_gone, naming nothing, when the chosen page's Markdown answers 404", async () => {
    const platform = platformOn([notFound(markdownPath(HANDBOOK), "page", HANDBOOK)])

    expect(await cut(seamsOn(platform))).toEqual({ pages: [], ended: "stream_gone" })
    expect(asked(platform)).toEqual([`GET ${markdownPath(HANDBOOK)}`])
  })

  test("ends as schema_drift at markdown for a child tag that yields no id, never taking it for nothing under the page", async () => {
    const unreadable = [
      '<page url="https://app.notion.com/p/Release-notes">\nRelease notes\n</page>',
      '<database url="https://app.notion.com/p/Bugs" inline="true">\nBugs\n</database>'
    ]

    const ends: unknown[] = []
    for (const tag of unreadable) {
      const platform = platformOn([
        showing(HANDBOOK, subpage(RELEASE, "Release process")),
        showing(RELEASE, subpage(INCIDENTS, "Notes"), tag)
      ])
      ends.push(await cut(seamsOn(platform)))
    }

    // The day's sweep of the stream is given up, which removes nothing: what the tag hides would otherwise all look missing.
    expect(ends).toEqual(unreadable.map(() => ({ pages: [], ended: "schema_drift at markdown" })))
  })

  test("ends as schema_drift at its path where a page's Markdown reply does not fit", async () => {
    const { truncated: _, ...partial } = markdownReply(HANDBOOK, "What the team keeps here.")
    const platform = platformOn([get(markdownPath(HANDBOOK), json(200, partial))])

    expect(await cut(seamsOn(platform))).toEqual({ pages: [], ended: "schema_drift at truncated" })
  })

  test("passes on each refusal as the client reads it: a limit leaves the sweep where its last page left it", async () => {
    const refusals: [RecordedResponse, string][] = [
      [json(403, errorReply(403, "restricted_resource", "Insufficient permissions for this endpoint.")), "forbidden"],
      [json(429, errorReply(429, "rate_limited", "You have been rate limited."), { "retry-after": "30" }), "rate_limited"],
      [json(503, errorReply(503, "service_unavailable", "Notion is unavailable.")), "unavailable"]
    ]

    const ends: unknown[] = []
    for (const [refusal] of refusals) {
      const platform = platformOn([showing(HANDBOOK, subpage(RELEASE, "Release process")), get(markdownPath(RELEASE), refusal)])
      ends.push((await cut(seamsOn(platform))).ended)
    }

    expect(ends).toEqual(refusals.map(([, word]) => word))
  })

  test("queries once a database that two pages show, whether the page it lies in shows it first or last", async () => {
    // The roadmap lies in the handbook, which the release process shows again; the bugs lie in the incident notes, which the
    // release process shows first as a linked view.
    const platform = platformOn([
      showing(
        HANDBOOK,
        subpage(RELEASE, "Release process"),
        subpage(INCIDENTS, "Incident notes"),
        databaseTag(ROADMAP, ROADMAP_ROWS, "Roadmap")
      ),
      roadmapIn(underPage(HANDBOOK)),
      showing(RELEASE, databaseTag(ROADMAP, ROADMAP_ROWS, "Roadmap"), databaseTag(BUGS, BUGS_ROWS, "Bugs")),
      get(`/v1/data_sources/${BUGS_ROWS}`, json(200, dataSourceReply(BUGS_ROWS, BUGS, underPage(INCIDENTS)))),
      showing(INCIDENTS, databaseTag(BUGS, BUGS_ROWS, "Bugs")),
      queryAt(ROADMAP_ROWS, json(200, listReply([rowAt(ROW, 0)])), { pageSize: 2 }),
      showing(ROW),
      queryAt(BUGS_ROWS, json(200, listReply([BUG_ROW])), { pageSize: 2 }),
      showing(BUG)
    ])

    const { pages } = await listed(platform, { ...seamsOn(platform), pageSize: 2 })

    expect(idsOf(pages)).toEqual([[HANDBOOK, RELEASE], [INCIDENTS], [ROW], [BUG]].map((ids) => ids.map(document)))
    // Yielded before the incident notes were read, the first page goes on from a cursor that has seen the roadmap alone.
    expect(pages[0]?.cursor).toStrictEqual({
      v: 2,
      todo: [{ id: INCIDENTS, named: false }],
      sources: [{ id: ROADMAP_ROWS, read: QUERY_START }],
      seen: [ROADMAP_ROWS],
      walked: [HANDBOOK, RELEASE, INCIDENTS]
    })
    expect(pages.at(-1)?.cursor).toStrictEqual({
      v: 2,
      todo: [],
      sources: [],
      seen: [ROADMAP_ROWS, BUGS_ROWS],
      walked: [HANDBOOK, RELEASE, INCIDENTS, ROW, BUG]
    })
    // Each data source is asked where it lies once, and each query once.
    expect(asked(platform)).toEqual([
      `GET ${markdownPath(HANDBOOK)}`,
      `GET /v1/data_sources/${ROADMAP_ROWS}`,
      `GET ${markdownPath(RELEASE)}`,
      `GET /v1/data_sources/${BUGS_ROWS}`,
      `GET ${markdownPath(INCIDENTS)}`,
      `POST ${queryPath(ROADMAP_ROWS)}`,
      `GET ${markdownPath(ROW)}`,
      `POST ${queryPath(BUGS_ROWS)}`,
      `GET ${markdownPath(BUG)}`
    ])
  })

  test("walks and names once a page that two tags show, and queries the database in it once", async () => {
    // The incident notes show the release process again, as a wiki may show its pages.
    const platform = platformOn([
      showing(HANDBOOK, subpage(RELEASE, "Release process"), subpage(INCIDENTS, "Incident notes")),
      showing(RELEASE, databaseTag(BUGS, BUGS_ROWS, "Bugs")),
      get(`/v1/data_sources/${BUGS_ROWS}`, json(200, dataSourceReply(BUGS_ROWS, BUGS, underPage(RELEASE)))),
      showing(INCIDENTS, subpage(RELEASE, "Release process")),
      queryAt(BUGS_ROWS, json(200, listReply([BUG_ROW]))),
      showing(BUG)
    ])

    const { pages } = await listed(platform, seamsOn(platform))

    expect(idsOf(pages)).toEqual([[HANDBOOK, RELEASE, INCIDENTS], [BUG]].map((ids) => ids.map(document)))
    expect(asked(platform).filter((request) => request === `GET ${markdownPath(RELEASE)}`)).toHaveLength(1)
    expect(asked(platform).filter((request) => request.startsWith("POST"))).toEqual([`POST ${queryPath(BUGS_ROWS)}`])
  })

  test("ends where two pages show each other, and where a page shows the chosen one, asking each page's Markdown once", async () => {
    // Played three times each, so that a walk that went round would run out of replies rather than hang the run.
    const platform = platformOn(
      Array.from({ length: 3 }, () => [
        showing(HANDBOOK, subpage(RELEASE, "Release process")),
        showing(RELEASE, subpage(INCIDENTS, "Incident notes")),
        showing(INCIDENTS, subpage(RELEASE, "Release process"), subpage(HANDBOOK, "Engineering handbook"))
      ]).flat()
    )

    const ended = await cut(seamsOn(platform))

    expect(ended).toEqual({
      pages: [
        {
          ids: [HANDBOOK, RELEASE, INCIDENTS].map(document),
          cursor: { v: 2, todo: [], sources: [], seen: [], walked: [HANDBOOK, RELEASE, INCIDENTS] }
        }
      ],
      ended: undefined
    })
    expect(asked(platform)).toEqual([HANDBOOK, RELEASE, INCIDENTS].map((id) => `GET ${markdownPath(id)}`))
  })

  test("goes on from a cursor that a build before the pages walked were kept wrote, as one that has walked no page", async () => {
    // The earlier listing had the release process still to read; it shows the incident notes, and they show the handbook.
    const earlier: Cursor = { v: 1, todo: [{ id: RELEASE, named: false }], sources: [], seen: [] }
    const platform = platformOn([
      showing(RELEASE, subpage(INCIDENTS, "Incident notes")),
      showing(INCIDENTS, subpage(HANDBOOK, "Engineering handbook")),
      showing(HANDBOOK)
    ])

    const { pages } = await listed(platform, seamsOn(platform), earlier)

    // The handbook it walked before is walked, and named, once more.
    expect(pages).toStrictEqual([
      {
        ids: [RELEASE, INCIDENTS, HANDBOOK].map(document),
        cursor: { v: 2, todo: [], sources: [], seen: [], walked: [INCIDENTS, HANDBOOK] }
      }
    ])
  })

  test("queries no database a page shows where it does not lie: a linked view of one kept elsewhere, or one not found", async () => {
    const platform = platformOn([
      showing(HANDBOOK, databaseTag(BOARD, BOARD_ROWS, "Planning board"), databaseTag(BUGS, BUGS_ROWS, "Bugs")),
      get(`/v1/data_sources/${BOARD_ROWS}`, json(200, dataSourceReply(BOARD_ROWS, BOARD, underPage(PLANNING)))),
      notFound(`/v1/data_sources/${BUGS_ROWS}`, "data source", BUGS_ROWS)
    ])

    const { pages } = await listed(platform, seamsOn(platform))

    expect(pages).toStrictEqual([{ ids: [document(HANDBOOK)], cursor: { v: 2, todo: [], sources: [], seen: [], walked: [HANDBOOK] } }])
    expect(asked(platform)).toEqual([
      `GET ${markdownPath(HANDBOOK)}`,
      `GET /v1/data_sources/${BOARD_ROWS}`,
      `GET /v1/data_sources/${BUGS_ROWS}`
    ])
  })

  test("drops a database whose query Notion answers 404 for, its rows left unnamed, and goes on to the next database's", async () => {
    const platform = platformOn([
      showing(HANDBOOK, databaseTag(ROADMAP, ROADMAP_ROWS, "Roadmap"), databaseTag(BUGS, BUGS_ROWS, "Bugs")),
      roadmapIn(underPage(HANDBOOK)),
      get(`/v1/data_sources/${BUGS_ROWS}`, json(200, dataSourceReply(BUGS_ROWS, BUGS, underPage(HANDBOOK)))),
      queryAt(ROADMAP_ROWS, notFoundReply("data source", ROADMAP_ROWS)),
      queryAt(BUGS_ROWS, json(200, listReply([BUG_ROW]))),
      showing(BUG)
    ])

    const { pages } = await listed(platform, seamsOn(platform))

    // Deleted, or closed to the token: the rows of it that the stream stored are left to the read by id, which hides them.
    expect(idsOf(pages)).toEqual([[document(HANDBOOK)], [document(BUG)]])
    expect(pages.at(-1)?.cursor).toStrictEqual({ v: 2, todo: [], sources: [], seen: [ROADMAP_ROWS, BUGS_ROWS], walked: [HANDBOOK, BUG] })
    expect(asked(platform).filter((request) => request.startsWith("POST"))).toEqual([
      `POST ${queryPath(ROADMAP_ROWS)}`,
      `POST ${queryPath(BUGS_ROWS)}`
    ])
  })

  test("names each row of a query Notion capped once, begun again from the creation time of the newest row it named", async () => {
    // The second and third rows were made in one minute, as was a fourth the capped query did not show: begun again, the
    // query shows all three on its first page, and the row made after them on its second.
    const platform = platformOn([
      showing(HANDBOOK, databaseTag(ROADMAP, ROADMAP_ROWS, "Roadmap")),
      roadmapIn(underPage(HANDBOOK)),
      queryAt(ROADMAP_ROWS, json(200, cappedReply([rowAt(noteId(0), 0), rowAt(noteId(1), 1), rowAt(noteId(2), 2, 1)]))),
      queryAt(ROADMAP_ROWS, json(200, listReply([rowAt(noteId(1), 1), rowAt(noteId(2), 2, 1), rowAt(noteId(3), 3, 1)], cursorAfter(0))), {
        from: minute(1)
      }),
      queryAt(ROADMAP_ROWS, json(200, listReply([rowAt(noteId(4), 4, 2)])), { from: minute(1), startCursor: cursorAfter(0) }),
      ...[0, 1, 2, 3, 4].map((place) => showing(noteId(place)))
    ])

    const { pages } = await listed(platform, seamsOn(platform))

    expect(idsOf(pages)).toEqual([[HANDBOOK], [0, 1, 2].map(noteId), [noteId(3)], [noteId(4)]].map((ids) => ids.map(document)))
    expect(asked(platform).filter((request) => request.startsWith("POST"))).toHaveLength(3)
  })

  test("ends as schema_drift at request_status where a query Notion capped could only begin again where it began", async () => {
    const platform = platformOn([
      showing(HANDBOOK, databaseTag(ROADMAP, ROADMAP_ROWS, "Roadmap")),
      roadmapIn(underPage(HANDBOOK)),
      queryAt(ROADMAP_ROWS, json(200, cappedReply([])))
    ])

    expect(await cut(seamsOn(platform))).toEqual({
      pages: [
        {
          ids: [document(HANDBOOK)],
          cursor: { v: 2, todo: [], sources: [{ id: ROADMAP_ROWS, read: QUERY_START }], seen: [ROADMAP_ROWS], walked: [HANDBOOK] }
        }
      ],
      ended: "schema_drift at request_status"
    })
  })

  test("names a row its query shows that does not fit, by the id it tells, and reads it for what lies under it", async () => {
    const { url: _, ...unfit } = rowAt(SECOND_ROW, 1)
    const platform = platformOn([
      showing(HANDBOOK, databaseTag(ROADMAP, ROADMAP_ROWS, "Roadmap")),
      roadmapIn(underPage(HANDBOOK)),
      queryAt(ROADMAP_ROWS, json(200, listReply([rowAt(ROW, 0), unfit]))),
      showing(ROW),
      showing(SECOND_ROW, subpage(CHECKLIST, "Release checklist")),
      showing(CHECKLIST)
    ])

    const { pages } = await listed(platform, seamsOn(platform))

    // The query shows the row, so it is there: left unnamed, it would look missing to the sweep.
    expect(idsOf(pages)).toEqual([[document(HANDBOOK)], [ROW, SECOND_ROW, CHECKLIST].map(document)])
  })

  test("names nothing that a synced block shows from elsewhere", async () => {
    const reference = [
      '<synced-block-reference url="https://app.notion.com/p/Synced#original">',
      subpage(SHARED, "Shared steps"),
      "</synced-block-reference>"
    ].join("\n")
    const platform = platformOn([showing(HANDBOOK, reference, subpage(INCIDENTS, "Incident notes")), showing(INCIDENTS), showing(SHARED)])

    const { pages } = await listed(platform, seamsOn(platform))

    expect(idsOf(pages)).toEqual([[document(HANDBOOK), document(INCIDENTS)]])
    expect(asked(platform)).toEqual([`GET ${markdownPath(HANDBOOK)}`, `GET ${markdownPath(INCIDENTS)}`])
  })

  test("leaves out a page whose tag its parent no longer shows, though Notion answers for it there: asking by id decides", async () => {
    // The release process still lies in the handbook by Notion's page object; the handbook's Markdown no longer shows its tag.
    const platform = platformOn([
      showing(HANDBOOK, subpage(INCIDENTS, "Incident notes")),
      showing(INCIDENTS),
      pageAt(RELEASE, "Release process", underPage(HANDBOOK)),
      showing(RELEASE)
    ])

    const { pages } = await listed(platform, seamsOn(platform))

    expect(idsOf(pages)).toEqual([[document(HANDBOOK), document(INCIDENTS)]])
    expect(asked(platform).filter((request) => request.includes(RELEASE))).toEqual([])
  })

  test("names every page whatever since says, and never a person, though its pages mention people and its rows name them", async () => {
    const mention = `Ask <mention url="user://${dashed(TOMAS)}">Tomás Okafor</mention> before a release.`
    const platform = platformOn([
      showing(HANDBOOK, mention, subpage(RELEASE, "Release process"), databaseTag(ROADMAP, ROADMAP_ROWS, "Roadmap")),
      roadmapIn(underPage(HANDBOOK)),
      showing(RELEASE, mention),
      queryAt(ROADMAP_ROWS, json(200, listReply([{ ...rowReply(ROW, "Ship the importer", ROW_PROPERTIES), created_time: minute(0) }]))),
      showing(ROW)
    ])

    const { pages } = await listed(platform, seamsOn(platform, SINCE))

    expect(idsOf(pages)).toEqual([[document(HANDBOOK), document(RELEASE)], [document(ROW)]])
    expect(asked(platform).filter((request) => request.includes("/v1/users/"))).toEqual([])
  })

  test("yields a page once its requests reach 20: the 21st waits until the next page is asked for", async () => {
    const notes = Array.from({ length: 25 }, (_, place) => noteId(place))
    const platform = platformOn([
      showing(HANDBOOK, ...notes.map((id, place) => subpage(id, `Note ${place}`))),
      ...notes.map((id) => showing(id))
    ])

    const { pages, askedByThen } = await listed(platform, seamsOn(platform))

    expect(LISTING_REQUESTS).toBe(20)
    expect(idsOf(pages)).toEqual([[HANDBOOK, ...notes.slice(0, 19)].map(document), notes.slice(19).map(document)])
    expect(askedByThen).toEqual([20, 26])
  })

  test("yields no page after a last page whose requests reached 20", async () => {
    const notes = Array.from({ length: 19 }, (_, place) => noteId(place))
    const platform = platformOn([
      showing(HANDBOOK, ...notes.map((id, place) => subpage(id, `Note ${place}`))),
      ...notes.map((id) => showing(id))
    ])

    const { pages, askedByThen } = await listed(platform, seamsOn(platform))

    expect(pages).toStrictEqual([
      { ids: [HANDBOOK, ...notes].map(document), cursor: { v: 2, todo: [], sources: [], seen: [], walked: [HANDBOOK, ...notes] } }
    ])
    expect(askedByThen).toEqual([20])
  })

  test("lets the requests that place the databases a page shows come on top of the 20 its page of the listing reached", async () => {
    // The nineteenth note's Markdown is the page's 20th request, and the bugs it shows lie in it: placing them is the 21st.
    const notes = Array.from({ length: 19 }, (_, place) => noteId(place))
    const last = noteId(18)
    const platform = platformOn([
      showing(HANDBOOK, ...notes.map((id, place) => subpage(id, `Note ${place}`))),
      ...notes.slice(0, -1).map((id) => showing(id)),
      showing(last, databaseTag(BUGS, BUGS_ROWS, "Bugs")),
      get(`/v1/data_sources/${BUGS_ROWS}`, json(200, dataSourceReply(BUGS_ROWS, BUGS, underPage(last)))),
      queryAt(BUGS_ROWS, json(200, listReply([BUG_ROW]))),
      showing(BUG)
    ])

    const { pages, askedByThen } = await listed(platform, seamsOn(platform))

    expect(idsOf(pages)).toEqual([[HANDBOOK, ...notes].map(document), [document(BUG)]])
    expect(askedByThen).toEqual([21, 23])
  })

  test("hands its signal to every request of a listing", async () => {
    const reason = new Error("the account was removed")
    // Each kind of request a listing makes, in order: a page's Markdown, where its database lies, the database's query, a row's Markdown.
    const replies: RecordedExchange[] = [
      showing(HANDBOOK, databaseTag(ROADMAP, ROADMAP_ROWS, "Roadmap")),
      roadmapIn(underPage(HANDBOOK)),
      queryAt(ROADMAP_ROWS, json(200, listReply([rowAt(ROW, 0)]))),
      showing(ROW)
    ]

    const ends: unknown[] = []
    const seen: string[][] = []
    // Each listing finds one reply more on its way than the one before it, and is called off while that reply has not come.
    for (const late of replies) {
      const platform = platformOn(
        replies.map((exchange) => (exchange === late ? { ...exchange, response: { ...exchange.response, afterMs: 1_000 } } : exchange))
      )
      const listing = new AbortController()
      const ending = cut(seamsOn(platform), null, listing.signal)
      for (let waited = 0; waited < replies.length; waited++) await turns(platform)
      listing.abort(reason)
      ends.push((await ending).ended)
      seen.push(asked(platform))
    }

    expect(ends).toEqual(replies.map(() => reason))
    expect(seen).toEqual(replies.map((_, index) => replies.slice(0, index + 1).map(pathOf)))
  })
})
