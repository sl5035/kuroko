import { describe, expect, test } from "vitest"
import {
  PAYLOAD_SCHEMAS,
  type GoneItem,
  type ItemFailure,
  type ItemRef,
  type Reading,
  type SourceEvent
} from "../../../src/connectors/contract"
import { fetchPages } from "../../../src/connectors/notion/byId"
import { readOf } from "../../../src/connectors/notion/client"
import { SCOPE_DEPTH } from "../../../src/connectors/notion/scope"
import { firstRead, readStreamCursor, type StreamSeams } from "../../../src/connectors/notion/stream"
import type { RecordedExchange, RecordedResponse, TestPlatform } from "../../../src/testing/index"
import {
  asked,
  AT_TOP,
  blockAt,
  blockReply,
  clientOf,
  dashed,
  dataSourceReply,
  errorReply,
  failureOf,
  get,
  HANDBOOK,
  json,
  markdownOf,
  markdownPath,
  markdownReply,
  MAYA,
  NEVER,
  notFound,
  notFoundReply,
  NOW,
  ON_CALL,
  pageAt,
  pageReply,
  PEOPLE,
  personReply,
  platformOn,
  PRIYA,
  RELEASE,
  ROADMAP,
  roadmapIn,
  ROADMAP_ROWS,
  ROW,
  ROW_PROPERTIES,
  rowReply,
  subpage,
  TOGGLE,
  TOMAS,
  turns,
  underBlock,
  underPage,
  wordOf
} from "./support"

// The handbook is the chosen page, at the top. In it lie the release process, holding the release checklist, the incident notes,
// the roadmap's database and a toggle holding the on-call rota and the pager rules; the planning page is another top page.

const CHECKLIST = "4e7fc074b9b5f17175e505fdbae525c6"
/** The hotfix steps, which lay in a page Notion no longer answers for. */
const HOTFIX = "1b1249b66f1a602f0c96257b6aa3db1d"
const INCIDENTS = "0f307c4abec234fc5fe6a6fe1afcc76f"
/** A second page in the handbook's toggle. */
const PAGER = "68df2ca5c05a755f59a48db33c7ea1d2"
/** A second row of the roadmap. */
const SECOND_ROW = "750a32729d0e02b5808bffe856b926b6"
/** Another page at the top of the workspace, a page in it, and an agenda the handbook held that moved into that page. */
const PLANNING = "49f2547ef0655227925c892c6625fb07"
const HIRING = "c194e1aa920c74bb68de8f913879bb3d"
const AGENDA = "e1ecd5d507021ec04a3011e052b72e59"
/** A page Notion no longer answers for: deleted, or closed to the token. */
const RETIRED = "f454f0cb347c76d9face26dc5303f31b"
/** A toggle in a page the token cannot see, in which the chosen page lies. */
const SHELF = "178c6f6f5d9fb71e33999c5075a7de29"
/** A page under a chain of blocks. */
const DEEP = "499cf0cf4a48789c07403f15cbf3e9fc"

/** When the made-up pages were last edited, unless a test says otherwise. */
const EDITED = "2026-10-10T09:00:00.000Z"
/** Where the tests' clock stands, and when every reply that names no other moment was sent. */
const AT_NOW = new Date(NOW).toISOString()
/** The time of a reading that took none from any reply. */
const NO_TIME = "1970-01-01T00:00:00.000Z"
/** The chosen page as Notion answers for it, out of the trash: a walk up from a page under it asks for it once a call. */
const HANDBOOK_PAGE = pageAt(HANDBOOK, "Engineering handbook", AT_TOP)
/** Tomás as Notion answers for him: a people property of the roadmap's rows names him. */
const TOMAS_REPLY = get(`/v1/users/${TOMAS}`, json(200, personReply(TOMAS, "Tomás Okafor")))
/** Items no stream of pages holds, each refused before anything is asked. */
const COMMENT: ItemRef = { objectId: "comment:9001", kind: "comment" }
const ISSUE: ItemRef = { objectId: "issue:1", kind: "issue" }

/** What a stream's reads are handed on a platform, and the account's `since`. */
function seamsOn(platform: TestPlatform, since: string | null = null): StreamSeams {
  return { client: clientOf(platform), clock: platform.clock, since }
}

/** A page of the handbook's stream, as a read by id is handed it. */
function pageItem(id: string): ItemRef {
  return { objectId: `page:${id}`, kind: "document" }
}

/** What a read by id says of a page that is gone. */
function goneAs(id: string, how: GoneItem["how"]): GoneItem {
  return { objectId: `page:${id}`, kind: "document", how }
}

/** What a read by id says of a page it could not read. */
function failed(id: string, reason: string): ItemFailure {
  return { source: "notion", kind: "document", objectId: `page:${id}`, reason }
}

/** Notion's answer for a made-up page by its id, changed where `changes` says. */
function pageWith(id: string, title: string, parent: Record<string, unknown>, changes: Record<string, unknown>): RecordedExchange {
  return get(`/v1/pages/${id}`, json(200, { ...pageReply(id, title, parent), ...changes }))
}

/** The same reply, sent at another second of the made-up day. */
function sentAt(response: RecordedResponse, clock: string): RecordedResponse {
  return { ...response, headers: { ...response.headers, date: `Sat, 10 Oct 2026 ${clock} GMT` } }
}

/** The made-up id of a note of the handbook, by its place in a long list of them. */
function noteId(place: number): string {
  return `a0e5${place.toString(16).padStart(28, "0")}`
}

/** A page under a chain of `depth` blocks whose last lies in the handbook, the nearest first; and Notion's answer for each. */
function underBlocks(id: string, depth: number): RecordedExchange[] {
  const blockId = (place: number): string => `b10c${place.toString(16).padStart(28, "0")}`
  const parentAt = (place: number): Record<string, unknown> => (place === depth ? underPage(HANDBOOK) : underBlock(blockId(place)))
  return [
    pageAt(id, "Deep notes", parentAt(0)),
    ...Array.from({ length: depth }, (_, place) => blockAt(blockId(place), parentAt(place + 1)))
  ]
}

/** The `kind` and id of each event of a reading, a line each, with the version a person's event names. */
function told(reading: Reading): string[] {
  return reading.events.map(({ kind, objectId, sourceVersion }) => `${kind} ${objectId}${kind === "person" ? ` @${sourceVersion}` : ""}`)
}

/** The text a reading holds of a page; undefined where it holds none. */
function textIn(reading: Reading, id: string): string | undefined {
  const event = reading.events.find(({ objectId }) => objectId === `page:${id}`)
  return event === undefined ? undefined : PAYLOAD_SCHEMAS.document.parse(event.payload).text
}

/** The method and the path of the request an exchange answers, as `asked` writes them. */
function pathOf({ request }: RecordedExchange): string {
  const { pathname, search } = new URL(request.url)
  return `${request.method} ${pathname}${search}`
}

interface ById {
  platform: TestPlatform
  /** What asking for `items` of the handbook's stream by id comes to. */
  fetch(items: ItemRef[], signal?: AbortSignal): Promise<Reading>
}

/** The read by id of the handbook's stream, on a platform that plays `recordings` back, for an account that reads from `since`. */
function askOn(recordings: RecordedExchange[], since: string | null = null): ById {
  const platform = platformOn(recordings)
  const seams = seamsOn(platform, since)
  return { platform, fetch: (items, signal = NEVER) => fetchPages(seams, HANDBOOK, items, signal) }
}

describe("the asking of Notion for pages by id", () => {
  test("a page the listing leaves out is asked for by id alone and answered as it is: nothing is removed", async () => {
    // Edited after the handbook, so that what a read stores of its version is told apart from what it stores of the handbook's.
    const released = "2026-10-10T09:30:00.000Z"
    const release = [
      pageWith(RELEASE, "Release process", underPage(HANDBOOK), { last_edited_time: released }),
      markdownOf(RELEASE, ["Steps for a release.", subpage(CHECKLIST, "Release checklist")].join("\n\n"))
    ]
    // The handbook's Markdown no longer shows its tag, so a listing names it no more: Notion still answers for it in the handbook.
    const { platform, fetch } = askOn([...release, HANDBOOK_PAGE, ...PEOPLE])
    // The same page as a first read stored it, while the handbook still showed it.
    const reading = platformOn([
      pageAt(HANDBOOK, "Engineering handbook", AT_TOP),
      markdownOf(HANDBOOK, subpage(RELEASE, "Release process")),
      ...PEOPLE,
      ...release,
      pageAt(CHECKLIST, "Release checklist", underPage(RELEASE)),
      markdownOf(CHECKLIST, "Check each step.")
    ])
    const synced: SourceEvent[] = []
    for await (const batch of firstRead(seamsOn(reading), HANDBOOK, readStreamCursor(null, HANDBOOK), { end: AT_NOW }, NEVER)) {
      synced.push(...batch.events)
    }
    const stored = synced.filter(({ sourceVersion }) => sourceVersion === released)

    const answer = await fetch([pageItem(RELEASE)])

    expect(stored.map(({ objectId }) => objectId)).toEqual([`notion:user:${MAYA}`, `notion:user:${PRIYA}`, `page:${RELEASE}`])
    expect(answer).toStrictEqual({ events: stored.map((event) => ({ ...event, via: "poll" })), gone: [], failures: [], at: AT_NOW })
    // Once, by its id, with the chosen page it lies in: nothing else is asked for, and the checklist it shows is not read.
    expect(asked(platform)).toEqual([
      `GET /v1/pages/${RELEASE}`,
      `GET /v1/pages/${HANDBOOK}`,
      `GET ${markdownPath(RELEASE)}`,
      `GET /v1/users/${MAYA}`,
      `GET /v1/users/${PRIYA}`
    ])
    platform.logger.assertNoContent(["Steps for a release", "Release process", "Release checklist", "Maya Okafor", "Priya Raman"])
  })

  test("answers for the chosen page as it is, asking for nothing above it, wherever it lies", async () => {
    // Shared with the token in a toggle of a page it cannot see: a walk up from it would ask for the toggle, and none is made.
    const { platform, fetch } = askOn([
      pageAt(HANDBOOK, "Engineering handbook", underBlock(SHELF)),
      markdownOf(HANDBOOK, subpage(RELEASE, "Release process")),
      ...PEOPLE
    ])

    const answer = await fetch([pageItem(HANDBOOK)])

    expect(told(answer)).toEqual([
      `person notion:user:${MAYA} @${EDITED}`,
      `person notion:user:${PRIYA} @${EDITED}`,
      `document page:${HANDBOOK}`
    ])
    expect([answer.gone, answer.failures]).toEqual([[], []])
    expect(asked(platform)).toEqual([
      `GET /v1/pages/${HANDBOOK}`,
      `GET ${markdownPath(HANDBOOK)}`,
      `GET /v1/users/${MAYA}`,
      `GET /v1/users/${PRIYA}`
    ])
  })

  test("answers a page in a toggle of the chosen page after one block request, and a row of its database after one data source request", async () => {
    const { platform, fetch } = askOn([
      pageAt(ON_CALL, "On-call rota", underBlock(TOGGLE)),
      blockAt(TOGGLE, underPage(HANDBOOK)),
      HANDBOOK_PAGE,
      markdownOf(ON_CALL, "Who answers the pager this week."),
      ...PEOPLE,
      get(`/v1/pages/${ROW}`, json(200, rowReply(ROW, "Ship the release notes", ROW_PROPERTIES))),
      roadmapIn(underPage(HANDBOOK)),
      markdownOf(ROW, "Draft the notes."),
      TOMAS_REPLY,
      pageAt(PAGER, "Pager rules", underBlock(TOGGLE)),
      markdownOf(PAGER, "When to page whom."),
      get(`/v1/pages/${SECOND_ROW}`, json(200, rowReply(SECOND_ROW, "Retire the old runbook", ROW_PROPERTIES))),
      markdownOf(SECOND_ROW, "Move what is still true.")
    ])

    const answer = await fetch([ON_CALL, ROW, PAGER, SECOND_ROW].map(pageItem))

    expect(told(answer)).toEqual([
      `person notion:user:${MAYA} @${EDITED}`,
      `person notion:user:${PRIYA} @${EDITED}`,
      `document page:${ON_CALL}`,
      `person notion:user:${TOMAS} @${EDITED}`,
      `document page:${ROW}`,
      `document page:${PAGER}`,
      `document page:${SECOND_ROW}`
    ])
    expect([answer.gone, answer.failures]).toEqual([[], []])
    // A row's text begins with its properties, and names no database.
    expect(textIn(answer, ROW)).toBe(
      "Done: no\nDue date: 2026-12-16 to 2026-12-18\nID: ENG-42\nOwner: Priya Raman, Tomás Okafor\nStatus: In progress\n\nDraft the notes."
    )
    // The toggle, the data source, the chosen page and each person are asked for once in the call, whichever of its pages meet them.
    expect(asked(platform)).toEqual([
      `GET /v1/pages/${ON_CALL}`,
      `GET /v1/blocks/${TOGGLE}`,
      `GET /v1/pages/${HANDBOOK}`,
      `GET ${markdownPath(ON_CALL)}`,
      `GET /v1/users/${MAYA}`,
      `GET /v1/users/${PRIYA}`,
      `GET /v1/pages/${ROW}`,
      `GET /v1/data_sources/${ROADMAP_ROWS}`,
      `GET ${markdownPath(ROW)}`,
      `GET /v1/users/${TOMAS}`,
      `GET /v1/pages/${PAGER}`,
      `GET ${markdownPath(PAGER)}`,
      `GET /v1/pages/${SECOND_ROW}`,
      `GET ${markdownPath(SECOND_ROW)}`
    ])
    expect(platform.http.requests.map(({ method, url }) => readOf(method, new URL(url).pathname))).toEqual([
      "page",
      "block",
      "page",
      "markdown",
      "user",
      "user",
      "page",
      "dataSource",
      "markdown",
      "user",
      "page",
      "markdown",
      "page",
      "markdown"
    ])
  })

  test("says hidden for a page that answers 404, and deleted for one in the trash, the chosen page too, asking nothing above either", async () => {
    const { platform, fetch } = askOn([
      notFound(`/v1/pages/${RETIRED}`, "page", RETIRED),
      pageWith(CHECKLIST, "Release checklist", underPage(RELEASE), { in_trash: true }),
      pageWith(HANDBOOK, "Engineering handbook", AT_TOP, { in_trash: true })
    ])

    const answer = await fetch([RETIRED, CHECKLIST, HANDBOOK].map(pageItem))

    // Notion answers 404 for a page deleted for good and for one closed to the token alike: it is only out of sight.
    expect(answer).toStrictEqual({
      events: [],
      gone: [goneAs(RETIRED, "hidden"), goneAs(CHECKLIST, "deleted"), goneAs(HANDBOOK, "deleted")],
      failures: [],
      at: AT_NOW
    })
    expect(asked(platform)).toEqual([RETIRED, CHECKLIST, HANDBOOK].map((id) => `GET /v1/pages/${id}`))
  })

  test("says deleted for a page under a page, block or data source in the trash, and hidden for one under a page that answers 404", async () => {
    const { platform, fetch } = askOn([
      pageAt(CHECKLIST, "Release checklist", underPage(RELEASE)),
      pageWith(RELEASE, "Release process", underPage(HANDBOOK), { in_trash: true }),
      pageAt(ON_CALL, "On-call rota", underBlock(TOGGLE)),
      get(`/v1/blocks/${TOGGLE}`, json(200, { ...blockReply(TOGGLE, underPage(HANDBOOK)), in_trash: true })),
      get(`/v1/pages/${ROW}`, json(200, rowReply(ROW, "Ship the release notes", ROW_PROPERTIES))),
      get(
        `/v1/data_sources/${ROADMAP_ROWS}`,
        json(200, { ...dataSourceReply(ROADMAP_ROWS, ROADMAP, underPage(HANDBOOK)), in_trash: true })
      ),
      pageAt(HOTFIX, "Hotfix steps", underPage(RETIRED)),
      notFound(`/v1/pages/${RETIRED}`, "page", RETIRED)
    ])

    const answer = await fetch([CHECKLIST, ON_CALL, ROW, HOTFIX].map(pageItem))

    expect(answer).toStrictEqual({
      events: [],
      gone: [goneAs(CHECKLIST, "deleted"), goneAs(ON_CALL, "deleted"), goneAs(ROW, "deleted"), goneAs(HOTFIX, "hidden")],
      failures: [],
      at: AT_NOW
    })
    expect(asked(platform)).toEqual([
      `GET /v1/pages/${CHECKLIST}`,
      `GET /v1/pages/${RELEASE}`,
      `GET /v1/pages/${ON_CALL}`,
      `GET /v1/blocks/${TOGGLE}`,
      `GET /v1/pages/${ROW}`,
      `GET /v1/data_sources/${ROADMAP_ROWS}`,
      `GET /v1/pages/${HOTFIX}`,
      `GET /v1/pages/${RETIRED}`
    ])
  })

  test("says deleted for a page under the chosen page while Notion has the chosen page in the trash, asking for it once a call", async () => {
    const { platform, fetch } = askOn([
      pageAt(RELEASE, "Release process", underPage(HANDBOOK)),
      pageWith(HANDBOOK, "Engineering handbook", AT_TOP, { in_trash: true }),
      pageAt(INCIDENTS, "Incident notes", underPage(HANDBOOK))
    ])

    const answer = await fetch([RELEASE, INCIDENTS].map(pageItem))

    // Everything under the chosen page went to the trash with it, as under any other page there: nothing of it is read.
    expect(answer).toStrictEqual({ events: [], gone: [goneAs(RELEASE, "deleted"), goneAs(INCIDENTS, "deleted")], failures: [], at: AT_NOW })
    expect(asked(platform)).toEqual([RELEASE, HANDBOOK, INCIDENTS].map((id) => `GET /v1/pages/${id}`))
  })

  test("says hidden for a page now under another page at the top of the workspace, once it has asked for each page above it", async () => {
    const { platform, fetch } = askOn([
      pageAt(AGENDA, "Offsite agenda", underPage(HIRING)),
      pageAt(HIRING, "Hiring plan", underPage(PLANNING)),
      pageAt(PLANNING, "Planning", AT_TOP)
    ])

    const answer = await fetch([pageItem(AGENDA)])

    // It moved, and may move back: it is out of the stream's sight, never deleted, and nothing of it is read.
    expect(answer).toStrictEqual({ events: [], gone: [goneAs(AGENDA, "hidden")], failures: [], at: AT_NOW })
    expect(asked(platform)).toEqual([`GET /v1/pages/${AGENDA}`, `GET /v1/pages/${HIRING}`, `GET /v1/pages/${PLANNING}`])
  })

  test("sets aside as scope_unread a page whose walk runs past 32 requests, and reads one whose 32nd is for the chosen page", async () => {
    const deeper = askOn([...underBlocks(DEEP, SCOPE_DEPTH), HANDBOOK_PAGE])
    const deep = askOn([...underBlocks(DEEP, SCOPE_DEPTH - 1), HANDBOOK_PAGE, markdownOf(DEEP, "Kept far down."), ...PEOPLE])

    const unread = await deeper.fetch([pageItem(DEEP)])
    const read = await deep.fetch([pageItem(DEEP)])

    expect(unread).toStrictEqual({ events: [], gone: [], failures: [failed(DEEP, "scope_unread")], at: AT_NOW })
    // The page, then 32 blocks: the chosen page, which would be the 33rd, is never asked for.
    expect(asked(deeper.platform)).toHaveLength(1 + SCOPE_DEPTH)
    expect(told(read).at(-1)).toBe(`document page:${DEEP}`)
    expect(read.failures).toEqual([])
    expect(asked(deep.platform)).toHaveLength(1 + SCOPE_DEPTH + 3)
  })

  test("reads a page 90 seconds after its last edit by its reply's date, and sets aside one a millisecond newer as item_unread", async () => {
    // Every reply is sent at ten: the newest last edit that is read is 09:58:30.
    const { platform, fetch } = askOn([
      pageWith(RELEASE, "Release process", underPage(HANDBOOK), { last_edited_time: "2026-10-10T09:58:30.000Z" }),
      HANDBOOK_PAGE,
      markdownOf(RELEASE, "Steps for a release."),
      ...PEOPLE,
      pageWith(INCIDENTS, "Incident notes", underPage(HANDBOOK), { last_edited_time: "2026-10-10T09:58:30.001Z" })
    ])

    const answer = await fetch([pageItem(RELEASE), pageItem(INCIDENTS)])

    expect(told(answer)).toEqual([
      `person notion:user:${MAYA} @2026-10-10T09:58:30.000Z`,
      `person notion:user:${PRIYA} @2026-10-10T09:58:30.000Z`,
      `document page:${RELEASE}`
    ])
    // Asked for again later: a further edit of its minute would come under this version's name.
    expect(answer.failures).toEqual([failed(INCIDENTS, "item_unread")])
    expect(answer.gone).toEqual([])
    expect(asked(platform).slice(5)).toEqual([`GET /v1/pages/${INCIDENTS}`])
  })

  test("judges how new a page is by its own reply alone", async () => {
    // The first reply of the call was sent half a minute after the second: the newest time of a call ages no page of it.
    const { fetch } = askOn([
      get(`/v1/pages/${RETIRED}`, sentAt(notFoundReply("page", RETIRED), "10:00:30")),
      pageWith(INCIDENTS, "Incident notes", underPage(HANDBOOK), { last_edited_time: "2026-10-10T09:58:30.001Z" }),
      HANDBOOK_PAGE
    ])

    expect(await fetch([pageItem(RETIRED), pageItem(INCIDENTS)])).toStrictEqual({
      events: [],
      gone: [goneAs(RETIRED, "hidden")],
      failures: [failed(INCIDENTS, "item_unread")],
      at: "2026-10-10T10:00:30.000Z"
    })
  })

  test("refuses an item that is no page of the stream as not_of_stream, asking nothing for it, and asks for the others", async () => {
    const others: ItemRef[] = [
      COMMENT,
      ISSUE,
      { objectId: `notion:user:${MAYA}`, kind: "person" },
      // A page's id under another kind, and a page's id in other forms than the one its events name it by.
      { objectId: `page:${RELEASE}`, kind: "comment" },
      { objectId: `page:${dashed(RELEASE)}`, kind: "document" },
      { objectId: `page:${RELEASE.toUpperCase()}`, kind: "document" },
      { objectId: RELEASE, kind: "document" },
      { objectId: "page:", kind: "document" }
    ]
    const none = askOn([])
    const { platform, fetch } = askOn([notFound(`/v1/pages/${RETIRED}`, "page", RETIRED)])

    const alone = await none.fetch(others)
    const among = await fetch([COMMENT, pageItem(RETIRED), ISSUE])

    // Each failure names the item as it was asked for, so that what the re-read records ends with it.
    const refused = ({ kind, objectId }: ItemRef): ItemFailure => ({ source: "notion", kind, objectId, reason: "not_of_stream" })
    expect(alone).toStrictEqual({ events: [], gone: [], failures: others.map(refused), at: NO_TIME })
    expect(none.platform.http.requests).toEqual([])
    expect(among).toStrictEqual({ events: [], gone: [goneAs(RETIRED, "hidden")], failures: [refused(COMMENT), refused(ISSUE)], at: AT_NOW })
    expect(asked(platform)).toEqual([`GET /v1/pages/${RETIRED}`])
  })

  test("holds one version of an object, its newest, where two pages of one call name one person", async () => {
    // The incident notes were last edited half an hour after the release process, and both by Priya.
    const later = "2026-10-10T09:30:00.000Z"
    const replies = [
      pageAt(RELEASE, "Release process", underPage(HANDBOOK)),
      HANDBOOK_PAGE,
      markdownOf(RELEASE, "Steps for a release."),
      ...PEOPLE,
      pageWith(INCIDENTS, "Incident notes", underPage(HANDBOOK), { last_edited_time: later }),
      markdownOf(INCIDENTS, "What went wrong, and when.")
    ]
    const olderFirst = askOn(replies)

    const older = await olderFirst.fetch([pageItem(RELEASE), pageItem(INCIDENTS)])
    const newer = await askOn(replies).fetch([pageItem(INCIDENTS), pageItem(RELEASE)])

    // Ingest takes an event of a reading as the object as it is now: the older showing of each person is left out, whichever
    // page was asked for first, and each person keeps the place where the call first named them.
    expect(told(older)).toEqual([
      `person notion:user:${MAYA} @${later}`,
      `person notion:user:${PRIYA} @${later}`,
      `document page:${RELEASE}`,
      `document page:${INCIDENTS}`
    ])
    expect(told(newer)).toEqual([
      `person notion:user:${MAYA} @${later}`,
      `person notion:user:${PRIYA} @${later}`,
      `document page:${INCIDENTS}`,
      `document page:${RELEASE}`
    ])
    expect(older.events.slice(0, 2)).toEqual(newer.events.slice(0, 2))
    expect(asked(olderFirst.platform).filter((line) => line.startsWith("GET /v1/users/"))).toEqual([
      `GET /v1/users/${MAYA}`,
      `GET /v1/users/${PRIYA}`
    ])
  })

  test("takes its time from the newest date of its pages' own replies, never from the clock, nor from a reply about a page", async () => {
    // Last edited half an hour after where the tests' clock stands, and sent half an hour after that: Notion's clock says
    // when a page may be read, never this Mac's.
    const edited = { ...pageReply(CHECKLIST, "Release checklist", underPage(RELEASE)), last_edited_time: "2026-10-10T10:30:00.000Z" }
    const checklist = [
      get(`/v1/pages/${CHECKLIST}`, sentAt(json(200, edited), "11:00:00")),
      // The page above it, its Markdown and its people are answered later still: none of them is a page's own reply.
      get(`/v1/pages/${RELEASE}`, sentAt(json(200, pageReply(RELEASE, "Release process", underPage(HANDBOOK))), "11:30:00")),
      get(`/v1/pages/${HANDBOOK}`, sentAt(json(200, pageReply(HANDBOOK, "Engineering handbook", AT_TOP)), "11:30:00")),
      get(markdownPath(CHECKLIST), sentAt(json(200, markdownReply(CHECKLIST, "Check each step.")), "11:30:00")),
      ...PEOPLE.map(({ request, response }) => ({ request, response: sentAt(response, "11:30:00") }))
    ]
    const alone = askOn(checklist)
    // A reply that says a page is gone is one to the page's own request too.
    const beside = askOn([...checklist, get(`/v1/pages/${RETIRED}`, sentAt(notFoundReply("page", RETIRED), "11:00:05"))])

    const one = await alone.fetch([pageItem(CHECKLIST)])
    const two = await beside.fetch([pageItem(CHECKLIST), pageItem(RETIRED)])

    expect(new Date(alone.platform.clock.now()).toISOString()).toBe("2026-10-10T10:00:00.000Z")
    expect(told(one).at(-1)).toBe(`document page:${CHECKLIST}`)
    expect([one.at, two.at]).toEqual(["2026-10-10T11:00:00.000Z", "2026-10-10T11:00:05.000Z"])
  })

  test("sets aside a page whose child tag yields no id, and one whose Markdown went after the page answered, and reads the others", async () => {
    const { platform, fetch } = askOn([
      pageAt(RELEASE, "Release process", underPage(HANDBOOK)),
      HANDBOOK_PAGE,
      markdownOf(RELEASE, ["Steps for a release.", '<page url="https://app.notion.com/p/no-id-here">\nNotes\n</page>'].join("\n\n")),
      pageAt(INCIDENTS, "Incident notes", underPage(HANDBOOK)),
      get(markdownPath(INCIDENTS), notFoundReply("page", INCIDENTS)),
      HANDBOOK_PAGE,
      markdownOf(HANDBOOK, "What the team keeps."),
      ...PEOPLE
    ])

    const answer = await fetch([RELEASE, INCIDENTS, HANDBOOK].map(pageItem))

    expect(answer.failures).toEqual([failed(RELEASE, "child_without_id"), failed(INCIDENTS, "item_unread")])
    expect(told(answer)).toEqual([
      `person notion:user:${MAYA} @${EDITED}`,
      `person notion:user:${PRIYA} @${EDITED}`,
      `document page:${HANDBOOK}`
    ])
    expect(answer.gone).toEqual([])
    // Nobody the two pages name is asked for.
    expect(asked(platform)).toEqual([
      `GET /v1/pages/${RELEASE}`,
      `GET /v1/pages/${HANDBOOK}`,
      `GET ${markdownPath(RELEASE)}`,
      `GET /v1/pages/${INCIDENTS}`,
      `GET ${markdownPath(INCIDENTS)}`,
      `GET /v1/pages/${HANDBOOK}`,
      `GET ${markdownPath(HANDBOOK)}`,
      `GET /v1/users/${MAYA}`,
      `GET /v1/users/${PRIYA}`
    ])
  })

  test("sets aside a page whose reply does not fit, or is of another page, as schema_drift, asking nothing more of it", async () => {
    const { url: _, ...unlinked } = pageReply(RELEASE, "Release process", underPage(HANDBOOK))
    const { platform, fetch } = askOn([
      get(`/v1/pages/${RELEASE}`, json(200, unlinked)),
      // Asked for the incident notes, Notion answers with the release process: stored, it would pass for an answer.
      get(`/v1/pages/${INCIDENTS}`, json(200, pageReply(RELEASE, "Release process", underPage(HANDBOOK)))),
      get(`/v1/pages/${CHECKLIST}`, sentAt({ status: 200, body: "<html>a page</html>" }, "10:00:00"))
    ])

    const answer = await fetch([RELEASE, INCIDENTS, CHECKLIST].map(pageItem))

    expect(answer).toStrictEqual({
      events: [],
      gone: [],
      failures: [failed(RELEASE, "schema_drift"), failed(INCIDENTS, "schema_drift"), failed(CHECKLIST, "schema_drift")],
      at: AT_NOW
    })
    expect(asked(platform)).toEqual([RELEASE, INCIDENTS, CHECKLIST].map((id) => `GET /v1/pages/${id}`))
  })

  test("ends as schema_drift at headers.date for a page's own reply with no date, and asks no date of a reply about a page", async () => {
    const undated: RecordedResponse[] = [
      { ...json(200, pageReply(RELEASE, "Release process", underPage(HANDBOOK))), headers: {} },
      { ...notFoundReply("page", RELEASE), headers: {} },
      // A date in another form than servers send is none.
      json(200, pageReply(RELEASE, "Release process", underPage(HANDBOOK)), { date: "2026-10-10T10:00:00Z" })
    ]
    const { fetch } = askOn([
      pageAt(CHECKLIST, "Release checklist", underPage(RELEASE)),
      get(`/v1/pages/${RELEASE}`, { ...json(200, pageReply(RELEASE, "Release process", underPage(HANDBOOK))), headers: {} }),
      get(`/v1/pages/${HANDBOOK}`, { ...json(200, pageReply(HANDBOOK, "Engineering handbook", AT_TOP)), headers: {} }),
      get(markdownPath(CHECKLIST), { ...json(200, markdownReply(CHECKLIST, "Check each step.")), headers: {} }),
      ...PEOPLE.map(({ request, response }) => ({ request, response: { ...response, headers: {} } }))
    ])

    const ends: unknown[] = []
    for (const response of undated) {
      ends.push(wordOf(await failureOf(askOn([get(`/v1/pages/${RELEASE}`, response)]).fetch([pageItem(RELEASE)]))))
    }
    const datedAlone = await fetch([pageItem(CHECKLIST)])

    // A page's age and a reading's time are Notion's clock, never this Mac's: a page's reply that tells no time ends the call.
    expect(ends).toEqual(undated.map(() => "schema_drift at headers.date"))
    expect(told(datedAlone).at(-1)).toBe(`document page:${CHECKLIST}`)
    expect(datedAlone.at).toBe(AT_NOW)
  })

  test("passes on the failure of a status it does not read, and the misfit of a page above: the re-read asks for each item alone", async () => {
    const forbidden = json(403, errorReply(403, "restricted_resource", "Insufficient permissions for this endpoint."))
    const limited = json(429, errorReply(429, "rate_limited", "You have been rate limited."), { "retry-after": "7" })
    const unplaced = pageWith(RELEASE, "Release process", underPage(HANDBOOK), { parent: 7 })
    const failing: Array<[asked: string, recordings: RecordedExchange[]]> = [
      [RELEASE, [get(`/v1/pages/${RELEASE}`, forbidden)]],
      [RELEASE, [get(`/v1/pages/${RELEASE}`, json(401, errorReply(401, "unauthorized", "API token is invalid.")))]],
      [RELEASE, [get(`/v1/pages/${RELEASE}`, json(500, errorReply(500, "internal_server_error", "Unexpected error occurred.")))]],
      [RELEASE, [get(`/v1/pages/${RELEASE}`, limited)]],
      [RELEASE, [pageAt(RELEASE, "Release process", underPage(HANDBOOK)), HANDBOOK_PAGE, get(markdownPath(RELEASE), forbidden)]],
      [CHECKLIST, [pageAt(CHECKLIST, "Release checklist", underPage(RELEASE)), unplaced]]
    ]

    const words: unknown[] = []
    for (const [id, recordings] of failing) {
      words.push(wordOf(await failureOf(askOn(recordings).fetch([pageItem(id), pageItem(INCIDENTS)]))))
    }

    // The call ends there, the incident notes unasked: the re-read asks for each item alone where a reply did not fit.
    expect(words).toEqual(["forbidden", "auth_failed", "unavailable", "rate_limited", "forbidden", "schema_drift at parent"])
  })

  test("stores nothing of a page last edited before since and removes nothing of it, and reads one last edited at since", async () => {
    const since = "2026-10-10T09:30:00.000Z"
    const { platform, fetch } = askOn(
      [
        pageWith(RELEASE, "Release process", underPage(HANDBOOK), { last_edited_time: "2026-10-10T09:29:59.999Z" }),
        HANDBOOK_PAGE,
        markdownOf(RELEASE, "Steps for a release."),
        pageWith(INCIDENTS, "Incident notes", underPage(HANDBOOK), { last_edited_time: since }),
        markdownOf(INCIDENTS, "What went wrong, and when."),
        ...PEOPLE
      ],
      since
    )

    const answer = await fetch([pageItem(RELEASE), pageItem(INCIDENTS)])

    expect([answer.gone, answer.failures, answer.at]).toEqual([[], [], AT_NOW])
    expect(told(answer)).toEqual([
      `person notion:user:${MAYA} @${since}`,
      `person notion:user:${PRIYA} @${since}`,
      `document page:${INCIDENTS}`
    ])
    // Nobody the older page names is asked for on its account.
    expect(asked(platform)).toEqual([
      `GET /v1/pages/${RELEASE}`,
      `GET /v1/pages/${HANDBOOK}`,
      `GET ${markdownPath(RELEASE)}`,
      `GET /v1/pages/${INCIDENTS}`,
      `GET ${markdownPath(INCIDENTS)}`,
      `GET /v1/users/${MAYA}`,
      `GET /v1/users/${PRIYA}`
    ])
  })

  test("asks nothing for no items", async () => {
    const { platform, fetch } = askOn([])

    expect(await fetch([])).toStrictEqual({ events: [], gone: [], failures: [], at: NO_TIME })
    expect(platform.http.requests).toEqual([])
  })

  test("asks for the pages of a call one after another with no pause of its own: Notion's own limit is what holds it", async () => {
    const notes = Array.from({ length: 25 }, (_, place) => noteId(place))
    const { platform, fetch } = askOn([
      ...notes.flatMap((id, place) => [pageAt(id, `Note ${place}`, underPage(HANDBOOK)), markdownOf(id, "A note.")]),
      HANDBOOK_PAGE,
      ...PEOPLE
    ])

    const answer = await fetch(notes.map(pageItem))

    expect(answer.failures).toEqual([])
    expect(told(answer).filter((line) => line.startsWith("document"))).toEqual(notes.map((id) => `document page:${id}`))
    // Fifty-three requests, more than a batch of a sync makes before it asks for a pause, on a clock that has not moved.
    expect(platform.http.requests).toHaveLength(53)
    expect(platform.clock.now()).toBe(NOW)
  })

  test("hands its signal to every request of a read by id", async () => {
    const reason = new Error("the account was removed")
    // A page in a toggle, a page under a page of the handbook and a row: each kind of request a read by id makes, in order.
    const replies: RecordedExchange[] = [
      pageAt(ON_CALL, "On-call rota", underBlock(TOGGLE)),
      blockAt(TOGGLE, underPage(HANDBOOK)),
      HANDBOOK_PAGE,
      markdownOf(ON_CALL, "Who answers the pager this week."),
      ...PEOPLE,
      pageAt(CHECKLIST, "Release checklist", underPage(RELEASE)),
      pageAt(RELEASE, "Release process", underPage(HANDBOOK)),
      markdownOf(CHECKLIST, "Check each step."),
      get(`/v1/pages/${ROW}`, json(200, rowReply(ROW, "Ship the release notes", ROW_PROPERTIES))),
      roadmapIn(underPage(HANDBOOK)),
      markdownOf(ROW, "Draft the notes."),
      TOMAS_REPLY
    ]

    const ends: unknown[] = []
    const seen: string[][] = []
    // Each call finds one reply more on its way than the one before it, and is called off while that reply has not come.
    for (const late of replies) {
      const { platform, fetch } = askOn(
        replies.map((exchange) => (exchange === late ? { ...exchange, response: { ...exchange.response, afterMs: 1_000 } } : exchange))
      )
      const read = new AbortController()
      const reading = failureOf(fetch([ON_CALL, CHECKLIST, ROW].map(pageItem), read.signal))
      for (let waited = 0; waited < replies.length; waited++) await turns(platform)
      read.abort(reason)
      ends.push(await reading)
      seen.push(asked(platform))
    }

    expect(ends).toEqual(replies.map(() => reason))
    expect(seen).toEqual(replies.map((_, index) => replies.slice(0, index + 1).map(pathOf)))
  })
})
