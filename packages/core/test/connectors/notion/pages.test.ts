import { describe, expect, test } from "vitest"
import { PAYLOAD_SCHEMAS, sourceEventSchema, type PayloadOf, type SourceEvent } from "../../../src/connectors/contract"
import { READ_AFTER_MS, readableAt, readPage, tombstoneOf, type PageContext, type PageOutcome } from "../../../src/connectors/notion/pages"
import { pageSchema, type NotionPage } from "../../../src/connectors/notion/schemas"
import { sortsAfter } from "../../../src/store/index"
import type { RecordedExchange, TestPlatform } from "../../../src/testing/index"
import {
  asked,
  clientOf,
  dashed,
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
  ON_CALL,
  pageReply,
  personReply,
  platformOn,
  PRIYA,
  RELEASE,
  richText,
  ROW,
  ROW_PROPERTIES,
  rowReply,
  TOGGLE,
  TOMAS,
  underBlock,
  underPage,
  UNNAMED,
  wordOf
} from "./support"

type Via = SourceEvent["via"]

/** When the made-up pages were last edited: the name and the time of the version each is stored under. */
const EDITED = "2026-10-10T09:00:00.000Z"
const RELEASE_LINK = `https://app.notion.com/p/Release-process-${RELEASE}`
const RELEASE_PAGE = pageReply(RELEASE, "Release process", underPage(HANDBOOK))
/** The release process as Notion writes it: a heading, two people mentioned, and the on-call rota under it. */
const RELEASE_MARKDOWN = lines(
  "<h2>",
  "Steps",
  "</h2>",
  "",
  `Ask <mention url="user://${dashed(PRIYA)}" /> before a release, and <mention url="user://${dashed(TOMAS)}" /> after.`,
  "",
  `<page url="https://app.notion.com/p/On-call-rota-${ON_CALL}">`,
  "On-call rota",
  "</page>"
)
const RELEASE_TEXT = "## Steps\n\nAsk @Priya Raman before a release, and @Tomás Okafor after.\n\nSubpage: On-call rota"
const UNDER_RELEASE = { pages: [ON_CALL], dataSources: [] }
const ROW_PAGE = rowReply(ROW, "Ship the release notes", ROW_PROPERTIES)
/** A row's content, which mentions the person who made it. */
const ROW_MARKDOWN = `Draft the notes with <mention url="user://${dashed(MAYA)}" />.`
/** The people the made-up pages name, as Notion answers for each: Tomás's reply holds no address. */
const PEOPLE: RecordedExchange[] = [
  get(`/v1/users/${MAYA}`, json(200, personReply(MAYA, "Maya Okafor", "maya.okafor@example.test"))),
  get(`/v1/users/${PRIYA}`, json(200, personReply(PRIYA, "Priya Raman", "priya.raman@example.test"))),
  get(`/v1/users/${TOMAS}`, json(200, personReply(TOMAS, "Tomás Okafor")))
]
/** A custom agent of the workspace, which Notion answers for as a bot. */
const AGENT = "93d6ab2bfe524578a5a28c967ebdb25f"

/** A block as Notion writes it: each tag, and each line of text between them, on a line of its own. */
function lines(...written: string[]): string {
  return written.join("\n")
}

/** A page as a reply showed it, read by its schema. */
function page(reply: Record<string, unknown>): NotionPage {
  return pageSchema.parse(reply)
}

/** A read's context on a platform: the account's `since`, and nobody asked for yet. */
function contextOn(platform: TestPlatform, since: string | null = null): PageContext {
  return { client: clientOf(platform), since, users: new Map(), signal: NEVER }
}

/** What a read stored of the page itself; undefined where it stored no document. */
function documentOf(outcome: PageOutcome): PayloadOf<"document"> | undefined {
  const document = outcome.kind === "read" ? outcome.events.find(({ kind, op }) => kind === "document" && op === "upsert") : undefined
  return document === undefined ? undefined : PAYLOAD_SCHEMAS.document.parse(document.payload)
}

/** The event of a person a version of a made-up page names. */
function personEvent(id: string, displayName: string, email: string | null, via: Via = "backfill"): SourceEvent {
  return {
    source: "notion",
    objectId: `notion:user:${id}`,
    kind: "person",
    op: "upsert",
    sourceVersion: EDITED,
    via,
    occurredAt: EDITED,
    actorRef: null,
    visibility: "private",
    payload: { url: null, createdAt: null, displayName, handle: null, email, bot: false }
  }
}

describe("when a Notion page may be read", () => {
  test("reads a page 90 seconds after its last edit by the date of the reply that showed it, and not a millisecond sooner", () => {
    const after = (ms: number): string => new Date(Date.parse(EDITED) + ms).toISOString()

    expect(READ_AFTER_MS).toBe(90_000)
    expect(readableAt(EDITED, after(89_999))).toBe(false)
    expect(readableAt(EDITED, after(90_000))).toBe(true)
    expect(readableAt(EDITED, after(0))).toBe(false)
    expect(readableAt(EDITED, after(3_600_000))).toBe(true)
  })
})

describe("one Notion page read into events", () => {
  test("reads a page into its document, after an event for each person it names, each once", async () => {
    const platform = platformOn([markdownOf(RELEASE, RELEASE_MARKDOWN), ...PEOPLE])

    const outcome = await readPage(contextOn(platform), page(RELEASE_PAGE), "backfill")

    expect(outcome).toStrictEqual({
      kind: "read",
      // Maya made the page, Priya last edited it and is mentioned in it, and Tomás is mentioned.
      events: [
        personEvent(MAYA, "Maya Okafor", "maya.okafor@example.test"),
        personEvent(PRIYA, "Priya Raman", "priya.raman@example.test"),
        personEvent(TOMAS, "Tomás Okafor", null),
        {
          source: "notion",
          objectId: `page:${RELEASE}`,
          kind: "document",
          op: "upsert",
          sourceVersion: EDITED,
          via: "backfill",
          occurredAt: EDITED,
          actorRef: `notion:user:${PRIYA}`,
          visibility: "private",
          payload: {
            url: RELEASE_LINK,
            createdAt: "2026-10-10T08:00:00.000Z",
            authorName: "Maya Okafor",
            title: "Release process",
            text: RELEASE_TEXT,
            containerId: null
          }
        }
      ],
      children: UNDER_RELEASE,
      requests: 4
    })
  })

  test("asks for the Markdown after it holds the page, then for the people", async () => {
    const platform = platformOn([markdownOf(RELEASE, RELEASE_MARKDOWN), ...PEOPLE])

    await readPage(contextOn(platform), page(RELEASE_PAGE), "backfill")

    // The page itself is not asked for again: its object came with the reply that showed it.
    expect(asked(platform)).toEqual([
      `GET ${markdownPath(RELEASE)}`,
      `GET /v1/users/${MAYA}`,
      `GET /v1/users/${PRIYA}`,
      `GET /v1/users/${TOMAS}`
    ])
  })

  test("fails a page whose child tag yields no id", async () => {
    const markdown = lines(
      `Ask <mention url="user://${dashed(TOMAS)}" /> first.`,
      "",
      '<page url="https://app.notion.com/p/no-id-here">',
      "Notes",
      "</page>"
    )
    const platform = platformOn([markdownOf(RELEASE, markdown), ...PEOPLE])

    const outcome = await readPage(contextOn(platform), page(RELEASE_PAGE), "backfill")

    expect(outcome).toStrictEqual({
      kind: "failed",
      failure: { source: "notion", kind: "document", objectId: `page:${RELEASE}`, reason: "child_without_id" },
      requests: 1
    })
    expect(asked(platform)).toEqual([`GET ${markdownPath(RELEASE)}`])
  })

  test("fails a page last edited before since whose child tag yields no id, as it fails one edited after", async () => {
    // Stored as nothing, such a page is still read for what lies under it: taken for one with nothing under it, it would hide that.
    const markdown = lines("Steps for a release.", "", '<page url="https://app.notion.com/p/no-id-here">', "Notes", "</page>")
    const platform = platformOn([markdownOf(RELEASE, markdown)])

    const outcome = await readPage(contextOn(platform, "2026-10-10T09:00:00.001Z"), page(RELEASE_PAGE), "backfill")

    expect(outcome).toStrictEqual({
      kind: "failed",
      failure: { source: "notion", kind: "document", objectId: `page:${RELEASE}`, reason: "child_without_id" },
      requests: 1
    })
  })

  test("fails a page whose Markdown is gone or does not fit, and one whose person's reply does not fit", async () => {
    const gone = json(404, errorReply(404, "object_not_found", `Could not find page with ID: ${dashed(RELEASE)}.`))
    const replies: RecordedExchange[][] = [
      [get(markdownPath(RELEASE), gone)],
      [get(markdownPath(RELEASE), json(200, { ...markdownReply(RELEASE, RELEASE_MARKDOWN), markdown: null }))],
      [get(markdownPath(RELEASE), { status: 200, headers: { date: "Sat, 10 Oct 2026 10:00:00 GMT" }, body: "<html></html>" })],
      [markdownOf(RELEASE, RELEASE_MARKDOWN), get(`/v1/users/${MAYA}`, json(200, { ...personReply(MAYA, "Maya Okafor"), name: 7 }))]
    ]

    const outcomes: PageOutcome[] = []
    for (const recordings of replies) outcomes.push(await readPage(contextOn(platformOn(recordings)), page(RELEASE_PAGE), "backfill"))

    const failure = { source: "notion", kind: "document", objectId: `page:${RELEASE}` }
    expect(outcomes).toStrictEqual([
      { kind: "failed", failure: { ...failure, reason: "item_unread" }, requests: 1 },
      { kind: "failed", failure: { ...failure, reason: "schema_drift" }, requests: 1 },
      { kind: "failed", failure: { ...failure, reason: "schema_drift" }, requests: 1 },
      // Nobody after the person whose reply did not fit is asked for.
      { kind: "failed", failure: { ...failure, reason: "schema_drift" }, requests: 2 }
    ])
  })

  test("passes on the failure of a reply of a status it does not read", async () => {
    const failing: RecordedExchange[][] = [
      [get(markdownPath(RELEASE), json(403, errorReply(403, "restricted_resource", "Insufficient permissions for this endpoint.")))],
      [get(markdownPath(RELEASE), json(500, errorReply(500, "internal_server_error", "Unexpected error occurred.")))],
      [
        markdownOf(RELEASE, RELEASE_MARKDOWN),
        get(`/v1/users/${MAYA}`, json(401, errorReply(401, "unauthorized", "API token is invalid.")))
      ],
      [
        markdownOf(RELEASE, RELEASE_MARKDOWN),
        get(`/v1/users/${MAYA}`, json(503, errorReply(503, "service_unavailable", "Notion is unavailable.")))
      ]
    ]

    const words: unknown[] = []
    for (const recordings of failing) {
      words.push(wordOf(await failureOf(readPage(contextOn(platformOn(recordings)), page(RELEASE_PAGE), "backfill"))))
    }

    expect(words).toEqual(["forbidden", "unavailable", "auth_failed", "unavailable"])
  })

  test("keeps a page's plain text, and begins a row's with the lines of its properties, naming no database", async () => {
    const platform = platformOn([markdownOf(RELEASE, RELEASE_MARKDOWN), ...PEOPLE])
    const rowPlatform = platformOn([markdownOf(ROW, ROW_MARKDOWN), ...PEOPLE])

    const read = await readPage(contextOn(platform), page(RELEASE_PAGE), "backfill")
    const row = await readPage(contextOn(rowPlatform), page(ROW_PAGE), "backfill")

    expect(documentOf(read)?.text).toBe(RELEASE_TEXT)
    // The properties come by name, code point by code point; the title is the row's document's title alone.
    expect([documentOf(row)?.title, documentOf(row)?.text]).toEqual([
      "Ship the release notes",
      lines(
        "Done: no",
        "Due date: 2026-12-16 to 2026-12-18",
        "ID: ENG-42",
        "Owner: Priya Raman, Tomás Okafor",
        "Status: In progress",
        "",
        "Draft the notes with @Maya Okafor."
      )
    ])
    // Tomás is named by the row's owners alone.
    expect(asked(rowPlatform)).toEqual([
      `GET ${markdownPath(ROW)}`,
      `GET /v1/users/${MAYA}`,
      `GET /v1/users/${PRIYA}`,
      `GET /v1/users/${TOMAS}`
    ])
  })

  test("prints the properties of a database's row alone, and leaves no blank line where a row has no lines or no content", async () => {
    // Notion gives a page under a page its title alone: this one is made to hold a row's properties beside it.
    const propertied = {
      ...RELEASE_PAGE,
      properties: { ...ROW_PROPERTIES, title: { id: "title", type: "title", title: richText("Release process") } }
    }
    const reads = [
      { reply: propertied, markdown: ROW_MARKDOWN },
      { reply: rowReply(ROW, "Ship the release notes", {}), markdown: ROW_MARKDOWN },
      { reply: rowReply(ROW, "Ship the release notes", { Done: ROW_PROPERTIES.Done }), markdown: "" }
    ]

    const texts: unknown[] = []
    const asking: string[][] = []
    for (const { reply, markdown } of reads) {
      const platform = platformOn([markdownOf(page(reply).id, markdown), ...PEOPLE])
      texts.push(documentOf(await readPage(contextOn(platform), page(reply), "backfill"))?.text)
      asking.push(asked(platform).slice(1))
    }

    expect(texts).toEqual(["Draft the notes with @Maya Okafor.", "Draft the notes with @Maya Okafor.", "Done: no"])
    // The page under a page names Tomás among its owners, a property no page but a row has: he is not asked for.
    expect(asking).toEqual(Array(3).fill([`GET /v1/users/${MAYA}`, `GET /v1/users/${PRIYA}`]))
  })

  test("names nobody Notion gives no name: no person event, someone in the text, and no author", async () => {
    const markdown = `Ask <mention url="user://${dashed(TOMAS)}" /> and <mention url="user://${dashed(MAYA)}" />.`
    // A connection that may not read people is answered 403, and someone Notion no longer finds 404; a name of blanks is none.
    const platform = platformOn([
      markdownOf(RELEASE, markdown),
      get(`/v1/users/${UNNAMED}`, json(200, personReply(UNNAMED, null))),
      get(`/v1/users/${PRIYA}`, json(403, errorReply(403, "restricted_resource", "Insufficient permissions for this endpoint."))),
      get(`/v1/users/${TOMAS}`, json(404, errorReply(404, "object_not_found", `Could not find user with ID: ${dashed(TOMAS)}.`))),
      get(`/v1/users/${MAYA}`, json(200, personReply(MAYA, "  "))),
      markdownOf(ON_CALL, "Page the person on call.")
    ])
    const context = contextOn(platform)

    const outcomes = [
      await readPage(context, page({ ...RELEASE_PAGE, created_by: { object: "user", id: dashed(UNNAMED) } }), "backfill"),
      // Made by Maya, whose name is blanks, and last edited by Priya, whom the connection may not read.
      await readPage(context, page(pageReply(ON_CALL, "On-call rota", underBlock(TOGGLE))), "backfill")
    ]

    expect(
      outcomes.map((outcome) => (outcome.kind === "read" ? outcome.events.map(({ kind, actorRef }) => [kind, actorRef]) : outcome))
    ).toEqual(Array(2).fill([["document", `notion:user:${PRIYA}`]]))
    expect(outcomes.map((outcome) => [documentOf(outcome)?.authorName, documentOf(outcome)?.text, outcome.requests])).toEqual([
      [null, "Ask @someone and @someone.", 5],
      [null, "Page the person on call.", 1]
    ])
  })

  test("reads a page last edited before since for what lies under it alone, and one last edited at since whole", async () => {
    const before = platformOn([markdownOf(RELEASE, RELEASE_MARKDOWN), ...PEOPLE])
    const at = platformOn([markdownOf(RELEASE, RELEASE_MARKDOWN), ...PEOPLE])

    const old = await readPage(contextOn(before, "2026-10-10T09:00:00.001Z"), page(RELEASE_PAGE), "backfill")
    const read = await readPage(contextOn(at, EDITED), page(RELEASE_PAGE), "backfill")

    expect(old).toStrictEqual({ kind: "old", children: UNDER_RELEASE, requests: 1 })
    expect(asked(before)).toEqual([`GET ${markdownPath(RELEASE)}`])
    expect(read.kind === "read" ? [read.events.length, read.children, read.requests] : read).toEqual([4, UNDER_RELEASE, 4])
  })

  test("asks for each person once in a read, whichever pages name them, by the id in its 32-digit form", async () => {
    const onCall = pageReply(ON_CALL, "On-call rota", underBlock(TOGGLE))
    const platform = platformOn([
      markdownOf(RELEASE, RELEASE_MARKDOWN),
      ...PEOPLE,
      markdownOf(ON_CALL, `Page <mention url="user://${dashed(TOMAS)}" /> first.`)
    ])
    const context = contextOn(platform)

    const first = await readPage(context, page(RELEASE_PAGE), "poll")
    const second = await readPage(context, page(onCall), "poll")

    // Every id came dashed, in the page's object and in the mentions: each is asked for in the form Kuroko keeps.
    expect(asked(platform)).toEqual([
      `GET ${markdownPath(RELEASE)}`,
      `GET /v1/users/${MAYA}`,
      `GET /v1/users/${PRIYA}`,
      `GET /v1/users/${TOMAS}`,
      `GET ${markdownPath(ON_CALL)}`
    ])
    expect([first.requests, second.requests, [...context.users.keys()]]).toEqual([4, 1, [MAYA, PRIYA, TOMAS]])
    // Each version names its people: the second page's events name them again, under its own version.
    expect(second.kind === "read" ? second.events.slice(0, 3) : second).toStrictEqual([
      personEvent(MAYA, "Maya Okafor", "maya.okafor@example.test", "poll"),
      personEvent(PRIYA, "Priya Raman", "priya.raman@example.test", "poll"),
      personEvent(TOMAS, "Tomás Okafor", null, "poll")
    ])
  })

  test("names a bot as one, and a person whose address Notion gives empty with none", async () => {
    const agent = { object: "user", id: dashed(AGENT), name: "Release notes agent", avatar_url: null, type: "bot", bot: {} }
    const platform = platformOn([
      markdownOf(RELEASE, "Written by an agent."),
      get(`/v1/users/${AGENT}`, json(200, agent)),
      get(`/v1/users/${PRIYA}`, json(200, personReply(PRIYA, "Priya Raman", "")))
    ])
    const created = { ...RELEASE_PAGE, created_by: { object: "user", id: dashed(AGENT) } }

    const outcome = await readPage(contextOn(platform), page(created), "backfill")

    expect(outcome.kind === "read" ? outcome.events.map(({ payload }) => payload) : outcome).toMatchObject([
      { displayName: "Release notes agent", email: null, bot: true },
      { displayName: "Priya Raman", email: null, bot: false },
      { authorName: "Release notes agent" }
    ])
  })

  test("stores what came of a page cut short, and follows neither its truncation nor its unknown blocks", async () => {
    const markdown = lines("Before the cut.", "", `<unknown url="${RELEASE_LINK}#${TOGGLE}" alt="toggle"/>`, "", "After the cut.")
    const cut = { ...markdownReply(RELEASE, markdown), truncated: true, unknown_block_ids: [dashed(TOGGLE)] }
    const platform = platformOn([get(markdownPath(RELEASE), json(200, cut)), ...PEOPLE])

    const outcome = await readPage(contextOn(platform), page(RELEASE_PAGE), "backfill")

    expect([documentOf(outcome)?.text, outcome.requests]).toEqual(["Before the cut.\n\nAfter the cut.", 3])
    expect(asked(platform)).toEqual([`GET ${markdownPath(RELEASE)}`, `GET /v1/users/${MAYA}`, `GET /v1/users/${PRIYA}`])
  })

  test("writes events that fit the contract, all private and in no container, with no address where the page's is none", async () => {
    const outcomes: PageOutcome[] = []
    for (const url of [RELEASE_LINK, "", "Release process", "app.notion.com/p/Release-process"]) {
      const platform = platformOn([markdownOf(RELEASE, RELEASE_MARKDOWN), ...PEOPLE])
      outcomes.push(await readPage(contextOn(platform), page({ ...RELEASE_PAGE, url }), "backfill"))
    }
    outcomes.push(await readPage(contextOn(platformOn([markdownOf(ROW, ROW_MARKDOWN), ...PEOPLE])), page(ROW_PAGE), "backfill"))
    const events = outcomes.flatMap((outcome) => (outcome.kind === "read" ? outcome.events : []))

    expect(events).toHaveLength(20)
    expect(events.map((event) => sourceEventSchema.parse(event))).toStrictEqual(events)
    expect(new Set(events.map(({ visibility }) => visibility))).toEqual(new Set(["private"]))
    expect(outcomes.map((outcome) => [documentOf(outcome)?.url, documentOf(outcome)?.containerId])).toEqual([
      [RELEASE_LINK, null],
      [null, null],
      [null, null],
      [null, null],
      [`https://app.notion.com/p/Ship-the-release-notes-${ROW}`, null]
    ])
  })
})

describe("a Notion page the trash shows", () => {
  test("is deleted at the time of its last edit, under a name that sorts after that version's and before a later one", () => {
    const event = tombstoneOf(page(RELEASE_PAGE), "poll")

    expect(event).toStrictEqual({
      source: "notion",
      objectId: `page:${RELEASE}`,
      kind: "document",
      op: "tombstone",
      sourceVersion: "2026-10-10T09:00:00.000Z+trashed",
      via: "poll",
      occurredAt: EDITED,
      actorRef: null,
      visibility: "private",
      payload: null
    })
    expect(sourceEventSchema.parse(event)).toStrictEqual(event)
    expect(sortsAfter(event.sourceVersion, EDITED)).toBe(true)
    expect(sortsAfter("2026-10-10T09:00:00.001Z", event.sourceVersion)).toBe(true)
  })
})
