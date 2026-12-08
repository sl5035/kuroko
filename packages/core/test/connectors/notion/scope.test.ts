import { describe, expect, test } from "vitest"
import { pageSchema, type NotionPage, type Parent } from "../../../src/connectors/notion/schemas"
import { liesUnder, pageAbove, SCOPE_DEPTH, type Scope } from "../../../src/connectors/notion/scope"
import type { RecordedExchange, TestPlatform } from "../../../src/testing/index"
import {
  asked,
  blockReply,
  clientOf,
  dashed,
  dataSourceReply,
  errorReply,
  failureOf,
  get,
  HANDBOOK,
  json,
  NEVER,
  ON_CALL,
  pageReply,
  platformOn,
  RELEASE,
  ROADMAP,
  ROADMAP_ROWS,
  ROW,
  ROW_PROPERTIES,
  rowReply,
  TOGGLE,
  underBlock,
  underPage,
  wordOf
} from "./support"

// The handbook is the chosen page, at the top of the workspace. In it lie the release process, a toggle holding the on-call
// rota, the roadmap's database and a list of columns; the planning page is another page at the top.

/** A list of columns in the handbook, and one of its columns: a page in a column lies in that block. */
const COLUMNS = "4c18d890c335416b87f75d1263f7fee5"
const COLUMN = "06e27404d4fa4d00892a18086c974092"
/** The release checklist, a page in the release process, and the hotfix steps in it: three levels under the handbook. */
const CHECKLIST = "9443ea521d41475dba69c70ddd30b39c"
const HOTFIX = "947db73abac94a5a923e2b8d1fe98d31"
/** Another page at the top of the workspace, and a page in it. */
const PLANNING = "1aa133dd28bd4aa6bd001c63aa5f6480"
const HIRING = "11c3ffb3da7b4abc9a800c8b22d68103"
/** The page at the foot of a made-up chain of blocks and pages. */
const DEEP = "5b1627b8d9e74b789e92683959713515"
/** A custom agent, whose pages of instructions and their blocks lie in the agent. */
const AGENT = "6e368c8bc5f54be081f34fa70b28de5c"
/** The parent of a page at the top of the workspace, as Notion writes it. */
const AT_TOP = { type: "workspace", workspace: true }

type Link = "block" | "page"

/** A page as a reply showed it, read by its schema. */
function page(reply: Record<string, unknown>): NotionPage {
  return pageSchema.parse(reply)
}

/** A read's scope on a platform, holding where the blocks and data sources of `placed` lie before anything is asked. */
function scopeOn(platform: TestPlatform, placed: [string, string | null | "trashed"][] = []): Scope {
  return { client: clientOf(platform), signal: NEVER, above: new Map(placed) }
}

/** A block as Notion answers for it by its id. */
function blockAt(id: string, parent: Record<string, unknown>, type?: "toggle" | "column_list" | "column"): RecordedExchange {
  return get(`/v1/blocks/${id}`, json(200, blockReply(id, parent, type)))
}

/** The roadmap's data source as Notion answers for it by its id, its database lying in `databaseParent`. */
function roadmapIn(databaseParent: Record<string, unknown>): RecordedExchange {
  return get(`/v1/data_sources/${ROADMAP_ROWS}`, json(200, dataSourceReply(ROADMAP_ROWS, ROADMAP, databaseParent)))
}

/** A page as Notion answers for it by its id. */
function pageAt(id: string, title: string, parent: Record<string, unknown>): RecordedExchange {
  return get(`/v1/pages/${id}`, json(200, pageReply(id, title, parent)))
}

/** What Notion answers for something deleted, or closed to the token: it does not tell which. */
function notFound(path: string, kind: "block" | "data source" | "page", id: string): RecordedExchange {
  const shared = "Make sure the relevant pages and databases are shared with your connection."
  return get(path, json(404, errorReply(404, "object_not_found", `Could not find ${kind} with ID: ${dashed(id)}. ${shared}`)))
}

/** The made-up id of a link of a chain, by its kind and its place counted from the page at the foot. */
function linkId(link: Link, place: number): string {
  return `${link === "block" ? "b10c" : "9a9e"}${place.toString(16).padStart(28, "0")}`
}

/**
 * A page at the foot of a chain of blocks and pages, the nearest first, whose last lies in the handbook; and Notion's answer
 * for each link by its id.
 */
function chainOf(links: readonly Link[]): { page: NotionPage; replies: RecordedExchange[] } {
  const parentAt = (place: number): Record<string, unknown> => {
    const link = links[place]
    if (link === undefined) return underPage(HANDBOOK)
    return link === "block" ? underBlock(linkId(link, place)) : underPage(linkId(link, place))
  }
  const replies = links.map((link, place) =>
    link === "block"
      ? blockAt(linkId(link, place), parentAt(place + 1))
      : pageAt(linkId(link, place), `Notes ${place}`, parentAt(place + 1))
  )
  return { page: page(pageReply(DEEP, "Deep notes", parentAt(0))), replies }
}

/** A chain's links, all of one kind. */
function linksOf(count: number, link: Link): Link[] {
  return Array.from({ length: count }, () => link)
}

/** The path of each request a chain's links answer, in their order. */
function pathsOf(replies: readonly RecordedExchange[]): string[] {
  return replies.map(({ request }) => `GET ${new URL(request.url).pathname}`)
}

describe("the page a Notion parent lies in", () => {
  test("is the page itself where the parent is a page, asked for nothing", async () => {
    const platform = platformOn([])
    const scope = scopeOn(platform)

    expect(await pageAbove(scope, { type: "page", id: RELEASE })).toBe(RELEASE)
    expect(asked(platform)).toEqual([])
    expect(scope.above.size).toBe(0)
  })

  test("follows a column and the list it lies in up to their page, asking for each block and keeping where it lies", async () => {
    const platform = platformOn([blockAt(COLUMN, underBlock(COLUMNS), "column"), blockAt(COLUMNS, underPage(HANDBOOK), "column_list")])
    const scope = scopeOn(platform)

    expect(await pageAbove(scope, { type: "block", id: COLUMN })).toBe(HANDBOOK)
    // Each id came dashed in a reply: it is asked for in the form Kuroko keeps.
    expect(asked(platform)).toEqual([`GET /v1/blocks/${COLUMN}`, `GET /v1/blocks/${COLUMNS}`])
    expect(scope.above).toEqual(
      new Map([
        [COLUMN, HANDBOOK],
        [COLUMNS, HANDBOOK]
      ])
    )
  })

  test("asks for a block once in a read, however many walks meet it", async () => {
    const platform = platformOn([blockAt(COLUMN, underBlock(COLUMNS), "column"), blockAt(COLUMNS, underPage(HANDBOOK), "column_list")])
    const scope = scopeOn(platform)

    // Two pages in one column, then one in the list of columns itself, which the first walk met on its way.
    const answers = [
      await pageAbove(scope, { type: "block", id: COLUMN }),
      await pageAbove(scope, { type: "block", id: COLUMN }),
      await pageAbove(scope, { type: "block", id: COLUMNS })
    ]

    expect(answers).toEqual([HANDBOOK, HANDBOOK, HANDBOOK])
    expect(asked(platform)).toEqual([`GET /v1/blocks/${COLUMN}`, `GET /v1/blocks/${COLUMNS}`])
  })

  test("follows a data source to the page its database lies in, through the block the database lies in where it does", async () => {
    const inPage = platformOn([roadmapIn(underPage(HANDBOOK))])
    const inToggle = platformOn([roadmapIn(underBlock(TOGGLE)), blockAt(TOGGLE, underPage(HANDBOOK))])
    const scope = scopeOn(inToggle)

    expect(await pageAbove(scopeOn(inPage), { type: "data_source", id: ROADMAP_ROWS })).toBe(HANDBOOK)
    expect(await pageAbove(scope, { type: "data_source", id: ROADMAP_ROWS })).toBe(HANDBOOK)
    expect([asked(inPage), asked(inToggle)]).toEqual([
      [`GET /v1/data_sources/${ROADMAP_ROWS}`],
      [`GET /v1/data_sources/${ROADMAP_ROWS}`, `GET /v1/blocks/${TOGGLE}`]
    ])
    expect(scope.above).toEqual(
      new Map([
        [ROADMAP_ROWS, HANDBOOK],
        [TOGGLE, HANDBOOK]
      ])
    )
  })

  test("asks nothing for a data source its caller placed before", async () => {
    const platform = platformOn([])

    // A stream knows the page each database it reads lies in.
    const above = await pageAbove(scopeOn(platform, [[ROADMAP_ROWS, HANDBOOK]]), { type: "data_source", id: ROADMAP_ROWS })

    expect(above).toBe(HANDBOOK)
    expect(asked(platform)).toEqual([])
  })

  test("lies in no page under the workspace or another kind of parent, nor where Notion finds no block or data source", async () => {
    const walks: { parent: Parent; replies: RecordedExchange[] }[] = [
      { parent: { type: "workspace" }, replies: [] },
      { parent: { type: "other" }, replies: [] },
      { parent: { type: "block", id: TOGGLE }, replies: [notFound(`/v1/blocks/${TOGGLE}`, "block", TOGGLE)] },
      {
        parent: { type: "data_source", id: ROADMAP_ROWS },
        replies: [notFound(`/v1/data_sources/${ROADMAP_ROWS}`, "data source", ROADMAP_ROWS)]
      },
      // A database at the top of the workspace.
      { parent: { type: "data_source", id: ROADMAP_ROWS }, replies: [roadmapIn(AT_TOP)] },
      // A list of columns on a page of an agent's instructions.
      { parent: { type: "block", id: COLUMNS }, replies: [blockAt(COLUMNS, { type: "agent_id", agent_id: dashed(AGENT) }, "column_list")] }
    ]

    const ends: unknown[] = []
    for (const { parent, replies } of walks) {
      const platform = platformOn(replies)
      const scope = scopeOn(platform)
      // Walked twice: what lies in no page is kept so too, and asked for once.
      ends.push([await pageAbove(scope, parent), await pageAbove(scope, parent), asked(platform).length, [...scope.above]])
    }

    expect(ends).toEqual([
      [null, null, 0, []],
      [null, null, 0, []],
      [null, null, 1, [[TOGGLE, null]]],
      [null, null, 1, [[ROADMAP_ROWS, null]]],
      [null, null, 1, [[ROADMAP_ROWS, null]]],
      [null, null, 1, [[COLUMNS, null]]]
    ])
  })

  test("is trashed for a block or a data source in the trash, and for every block under one", async () => {
    const platform = platformOn([
      blockAt(COLUMN, underBlock(COLUMNS), "column"),
      get(`/v1/blocks/${COLUMNS}`, json(200, { ...blockReply(COLUMNS, underPage(HANDBOOK), "column_list"), in_trash: true })),
      get(`/v1/data_sources/${ROADMAP_ROWS}`, json(200, { ...dataSourceReply(ROADMAP_ROWS, ROADMAP, underPage(HANDBOOK)), in_trash: true }))
    ])
    const scope = scopeOn(platform)

    const answers = [
      await pageAbove(scope, { type: "block", id: COLUMN }),
      await pageAbove(scope, { type: "data_source", id: ROADMAP_ROWS })
    ]

    expect(answers).toEqual(["trashed", "trashed"])
    expect(scope.above).toEqual(
      new Map([
        [COLUMN, "trashed"],
        [COLUMNS, "trashed"],
        [ROADMAP_ROWS, "trashed"]
      ])
    )
    expect(asked(platform)).toEqual([`GET /v1/blocks/${COLUMN}`, `GET /v1/blocks/${COLUMNS}`, `GET /v1/data_sources/${ROADMAP_ROWS}`])
  })

  test("follows a chain of 32 blocks to its page, and starts the next walk with requests of its own", async () => {
    const chain = chainOf(linksOf(32, "block"))
    const platform = platformOn([...chain.replies, blockAt(TOGGLE, underPage(HANDBOOK))])
    const scope = scopeOn(platform)

    expect(SCOPE_DEPTH).toBe(32)
    expect(await pageAbove(scope, chain.page.parent)).toBe(HANDBOOK)
    expect(await pageAbove(scope, { type: "block", id: TOGGLE })).toBe(HANDBOOK)
    expect(asked(platform)).toEqual([...pathsOf(chain.replies), `GET /v1/blocks/${TOGGLE}`])
    expect([scope.above.size, new Set(scope.above.values())]).toEqual([33, new Set([HANDBOOK])])
  })

  test("answers too_deep for a chain of 33 blocks without asking for the 33rd, and keeps none of them", async () => {
    const chain = chainOf(linksOf(33, "block"))
    const platform = platformOn(chain.replies)
    const scope = scopeOn(platform)

    expect(await pageAbove(scope, chain.page.parent)).toBe("too_deep")
    expect(asked(platform)).toEqual(pathsOf(chain.replies.slice(0, 32)))
    // Cut short, the walk learnt nothing of where the blocks on its way lie: none is kept.
    expect(scope.above.size).toBe(0)
  })

  test("counts requests, not links: a chain of 33 blocks whose last the read placed before is answered at the 32nd", async () => {
    const chain = chainOf(linksOf(33, "block"))
    const platform = platformOn(chain.replies)

    const above = await pageAbove(scopeOn(platform, [[linkId("block", 32), HANDBOOK]]), chain.page.parent)

    expect(above).toBe(HANDBOOK)
    expect(asked(platform)).toEqual(pathsOf(chain.replies.slice(0, 32)))
  })

  test("passes on the failure of a status it does not read, and rejects a block or a data source whose reply does not fit", async () => {
    const forbidden = json(403, errorReply(403, "restricted_resource", "Insufficient permissions for this endpoint."))
    const { in_trash: _, ...untold } = blockReply(TOGGLE, underPage(HANDBOOK))
    const walks: { parent: Parent; replies: RecordedExchange[] }[] = [
      { parent: { type: "block", id: TOGGLE }, replies: [get(`/v1/blocks/${TOGGLE}`, forbidden)] },
      { parent: { type: "block", id: TOGGLE }, replies: [get(`/v1/blocks/${TOGGLE}`, json(200, untold))] },
      { parent: { type: "data_source", id: ROADMAP_ROWS }, replies: [roadmapIn({ type: "page_id" })] }
    ]

    const words: unknown[] = []
    for (const { parent, replies } of walks) words.push(wordOf(await failureOf(pageAbove(scopeOn(platformOn(replies)), parent))))

    expect(words).toEqual(["forbidden", "schema_drift at in_trash", "schema_drift at database_parent"])
  })
})

describe("whether a Notion page lies under the chosen page", () => {
  test("holds the chosen page itself under it, asking for nothing", async () => {
    const platform = platformOn([])

    expect(await liesUnder(scopeOn(platform), page(pageReply(HANDBOOK, "Engineering handbook", AT_TOP)), HANDBOOK)).toBe(true)
    expect(asked(platform)).toEqual([])
  })

  test("asks for each page between a page and the chosen one, and for none above a page that lies in it", async () => {
    const platform = platformOn([
      pageAt(CHECKLIST, "Release checklist", underPage(RELEASE)),
      pageAt(RELEASE, "Release process", underPage(HANDBOOK))
    ])
    const scope = scopeOn(platform)

    const answers = [
      await liesUnder(scope, page(pageReply(RELEASE, "Release process", underPage(HANDBOOK))), HANDBOOK),
      await liesUnder(scope, page(pageReply(HOTFIX, "Hotfix steps", underPage(CHECKLIST))), HANDBOOK)
    ]

    expect(answers).toEqual([true, true])
    expect(asked(platform)).toEqual([`GET /v1/pages/${CHECKLIST}`, `GET /v1/pages/${RELEASE}`])
    // Only blocks and data sources are kept: a page is asked for again by the next walk that meets it.
    expect(scope.above.size).toBe(0)
  })

  test("holds a row of a database in the chosen page under it, asking once for its data source, or not where it is placed", async () => {
    const platform = platformOn([roadmapIn(underPage(HANDBOOK))])
    const placed = platformOn([])
    const row = page(rowReply(ROW, "Ship the release notes", ROW_PROPERTIES))

    expect(await liesUnder(scopeOn(platform), row, HANDBOOK)).toBe(true)
    expect(await liesUnder(scopeOn(placed, [[ROADMAP_ROWS, HANDBOOK]]), row, HANDBOOK)).toBe(true)
    expect([asked(platform), asked(placed)]).toEqual([[`GET /v1/data_sources/${ROADMAP_ROWS}`], []])
  })

  test("holds a page in a toggle of the chosen page under it after one request for the toggle", async () => {
    const platform = platformOn([blockAt(TOGGLE, underPage(HANDBOOK))])
    const scope = scopeOn(platform)

    expect(await liesUnder(scope, page(pageReply(ON_CALL, "On-call rota", underBlock(TOGGLE))), HANDBOOK)).toBe(true)
    expect(asked(platform)).toEqual([`GET /v1/blocks/${TOGGLE}`])
    expect(scope.above).toEqual(new Map([[TOGGLE, HANDBOOK]]))
  })

  test("does not hold a page under another page at the top of the workspace under the chosen one", async () => {
    const platform = platformOn([pageAt(PLANNING, "Planning", AT_TOP)])

    expect(await liesUnder(scopeOn(platform), page(pageReply(HIRING, "Hiring plan", underPage(PLANNING))), HANDBOOK)).toBe(false)
    expect(asked(platform)).toEqual([`GET /v1/pages/${PLANNING}`])
  })

  test("is trashed under a page or a block in the trash, and false under a page that Notion does not find", async () => {
    const hotfix = page(pageReply(HOTFIX, "Hotfix steps", underPage(CHECKLIST)))
    const inTrash = platformOn([
      get(`/v1/pages/${CHECKLIST}`, json(200, { ...pageReply(CHECKLIST, "Release checklist", underPage(RELEASE)), in_trash: true }))
    ])
    const gone = platformOn([notFound(`/v1/pages/${CHECKLIST}`, "page", CHECKLIST)])
    const toggleInTrash = platformOn([
      get(`/v1/blocks/${TOGGLE}`, json(200, { ...blockReply(TOGGLE, underPage(HANDBOOK)), in_trash: true }))
    ])

    const answers = [
      await liesUnder(scopeOn(inTrash), hotfix, HANDBOOK),
      await liesUnder(scopeOn(gone), hotfix, HANDBOOK),
      await liesUnder(scopeOn(toggleInTrash), page(pageReply(ON_CALL, "On-call rota", underBlock(TOGGLE))), HANDBOOK)
    ]

    expect(answers).toEqual(["trashed", false, "trashed"])
    // Nothing above the checklist is asked for.
    expect([asked(inTrash), asked(gone)]).toEqual([[`GET /v1/pages/${CHECKLIST}`], [`GET /v1/pages/${CHECKLIST}`]])
  })

  test("answers a walk its 32nd request ends, and too_deep where one would need a 33rd, counting blocks and pages together", async () => {
    // A page in a toggle of a page in a toggle, and so on: 16 blocks and 16 pages between the page and the handbook.
    const pairs = Array.from({ length: 16 }, (): Link[] => ["block", "page"]).flat()
    const fits = chainOf(pairs)
    const blockMore = chainOf([...pairs, "block"])
    const pageMore = chainOf([...pairs, "page"])

    const ends: unknown[] = []
    for (const chain of [fits, blockMore, pageMore]) {
      const platform = platformOn(chain.replies)
      ends.push([await liesUnder(scopeOn(platform), chain.page, HANDBOOK), asked(platform)])
    }

    expect(ends).toEqual([
      [true, pathsOf(fits.replies)],
      ["too_deep", pathsOf(blockMore.replies.slice(0, 32))],
      ["too_deep", pathsOf(pageMore.replies.slice(0, 32))]
    ])
  })

  test("rejects where the reply for a page above does not fit, and passes on the failure of a status it does not read", async () => {
    const checklist = pageReply(CHECKLIST, "Release checklist", underPage(RELEASE))
    const { parent: _, ...unplaced } = checklist
    const { url: __, ...unlinked } = checklist
    const hotfix = page(pageReply(HOTFIX, "Hotfix steps", underPage(CHECKLIST)))
    const replies = [
      get(`/v1/pages/${CHECKLIST}`, json(200, unplaced)),
      // A page above is read as every page is, whole, though the walk needs only where it lies and whether it is in the trash.
      get(`/v1/pages/${CHECKLIST}`, json(200, unlinked)),
      get(`/v1/pages/${CHECKLIST}`, json(500, errorReply(500, "internal_server_error", "Unexpected error occurred.")))
    ]

    const words: unknown[] = []
    for (const reply of replies) words.push(wordOf(await failureOf(liesUnder(scopeOn(platformOn([reply])), hotfix, HANDBOOK))))

    expect(words).toEqual(["schema_drift at parent", "schema_drift at url", "unavailable"])
  })
})
