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
  databaseTag,
  documents,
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
/** The chosen page as Notion answers for it, unchanged since the first read. */
const HANDBOOK_PAGE = pageAt(HANDBOOK, "Engineering handbook", AT_TOP)

/** A made-up page as Notion answers for it, last edited at `time`. */
function editedAt(id: string, title: string, parent: Record<string, unknown>, time: string): Record<string, unknown> {
  return { ...pageReply(id, title, parent), last_edited_time: time }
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
async function ended(seams: StreamSeams): Promise<{ batches: Batch[]; failure: unknown }> {
  const batches: Batch[] = []
  const failure = await failureOf(
    (async () => {
      for await (const batch of pollStream(seams, HANDBOOK, READ, { end: END }, NEVER)) batches.push(batch)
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
  test("finds nothing after a first read: one batch with no event, the chosen page and search alone asked, the map as it was", async () => {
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
    const platform = platformOn([HANDBOOK_PAGE, searchShowing(pageReply(RELEASE, "Release process", underPage(HANDBOOK)))])

    const batches = await pollAll(seamsOn(platform), cursor)

    expect(cursor.through).toBe(THROUGH)
    expect(batches).toStrictEqual([{ events: [], cursor: { ...cursor, through: POLLED }, failures: [] }])
    expect(asked(platform)).toEqual([`GET /v1/pages/${HANDBOOK}`, "POST /v1/search"])
  })

  test("reads a page edited since the stream was read through as its newer version, by the poll", async () => {
    const platform = platformOn([
      HANDBOOK_PAGE,
      searchShowing(editedAt(RELEASE, "Release process", underPage(HANDBOOK), CHANGED)),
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
      `GET ${markdownPath(RELEASE)}`,
      `GET /v1/users/${MAYA}`,
      `GET /v1/users/${PRIYA}`
    ])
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
        })
      ])
      await pollAll({ ...seamsOn(platform), pageSize: 2 })
      return asked(platform).filter((request) => request === "POST /v1/search").length
    }

    expect(SEARCH_OVERLAP_MS).toBe(600_000)
    expect(await searchesWith(600_001)).toBe(1)
    expect(await searchesWith(600_000)).toBe(2)
  })

  test("rejects a search that Notion cut short before it reached ten minutes before through, and reads one that reached past it", async () => {
    // Notion marks every page of a result it cut short, not only the last.
    const cut = platformOn([HANDBOOK_PAGE, searchAt(json(200, cappedReply([elsewhere(HIRING, CHANGED)])))])
    const reached = platformOn([
      HANDBOOK_PAGE,
      searchAt(json(200, cappedReply([editedAt(RELEASE, "Release process", underPage(HANDBOOK), CHANGED)], SECOND_PAGE)), { pageSize: 1 }),
      searchAt(json(200, cappedReply([elsewhere(HIRING, beforeThrough(600_001))])), { pageSize: 1, startCursor: SECOND_PAGE }),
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
      )
    ])

    const batches = await pollAll(seamsOn(platform), holding)

    expect(batches.flatMap(({ events }) => events)).toEqual([])
    expect(batches.flatMap(({ failures }) => failures)).toEqual([])
    expect(cursorOf(batches.at(-1))).toStrictEqual({ ...READ, known: { [HANDBOOK]: [EDITED, null] }, through: POLLED })
    expect(asked(platform)).toEqual([`GET /v1/pages/${HANDBOOK}`, "POST /v1/search"])
  })

  test("follows a database new in a page it reads, and reads that database's rows in the same poll", async () => {
    // The roadmap was made in the release process since the stream was read through.
    const platform = platformOn([
      HANDBOOK_PAGE,
      searchShowing(editedAt(RELEASE, "Release process", underPage(HANDBOOK), CHANGED)),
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
    expect(asked(platform).slice(5)).toEqual([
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
      markdownOf(ON_CALL, "Who answers the pager this week."),
      ...PEOPLE
    ])

    const batches = await pollAll(seamsOn(platform))

    expect(documents(batches)).toEqual([`page:${ON_CALL}`])
    expect(cursorOf(batches.at(-1)).known[ON_CALL]).toEqual([CHANGED, HANDBOOK])
    expect(asked(platform).slice(0, 4)).toEqual([
      `GET /v1/pages/${HANDBOOK}`,
      "POST /v1/search",
      `GET /v1/blocks/${TOGGLE}`,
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
      // Search shows a row with its title alone.
      searchShowing({ ...rowReply(ROW, "Ship the importer", {}), last_edited_time: CHANGED }),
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
      markdownOf(CHECKLIST, "Tag the build."),
      ...PEOPLE
    ])
    // Edited again a minute before the poll's replies, the checklist is still too new.
    const stillNew = platformOn([
      HANDBOOK_PAGE,
      searchShowing(editedAt(CHECKLIST, "Release checklist", underPage(RELEASE), new Date(NOW - 60_000).toISOString()))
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
    expect(asked(stillNew)).toEqual([`GET /v1/pages/${HANDBOOK}`, "POST /v1/search"])
  })

  test("ends as stream_gone, yielding nothing, when the chosen page answers 404", async () => {
    const platform = platformOn([notFound(`/v1/pages/${HANDBOOK}`, "page", HANDBOOK)])

    expect(await ended(seamsOn(platform))).toEqual({ batches: [], failure: "stream_gone" })
    expect(asked(platform)).toEqual([`GET /v1/pages/${HANDBOOK}`])
  })

  test("reads nothing of the chosen page while Notion has it in the trash", async () => {
    const trashed = { ...editedAt(HANDBOOK, "Engineering handbook", AT_TOP, CHANGED), in_trash: true }
    const platform = platformOn([get(`/v1/pages/${HANDBOOK}`, json(200, trashed)), searchShowing()])

    const batches = await pollAll(seamsOn(platform))

    expect(batches).toStrictEqual([{ events: [], cursor: { ...READ, through: POLLED }, failures: [] }])
    expect(asked(platform)).toEqual([`GET /v1/pages/${HANDBOOK}`, "POST /v1/search"])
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
      searchShowing(editedAt(RELEASE, "Release process", underPage(HANDBOOK), "2026-10-10T09:56:00.000Z"))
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
    expect(asked(early.platform)).toEqual([`GET /v1/pages/${HANDBOOK}`, "POST /v1/search"])
    expect(documents(due.batches)).toEqual([`page:${RELEASE}`])
    expect(cursorOf(due.batches.at(-1)).known[RELEASE]).toEqual([due.edited, HANDBOOK])
  })

  test("stores nothing and throws nothing on a clock set back before through, which stays where it was", async () => {
    const platform = platformOn([HANDBOOK_PAGE, searchShowing(editedAt(RELEASE, "Release process", underPage(HANDBOOK), CHANGED))])

    const batches = await pollAll(seamsOn(platform), READ, "2026-10-10T09:30:00.000Z")

    expect(batches).toStrictEqual([{ events: [], cursor: READ, failures: [] }])
  })

  test("never moves through back, where the poll's first reply comes less than 90 seconds after it", async () => {
    const ahead: StreamCursor = { ...READ, through: "2026-10-10T09:59:00.000Z" }
    const platform = platformOn([HANDBOOK_PAGE, searchShowing()])

    const batches = await pollAll(seamsOn(platform), ahead)

    expect(cursorOf(batches.at(-1)).through).toBe("2026-10-10T09:59:00.000Z")
  })

  test("reads on as the first read does from a cursor whose first read has not ended", async () => {
    const platform = platformOn([HANDBOOK_PAGE, markdownOf(HANDBOOK, "What the team keeps."), ...PEOPLE])

    const batches = await pollAll(seamsOn(platform), readStreamCursor(null, HANDBOOK))

    expect(documents(batches)).toEqual([`page:${HANDBOOK}`])
    expect(new Set(batches.flatMap(({ events }) => events.map(({ via }) => via)))).toEqual(new Set(["backfill"]))
    expect(cursorOf(batches.at(-1))).toMatchObject({ through: END, began: END })
  })

  test("yields as its last a batch whose last result takes it to 20 requests, asking for no pause", async () => {
    // The chosen page, search, sixteen new notes and the two people the first note read names: twenty requests.
    const notes = Array.from({ length: 16 }, (_, place) => editedAt(noteId(place), `Note ${place}`, underPage(HANDBOOK), CHANGED))
    const platform = platformOn([
      HANDBOOK_PAGE,
      searchShowing(...notes),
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
    // Twenty-four notes new in the handbook, edited a second apart and shown newest first, and an appendix that the first note
    // shows and search does not: a whole poll yields two batches, and reads the appendix last, from what is to read.
    const notes = Array.from({ length: 24 }, (_, place) =>
      editedAt(
        noteId(place),
        `Note ${place}`,
        underPage(HANDBOOK),
        new Date(Date.parse("2026-10-10T09:56:00.000Z") + place * 1_000).toISOString()
      )
    )
    const polled = (): RecordedExchange[] => [HANDBOOK_PAGE, searchShowing(...notes.toReversed()), ...PEOPLE]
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
    expect(documents(whole)).toEqual([...notes.map((_, place) => `page:${noteId(place)}`), `page:${APPENDIX}`])
    for (let stopAfter = 1; stopAfter < whole.length; stopAfter++) {
      // The poll taken up asks for the chosen page, search and the people again.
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
