import { PAYLOAD_SCHEMAS, type Batch } from "../../../src/connectors/contract"
import { ConnectorError, SchemaDriftError } from "../../../src/connectors/errors"
import { editedRowsBody, rowsBody, searchBody } from "../../../src/connectors/notion/bodies"
import {
  createNotionClient,
  NOTION_HOSTS,
  NOTION_RATE_PROFILE,
  type NotionClient,
  type NotionClientOptions
} from "../../../src/connectors/notion/client"
import type { Scope } from "../../../src/connectors/notion/scope"
import { PAGE_SIZE, streamCursorSchema, type StreamCursor } from "../../../src/connectors/notion/stream"
import { allowSource } from "../../../src/connectors/registry"
import { createAllowList } from "../../../src/platform/http"
import { createTestPlatform, FakeClock, type RecordedExchange, type RecordedResponse, type TestPlatform } from "../../../src/testing/index"

// A made-up workspace: the ids of its pages and people as Kuroko keeps them, and what Notion answers about each, written
// as the reference's examples have it: every id dashed, every time on a whole minute. A test spreads a reply to change it.

export const HANDBOOK = "e3106e0ddc3545649d25c065d4914efb"
export const RELEASE = "cc779203dfbb4f9091973e6246c7f87e"
/** A toggle in the handbook: a page in it lies in a block. */
export const TOGGLE = "4f97f29cecc24238b59dda369752181e"
/** The on-call rota: a page in the handbook's toggle. */
export const ON_CALL = "f8a550bf6d3d45b9996530c6b0add844"
/** The roadmap: a database in the handbook, and the one data source whose rows are its pages. */
export const ROADMAP = "8f143f7e30bd4528bd72325133840c7d"
export const ROADMAP_ROWS = "b3f40058809841bc81178d8b853a9135"
export const ROW = "d0a16ed6fdc84369bc981d1fea4b487d"
export const MAYA = "0e886fac773847c6a745cd5d006355d2"
export const PRIYA = "0984d025652a4bddab740e9187dadc33"
export const TOMAS = "633bddfdc3a64e60999bb905de4ca241"
/** A person who has no name: since its version of 2026-12-01, Notion gives theirs as null. */
export const UNNAMED = "cf1642d44d524d7ba335c6575ed008cf"
/** The bot a token acts through. */
export const BOT = "cb43138d5c8540f6b5a47440bde0d1b3"
const WORKSPACE = "5d3c2b1a0f9e4d8c8b7a6f5e4d3c2b1a"

const CREATED = "2026-10-10T08:00:00.000Z"
const EDITED = "2026-10-10T09:00:00.000Z"

/** An id as Notion writes it in a reply and in its addresses: the 32 digits Kuroko keeps, dashed 8-4-4-4-12. */
export function dashed(id: string): string {
  return `${id.slice(0, 8)}-${id.slice(8, 12)}-${id.slice(12, 16)}-${id.slice(16, 20)}-${id.slice(20)}`
}

/** A text as a title or a rich text holds it: one run with no formatting, and none for no text. */
export function richText(text: string): Record<string, unknown>[] {
  if (text === "") return []
  const annotations = { bold: false, italic: false, strikethrough: false, underline: false, code: false, color: "default" }
  return [{ type: "text", text: { content: text, link: null }, annotations, plain_text: text, href: null }]
}

/** The parent of a page at the top of the workspace, as Notion writes it. */
export const AT_TOP = { type: "workspace", workspace: true }

/** The parent of what lies in a page. */
export function underPage(id: string): Record<string, unknown> {
  return { type: "page_id", page_id: dashed(id) }
}

/** The parent of what lies in a block. */
export function underBlock(id: string): Record<string, unknown> {
  return { type: "block_id", block_id: dashed(id) }
}

/** The parent of the roadmap's rows: its data source, and the database that holds it. */
export const UNDER_ROADMAP = { type: "data_source_id", data_source_id: dashed(ROADMAP_ROWS), database_id: dashed(ROADMAP) }

/** A page as Notion answers for it: created by Maya, last edited by Priya, its title its only property. */
export function pageReply(id: string, title: string, parent: Record<string, unknown>): Record<string, unknown> {
  return {
    object: "page",
    id: dashed(id),
    created_time: CREATED,
    last_edited_time: EDITED,
    created_by: { object: "user", id: dashed(MAYA) },
    last_edited_by: { object: "user", id: dashed(PRIYA) },
    cover: null,
    icon: null,
    parent,
    in_trash: false,
    is_archived: false,
    is_locked: false,
    properties: { title: { id: "title", type: "title", title: richText(title) } },
    url: `https://app.notion.com/p/${[...title.split(" ").filter((word) => word !== ""), id].join("-")}`,
    public_url: null
  }
}

/** A row of the roadmap as Notion answers for it: its title property is named Name, after the others. */
export function rowReply(id: string, title: string, properties: Record<string, unknown>): Record<string, unknown> {
  return {
    ...pageReply(id, title, UNDER_ROADMAP),
    properties: { ...properties, Name: { id: "title", type: "title", title: richText(title) } }
  }
}

/** What a roadmap row holds besides its title, as Notion answers for it: a status, two owners, a range of days, a box and an id. */
export const ROW_PROPERTIES: Record<string, unknown> = {
  Status: { id: "stat", type: "status", status: { id: "68885ab9-743c-4d1b-849a-ae29b6ea5759", name: "In progress", color: "blue" } },
  Owner: {
    id: "ownR",
    type: "people",
    people: [
      { object: "user", id: dashed(PRIYA) },
      { object: "user", id: dashed(TOMAS) }
    ]
  },
  "Due date": { id: "dueD", type: "date", date: { start: "2026-12-16", end: "2026-12-18", time_zone: null } },
  Done: { id: "done", type: "checkbox", checkbox: false },
  ID: { id: "uniq", type: "unique_id", unique_id: { number: 42, prefix: "ENG" } }
}

/** A person as Notion answers for them. It gives an email only to a connection that may read one. */
export function personReply(id: string, name: string | null, email?: string): Record<string, unknown> {
  return { object: "user", id: dashed(id), name, avatar_url: null, type: "person", person: email === undefined ? {} : { email } }
}

/** `GET /v1/users/me`: the bot a personal access token of Maya's acts through, or an internal connection's, which the workspace owns. */
export function meReply(owner: "person" | "workspace"): Record<string, unknown> {
  return {
    object: "user",
    id: dashed(BOT),
    name: "Handbook reader",
    avatar_url: null,
    type: "bot",
    bot: {
      owner:
        owner === "person"
          ? { type: "user", user: personReply(MAYA, "Maya Okafor", "maya.okafor@example.test") }
          : { type: "workspace", workspace: true },
      workspace_id: dashed(WORKSPACE),
      workspace_limits: { max_file_upload_size_in_bytes: 5_368_709_120 },
      workspace_name: "Tallybrook"
    }
  }
}

/** A page of results, as a search or a query answers it; `next` is where the page after it starts. */
export function listReply(results: readonly unknown[], next: string | null = null): Record<string, unknown> {
  return {
    object: "list",
    results,
    next_cursor: next,
    has_more: next !== null,
    type: "page_or_data_source",
    page_or_data_source: {},
    request_status: { type: "complete" }
  }
}

/** A page of a result Notion cut at its cap of 10,000: every page of such a result says so, not only its last. */
export function cappedReply(results: readonly unknown[], next: string | null = null): Record<string, unknown> {
  return { ...listReply(results, next), request_status: { type: "incomplete", incomplete_reason: "query_result_limit_reached" } }
}

/** A page's content, as `GET /v1/pages/{id}/markdown` answers it whole. */
export function markdownReply(id: string, markdown: string): Record<string, unknown> {
  return { object: "page_markdown", id: dashed(id), markdown, truncated: false, unknown_block_ids: [] }
}

/** A `<page>` tag as Notion writes it: the title on a line of its own, and the page's link ending in its id. */
export function subpage(id: string, title: string): string {
  return `<page url="https://app.notion.com/p/${[...title.split(" "), id].join("-")}">\n${title}\n</page>`
}

/** An inline database as a page's Markdown shows it: its title on a line of its own, its data source's address dashed. */
export function databaseTag(database: string, dataSource: string, title: string): string {
  const address = `collection://${dashed(dataSource)}`
  return `<database url="https://app.notion.com/p/${database}" data-source-url="${address}" inline="true">\n${title}\n</database>`
}

/** A data source as Notion answers for it: `databaseParent` is where its database lies. */
export function dataSourceReply(id: string, database: string, databaseParent: Record<string, unknown>): Record<string, unknown> {
  return {
    object: "data_source",
    id: dashed(id),
    created_time: CREATED,
    last_edited_time: EDITED,
    created_by: { object: "user", id: dashed(MAYA) },
    last_edited_by: { object: "user", id: dashed(MAYA) },
    title: richText("Roadmap"),
    description: [],
    icon: null,
    properties: { Name: { id: "title", name: "Name", type: "title", title: {} } },
    parent: { type: "database_id", database_id: dashed(database) },
    database_parent: databaseParent,
    database_type: null,
    in_trash: false
  }
}

/** A block as Notion answers for it: a toggle under `parent`, or a list of columns or a column, which hold nothing of their own. */
export function blockReply(
  id: string,
  parent: Record<string, unknown>,
  type: "toggle" | "column_list" | "column" = "toggle"
): Record<string, unknown> {
  return {
    object: "block",
    id: dashed(id),
    parent,
    created_time: CREATED,
    last_edited_time: EDITED,
    created_by: { object: "user", id: dashed(MAYA) },
    last_edited_by: { object: "user", id: dashed(MAYA) },
    has_children: true,
    in_trash: false,
    type,
    [type]: type === "toggle" ? { rich_text: richText("On call"), color: "default" } : {}
  }
}

/** What Notion says of a request it refused; some failures say more in `additional_data`. */
export function errorReply(status: number, code: string, message: string, additional?: Record<string, unknown>): Record<string, unknown> {
  const said = { object: "error", status, code, message, request_id: "6e1f0c2a-4b3d-4e5f-8a7b-9c0d1e2f3a4b" }
  return additional === undefined ? said : { ...said, additional_data: additional }
}

// What a test that asks Notion stands on: the replies it plays back, the platform that plays them, and a client on that platform.

/** Notion's own address. */
const API = "https://api.notion.com"
/** Where the clock of every test stands: an hour after the made-up workspace's last edit. */
export const NOW = Date.parse("2026-10-10T10:00:00.000Z")
/** Of no vendor's form, so that no secret scan takes it for a token. */
export const TOKEN = "made-up-token"
/** A signal nothing aborts. */
export const NEVER = new AbortController().signal

/** A reply whose body is JSON. Notion dates every reply: this one where the tests' clock stands, unless `headers` dates it. */
export function json(status: number, body: unknown, headers: Record<string, string> = {}): RecordedResponse {
  return { status, headers: { date: new Date(NOW).toUTCString(), ...headers }, body: JSON.stringify(body) }
}

/** A GET of a path at Notion's own address, and the reply played back for it. */
export function get(path: string, response: RecordedResponse): RecordedExchange {
  return { request: { method: "GET", url: `${API}${path}` }, response }
}

/** A POST to a path at Notion's own address, whatever its body, and the reply played back for it. */
export function post(path: string, response: RecordedResponse): RecordedExchange {
  return { request: { method: "POST", url: `${API}${path}` }, response }
}

/** Who each made-up page names, as Notion answers for them: Maya made it and Priya last edited it. */
export const PEOPLE: RecordedExchange[] = [
  get(`/v1/users/${MAYA}`, json(200, personReply(MAYA, "Maya Okafor", "maya.okafor@example.test"))),
  get(`/v1/users/${PRIYA}`, json(200, personReply(PRIYA, "Priya Raman", "priya.raman@example.test")))
]

/** A page as Notion answers for it by its id. */
export function pageAt(id: string, title: string, parent: Record<string, unknown>): RecordedExchange {
  return get(`/v1/pages/${id}`, json(200, pageReply(id, title, parent)))
}

/** The path of a page's Markdown, and the version of it asked for. */
export function markdownPath(id: string): string {
  return `/v1/pages/${id}/markdown?markdown_version=v2`
}

/** A page's Markdown, as Notion answers for it whole. */
export function markdownOf(id: string, markdown: string): RecordedExchange {
  return get(markdownPath(id), json(200, markdownReply(id, markdown)))
}

/** A block as Notion answers for it by its id. */
export function blockAt(id: string, parent: Record<string, unknown>, type?: "toggle" | "column_list" | "column"): RecordedExchange {
  return get(`/v1/blocks/${id}`, json(200, blockReply(id, parent, type)))
}

/** The roadmap's data source as Notion answers for it by its id, its database lying in `databaseParent`. */
export function roadmapIn(databaseParent: Record<string, unknown>): RecordedExchange {
  return get(`/v1/data_sources/${ROADMAP_ROWS}`, json(200, dataSourceReply(ROADMAP_ROWS, ROADMAP, databaseParent)))
}

/** The path of a data source's query. */
export function queryPath(dataSource: string): string {
  return `/v1/data_sources/${dataSource}/query`
}

/**
 * A page of a data source's rows by creation time, asked a hundred rows a page from its start unless `asked` says otherwise,
 * and the reply played back for it: the request's body must be the one the connector builds for that page.
 */
export function queryAt(
  dataSource: string,
  response: RecordedResponse,
  { pageSize = PAGE_SIZE, startCursor = null, from = null }: { pageSize?: number; startCursor?: string | null; from?: string | null } = {}
): RecordedExchange {
  const body = JSON.stringify(rowsBody({ pageSize, startCursor, from }))
  return { request: { method: "POST", url: `${API}${queryPath(dataSource)}`, body }, response }
}

/**
 * A page of a data source's rows by their last edit, newest first, asked a hundred rows a page from its start unless `asked`
 * says otherwise, and the reply played back for it: the request's body must be the one the connector builds for that page.
 */
export function editedRowsAt(
  dataSource: string,
  response: RecordedResponse,
  { pageSize = PAGE_SIZE, startCursor = null }: { pageSize?: number; startCursor?: string | null } = {}
): RecordedExchange {
  const body = JSON.stringify(editedRowsBody({ pageSize, startCursor }))
  return { request: { method: "POST", url: `${API}${queryPath(dataSource)}`, body }, response }
}

/**
 * A page of a search for pages by their last edit, newest first, out of the trash unless `asked` says `trash`, a hundred results
 * a page from its start unless it says otherwise, and the reply played back for it: the body must be the connector's for that page.
 */
export function searchAt(
  response: RecordedResponse,
  { trash = false, pageSize = PAGE_SIZE, startCursor = null }: { trash?: boolean; pageSize?: number; startCursor?: string | null } = {}
): RecordedExchange {
  const body = JSON.stringify(searchBody({ trash, pageSize, startCursor }))
  return { request: { method: "POST", url: `${API}/v1/search`, body }, response }
}

/** What Notion answers for something deleted, or closed to the token: it does not tell which. */
export function notFound(path: string, kind: "block" | "data source" | "page", id: string): RecordedExchange {
  return get(path, notFoundReply(kind, id))
}

/** Notion's 404, for something deleted or closed to the token. */
export function notFoundReply(kind: "block" | "data source" | "page", id: string): RecordedResponse {
  const shared = "Make sure the relevant pages and databases are shared with your connection."
  return json(404, errorReply(404, "object_not_found", `Could not find ${kind} with ID: ${dashed(id)}. ${shared}`))
}

/**
 * A platform whose clock stands at NOW and whose HTTP double plays `recordings` back. Notion's host is allowed with its
 * profile, as a core allows it; with `endpoint`, the host of that address is, in its place.
 */
export function platformOn(recordings: RecordedExchange[], endpoint?: string): TestPlatform {
  const allowList = createAllowList()
  allowSource(allowList, { hosts: NOTION_HOSTS, rateProfile: NOTION_RATE_PROFILE }, endpoint)
  return createTestPlatform({ clock: new FakeClock(NOW), allowList, recordings })
}

/** A search of the trash, as `asked` writes it: by its method and its path alone, it would read as search's own. */
export const TRASH_SEARCH = "POST /v1/search of the trash"

/** Each request the seam saw, in order: its method, its path and what follows the path, or `TRASH_SEARCH`. */
export function asked(platform: TestPlatform): string[] {
  return platform.http.requests.map(({ method, url, body }) =>
    body.includes('"in_trash":true') ? TRASH_SEARCH : `${method} ${new URL(url).pathname}${new URL(url).search}`
  )
}

/** A client on a platform's seams that holds the made-up token, unless `rest` says otherwise. */
export function clientOf({ http, clock, logger }: TestPlatform, rest: Partial<NotionClientOptions> = {}): NotionClient {
  return createNotionClient({ http, clock, logger, token: () => Promise.resolve(TOKEN), ...rest })
}

/** A read's scope on a platform, holding where the blocks and data sources of `placed` lie before anything is asked. */
export function scopeOn(platform: TestPlatform, placed: [string, string | null | "trashed"][] = []): Scope {
  return { client: clientOf(platform), signal: NEVER, above: new Map(placed) }
}

/** What a promise rejects with, or undefined when it resolves. */
export function failureOf(promise: Promise<unknown>): Promise<unknown> {
  return promise.then(
    () => undefined,
    (err: unknown) => err
  )
}

/** A failure in a word: a typed error's code, with where a reply did not fit. Anything else stays as it is, for a comparison to show. */
export function wordOf(failure: unknown): unknown {
  if (failure instanceof SchemaDriftError) return `${failure.code} at ${failure.path}`
  return failure instanceof ConnectorError ? failure.code : failure
}

/** The first `count` batches of a read, which is then left: a sync that stops after them. */
export async function firstBatches(batches: AsyncIterable<Batch>, count: number): Promise<Batch[]> {
  const taken: Batch[] = []
  for await (const batch of batches) {
    taken.push(batch)
    if (taken.length === count) break
  }
  return taken
}

/** The cursor a batch was yielded with, read back as the stream's. */
export function cursorOf(batch: Batch | undefined): StreamCursor {
  return streamCursorSchema.parse(batch?.cursor)
}

/** The objects the events of a read are of, in the order yielded. */
export function objects(batches: readonly Batch[]): string[] {
  return batches.flatMap(({ events }) => events.map(({ objectId }) => objectId))
}

/** The pages a read stored, in the order stored. */
export function documents(batches: readonly Batch[]): string[] {
  return batches.flatMap(({ events }) => events.filter(({ kind }) => kind === "document").map(({ objectId }) => objectId))
}

/** The text a read stored of a page; undefined where it stored none. */
export function textOf(batches: readonly Batch[], id: string): string | undefined {
  const event = batches.flatMap(({ events }) => events).find(({ objectId, op }) => objectId === `page:${id}` && op === "upsert")
  return event === undefined ? undefined : PAYLOAD_SCHEMAS.document.parse(event.payload).text
}

/** Gives the code under test its turns with no time passing: it runs on until it waits for a reply or for the clock. */
export async function turns(platform: TestPlatform): Promise<void> {
  for (let turn = 0; turn < 20; turn++) await platform.clock.turn()
}
