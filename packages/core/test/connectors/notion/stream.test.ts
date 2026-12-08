import { describe, expect, test } from "vitest"
import type { Batch, Cursor } from "../../../src/connectors/contract"
import { readOf } from "../../../src/connectors/notion/client"
import { SCOPE_DEPTH } from "../../../src/connectors/notion/scope"
import {
  firstRead,
  PACE_MS,
  readStreamCursor,
  REQUESTS_PER_BATCH,
  streamCursorSchema,
  type StreamCursor,
  type StreamSeams
} from "../../../src/connectors/notion/stream"
import type { RecordedExchange, TestPlatform } from "../../../src/testing/index"
import {
  asked,
  AT_TOP,
  blockAt,
  blockReply,
  clientOf,
  dashed,
  failureOf,
  get,
  HANDBOOK,
  json,
  markdownOf,
  markdownPath,
  MAYA,
  NEVER,
  notFound,
  NOW,
  ON_CALL,
  pageAt,
  pageReply,
  personReply,
  platformOn,
  PRIYA,
  RELEASE,
  ROADMAP,
  ROADMAP_ROWS,
  TOGGLE,
  turns,
  underBlock,
  underPage,
  wordOf
} from "./support"

// The handbook is the chosen page, at the top of the workspace. Under it lie the release process, with the release checklist
// in it, the incident notes and, in a toggle, the on-call rota; the planning page is another page at the top.

const INCIDENTS = "63833ecf57e34a528640ba52c78a6c8d"
const CHECKLIST = "2bc27e3c45ec44419ce4fea73433dbbe"
/** The steps of a release, a page in the release process. */
const STEPS = "e10d4424d3b148d6ad1e455e878e30c2"
/** Another page at the top of the workspace, and a page in it. */
const PLANNING = "10c91a2594a540aea1d9dd5d00ecd0e2"
const HIRING = "8edae01df4d9419dbdf69a0671dc7915"
/** A page of links to other pages of the handbook, which lie elsewhere in it, and a glossary in it, which links to them too. */
const INDEX = "0ebeeef88d7e472886edfd9acf8009bb"
const GLOSSARY = "0bd38c2ed5254f9c9d7afcb730139b47"
/** A page under a chain of blocks. */
const DEEP = "fc8586ccb7ca420482234df2d1ca42b1"
/** A page whose Markdown shows a child tag that yields no id. */
const BROKEN = "8e52b40eed6843868d507d1a796bd72f"
/** A page Notion no longer answers for, or one in its trash. */
const RETIRED = "f79c94df89174589a0b051ff59213187"
/** A second toggle in the handbook. */
const SHELF = "266c4708301e45c899060c2885886ad9"
/** A page of drafts in the handbook, edited while a read goes on. */
const DRAFTS = "37785faf8cb149ca9a49da702fdbe984"

/** When the made-up pages were last edited: the name and the time of the version each is stored under. */
const EDITED = "2026-10-10T09:00:00.000Z"
/** Where the window of a read ends unless a test names another moment: where the tests' clock stands. */
const END = new Date(NOW).toISOString()
/** Later than every made-up page's last edit: an account that reads from then stores none of them. */
const SINCE = "2026-10-10T09:30:00.000Z"
/** The cursor of a stream nothing was read of yet. */
const START = readStreamCursor(null, HANDBOOK)
/** Who each made-up page names, as Notion answers for them: Maya made it and Priya last edited it. */
const PEOPLE: RecordedExchange[] = [
  get(`/v1/users/${MAYA}`, json(200, personReply(MAYA, "Maya Okafor", "maya.okafor@example.test"))),
  get(`/v1/users/${PRIYA}`, json(200, personReply(PRIYA, "Priya Raman", "priya.raman@example.test")))
]

/** A `<page>` tag as Notion writes it: the title on a line of its own, and the page's link ending in its id. */
function subpage(id: string, title: string): string {
  return `<page url="https://app.notion.com/p/${[...title.split(" "), id].join("-")}">\n${title}\n</page>`
}

/** Notion's answers for a made-up page and for its Markdown, which shows `children` after a line of its own text. */
function written(id: string, title: string, parent: Record<string, unknown>, ...children: Array<[string, string]>): RecordedExchange[] {
  const markdown = [`What the team keeps in ${title}.`, ...children.map(([child, name]) => subpage(child, name))].join("\n\n")
  return [pageAt(id, title, parent), markdownOf(id, markdown)]
}

/** Notion's answer for a made-up page by its id, changed where `changes` says. */
function pageWith(id: string, title: string, parent: Record<string, unknown>, changes: Record<string, unknown>): RecordedExchange {
  return get(`/v1/pages/${id}`, json(200, { ...pageReply(id, title, parent), ...changes }))
}

/** The made-up id of a note of the handbook, by its place in a long list of them. */
function noteId(place: number): string {
  return `d0c5${place.toString(16).padStart(28, "0")}`
}

/** A page under a chain of `depth` blocks whose last lies in the handbook, the nearest first; and Notion's answer for each. */
function underBlocks(id: string, title: string, depth: number): RecordedExchange[] {
  const blockId = (place: number): string => `b10c${place.toString(16).padStart(28, "0")}`
  const parentAt = (place: number): Record<string, unknown> => (place === depth ? underPage(HANDBOOK) : underBlock(blockId(place)))
  return [pageAt(id, title, parentAt(0)), ...Array.from({ length: depth }, (_, place) => blockAt(blockId(place), parentAt(place + 1)))]
}

/** What a stream's reads are handed on a platform, and the account's `since`. */
function seamsOn(platform: TestPlatform, since: string | null = null): StreamSeams {
  return { client: clientOf(platform), clock: platform.clock, since }
}

/** Every batch of a first read of the handbook's stream from `cursor`, in a window that ends at `end`. */
async function readAll(seams: StreamSeams, cursor: StreamCursor = START, end = END): Promise<Batch[]> {
  const batches: Batch[] = []
  for await (const batch of firstRead(seams, HANDBOOK, cursor, { end }, NEVER)) batches.push(batch)
  return batches
}

/** The batches of such a read until it ended, and what it ended as: a failure in a word, or undefined when it ended well. */
async function ended(seams: StreamSeams): Promise<{ batches: Batch[]; failure: unknown }> {
  const batches: Batch[] = []
  const failure = await failureOf(
    (async () => {
      for await (const batch of firstRead(seams, HANDBOOK, START, { end: END }, NEVER)) batches.push(batch)
    })()
  )
  return { batches, failure: wordOf(failure) }
}

/** The first `count` batches of a read, which is then left: a sync that stops after them. */
async function firstBatches(batches: AsyncIterable<Batch>, count: number): Promise<Batch[]> {
  const taken: Batch[] = []
  for await (const batch of batches) {
    taken.push(batch)
    if (taken.length === count) break
  }
  return taken
}

/** The batches of a read and how many requests had been made by the time each came. */
async function paced(platform: TestPlatform, seams: StreamSeams): Promise<{ batches: Batch[]; askedByThen: number[] }> {
  const batches: Batch[] = []
  const askedByThen: number[] = []
  for await (const batch of firstRead(seams, HANDBOOK, START, { end: END }, NEVER)) {
    batches.push(batch)
    askedByThen.push(platform.http.requests.length)
  }
  return { batches, askedByThen }
}

/** The cursor a batch was yielded with, read back as the stream's. */
function cursorOf(batch: Batch | undefined): StreamCursor {
  return streamCursorSchema.parse(batch?.cursor)
}

/** The objects the events of a read are of, in the order yielded. */
function objects(batches: readonly Batch[]): string[] {
  return batches.flatMap(({ events }) => events.map(({ objectId }) => objectId))
}

/** The pages a read stored, in the order stored. */
function documents(batches: readonly Batch[]): string[] {
  return batches.flatMap(({ events }) => events.filter(({ kind }) => kind === "document").map(({ objectId }) => objectId))
}

/** What a read stores of a made-up page, in order: the people its version names, then the page. */
function storedAs(id: string): string[] {
  return [`notion:user:${MAYA}`, `notion:user:${PRIYA}`, `page:${id}`]
}

describe("the first read of a Notion stream", () => {
  test("reads the chosen page, then each page under it in the order found, keeping each with the page it lies in", async () => {
    const platform = platformOn([
      ...written(HANDBOOK, "Engineering handbook", AT_TOP, [RELEASE, "Release process"], [INCIDENTS, "Incident notes"]),
      ...written(RELEASE, "Release process", underPage(HANDBOOK), [CHECKLIST, "Release checklist"]),
      ...written(INCIDENTS, "Incident notes", underPage(HANDBOOK)),
      ...written(CHECKLIST, "Release checklist", underPage(RELEASE)),
      ...PEOPLE
    ])

    const batches = await readAll(seamsOn(platform))

    // Ten requests make one batch, the read's last: each person is asked for once, with the first page that names them.
    expect(batches).toHaveLength(1)
    expect(objects(batches)).toEqual([HANDBOOK, RELEASE, INCIDENTS, CHECKLIST].flatMap(storedAs))
    expect(new Set(batches.flatMap(({ events }) => events.map(({ via }) => via)))).toEqual(new Set(["backfill"]))
    expect(batches[0]?.failures).toEqual([])
    expect(batches[0]).not.toHaveProperty("resumeAt")
    expect(batches[0]?.cursor).toStrictEqual({
      v: 1,
      known: {
        [HANDBOOK]: [EDITED, null],
        [RELEASE]: [EDITED, HANDBOOK],
        [INCIDENTS]: [EDITED, HANDBOOK],
        [CHECKLIST]: [EDITED, RELEASE]
      },
      sources: {},
      todo: [],
      through: END,
      began: END
    })
    expect(asked(platform)).toEqual([
      `GET /v1/pages/${HANDBOOK}`,
      `GET ${markdownPath(HANDBOOK)}`,
      `GET /v1/users/${MAYA}`,
      `GET /v1/users/${PRIYA}`,
      ...[RELEASE, INCIDENTS, CHECKLIST].flatMap((id) => [`GET /v1/pages/${id}`, `GET ${markdownPath(id)}`])
    ])
    expect(platform.http.requests.map(({ method, url }) => readOf(method, new URL(url).pathname))).toEqual([
      "page",
      "markdown",
      "user",
      "user",
      ...["page", "markdown", "page", "markdown", "page", "markdown"]
    ])
  })

  test("reads a page that lies in a toggle of the chosen page after one request for the toggle, and keeps it with the chosen page", async () => {
    const platform = platformOn([
      ...written(HANDBOOK, "Engineering handbook", AT_TOP, [ON_CALL, "On-call rota"]),
      ...written(ON_CALL, "On-call rota", underBlock(TOGGLE)),
      blockAt(TOGGLE, underPage(HANDBOOK)),
      ...PEOPLE
    ])

    const batches = await readAll(seamsOn(platform))

    expect(documents(batches)).toEqual([`page:${HANDBOOK}`, `page:${ON_CALL}`])
    expect(cursorOf(batches.at(-1)).known).toEqual({ [HANDBOOK]: [EDITED, null], [ON_CALL]: [EDITED, HANDBOOK] })
    expect(asked(platform).slice(4)).toEqual([`GET /v1/pages/${ON_CALL}`, `GET /v1/blocks/${TOGGLE}`, `GET ${markdownPath(ON_CALL)}`])
  })

  test("reads a page that shows a database without following the database: no data source is asked for, and no row", async () => {
    const database = `<database url="https://app.notion.com/p/${ROADMAP}" data-source-url="collection://${dashed(ROADMAP_ROWS)}" inline="true">`
    const platform = platformOn([
      pageAt(HANDBOOK, "Engineering handbook", AT_TOP),
      markdownOf(HANDBOOK, ["What the team keeps.", `${database}\nRoadmap\n</database>`].join("\n\n")),
      ...PEOPLE
    ])

    const batches = await readAll(seamsOn(platform))

    expect(documents(batches)).toEqual([`page:${HANDBOOK}`])
    expect(cursorOf(batches.at(-1))).toEqual({ ...START, known: { [HANDBOOK]: [EDITED, null] }, todo: [], through: END, began: END })
    expect(asked(platform)).toEqual([
      `GET /v1/pages/${HANDBOOK}`,
      `GET ${markdownPath(HANDBOOK)}`,
      `GET /v1/users/${MAYA}`,
      `GET /v1/users/${PRIYA}`
    ])
  })

  test("does not read a page whose tag a page shows where it lies in another tree, in no page, or under a block in the trash", async () => {
    // The handbook shows the hiring plan, which lies in the planning page, the planning page itself, at the top of the
    // workspace, and the on-call rota, whose toggle is in the trash.
    const platform = platformOn([
      ...written(HANDBOOK, "Engineering handbook", AT_TOP, [HIRING, "Hiring plan"], [PLANNING, "Planning"], [ON_CALL, "On-call rota"]),
      pageAt(HIRING, "Hiring plan", underPage(PLANNING)),
      pageAt(PLANNING, "Planning", AT_TOP),
      pageAt(ON_CALL, "On-call rota", underBlock(TOGGLE)),
      get(`/v1/blocks/${TOGGLE}`, json(200, { ...blockReply(TOGGLE, underPage(HANDBOOK)), in_trash: true })),
      ...PEOPLE
    ])

    const batches = await readAll(seamsOn(platform))

    expect(documents(batches)).toEqual([`page:${HANDBOOK}`])
    expect(batches.flatMap(({ failures }) => failures)).toEqual([])
    expect(cursorOf(batches.at(-1)).known).toEqual({ [HANDBOOK]: [EDITED, null] })
    expect(cursorOf(batches.at(-1)).todo).toEqual([])
    // No page's Markdown is asked for.
    expect(asked(platform).slice(4)).toEqual([
      `GET /v1/pages/${HIRING}`,
      `GET /v1/pages/${PLANNING}`,
      `GET /v1/pages/${ON_CALL}`,
      `GET /v1/blocks/${TOGGLE}`
    ])
  })

  test("reads the chosen page wherever it lies, asking nothing of what lies above it, and keeps it as lying in no page", async () => {
    // A page shared with the token under a page it cannot see.
    const platform = platformOn([...written(HANDBOOK, "Engineering handbook", underPage(PLANNING)), ...PEOPLE])

    const batches = await readAll(seamsOn(platform))

    expect(documents(batches)).toEqual([`page:${HANDBOOK}`])
    expect(cursorOf(batches.at(-1)).known).toEqual({ [HANDBOOK]: [EDITED, null] })
    expect(asked(platform)).toEqual([
      `GET /v1/pages/${HANDBOOK}`,
      `GET ${markdownPath(HANDBOOK)}`,
      `GET /v1/users/${MAYA}`,
      `GET /v1/users/${PRIYA}`
    ])
  })

  test("reads a page that a page shows but does not hold where it lies in a page the stream holds, once and under that page", async () => {
    // The index's tag for the release checklist is read before the release process, which holds the checklist, shows it; the
    // glossary, in the index, shows it again once it has been read.
    const platform = platformOn([
      ...written(HANDBOOK, "Engineering handbook", AT_TOP, [INDEX, "Index"], [RELEASE, "Release process"]),
      ...written(INDEX, "Index", underPage(HANDBOOK), [CHECKLIST, "Release checklist"], [GLOSSARY, "Glossary"]),
      ...written(RELEASE, "Release process", underPage(HANDBOOK), [CHECKLIST, "Release checklist"]),
      ...written(CHECKLIST, "Release checklist", underPage(RELEASE)),
      ...written(GLOSSARY, "Glossary", underPage(INDEX), [CHECKLIST, "Release checklist"]),
      ...PEOPLE
    ])

    const batches = await readAll(seamsOn(platform))

    expect(documents(batches)).toEqual([HANDBOOK, INDEX, RELEASE, CHECKLIST, GLOSSARY].map((id) => `page:${id}`))
    expect(cursorOf(batches.at(-1)).known[CHECKLIST]).toEqual([EDITED, RELEASE])
    expect(cursorOf(batches.at(-1)).todo).toEqual([])
    expect(asked(platform).filter((request) => request.includes(CHECKLIST))).toEqual([
      `GET /v1/pages/${CHECKLIST}`,
      `GET ${markdownPath(CHECKLIST)}`
    ])
  })

  test("drops a page shown before the page that holds it is read, and reads it once that page shows it", async () => {
    // The index shows the release checklist while the steps of a release, which hold it, are still to be read.
    const platform = platformOn([
      ...written(HANDBOOK, "Engineering handbook", AT_TOP, [INDEX, "Index"], [RELEASE, "Release process"]),
      ...written(INDEX, "Index", underPage(HANDBOOK), [CHECKLIST, "Release checklist"]),
      ...written(RELEASE, "Release process", underPage(HANDBOOK), [STEPS, "Release steps"]),
      pageAt(CHECKLIST, "Release checklist", underPage(STEPS)),
      ...written(STEPS, "Release steps", underPage(RELEASE), [CHECKLIST, "Release checklist"]),
      ...written(CHECKLIST, "Release checklist", underPage(STEPS)),
      ...PEOPLE
    ])

    const batches = await readAll(seamsOn(platform))

    expect(documents(batches)).toEqual([HANDBOOK, INDEX, RELEASE, STEPS, CHECKLIST].map((id) => `page:${id}`))
    expect(cursorOf(batches.at(-1)).known[CHECKLIST]).toEqual([EDITED, STEPS])
    expect(asked(platform).filter((request) => request.includes(CHECKLIST))).toEqual([
      `GET /v1/pages/${CHECKLIST}`,
      `GET /v1/pages/${CHECKLIST}`,
      `GET ${markdownPath(CHECKLIST)}`
    ])
  })

  test("reads a page whose blocks take 32 requests to follow, and fails one that would need a 33rd as scope_unread", async () => {
    const read = async (depth: number): Promise<{ platform: TestPlatform; batches: Batch[] }> => {
      const platform = platformOn([
        ...written(HANDBOOK, "Engineering handbook", AT_TOP, [DEEP, "Deep notes"]),
        ...underBlocks(DEEP, "Deep notes", depth),
        markdownOf(DEEP, "Kept deep in the handbook."),
        ...PEOPLE
      ])
      return { platform, batches: await readAll(seamsOn(platform)) }
    }

    const [answered, tooDeep] = [await read(SCOPE_DEPTH), await read(SCOPE_DEPTH + 1)]

    expect(documents(answered.batches)).toEqual([`page:${HANDBOOK}`, `page:${DEEP}`])
    expect(cursorOf(answered.batches.at(-1)).known[DEEP]).toEqual([EDITED, HANDBOOK])
    expect(documents(tooDeep.batches)).toEqual([`page:${HANDBOOK}`])
    expect(tooDeep.batches.flatMap(({ failures }) => failures)).toEqual([
      { source: "notion", kind: "document", objectId: `page:${DEEP}`, reason: "scope_unread" }
    ])
    expect(Object.keys(cursorOf(tooDeep.batches.at(-1)).known)).toEqual([HANDBOOK])
    expect(cursorOf(tooDeep.batches.at(-1)).todo).toEqual([])
    // The handbook's four requests, the page, and 32 blocks: the 33rd block and the page's Markdown are never asked for.
    expect(tooDeep.platform.http.requests).toHaveLength(4 + 1 + SCOPE_DEPTH)
  })

  test("ends as stream_gone, yielding nothing, when the chosen page answers 404", async () => {
    const platform = platformOn([notFound(`/v1/pages/${HANDBOOK}`, "page", HANDBOOK)])

    expect(await ended(seamsOn(platform))).toEqual({ batches: [], failure: "stream_gone" })
  })

  test("drops a page under the chosen one that answers 404, and reads on", async () => {
    const platform = platformOn([
      ...written(HANDBOOK, "Engineering handbook", AT_TOP, [RETIRED, "Retired runbook"], [RELEASE, "Release process"]),
      notFound(`/v1/pages/${RETIRED}`, "page", RETIRED),
      ...written(RELEASE, "Release process", underPage(HANDBOOK)),
      ...PEOPLE
    ])

    const batches = await readAll(seamsOn(platform))

    expect(documents(batches)).toEqual([`page:${HANDBOOK}`, `page:${RELEASE}`])
    expect(batches.flatMap(({ failures }) => failures)).toEqual([])
    expect(cursorOf(batches.at(-1)).known).toEqual({ [HANDBOOK]: [EDITED, null], [RELEASE]: [EDITED, HANDBOOK] })
    expect(cursorOf(batches.at(-1)).todo).toEqual([])
  })

  test("drops a page in the trash, and writes the deletion of one the stream knew, which leaves the map", async () => {
    const trashedAt = "2026-10-10T09:30:00.000Z"
    const trashed = pageWith(RETIRED, "Retired runbook", underPage(HANDBOOK), { in_trash: true, last_edited_time: trashedAt })
    const fromStart = platformOn([
      ...written(HANDBOOK, "Engineering handbook", AT_TOP, [RETIRED, "Retired runbook"], [RELEASE, "Release process"]),
      trashed,
      ...written(RELEASE, "Release process", underPage(HANDBOOK)),
      ...PEOPLE
    ])
    // A cursor that holds the runbook as read, and still has it to read.
    const knowing: StreamCursor = {
      v: 1,
      known: { [HANDBOOK]: [EDITED, null], [RETIRED]: [EDITED, HANDBOOK] },
      sources: {},
      todo: [[RETIRED, HANDBOOK]],
      through: null,
      began: END
    }
    const fromKnowing = platformOn([trashed])

    const [first, again] = [await readAll(seamsOn(fromStart)), await readAll(seamsOn(fromKnowing), knowing)]

    expect(documents(first)).toEqual([`page:${HANDBOOK}`, `page:${RELEASE}`])
    expect(first.flatMap(({ events }) => events).filter(({ op }) => op !== "upsert")).toEqual([])
    expect(Object.keys(cursorOf(first.at(-1)).known)).toEqual([HANDBOOK, RELEASE])
    expect(again.flatMap(({ events }) => events)).toEqual([
      {
        source: "notion",
        objectId: `page:${RETIRED}`,
        kind: "document",
        op: "tombstone",
        sourceVersion: `${trashedAt}+trashed`,
        via: "backfill",
        occurredAt: trashedAt,
        actorRef: null,
        visibility: "private",
        payload: null
      }
    ])
    expect(cursorOf(again.at(-1))).toEqual({ ...knowing, known: { [HANDBOOK]: [EDITED, null] }, todo: [], through: END })
    // Nothing is asked of a page in the trash but the page itself.
    expect(asked(fromKnowing)).toEqual([`GET /v1/pages/${RETIRED}`])
  })

  test("keeps a page edited 89,999 ms before its reply to read, tried once, and reads one edited 90,000 ms before it", async () => {
    const editedBefore = (ms: number): RecordedExchange[] => [
      ...written(HANDBOOK, "Engineering handbook", AT_TOP, [RELEASE, "Release process"]),
      ...written(RELEASE, "Release process", underPage(HANDBOOK), [CHECKLIST, "Release checklist"]),
      pageWith(CHECKLIST, "Release checklist", underPage(RELEASE), { last_edited_time: new Date(NOW - ms).toISOString() }),
      markdownOf(CHECKLIST, "Tag the build."),
      ...PEOPLE
    ]
    const [early, due] = [platformOn(editedBefore(89_999)), platformOn(editedBefore(90_000))]

    const [kept, read] = [await readAll(seamsOn(early)), await readAll(seamsOn(due))]

    // The read still ends, read through the moment it began: the page waits for the next read, with the page that showed it.
    expect(documents(kept)).toEqual([`page:${HANDBOOK}`, `page:${RELEASE}`])
    expect(kept.at(-1)?.cursor).toStrictEqual({
      v: 1,
      known: { [HANDBOOK]: [EDITED, null], [RELEASE]: [EDITED, HANDBOOK] },
      sources: {},
      todo: [[CHECKLIST, RELEASE]],
      through: END,
      began: END
    })
    expect(asked(early).slice(6)).toEqual([`GET /v1/pages/${CHECKLIST}`])
    expect(documents(read)).toEqual([HANDBOOK, RELEASE, CHECKLIST].map((id) => `page:${id}`))
    expect(cursorOf(read.at(-1)).known[CHECKLIST]).toEqual(["2026-10-10T09:58:30.000Z", RELEASE])
  })

  test("keeps the pages last edited 1 ms after the window's end to read, in the order found, and reads one last edited at it", async () => {
    // The replies for these pages come five minutes on, so that 90 seconds have passed by Notion's clock either way.
    const later = { date: new Date(NOW + 300_000).toUTCString() }
    const editedAt = (id: string, title: string, time: string): RecordedExchange =>
      get(`/v1/pages/${id}`, json(200, { ...pageReply(id, title, underPage(HANDBOOK)), last_edited_time: time }, later))
    const tooNew = "2026-10-10T10:00:00.001Z"
    const after = platformOn([
      ...written(HANDBOOK, "Engineering handbook", AT_TOP, [INCIDENTS, "Incident notes"], [RELEASE, "Release process"], [DRAFTS, "Drafts"]),
      editedAt(INCIDENTS, "Incident notes", tooNew),
      ...written(RELEASE, "Release process", underPage(HANDBOOK), [CHECKLIST, "Release checklist"]),
      editedAt(DRAFTS, "Drafts", tooNew),
      ...written(CHECKLIST, "Release checklist", underPage(RELEASE)),
      ...PEOPLE
    ])
    const at = platformOn([
      ...written(HANDBOOK, "Engineering handbook", AT_TOP, [RELEASE, "Release process"]),
      editedAt(RELEASE, "Release process", END),
      markdownOf(RELEASE, "Steps for a release."),
      ...PEOPLE
    ])

    const [kept, read] = [await readAll(seamsOn(after)), await readAll(seamsOn(at))]

    // Each is tried once and goes to the end of what is to read: the checklist, found after both, is read before the read ends.
    expect(documents(kept)).toEqual([HANDBOOK, RELEASE, CHECKLIST].map((id) => `page:${id}`))
    expect(cursorOf(kept.at(-1)).todo).toEqual([
      [INCIDENTS, HANDBOOK],
      [DRAFTS, HANDBOOK]
    ])
    expect(cursorOf(kept.at(-1)).through).toBe(END)
    expect(Object.keys(cursorOf(kept.at(-1)).known)).toEqual([HANDBOOK, RELEASE, CHECKLIST])
    expect(asked(after).filter((request) => /^GET \/v1\/pages\/[0-9a-f]{32}$/.test(request))).toEqual(
      [HANDBOOK, INCIDENTS, RELEASE, DRAFTS, CHECKLIST].map((id) => `GET /v1/pages/${id}`)
    )
    expect(documents(read)).toEqual([`page:${HANDBOOK}`, `page:${RELEASE}`])
  })

  test("fails a page whose child tag yields no id, reads its sibling, and moves on without keeping it", async () => {
    const platform = platformOn([
      ...written(HANDBOOK, "Engineering handbook", AT_TOP, [BROKEN, "Broken notes"], [RELEASE, "Release process"]),
      pageAt(BROKEN, "Broken notes", underPage(HANDBOOK)),
      markdownOf(BROKEN, `Notes, and under them:\n\n<page url="https://app.notion.com/p/no-id-here">\nNotes\n</page>`),
      ...written(RELEASE, "Release process", underPage(HANDBOOK)),
      ...PEOPLE
    ])

    const batches = await readAll(seamsOn(platform))

    expect(batches.flatMap(({ failures }) => failures)).toEqual([
      { source: "notion", kind: "document", objectId: `page:${BROKEN}`, reason: "child_without_id" }
    ])
    expect(documents(batches)).toEqual([`page:${HANDBOOK}`, `page:${RELEASE}`])
    expect(cursorOf(batches.at(-1)).known).toEqual({ [HANDBOOK]: [EDITED, null], [RELEASE]: [EDITED, HANDBOOK] })
    expect(cursorOf(batches.at(-1)).todo).toEqual([])
  })

  test("fails a page whose reply does not fit, or is of another page, and reads on", async () => {
    const { in_trash: _, ...untold } = pageReply(RELEASE, "Release process", underPage(HANDBOOK))
    const platform = platformOn([
      ...written(
        HANDBOOK,
        "Engineering handbook",
        AT_TOP,
        [RELEASE, "Release process"],
        [INCIDENTS, "Incident notes"],
        [CHECKLIST, "Checklist"]
      ),
      get(`/v1/pages/${RELEASE}`, json(200, untold)),
      get(`/v1/pages/${INCIDENTS}`, json(200, pageReply(CHECKLIST, "Checklist", underPage(HANDBOOK)))),
      ...written(CHECKLIST, "Checklist", underPage(HANDBOOK)),
      ...PEOPLE
    ])

    const batches = await readAll(seamsOn(platform))

    expect(batches.flatMap(({ failures }) => failures)).toEqual([
      { source: "notion", kind: "document", objectId: `page:${RELEASE}`, reason: "schema_drift" },
      { source: "notion", kind: "document", objectId: `page:${INCIDENTS}`, reason: "schema_drift" }
    ])
    expect(documents(batches)).toEqual([`page:${HANDBOOK}`, `page:${CHECKLIST}`])
    expect(Object.keys(cursorOf(batches.at(-1)).known)).toEqual([HANDBOOK, CHECKLIST])
  })

  test("stores nothing of a page last edited before the account's since, and reads what lies under it", async () => {
    const platform = platformOn([
      ...written(HANDBOOK, "Engineering handbook", AT_TOP, [RELEASE, "Release process"]),
      pageWith(RELEASE, "Release process", underPage(HANDBOOK), { last_edited_time: "2026-10-10T09:45:00.000Z" }),
      markdownOf(RELEASE, "Steps for a release."),
      ...PEOPLE
    ])

    const batches = await readAll(seamsOn(platform, SINCE))

    expect(objects(batches)).toEqual(storedAs(RELEASE))
    expect(cursorOf(batches.at(-1)).known).toEqual({ [HANDBOOK]: [EDITED, null], [RELEASE]: ["2026-10-10T09:45:00.000Z", HANDBOOK] })
    expect(asked(platform)).toEqual([
      `GET /v1/pages/${HANDBOOK}`,
      `GET ${markdownPath(HANDBOOK)}`,
      `GET /v1/pages/${RELEASE}`,
      `GET ${markdownPath(RELEASE)}`,
      `GET /v1/users/${MAYA}`,
      `GET /v1/users/${PRIYA}`
    ])
  })

  test("begins at the earlier of its window's end and the date of its first reply, and is read through that moment", async () => {
    // Only the chosen page's reply is dated as the case asks: the release process's, which comes after it, is not.
    const firstReplyAt = (date: string): RecordedExchange[] => [
      get(`/v1/pages/${HANDBOOK}`, json(200, pageReply(HANDBOOK, "Engineering handbook", AT_TOP), { date })),
      markdownOf(HANDBOOK, subpage(RELEASE, "Release process")),
      ...written(RELEASE, "Release process", underPage(HANDBOOK)),
      ...PEOPLE
    ]
    const [early, late] = [platformOn(firstReplyAt("Sat, 10 Oct 2026 09:59:30 GMT")), platformOn(firstReplyAt(new Date(NOW).toUTCString()))]

    const [byReply, byWindow] = [await readAll(seamsOn(early)), await readAll(seamsOn(late), START, "2026-10-10T09:59:15.000Z")]

    expect(cursorOf(byReply.at(-1))).toMatchObject({ began: "2026-10-10T09:59:30.000Z", through: "2026-10-10T09:59:30.000Z" })
    expect(cursorOf(byWindow.at(-1))).toMatchObject({ began: "2026-10-10T09:59:15.000Z", through: "2026-10-10T09:59:15.000Z" })
  })
})

describe("the batches of a first read of a Notion stream", () => {
  /** The handbook and the notes it shows, in order, each in the handbook unless `parents` places it elsewhere. */
  function notes(count: number, parents: ReadonlyMap<number, Record<string, unknown>> = new Map()): RecordedExchange[] {
    const ids = Array.from({ length: count }, (_, place) => noteId(place))
    return [
      ...written(HANDBOOK, "Engineering handbook", AT_TOP, ...ids.map((id, place): [string, string] => [id, `Note ${place}`])),
      ...ids.flatMap((id, place) => written(id, `Note ${place}`, parents.get(place) ?? underPage(HANDBOOK)))
    ]
  }

  test("ends a batch once its requests reach 20, looked at after each page: after the tenth page of two requests, not the ninth", async () => {
    // Every page was last edited before the account's since: each costs its page and its Markdown, and names nobody asked for.
    const platform = platformOn(notes(10))
    const exact = platformOn(notes(9))

    const { batches, askedByThen } = await paced(platform, seamsOn(platform, SINCE))
    const atItsEnd = await paced(exact, seamsOn(exact, SINCE))

    expect(REQUESTS_PER_BATCH).toBe(20)
    expect(askedByThen).toEqual([20, 22])
    // Each batch keeps the cursor as it stood when it was yielded.
    expect(batches.map((batch) => Object.keys(cursorOf(batch).known).length)).toEqual([10, 11])
    expect(batches.map((batch) => cursorOf(batch).through)).toEqual([null, END])
    // A read whose last page takes its batch to 20 yields that batch as its last: read through, and asking for no pause.
    expect(atItsEnd.askedByThen).toEqual([20])
    expect(atItsEnd.batches[0]).not.toHaveProperty("resumeAt")
    expect(cursorOf(atItsEnd.batches[0]).through).toBe(END)
  })

  test("lets one page's own requests take a batch past 20: a page of three that a batch meets at 19 ends it at 22", async () => {
    // The first and the ninth notes lie in toggles of the handbook, and each costs a request more for its toggle.
    const inToggles = new Map([
      [0, underBlock(TOGGLE)],
      [8, underBlock(SHELF)]
    ])
    const platform = platformOn([...notes(10, inToggles), blockAt(TOGGLE, underPage(HANDBOOK)), blockAt(SHELF, underPage(HANDBOOK))])

    const { batches, askedByThen } = await paced(platform, seamsOn(platform, SINCE))

    // The handbook's 2, the first note's 3 and seven notes' 2 make 19; the ninth note's 3 make 22.
    expect(askedByThen).toEqual([22, 24])
    expect(batches.map((batch) => Object.keys(cursorOf(batch).known).length)).toEqual([10, 11])
  })

  test("asks a batch that is not its read's last for a pause of 500 ms a request from its first request, while that is ahead", async () => {
    /** The pause each batch of a read asks for, where the handbook's Markdown, the batch's second request, comes `lateMs` late. */
    const pausesWith = async (lateMs: number): Promise<Array<string | undefined>> => {
      const [handbook, handbookMarkdown, ...rest] = notes(10)
      if (handbook === undefined || handbookMarkdown === undefined) throw new Error("the handbook's replies are missing")
      const platform = platformOn([handbook, { ...handbookMarkdown, response: { ...handbookMarkdown.response, afterMs: lateMs } }, ...rest])
      const reading = readAll(seamsOn(platform, SINCE))
      await turns(platform)
      platform.clock.advance(lateMs)
      return (await reading).map(({ resumeAt }) => resumeAt)
    }

    expect(PACE_MS).toBe(500)
    // Twenty requests begun at the tests' clock: ten seconds on. The last batch never asks for one.
    expect(await pausesWith(0)).toEqual(["2026-10-10T10:00:10.000Z", undefined])
    expect(await pausesWith(9_999)).toEqual(["2026-10-10T10:00:10.000Z", undefined])
    expect(await pausesWith(10_000)).toEqual([undefined, undefined])
  })

  test("ends, stopped after any batch and read again from that batch's cursor, with the events and the cursor of one whole read", async () => {
    // Six notes, three parts under each, and the on-call rota in a toggle: 26 pages, which a whole read yields in three batches.
    const sixNotes = Array.from({ length: 6 }, (_, place): [string, string] => [noteId(place), `Note ${place}`])
    const partsOf = (place: number): Array<[string, string]> => [0, 1, 2].map((part) => [noteId(10 + place * 3 + part), `Part ${part}`])
    const replies = [
      ...written(HANDBOOK, "Engineering handbook", AT_TOP, ...sixNotes, [ON_CALL, "On-call rota"]),
      ...sixNotes.flatMap(([id, title], place) => written(id, title, underPage(HANDBOOK), ...partsOf(place))),
      ...written(ON_CALL, "On-call rota", underBlock(TOGGLE)),
      blockAt(TOGGLE, underPage(HANDBOOK)),
      ...sixNotes.flatMap(([id], place) => partsOf(place).flatMap(([part, title]) => written(part, title, underPage(id))))
    ]
    const wholePlatform = platformOn([...replies, ...PEOPLE])
    const pagesAsked = (platform: TestPlatform): string[] => asked(platform).filter((request) => request.startsWith("GET /v1/pages/"))

    const whole = await readAll(seamsOn(wholePlatform))

    expect(whole).toHaveLength(3)
    expect(documents(whole)).toHaveLength(26)
    for (let stopAfter = 1; stopAfter < whole.length; stopAfter++) {
      // The read that takes the stream up asks for the people again: they are asked for once a call.
      const platform = platformOn([...replies, ...PEOPLE, ...PEOPLE])
      const seams = seamsOn(platform)
      const stopped = await firstBatches(firstRead(seams, HANDBOOK, START, { end: END }, NEVER), stopAfter)
      const handed = cursorOf(stopped.at(-1))
      const before = structuredClone(handed)

      const resumed = await readAll(seams, handed)

      expect([...stopped, ...resumed].flatMap(({ events }) => events)).toEqual(whole.flatMap(({ events }) => events))
      expect(resumed.at(-1)?.cursor).toStrictEqual(whole.at(-1)?.cursor)
      expect(handed).toEqual(before)
      // No page, and no page's Markdown, is asked for twice.
      expect(pagesAsked(platform)).toEqual(pagesAsked(wholePlatform))
      expect(platform.http.requests.every(({ method, url }) => readOf(method, new URL(url).pathname) !== null)).toBe(true)
    }
  })
})

describe("the cursor of a Notion stream", () => {
  test("is the start, with the chosen page still to read, where none is held or the one held is of another shape or version", () => {
    const start = { v: 1, known: {}, sources: {}, todo: [[HANDBOOK, null]], through: null, began: null }
    const kept: Cursor = {
      v: 1,
      known: { [HANDBOOK]: [EDITED, null], [RELEASE]: [EDITED, HANDBOOK] },
      sources: { [ROADMAP_ROWS]: { page: HANDBOOK, reading: { next: null, from: null, newest: null } } },
      todo: [[CHECKLIST, RELEASE]],
      through: null,
      began: END
    }
    const others: Array<Cursor | null> = [
      null,
      { v: 2 },
      "a text",
      { ...kept, v: 2 },
      { ...kept, more: true },
      { ...kept, known: { [dashed(HANDBOOK)]: [EDITED, null] } },
      { ...kept, todo: [[CHECKLIST.toUpperCase(), RELEASE]] },
      { ...kept, todo: [[CHECKLIST]] },
      { ...kept, through: "2026-10-10T10:00:00Z" },
      { ...kept, sources: { [ROADMAP_ROWS]: { page: HANDBOOK, reading: { next: "", from: null, newest: null } } } },
      // A cursor of GitHub's lists.
      { v: 1, from: null, seen: [], etag: null, caughtUp: false }
    ]

    expect(others.map((raw) => readStreamCursor(raw, HANDBOOK))).toEqual(others.map(() => start))
    expect(readStreamCursor(kept, HANDBOOK)).toEqual(kept)
  })
})
