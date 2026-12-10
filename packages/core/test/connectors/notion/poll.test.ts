import { describe, expect, test } from "vitest"
import type { Batch } from "../../../src/connectors/contract"
import { readOf } from "../../../src/connectors/notion/client"
import { pagesOfStream, pollStream, SEARCH_OVERLAP_MS } from "../../../src/connectors/notion/poll"
import { firstRead, readStreamCursor, type StreamCursor, type StreamSeams } from "../../../src/connectors/notion/stream"
import type { RecordedExchange, TestPlatform } from "../../../src/testing/index"
import {
  asked,
  AT_TOP,
  blockAt,
  cappedReply,
  clientOf,
  cursorOf,
  dashed,
  databaseTag,
  dataSourceReply,
  documents,
  editedRowsAt,
  failureOf,
  firstBatches,
  get,
  HANDBOOK,
  json,
  listReply,
  markdownOf,
  markdownPath,
  MAYA,
  NEVER,
  notFound,
  notFoundReply,
  NOW,
  objects,
  ON_CALL,
  pageAt,
  pageReply,
  PEOPLE,
  personReply,
  platformOn,
  PRIYA,
  queryAt,
  queryPath,
  RELEASE,
  ROADMAP,
  roadmapIn,
  ROADMAP_ROWS,
  ROW,
  ROW_PROPERTIES,
  rowReply,
  searchAt,
  subpage,
  textOf,
  TOGGLE,
  TOMAS,
  TRASH_SEARCH,
  underBlock,
  underPage,
  wordOf
} from "./support"

// The handbook is the chosen page, at the top of the workspace, and a first read read it through five minutes before the
// tests' clock: the release process lies in it, and the release checklist in that. The planning page is another top page.

const CHECKLIST = "8a97b96b1ee7f21696c47c12a71e34a6"
/** Another page at the top of the workspace, and pages in it that search shows beside the handbook's. */
const PLANNING = "caf8d4d45cfea2cc5f0399769e36f589"
const HIRING = "c95ffcfc4574fab4968996f14744ab14"
const BUDGET = "d54129aa826cdb2515f8cfce87a96db7"
const OFFSITE = "39f2966547b63be695fa52f4e559cbba"
/** Pages new since the first read: drafts in the release process, release notes in the drafts, and rollback steps. */
const DRAFTS = "27be063e1b1e6806f4171bca25c9411d"
const NOTES = "a61b361e7fe7072e0859588503eb6520"
const ROLLBACK = "fe2763abe11807836506d903e7c3539e"
/** The steps of a release and its smoke tests, two pages in the release checklist. */
const STEPS = "985eba3ed9aaea726497f434695625e7"
const SMOKE = "281370aeae16fc09f0b4a4357aff1468"
/** An agenda the handbook held, which moved to the planning page. */
const AGENDA = "70d3018352f1edaa54c355a7b6e76cec"
/** A second toggle in the handbook. */
const SHELF = "4226007a2a14e7a69c7a85480cd1a872"
/** A page that the first of a run of notes shows, and that search does not. */
const APPENDIX = "7ba9f86bdb32c649b19c3d9d92b25f42"
/** Two rows of the roadmap made since the first read: the exporter's and the dashboard's. */
const EXPORTER = "c96bc0ef419ef3bf30f90f2e0497c52f"
const DASHBOARD = "ea30dd1a0ae6eeff6a65b37a49e3b125"
/** A board, a database kept in the planning page, and its data source. */
const BOARD = "4afa53125314f0c0a7fc6d07b52a0ffb"
const BOARD_ROWS = "94f4d00710dd9fa3bb8861781365a1b1"

/** When the made-up pages were last edited, as the first read read them. */
const EDITED = "2026-10-10T09:00:00.000Z"
/** Where the first read left the stream read through: five minutes before the tests' clock. */
const THROUGH = "2026-10-10T09:55:00.000Z"
/** An edit since then, more than 90 seconds old where the tests' clock stands. */
const CHANGED = "2026-10-10T09:57:00.000Z"
/** Where a poll whose first reply is dated at the tests' clock leaves the stream read through: 90 seconds before that reply. */
const POLLED = "2026-10-10T09:58:30.000Z"
/** Where the window of a poll ends unless a test names another moment: where the tests' clock stands. */
const END = new Date(NOW).toISOString()
/** The cursors Notion gives for the second and the third page of a search, in the form it gives them. */
const SECOND_PAGE = "5e1c0a2b-3d4e-4f5a-8b6c-000000000001"
const THIRD_PAGE = "5e1c0a2b-3d4e-4f5a-8b6c-000000000002"
/** The cursor a first read of the handbook, its release process and its checklist leaves. */
const READ: StreamCursor = {
  v: 1,
  known: { [HANDBOOK]: [EDITED, null], [RELEASE]: [EDITED, HANDBOOK], [CHECKLIST]: [EDITED, RELEASE] },
  sources: {},
  todo: [],
  through: THROUGH,
  began: THROUGH
}
/** The cursor a first read leaves that also read the roadmap, a database in the handbook, and the importer's row, its one row. */
const FOLLOWING: StreamCursor = {
  ...READ,
  known: { ...READ.known, [ROW]: [EDITED, HANDBOOK] },
  sources: { [ROADMAP_ROWS]: { page: HANDBOOK, reading: null } }
}
/** The chosen page as Notion answers for it, unchanged since the first read. */
const HANDBOOK_PAGE = pageAt(HANDBOOK, "Engineering handbook", AT_TOP)

/** A made-up page as Notion answers for it, last edited at `time`. */
function editedAt(id: string, title: string, parent: Record<string, unknown>, time: string): Record<string, unknown> {
  return { ...pageReply(id, title, parent), last_edited_time: time }
}

/** A made-up page as Notion answers for it from the trash, where it was put at `time`, which moved its last edit. */
function inTrash(id: string, title: string, parent: Record<string, unknown>, time: string): Record<string, unknown> {
  return { ...editedAt(id, title, parent, time), in_trash: true }
}

/** A row of the roadmap as a query or search shows it, with its title alone, last edited at `time`. */
function rowAt(id: string, title: string, time: string): Record<string, unknown> {
  return { ...rowReply(id, title, {}), last_edited_time: time }
}

/** The trash's only reply, newest edit first: `trashed`, and nothing older. */
function trashShowing(...trashed: Record<string, unknown>[]): RecordedExchange {
  return searchAt(json(200, listReply(trashed)), { trash: true })
}

/** A page of the planning page last edited at `time`: search shows it, and it lies outside the stream. */
function elsewhere(id: string, time: string): Record<string, unknown> {
  return editedAt(id, "Planning notes", underPage(PLANNING), time)
}

/** Search's only reply, newest edit first: `shown`, then the handbook as the first read read it, which ends the search. */
function searchShowing(...shown: Record<string, unknown>[]): RecordedExchange {
  return searchAt(json(200, listReply([...shown, pageReply(HANDBOOK, "Engineering handbook", AT_TOP)])))
}

/** The moment `ms` milliseconds before the stream was read through. */
function beforeThrough(ms: number): string {
  return new Date(Date.parse(THROUGH) - ms).toISOString()
}

/** The made-up id of a note of the handbook, by its place in a long list of them. */
function noteId(place: number): string {
  return `ed17${place.toString(16).padStart(28, "0")}`
}

/** What a stream's reads are handed on a platform. */
function seamsOn(platform: TestPlatform): StreamSeams {
  return { client: clientOf(platform), clock: platform.clock, since: null }
}

/** Every batch of a poll of the handbook's stream from `cursor`, in a window that ends at `end`. */
async function pollAll(seams: StreamSeams, cursor: StreamCursor = READ, end = END): Promise<Batch[]> {
  const batches: Batch[] = []
  for await (const batch of pollStream(seams, HANDBOOK, cursor, { end }, NEVER)) batches.push(batch)
  return batches
}

/** The batches of such a poll until it ended, and what it ended as: a failure in a word, or undefined when it ended well. */
async function ended(seams: StreamSeams, cursor: StreamCursor = READ): Promise<{ batches: Batch[]; failure: unknown }> {
  const batches: Batch[] = []
  const failure = await failureOf(
    (async () => {
      for await (const batch of pollStream(seams, HANDBOOK, cursor, { end: END }, NEVER)) batches.push(batch)
    })()
  )
  return { batches, failure: wordOf(failure) }
}

/** Every order of `items`. */
function orders<T>(items: readonly T[]): T[][] {
  if (items.length <= 1) return [[...items]]
  return items.flatMap((item, at) => orders([...items.slice(0, at), ...items.slice(at + 1)]).map((rest) => [item, ...rest]))
}

describe("a poll of a Notion stream", () => {
  test("finds nothing after a first read: one empty batch, the chosen page, search and the trash asked, the map as it was", async () => {
    const reading = platformOn([
      HANDBOOK_PAGE,
      markdownOf(HANDBOOK, subpage(RELEASE, "Release process")),
      ...PEOPLE,
      pageAt(RELEASE, "Release process", underPage(HANDBOOK)),
      markdownOf(RELEASE, "Steps for a release.")
    ])
    const read: Batch[] = []
    for await (const batch of firstRead(seamsOn(reading), HANDBOOK, readStreamCursor(null, HANDBOOK), { end: THROUGH }, NEVER)) {
      read.push(batch)
    }
    const cursor = cursorOf(read.at(-1))
    const platform = platformOn([HANDBOOK_PAGE, searchShowing(pageReply(RELEASE, "Release process", underPage(HANDBOOK))), trashShowing()])

    const batches = await pollAll(seamsOn(platform), cursor)

    expect(cursor.through).toBe(THROUGH)
    expect(batches).toStrictEqual([{ events: [], cursor: { ...cursor, through: POLLED }, failures: [] }])
    expect(asked(platform)).toEqual([`GET /v1/pages/${HANDBOOK}`, "POST /v1/search", TRASH_SEARCH])
  })

  test("reads a page edited since the stream was read through as its newer version, by the poll", async () => {
    const platform = platformOn([
      HANDBOOK_PAGE,
      searchShowing(editedAt(RELEASE, "Release process", underPage(HANDBOOK), CHANGED)),
      trashShowing(),
      markdownOf(RELEASE, "Steps for a release, and who signs it off."),
      ...PEOPLE
    ])

    const batches = await pollAll(seamsOn(platform))

    expect(objects(batches)).toEqual([`notion:user:${MAYA}`, `notion:user:${PRIYA}`, `page:${RELEASE}`])
    expect(batches.flatMap(({ events }) => events.map(({ sourceVersion, via }) => `${sourceVersion} ${via}`))).toEqual(
      Array.from({ length: 3 }, () => `${CHANGED} poll`)
    )
    expect(textOf(batches, RELEASE)).toBe("Steps for a release, and who signs it off.")
    expect(cursorOf(batches.at(-1))).toStrictEqual({ ...READ, known: { ...READ.known, [RELEASE]: [CHANGED, HANDBOOK] }, through: POLLED })
    expect(asked(platform)).toEqual([
      `GET /v1/pages/${HANDBOOK}`,
      "POST /v1/search",
      TRASH_SEARCH,
      `GET ${markdownPath(RELEASE)}`,
      `GET /v1/users/${MAYA}`,
      `GET /v1/users/${PRIYA}`
    ])
  })

  test("reads an edit of a page it read that search shows only after through, made within the ten minutes before it", async () => {
    // Edited at 09:50, before the last poll read the stream through at 09:55: search's index showed that edit only after it.
    const lagged = "2026-10-10T09:50:00.000Z"
    const platform = platformOn([
      HANDBOOK_PAGE,
      searchShowing(editedAt(RELEASE, "Release process", underPage(HANDBOOK), lagged)),
      trashShowing(),
      markdownOf(RELEASE, "Steps for a release, and who signs it off."),
      ...PEOPLE
    ])

    const batches = await pollAll(seamsOn(platform))

    expect(documents(batches)).toEqual([`page:${RELEASE}`])
    expect(cursorOf(batches.at(-1))).toStrictEqual({ ...READ, known: { ...READ.known, [RELEASE]: [lagged, HANDBOOK] }, through: POLLED })
  })

  test("asks search's next page while its oldest result is 600,000 ms before through, and stops after one 600,001 ms before it", async () => {
    /** How many replies of search a poll asks for, where the oldest result of the first was last edited `ms` before through. */
    const searchesWith = async (ms: number): Promise<number> => {
      const platform = platformOn([
        HANDBOOK_PAGE,
        searchAt(json(200, listReply([elsewhere(HIRING, CHANGED), elsewhere(BUDGET, beforeThrough(ms))], SECOND_PAGE)), { pageSize: 2 }),
        searchAt(json(200, listReply([elsewhere(OFFSITE, beforeThrough(ms + 60_000))], THIRD_PAGE)), {
          pageSize: 2,
          startCursor: SECOND_PAGE
        }),
        searchAt(json(200, listReply([])), { trash: true, pageSize: 2 })
      ])
      await pollAll({ ...seamsOn(platform), pageSize: 2 })
      return asked(platform).filter((request) => request === "POST /v1/search").length
    }

    expect(SEARCH_OVERLAP_MS).toBe(600_000)
    expect(await searchesWith(600_001)).toBe(1)
    expect(await searchesWith(600_000)).toBe(2)
  })

  test("goes back to ten minutes before through in search, each query and the trash, whenever the first read began", async () => {
    // Polled for two hours since its first read began: the first reply of each list goes back past ten minutes before through,
    // and each list goes on after it, were it asked.
    const polled: StreamCursor = { ...FOLLOWING, began: "2026-10-10T07:55:00.000Z" }
    const platform = platformOn([
      HANDBOOK_PAGE,
      searchAt(json(200, listReply([pageReply(HANDBOOK, "Engineering handbook", AT_TOP)], SECOND_PAGE))),
      searchAt(json(200, listReply([])), { startCursor: SECOND_PAGE }),
      editedRowsAt(ROADMAP_ROWS, json(200, listReply([rowAt(ROW, "Ship the importer", EDITED)], SECOND_PAGE))),
      editedRowsAt(ROADMAP_ROWS, json(200, listReply([])), { startCursor: SECOND_PAGE }),
      searchAt(json(200, listReply([inTrash(HIRING, "Hiring plan", underPage(PLANNING), EDITED)], SECOND_PAGE)), { trash: true }),
      searchAt(json(200, listReply([])), { trash: true, startCursor: SECOND_PAGE })
    ])

    const batches = await pollAll(seamsOn(platform), polled)

    expect(batches).toStrictEqual([{ events: [], cursor: { ...polled, through: POLLED }, failures: [] }])
    expect(asked(platform)).toEqual([`GET /v1/pages/${HANDBOOK}`, "POST /v1/search", `POST ${queryPath(ROADMAP_ROWS)}`, TRASH_SEARCH])
  })

  test("rejects a search that Notion cut short before it reached ten minutes before through, and reads one that reached past it", async () => {
    // Notion marks every page of a result it cut short, not only the last.
    const cut = platformOn([HANDBOOK_PAGE, searchAt(json(200, cappedReply([elsewhere(HIRING, CHANGED)])))])
    const reached = platformOn([
      HANDBOOK_PAGE,
      searchAt(json(200, cappedReply([editedAt(RELEASE, "Release process", underPage(HANDBOOK), CHANGED)], SECOND_PAGE)), { pageSize: 1 }),
      searchAt(json(200, cappedReply([elsewhere(HIRING, beforeThrough(600_001))])), { pageSize: 1, startCursor: SECOND_PAGE }),
      searchAt(json(200, listReply([])), { trash: true, pageSize: 1 }),
      markdownOf(RELEASE, "Steps for a release."),
      ...PEOPLE
    ])

    expect(await ended(seamsOn(cut))).toEqual({ batches: [], failure: "schema_drift at request_status" })
    expect(documents(await pollAll({ ...seamsOn(reached), pageSize: 1 }))).toEqual([`page:${RELEASE}`])
  })

  test("rejects a search reply that says more follows and names no cursor to it", async () => {
    const platform = platformOn([HANDBOOK_PAGE, searchAt(json(200, { ...listReply([elsewhere(HIRING, CHANGED)]), has_more: true }))])

    expect(await ended(seamsOn(platform))).toEqual({ batches: [], failure: "schema_drift at next_cursor" })
  })

  test("reads a new page under a new page under a page the stream holds, though search shows the lower one first", async () => {
    const platform = platformOn([
      HANDBOOK_PAGE,
      searchShowing(
        editedAt(NOTES, "Release notes", underPage(DRAFTS), "2026-10-10T09:58:00.000Z"),
        editedAt(DRAFTS, "Drafts", underPage(RELEASE), CHANGED)
      ),
      trashShowing(),
      markdownOf(DRAFTS, subpage(NOTES, "Release notes")),
      ...PEOPLE,
      markdownOf(NOTES, "What goes out with the release.")
    ])

    const batches = await pollAll(seamsOn(platform))

    // Oldest first, each from what search showed: neither is asked for by its id.
    expect(documents(batches)).toEqual([`page:${DRAFTS}`, `page:${NOTES}`])
    expect(cursorOf(batches.at(-1))).toStrictEqual({
      ...READ,
      known: { ...READ.known, [DRAFTS]: [CHANGED, RELEASE], [NOTES]: ["2026-10-10T09:58:00.000Z", DRAFTS] },
      through: POLLED
    })
    expect(asked(platform)).toEqual([
      `GET /v1/pages/${HANDBOOK}`,
      "POST /v1/search",
      TRASH_SEARCH,
      `GET ${markdownPath(DRAFTS)}`,
      `GET /v1/users/${MAYA}`,
      `GET /v1/users/${PRIYA}`,
      `GET ${markdownPath(NOTES)}`
    ])
  })

  test("reads no more of a page the stream held that moved under another top page, nor of any page or database it held under it", async () => {
    // The release process holds its checklist, the steps in that, and the roadmap, one of whose rows is also left to read, as a row
    // too new when asked for is. It moved to the planning page; since, its checklist and the row were edited and rollback steps written.
    const holding: StreamCursor = {
      ...READ,
      known: { ...READ.known, [STEPS]: [EDITED, CHECKLIST], [ROW]: [EDITED, RELEASE] },
      sources: { [ROADMAP_ROWS]: { page: RELEASE, reading: null } },
      todo: [[ROW, RELEASE]]
    }
    const platform = platformOn([
      HANDBOOK_PAGE,
      searchShowing(
        editedAt(CHECKLIST, "Release checklist", underPage(RELEASE), "2026-10-10T09:58:00.000Z"),
        editedAt(ROLLBACK, "Rollback steps", underPage(RELEASE), "2026-10-10T09:57:30.000Z"),
        { ...rowReply(ROW, "Ship the importer", {}), last_edited_time: CHANGED },
        editedAt(RELEASE, "Release process", underPage(PLANNING), CHANGED)
      ),
      trashShowing()
    ])

    const batches = await pollAll(seamsOn(platform), holding)

    expect(batches.flatMap(({ events }) => events)).toEqual([])
    expect(batches.flatMap(({ failures }) => failures)).toEqual([])
    expect(cursorOf(batches.at(-1))).toStrictEqual({ ...READ, known: { [HANDBOOK]: [EDITED, null] }, through: POLLED })
    expect(asked(platform)).toEqual([`GET /v1/pages/${HANDBOOK}`, "POST /v1/search", TRASH_SEARCH])
  })

  test("reads no more of a page the stream held that moved to the top of the workspace, nor of what it held under it", async () => {
    // The release process holds its checklist and the roadmap, one of whose rows the stream read. At the top of the workspace it
    // lies in no page of the stream; were it asked, the roadmap's query would show a row added since.
    const holding: StreamCursor = {
      ...READ,
      known: { ...READ.known, [ROW]: [EDITED, RELEASE] },
      sources: { [ROADMAP_ROWS]: { page: RELEASE, reading: null } }
    }
    const platform = platformOn([
      HANDBOOK_PAGE,
      searchShowing(editedAt(RELEASE, "Release process", AT_TOP, CHANGED)),
      editedRowsAt(ROADMAP_ROWS, json(200, listReply([rowAt(EXPORTER, "Ship the exporter", CHANGED)]))),
      trashShowing()
    ])

    const batches = await pollAll(seamsOn(platform), holding)

    expect(batches).toStrictEqual([
      { events: [], cursor: { ...READ, known: { [HANDBOOK]: [EDITED, null] }, through: POLLED }, failures: [] }
    ])
    expect(asked(platform)).toEqual([`GET /v1/pages/${HANDBOOK}`, "POST /v1/search", TRASH_SEARCH])
  })

  test("keeps a page moved within the stream under the page it lies in now, which the page it left takes along no more", async () => {
    // The checklist moved from the release process to the handbook and was edited; by the next poll, the release process moved out.
    const platform = platformOn([
      HANDBOOK_PAGE,
      searchShowing(editedAt(CHECKLIST, "Release checklist", underPage(HANDBOOK), CHANGED)),
      trashShowing(),
      markdownOf(CHECKLIST, "Tag the build, then announce it."),
      ...PEOPLE
    ])
    const next = platformOn([
      HANDBOOK_PAGE,
      searchShowing(editedAt(RELEASE, "Release process", underPage(PLANNING), CHANGED)),
      trashShowing()
    ])

    const batches = await pollAll(seamsOn(platform))
    const nextBatches = await pollAll(seamsOn(next), cursorOf(batches.at(-1)))

    expect(cursorOf(batches.at(-1)).known[CHECKLIST]).toEqual([CHANGED, HANDBOOK])
    expect(cursorOf(nextBatches.at(-1)).known).toEqual({ [HANDBOOK]: [EDITED, null], [CHECKLIST]: [CHANGED, HANDBOOK] })
  })

  test("follows a database new in a page it reads, and reads that database's rows in the same poll", async () => {
    // The roadmap was made in the release process since the stream was read through.
    const platform = platformOn([
      HANDBOOK_PAGE,
      searchShowing(editedAt(RELEASE, "Release process", underPage(HANDBOOK), CHANGED)),
      trashShowing(),
      markdownOf(RELEASE, databaseTag(ROADMAP, ROADMAP_ROWS, "Roadmap")),
      ...PEOPLE,
      roadmapIn(underPage(RELEASE)),
      queryAt(ROADMAP_ROWS, json(200, listReply([rowReply(ROW, "Ship the importer", {})]))),
      get(`/v1/pages/${ROW}`, json(200, rowReply(ROW, "Ship the importer", {}))),
      markdownOf(ROW, "Import the old tracker's issues.")
    ])

    const batches = await pollAll(seamsOn(platform))

    expect(documents(batches)).toEqual([`page:${RELEASE}`, `page:${ROW}`])
    expect(cursorOf(batches.at(-1))).toStrictEqual({
      ...READ,
      known: { ...READ.known, [RELEASE]: [CHANGED, HANDBOOK], [ROW]: [EDITED, RELEASE] },
      sources: { [ROADMAP_ROWS]: { page: RELEASE, reading: null } },
      through: POLLED
    })
    // After the chosen page, search, the trash, the release process and its people: the database's first read, then its row.
    expect(asked(platform).slice(6)).toEqual([
      `GET /v1/data_sources/${ROADMAP_ROWS}`,
      `POST ${queryPath(ROADMAP_ROWS)}`,
      `GET /v1/pages/${ROW}`,
      `GET ${markdownPath(ROW)}`
    ])
  })

  test("takes a page in a toggle of the chosen page through one request for the toggle", async () => {
    const platform = platformOn([
      HANDBOOK_PAGE,
      searchShowing(editedAt(ON_CALL, "On-call rota", underBlock(TOGGLE), CHANGED)),
      blockAt(TOGGLE, underPage(HANDBOOK)),
      trashShowing(),
      markdownOf(ON_CALL, "Who answers the pager this week."),
      ...PEOPLE
    ])

    const batches = await pollAll(seamsOn(platform))

    expect(documents(batches)).toEqual([`page:${ON_CALL}`])
    expect(cursorOf(batches.at(-1)).known[ON_CALL]).toEqual([CHANGED, HANDBOOK])
    expect(asked(platform).slice(0, 5)).toEqual([
      `GET /v1/pages/${HANDBOOK}`,
      "POST /v1/search",
      `GET /v1/blocks/${TOGGLE}`,
      TRASH_SEARCH,
      `GET ${markdownPath(ON_CALL)}`
    ])
  })

  test("asks for a row edited since through by its id, for the properties search leaves out, and reads it with them", async () => {
    const holding: StreamCursor = {
      ...READ,
      known: { ...READ.known, [ROW]: [EDITED, HANDBOOK] },
      sources: { [ROADMAP_ROWS]: { page: HANDBOOK, reading: null } }
    }
    const platform = platformOn([
      HANDBOOK_PAGE,
      // Search shows a row with its title alone, and so does its database's query, which makes it one result.
      searchShowing({ ...rowReply(ROW, "Ship the importer", {}), last_edited_time: CHANGED }),
      editedRowsAt(ROADMAP_ROWS, json(200, listReply([rowAt(ROW, "Ship the importer", CHANGED)]))),
      trashShowing(),
      get(`/v1/pages/${ROW}`, json(200, { ...rowReply(ROW, "Ship the importer", ROW_PROPERTIES), last_edited_time: CHANGED })),
      markdownOf(ROW, "Import the old tracker's issues."),
      ...PEOPLE,
      get(`/v1/users/${TOMAS}`, json(200, personReply(TOMAS, "Tomás Okafor", "tomas.okafor@example.test")))
    ])

    const batches = await pollAll(seamsOn(platform), holding)

    expect(documents(batches)).toEqual([`page:${ROW}`])
    expect(textOf(batches, ROW)).toBe(
      [
        "Done: no",
        "Due date: 2026-12-16 to 2026-12-18",
        "ID: ENG-42",
        "Owner: Priya Raman, Tomás Okafor",
        "Status: In progress",
        "",
        "Import the old tracker's issues."
      ].join("\n")
    )
    expect(cursorOf(batches.at(-1))).toStrictEqual({ ...holding, known: { ...holding.known, [ROW]: [CHANGED, HANDBOOK] }, through: POLLED })
    expect(asked(platform)).toEqual([
      `GET /v1/pages/${HANDBOOK}`,
      "POST /v1/search",
      `POST ${queryPath(ROADMAP_ROWS)}`,
      TRASH_SEARCH,
      `GET /v1/pages/${ROW}`,
      `GET ${markdownPath(ROW)}`,
      `GET /v1/users/${MAYA}`,
      `GET /v1/users/${PRIYA}`,
      `GET /v1/users/${TOMAS}`
    ])
  })

  test("reads a row that search shows and that was left to read, by its id, before what else is left to read", async () => {
    // An earlier read left to read the importer's row, found too new when asked for, and the checklist.
    const waiting: StreamCursor = {
      ...READ,
      known: { [HANDBOOK]: [EDITED, null], [RELEASE]: [EDITED, HANDBOOK] },
      sources: { [ROADMAP_ROWS]: { page: HANDBOOK, reading: null } },
      todo: [
        [CHECKLIST, RELEASE],
        [ROW, HANDBOOK]
      ]
    }
    const row = { ...rowReply(ROW, "Ship the importer", {}), last_edited_time: CHANGED }
    const platform = platformOn([
      HANDBOOK_PAGE,
      searchShowing(row),
      editedRowsAt(ROADMAP_ROWS, json(200, listReply([row]))),
      trashShowing(),
      get(`/v1/pages/${ROW}`, json(200, row)),
      markdownOf(ROW, "Import the old tracker's issues."),
      ...PEOPLE,
      pageAt(CHECKLIST, "Release checklist", underPage(RELEASE)),
      markdownOf(CHECKLIST, "Tag the build.")
    ])

    const batches = await pollAll(seamsOn(platform), waiting)

    expect(documents(batches)).toEqual([`page:${ROW}`, `page:${CHECKLIST}`])
    expect(cursorOf(batches.at(-1)).todo).toEqual([])
    expect(asked(platform).filter((request) => request.startsWith("GET /v1/pages/"))).toEqual([
      `GET /v1/pages/${HANDBOOK}`,
      `GET /v1/pages/${ROW}`,
      `GET ${markdownPath(ROW)}`,
      `GET /v1/pages/${CHECKLIST}`,
      `GET ${markdownPath(CHECKLIST)}`
    ])
  })

  test("reads once, from what search shows, a page the first read left too new to read, which leaves what is to read", async () => {
    const editedThen = "2026-10-10T09:54:00.000Z"
    const waiting: StreamCursor = {
      ...READ,
      known: { [HANDBOOK]: [EDITED, null], [RELEASE]: [EDITED, HANDBOOK] },
      todo: [[CHECKLIST, RELEASE]]
    }
    const platform = platformOn([
      HANDBOOK_PAGE,
      searchShowing(editedAt(CHECKLIST, "Release checklist", underPage(RELEASE), editedThen)),
      trashShowing(),
      markdownOf(CHECKLIST, "Tag the build."),
      ...PEOPLE
    ])
    // Edited again a minute before the poll's replies, the checklist is still too new.
    const stillNew = platformOn([
      HANDBOOK_PAGE,
      searchShowing(editedAt(CHECKLIST, "Release checklist", underPage(RELEASE), new Date(NOW - 60_000).toISOString())),
      trashShowing()
    ])

    const [batches, left] = [await pollAll(seamsOn(platform), waiting), await pollAll(seamsOn(stillNew), waiting)]

    expect(documents(batches)).toEqual([`page:${CHECKLIST}`])
    expect(cursorOf(batches.at(-1))).toStrictEqual({
      ...waiting,
      known: { ...waiting.known, [CHECKLIST]: [editedThen, RELEASE] },
      todo: [],
      through: POLLED
    })
    expect(asked(platform).filter((request) => request.includes(CHECKLIST))).toEqual([`GET ${markdownPath(CHECKLIST)}`])
    // Tried once in the poll, from what search showed: it is not asked for by its id from what is to read as well.
    expect(left).toStrictEqual([{ events: [], cursor: { ...waiting, through: POLLED }, failures: [] }])
    expect(asked(stillNew)).toEqual([`GET /v1/pages/${HANDBOOK}`, "POST /v1/search", TRASH_SEARCH])
  })

  test("ends as stream_gone, yielding nothing, when the chosen page answers 404", async () => {
    const platform = platformOn([notFound(`/v1/pages/${HANDBOOK}`, "page", HANDBOOK)])

    expect(await ended(seamsOn(platform))).toEqual({ batches: [], failure: "stream_gone" })
    expect(asked(platform)).toEqual([`GET /v1/pages/${HANDBOOK}`])
  })

  test("deletes every page the stream holds once Notion has the chosen page in the trash, and asks nothing more while it stays there", async () => {
    // The stream follows the roadmap in the handbook, and has the drafts still to read.
    const holding: StreamCursor = { ...FOLLOWING, todo: [[DRAFTS, RELEASE]] }
    const trashed = get(`/v1/pages/${HANDBOOK}`, json(200, inTrash(HANDBOOK, "Engineering handbook", AT_TOP, CHANGED)))
    const platform = platformOn([trashed, trashed])
    const seams = seamsOn(platform)

    const batches = await pollAll(seams, holding)
    const next = await pollAll(seams, cursorOf(batches.at(-1)))

    expect(
      batches.flatMap(({ events }) =>
        events.map(({ op, objectId, sourceVersion, occurredAt }) => [op, objectId, sourceVersion, occurredAt])
      )
    ).toEqual([
      ["tombstone", `page:${HANDBOOK}`, `${CHANGED}+trashed`, CHANGED],
      ...[RELEASE, CHECKLIST, ROW].map((id) => ["tombstone", `page:${id}`, `${EDITED}+trashed`, EDITED])
    ])
    expect(cursorOf(batches.at(-1))).toStrictEqual({ ...READ, known: {}, through: POLLED })
    expect(next).toStrictEqual([{ events: [], cursor: { ...READ, known: {}, through: POLLED }, failures: [] }])
    expect(asked(platform)).toEqual([`GET /v1/pages/${HANDBOOK}`, `GET /v1/pages/${HANDBOOK}`])
  })

  test("reads the chosen page from its own reply, once, whatever search shows of it, asking nothing of what lies above it", async () => {
    // Shared with the token in a toggle of a page it cannot see, and edited since the stream was read through.
    const ownReply = get(`/v1/pages/${HANDBOOK}`, json(200, editedAt(HANDBOOK, "Engineering handbook", underBlock(SHELF), CHANGED)))
    /** Notion's answers where search shows the chosen page as last edited at `shown`. */
    const answers = (shown: string): RecordedExchange[] => [
      ownReply,
      searchAt(
        json(
          200,
          listReply([
            editedAt(HANDBOOK, "Engineering handbook", underBlock(SHELF), shown),
            pageReply(RELEASE, "Release process", underPage(HANDBOOK))
          ])
        )
      ),
      trashShowing(),
      markdownOf(HANDBOOK, "What the team keeps, revised."),
      ...PEOPLE
    ]
    // Search's index shows the edit before, or the same edit.
    const platforms = [platformOn(answers(EDITED)), platformOn(answers(CHANGED))]

    for (const platform of platforms) {
      const batches = await pollAll(seamsOn(platform))

      expect(documents(batches)).toEqual([`page:${HANDBOOK}`])
      expect(cursorOf(batches.at(-1)).known[HANDBOOK]).toEqual([CHANGED, null])
      expect(asked(platform)).toEqual([
        `GET /v1/pages/${HANDBOOK}`,
        "POST /v1/search",
        TRASH_SEARCH,
        `GET ${markdownPath(HANDBOOK)}`,
        `GET /v1/users/${MAYA}`,
        `GET /v1/users/${PRIYA}`
      ])
    }
  })

  test("fails the chosen page when Notion's reply for it does not fit, and reads on from search", async () => {
    const { in_trash: _, ...untold } = pageReply(HANDBOOK, "Engineering handbook", AT_TOP)
    const platform = platformOn([
      get(`/v1/pages/${HANDBOOK}`, json(200, untold)),
      searchShowing(editedAt(RELEASE, "Release process", underPage(HANDBOOK), CHANGED)),
      trashShowing(),
      markdownOf(RELEASE, "Steps for a release."),
      ...PEOPLE
    ])

    const batches = await pollAll(seamsOn(platform))

    expect(batches.flatMap(({ failures }) => failures)).toEqual([
      { source: "notion", kind: "document", objectId: `page:${HANDBOOK}`, reason: "schema_drift" }
    ])
    expect(documents(batches)).toEqual([`page:${RELEASE}`])
    expect(cursorOf(batches.at(-1)).through).toBe(POLLED)
  })

  test("fails a page that search shows and that does not fit, under its id, and reads the others", async () => {
    const { in_trash: _, ...untold } = editedAt(DRAFTS, "Drafts", underPage(RELEASE), "2026-10-10T09:58:00.000Z")
    const platform = platformOn([
      HANDBOOK_PAGE,
      searchShowing(untold, editedAt(RELEASE, "Release process", underPage(HANDBOOK), CHANGED)),
      trashShowing(),
      markdownOf(RELEASE, "Steps for a release."),
      ...PEOPLE
    ])

    const batches = await pollAll(seamsOn(platform))

    expect(batches.flatMap(({ failures }) => failures)).toEqual([
      { source: "notion", kind: "document", objectId: `page:${DRAFTS}`, reason: "schema_drift" }
    ])
    expect(documents(batches)).toEqual([`page:${RELEASE}`])
  })

  test("reads no page that search shows last edited before the edit the stream read of it", async () => {
    // Search's index can lag: read now, today's text would be stored under the older version's name.
    const newer: StreamCursor = { ...READ, known: { ...READ.known, [RELEASE]: [CHANGED, HANDBOOK] } }
    const platform = platformOn([
      HANDBOOK_PAGE,
      searchShowing(editedAt(RELEASE, "Release process", underPage(HANDBOOK), "2026-10-10T09:56:00.000Z")),
      trashShowing()
    ])

    const batches = await pollAll(seamsOn(platform), newer)

    expect(batches).toStrictEqual([{ events: [], cursor: { ...newer, through: POLLED }, failures: [] }])
  })

  test("leaves a page edited 89,999 ms before the reply that showed it to the next poll, behind through, and reads one at 90,000 ms", async () => {
    // Search answers a minute after the clock's time, in a window that ends five minutes after it: only the date of the reply
    // that showed the page holds it back.
    const answeredAt = NOW + 60_000
    const pollWith = async (ms: number): Promise<{ platform: TestPlatform; batches: Batch[]; edited: string }> => {
      const edited = new Date(answeredAt - ms).toISOString()
      const shown = [editedAt(RELEASE, "Release process", underPage(HANDBOOK), edited), pageReply(HANDBOOK, "Engineering handbook", AT_TOP)]
      const platform = platformOn([
        HANDBOOK_PAGE,
        searchAt(json(200, listReply(shown), { date: new Date(answeredAt).toUTCString() })),
        trashShowing(),
        markdownOf(RELEASE, "Steps for a release."),
        ...PEOPLE
      ])
      return { platform, batches: await pollAll(seamsOn(platform), READ, new Date(NOW + 300_000).toISOString()), edited }
    }

    const [early, due] = [await pollWith(89_999), await pollWith(90_000)]

    expect(documents(early.batches)).toEqual([])
    // Through stays before the edit, so that the next poll's search shows it again; nothing asks for it before then.
    expect(cursorOf(early.batches.at(-1))).toStrictEqual({ ...READ, through: POLLED })
    expect(Date.parse(POLLED)).toBeLessThan(Date.parse(early.edited))
    expect(asked(early.platform)).toEqual([`GET /v1/pages/${HANDBOOK}`, "POST /v1/search", TRASH_SEARCH])
    expect(documents(due.batches)).toEqual([`page:${RELEASE}`])
    expect(cursorOf(due.batches.at(-1)).known[RELEASE]).toEqual([due.edited, HANDBOOK])
  })

  test("stores nothing and throws nothing on a clock set back before through, which stays where it was", async () => {
    const platform = platformOn([
      HANDBOOK_PAGE,
      searchShowing(editedAt(RELEASE, "Release process", underPage(HANDBOOK), CHANGED)),
      trashShowing()
    ])

    const batches = await pollAll(seamsOn(platform), READ, "2026-10-10T09:30:00.000Z")

    expect(batches).toStrictEqual([{ events: [], cursor: READ, failures: [] }])
  })

  test("never moves through back, where the poll's first reply comes less than 90 seconds after it", async () => {
    const ahead: StreamCursor = { ...READ, through: "2026-10-10T09:59:00.000Z" }
    const platform = platformOn([HANDBOOK_PAGE, searchShowing(), trashShowing()])

    const batches = await pollAll(seamsOn(platform), ahead)

    expect(cursorOf(batches.at(-1)).through).toBe("2026-10-10T09:59:00.000Z")
  })

  test("refuses a cursor whose first read has not ended, and asks Notion nothing", async () => {
    const platform = platformOn([])

    const { batches, failure } = await ended(seamsOn(platform), readStreamCursor(null, HANDBOOK))

    expect(failure).toEqual(new Error("through = null: a stream is not polled before its first read is through"))
    expect(batches).toEqual([])
    expect(platform.http.requests).toEqual([])
  })

  test("yields as its last a batch whose last result takes it to 20 requests, asking for no pause", async () => {
    // The chosen page, search, the trash, fifteen new notes and the two people the first note read names: twenty requests.
    const notes = Array.from({ length: 15 }, (_, place) => editedAt(noteId(place), `Note ${place}`, underPage(HANDBOOK), CHANGED))
    const platform = platformOn([
      HANDBOOK_PAGE,
      searchShowing(...notes),
      trashShowing(),
      ...notes.map((_, place) => markdownOf(noteId(place), `Note ${place}.`)),
      ...PEOPLE
    ])

    const batches = await pollAll(seamsOn(platform))

    expect(platform.http.requests).toHaveLength(20)
    expect(batches).toHaveLength(1)
    expect(batches[0]).not.toHaveProperty("resumeAt")
    expect(cursorOf(batches[0]).through).toBe(POLLED)
  })

  test("ends, stopped after any batch and polled again from that batch's cursor, with the events and the cursor of one whole poll", async () => {
    // Twenty-four notes new in the handbook, a second apart and shown newest first, an appendix the first note shows and search
    // does not, and the release process in the trash: two batches, its deletion first, and the appendix last, from what is to read.
    const notes = Array.from({ length: 24 }, (_, place) =>
      editedAt(
        noteId(place),
        `Note ${place}`,
        underPage(HANDBOOK),
        new Date(Date.parse("2026-10-10T09:56:00.000Z") + place * 1_000).toISOString()
      )
    )
    const polled = (): RecordedExchange[] => [
      HANDBOOK_PAGE,
      searchShowing(...notes.toReversed()),
      trashShowing(inTrash(RELEASE, "Release process", underPage(HANDBOOK), CHANGED)),
      ...PEOPLE
    ]
    const pages = [
      markdownOf(noteId(0), subpage(APPENDIX, "Appendix")),
      ...notes.slice(1).map((_, place) => markdownOf(noteId(place + 1), `Note ${place + 1}.`)),
      pageAt(APPENDIX, "Appendix", underPage(noteId(0))),
      markdownOf(APPENDIX, "Read at the end.")
    ]
    const wholePlatform = platformOn([...polled(), ...pages])

    const whole = await pollAll(seamsOn(wholePlatform))

    expect(whole).toHaveLength(2)
    // Twenty requests from the clock's moment, two a second.
    expect(whole.map(({ resumeAt }) => resumeAt)).toEqual(["2026-10-10T10:00:10.000Z", undefined])
    expect(documents(whole)).toEqual([
      `page:${RELEASE}`,
      `page:${CHECKLIST}`,
      ...notes.map((_, place) => `page:${noteId(place)}`),
      `page:${APPENDIX}`
    ])
    expect(whole[0]?.events[0]).toMatchObject({ objectId: `page:${RELEASE}`, op: "tombstone" })
    for (let stopAfter = 1; stopAfter < whole.length; stopAfter++) {
      // The poll taken up asks for the chosen page, search, the trash and the people again.
      const platform = platformOn([...polled(), ...polled(), ...pages])
      const seams = seamsOn(platform)
      const stopped = await firstBatches(pollStream(seams, HANDBOOK, READ, { end: END }, NEVER), stopAfter)

      const resumed = await pollAll(seams, cursorOf(stopped.at(-1)))

      expect([...stopped, ...resumed].flatMap(({ events }) => events)).toEqual(whole.flatMap(({ events }) => events))
      expect(resumed.at(-1)?.cursor).toStrictEqual(whole.at(-1)?.cursor)
      expect(platform.http.requests.every(({ method, url }) => readOf(method, new URL(url).pathname) !== null)).toBe(true)
    }
  })
})

describe("the databases and the trash in a poll of a Notion stream", () => {
  test("finds nothing after a first read of a page with a database, asking the chosen page, search, its query and the trash", async () => {
    const row = rowReply(ROW, "Ship the importer", {})
    const reading = platformOn([
      HANDBOOK_PAGE,
      markdownOf(HANDBOOK, databaseTag(ROADMAP, ROADMAP_ROWS, "Roadmap")),
      ...PEOPLE,
      roadmapIn(underPage(HANDBOOK)),
      queryAt(ROADMAP_ROWS, json(200, listReply([row]))),
      get(`/v1/pages/${ROW}`, json(200, row)),
      markdownOf(ROW, "Import the old tracker's issues.")
    ])
    const read: Batch[] = []
    for await (const batch of firstRead(seamsOn(reading), HANDBOOK, readStreamCursor(null, HANDBOOK), { end: THROUGH }, NEVER)) {
      read.push(batch)
    }
    const cursor = cursorOf(read.at(-1))
    const platform = platformOn([HANDBOOK_PAGE, searchShowing(), editedRowsAt(ROADMAP_ROWS, json(200, listReply([row]))), trashShowing()])

    const batches = await pollAll(seamsOn(platform), cursor)

    expect(cursor.sources).toEqual({ [ROADMAP_ROWS]: { page: HANDBOOK, reading: null } })
    expect(batches).toStrictEqual([{ events: [], cursor: { ...cursor, through: POLLED }, failures: [] }])
    expect(asked(platform)).toEqual([`GET /v1/pages/${HANDBOOK}`, "POST /v1/search", `POST ${queryPath(ROADMAP_ROWS)}`, TRASH_SEARCH])
  })

  test("reads a row its database's query shows edited since through, by its id, and asks the query no further than search", async () => {
    const holding: StreamCursor = { ...FOLLOWING, known: { ...FOLLOWING.known, [DASHBOARD]: [EDITED, HANDBOOK] } }
    const platform = platformOn([
      HANDBOOK_PAGE,
      searchShowing(),
      // More rows follow, but the dashboard's was last edited ten minutes and more before through.
      editedRowsAt(
        ROADMAP_ROWS,
        json(200, listReply([rowAt(ROW, "Ship the importer", CHANGED), rowAt(DASHBOARD, "Build the dashboard", EDITED)], SECOND_PAGE))
      ),
      trashShowing(),
      get(`/v1/pages/${ROW}`, json(200, rowAt(ROW, "Ship the importer", CHANGED))),
      markdownOf(ROW, "Import the old tracker's issues, and their comments."),
      ...PEOPLE
    ])

    const batches = await pollAll(seamsOn(platform), holding)

    expect(documents(batches)).toEqual([`page:${ROW}`])
    expect(textOf(batches, ROW)).toBe("Import the old tracker's issues, and their comments.")
    expect(cursorOf(batches.at(-1))).toStrictEqual({ ...holding, known: { ...holding.known, [ROW]: [CHANGED, HANDBOOK] }, through: POLLED })
    expect(asked(platform)).toEqual([
      `GET /v1/pages/${HANDBOOK}`,
      "POST /v1/search",
      `POST ${queryPath(ROADMAP_ROWS)}`,
      TRASH_SEARCH,
      `GET /v1/pages/${ROW}`,
      `GET ${markdownPath(ROW)}`,
      `GET /v1/users/${MAYA}`,
      `GET /v1/users/${PRIYA}`
    ])
  })

  test("asks the next page of a query and of the trash while its oldest result is 600,000 ms before through, not 600,001 ms", async () => {
    /** How many replies of the roadmap's query and of the trash a poll asks, where the first of each shows an edit `ms` before through. */
    const repliesWith = async (ms: number): Promise<number[]> => {
      // The stream read the dashboard's row as last edited then; the hiring plan and the budget lie outside the stream.
      const holding: StreamCursor = { ...FOLLOWING, known: { ...FOLLOWING.known, [DASHBOARD]: [beforeThrough(ms), HANDBOOK] } }
      const platform = platformOn([
        HANDBOOK_PAGE,
        searchAt(json(200, listReply([pageReply(HANDBOOK, "Engineering handbook", AT_TOP)])), { pageSize: 1 }),
        editedRowsAt(ROADMAP_ROWS, json(200, listReply([rowAt(DASHBOARD, "Build the dashboard", beforeThrough(ms))], SECOND_PAGE)), {
          pageSize: 1
        }),
        editedRowsAt(ROADMAP_ROWS, json(200, listReply([rowAt(ROW, "Ship the importer", EDITED)])), {
          pageSize: 1,
          startCursor: SECOND_PAGE
        }),
        searchAt(json(200, listReply([inTrash(HIRING, "Hiring plan", underPage(PLANNING), beforeThrough(ms))], SECOND_PAGE)), {
          trash: true,
          pageSize: 1
        }),
        searchAt(json(200, listReply([inTrash(BUDGET, "Budget", underPage(PLANNING), EDITED)])), {
          trash: true,
          pageSize: 1,
          startCursor: SECOND_PAGE
        })
      ])
      await pollAll({ ...seamsOn(platform), pageSize: 1 }, holding)
      const requests = asked(platform)
      return [`POST ${queryPath(ROADMAP_ROWS)}`, TRASH_SEARCH].map((list) => requests.filter((request) => request === list).length)
    }

    expect(await repliesWith(600_001)).toEqual([1, 1])
    expect(await repliesWith(600_000)).toEqual([2, 2])
  })

  test("follows no more a database whose query answers 404, ending the poll with its batch, and asks it nothing next time", async () => {
    const platform = platformOn([
      HANDBOOK_PAGE,
      searchShowing(),
      editedRowsAt(ROADMAP_ROWS, notFoundReply("data source", ROADMAP_ROWS)),
      trashShowing()
    ])
    const next = platformOn([HANDBOOK_PAGE, searchShowing(), trashShowing()])

    const batches = await pollAll(seamsOn(platform), FOLLOWING)
    const nextBatches = await pollAll(seamsOn(next), cursorOf(batches.at(-1)))

    // The row read of it stays held until the sweep's read by id hides it.
    const unfollowed: StreamCursor = { ...FOLLOWING, sources: {}, through: POLLED }
    expect(batches).toStrictEqual([{ events: [], cursor: unfollowed, failures: [] }])
    expect(nextBatches).toStrictEqual([{ events: [], cursor: unfollowed, failures: [] }])
    expect(asked(next)).toEqual([`GET /v1/pages/${HANDBOOK}`, "POST /v1/search", TRASH_SEARCH])
  })

  test("asks nothing of a database whose page moved out of the stream, and reads no row of it that search shows", async () => {
    // The release process, which holds the roadmap, moved to the planning page, and the exporter's row was added to the roadmap.
    const holding: StreamCursor = { ...READ, sources: { [ROADMAP_ROWS]: { page: RELEASE, reading: null } } }
    const exporter = rowAt(EXPORTER, "Ship the exporter", CHANGED)
    const platform = platformOn([
      HANDBOOK_PAGE,
      searchShowing(exporter, editedAt(RELEASE, "Release process", underPage(PLANNING), CHANGED)),
      // Were it asked, the roadmap's query would show the new row.
      editedRowsAt(ROADMAP_ROWS, json(200, listReply([exporter]))),
      trashShowing()
    ])

    const batches = await pollAll(seamsOn(platform), holding)

    expect(batches).toStrictEqual([
      { events: [], cursor: { ...READ, known: { [HANDBOOK]: [EDITED, null] }, through: POLLED }, failures: [] }
    ])
    expect(asked(platform)).toEqual([`GET /v1/pages/${HANDBOOK}`, "POST /v1/search", TRASH_SEARCH])
  })

  test("rejects a database's query cut short before ten minutes before through, and reads one whose rows reached past it", async () => {
    // Notion marks every page of a result it cut short, not only the last.
    const cut = platformOn([
      HANDBOOK_PAGE,
      searchShowing(),
      editedRowsAt(ROADMAP_ROWS, json(200, cappedReply([rowAt(EXPORTER, "Ship the exporter", CHANGED)])))
    ])
    const dashboard = rowAt(DASHBOARD, "Build the dashboard", "2026-10-10T09:56:00.000Z")
    const exporter = rowAt(EXPORTER, "Ship the exporter", CHANGED)
    // Notion may give fewer results than a page holds: the dashboard's row comes on the second.
    const reached = platformOn([
      HANDBOOK_PAGE,
      searchAt(json(200, listReply([pageReply(HANDBOOK, "Engineering handbook", AT_TOP)])), { pageSize: 2 }),
      editedRowsAt(ROADMAP_ROWS, json(200, cappedReply([exporter], SECOND_PAGE)), { pageSize: 2 }),
      editedRowsAt(ROADMAP_ROWS, json(200, cappedReply([dashboard, rowAt(ROW, "Ship the importer", EDITED)])), {
        pageSize: 2,
        startCursor: SECOND_PAGE
      }),
      searchAt(json(200, listReply([])), { trash: true, pageSize: 2 }),
      get(`/v1/pages/${DASHBOARD}`, json(200, dashboard)),
      markdownOf(DASHBOARD, "Charts of the release train."),
      ...PEOPLE,
      get(`/v1/pages/${EXPORTER}`, json(200, exporter)),
      markdownOf(EXPORTER, "Export issues to the new tracker.")
    ])

    expect(await ended(seamsOn(cut), FOLLOWING)).toEqual({ batches: [], failure: "schema_drift at request_status" })
    expect(documents(await pollAll({ ...seamsOn(reached), pageSize: 2 }, FOLLOWING))).toEqual([`page:${DASHBOARD}`, `page:${EXPORTER}`])
  })

  test("takes no row back that search shows moved out of the stream, though its old database's query still shows it", async () => {
    // The importer's row moved to the board, kept in the planning page, and the roadmap's query still shows it.
    const underBoard = { type: "data_source_id", data_source_id: dashed(BOARD_ROWS), database_id: dashed(BOARD) }
    const platform = platformOn([
      HANDBOOK_PAGE,
      searchShowing(editedAt(ROW, "Ship the importer", underBoard, CHANGED)),
      get(`/v1/data_sources/${BOARD_ROWS}`, json(200, dataSourceReply(BOARD_ROWS, BOARD, underPage(PLANNING)))),
      editedRowsAt(ROADMAP_ROWS, json(200, listReply([rowAt(ROW, "Ship the importer", CHANGED)]))),
      trashShowing()
    ])

    const batches = await pollAll(seamsOn(platform), FOLLOWING)

    expect(batches).toStrictEqual([{ events: [], cursor: { ...FOLLOWING, known: READ.known, through: POLLED }, failures: [] }])
    expect(asked(platform)).toEqual([
      `GET /v1/pages/${HANDBOOK}`,
      "POST /v1/search",
      `GET /v1/data_sources/${BOARD_ROWS}`,
      `POST ${queryPath(ROADMAP_ROWS)}`,
      TRASH_SEARCH
    ])
  })

  test("reads a row edited since through whichever of search and its database's query shows that edit, the other lagging", async () => {
    /** A poll in which search shows the importer's row last edited at `searched`, and the roadmap's query at `queried`. */
    const pollShowing = async (searched: string, queried: string): Promise<Batch[]> => {
      const platform = platformOn([
        HANDBOOK_PAGE,
        searchShowing(rowAt(ROW, "Ship the importer", searched)),
        editedRowsAt(ROADMAP_ROWS, json(200, listReply([rowAt(ROW, "Ship the importer", queried)]))),
        trashShowing(),
        get(`/v1/pages/${ROW}`, json(200, rowAt(ROW, "Ship the importer", CHANGED))),
        markdownOf(ROW, "Import the old tracker's issues, and their comments."),
        ...PEOPLE
      ])
      return pollAll(seamsOn(platform), FOLLOWING)
    }

    // Each list shows the row once as the stream read it, and once as edited since.
    for (const [searched, queried] of [
      [EDITED, CHANGED],
      [CHANGED, EDITED]
    ] as const) {
      const batches = await pollShowing(searched, queried)

      expect(documents(batches)).toEqual([`page:${ROW}`])
      expect(cursorOf(batches.at(-1)).known[ROW]).toEqual([CHANGED, HANDBOOK])
    }
  })

  test("deletes a page it read that the trash shows, named after its last edit, with each page it holds under it, named after the edit read", async () => {
    const platform = platformOn([
      HANDBOOK_PAGE,
      searchShowing(),
      trashShowing(inTrash(RELEASE, "Release process", underPage(HANDBOOK), CHANGED))
    ])

    const batches = await pollAll(seamsOn(platform))

    // The checklist held under it went to the trash with it, which its own last edit may not show.
    const deletion = {
      source: "notion",
      kind: "document",
      op: "tombstone",
      via: "poll",
      actorRef: null,
      visibility: "private",
      payload: null
    }
    expect(batches).toStrictEqual([
      {
        events: [
          { ...deletion, objectId: `page:${RELEASE}`, sourceVersion: `${CHANGED}+trashed`, occurredAt: CHANGED },
          { ...deletion, objectId: `page:${CHECKLIST}`, sourceVersion: `${EDITED}+trashed`, occurredAt: EDITED }
        ],
        cursor: { ...READ, known: { [HANDBOOK]: [EDITED, null] }, through: POLLED },
        failures: []
      }
    ])
    expect(asked(platform)).toEqual([`GET /v1/pages/${HANDBOOK}`, "POST /v1/search", TRASH_SEARCH])
  })

  test("reads nothing under a page the trash shows, neither what the stream held nor a page or a row new there, and follows its databases no more", async () => {
    // The release process holds the roadmap; search shows the checklist edited and drafts new in it, and the query a row new.
    const holding: StreamCursor = {
      ...READ,
      known: { ...READ.known, [ROW]: [EDITED, RELEASE] },
      sources: { [ROADMAP_ROWS]: { page: RELEASE, reading: null } }
    }
    const platform = platformOn([
      HANDBOOK_PAGE,
      searchShowing(
        editedAt(DRAFTS, "Drafts", underPage(CHECKLIST), CHANGED),
        editedAt(CHECKLIST, "Release checklist", underPage(RELEASE), "2026-10-10T09:56:00.000Z")
      ),
      editedRowsAt(
        ROADMAP_ROWS,
        json(200, listReply([rowAt(EXPORTER, "Ship the exporter", CHANGED), rowAt(ROW, "Ship the importer", EDITED)]))
      ),
      trashShowing(inTrash(RELEASE, "Release process", underPage(HANDBOOK), CHANGED))
    ])

    const batches = await pollAll(seamsOn(platform), holding)

    expect(batches.flatMap(({ events }) => events.map(({ op, objectId }) => `${op} ${objectId}`))).toEqual(
      [RELEASE, CHECKLIST, ROW].map((id) => `tombstone page:${id}`)
    )
    expect(cursorOf(batches.at(-1))).toStrictEqual({ ...READ, known: { [HANDBOOK]: [EDITED, null] }, through: POLLED })
    expect(asked(platform)).toEqual([`GET /v1/pages/${HANDBOOK}`, "POST /v1/search", `POST ${queryPath(ROADMAP_ROWS)}`, TRASH_SEARCH])
  })

  test("takes a page the trash shows out of what is still to read, with the databases that lie in it", async () => {
    // The release process holds the roadmap, whose first read was under way; the importer's row, read and edited since, was left
    // to read. Both went to the trash.
    const holding: StreamCursor = {
      ...READ,
      known: { ...READ.known, [ROW]: [EDITED, RELEASE] },
      sources: { [ROADMAP_ROWS]: { page: RELEASE, reading: { next: SECOND_PAGE, from: null, newest: null } } },
      todo: [[ROW, RELEASE]]
    }
    const platform = platformOn([
      HANDBOOK_PAGE,
      searchShowing(),
      trashShowing(inTrash(RELEASE, "Release process", underPage(HANDBOOK), CHANGED), {
        ...rowAt(ROW, "Ship the importer", "2026-10-10T09:56:00.000Z"),
        in_trash: true
      })
    ])

    const batches = await pollAll(seamsOn(platform), holding)

    expect(objects(batches)).toEqual([`page:${RELEASE}`, `page:${ROW}`, `page:${CHECKLIST}`])
    expect(cursorOf(batches.at(-1))).toStrictEqual({ ...READ, known: { [HANDBOOK]: [EDITED, null] }, through: POLLED })
    expect(asked(platform)).toEqual([`GET /v1/pages/${HANDBOOK}`, "POST /v1/search", TRASH_SEARCH])
  })

  test("deletes once a page that two replies of the trash's list show", async () => {
    // A list that changes while it is read can show a page again on a later page of it.
    const trashed = inTrash(RELEASE, "Release process", underPage(HANDBOOK), CHANGED)
    const platform = platformOn([
      HANDBOOK_PAGE,
      searchAt(json(200, listReply([pageReply(HANDBOOK, "Engineering handbook", AT_TOP)])), { pageSize: 1 }),
      searchAt(json(200, listReply([trashed], SECOND_PAGE)), { trash: true, pageSize: 1 }),
      searchAt(json(200, listReply([trashed])), { trash: true, pageSize: 1, startCursor: SECOND_PAGE })
    ])

    expect(objects(await pollAll({ ...seamsOn(platform), pageSize: 1 }))).toEqual([`page:${RELEASE}`, `page:${CHECKLIST}`])
  })

  test("writes nothing for a page of the trash the stream never read", async () => {
    const platform = platformOn([
      HANDBOOK_PAGE,
      searchShowing(),
      trashShowing(inTrash(HIRING, "Hiring plan", underPage(PLANNING), CHANGED))
    ])

    expect(await pollAll(seamsOn(platform))).toStrictEqual([{ events: [], cursor: { ...READ, through: POLLED }, failures: [] }])
  })

  test("writes nothing for a page of the trash the stream had still to read and never stored", async () => {
    // Found too new by the first read, the drafts went to the trash before a read stored them.
    const waiting: StreamCursor = { ...READ, todo: [[DRAFTS, RELEASE]] }
    const trashed = inTrash(DRAFTS, "Drafts", underPage(RELEASE), CHANGED)
    const platform = platformOn([HANDBOOK_PAGE, searchShowing(), trashShowing(trashed), get(`/v1/pages/${DRAFTS}`, json(200, trashed))])

    const batches = await pollAll(seamsOn(platform), waiting)

    expect(objects(batches)).toEqual([])
    expect(cursorOf(batches.at(-1))).toStrictEqual({ ...READ, through: POLLED })
  })

  test("reads nothing of a page the trash shows, though search shows it edited before it went there", async () => {
    // Search's index lags: it shows the release process edited, and the trash shows it put there a minute after.
    const platform = platformOn([
      HANDBOOK_PAGE,
      searchShowing(editedAt(RELEASE, "Release process", underPage(HANDBOOK), "2026-10-10T09:56:00.000Z")),
      trashShowing(inTrash(RELEASE, "Release process", underPage(HANDBOOK), CHANGED))
    ])

    const batches = await pollAll(seamsOn(platform))

    expect(batches.flatMap(({ events }) => events.map(({ op, objectId }) => `${op} ${objectId}`))).toEqual([
      `tombstone page:${RELEASE}`,
      `tombstone page:${CHECKLIST}`
    ])
    expect(asked(platform)).toEqual([`GET /v1/pages/${HANDBOOK}`, "POST /v1/search", TRASH_SEARCH])
  })

  test("deletes nothing the trash's list shows out of the trash, taken back out after search's index saw it there", async () => {
    const platform = platformOn([
      HANDBOOK_PAGE,
      searchShowing(),
      trashShowing(editedAt(RELEASE, "Release process", underPage(HANDBOOK), CHANGED))
    ])

    expect(await pollAll(seamsOn(platform))).toStrictEqual([{ events: [], cursor: { ...READ, through: POLLED }, failures: [] }])
  })

  test("deletes a page put in the trash at the window's end, and leaves to a later poll one put there 1 ms after it", async () => {
    const end = "2026-10-10T09:58:00.000Z"
    /** A poll in a window that ends at `end`, of a trash that holds the release process since `time`. */
    const pollTrashedAt = async (time: string): Promise<Batch[]> => {
      const trashed = inTrash(RELEASE, "Release process", underPage(HANDBOOK), time)
      return pollAll(seamsOn(platformOn([HANDBOOK_PAGE, searchShowing(), trashShowing(trashed)])), READ, end)
    }

    const [atEnd, after] = [await pollTrashedAt(end), await pollTrashedAt("2026-10-10T09:58:00.001Z")]

    expect(objects(atEnd)).toEqual([`page:${RELEASE}`, `page:${CHECKLIST}`])
    // Read through to the window's end alone, the next poll lists the trash back past the page again.
    expect(after).toStrictEqual([{ events: [], cursor: { ...READ, through: end }, failures: [] }])
  })

  test("deletes every page the stream holds where the trash shows the chosen page put there since its own reply, and reads nothing", async () => {
    // Search shows the rollback steps new in the handbook, and the roadmap's query a row new in it.
    const platform = platformOn([
      HANDBOOK_PAGE,
      searchShowing(editedAt(ROLLBACK, "Rollback steps", underPage(HANDBOOK), CHANGED)),
      editedRowsAt(
        ROADMAP_ROWS,
        json(200, listReply([rowAt(EXPORTER, "Ship the exporter", CHANGED), rowAt(ROW, "Ship the importer", EDITED)]))
      ),
      trashShowing(inTrash(HANDBOOK, "Engineering handbook", AT_TOP, CHANGED))
    ])

    const batches = await pollAll(seamsOn(platform), FOLLOWING)

    expect(batches.flatMap(({ events }) => events.map(({ op, objectId, sourceVersion }) => `${op} ${objectId} ${sourceVersion}`))).toEqual([
      `tombstone page:${HANDBOOK} ${CHANGED}+trashed`,
      ...[RELEASE, CHECKLIST, ROW].map((id) => `tombstone page:${id} ${EDITED}+trashed`)
    ])
    expect(cursorOf(batches.at(-1))).toStrictEqual({ ...READ, known: {}, through: POLLED })
    expect(asked(platform)).toEqual([`GET /v1/pages/${HANDBOOK}`, "POST /v1/search", `POST ${queryPath(ROADMAP_ROWS)}`, TRASH_SEARCH])
  })

  test("rejects a list of the trash cut short before ten minutes before through, and takes one that reached past it", async () => {
    const cut = platformOn([
      HANDBOOK_PAGE,
      searchShowing(),
      searchAt(json(200, cappedReply([inTrash(HIRING, "Hiring plan", underPage(PLANNING), CHANGED)])), { trash: true })
    ])
    // More of the trash follows, but the hiring plan went there ten minutes and more before through.
    const reached = platformOn([
      HANDBOOK_PAGE,
      searchAt(json(200, listReply([pageReply(HANDBOOK, "Engineering handbook", AT_TOP)])), { pageSize: 1 }),
      searchAt(json(200, cappedReply([inTrash(RELEASE, "Release process", underPage(HANDBOOK), CHANGED)], SECOND_PAGE)), {
        trash: true,
        pageSize: 1
      }),
      searchAt(json(200, cappedReply([inTrash(HIRING, "Hiring plan", underPage(PLANNING), beforeThrough(600_001))], THIRD_PAGE)), {
        trash: true,
        pageSize: 1,
        startCursor: SECOND_PAGE
      })
    ])

    expect(await ended(seamsOn(cut))).toEqual({ batches: [], failure: "schema_drift at request_status" })
    expect(objects(await pollAll({ ...seamsOn(reached), pageSize: 1 }))).toEqual([`page:${RELEASE}`, `page:${CHECKLIST}`])
  })
})

describe("the pages a poll's results show in a Notion stream", () => {
  test("takes the chosen page whatever lies above it, and never drops it", () => {
    // At the top of the workspace it lies in no page; shared with the token under a page of another tree, it lies in that one.
    for (const above of [null, PLANNING, "too_deep" as const]) {
      expect(pagesOfStream(HANDBOOK, READ.known, [{ id: HANDBOOK, above }])).toEqual({ taken: [HANDBOOK], dropped: [] })
    }
  })

  test("gives the same answer whatever the order of its results", () => {
    // The drafts are new in the release process, the notes new in them; the checklist and the agenda moved to the planning page,
    // the steps and smoke tests still in the checklist, where rollback steps were written; the hiring plan lies in the planning page.
    const known: StreamCursor["known"] = {
      ...READ.known,
      [STEPS]: [EDITED, CHECKLIST],
      [SMOKE]: [EDITED, CHECKLIST],
      [AGENDA]: [EDITED, HANDBOOK]
    }
    const results = [
      { id: NOTES, above: DRAFTS },
      { id: DRAFTS, above: RELEASE },
      { id: ROLLBACK, above: CHECKLIST },
      { id: CHECKLIST, above: PLANNING },
      { id: HIRING, above: PLANNING },
      { id: AGENDA, above: PLANNING },
      { id: RELEASE, above: HANDBOOK }
    ]
    const answer = { taken: [DRAFTS, NOTES, RELEASE].sort(), dropped: [AGENDA, CHECKLIST, SMOKE, STEPS].sort() }

    for (const order of orders(results)) expect(pagesOfStream(HANDBOOK, known, order)).toEqual(answer)
  })

  test("neither takes nor drops a page whose place could not be followed, nor a page that lies in it", () => {
    const results = [
      { id: RELEASE, above: "too_deep" as const },
      { id: DRAFTS, above: "too_deep" as const },
      { id: NOTES, above: DRAFTS }
    ]

    expect(pagesOfStream(HANDBOOK, READ.known, results)).toEqual({ taken: [], dropped: [] })
  })

  test("drops a page it held that lies in no page now, with every page it held under it, and takes no new page that lies in none", () => {
    // At the top of the workspace, or under a page, block or data source in the trash, a page lies in none.
    const known: StreamCursor["known"] = { ...READ.known, [STEPS]: [EDITED, CHECKLIST] }
    const results = [
      { id: RELEASE, above: null },
      { id: HIRING, above: null }
    ]

    expect(pagesOfStream(HANDBOOK, known, results)).toEqual({ taken: [], dropped: [CHECKLIST, RELEASE, STEPS].sort() })
  })

  test("does not take back a page it dropped, for a child of it listed after it or for lying in the stream again", () => {
    // The checklist moved to the planning page; its steps, which the stream read, and rollback steps new in it come after it.
    const known: StreamCursor["known"] = { ...READ.known, [STEPS]: [EDITED, CHECKLIST] }
    const results = [
      { id: CHECKLIST, above: PLANNING },
      { id: STEPS, above: CHECKLIST },
      { id: ROLLBACK, above: CHECKLIST }
    ]
    // The release process moved to the planning page, and its checklist, which the stream holds under it, to the handbook.
    const movedApart = [
      { id: RELEASE, above: PLANNING },
      { id: CHECKLIST, above: HANDBOOK }
    ]

    expect(pagesOfStream(HANDBOOK, known, results)).toEqual({ taken: [], dropped: [CHECKLIST, STEPS].sort() })
    expect(pagesOfStream(HANDBOOK, known, movedApart)).toEqual({ taken: [], dropped: [CHECKLIST, RELEASE, STEPS].sort() })
  })
})
